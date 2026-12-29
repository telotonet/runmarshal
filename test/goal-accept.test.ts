import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { awaits } from '../src/accept.ts'
import { getConfig } from '../src/config.ts'
import { memoryFor } from '../src/memory.ts'
import type { Task } from '../src/types.ts'
import { DONE, end, folder, say, world, worktrees } from './world.ts'
import type { Script } from './world.ts'

const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'

const AGREEMENT = {
  text: 'Сайт берёт людей у сервера по GET /people.',
  examples: ['GET /people -> []'],
  parts: [
    { crew: 'front', title: 'Страница', text: 'Покажи людей', after: [] },
    { crew: 'back', title: 'Сервер', text: 'Отдай людей', after: [] },
  ],
  done: ['Сайт показывает людей с сервера'],
}
const PLAN = json({ steps: [{ who: 'Мастер', title: 'Сделай', text: 'Сделай часть', after: [] }], done: ['Часть сделана'], review: false })
const FINE = json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })

interface Built {
  front?: (dir: string) => void
  back?: (dir: string) => void
}

function goalWorld(dirA: string, dirB: string, built: Built = {}) {
  const script: Script = function* (request) {
    const prompt = request.prompt, dir = request.dir
    if (prompt.includes('Прочитай все проекты и напиши договорённость')) { yield say(json(AGREEMENT)); yield end; return }
    if (prompt.includes('Проверь все части вместе')) { yield say(json({ criteria: [{ n: 1, met: 'yes', how: 'проверил' }], findings: [] })); yield end; return }
    if (prompt.startsWith('Ты ведущий команды')) { yield say(PLAN); yield end; return }
    if (prompt.startsWith('Ты проверяющий')) { yield say(FINE); yield end; return }
    const isFront = dir.includes(basename(dirA))
    if (isFront) built.front?.(dir)
    else built.back?.(dir)
    yield* DONE
  }
  const w = world({ ai: script }, {
    teams: { default: ['ai'] },
    roles: { lead: { agents: ['ai'] }, builder: { agents: ['ai'] }, reviewer: { agents: ['ai'] } },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
    },
  }, undefined, 1000)
  w.runner.start()
  return w
}

async function readyGoal(dirA: string, dirB: string, built?: Built) {
  const w = goalWorld(dirA, dirB, built)
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей с сервера' })
  const done = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(done.goalState?.phase, 'accept', done.note)
  const parts = w.store.goalParts(goal.id)
  const front = parts.find(part => part.crew === 'front')!
  const back = parts.find(part => part.crew === 'back')!
  return { ...w, goal, front, back }
}

test('handover names lost paths with part ids, accept needs agreement and then brings every part into its project', async () => {
  const dirA = folder(), dirB = folder()
  const w = await readyGoal(dirA, dirB, {
    front: dir => {
      writeFileSync(join(dir, 'a.txt'), 'front edit\n')
      writeFileSync(join(dir, 'result.txt'), 'from front\n')
      writeFileSync(join(dir, 'server.key'), 'part key\n')
    },
    back: dir => {
      writeFileSync(join(dir, 'a.txt'), 'back edit\n')
      writeFileSync(join(dir, 'result.txt'), 'from back\n')
    },
  })
  // The owner already has a file with the same name, so it will not be overwritten.
  writeFileSync(join(dirA, 'server.key'), 'owner key\n')
  const card = await w.runner.handover(w.goal.id)
  assert.equal(card.goal?.parts.length, 2)
  const frontCard = card.goal!.parts.find(part => part.task === w.front.id)!
  assert.deepEqual(frontCard.lost.map(({ path }) => path), [`${w.front.id}:server.key`])
  assert.deepEqual(card.lost, card.goal!.parts.flatMap(part => part.lost), 'the top lost list repeats the parts with their keys')
  assert.equal(frontCard.crewName, 'Фронт')
  assert.equal(frontCard.project, dirA)
  assert.equal(frontCard.to, 'folder')
  assert.ok(Array.isArray(frontCard.files) && frontCard.files.some(file => file.path === 'a.txt'))

  await assert.rejects(w.runner.accept(w.goal.id), new RegExp(`${w.front.id}:server\\.key.*согласие|согласие.*${w.front.id}:server\\.key`))
  assert.equal(readFileSync(join(dirA, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(w.store.getTask(w.goal.id)!.goalState?.phase, 'accept')

  const accepted = await w.runner.accept(w.goal.id, [`${w.front.id}:server.key`])
  assert.equal(accepted.goalState?.phase, 'accepted')
  assert.equal(readFileSync(join(dirA, 'a.txt'), 'utf8'), 'front edit\n')
  assert.equal(readFileSync(join(dirB, 'a.txt'), 'utf8'), 'back edit\n')
  assert.equal(readFileSync(join(dirA, 'result.txt'), 'utf8'), 'from front\n')
  assert.equal(readFileSync(join(dirB, 'result.txt'), 'utf8'), 'from back\n')
  assert.equal(readFileSync(join(dirA, 'server.key'), 'utf8'), 'owner key\n')
  assert.equal(accepted.goalState?.accept, undefined)
  await assert.rejects(w.runner.accept(w.goal.id), /принята/)
})

test('a failure while transferring one part returns the parts already transferred, and a repeat works', async () => {
  const dirA = folder(), dirB = folder()
  const w = await readyGoal(dirA, dirB, {
    front: dir => { writeFileSync(join(dir, 'a.txt'), 'front edit\n'); writeFileSync(join(dir, 'result.txt'), 'from front\n') },
    back: dir => { writeFileSync(join(dir, 'a.txt'), 'back edit\n'); writeFileSync(join(dir, 'result.txt'), 'from back\n') },
  })
  // The owner changed the same line of the back project: that part cannot be merged cleanly.
  writeFileSync(join(dirB, 'a.txt'), 'owner edit\n')
  const beforeB = readFileSync(join(dirB, 'a.txt'), 'utf8')
  await assert.rejects(w.runner.accept(w.goal.id), /Не удалось перенести все части[\s\S]*возвращены|Не удалось перенести все части/)
  // Neither project is left half accepted.
  assert.equal(readFileSync(join(dirA, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(existsSync(join(dirA, 'result.txt')), false)
  assert.equal(readFileSync(join(dirB, 'a.txt'), 'utf8'), beforeB)
  const afterFail = w.store.getTask(w.goal.id)!
  assert.equal(afterFail.goalState?.phase, 'accept')
  assert.match(afterFail.goalState?.accept?.error ?? '', /Не удалось перенести все части/)

  // The owner puts the back project back and presses accept again.
  writeFileSync(join(dirB, 'a.txt'), 'one\n')
  const accepted = await w.runner.accept(w.goal.id)
  assert.equal(accepted.goalState?.phase, 'accepted')
  assert.equal(readFileSync(join(dirA, 'a.txt'), 'utf8'), 'front edit\n')
  assert.equal(readFileSync(join(dirB, 'a.txt'), 'utf8'), 'back edit\n')
})

test('a conflict in the second part is refused by the dry check before any folder is written', async () => {
  const dirA = folder(), dirB = folder()
  const w = await readyGoal(dirA, dirB, {
    front: dir => { writeFileSync(join(dir, 'a.txt'), 'front edit\n') },
    back: dir => { writeFileSync(join(dir, 'a.txt'), 'back edit\n') },
  })
  writeFileSync(join(dirB, 'a.txt'), 'owner edit\n')
  const runner = w.runner as any
  const real = runner.write.bind(runner)
  let writes = 0
  runner.write = async (...args: any[]) => {
    writes++
    return real(...args)
  }
  await assert.rejects(w.runner.accept(w.goal.id), /Не удалось перенести все части[\s\S]*Сервер[\s\S]*Бэк[\s\S]*a\.txt/)
  assert.equal(writes, 0, 'no project folder was written')
  assert.equal(readFileSync(join(dirA, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(readFileSync(join(dirB, 'a.txt'), 'utf8'), 'owner edit\n')
  assert.equal(existsSync(join(dirA, 'result.txt')), false)
  assert.equal(existsSync(join(dirB, 'result.txt')), false)
  assert.equal(w.store.getTask(w.goal.id)!.goalState?.phase, 'accept')
  assert.match(w.store.getTask(w.goal.id)!.goalState?.accept?.error ?? '', /Не удалось перенести все части/)
  assert.ok(existsSync(w.front.dir) && existsSync(w.back.dir), 'copies stay')
})

test('a forced failure of the second write after the dry check returns the first part and keeps both copies', async () => {
  const dirA = folder(), dirB = folder()
  const w = await readyGoal(dirA, dirB, {
    front: dir => { writeFileSync(join(dir, 'a.txt'), 'front edit\n'); writeFileSync(join(dir, 'result.txt'), 'from front\n') },
    back: dir => { writeFileSync(join(dir, 'a.txt'), 'back edit\n'); writeFileSync(join(dir, 'result.txt'), 'from back\n') },
  })
  const runner = w.runner as any
  const real = runner.write.bind(runner)
  let refused = false
  runner.write = async (rootId: string, dir: string, from: string, to: string, now: string, then: () => Promise<void>) => {
    if (!refused && dir === dirB) {
      refused = true
      throw new Error('папка не дала записать')
    }
    return real(rootId, dir, from, to, now, then)
  }
  await assert.rejects(w.runner.accept(w.goal.id), /Не удалось перенести все части[\s\S]*Сервер[\s\S]*Бэк[\s\S]*папка не дала записать/)
  assert.equal(readFileSync(join(dirA, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(existsSync(join(dirA, 'result.txt')), false)
  assert.equal(readFileSync(join(dirB, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(existsSync(join(dirB, 'result.txt')), false)
  assert.equal(w.store.getTask(w.goal.id)!.goalState?.phase, 'accept')
  assert.equal(w.store.getTask(w.goal.id)!.goalState?.accept?.parts.every((part: any) => part.state === 'pending'), true)
  assert.ok(existsSync(w.front.dir) && existsSync(w.back.dir), 'copies stay')
})

test('when a transferred part cannot be returned, the error names its folder', async () => {
  const dirA = folder(), dirB = folder()
  const w = await readyGoal(dirA, dirB, {
    front: dir => { writeFileSync(join(dir, 'a.txt'), 'front edit\n') },
    back: dir => { writeFileSync(join(dir, 'a.txt'), 'back edit\n') },
  })
  const runner = w.runner as any
  const real = runner.write.bind(runner)
  let refused = false
  runner.write = async (rootId: string, dir: string, from: string, to: string, now: string, then: () => Promise<void>) => {
    // The forward write to the back project fails after the dry check; returning the front part also fails.
    if (!refused && dir === dirB) {
      refused = true
      throw new Error('папка не дала записать')
    }
    if (dir === dirA && from !== to && readFileSync(join(dirA, 'a.txt'), 'utf8') === 'front edit\n') throw new Error('папка не дала записать')
    return real(rootId, dir, from, to, now, then)
  }
  await assert.rejects(w.runner.accept(w.goal.id), new RegExp(`Не удалось вернуть изменения в папке: ${dirA.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}`))
  assert.equal(w.store.getTask(w.goal.id)!.goalState?.phase, 'accept')
  assert.equal(readFileSync(join(dirB, 'a.txt'), 'utf8'), 'one\n')
})

test('reject stops all parts, removes their copies and changes no project folder', async () => {
  const dirA = folder(), dirB = folder()
  const w = await readyGoal(dirA, dirB, {
    front: dir => { writeFileSync(join(dir, 'result.txt'), 'from front\n') },
    back: dir => { writeFileSync(join(dir, 'result.txt'), 'from back\n') },
  })
  assert.ok(existsSync(w.front.dir) && existsSync(w.back.dir))
  const rejected = await w.runner.reject(w.goal.id)
  assert.equal(rejected.state, 'stopped')
  assert.equal(rejected.note, 'отклонена владельцем')
  assert.equal(rejected.goalState?.phase, 'rejected')
  assert.equal(existsSync(w.front.dir), false)
  assert.equal(existsSync(w.back.dir), false)
  assert.equal(existsSync(join(dirA, 'result.txt')), false)
  assert.equal(existsSync(join(dirB, 'result.txt')), false)
  assert.equal(readFileSync(join(dirA, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(readFileSync(join(dirB, 'a.txt'), 'utf8'), 'one\n')
  await worktrees(dirA)
  // Rejecting a rejected goal is safe, and nothing is accepted.
  assert.equal((await w.runner.reject(w.goal.id)).goalState?.phase, 'rejected')
  await assert.rejects(w.runner.accept(w.goal.id))
})

test('of an acceptance and a rejection at the same moment only one decides, and the other is told so', async () => {
  for (const first of ['accept', 'reject'] as const) {
    const dirA = folder(), dirB = folder()
    const w = await readyGoal(dirA, dirB, {
      front: dir => { writeFileSync(join(dir, 'result.txt'), 'from front\n') },
      back: dir => { writeFileSync(join(dir, 'result.txt'), 'from back\n') },
    })
    // The first is held in the middle, between its parts, and the second comes then.
    const runner = w.runner as any, step = first === 'accept' ? 'write' : 'discard', real = runner[step].bind(runner)
    let inside = () => {}, letGo = () => {}
    const reached = new Promise<void>(done => { inside = done }), held = new Promise<void>(done => { letGo = done })
    runner[step] = async (...args: unknown[]) => { inside(); await held; return real(...args) }
    const winner = w.runner[first](w.goal.id)
    await reached
    await assert.rejects(first === 'accept' ? w.runner.reject(w.goal.id) : w.runner.accept(w.goal.id), /прямо сейчас принимают или отклоняют/)
    assert.throws(() => w.runner.say(w.goal.id, 'Поменяй адрес'), /прямо сейчас принимают или отклоняют/)
    letGo()
    assert.equal((await winner).goalState?.phase, first === 'accept' ? 'accepted' : 'rejected')
    for (const dir of [dirA, dirB]) assert.equal(existsSync(join(dir, 'result.txt')), first === 'accept', first)
    assert.deepEqual(w.store.goalParts(w.goal.id).map(({ copy }) => copy?.end), Array(2).fill(first === 'accept' ? 'accepted' : 'rejected'))
  }

  // Sent in one breath, before either has looked around.
  const dirA = folder(), dirB = folder(), w = await readyGoal(dirA, dirB)
  const both = await Promise.allSettled([w.runner.accept(w.goal.id), w.runner.reject(w.goal.id)])
  assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected'])
  const taken = w.store.getTask(w.goal.id)!.goalState?.phase === 'accepted'
  assert.equal(taken, both[0].status === 'fulfilled')
  for (const dir of [dirA, dirB]) assert.equal(existsSync(join(dir, 'result.txt')), taken)
})

test('the accepted agreement is in the memory of each part crew, and not before acceptance', async () => {
  const dirA = folder(), dirB = folder()
  const w = await readyGoal(dirA, dirB)
  const fresh = (crew: string): Task => ({ id: `fresh-${crew}`, title: 'Новая', dir: `/tmp/fresh-${crew}`, project: `/tmp/fresh-${crew}`, prompt: 'Новая задача', team: 'default', crew, state: 'queued', createdAt: Date.now(), updatedAt: Date.now() })
  assert.ok(!memoryFor(w.store, getConfig(), fresh('front')).includes(AGREEMENT.text), 'waiting goal is not in memory')
  assert.ok(!memoryFor(w.store, getConfig(), fresh('back')).includes(AGREEMENT.text))
  await w.runner.accept(w.goal.id)
  const frontMemory = memoryFor(w.store, getConfig(), fresh('front'))
  const backMemory = memoryFor(w.store, getConfig(), fresh('back'))
  assert.ok(frontMemory.includes(AGREEMENT.text))
  assert.ok(backMemory.includes(AGREEMENT.text))
  assert.match(frontMemory, /Договорённости принятых общих дел/)

  const dirC = folder(), dirD = folder()
  const rejectedWorld = await readyGoal(dirC, dirD)
  await rejectedWorld.runner.reject(rejectedWorld.goal.id)
  assert.ok(!memoryFor(rejectedWorld.store, getConfig(), { ...fresh('front'), project: dirC, dir: dirC }).includes(AGREEMENT.text))
})

test('awaits is true for the whole goal root and false for its parts', () => {
  const base: Task = { id: 'x', title: 'X', dir: '/tmp/x', project: '/tmp/x', prompt: 'X', team: 'default', crew: 'front', state: 'done', createdAt: 1, updatedAt: 1 }
  assert.equal(awaits({ ...base, mode: 'goal', crews: ['front', 'back'], goalState: { phase: 'accept', version: 1, rounds: 1 } }), true)
  assert.equal(awaits({ ...base, mode: 'goal', crews: ['front', 'back'], goalState: { phase: 'parts', version: 1, rounds: 0 } }), false)
  assert.equal(awaits({ ...base, goal: 'g', copy: { to: 'folder', made: 1 } }), false)
  assert.equal(awaits({ ...base, copy: { to: 'folder', made: 1 } }), true)
})
