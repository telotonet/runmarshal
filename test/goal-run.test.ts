import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { boardOf } from '../src/board.ts'
import { getConfig } from '../src/config.ts'
import { buildGraph } from '../src/graph.ts'
import { talkOf } from '../src/talk.ts'
import { DONE, end, folder, say, sleep, world, worktrees } from './world.ts'
import type { Script } from './world.ts'

const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'

const AGREEMENT = {
  text: 'Сайт берёт людей у сервера по GET /people.',
  examples: ['GET /people -> [{"name":"Аня"}]'],
  parts: [
    { crew: 'Фронт', title: 'Страница', text: 'Покажи людей', after: [] },
    { crew: 'back', title: 'Сервер', text: 'Отдай людей', after: [1] },
  ],
  done: ['Сайт показывает людей с сервера'],
}
const AGREEMENT_2 = {
  ...AGREEMENT,
  text: 'Сайт берёт людей у сервера по GET /api/people.',
  parts: [
    { crew: 'front', title: 'Страница', text: 'Покажи людей по новому адресу', after: [] },
    { crew: 'back', title: 'Сервер', text: 'Отдай людей по новому адресу', after: [1] },
  ],
}

const PLAN = json({ steps: [{ who: 'Мастер', title: 'Сделай', text: 'Сделай часть', after: [] }], done: ['Часть сделана'], review: false })
const PLAN_REVIEW = json({ steps: [{ who: 'Мастер', title: 'Сделай', text: 'Сделай часть', after: [] }], done: ['Часть сделана'] })
const FINE = json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })

interface Hooks {
  agreement?: (call: number) => object
  joint?: (call: number) => object
  plan?: string
  build?: (dir: string, call: number) => string
  crews?: Record<string, object>
}

function goalWorld(dirA: string, dirB: string, hooks: Hooks = {}) {
  let agreeCalls = 0, jointCalls = 0, buildCalls = 0
  const script: Script = function* (request) {
    const prompt = request.prompt, dir = request.dir
    if (prompt.includes('Прочитай все проекты и напиши договорённость')) {
      agreeCalls++
      yield say(json((hooks.agreement ?? (() => AGREEMENT))(agreeCalls)))
      yield end
      return
    }
    if (prompt.includes('Проверь все части вместе')) {
      jointCalls++
      yield say(json((hooks.joint ?? (() => ({ criteria: [{ n: 1, met: 'yes', how: 'проверил страницу и сервер' }], findings: [] })))(jointCalls)))
      yield end
      return
    }
    if (prompt.startsWith('Ты ведущий команды')) {
      yield say(hooks.plan ?? PLAN)
      yield end
      return
    }
    if (prompt.startsWith('Ты проверяющий')) {
      yield say(FINE)
      yield end
      return
    }
    buildCalls++
    const extra = hooks.build?.(dir, buildCalls) ?? ''
    writeFileSync(join(dir, 'result.txt'), `сделано в ${dir}\n`)
    yield say(`Сделал.\n${extra}BATON: DONE`)
    yield end
  }
  const w = world({ ai: script }, {
    teams: { default: ['ai'] },
    roles: { lead: { agents: ['ai'] }, builder: { agents: ['ai'] }, reviewer: { agents: ['ai'] } },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
      ...(hooks.crews ?? {}),
    },
  }, undefined, 1000)
  w.runner.start()
  return { ...w, agreeCalls: () => agreeCalls, jointCalls: () => jointCalls }
}

test('a goal of two crews agrees, makes ordered parts, checks them together and is accepted whole', async () => {
  const dirA = folder(), dirB = folder()
  const w = goalWorld(dirA, dirB)
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт должен показывать людей с сервера' })
  assert.equal(goal.mode, 'goal')
  assert.deepEqual(goal.crews, ['front', 'back'])
  assert.equal(goal.crew, 'front')
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.state, 'done', ready.note)
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  const parts = w.store.goalParts(goal.id)
  assert.equal(parts.length, 2)
  assert.deepEqual(parts.map(part => part.crew).sort(), ['back', 'front'])
  assert.ok(parts.every(part => part.goal === goal.id && part.agreed?.includes('GET /people')))
  assert.ok(parts.every(part => part.state === 'done'))
  const front = parts.find(part => part.crew === 'front')!
  const back = parts.find(part => part.crew === 'back')!
  assert.deepEqual(back.after, [front.id])
  assert.ok(back.createdAt >= front.updatedAt, 'the second part was started only after the first one was ready')
  // Copies have the work, project folders do not.
  assert.ok(!existsSync(join(dirA, 'result.txt')) && !existsSync(join(dirB, 'result.txt')))
  assert.equal(readFileSync(join(front.dir, 'result.txt'), 'utf8'), `сделано в ${front.dir}\n`)
  // The root is not a task of a crew, its parts are ordinary tasks of their crews.
  const graph = buildGraph(getConfig(), w.store, w.health)
  assert.ok(graph.crews.every(crew => crew.task?.id !== goal.id && crew.inbox.every(item => item.id !== goal.id)))
  const view = graph.goals?.find(item => item.id === goal.id)
  assert.ok(view)
  assert.equal(view.state, 'done')
  assert.equal(view.awaits, 'accept')
  assert.equal(view.parts.length, 2)
  // Agree and joint read all project folders, the joint check also all copies.
  const agreeCall = w.calls.find(call => call.prompt.includes('Прочитай все проекты и напиши договорённость'))!
  const jointCall = w.calls.find(call => call.prompt.includes('Проверь все части вместе'))!
  assert.deepEqual(agreeCall.reads, [dirA, dirB])
  assert.equal(agreeCall.readonly, true)
  assert.equal(jointCall.readonly, true)
  assert.ok(jointCall.reads?.includes(dirA) && jointCall.reads?.includes(dirB) && jointCall.reads?.includes(front.dir) && jointCall.reads?.includes(back.dir))
  // Whole-goal handover and acceptance.
  const card = await w.runner.handover(goal.id)
  assert.equal(card.goal?.parts.length, 2)
  assert.ok(card.facts.length && card.facts.every(({ text, item, met, good }) => item && text.startsWith(item) && met === 'yes' && good), JSON.stringify(card.facts))
  assert.ok(card.goal?.parts.every(part => part.crew && part.crewName && part.project && part.to === 'folder' && Array.isArray(part.along) && Array.isArray(part.lost)))
  const accepted = await w.runner.accept(goal.id)
  assert.equal(accepted.goalState?.phase, 'accepted')
  assert.equal(accepted.state, 'done')
  assert.ok(existsSync(join(dirA, 'result.txt')) && existsSync(join(dirB, 'result.txt')))
  await worktrees(dirA)
  await w.until(goal.id, 'done')
  // Reject of an accepted goal and accept or reject of a part are refused.
  await assert.rejects(w.runner.reject(goal.id), /принято/)
  await assert.rejects(w.runner.accept(front.id), /отдельно/)
  await assert.rejects(w.runner.reject(front.id), /отдельно/)
})

test('a goal asks the owner when the lead needs answers, and turns into one ordinary task when one crew is enough', async () => {
  const dirA = folder(), dirB = folder()
  const w = goalWorld(dirA, dirB, {
    agreement: call => call === 1 ? { questions: ['Какой адрес сервера?'] } : { one: 'Бэк' },
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сделай общее дело' })
  const asked = await w.until(goal.id, 'stopped')
  assert.equal(asked.asks, 'answer')
  assert.match(asked.note ?? '', /Какой адрес сервера\?/)
  // The owner answers: the same goal goes on and the answer reaches the next agreement pass.
  w.runner.say(goal.id, 'Адрес http://localhost:8080')
  await w.seen(2)
  const done = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(done.goalState?.one?.crew, 'back')
  const ordinary = w.store.getTask(done.goalState!.one!.task)!
  assert.equal(ordinary.crew, 'back')
  assert.equal(ordinary.goal, undefined)
  assert.equal(w.store.goalParts(goal.id).length, 0)
  assert.ok(w.calls.some(call => call.prompt.includes('http://localhost:8080')))
})

test('the agreement is in every step of a part, including review and a joint finding fix', async () => {
  const dirA = folder(), dirB = folder()
  const w = goalWorld(dirA, dirB, {
    plan: PLAN_REVIEW,
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'always' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
    },
    joint: call => call === 1
      ? { criteria: [{ n: 1, met: 'no', how: 'нет запроса' }], findings: [{ crew: 'Фронт', serious: true, file: 'site.ts', text: 'Нет запроса к серверу' }] }
      : { criteria: [{ n: 1, met: 'yes', how: 'запрос есть' }], findings: [] },
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  const front = w.store.goalParts(goal.id).find(part => part.crew === 'front')!
  const agreementWord = 'Сайт берёт людей у сервера по GET /people.'
  assert.ok(w.calls.filter(call => call.dir === front.dir).every(call => call.prompt.includes(`## Договорённость команд\n${w.store.getTask(front.id)!.agreed}`)))
  assert.ok(w.calls.filter(call => call.prompt.includes('Ты ведущий команды')).every(call => call.prompt.includes(agreementWord)))
  assert.ok(w.calls.filter(call => call.dir === front.dir).length >= 4, 'plan, build, review and fix ran in the copy')
  assert.ok(w.calls.filter(call => call.dir === front.dir).every(call => call.prompt.includes(agreementWord)))
  assert.ok(w.calls.filter(call => call.prompt.startsWith('Ты проверяющий')).every(call => call.prompt.includes(agreementWord)))
  const fixCalls = w.calls.filter(call => call.prompt.includes('Нет запроса к серверу'))
  assert.ok(fixCalls.length > 0)
  assert.ok(fixCalls.every(call => call.prompt.includes(agreementWord)))
  // The finding came from the common lead, not from the owner.
  const findingEntry = w.store.journal(front.id).find(entry => entry.agent === 'baton' && entry.kind === 'note')
  assert.ok(findingEntry)
  assert.match(findingEntry.text, /^Общий ведущий передал: /)
  assert.match(findingEntry.text, /site\.ts/)
  assert.ok(!w.store.journal(front.id).some(entry => entry.kind === 'user' && entry.agent === 'user' && entry.text.includes('Общий ведущий передал')), 'not the words of the owner')
  // Its own story in the talk is not the owner's words.
  const rows = talkOf(w.store, front, 100).rows
  assert.ok(rows.every(row => !(row.who.name === 'Вы' && row.text.includes('Общий ведущий передал'))))
  assert.ok(rows.some(row => row.who.name === 'baton' && row.text.includes('Общий ведущий передал')))
})

test('findings of the second round stop the goal without a third round', async () => {
  const dirA = folder(), dirB = folder()
  const w = goalWorld(dirA, dirB, {
    joint: () => ({ criteria: [{ n: 1, met: 'no', how: 'всё ещё нет' }], findings: [{ crew: 'front', serious: true, text: 'Нет запроса' }] }),
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ended = await w.until(goal.id, 'stopped', 'failed', 'done')
  assert.equal(ended.state, 'stopped')
  assert.equal(ended.goalState?.rounds, 2)
  assert.match(ended.goalState?.error ?? '', /втором круге/)
  assert.equal(w.jointCalls(), 2)
})

test('owner say edits the agreement at most twice', async () => {
  const dirA = folder(), dirB = folder()
  const w = goalWorld(dirA, dirB, {
    agreement: call => call === 1 ? AGREEMENT : AGREEMENT_2,
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  await w.until(goal.id, 'done')
  assert.equal(w.store.getTask(goal.id)!.goalState?.version, 1)
  w.runner.say(goal.id, 'Адрес поменялся на GET /api/people')
  let second = w.store.getTask(goal.id)!
  for (let i = 0; i < 4000 && !(second.goalState?.version === 2 && second.goalState.phase === 'accept' && second.state === 'done'); i++) {
    await new Promise(done => setTimeout(done, 5))
    second = w.store.getTask(goal.id)!
  }
  assert.equal(second.goalState?.version, 2)
  assert.equal(second.goalState?.agreement?.text, AGREEMENT_2.text)
  assert.equal(w.agreeCalls(), 2)
  // One more word is refused, and the work that is ready stays so.
  assert.throws(() => w.runner.say(goal.id, 'Ещё одна правка'), /2 раза/)
  await new Promise(done => setTimeout(done, 60))
  assert.deepEqual(w.store.getTask(goal.id), second)
  assert.equal(w.agreeCalls(), 2)
  assert.equal((await w.runner.accept(goal.id)).goalState?.phase, 'accepted')
})

test('a goal that the owner has stopped stays so with its parts, and his words begin it anew', async () => {
  const dirA = folder(), dirB = folder()
  let goalId = '', stops = 0
  const w = goalWorld(dirA, dirB, {
    agreement: call => call === 1 ? AGREEMENT : AGREEMENT_2,
    build: () => {
      if (!stops++) w.runner.stop(goalId)
      return ''
    },
  })
  goalId = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' }).id
  const stopped = await w.until(goalId, 'stopped')
  assert.match(stopped.goalState?.error ?? '', /остановил владелец/)
  await sleep(100)
  assert.equal(w.store.getTask(goalId)!.state, 'stopped')
  assert.ok(w.store.goalParts(goalId).every(part => part.state === 'stopped'))
  w.runner.say(goalId, 'Адрес теперь GET /api/people')
  const ready = await w.until(goalId, 'done')
  assert.deepEqual([ready.goalState?.phase, ready.goalState?.version, ready.goalState?.error], ['accept', 2, undefined])
})

test('a hint of the owner helps the common lead that could not write the agreement', async () => {
  const w = goalWorld(folder(), folder(), { agreement: call => call < 3 ? { text: 'без частей' } : AGREEMENT })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const stopped = await w.until(goal.id, 'stopped')
  assert.ok(stopped.goalState?.error)
  w.runner.say(goal.id, 'Раздели на страницу и сервер')
  assert.equal((await w.until(goal.id, 'done')).goalState?.phase, 'accept')
})

test('a crew that asks the owner inside its part does not end the goal', async () => {
  const w = goalWorld(folder(), folder(), { plan: json({ questions: ['Какой порт?'] }) })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  let part = w.store.goalParts(goal.id)[0]
  for (let i = 0; i < 2000 && part?.asks !== 'answer'; i++) { await sleep(5); part = w.store.goalParts(goal.id)[0] }
  assert.equal(part?.asks, 'answer')
  await sleep(50)
  const root = w.store.getTask(goal.id)!
  assert.notEqual(root.state, 'stopped')
  assert.equal(root.goalState?.error, undefined)
  assert.match(root.answer ?? '', /Ждёт вашего ответа команда «Фронт»/)
})

test('parts use only their own crew bans, and the order after is kept', async () => {
  const dirA = folder(), dirB = folder()
  const script: Script = function* (request) {
    const prompt = request.prompt, dir = request.dir
    if (prompt.includes('Прочитай все проекты и напиши договорённость')) { yield say(json(AGREEMENT)); yield end; return }
    if (prompt.includes('Проверь все части вместе')) { yield say(json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })); yield end; return }
    if (prompt.startsWith('Ты ведущий команды')) { yield say(PLAN); yield end; return }
    if (prompt.startsWith('Ты проверяющий')) { yield say(FINE); yield end; return }
    writeFileSync(join(dir, 'result.txt'), `${dir}\n`)
    yield* DONE
  }
  const w = world({ a1: script, a2: script, a3: script }, {
    teams: { default: ['a1', 'a2', 'a3'] },
    roles: { lead: { agents: ['a1', 'a2', 'a3'] }, builder: { agents: ['a1', 'a2'] }, reviewer: { agents: ['a1', 'a2'] } },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', exclude: ['agent:a2'], limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', exclude: ['agent:a1'], limits: { review: 'never' } },
    },
  }, undefined, 1000)
  w.runner.start()
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  const parts = w.store.goalParts(goal.id)
  const front = parts.find(part => part.crew === 'front')!
  const back = parts.find(part => part.crew === 'back')!
  assert.ok(back.createdAt >= front.updatedAt)
  for (const part of parts) {
    const used = new Set(w.store.steps(part.id).flatMap(step => w.store.legs(step.id)).map(leg => leg.agent))
    assert.ok(used.size > 0)
    if (part.crew === 'front') assert.ok(!used.has('a2'), 'front must not use a2')
    if (part.crew === 'back') assert.ok(!used.has('a1'), 'back must not use a1')
  }
  // The common lead reads both projects, so what either of them has banned is not for him.
  const leads = w.store.steps(goal.id).flatMap(step => w.store.legs(step.id)).map(leg => leg.agent)
  assert.deepEqual([leads.length, ...new Set(leads)], [2, 'a3'])
})

test('parts always land in their project folder on acceptance, even when a crew prefers a branch', async () => {
  const dirA = folder(), dirB = folder()
  const w = goalWorld(dirA, dirB, {
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'branch', limits: { review: 'never' } },
    },
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  const parts = w.store.goalParts(goal.id)
  assert.ok(parts.length === 2 && parts.every(part => part.copy?.to === 'folder'))
  await w.runner.accept(goal.id)
  assert.ok(existsSync(join(dirA, 'result.txt')) && existsSync(join(dirB, 'result.txt')))
  await worktrees(dirA)
  await worktrees(dirB)
})

test('owner say during parts makes version 2, stops and replaces old parts, and no third version', async () => {
  const dirA = folder(), dirB = folder()
  let goalId = '', asked = false, oldParts: string[] = []
  const w = goalWorld(dirA, dirB, {
    agreement: call => call === 1 ? AGREEMENT : AGREEMENT_2,
    build: () => {
      if (!asked && goalId) {
        asked = true
        oldParts = w.store.goalParts(goalId).map(part => part.id)
        w.runner.say(goalId, 'Поменяй адрес на GET /api/people')
      }
      return ''
    },
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  goalId = goal.id
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  assert.equal(ready.goalState?.version, 2)
  assert.equal(w.agreeCalls(), 2)
  assert.ok(oldParts.length > 0)
  const parts = w.store.goalParts(goal.id)
  assert.equal(parts.length, 2)
  assert.ok(parts.every(part => !oldParts.includes(part.id)))
  assert.ok(parts.every(part => part.agreed?.includes('GET /api/people')))
  for (const id of oldParts) {
    const old = w.store.getTask(id)!
    assert.equal(old.goal, undefined, 'old part is detached from the goal')
    assert.equal(old.copy?.end, 'rejected')
    assert.equal(old.state, 'stopped')
    for (let i = 0; i < 300 && existsSync(old.dir); i++) await sleep(5)
    assert.equal(existsSync(old.dir), false, 'old copy is removed')
  }
  // The second version is the last: one more word is refused and changes nothing.
  assert.throws(() => w.runner.say(goal.id, 'Ещё одна правка'), /2 раза/)
  await sleep(50)
  assert.deepEqual(w.store.getTask(goal.id), ready)
  assert.equal(w.agreeCalls(), 2)
})

test('a part that blocks on the agreement stops at once without trying another agent, and the lead makes a new version', async () => {
  const dirA = folder(), dirB = folder()
  let agreeCalls = 0, blocked = false, blockedPart = ''
  const script: Script = function* (request) {
    const prompt = request.prompt, dir = request.dir
    if (prompt.includes('Прочитай все проекты и напиши договорённость')) {
      agreeCalls++
      yield say(json(agreeCalls === 1 ? AGREEMENT : AGREEMENT_2))
      yield end
      return
    }
    if (prompt.includes('Проверь все части вместе')) { yield say(json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })); yield end; return }
    if (prompt.startsWith('Ты ведущий команды')) { yield say(PLAN); yield end; return }
    if (prompt.startsWith('Ты проверяющий')) { yield say(FINE); yield end; return }
    if (!blocked && dir !== dirA && dir !== dirB) {
      blocked = true
      blockedPart = (request.env?.BATON_TASK ?? '').replace(/-\d+$/, '')
      yield say('BATON: BLOCKED Договорённость: не понятно, какой адрес сервера')
      yield end
      return
    }
    writeFileSync(join(dir, 'result.txt'), 'сделано\n')
    yield* DONE
  }
  const w = world({ a1: script, a2: script }, {
    teams: { default: ['a1', 'a2'] },
    roles: { lead: { agents: ['a1', 'a2'] }, builder: { agents: ['a1', 'a2'] }, reviewer: { agents: ['a1', 'a2'] } },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
    },
  }, undefined, 1000)
  w.runner.start()
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  assert.equal(agreeCalls, 2)
  assert.ok(blockedPart)
  // The part did not try another agent after the block.
  const agents = new Set(w.store.steps(blockedPart).flatMap(step => w.store.legs(step.id)).map(leg => leg.agent))
  assert.equal(agents.size, 1, [...agents].join(', '))
  // The new agreement pass knows what the part said.
  const second = w.calls.filter(call => call.prompt.includes('Прочитай все проекты и напиши договорённость'))[1]
  assert.ok(second)
  assert.match(second.prompt, /Прежняя договорённость/)
  assert.match(second.prompt, /не понятно, какой адрес сервера/)
})

test('a part that blocks on the second agreement version stops the goal with its reason', async () => {
  const dirA = folder(), dirB = folder()
  let agreeCalls = 0
  const script: Script = function* (request) {
    const prompt = request.prompt, dir = request.dir
    if (prompt.includes('Прочитай все проекты и напиши договорённость')) {
      agreeCalls++
      yield say(json(agreeCalls === 1 ? AGREEMENT : AGREEMENT_2))
      yield end
      return
    }
    if (prompt.startsWith('Ты ведущий команды')) { yield say(PLAN); yield end; return }
    if (prompt.startsWith('Ты проверяющий')) { yield say(FINE); yield end; return }
    if (dir !== dirA && dir !== dirB) {
      yield say('BATON: BLOCKED Договорённость: не понятно, какой адрес сервера')
      yield end
      return
    }
    writeFileSync(join(dir, 'result.txt'), 'сделано\n')
    yield* DONE
  }
  const w = world({ a1: script }, {
    teams: { default: ['a1'] },
    roles: { lead: { agents: ['a1'] }, builder: { agents: ['a1'] }, reviewer: { agents: ['a1'] } },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
    },
  }, undefined, 1000)
  w.runner.start()
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const stopped = await w.until(goal.id, 'stopped', 'done', 'failed')
  assert.equal(stopped.state, 'stopped')
  assert.equal(agreeCalls, 2)
  assert.match(stopped.goalState?.error ?? '', /не понятно, какой адрес сервера/)
})

test('a long agreement is read as a whole, not the end of it alone', async () => {
  const dirA = folder(), dirB = folder()
  const long = { ...AGREEMENT, parts: AGREEMENT.parts.map((part: { text: string }) => ({ ...part, text: `${part.text} ${'Подробность. '.repeat(250)}` })) }
  const w = goalWorld(dirA, dirB, { agreement: () => long, joint: () => ({ criteria: [{ n: 1, met: 'yes', how: 'ок' }], findings: [] }) })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  assert.equal(w.agreeCalls(), 1)
})

test('a bad agreement or joint answer is asked for once more with the reason, then the goal stops', async () => {
  const dirA = folder(), dirB = folder()
  const w = goalWorld(dirA, dirB, {
    agreement: call => call === 1 ? { parts: [] } : AGREEMENT,
    joint: call => call === 1 ? { criteria: [], findings: [] } : { criteria: [{ n: 1, met: 'yes', how: 'ок' }], findings: [] },
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  assert.equal(w.agreeCalls(), 2)
  assert.equal(w.jointCalls(), 2)
  const agrees = w.calls.filter(call => call.prompt.includes('Прочитай все проекты и напиши договорённость'))
  assert.match(agrees[1].prompt, /Ответ не годится/)
  const joints = w.calls.filter(call => call.prompt.includes('Проверь все части вместе'))
  assert.match(joints[1].prompt, /Ответ не годится/)

  const dirC = folder(), dirD = folder()
  const badAgree = goalWorld(dirC, dirD, { agreement: () => ({ parts: [] }) })
  const goal2 = badAgree.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const stopped = await badAgree.until(goal2.id, 'stopped', 'done', 'failed')
  assert.equal(stopped.state, 'stopped')
  assert.match(stopped.goalState?.error ?? '', /не написал договорённость/)
  assert.equal(badAgree.agreeCalls(), 2)

  const dirE = folder(), dirF = folder()
  const badJoint = goalWorld(dirE, dirF, { joint: () => ({ criteria: [], findings: [] }) })
  const goal3 = badJoint.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const stoppedJoint = await badJoint.until(goal3.id, 'stopped', 'done', 'failed')
  assert.equal(stoppedJoint.state, 'stopped')
  assert.match(stoppedJoint.goalState?.error ?? '', /Общая проверка не удалась/)
  assert.equal(badJoint.jointCalls(), 2)
})

test('a goal root and its common lead do not hold the first crew and are not in its graph task or inbox', async () => {
  const dirA = folder(), dirB = folder()
  let release: () => void = () => {}
  const gate = new Promise<void>(done => { release = done })
  const script: Script = async function* (request) {
    const prompt = request.prompt, dir = request.dir
    if (prompt.includes('Прочитай все проекты и напиши договорённость')) {
      yield say(json(AGREEMENT))
      await gate
      yield end
      return
    }
    if (prompt.includes('Проверь все части вместе')) { yield say(json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })); yield end; return }
    if (prompt.startsWith('Ты ведущий команды')) { yield say(PLAN); yield end; return }
    if (prompt.startsWith('Ты проверяющий')) { yield say(FINE); yield end; return }
    writeFileSync(join(dir, 'result.txt'), 'сделано\n')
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
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  await w.seen(1)
  const ordinary = w.runner.submit({ dir: dirA, prompt: 'Обычная задача', crew: 'front', mode: 'solo' })
  const done = await w.until(ordinary.id, 'done', 'stopped', 'failed')
  assert.equal(done.state, 'done', done.note)
  // The common lead is still writing the agreement while the first crew's ordinary task has finished.
  assert.equal(w.store.getTask(goal.id)?.goalState?.phase, 'agree')
  const graph = buildGraph(getConfig(), w.store, w.health)
  for (const crew of graph.crews) {
    assert.notEqual(crew.task?.id, goal.id)
    assert.ok(crew.inbox.every(item => item.id !== goal.id))
    assert.ok(crew.recent.every(item => item.id !== goal.id))
  }
  assert.ok(graph.attention.every(item => item.task !== goal.id))
  const row = boardOf(getConfig(), w.store, w.health).find(row => row.id === goal.id)
  assert.deepEqual([row?.goal, row?.crewName, row?.who, row?.group], [true, 'Общее дело', 'Фронт, Бэк', 'work'])
  release()
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  // Now it waits for the owner, and he is told so wherever he looks.
  assert.deepEqual(buildGraph(getConfig(), w.store, w.health).attention.filter(({ task }) => task === undefined).map(({ goal, action }) => [goal, action]), [[goal.id, 'accept']])
  assert.deepEqual(boardOf(getConfig(), w.store, w.health).filter(({ group, goal }) => goal && group === 'owner').map(({ id, fromOwner }) => [id, fromOwner]), [[goal.id, 'Принять']])
  const [part] = w.store.goalParts(goal.id)
  const [first] = talkOf(w.store, part!, 50).rows
  assert.deepEqual([first!.who.name, first!.kind], ['Общий ведущий', 'says'], 'the owner has not said these words')
})

test('parts exchange TELL through goal links, and talk rows keep crew ids', async () => {
  const dirA = folder(), dirB = folder()
  let told = false
  const w = goalWorld(dirA, dirB, {
    build: dir => {
      if (!told && dir.includes(basename(dirA))) {
        told = true
        return 'BATON: TELL «Бэк» Поле name теперь firstName\n'
      }
      return ''
    },
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  const front = w.store.goalParts(goal.id).find(part => part.crew === 'front')!
  const receiving = w.store.goalParts(goal.id).find(part => part.crew === 'back')!
  const news = w.store.newsOf(front.id)
  assert.ok(news.some(item => item.from === 'front' && item.to === 'back' && item.text.includes('firstName')), JSON.stringify(news))
  const row = talkOf(w.store, receiving, 100).rows.find(item => item.kind === 'pass' && item.text.includes('firstName'))
  assert.ok(row)
  assert.equal(row.who.id, 'front')
  assert.equal(row.to?.id, 'back')
})

test('a part of a goal does not hear TELL or ASK from a part whose bans it does not share', async () => {
  const dirA = folder(), dirB = folder()
  const w = goalWorld(dirA, dirB, {
    crews: { front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' }, exclude: ['provider:ghost'] } },
    build: dir => dir.includes(basename(dirA)) ? 'BATON: TELL «Бэк» Поле name теперь firstName\nBATON: ASK «Бэк» какой порт?\n' : '',
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  const front = w.store.goalParts(goal.id).find(part => part.crew === 'front')!
  const back = w.store.goalParts(goal.id).find(part => part.crew === 'back')!
  // Nothing has come through: no news row, nothing in the receiver's journal or task, no extra step.
  assert.deepEqual(w.store.newsOf(front.id), [])
  assert.ok(!w.store.journal(back.id).some(entry => entry.text.includes('firstName')), JSON.stringify(w.store.journal(back.id)))
  assert.ok(!w.store.journal(back.id).some(entry => entry.text.includes('порт')))
  assert.deepEqual(w.store.steps(back.id).map(({ step }) => step), ['plan', 'build'], 'the receiver has no extra step')
  // The sender has heard why; the same words for TELL and ASK are written once.
  const said = [front, ...w.store.steps(front.id)].flatMap(({ id }) => w.store.journal(id))
    .filter(entry => entry.agent === 'baton' && entry.kind === 'aside').map(entry => entry.text)
  assert.deepEqual(said.filter(text => text === 'Не передано команде «Бэк»: ей нельзя знать об этой работе.'),
    ['Не передано команде «Бэк»: ей нельзя знать об этой работе.'], JSON.stringify(said))
})

test('parts whose crews share the ban still exchange TELL through goal links', async () => {
  const dirA = folder(), dirB = folder()
  let told = false
  const w = goalWorld(dirA, dirB, {
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' }, exclude: ['provider:ghost'] },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' }, exclude: ['provider:ghost'] },
    },
    build: dir => {
      if (!told && dir.includes(basename(dirA))) {
        told = true
        return 'BATON: TELL «Бэк» Поле name теперь firstName\n'
      }
      return ''
    },
  })
  const goal = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const ready = await w.until(goal.id, 'done', 'stopped', 'failed')
  assert.equal(ready.goalState?.phase, 'accept', ready.note)
  const front = w.store.goalParts(goal.id).find(part => part.crew === 'front')!
  const receiving = w.store.goalParts(goal.id).find(part => part.crew === 'back')!
  const news = w.store.newsOf(front.id)
  assert.ok(news.some(item => item.from === 'front' && item.to === 'back' && item.text.includes('firstName')), JSON.stringify(news))
  const row = talkOf(w.store, receiving, 100).rows.find(item => item.kind === 'pass' && item.text.includes('firstName'))
  assert.ok(row)
})
