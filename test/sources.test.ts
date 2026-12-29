import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { getConfig, updateConfig } from '../src/config.ts'
import { buildGraph } from '../src/graph.ts'
import { due, nextAt, pick, Sources, whenWords } from '../src/sources.ts'
import { startServer, type Deps } from '../src/server.ts'
import { openStore } from '../src/store.ts'
import type { AgentEvent, SourceConfig, When } from '../src/types.ts'
import { DONE, end, folder, hang, MINUTE, say, world } from './world.ts'
import type { Script } from './world.ts'

// Tasks by the clock, on a made-up one. A zone with summer time, whatever the Mac has.
process.env.TZ = 'Europe/Berlin'

const at = (text: string) => new Date(text).getTime()
const clock = (time?: number) => time === undefined ? undefined : new Date(time).toLocaleString('sv').slice(0, 16)
const CHECK = 'Проверь, не устарели ли зависимости'

// ---------- when ----------

test('the time that has come is the last one, however many were missed', () => {
  const last = (when: When, since: string, now: string) => clock(due(when, at(since), at(now)))
  const daily: When = { at: ['09:00', '18:30'] }
  assert.equal(last(daily, '2026-03-02T08:00', '2026-03-02T08:59:59'), undefined)
  assert.equal(last(daily, '2026-03-02T08:00', '2026-03-02T09:00'), '2026-03-02 09:00')
  assert.equal(last(daily, '2026-03-02T09:00', '2026-03-02T18:29'), undefined, 'this one is over')
  assert.equal(last(daily, '2026-03-02T09:00', '2026-03-06T10:00'), '2026-03-06 09:00', 'four days of sleep are one task')
  assert.equal(last(daily, '2026-03-02T20:00', '2026-03-03T00:01'), undefined, 'midnight adds nothing by itself')
  assert.equal(last({ at: ['00:00'] }, '2026-03-02T20:00', '2026-03-03T00:01'), '2026-03-03 00:00')

  assert.equal(last({ every: 20 }, '2026-03-02T10:00', '2026-03-02T10:19'), undefined)
  assert.equal(last({ every: 20 }, '2026-03-02T10:00', '2026-03-02T10:55'), '2026-03-02 10:40')
  assert.equal(last({ every: 1 }, '2026-03-02T10:00', '2026-03-02T10:01:30'), '2026-03-02 10:01')
  assert.equal(last({}, '2026-03-02T10:00', '2026-03-09T10:00'), undefined, 'only by the button')
})

test('days and a window of hours are kept', () => {
  const last = (when: When, since: string, now: string) => clock(due(when, at(since), at(now)))
  const next = (when: When, now: string) => clock(nextAt(when, at(now)))
  const work: When = { at: ['09:00'], days: [1, 2, 3, 4, 5] } // 2026-03-06 is a Friday
  assert.equal(next(work, '2026-03-06T09:00'), '2026-03-09 09:00')
  assert.equal(last(work, '2026-03-06T09:00', '2026-03-08T12:00'), undefined)
  assert.equal(last(work, '2026-03-05T09:00', '2026-03-08T12:00'), '2026-03-06 09:00', 'what was missed on Friday is done when the Mac wakes up')

  const hours: When = { every: 30, from: '09:00', to: '18:00' }
  assert.equal(next(hours, '2026-03-02T17:45'), '2026-03-02 18:00', 'the end belongs to the window')
  assert.equal(next(hours, '2026-03-02T18:00'), '2026-03-03 09:00')
  assert.equal(last(hours, '2026-03-02T12:00', '2026-03-02T18:20'), '2026-03-02 18:00')
  assert.equal(last(hours, '2026-03-02T12:00', '2026-03-02T23:00'), undefined, 'a window that is over is not made up for at night')

  const night: When = { every: 60, from: '22:00', to: '02:00', days: [5] }
  assert.equal(next(night, '2026-03-06T23:30'), '2026-03-07 00:00', 'the night of Friday goes on on Saturday')
  assert.equal(last(night, '2026-03-06T23:30', '2026-03-07T02:10'), '2026-03-07 02:00')
  assert.equal(next(night, '2026-03-07T02:00'), '2026-03-13 22:00')
  assert.equal(next({ every: 1440, from: '09:00' }, '2026-03-02T10:00'), '2026-03-03 09:00')
  assert.equal(next({}, '2026-03-02T10:00'), undefined)
})

test('summer time neither loses a day nor gives a second task', () => {
  // 2026-03-29: 02:00 becomes 03:00. 2026-10-25: 03:00 becomes 02:00.
  const run = (when: When, from: string, till: string) => {
    const times: string[] = []
    for (let now = at(from), last = now; now <= at(till); now += MINUTE) {
      const time = due(when, last, now)
      if (time !== undefined) { times.push(clock(time)!.slice(11)); last = time }
    }
    return times.join(' ')
  }
  assert.equal(run({ at: ['09:00'] }, '2026-03-28T10:00', '2026-03-30T10:00'), '09:00 09:00')
  assert.equal(run({ at: ['02:30'] }, '2026-03-28T10:00', '2026-03-30T10:00'), '03:30 02:30', 'there is no 02:30 on that night')
  assert.equal(run({ at: ['02:30'] }, '2026-10-24T10:00', '2026-10-26T10:00'), '02:30 02:30', '02:30 comes twice, the task once')
  assert.equal(run({ every: 30, from: '01:00', to: '04:00' }, '2026-03-29T00:30', '2026-03-29T05:00'), '01:00 01:30 03:00 03:30 04:00')
  assert.equal(run({ every: 1440 }, '2026-10-24T10:00', '2026-10-27T10:00'), '00:00 00:00 00:00')
})

test('the times are said in plain words', () => {
  const words = ([
    [{ every: 1 }, 'каждую минуту'], [{ every: 20 }, 'каждые 20 мин'], [{ every: 60, days: [6, 7] }, 'каждый час по выходным'], [{ every: 180, from: '09:00', to: '18:00' }, 'каждые 3 ч с 09:00 до 18:00'],
    [{ every: 1440, from: '09:00', days: [5, 4, 3, 2, 1] }, 'раз в день в 09:00 по будням'], [{ at: ['09:00', '18:00'], days: [1, 3] }, 'в 09:00, 18:00 пн, ср'], [{}, 'только кнопкой'],
  ] as [When, string][])
  for (const [when, said] of words) assert.equal(whenWords(when), said)
})

test('one task is taken, or it is said why not', () => {
  const found = [{ key: 'a', prompt: 'А' }, { key: 'b', prompt: 'Б' }]
  const free = { known: () => false, today: () => 0, perDay: 3, busy: false, idle: () => undefined }
  assert.deepEqual(pick(found, free), { take: found[0] })
  assert.deepEqual(pick(found, { ...free, known: key => key === 'a' }), { take: found[1] })
  assert.deepEqual(pick([], free), { why: 'нового нет' })
  assert.deepEqual(pick(found, { ...free, known: () => true }), { why: 'уже бралась' })
  assert.deepEqual(pick(found, { ...free, holds: 'прошлая ждёт вас', busy: true }), { why: 'прошлая ждёт вас' })
  assert.deepEqual(pick(found, { ...free, today: () => 3 }), { why: 'на сегодня хватит: 3 из 3' })
  assert.deepEqual(pick(found, { ...free, busy: true }), { why: 'команда занята', later: true })
  assert.deepEqual(pick(found, { ...free, idle: () => 'берегу лимит подписки' }), { why: 'берегу лимит подписки', later: true })
})

// ---------- a crew with a source ----------

const answer = (value: unknown): AgentEvent[] => [say(`\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`), end]
const PLAN = { steps: [{ who: 'Мастер', title: 'Всё', text: 'Сделай всё' }], done: ['Работает'] }
const FINE = { criteria: [{ n: 1, met: 'yes', how: 'запустил' }], findings: [] }
const edits: Script = function* ({ dir }) {
  writeFileSync(join(dir, 'a.txt'), 'новое\n')
  yield* DONE
}
const START = '2026-03-02T08:00' // Monday

function factory(source: Partial<SourceConfig> = {}, { builder = (() => DONE) as Script, config = {} as Record<string, any>, dir = folder(), reuse = undefined as { store: ReturnType<typeof openStore> } | undefined, started = true } = {}) {
  const { crews, ...rest } = config
  const w = world({ lead: () => answer(PLAN), builder, reviewer: () => answer(FINE) }, {
    roles: { lead: { agents: ['lead'] }, builder: { agents: ['builder'] }, reviewer: { agents: ['reviewer'] } },
    crews: { site: { name: 'Сайт', project: dir }, ...crews },
    sources: { deps: { type: 'schedule', name: 'Зависимости', crew: 'site', when: { at: ['09:00'] }, task: CHECK, ...source } }, ...rest,
  }, reuse, 1000)
  const go = (time: string) => { w.clock.skew = at(time) - Date.now() }
  go(START)
  const sources = new Sources(w.store, w.runner, { now: () => Date.now() + w.clock.skew })
  if (started) w.runner.start()
  const tasks = () => w.store.listTasks({ top: true })
  const tick = async (time: string) => { go(time); await sources.tick(); return tasks().length }
  // The last one is over, and its copy too when nothing has changed.
  const finish = () => w.until(tasks()[0].id, 'done', 'stopped', 'failed')
  const log = (id = 'deps') => sources.view(id).log
  const graph = () => buildGraph(getConfig(), w.store, w.health, Date.now() + w.clock.skew)
  return { ...w, sources, tasks, tick, go, finish, log, graph, dir }
}

test('every morning: the task goes to the crew through a copy, one for each day', async () => {
  const w = factory()
  assert.equal(await w.tick('2026-03-02T08:00'), 0)
  assert.equal(await w.tick('2026-03-02T08:59'), 0)
  assert.equal(await w.tick('2026-03-02T09:00'), 1)
  const [task] = w.tasks()
  assert.deepEqual([task.prompt, task.crew, task.source, task.mode], [CHECK, 'site', 'deps', 'auto'])
  assert.deepEqual(task.copy, { to: 'folder' }, 'the crew works in the folder, but nobody has asked for this work just now')
  assert.notEqual(task.dir, task.project)
  assert.equal((await w.finish()).state, 'done')
  assert.deepEqual(w.store.steps(task.id).map(({ step }) => step), ['plan', 'build', 'review'], 'the same steps as for any other')
  assert.equal(await w.tick('2026-03-02T09:01'), 1)
  assert.equal(await w.tick('2026-03-02T23:59'), 1)
  assert.equal(await w.tick('2026-03-03T09:00:30'), 2)
  assert.deepEqual(w.store.tickets('deps').map(({ key }) => key), ['schedule:deps/2026-03-02T09:00', 'schedule:deps/2026-03-03T09:00'])
  assert.deepEqual(w.log().map(({ task }) => task?.title), [CHECK, CHECK])
})

test('after a sleep there is one task, and a time before the source was there gives none', async () => {
  const w = factory({ when: { every: 20 } })
  assert.equal(await w.tick(START), 0)
  assert.equal(await w.tick('2026-03-02T11:50'), 1)
  await w.finish()
  assert.equal(await w.tick('2026-03-02T11:51'), 1)

  const late = factory({}, { started: false })
  assert.equal(await late.tick('2026-03-02T15:00'), 0, 'set up at three, it does not begin with nine in the morning')
  updateConfig(raw => { raw.sources.deps.when = { at: ['14:00'] } })
  assert.equal(await late.tick('2026-03-02T15:01'), 0, 'and neither does another time')
  updateConfig(raw => { raw.sources.deps.enabled = false })
  assert.equal(await late.tick('2026-03-03T13:00'), 0)
  assert.equal(await late.tick('2026-03-03T15:00'), 0, 'switched off')
  updateConfig(raw => { raw.sources.deps.enabled = true })
  assert.equal(await late.tick('2026-03-03T15:01'), 0, 'what has passed meanwhile is not made up for')
  assert.equal(await late.tick('2026-03-04T14:00'), 1)
})

test('a daemon that goes down right after the write does not take the same time again', async () => {
  const dir = folder()
  const first = factory({}, { dir, started: false })
  await first.tick(START)
  assert.equal(await first.tick('2026-03-02T09:00'), 1)
  const second = factory({}, { dir, reuse: first, started: false })
  assert.equal(await second.tick('2026-03-02T09:00:20'), 1)
  assert.equal(await second.tick('2026-03-02T09:05'), 1)
  // Even if the state of the source was lost, the key of the time stays.
  second.store.updateTask(second.tasks()[0].id, { state: 'done' })
  second.store.putSource('deps', { ...second.store.source<object>('deps'), lastAt: at(START) })
  assert.equal(await second.tick('2026-03-02T09:06'), 1)
  assert.equal(second.log()[0].why, 'уже бралась')
})

test('the task and the mark that the time is over are written together', async () => {
  const w = factory({}, { started: false })
  await w.tick(START)
  const { putSource } = w.store
  w.store.putSource = () => { throw new Error('убит посередине') }
  w.go('2026-03-02T09:00')
  await w.sources.tick()
  w.store.putSource = putSource
  assert.deepEqual([w.tasks().length, w.store.tickets('deps').length, w.store.events(10).length], [0, 0, 0])
  assert.equal(await w.tick('2026-03-02T09:01'), 1)
})

test('not more in a day than the owner has said, and midnight begins anew', async () => {
  const w = factory({ when: { every: 60 }, perDay: 2 })
  await w.tick(START)
  for (const hour of ['09', '10', '11', '12']) {
    await w.tick(`2026-03-02T${hour}:00`)
    await w.finish()
  }
  assert.equal(w.tasks().length, 2)
  assert.deepEqual([w.log()[0].why, w.log()[0].times], ['на сегодня хватит: 2 из 2', 2])
  assert.deepEqual([w.graph().sources![0].today, w.graph().sources![0].perDay], [2, 2])
  assert.equal(await w.tick('2026-03-03T00:00'), 3)
})

test('a busy crew is waited for, and the time does not get lost', async () => {
  const w = factory({}, { builder: hang })
  await w.tick(START)
  const { id } = w.runner.submit({ dir: w.dir, prompt: 'задача владельца' })
  assert.equal(await w.tick('2026-03-02T09:00'), 1)
  assert.equal(await w.tick('2026-03-02T09:01'), 1)
  assert.deepEqual(w.log().map(({ why, times }) => [why, times]), [['команда занята', undefined]], 'said once')
  assert.equal(w.graph().sources![0].words, 'команда занята')
  w.runner.stop(id)
  assert.equal(await w.tick('2026-03-02T11:30'), 2)
  assert.equal(w.store.tickets('deps')[0].key, 'schedule:deps/2026-03-02T09:00')
})

test('while the last work waits for the owner, there is no next one', async () => {
  const w = factory({ when: { every: 60 }, perDay: 9 }, { builder: edits })
  await w.tick(START)
  await w.tick('2026-03-02T09:00')
  const task = await w.finish()
  assert.equal(await w.tick('2026-03-02T10:00'), 1)
  assert.equal(await w.tick('2026-03-02T11:00'), 1)
  assert.deepEqual([w.log()[0].why, w.log()[0].times], ['прошлая ждёт вас', 2])
  assert.deepEqual(w.sources.view('deps').holds, { id: task.id, title: CHECK, why: 'Прошлая ждёт вас', accept: true })
  assert.throws(() => w.sources.skip('deps'), /Сначала примите её или отклоните/)
  await w.runner.accept(task.id)
  assert.equal(await w.tick('2026-03-02T11:01'), 1, 'only at its next time')
  assert.equal(await w.tick('2026-03-02T12:00'), 2)
  assert.deepEqual(w.store.tickets('deps').map(({ state }) => state), ['done', 'taken'])
  await w.finish()
  await w.runner.reject(w.tasks()[0].id)
  assert.equal(await w.tick('2026-03-02T13:00'), 3, 'a refusal is a decision too')
})

test('a task that did not work out holds the next ones until the owner says that he does not care', async () => {
  const w = factory({ when: { every: 60 }, perDay: 9 }, { builder: () => [say('BATON: BLOCKED нет доступа'), end] })
  await w.tick(START)
  await w.tick('2026-03-02T09:00')
  assert.throws(() => w.sources.skip('deps'), /ещё в работе/)
  assert.equal((await w.finish()).state, 'stopped')
  assert.equal(await w.tick('2026-03-02T10:00'), 1)
  assert.equal(w.log()[0].why, w.store.getTask(w.tasks()[0].id)!.copy?.made === undefined ? 'прошлая не закончена' : 'прошлая ждёт вас')
  const { holds } = w.sources.view('deps')
  if (holds!.accept) await w.runner.reject(holds!.id)
  else w.sources.skip('deps')
  assert.equal(w.sources.view('deps').holds, undefined)
  assert.equal(await w.tick('2026-03-02T11:00'), 2)

  // Never begun, so there is no copy to decide about.
  const lost = factory({ when: { every: 60 } }, { started: false })
  await lost.tick(START)
  await lost.tick('2026-03-02T09:00')
  lost.store.updateTask(lost.tasks()[0].id, { state: 'failed', note: 'сломалось' })
  assert.equal(await lost.tick('2026-03-02T10:00'), 1)
  assert.deepEqual([lost.log()[0].why, lost.graph().sources![0].words], ['прошлая не закончена', 'прошлая не закончена'])
  lost.sources.skip('deps')
  assert.equal(await lost.tick('2026-03-02T11:00'), 2)
  lost.runner.stop(lost.tasks()[0].id)
  assert.equal(await lost.tick('2026-03-02T12:00'), 3, 'whoever has stopped it himself has decided')
})

// ---------- money and subscriptions ----------

test('what the owner keeps of a subscription is not spent on a task he has not asked for', async () => {
  const w = factory()
  await w.tick(START)
  // The store counts the age of a window by the real clock.
  w.store.limits = () => ['lead', 'builder'].map(account => ({ account, at: 0, windows: [{ name: '5h' as const, used: 0.99, resetAt: at('2026-03-02T12:00') }] }))
  assert.equal(await w.tick('2026-03-02T09:00'), 0)
  assert.equal(await w.tick('2026-03-02T09:01'), 0)
  assert.deepEqual(w.log().map(({ why }) => why), ['берегу лимит подписки'])
  const mine = w.runner.submit({ dir: w.dir, prompt: 'задача владельца' })
  assert.equal((await w.until(mine.id, 'done')).state, 'done', 'his own task goes on')
  assert.equal(await w.tick('2026-03-02T12:00'), 2, 'the window is over')
  assert.equal(w.tasks()[0].source, 'deps')
})

test('a task from a source that comes to the reserve in the middle waits, with the reason', async () => {
  let full = false
  const w = factory({}, { builder: () => DONE })
  w.store.limits = () => full ? [{ account: 'builder', at: 0, windows: [{ name: '5h', used: 0.99, resetAt: at('2026-03-02T12:00') }] }] : []
  await w.tick(START)
  full = true
  await w.tick('2026-03-02T09:00')
  const { id } = w.tasks()[0]
  await w.until(id, 'waiting')
  assert.match(w.store.getTask(id)!.note!, /builder в 12:00: лимит дошёл до остатка, который вы оставляете себе/)
  assert.equal(w.calls.some(({ agent }) => agent === 'builder'), false)
  w.go('2026-03-02T12:00:01')
  w.runner.tick()
  assert.equal((await w.until(id, 'done')).state, 'done')
})

test('the limit of money stops it like any other, and the card shows what it has cost', async () => {
  const w = factory({}, { config: { limits: { money: 1 } } })
  await w.tick(START)
  w.store.on('leg', leg => { if (leg.outcome === 'done' && !leg.cost) w.store.updateLeg(leg.id, { cost: { usd: 0.7 } }) })
  await w.tick('2026-03-02T09:00')
  const task = await w.finish()
  assert.equal(task.state, 'stopped')
  assert.match(task.note!, /достигнут предел денег: потрачено \$1\.40, а можно \$1\.00/)
  const [crew] = w.graph().crews
  assert.equal(crew.task!.cost!.usd.toFixed(2), '1.40')
  assert.equal(crew.task!.source, 'Зависимости')
  assert.equal(w.sources.view('deps').money, 1)
})

// ---------- the owner's hand ----------

test('the button looks at once, and one that is off only tells', async () => {
  const w = factory({ when: {} })
  await w.tick('2026-03-02T10:10')
  const check = await w.sources.check('deps')
  assert.equal(check.task!.title, CHECK)
  assert.equal(w.graph().sources![0].words, 'прошлая ещё в работе')
  assert.equal((await w.sources.check('deps')).why, 'прошлая ещё в работе')
  await w.finish()
  assert.equal((await w.sources.check('deps')).why, 'уже бралась', 'the same minute')
  assert.equal(await w.tick('2026-03-09T10:10'), 1, 'by itself it never begins')

  updateConfig(raw => { raw.sources.deps.enabled = false })
  assert.equal((await w.sources.check('deps')).why, 'не взял, потому что дело на паузе')
  updateConfig(raw => { raw.sources.deps.enabled = true; raw.sourcesPaused = true })
  assert.equal((await w.sources.check('deps')).why, 'не взял, потому что все постоянные дела на паузе')
  assert.equal(w.tasks().length, 1)
  await assert.rejects(w.sources.check('nobody'), /Нет постоянного дела/)
})

test('a refusal by hand leaves the time that has come as it was', async () => {
  const w = factory({}, { builder: hang })
  await w.tick(START)
  const { id } = w.runner.submit({ dir: w.dir, prompt: 'задача владельца' })
  await w.tick('2026-03-02T09:00')
  assert.equal((await w.sources.check('deps')).why, 'команда занята')
  w.runner.stop(id)
  assert.equal(await w.tick('2026-03-02T09:10'), 2)
})

test('the pause of all stops only what is new', async () => {
  const w = factory({ when: { every: 60 } }, { builder: hang })
  await w.tick(START)
  await w.tick('2026-03-02T09:00')
  updateConfig(raw => { raw.sourcesPaused = true })
  w.runner.tick()
  assert.equal(await w.tick('2026-03-02T10:00'), 1)
  assert.deepEqual([w.graph().sources![0].state, w.graph().sources![0].words, w.graph().sources![0].pausedAll, w.graph().sources![0].nextAt], ['off', 'все на паузе', true, undefined])
  assert.ok(['queued', 'running'].includes(w.tasks()[0].state))
  w.runner.stop(w.tasks()[0].id)
  updateConfig(raw => { delete raw.sourcesPaused })
  assert.equal(await w.tick('2026-03-02T10:30'), 1)
  assert.equal(await w.tick('2026-03-02T11:00'), 2)
})

test('a source is made, changed and removed in words the owner knows', async () => {
  const w = factory({}, { started: false })
  await w.tick(START)
  const { id, message } = await w.sources.add({ crew: 'site', task: ' Проверь ссылки \nна всех страницах', when: { every: 20 } })
  assert.equal(message, 'Дело «Проверь ссылки на всех страницах» поручено: каждые 20 мин')
  assert.deepEqual(getConfig().sources[id], { type: 'schedule', crew: 'site', when: { every: 20 }, task: 'Проверь ссылки \nна всех страницах', name: 'Проверь ссылки на всех страницах' })
  assert.equal(await w.tick('2026-03-02T08:20'), 1)

  await w.sources.change(id, { when: { at: ['10:00'], days: [1] }, perDay: 5, after: 'branch', name: 'Ссылки' })
  await w.sources.change(id, { perDay: null })
  assert.deepEqual([getConfig().sources[id].when, getConfig().sources[id].perDay, getConfig().sources[id].after], [{ at: ['10:00'], days: [1] }, undefined, 'branch'], 'the times are laid anew, not over the old ones')
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ when: { at: ['25:00'] } }, /: Часы: нужно время вида 09:00/], [{ when: { every: 0 } }, /: Как часто, минут: нужно целое число от 1 до 1440/], [{ when: { every: 5, at: ['09:00'] } }, /: Как часто: нужно что-то одно/],
    [{ when: { every: 5, from: '09:00', to: '09:00' } }, /начало и конец совпадают/], [{ perDay: 0 }, /: Не больше в день/], [{ name: ' ' }, /: Имя/], [{ task: '' }, /: «Что сделать»/],
    [{ crew: 'nobody' }, /Нет команды nobody/], [{ colour: 1 }, /нет настройки colour/], [{ type: 'jira' }, /Вид постоянного дела не меняется/], [{ name: 'я'.repeat(61) }, /слишком длинно/],
  ]
  const before = JSON.stringify(getConfig().sources)
  for (const [body, why] of refused) await assert.rejects(w.sources.change(id, body), why)
  assert.equal(JSON.stringify(getConfig().sources), before)
  await assert.rejects(w.sources.add({ crew: 'site', when: {} }), /что сделать/)
  await assert.rejects(w.sources.add({ task: 'x' }), /какой команде/)
  await assert.rejects(w.sources.add({ type: 'jira', crew: 'site' }), /не подключена/)

  w.sources.remove(id)
  assert.deepEqual([Object.keys(getConfig().sources), w.store.source(id), w.store.tickets(id)], [['deps'], undefined, []])
  assert.equal(w.tasks().length, 1, 'what was taken stays')
})

test('a folder without git and a closed project are said about, not worked in', async () => {
  const bare = folder(false)
  const w = factory({}, { dir: bare, started: false })
  await assert.rejects(w.sources.add({ crew: 'site', task: 'x' }), /Папка не в git\. Попросите агента завести git/)
  await w.tick(START)
  await w.tick('2026-03-02T09:00')
  const [source] = w.graph().sources!
  assert.deepEqual([source.state, source.words, source.note, w.tasks().length], ['error', 'не получилось', 'Папка не в git. Попросите агента завести git', 0])

  const dir = folder()
  const closed = factory({}, { dir, started: false, config: { projects: { [dir]: { work: true } } } })
  assert.match((await closed.sources.add({ crew: 'site', task: 'x', when: { every: 5 } })).message, /на паузе: проект закрыт/)
  assert.deepEqual(Object.values(getConfig().sources).map(({ enabled }) => enabled), [undefined, false])
  assert.equal(await closed.tick('2026-03-02T09:00'), 0)
  assert.equal(closed.graph().sources![0].state, 'locked')
  assert.equal((await closed.sources.check('deps')).why, 'не взял, потому что проект закрыт')
})

test('a task may wait until the owner lets it begin', () => {
  const w = factory({}, { started: false })
  const { id } = w.runner.create({ dir: w.dir, crew: 'site', prompt: 'x', source: 'deps', asks: 'start' })
  assert.deepEqual([w.store.getTask(id)!.state, w.store.getTask(id)!.asks, w.store.steps(id).length], ['stopped', 'start', 0])
  w.runner.resume(id)
  assert.deepEqual([w.store.getTask(id)!.state, w.store.getTask(id)!.asks, w.store.steps(id).length], ['queued', undefined, 1])
})

test('the graph knows the source, its next time and what it has found', async () => {
  const w = factory({ when: { at: ['09:00'], days: [1, 3] } })
  await w.tick(START)
  const source = () => w.graph().sources![0]
  assert.deepEqual(source(), { id: 'deps', crew: 'site', type: 'schedule', who: 'lead', name: 'Зависимости', seeks: CHECK, how: 'в 09:00 пн, ср', state: 'on', words: 'в 09:00', nextAt: at('2026-03-02T09:00'), today: 0, perDay: 3 })
  await w.tick('2026-03-02T09:00')
  await w.finish()
  assert.deepEqual([source().words, source().today, source().lastAt! >= at('2026-03-02T09:00')], ['4 марта в 09:00', 1, true])
  w.go('2026-03-03T10:00')
  assert.equal(source().words, 'завтра в 09:00')
})

// The page and the agent both go through the same addresses.
async function service(w: ReturnType<typeof factory>) {
  const unused = () => { throw new Error('not here') }
  const server = await startServer({ store: w.store, health: w.health, runner: w.runner, sources: w.sources, engine: { run: unused }, protocols: { chat: {}, responses: {}, messages: {} }, callUpstream: unused } as unknown as Deps, { port: 0 })
  const token = readFileSync(join(process.env.BATON_HOME!, 'token'), 'utf8').trim()
  const base = `http://127.0.0.1:${server.port}`
  const call = async (method: string, path: string, body?: unknown, key = token) => {
    const answer = await fetch(`${base}${path}`, { method, headers: { ...(key && { authorization: `Bearer ${key}` }), 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }) })
    return { status: answer.status, body: await answer.json() as any }
  }
  return { call, close: () => server.close() }
}

test('by the address: made, looked at, changed, pressed, removed, also from the page', async () => {
  const w = factory({}, { started: true })
  const { call, close } = await service(w)
  try {
    const { body: { url } } = await call('POST', '/api/ui', {})
    const { body: { token: page } } = await call('POST', '/ui/login', { code: url.split('#')[1] }, '')
    const as = (method: string, path: string, body?: unknown) => call(method, path, body, page)
    const made = await as('POST', '/api/sources', { crew: 'site', task: 'Найди битые ссылки', when: { every: 20 } })
    assert.equal(made.status, 200)
    const { id, name, config } = made.body.source
    assert.deepEqual([name, config.when, made.body.message], ['Найди битые ссылки', { every: 20 }, 'Дело «Найди битые ссылки» поручено: каждые 20 мин'])
    const path = `/api/sources/${id}`
    assert.deepEqual((await as('PATCH', path, { perDay: 7 })).body.source.perDay, 7)
    assert.deepEqual((await as('GET', path)).body.source.config.perDay, 7)
    const pressed = await as('POST', `${path}/check`, {})
    assert.equal(pressed.body.message, 'Взял: «Найди битые ссылки»')
    assert.deepEqual((await as('GET', '/api/graph')).body.sources.map((source: any) => source.id), ['deps', id])
    assert.equal(w.tasks()[0].source, id)
    const refused = [await as('POST', '/api/sources', { crew: 'site' }), await as('PATCH', path, { perDay: 1000 }), await as('POST', '/api/sources/nope/check', {}), await as('POST', `${path}/skip`, {})]
    assert.deepEqual(refused.map(({ status }) => status), [400, 400, 404, 400])
    assert.match(refused.map(({ body }) => body.error.message).join('|'), /Нужно написать, что сделать\|Не больше в день: [^|]*\|Этого постоянного дела больше нет\|Прошлая задача ещё в работе/)
    assert.equal((await as('DELETE', path)).status, 200)
    assert.deepEqual([Object.keys(getConfig().sources), w.tasks().length], [['deps'], 1], 'the task stays')
    await w.finish()
  } finally { await close() }
})

test('a crew that is gone takes its sources along', async () => {
  const w = factory()
  const { call, close } = await service(w)
  try {
    assert.equal((await call('DELETE', '/api/crews/site')).status, 200)
    assert.deepEqual([getConfig().sources, w.store.source('deps')], [{}, undefined])
  } finally { await close() }
})
