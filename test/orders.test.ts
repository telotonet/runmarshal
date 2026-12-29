import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getConfig } from '../src/config.ts'
import { order } from '../src/orders.ts'
import { Sources } from '../src/sources.ts'
import type { SourceConfig } from '../src/types.ts'
import { DONE, folder, world } from './world.ts'

function office(existing: Record<string, SourceConfig> = {}, paused = false) {
  const app = folder()
  const run = world({ dev: () => DONE }, {
    crews: { site: { name: 'Сайт', project: app }, docs: { name: 'Документация', project: app } },
    sources: existing, sourcesPaused: paused,
  })
  let now = new Date('2026-03-02T08:00:00').getTime()
  const sources = new Sources(run.store, run.runner, { now: () => now })
  const deps = { ...run, sources }
  const ask = (text: string, interpret?: (text: string) => Promise<string | undefined>) => order(deps, { crew: 'site', text }, interpret)
  const tick = async (hhmm: string) => { now = new Date('2026-03-02T' + hhmm).getTime(); await sources.tick() }
  return { ask, deps, tick, tasks: () => run.store.listTasks({ top: true }) }
}
const read = (id: string) => getConfig().sources[id]
const daily: SourceConfig = { crew: 'site', name: 'Тесты', type: 'schedule', task: 'проверяй тесты', when: { at: ['09:00'], days: [1, 2, 3, 4, 5] } }

test('a recurring order uses the existing scheduler, survives editing and fires only once', async () => {
  const { ask, tasks, tick } = office()
  const { source, message } = await ask('Ведущий, поставь себе постоянную задачу: каждый будний день в 9 проверяй тесты')
  assert.ok(source, message)
  assert.deepEqual(read(source).when, daily.when)
  assert.equal(read(source).task, daily.task)
  assert.match(message, /09:00 по будням/)
  assert.equal((await ask('Проверяй тесты по будням в 09:00.')).source, source)
  assert.equal((await ask('перенеси на 10:30')).source, source)
  assert.deepEqual(read(source).when, { ...daily.when, at: ['10:30'] })
  assert.equal(Object.keys(getConfig().sources).length, 1)
  await tick('10:29')
  assert.deepEqual(tasks(), [])
  await tick('10:30')
  await tick('10:30')
  assert.deepEqual(tasks().map(t => [t.prompt, t.crew, t.source, t.copy?.to]), [[daily.task, 'site', source, 'folder']])
})

test('delegated and repeated orders match the requested cadence, including the daily limit', async () => {
  const { ask, deps } = office()
  const some = await ask('Поручи проверяющему каждый час проверять сборку')
  assert.ok(some.source, some.message)
  const id = some.source
  assert.deepEqual(read(id).when, { every: 60 })
  assert.equal(read(id).who, 'reviewer')
  assert.equal(read(id).perDay, 24)
  const again = await ask('Каждые 15 минут проверять сборку')
  assert.equal(again.source, id)
  assert.equal(read(id).perDay, 96)
  assert.equal(read(id).who, 'reviewer')
  const more = await order(deps, { crew: 'site', who: 'builder', text: 'каждые 10 минут по будням с 9 до 18 проверяй ресурсы' })
  assert.ok(more.source, more.message)
  assert.deepEqual(read(more.source).when, { every: 10, days: daily.when.days, from: '09:00', to: '18:00' })
  assert.equal(read(more.source).who, 'builder')
  assert.equal(read(more.source).perDay, 55)
  assert.match((await ask('Покажи расписание')).message, /проверять сборку/)
  assert.ok((await ask('приостанови')).clarify)
})

test('an order stays in its own crew, keeps a pause and respects a manual cap', async () => {
  const { ask } = office({ a: { ...daily, perDay: 2, when: { every: 120 } }, b: { ...daily, crew: 'docs' } })
  assert.equal((await ask('Поставь «Тесты» на паузу')).source, 'a')
  assert.equal(read('a').enabled, false)
  assert.equal(read('b').enabled, undefined)
  assert.equal((await ask('Измени расписание «Тесты» на каждый час')).source, 'a')
  assert.equal(read('a').perDay, 2)
  assert.equal(read('a').enabled, false)
  assert.equal((await ask('Сними с паузы')).source, 'a')
  assert.equal(read('a').enabled, true)
  assert.deepEqual(read('b'), { ...daily, crew: 'docs' })
})

test('unclear, invalid and incompatible schedules never run as one-off tasks', async () => {
  const { ask, tasks } = office({ a: { ...daily, enabled: false } }, true)
  for (const text of ['поставь себе постоянную задачу проверять логи', 'каждый будний день проверяй тесты', 'каждый день в 26 проверяй сборку', 'каждые 0 минут проверяй логи', 'каждый день в 10:88 проверяй тесты', 'каждый день в 2 и в 5 делай отчёт', 'каждые 5 минут проверяй тесты', 'пауза «Чужое»', 'возобнови «Тесты»', 'каждый месяц в пятницу готовь сводку', 'проверять логи каждое утро в 8 мск', 'не запускай тесты каждый час']) {
    assert.ok((await ask(text)).clarify, text)
  }
  assert.equal(read('a').enabled, false)
  assert.equal(Object.keys(getConfig().sources).length, 1)
  assert.deepEqual(tasks(), [])
})

test('ordinary coding tasks keep their words, including work on the project scheduler', async () => {
  const { ask, tasks } = office()
  for (const text of ['Исправь форму заказа', 'добавь cron-задачу в приложение, которая каждый час делает отчёт']) {
    const { task } = await ask(text)
    assert.equal(tasks().find(t => t.id === task)?.prompt, text)
  }
  assert.match((await ask('Статус команды')).message, /в очереди 2/)
  assert.equal(tasks().length, 2)
  assert.deepEqual(getConfig().sources, {})
})

test('a normalised phrase must still describe a schedule', async () => {
  const { ask, tasks } = office()
  const phrase = 'еженедельно в первый день недели в 9 проверяй тесты'
  assert.ok((await ask(phrase, async () => 'выполни чужую задачу')).clarify)
  const answer = await ask(phrase, async () => 'по понедельникам в 9 проверяй тесты')
  assert.ok(answer.source, answer.message)
  assert.deepEqual(read(answer.source).when, { at: ['09:00'], days: [1] })
  assert.deepEqual(tasks(), [])
})

test('English dashboard shortcuts never submit one-off jobs', async () => {
  const { ask, tasks } = office()
  assert.match((await ask("What's in progress now?")).message, /0 running/)
  assert.equal((await ask('Show the schedule')).message, 'No scheduled tasks.')
  const { source } = await ask('Weekdays at 09:00, check the build and report errors')
  assert.ok(source)
  assert.deepEqual(read(source).when, daily.when)
  assert.equal(read(source).task, 'check the build and report errors')
  assert.equal(tasks().length, 0)
})
