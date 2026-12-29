import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { getConfig } from '../src/config.ts'
import { buildGraph } from '../src/graph.ts'
import type { AgentEvent, Graph, GraphCrew, Task } from '../src/types.ts'
import { demo, demoDesk, enliven, together } from '../web/demo.ts'
import { lastOf, pickSay, SAY_TEXTS, whereWords } from '../web/say.ts'
import { DONE, end, folder, say, sleep, world } from './world.ts'
import type { Script } from './world.ts'

const json = (value: unknown) => `Вот.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`
const answer = (value: unknown): AgentEvent[] => [say(json(value)), end]
const ONE = { steps: [{ who: 'Мастер', title: 'Всё', text: 'Сделай всё' }], done: ['Работает'] }
const FINE = { criteria: [{ n: 1, met: 'yes', how: 'проверил' }], findings: [] }

// Agents named after the roles, and one crew in the folder.
function crewWorld(dir: string, scripts: Record<string, Script>, config: Record<string, any> = {}) {
  const all: Record<string, Script> = { lead: () => answer(ONE), builder: () => DONE, reviewer: () => answer(FINE), ...scripts }
  const roles = Object.fromEntries((['lead', 'builder', 'reviewer'] as const).map(role => [role, { agents: Object.keys(all).filter(name => name.startsWith(role)) }]))
  const w = world(all, { roles, crews: { site: { name: 'Сайт', project: dir } }, ...config }, undefined, 1000)
  const graph = () => buildGraph(getConfig(), w.store, w.health)
  const crew = () => graph().crews.find(({ id }) => id === 'site')!
  return { ...w, graph, crew }
}

function gitProject(): string {
  const dir = folder()
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  writeFileSync(join(dir, 'a.txt'), 'было\n')
  git('add', '.')
  git('commit', '-qm', 'first')
  git('branch', '-M', 'main')
  return dir
}

// ---------- the shared rule ----------

type CrewTask = NonNullable<GraphCrew['task']>
const baseCrew = (patch: Partial<GraphCrew> = {}): GraphCrew => ({
  id: 'c1', name: 'Магазин мерча', project: 'shop', duty: '', exclude: [], agents: [], state: 'working',
  queued: 0, recent: [], inbox: [], members: [], edges: [], ...patch,
})
const baseTask = (patch: Partial<CrewTask> = {}): CrewTask => ({
  id: 't1', title: 'Скидки в корзине', state: 'running', step: 'Работа', startedAt: 1, ...patch,
})

test('whereWords: one promise and one action for each of the five states', () => {
  const working = baseCrew({
    state: 'working',
    task: baseTask({ course: { stops: [{ n: 1, id: 's1', kind: 'build', title: 'Корзина', state: 'working' }], at: 1 } }),
  })
  assert.deepEqual(whereWords(working), { text: 'Работает «Корзина», услышит через несколько секунд', action: 'say', task: 't1', busy: true })

  const fallback = baseCrew({
    state: 'working', task: baseTask(),
    members: [{ id: 'builder', role: 'builder', title: 'Корзина', duty: '', state: 'working' }],
  })
  assert.deepEqual(whereWords(fallback), { text: 'Работает «Корзина», услышит через несколько секунд', action: 'say', task: 't1', busy: true })

  const checking = baseCrew({
    state: 'checking',
    task: baseTask({ course: { stops: [{ n: 1, id: 'r1', kind: 'review', title: 'Просмотр', state: 'checking' }], at: 1 } }),
  })
  assert.deepEqual(whereWords(checking), { text: 'Остановит проверку, исправит и проверит заново', action: 'say', task: 't1', busy: true })

  const asking = baseCrew({
    state: 'you',
    task: baseTask({ id: 'q1', state: 'stopped', note: 'Можно ли так?' }),
    inbox: [{ id: 'q1', title: 'Вопрос', state: 'stopped', at: 1, asks: 'answer' }],
  })
  assert.deepEqual(whereWords(asking), { text: 'Это ответ на её вопрос', action: 'say', task: 'q1', busy: true })

  const accepting = baseCrew({
    state: 'you', task: baseTask({ id: 'w1', state: 'done', step: 'Ждёт приёмки' }),
    inbox: [{ id: 'w1', title: 'Готово', state: 'done', at: 1 }],
  })
  assert.deepEqual(whereWords(accepting), { text: 'Доделает в той же копии и снова покажет вам', action: 'say', task: 'w1', busy: true })

  const fresh = baseCrew({ state: 'idle', task: undefined })
  assert.deepEqual(whereWords(fresh), { text: 'Станет новой задачей, прошлое команда помнит', action: 'new-task', busy: false })

  for (const task of [
    baseTask({ state: 'done', accepted: 'folder' }),
    baseTask({ state: 'done', undone: true }),
    baseTask({ state: 'failed' }),
  ]) {
    assert.deepEqual(whereWords(baseCrew({ state: 'done', task })), { text: 'Станет новой задачей, прошлое команда помнит', action: 'new-task', busy: false })
  }

  assert.deepEqual(whereWords(working, { newTask: true }), { text: 'Станет новой задачей в очереди', action: 'new-task', busy: true })
  assert.deepEqual(whereWords(fresh, { newTask: true }), { text: 'Станет новой задачей, прошлое команда помнит', action: 'new-task', busy: false })

  // A stopped task without a question mark still waits for the owner's answer.
  const stopped = baseCrew({ state: 'you', task: baseTask({ id: 's1', state: 'stopped', note: 'нет доступа к сети' }) })
  assert.deepEqual(whereWords(stopped), { text: 'Это ответ на её вопрос', action: 'say', task: 's1', busy: true })
  // A red check or a spent limit is not a question, but the work is not finished either: the words go on with it.
  const red = baseCrew({ state: 'you', task: baseTask({ id: 'r2', state: 'stopped', note: 'проверка не прошла', waitsAnswer: false }) })
  assert.deepEqual(whereWords(red), { text: 'Доделает эту же задачу', action: 'say', task: 'r2', busy: true })
  assert.deepEqual(whereWords(red, { newTask: true }), { text: 'Станет новой задачей, прошлое команда помнит', action: 'new-task', busy: true })
  assert.deepEqual(whereWords({ ...red, state: 'idle' }), { text: 'Доделает эту же задачу', action: 'say', task: 'r2', busy: true })
  // A finished one goes on only when he asks for it.
  const over = baseCrew({ state: 'done', task: baseTask({ state: 'done' }) })
  assert.deepEqual([lastOf(over), whereWords(over, { goOn: true })], ['t1', { text: 'Доделает эту же задачу', action: 'say', task: 't1', busy: false }])
  for (const task of [baseTask({ state: 'done', accepted: 'folder' }), baseTask({ state: 'stopped', undone: true }), baseTask()]) assert.equal(lastOf(baseCrew({ task })), undefined)
  // A ticket that nobody has taken is not a question to answer.
  const ticket = baseCrew({ state: 'you', task: baseTask({ id: 'k1', state: 'stopped', note: 'ждёт, когда вы разрешите начать' }), inbox: [{ id: 'k1', title: 'Тикет', state: 'stopped', at: 1, asks: 'start' }] })
  assert.deepEqual(whereWords(ticket), { text: 'Станет новой задачей, прошлое команда помнит', action: 'new-task', busy: false })
})

test('whereWords: a question or an acceptance comes first, then check or review, then work', () => {
  const both = baseCrew({
    state: 'checking',
    task: baseTask({ course: { stops: [{ n: 1, id: 'c1', kind: 'check', title: 'Проверка', state: 'checking' }], at: 1 } }),
    inbox: [
      { id: 'q1', title: 'Вопрос', state: 'stopped', at: 1, asks: 'answer' },
      { id: 'w1', title: 'Готово', state: 'done', at: 2 },
    ],
  })
  assert.equal(whereWords(both).text, SAY_TEXTS.asking)
  assert.equal(whereWords({ ...both, inbox: both.inbox.slice(1) }).text, SAY_TEXTS.accepting)
  assert.equal(whereWords({ ...both, inbox: [] }).text, SAY_TEXTS.checking)
})

test('whereWords: nobody is promised to hear in a few seconds when nobody works', () => {
  const stops = (state: 'working' | 'waiting') => ({ stops: [{ n: 1, id: 's1', kind: 'build' as const, title: 'Корзина', state }], at: 1 })
  const wakeAt = new Date().setHours(7, 52, 0, 0) + 24 * 3600_000 * Number(Date.now() > new Date().setHours(7, 52, 0, 0))
  const paused = baseCrew({ state: 'waiting', task: baseTask({ state: 'waiting', wakeAt, course: stops('waiting') }) })
  assert.match(whereWords(paused).text, /^Услышит, когда продолжит, в /)
  assert.deepEqual([whereWords(paused).action, whereWords(paused).task, whereWords(paused).busy], ['say', 't1', true])
  assert.equal(whereWords(baseCrew({ task: baseTask({ course: stops('waiting') }) })).text, 'Услышит, когда продолжит')
  assert.equal(whereWords(baseCrew({ task: baseTask({ course: stops('working') }) })).text, 'Работает «Корзина», услышит через несколько секунд')
  assert.equal(whereWords(baseCrew({ state: 'next', task: baseTask({ state: 'queued' }) })).text, 'Услышит, когда начнёт')
  assert.deepEqual(whereWords(baseCrew({ locked: 'Проект «shop» закрыт' }), { newTask: true }), { text: SAY_TEXTS.closed, action: 'none', busy: false })
})

test('whereWords: of several that wait the one he has open is answered', () => {
  const inbox = [{ id: 'q1', title: 'Первый', state: 'stopped' as const, at: 1, asks: 'answer' as const }, { id: 'q2', title: 'Второй', state: 'stopped' as const, at: 2, asks: 'answer' as const }, { id: 'w1', title: 'Готово', state: 'done' as const, at: 3 }]
  const crew = baseCrew({ state: 'you', inbox })
  assert.deepEqual([undefined, 'q2', 'w1', 'gone'].map(about => whereWords(crew, { about }).task), ['q1', 'q2', 'w1', 'q1'])
  assert.equal(whereWords(crew, { about: 'w1' }).text, SAY_TEXTS.accepting)
})

test('a question of the lead can be given up, with a copy and without it', async () => {
  for (const copy of [undefined, 'folder' as const]) {
    const dir = gitProject()
    const w = crewWorld(dir, { lead: () => answer({ questions: ['Какой цвет?'] }) }, { crews: { site: { name: 'Сайт', project: dir, ...(copy && { copy }) } } })
    w.runner.start()
    const { id } = w.runner.submit({ dir, prompt: 'Сделай', crew: 'site' })
    await w.until(id, 'stopped')
    assert.equal(w.crew().inbox[0]!.asks, 'answer')
    await w.runner.reject(id)
    assert.deepEqual([w.crew().inbox, w.crew().state, w.graph().attention], [[], 'idle', []], String(copy))
  }
})

test('whereWords: the invented world shows all five states', () => {
  const graph = enliven(demo(9))
  const place = (id: string) => whereWords(graph.crews.find(crew => crew.id === id))
  assert.equal(place('shop').text, 'Работает «Корзина», услышит через несколько секунд')
  assert.equal(place('site').text, 'Остановит проверку, исправит и проверит заново')
  assert.equal(place('bot').text, 'Это ответ на её вопрос')
  assert.equal(place('crm').text, 'Доделает в той же копии и снова покажет вам')
  assert.equal(place('reels').text, 'Станет новой задачей, прошлое команда помнит')
  assert.deepEqual([place('reels').action, place('reels').busy, place('notes').action, place('notes').busy], ['new-task', false, 'new-task', false])
})

test('pickSay: an agent working apart gets its own task and a line about it, several workers get the crew line', () => {
  const graph = enliven(together(demo(1), 8))
  const shop = graph.crews[0]!
  const cart = shop.members.find(({ title }) => title === 'Мастер корзины')!
  const one = pickSay(graph, 'shop', cart.id)!
  assert.deepEqual([one.task, one.heard, one.draft], [cart.task, 'Услышит только Мастер корзины', `shop/${cart.id}`])
  assert.deepEqual(whereWords(shop, { task: one.task, heard: one.heard }), { text: 'Услышит только Мастер корзины', action: 'say', task: cart.task, busy: true })
  const all = pickSay(graph, 'shop')!
  assert.deepEqual([all.task, all.heard, all.draft], [shop.task!.id, 'Услышат все, кто работает', 'shop'])
  assert.deepEqual(whereWords(shop, { task: all.task, heard: all.heard }), { text: 'Услышат все, кто работает', action: 'say', task: shop.task!.id, busy: true })

  const stopped = enliven(together(demo(1), 8, true))
  const part = stopped.crews[0]!.members.find(({ title }) => title === 'Мастер скидок')!
  const answer = pickSay(stopped, 'shop', part.id)!
  assert.deepEqual([answer.task, answer.heard, answer.draft], [part.task, 'Услышит только Мастер скидок', `shop/${part.id}`])
})

test('pickSay: several workers take the words even when an older task waits for acceptance or answer', () => {
  for (const inbox of [
    [{ id: 't1', title: 'Готово', state: 'done' as const, at: 1 }],
    [{ id: 'q1', title: 'Вопрос', state: 'stopped' as const, at: 1, asks: 'answer' as const }],
  ]) {
    const crew = baseCrew({
      state: 'working',
      task: baseTask({
        id: 't2',
        course: {
          stops: [
            { n: 1, id: 's1', kind: 'build', title: 'Корзина', state: 'working' },
            { n: 2, id: 's2', kind: 'build', title: 'Художник', state: 'working' },
          ], at: 1, now: [1, 2],
        },
      }),
      inbox,
    })
    const pick = pickSay({ crews: [crew] } as Graph, 'c1')!
    assert.deepEqual([pick.task, pick.heard], ['t2', 'Услышат все, кто работает'])
    assert.deepEqual(whereWords(crew, { task: pick.task, heard: pick.heard }), { text: 'Услышат все, кто работает', action: 'say', task: 't2', busy: true })
  }
})

// ---------- what the real Runner does with the words ----------

test('words to a working builder interrupt its leg and go on in the same session', async () => {
  const dir = folder()
  let aborted = false, id = ''
  const w = crewWorld(dir, {
    builder: async function* (request, call) {
      yield { type: 'session', id: 'same-session' }
      yield { type: 'tool', id: '1', name: 'Read', summary: 'a.txt' }
      if (call === 1) {
        await new Promise<void>(done => request.signal.addEventListener('abort', () => { aborted = true; done() }, { once: true }))
        yield say('Прервано')
        yield end
        return
      }
      yield say('Учёл.\nBATON: DONE')
      yield end
    },
  })
  w.runner.start()
  id = w.runner.submit({ dir, prompt: 'Сделай' }).id
  let build: Task | undefined
  for (let i = 0; i < 2000 && !(build && w.store.journal(build.id).some(({ kind }) => kind === 'tool')); i++) {
    build = w.store.steps(id).find(step => step.step === 'build') ?? build
    await sleep(5)
  }
  assert.ok(build)
  const place = whereWords(w.crew())
  assert.equal(place.action, 'say')
  assert.match(place.text, /^Работает «.*», услышит через несколько секунд$/)

  const at = Date.now()
  w.runner.say(place.task!, 'не трогай чек')
  const task = await w.until(id, 'done')
  assert.equal(aborted, true, 'the working leg was interrupted')
  assert.ok(Date.now() - at < 5000, 'the word reaches the builder without waiting for a long leg')
  const builds = w.calls.filter(call => call.agent === 'builder')
  assert.ok(builds.length >= 2)
  assert.equal(builds[1]!.agent, 'builder')
  assert.equal(builds[1]!.resume, 'same-session', 'the same session goes on')
  assert.match(builds[1]!.prompt, /не трогай чек/)
  assert.equal(w.store.legs(build.id)[0]!.outcome, 'stopped')
  assert.equal(task.state, 'done')
})

test('words of the owner do not use up the tries of the task', async () => {
  const dir = folder()
  const w = crewWorld(dir, {
    builder: async function* (request, call) {
      yield { type: 'session', id: 'same' }
      yield { type: 'tool', id: '1', name: 'Read', summary: 'a.txt' }
      if (call <= 6) await new Promise<void>(done => request.signal.addEventListener('abort', () => done(), { once: true }))
      yield* DONE
    },
  }, { limits: { legs: 5 } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  const builds = () => w.calls.filter(({ agent }) => agent === 'builder')
  const acted = () => w.store.steps(id).filter(({ step }) => step === 'build').flatMap(({ id }) => w.store.journal(id)).filter(({ kind }) => kind === 'tool').length
  for (let word = 1; word <= 6; word++) {
    for (let i = 0; i < 1000 && acted() < word; i++) await sleep(5)
    assert.equal(acted(), word, w.store.getTask(id)!.note)
    w.runner.say(id, `слово${word}`)
  }
  await w.until(id, 'done')
  assert.match(builds().at(-1)!.prompt, /слово6/)
})

test('words to a working plan interrupt its leg and go on in the same session', async () => {
  const dir = folder()
  let aborted = false
  const w = crewWorld(dir, {
    lead: async function* (request, call) {
      yield { type: 'session', id: 'lead-session' }
      yield { type: 'tool', id: '1', name: 'Read', summary: 'a.txt' }
      if (call === 1) {
        await new Promise<void>(done => request.signal.addEventListener('abort', () => { aborted = true; done() }, { once: true }))
        yield say('Прервано')
        yield end
        return
      }
      yield* answer(ONE)
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  let plan: Task | undefined
  for (let i = 0; i < 2000 && !(plan && w.store.journal(plan.id).some(({ kind }) => kind === 'tool')); i++) {
    plan = w.store.steps(id).find(step => step.step === 'plan') ?? plan
    await sleep(5)
  }
  assert.ok(plan)
  const place = whereWords(w.crew())
  assert.equal(place.action, 'say')
  w.runner.say(place.task!, 'учти в плане')
  await w.until(id, 'done')
  assert.equal(aborted, true)
  const leads = w.calls.filter(call => call.agent === 'lead')
  assert.ok(leads.length >= 2)
  assert.equal(leads[1]!.resume, 'lead-session')
  assert.match(leads[1]!.prompt, /учти в плане/)
})

test('words during a review drop it, make a fix with the words and review again', async () => {
  const dir = folder()
  const w = crewWorld(dir, {
    builder: function* (request, call) {
      writeFileSync(join(request.dir, 'a.txt'), `правка ${call}\n`)
      yield* DONE
    },
    reviewer: async function* (request, call) {
      yield { type: 'session', id: 'reviewer-session' }
      yield { type: 'tool', id: '1', name: 'Read', summary: 'a.txt' }
      if (call === 1) {
        await new Promise<void>(done => request.signal.addEventListener('abort', () => done(), { once: true }))
        yield say('Прервано')
        yield end
        return
      }
      yield* answer(FINE)
    },
  }, { crews: { site: { name: 'Сайт', project: dir, check: 'true' } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  for (let i = 0; i < 2000 && w.calls.filter(call => call.agent === 'reviewer').length < 1; i++) await sleep(5)
  const place = whereWords(w.crew())
  assert.equal(place.text, 'Остановит проверку, исправит и проверит заново')
  assert.equal(place.action, 'say')

  w.runner.say(place.task!, 'Добавь кнопку')
  const task = await w.until(id, 'done')
  assert.deepEqual(w.store.steps(id).map(({ step }) => step), ['plan', 'build', 'review', 'fix', 'review'])
  const fix = w.store.steps(id).find(step => step.step === 'fix')!
  assert.equal(fix.prompt, 'Добавь кнопку')
  assert.match(w.calls.filter(call => call.agent === 'builder')[1]!.prompt, /Добавь кнопку/)
  assert.equal(task.state, 'done')
  assert.equal(w.calls.filter(call => call.agent === 'reviewer').length, 2)
})

test('words during the check of the project stop it and go to the builder', async () => {
  const dir = folder()
  const check = 'test -f ready && { if [ -f began ]; then exit 0; fi; touch began; sleep 30; }'
  const w = crewWorld(dir, {
    builder: function* (request, call) {
      writeFileSync(join(request.dir, 'ready'), '')
      if (call === 1) yield* DONE
      else yield* [say('ИТОГ: Проверено заново\nBATON: DONE'), end]
    },
  }, { crews: { site: { name: 'Сайт', project: dir, check } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  for (let i = 0; i < 2000 && !existsSync(join(dir, 'began')); i++) await sleep(5)
  assert.ok(existsSync(join(dir, 'began')))
  const place = whereWords(w.crew())
  assert.equal(place.text, 'Остановит проверку, исправит и проверит заново')

  w.runner.say(place.task!, 'Сделай иначе')
  const task = await w.until(id, 'done')
  assert.deepEqual(w.store.steps(id).map(({ step }) => step), ['plan', 'build', 'review'])
  assert.equal(task.state, 'done')
  assert.equal(w.calls.filter(call => call.agent === 'builder').length, 2)
  assert.match(w.calls.filter(call => call.agent === 'builder')[1]!.prompt, /Сделай иначе/)
})

test('a stopped task without a question mark is answered by the words, not given a new task', async () => {
  const dir = folder()
  const w = crewWorld(dir, {
    lead: (_, call) => call === 1 ? [say('BATON: BLOCKED нет доступа к сети'), end] : answer(ONE),
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай', crew: 'site' })
  await w.until(id, 'stopped')
  const graph = w.graph(), attention = graph.attention.find(item => item.crew === 'site' && item.task === id)
  assert.equal(attention?.action, 'say')
  const crew = w.crew()
  assert.equal(crew.state, 'you')
  const place = whereWords(crew)
  assert.deepEqual(place, { text: 'Это ответ на её вопрос', action: 'say', task: id, busy: true })

  w.runner.say(place.task!, 'сеть починена')
  const task = await w.until(id, 'done')
  assert.equal(task.id, id)
  assert.equal(w.store.listTasks({ top: true }).length, 1, 'the same task goes on')
  assert.match(w.calls.filter(call => call.agent === 'lead')[1]!.prompt, /сеть починена/)
})

test('a new task of the crew goes on while another task waits for an answer', async () => {
  const dir = folder()
  const w = crewWorld(dir, {
    lead: (_, call) => call === 1 ? [say('BATON: BLOCKED нет доступа к сети'), end] : answer(ONE),
  })
  w.runner.start()
  const first = w.runner.submit({ dir, prompt: 'Первая', crew: 'site' })
  await w.until(first.id, 'stopped')
  assert.equal(whereWords(w.crew()).text, SAY_TEXTS.asking)
  const second = w.runner.submit({ dir, prompt: 'Вторая', crew: 'site' })
  await w.until(second.id, 'done')
  assert.equal(w.store.getTask(first.id)!.state, 'stopped', 'the waiting task stays as it was')
})

test('a question of the plan does not hold a new task of the crew', async () => {
  const dir = folder()
  const w = crewWorld(dir, {
    lead: (_, call) => call === 1 ? answer({ questions: ['какой язык?'] }) : answer(ONE),
  })
  w.runner.start()
  const first = w.runner.submit({ dir, prompt: 'Первая', crew: 'site' })
  await w.until(first.id, 'stopped')
  assert.deepEqual([w.crew().inbox[0]?.asks, whereWords(w.crew()).text], ['answer', SAY_TEXTS.asking])
  const second = w.runner.submit({ dir, prompt: 'Вторая', crew: 'site' })
  await w.until(second.id, 'done')
  assert.equal(w.store.getTask(first.id)!.state, 'stopped', 'the question still waits for its answer')
})

test('a new task starts in its own copy while a work waits for acceptance', async () => {
  const dir = gitProject()
  const w = crewWorld(dir, {
    builder: function* (request, call) {
      writeFileSync(join(request.dir, 'a.txt'), `правка ${call}\n`)
      yield* DONE
    },
  }, { crews: { site: { name: 'Сайт', project: dir, copy: 'folder' } } })
  w.runner.start()
  const first = w.runner.submit({ dir, prompt: 'Первая', crew: 'site' })
  await w.until(first.id, 'done')
  assert.equal(whereWords(w.crew()).text, SAY_TEXTS.accepting)
  const second = w.runner.submit({ dir, prompt: 'Вторая', crew: 'site' })
  await w.until(second.id, 'done')
  assert.notEqual(second.dir, first.dir, 'the next task works in its own copy')
  assert.equal(w.store.getTask(first.id)!.state, 'done')
  assert.ok(w.crew().inbox.some(({ id }) => id === first.id), 'the first work still waits for acceptance')
})

test('words to several working go to the working task, not to an older task waiting for acceptance', async () => {
  const dir = gitProject()
  let release = false, running = 0
  const parts = [
    { who: 'Мастер', title: 'Первая часть', text: 'Сделай первое' },
    { who: 'Мастер', title: 'Вторая часть', text: 'Сделай второе' },
  ].map(step => ({ ...step, after: [] }))
  const w = crewWorld(dir, {
    lead: (_, call) => call === 1 ? answer(ONE) : answer({ steps: parts, done: ['Работает'] }),
    builder: async function* (request, call) {
      writeFileSync(join(request.dir, `p${call}.txt`), 'x')
      if (call >= 2) {
        running++
        for (let i = 0; i < 2000 && !release; i++) await sleep(5)
      }
      yield* DONE
    },
  }, { crews: { site: { name: 'Сайт', project: dir, copy: 'folder' } } })
  w.runner.start()
  const first = w.runner.submit({ dir, prompt: 'Первая', crew: 'site' })
  await w.until(first.id, 'done')
  assert.ok(w.crew().inbox.some(({ id }) => id === first.id), 'the first work waits for acceptance')
  const second = w.runner.submit({ dir, prompt: 'Вторая', crew: 'site' })
  try {
    for (let i = 0; i < 4000; i++) {
      const crew = w.crew()
      if (crew.task?.id === second.id && running >= 2 && (crew.task.course?.now?.length ?? 0) > 1) break
      await sleep(5)
    }
    const crew = w.crew(), pick = pickSay(w.graph(), 'site')!
    assert.equal(crew.task!.id, second.id)
    assert.deepEqual([pick.task, pick.heard], [second.id, 'Услышат все, кто работает'])
    assert.deepEqual(whereWords(crew, { task: pick.task, heard: pick.heard }), { text: 'Услышат все, кто работает', action: 'say', task: second.id, busy: true })
  } finally {
    release = true
  }
  await w.until(second.id, 'done')
  assert.equal(w.store.getTask(first.id)!.state, 'done', 'the old waiting work is not woken')
})

test('an answer goes to the waiting task, and it goes on from its plan', async () => {
  const dir = folder()
  const w = crewWorld(dir, {
    lead: (_, call) => call === 1 ? [say('BATON: BLOCKED какой язык?'), end] : answer(ONE),
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  await w.until(id, 'stopped')
  const place = whereWords(w.crew())
  assert.deepEqual(place, { text: 'Это ответ на её вопрос', action: 'say', task: id, busy: true })

  w.runner.say(place.task!, 'русский')
  const task = await w.until(id, 'done')
  assert.equal(w.store.listTasks({ top: true }).length, 1, 'the same task goes on')
  assert.deepEqual(w.store.steps(id).map(({ step }) => step), ['plan', 'build', 'review'])
  assert.match(w.calls.filter(call => call.agent === 'lead')[1]!.prompt, /русский/)
  assert.match(w.calls.filter(call => call.agent === 'builder')[0]!.prompt, /русский/)
  assert.equal(task.state, 'done')
})

test('words to a work waiting for acceptance fix the same copy, review it and wait for acceptance again', async () => {
  const dir = gitProject()
  const w = crewWorld(dir, {
    builder: function* (request, call) {
      writeFileSync(join(request.dir, 'a.txt'), `правка ${call}\n`)
      yield* DONE
    },
  }, { crews: { site: { name: 'Сайт', project: dir, copy: 'folder' } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай', crew: 'site' })
  const first = await w.until(id, 'done')
  const place = whereWords(w.crew())
  assert.deepEqual(place, { text: 'Доделает в той же копии и снова покажет вам', action: 'say', task: id, busy: true })
  assert.deepEqual(w.crew().inbox.map(({ id }) => id), [id])

  w.runner.say(place.task!, 'Поправь на синий')
  const task = await w.until(id, 'done')
  assert.equal(task.id, id)
  assert.deepEqual(w.store.steps(id).map(({ step }) => step), ['plan', 'build', 'review', 'fix', 'review'])
  assert.equal(w.store.steps(id).find(step => step.step === 'fix')!.prompt, 'Поправь на синий')
  const builders = w.calls.filter(call => call.agent === 'builder')
  assert.equal(builders[1]!.dir, builders[0]!.dir, 'the same copy is used')
  assert.equal(builders[1]!.dir, first.dir)
  assert.equal(w.store.listTasks({ top: true }).length, 1)
  assert.deepEqual([w.crew().state, w.crew().task!.state, w.crew().inbox.map(({ id }) => id), first.copy!.end], ['you', 'done', [id], undefined])
})

test('a finished crew gets a new task, and its memory of the past is in the new prompt', async () => {
  const dir = folder()
  const w = crewWorld(dir, {
    builder: function* (request) {
      writeFileSync(join(request.dir, 'a.txt'), 'готово\n')
      yield* DONE
    },
  })
  w.runner.start()
  const first = w.runner.submit({ dir, prompt: 'Первая задача про корзину', crew: 'site' })
  await w.until(first.id, 'done')
  const place = whereWords(w.crew())
  assert.deepEqual(place, { text: 'Станет новой задачей, прошлое команда помнит', action: 'new-task', busy: false })

  const second = w.runner.submit({ dir, prompt: 'Вторая задача про доставку', crew: 'site' })
  assert.notEqual(second.id, first.id)
  await w.until(second.id, 'done')
  const leads = w.calls.filter(call => call.agent === 'lead')
  assert.ok(leads.length >= 2)
  assert.match(leads[1]!.prompt, /Память команды:/)
  assert.match(leads[1]!.prompt, /Первая задача про корзину/)
  assert.equal(w.store.listTasks({ top: true }).length, 2)
})

// ---------- the invented world ----------

test('demoDesk: words follow the promise of each state, acceptance stays waiting, and a new task of a busy crew waits in the queue', () => {
  const graph = enliven(demo(9, Date.now(), false))
  const desk = demoDesk(graph)
  const ask = (method: string, path: string, body: object = {}): any => desk(method, path, new URLSearchParams(), body)
  const crew = (id: string): GraphCrew => graph.crews.find(one => one.id === id)!

  // Working: the same task goes on with the word recorded.
  const shop = crew('shop'), shopTask = shop.task!.id
  const working = ask('POST', `/api/tasks/${shopTask}/say`, { text: 'не трогай чек' })
  assert.equal(working.ok, true)
  assert.deepEqual([shop.task!.id, shop.task!.state, shop.task!.note, shop.state], [shopTask, 'running', 'не трогай чек', 'working'])

  // Checking/review: the review is dropped and the builder works on the words.
  const site = crew('site'), siteTask = site.task!.id
  const checking = ask('POST', `/api/tasks/${siteTask}/say`, { text: 'добавь подпись' })
  assert.equal(checking.ok, true)
  assert.deepEqual([site.task!.id, site.task!.state, site.task!.note, site.state], [siteTask, 'running', 'добавь подпись', 'working'])
  assert.equal(site.members.find(member => member.title === 'Верстальщик')!.state, 'working')

  // Waiting for an answer: the answer clears the question and the same task goes on.
  const bot = crew('bot'), botTask = bot.task!.id
  assert.equal(bot.inbox[0]!.asks, 'answer')
  const asking = ask('POST', `/api/tasks/${botTask}/say`, { text: 'Не складывать' })
  assert.equal(asking.ok, true)
  assert.deepEqual([bot.task!.id, bot.task!.state, bot.task!.note, bot.state, bot.inbox.length], [botTask, 'running', 'Не складывать', 'working', 0])

  // Waiting for acceptance: the same work stays in the same place.
  const crm = crew('crm'), crmTask = crm.task!.id, crmInbox = crm.inbox.map(({ id }) => id)
  assert.ok(crmInbox.includes(crmTask))
  const accepting = ask('POST', `/api/tasks/${crmTask}/say`, { text: 'Сделай ещё столбец' })
  assert.equal(accepting.ok, true)
  assert.deepEqual([crm.task!.id, crm.task!.state, crm.state, crm.task!.accepted, crm.inbox.map(({ id }) => id)], [crmTask, 'done', 'you', undefined, crmInbox])

  // Finished crew: a new task starts, and new tasks of a busy crew wait in the queue.
  const reels = crew('reels')
  const started = ask('POST', '/api/tasks', { crew: 'reels', prompt: 'Сделай новые ролики' })
  assert.deepEqual([started.crew, started.state, reels.state, reels.task!.id], ['reels', 'queued', 'working', started.id])

  const queuedBefore = shop.queued
  const queued = ask('POST', '/api/tasks', { crew: 'shop', prompt: 'Ещё одна задача в очередь' })
  assert.deepEqual([queued.crew, queued.state, queued.prompt], ['shop', 'queued', 'Ещё одна задача в очередь'])
  assert.deepEqual([shop.queued, shop.task!.id], [queuedBefore + 1, shopTask])
  assert.ok((desk('GET', '/api/tasks', new URLSearchParams({ crew: 'shop' })) as Task[]).some(task => task.id === queued.id))

  const crmStarted = ask('POST', '/api/tasks', { crew: 'crm', prompt: 'После приёмки' })
  assert.deepEqual([crmStarted.crew, crmStarted.state, crm.task!.id, crm.state, crm.inbox.map(({ id }) => id)], ['crm', 'queued', crmStarted.id, 'working', crmInbox])
})

test('demoDesk: words to the crew wake a stopped part and clear its request', () => {
  const graph = enliven(demo(1, Date.now(), false))
  together(graph, 8, true)
  const desk = demoDesk(graph)
  const ask = (method: string, path: string, body: object = {}): any => desk(method, path, new URLSearchParams(), body)
  const shop = graph.crews[0]!, part = shop.members.find(({ title }) => title === 'Мастер скидок')!
  assert.deepEqual([part.state, graph.attention.length], ['you', 1])
  const answer = ask('POST', `/api/tasks/${shop.task!.id}/say`, { text: 'Не складывать' })
  assert.equal(answer.ok, true)
  assert.deepEqual([part.state, shop.state, graph.attention.length, shop.task!.note], ['working', 'working', 0, 'Не складывать'])
})
