import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { getConfig } from '../src/config.ts'
import { buildGraph } from '../src/graph.ts'
import { GOAL_TEXT_MAX } from '../src/goal.ts'
import type { Task } from '../src/types.ts'
import { DONE, end, folder, say, sleep, world } from './world.ts'
import type { Script } from './world.ts'

// What the owner does with a common goal, what he may lose by it and what may go wrong on the way.

const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'
const agreement = (patch: object = {}) => ({
  text: 'Сайт берёт людей у сервера по GET /people.',
  parts: [
    { crew: 'front', title: 'Страница', text: 'Покажи людей', after: [] },
    { crew: 'back', title: 'Сервер', text: 'Отдай людей', after: [] },
  ],
  done: ['Сайт показывает людей с сервера'],
  ...patch,
})
const PLAN = json({ steps: [{ who: 'Мастер', title: 'Сделай', text: 'Сделай часть', after: [] }], done: ['Часть сделана'], review: false })
const passed = { criteria: [{ n: 1, met: 'yes', how: 'проверил' }], findings: [] }
const finding = (serious: boolean, text = 'Кнопка серая') => ({ criteria: [{ n: 1, met: 'yes', how: 'проверил' }], findings: [{ crew: 'back', serious, text }] })

type Made = string | undefined | void
interface Hooks {
  agree?: (call: number, signal: AbortSignal) => object | Promise<object>
  joint?: (call: number, signal: AbortSignal) => object | Promise<object>
  /** What the crew writes; the words it returns are said instead of the usual ones. */
  front?: (dir: string, call: number, signal: AbortSignal) => Made | Promise<Made>
  back?: (dir: string, call: number, signal: AbortSignal) => Made | Promise<Made>
  crews?: Record<string, object>
  config?: object
}

function goals(hooks: Hooks = {}) {
  const dirA = folder(), dirB = folder(), count = { agree: 0, joint: 0, front: 0, back: 0 }
  const script: Script = async function* ({ prompt, dir, signal }) {
    const call = (what: keyof typeof count) => ++count[what]
    if (prompt.includes('Прочитай все проекты и напиши договорённость')) yield say(json(await (hooks.agree ?? (() => agreement()))(call('agree'), signal)))
    else if (prompt.includes('Проверь все части вместе')) yield say(json(await (hooks.joint ?? (() => passed))(call('joint'), signal)))
    else if (prompt.startsWith('Ты ведущий команды')) yield say(PLAN)
    else {
      const crew = dir.includes(basename(dirA)) ? 'front' : 'back'
      const words = await (hooks[crew] ?? (() => undefined))(dir, call(crew), signal)
      if (!words) writeFileSync(join(dir, `${crew}.txt`), 'сделано\n')
      yield say(words || 'Сделал.\nBATON: DONE')
    }
    yield end
  }
  const w = world({ ai: script }, {
    teams: { default: ['ai'] },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
      ...hooks.crews,
    },
    ...hooks.config,
  }, undefined, 1000)
  w.runner.start()
  const id = w.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' }).id
  const root = () => w.store.getTask(id)!
  const part = (crew: string) => w.store.goalParts(id).find(one => one.crew === crew)!
  const wait = async (what: () => unknown, said = '') => {
    for (let i = 0; i < 4000; i++) {
      if (what()) return
      await sleep(5)
    }
    assert.fail(`${said} ${JSON.stringify([root().state, root().goalState, w.store.goalParts(id).map(({ crew, state, note }) => [crew, state, note])])}`)
  }
  const ready = () => wait(() => root().state === 'done' && root().goalState?.phase === 'accept', 'not ready')
  return { ...w, dirA, dirB, id, root, part, wait, ready, count, graph: () => buildGraph(getConfig(), w.store, w.health) }
}
const held = (signal: AbortSignal) => new Promise<void>(done => signal.aborted ? done() : signal.addEventListener('abort', () => done(), { once: true }))

test('a long agreement is read whole', async () => {
  const text = 'Адрес GET /people. '.repeat(150).trim(), long = 'Покажи людей. '.repeat(200).trim()
  assert.ok(text.length < GOAL_TEXT_MAX && text.length + long.length > 4000)
  const w = goals({ agree: () => agreement({ text, parts: [{ crew: 'front', title: 'Страница', text: long }, { crew: 'back', title: 'Сервер', text: long }] }) })
  await w.ready()
  assert.equal(w.root().goalState!.agreement!.text, text)
  assert.equal(w.count.agree, 1)
})

test('a crew that has stopped with a question waits for the owner, the other one works on, and his answer finishes the goal', async () => {
  const w = goals({ front: (_dir, call) => call === 1 ? 'Не знаю, что показать.\nBATON: BLOCKED какой список показать?' : undefined })
  await w.wait(() => w.part('front')?.state === 'stopped' && w.part('back')?.state === 'done')
  await sleep(50)
  assert.equal(w.root().goalState?.error, undefined)
  assert.equal(w.root().goalState?.phase, 'parts')
  assert.match(w.root().note ?? w.root().answer ?? '', /Фронт/)
  assert.ok(w.notes.some(text => text.includes('какой список')), 'the owner hears about it')
  w.runner.say(w.part('front').id, 'Покажи всех')
  await w.ready()
  assert.equal(w.count.back, 1, 'what was ready is not made again')
  assert.equal(w.count.agree, 1)
})

test('a goal that the owner has stopped goes on from where it stood', async () => {
  const w = goals({ front: async (_dir, call, signal) => call === 1 ? held(signal) : undefined })
  await w.wait(() => w.count.front === 1 && w.part('back')?.state === 'done')
  w.runner.stop(w.id)
  assert.equal(w.root().state, 'stopped')
  assert.equal(w.part('front').state, 'stopped')
  w.runner.resume(w.id)
  await w.ready()
  assert.deepEqual([w.count.agree, w.count.back], [1, 1])
})

test('a part that the owner lets go on takes the stopped goal and its neighbours along', async () => {
  const both = async (_dir: string, call: number, signal: AbortSignal) => call === 1 ? held(signal) : undefined
  const w = goals({ front: both, back: both })
  await w.wait(() => w.count.front === 1 && w.count.back === 1)
  // It is baton that stops the goal: the parts are not the ones the owner has stopped.
  ;(w.runner as any).stopGoal(w.root(), 'не вышло')
  assert.match(w.part('back').note!, /вместе с общим делом/)
  assert.doesNotMatch(w.part('back').note!, /владельцем/)
  w.runner.resume(w.part('front').id)
  await w.ready()
  assert.equal(w.root().goalState?.error, undefined)
})

test('a common check that has not worked out is made again alone', async () => {
  const w = goals({ joint: call => call <= 2 ? { nothing: true } : passed })
  await w.wait(() => w.root().goalState?.error)
  assert.doesNotMatch(w.root().goalState!.error!, /json|criteria|JSON/)
  w.runner.resume(w.id)
  await w.ready()
  assert.deepEqual([w.count.agree, w.count.front, w.count.back, w.count.joint], [1, 1, 1, 3])
})

test('a trifle does not hold the work: it is shown to the owner with it', async () => {
  const w = goals({ joint: () => finding(false) })
  await w.ready()
  assert.equal(w.count.joint, 1)
  assert.deepEqual(w.root().goalState!.findings?.map(({ text }) => text), ['Кнопка серая'])
  assert.equal((await w.runner.accept(w.id)).goalState?.phase, 'accepted')
})

test('after the last round the owner may take the work with its remarks, or have them mended once more', async () => {
  const w = goals({ joint: call => call < 3 ? finding(true, 'Нет запроса') : passed })
  await w.wait(() => w.root().goalState?.error)
  assert.equal(w.root().state, 'stopped')
  const view = w.graph().goals!.find(({ id }) => id === w.id)!
  assert.deepEqual([view.accept?.ready, view.awaits, view.joint?.outcome, view.joint?.findings?.length], [true, 'accept', 'failed', 1])
  const before = w.count.back
  w.runner.resume(w.id)
  await w.ready()
  assert.ok(w.count.back > before, 'the remarks went to the crew again')

  const other = goals({ joint: () => finding(true, 'Нет запроса') })
  await other.wait(() => other.root().goalState?.error)
  const taken = await other.runner.accept(other.id)
  assert.equal(taken.goalState?.phase, 'accepted')
  assert.ok(existsSync(join(other.dirA, 'front.txt')) && existsSync(join(other.dirB, 'back.txt')))
})

test('a part that has changed after the common check is checked with the others again', async () => {
  const w = goals()
  await w.ready()
  w.runner.say(w.part('front').id, 'Добавь заголовок')
  assert.equal(w.root().goalState?.phase, 'parts')
  await assert.rejects(w.runner.accept(w.id), /не готово/)
  await w.ready()
  assert.deepEqual([w.count.front, w.count.back, w.count.joint], [2, 1, 2])
})

test('words of the owner during the common check begin a new agreement', async () => {
  for (const waits of [false, true]) {
    let joints = 0
    const w = goals({ joint: async (_call, signal) => { if (!joints++) await held(signal); return passed } })
    await w.wait(() => joints === 1)
    if (waits) {
      const step = w.store.steps(w.id).find(({ step }) => step === 'joint')!
      w.store.updateTask(step.id, { state: 'waiting' })
    }
    w.runner.say(w.id, 'Адрес теперь GET /api/people')
    await w.wait(() => w.root().goalState?.version === 2)
    await w.ready()
    assert.equal(w.count.agree, 2)
  }
})

test('a word to a part while its goal is being accepted is refused, not lost', async () => {
  const w = goals()
  await w.ready()
  const front = w.part('front').id, taking = w.runner.accept(w.id)
  await w.wait(() => (w.runner as any).active.has(`accept:${w.id}`))
  assert.throws(() => w.runner.say(front, 'Ещё заголовок'), /реша|прини/i)
  await taking
})

test('a part that could not be returned stays known until it is really back', async () => {
  const w = goals()
  await w.ready()
  const runner = w.runner as any, real = runner.write.bind(runner)
  // The first folder is written, the second one refuses, and then the first refuses to go back.
  let broken = true, first = ''
  runner.write = async (task: string, dir: string, ...rest: unknown[]) => {
    if (broken && first) throw new Error('папка не дала записать')
    first ||= dir
    return real(task, dir, ...rest)
  }
  await assert.rejects(w.runner.accept(w.id), /Не удалось вернуть/)
  const file = join(first, first === w.dirA ? 'front.txt' : 'back.txt')
  assert.ok(existsSync(file))
  for (let i = 0; i < 2; i++) {
    await assert.rejects(w.runner.reject(w.id), new RegExp(basename(first)))
    assert.equal(w.root().goalState?.phase, 'accept')
  }
  // His words would begin the work anew and forget the folder.
  assert.throws(() => w.runner.say(w.id, 'Иначе'), /прошлая приёмка не закончилась/)
  assert.throws(() => w.runner.say(w.part('front').id, 'Иначе'), /прошлая приёмка не закончилась/)
  broken = false
  assert.equal((await w.runner.reject(w.id)).goalState?.phase, 'rejected')
  assert.equal(existsSync(file), false)
})

test('an edit of the owner in a folder that has got its part does not stop the repeated acceptance', async () => {
  const w = goals()
  await w.ready()
  const runner = w.runner as any, real = runner.write.bind(runner)
  let broken = true, first = ''
  runner.write = async (task: string, dir: string, ...rest: unknown[]) => {
    if (broken && first) throw new Error('папка не дала записать')
    first ||= dir
    return real(task, dir, ...rest)
  }
  await assert.rejects(w.runner.accept(w.id), /Не удалось вернуть/)
  broken = false
  const file = join(first, first === w.dirA ? 'front.txt' : 'back.txt')
  writeFileSync(file, 'правка владельца\n')
  assert.equal((await w.runner.accept(w.id)).goalState?.phase, 'accepted')
  assert.equal(readFileSync(file, 'utf8'), 'правка владельца\n')
  assert.ok(existsSync(join(w.dirA, 'front.txt')) && existsSync(join(w.dirB, 'back.txt')))
})

test('what git does not keep goes away with an acceptance that was called off', async () => {
  const ignored = (dir: string) => { writeFileSync(join(dir, '.gitignore'), 'data.json\n'); writeFileSync(join(dir, 'data.json'), '{}\n') }
  const w = goals({ front: ignored, back: ignored })
  await w.ready()
  const runner = w.runner as any, real = runner.write.bind(runner)
  let writes = 0
  runner.write = async (...rest: unknown[]) => {
    if (++writes === 2) throw new Error('папка не дала записать')
    return real(...rest)
  }
  await assert.rejects(w.runner.accept(w.id), /не дала записать/)
  assert.deepEqual([w.dirA, w.dirB].map(dir => existsSync(join(dir, 'data.json'))), [false, false])
  assert.equal((await w.runner.accept(w.id)).goalState?.phase, 'accepted')
  assert.deepEqual([w.dirA, w.dirB].map(dir => existsSync(join(dir, 'data.json'))), [true, true])
})

test('a goal whose crew or folder is gone stops with the reason, and the service starts', async () => {
  const w = goals({ front: async (_dir, _call, signal) => held(signal), agree: () => agreement({ parts: [{ crew: 'front', title: 'Страница', text: 'Покажи' }, { crew: 'back', title: 'Сервер', text: 'Отдай', after: [1] }] }) })
  await w.wait(() => w.count.front === 1)
  await w.runner.close()
  renameSync(w.dirB, `${w.dirB}-moved`)
  let front = 0
  const later = world({ ai: function* ({ dir }) { front++; writeFileSync(join(dir, 'front.txt'), 'x\n'); yield* DONE } }, {
    teams: { default: ['ai'] },
    crews: { front: { name: 'Фронт', project: w.dirA, copy: 'folder', limits: { review: 'never' } }, back: { name: 'Бэк', project: w.dirB, copy: 'folder', limits: { review: 'never' } } },
  }, { store: w.store }, 1000)
  later.runner.start()
  await w.wait(() => w.root().goalState?.error)
  assert.match(w.root().goalState!.error!, /папка проекта команды «Бэк» не найдена/)
  // It is there again, and the goal goes on.
  renameSync(`${w.dirB}-moved`, w.dirB)
  later.runner.resume(w.id)
  await w.wait(() => w.part('back')?.state === 'done')
  assert.ok(front)
})

test('one goal that cannot be read does not keep the runner from starting', async () => {
  const w = goals({ agree: async (_call, signal) => { await held(signal); return agreement() } })
  await w.wait(() => w.count.agree === 1)
  await w.runner.close()
  const next = world({ ai: function* () { yield* DONE } }, { crews: { solo: { name: 'Соло', project: folder(), limits: { review: 'never' } } } }, { store: w.store }, 1000)
  assert.doesNotThrow(() => next.runner.start())
  await w.wait(() => w.root().goalState?.error)
  assert.match(w.root().goalState!.error!, /нет команды/)
})

test('a work project of any crew keeps the common lead away', async () => {
  const w = goals({ joint: async (_call, signal) => { await held(signal); return passed } })
  await w.wait(() => w.count.joint === 1)
  w.runner.stop(w.id)
  const path = join(process.env.BATON_HOME!, 'config.json'), config = JSON.parse(readFileSync(path, 'utf8'))
  config.projects = { [w.dirB]: { work: true } }
  writeFileSync(path, JSON.stringify(config))
  w.runner.resume(w.id)
  assert.match(w.root().goalState?.error ?? '', /«Бэк» работает в рабочем проекте/)
  await sleep(50)
  assert.equal(w.count.joint, 1)
})

test('an ordinary task of a crew knows nothing of the goal its crew is in', async () => {
  const w = goals({ front: async (_dir, _call, signal) => held(signal), back: async (_dir, _call, signal) => held(signal) })
  await w.wait(() => w.count.front === 1 && w.count.back === 1)
  const runner = w.runner as any
  const plain = { ...w.part('front'), id: 'plain', goal: undefined } as Task
  assert.deepEqual(runner.talking(w.part('front')).map(({ to }: { to: string }) => to).sort(), ['back', 'front'])
  assert.deepEqual(runner.talking(plain), [])
})

test('a goal for which one crew was enough stops, goes on and ends with its task', async () => {
  const w = goals({ agree: () => ({ one: 'Фронт' }), front: async (_dir, call, signal) => call === 1 ? held(signal) : undefined })
  await w.wait(() => w.count.front === 1)
  const one = w.root().goalState!.one!.task
  w.runner.stop(one)
  assert.equal(w.root().state, 'stopped')
  assert.equal(w.graph().goals!.find(({ id }) => id === w.id)?.state, 'stopped')
  w.runner.resume(w.id)
  await w.wait(() => w.store.getTask(one)!.state === 'done' && w.root().state === 'done')
})

test('undo of a goal names the tasks that are to be undone', async () => {
  const w = goals()
  await w.ready()
  await assert.rejects(w.runner.undo(w.id), /отклоните дело/)
  await w.runner.accept(w.id)
  await assert.rejects(w.runner.undo(w.id), (error: Error) => [w.part('front'), w.part('back')].every(({ id }) => error.message.includes(id)))
  await w.runner.undo(w.part('front').id)
  assert.equal(existsSync(join(w.dirA, 'front.txt')), false)
})

test('the owner is told when a project has changed while the common lead was reading it', async () => {
  let dirB = ''
  const w = goals({ joint: () => { writeFileSync(join(dirB, 'a.txt'), 'чужое\n'); return passed } })
  dirB = w.dirB
  await w.ready()
  const { facts } = await w.runner.handover(w.id)
  assert.ok(facts.some(({ text }) => text.includes(`${basename(dirB)}/a.txt`)), JSON.stringify(facts))
})

test('undo keeps what the owner has written at the very moment a part was put into the folder', async () => {
  const dir = folder()
  const steps = ['one.txt', 'two.txt'].map(name => ({ who: 'Мастер', title: name, text: `Сделай ${name}`, after: [] }))
  const w = world({ ai: async function* ({ prompt, dir: place }) {
    if (prompt.startsWith('Ты ведущий команды')) { yield say(json({ steps, done: ['Готово'], review: false })); yield end; return }
    writeFileSync(join(place, prompt.includes('Сделай one.txt') ? 'one.txt' : 'two.txt'), 'сделано\n')
    yield* DONE
  } }, { teams: { default: ['ai'] }, crews: { solo: { name: 'Соло', project: dir, limits: { review: 'never' } } } }, undefined, 1000)
  let said = false
  w.store.on('task', ({ writing }) => {
    if (!writing || said) return
    said = true
    writeFileSync(join(dir, 'a.txt'), 'слова владельца\n')
  })
  w.runner.start()
  const task = w.runner.submit({ crew: 'solo', dir, prompt: 'Сделай два файла' })
  await w.until(task.id, 'done')
  assert.ok(said)
  await w.runner.undo(task.id)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'слова владельца\n')
  assert.deepEqual([existsSync(join(dir, 'one.txt')), existsSync(join(dir, 'two.txt'))], [false, false])
})

test('undo keeps what the owner has written in the folder while parts worked in copies', async () => {
  const dir = folder()
  const steps = [['one.txt', []], ['two.txt', []]].map(([name]) => ({ who: 'Мастер', title: String(name), text: `Сделай ${name}`, after: [] }))
  let builds = 0
  const w = world({ ai: async function* ({ prompt, dir: place }) {
    if (prompt.startsWith('Ты ведущий команды')) { yield say(json({ steps, done: ['Готово'], review: false })); yield end; return }
    const n = ++builds
    if (n === 2) await sleep(400)
    if (n === 2) writeFileSync(join(dir, 'a.txt'), 'слова владельца\n')
    writeFileSync(join(place, prompt.includes('Сделай one.txt') ? 'one.txt' : 'two.txt'), 'сделано\n')
    yield* DONE
  } }, { teams: { default: ['ai'] }, crews: { solo: { name: 'Соло', project: dir, limits: { review: 'never' } } } }, undefined, 1000)
  w.runner.start()
  const task = w.runner.submit({ crew: 'solo', dir, prompt: 'Сделай два файла' })
  await w.until(task.id, 'done')
  assert.ok(existsSync(join(dir, 'one.txt')) && existsSync(join(dir, 'two.txt')))
  await w.runner.undo(task.id)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'слова владельца\n')
  assert.deepEqual([existsSync(join(dir, 'one.txt')), existsSync(join(dir, 'two.txt'))], [false, false])
  const note = w.store.journal(task.id).findLast(({ text }) => text.startsWith('Возвращено как было'))!.text
  assert.match(note, /one\.txt, two\.txt/)
  const ref = /refs\/baton\/\S+\/undo/.exec(note)![0]
  assert.match(execFileSync('git', ['ls-tree', '-r', '--name-only', ref], { cwd: dir, encoding: 'utf8' }), /one\.txt/)
})
