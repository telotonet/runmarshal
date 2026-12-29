import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { getConfig, updateConfig } from '../src/config.ts'
import { limitsOf } from '../src/limits.ts'
import { addRole, foundChecks, setCommon, setCrew, settingsOf } from '../src/settings.ts'
import type { AgentEvent } from '../src/types.ts'
import { DONE, end, failed, folder, HOUR, say, sleep, temp, world } from './world.ts'
import type { Script } from './world.ts'

const answer = (value: unknown): AgentEvent[] => [say(`\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`), end]
const PLAN = { steps: [{ title: 'Всё', text: 'Сделай всё' }], done: ['Работает'] }
const FINE = { criteria: [{ n: 1, met: 'yes', how: 'запустил' }], findings: [] }
const BAD = { ...FINE, findings: [{ serious: true, text: 'теряются данные' }] }

function crew(dir: string, scripts: Record<string, Script>, config: Record<string, unknown> = {}) {
  const all: Record<string, Script> = { lead: () => answer(PLAN), builder: () => DONE, reviewer: () => answer(FINE), ...scripts }
  const roles = Object.fromEntries((['lead', 'builder', 'reviewer'] as const).map(role => [role, { agents: Object.keys(all).filter(name => name.startsWith(role)) }]))
  const w = world(all, { roles, crews: { site: { name: 'Сайт', project: dir } }, ...config }, undefined, 1000)
  w.runner.start()
  return w
}
const patch = (body: object) => updateConfig(raw => setCrew(raw, getConfig(), 'site', body, {}))
const add = (body: object): string => {
  let key = ''
  updateConfig(raw => { key = addRole(raw, getConfig(), 'site', body) })
  return key
}
const common = (body: object) => updateConfig(raw => setCommon(raw, getConfig(), body))

// ---------- what is written ----------

test('a crew takes the common value until it has its own, null gives the common one back', () => {
  world({ opus: () => DONE }, { crews: { site: { name: 'Сайт', project: temp } }, maxLegs: 12, idleMinutes: 15 })
  const now = () => { const { fixes, legs, tell } = limitsOf(getConfig(), 'site'); return [fixes, legs, tell] }
  assert.deepEqual(now(), [2, 12, { done: true, waiting: true }])
  common({ limits: { fixes: 4, tell: { done: false } } })
  assert.deepEqual(now(), [4, 12, { done: false, waiting: true }])
  patch({ limits: { fixes: 0, legs: 50, tell: { waiting: false } } })
  assert.deepEqual(now(), [0, 50, { done: false, waiting: false }])
  assert.deepEqual(settingsOf(getConfig(), 'site').own, { fixes: 0, legs: 50, tell: { waiting: false } })
  patch({ limits: { fixes: null, legs: null } })
  assert.deepEqual(now(), [4, 12, { done: false, waiting: false }])
  patch({ limits: { tell: { waiting: null } } })
  assert.equal(getConfig().crews.site.limits, undefined, 'nothing empty is left in the file')
  common({ maxParallel: 5, reserve: 20 })
  assert.deepEqual([getConfig().maxParallel, settingsOf(getConfig()).common], [5, { fixes: 4, tell: { done: false }, reserve: 20, maxParallel: 5 }])
  common({ maxParallel: null, reserve: null, limits: { fixes: null, tell: { done: null } } })
  assert.deepEqual([getConfig().maxParallel, settingsOf(getConfig()).common], [3, {}])
})

test('keepDays is a common setting: 30 days by default, whole days from 1 to 3650, shown and changed', () => {
  world({ opus: () => DONE }, { crews: { site: { name: 'Сайт', project: temp } } })
  const shown = () => settingsOf(getConfig())
  assert.deepEqual([getConfig().keepDays, shown().usual.keepDays, shown().range.keepDays, shown().common.keepDays], [30, 30, [1, 3650], undefined])
  common({ keepDays: 7 })
  assert.deepEqual([getConfig().keepDays, shown().common.keepDays, shown().usual.keepDays], [7, 7, 30])
  common({ keepDays: 1 })
  assert.equal(getConfig().keepDays, 1)
  common({ keepDays: 3650 })
  assert.equal(getConfig().keepDays, 3650)
  for (const bad of [0, 3651, 1.5, -1, '7']) {
    assert.throws(() => common({ keepDays: bad }), /Сколько дней хранить прошлые задачи и журналы: (?:можно от 1 до 3650|нужно целое число)/, String(bad))
  }
  assert.throws(() => patch({ keepDays: 7 }), /только общим|keepDays/)
  assert.equal(getConfig().keepDays, 3650, 'a bad value changes nothing')
  common({ keepDays: null })
  assert.deepEqual([getConfig().keepDays, shown().common.keepDays], [30, undefined])
})

test('values outside the bounds and unknown names are refused in plain words', () => {
  world({ opus: () => DONE }, { crews: { site: { name: 'Сайт', project: temp } } })
  assert.throws(() => patch({ limits: { fixes: 6 } }), /Сколько раз исправлять: можно от 0 до 5/)
  assert.throws(() => patch({ limits: { steps: 1.5 } }), /Число шагов: нужно целое число/)
  assert.throws(() => patch({ limits: { tokens: 0.05 } }), /миллионах токенов: можно от 0,1 до 50/)
  assert.throws(() => patch({ limits: { freeFirst: 'да' } }), /freeFirst: нужно true или false/)
  assert.throws(() => patch({ limits: { fixs: 1 } }), /нет настройки fixs/)
  assert.throws(() => patch({ limits: { review: 'often' } }), /lead, always, never/)
  assert.throws(() => patch(JSON.parse('{"limits":{"__proto__":{"fixes":1}}}')), /нет настройки __proto__/)
  assert.throws(() => common({ port: 1 }), /нет настройки port/)
  // Agents may come here too, and they must not open the owner's skills to themselves.
  assert.throws(() => patch({ roles: { lead: { skills: ['x'] } } }), /нет настройки skills/)
  assert.throws(() => common({ maxParallel: 11 }), /можно от 1 до 10/)
  assert.throws(() => common({ sourcesPaused: 'да' }), /sourcesPaused: нужно true или false/)
  patch({ limits: { tokens: 0 } })
  assert.deepEqual(getConfig().crews.site.limits, { tokens: 0 }, '"no limit" may differ from the common limit')
  assert.throws(() => updateConfig(raw => { raw.limits = { legs: 1000 } }), /limits\.legs: нужно целое число от 5 до 100/)
})

test('a text that goes into every task has an end', () => {
  world({ opus: () => DONE }, { crews: { site: { name: 'Сайт', project: temp } } })
  assert.throws(() => updateConfig(raw => setCrew(raw, getConfig(), 'site', {}, { duty: 'я'.repeat(2001) })), /«За что отвечает»: слишком длинно, можно до 2000/)
  assert.throws(() => patch({ roles: { builder: { prompt: 'я'.repeat(2001) } } }), /«Что ещё учитывать»: слишком длинно/)
  assert.throws(() => common({ roles: { builder: { prompt: 'я'.repeat(2001) } } }), /слишком длинно/)
})

test('the owner makes a role, changes it and takes it away; the usual three stay', () => {
  world({ opus: () => DONE, sonnet: () => DONE }, { crews: { site: { name: 'Сайт', project: temp } } })
  const made = () => settingsOf(getConfig(), 'site').made
  const tester = add({ title: ' Тестировщик ', duty: 'Пробует готовое', looks: true, after: true }), painter = add({ title: 'Художник', looks: false })
  assert.notEqual(tester, painter, 'two in one moment')
  assert.deepEqual(made(), [{ id: tester, title: 'Тестировщик', duty: 'Пробует готовое', looks: true, after: true }, { id: painter, title: 'Художник', duty: '' }])
  assert.deepEqual(Object.keys(settingsOf(getConfig(), 'site').roles), ['lead', 'builder', 'reviewer'])
  assert.deepEqual([settingsOf(getConfig()).made, getConfig().crews.site.roles![painter]], [[], { title: 'Художник' }])
  patch({ roles: { [tester]: { after: false, agents: ['sonnet'], prompt: 'Кратко' }, [painter]: null, lead: { title: 'Главный' } } })
  assert.deepEqual(made(), [{ id: tester, title: 'Тестировщик', duty: 'Пробует готовое', looks: true, prompt: 'Кратко', agents: ['sonnet'] }])
  patch({ roles: { lead: null } })
  assert.equal(settingsOf(getConfig(), 'site').roles.lead.usual.title, 'Ведущий')
})

test('a role is refused in plain words: without a name, with a name that is taken, one too many', () => {
  world({ opus: () => DONE, sonnet: () => DONE }, { crews: { site: { name: 'Сайт', project: temp }, other: { name: 'Другая', project: temp } } })
  const key = add({ title: 'Художник' })
  assert.throws(() => add({ duty: 'Рисует' }), /Роли нужно имя/)
  assert.throws(() => patch({ roles: { [key]: { title: null } } }), /Роли нужно имя/)
  assert.throws(() => add({ title: 'Два\nслова' }), /одна строка/)
  for (const title of ['художник', 'Ведущий']) assert.throws(() => add({ title }), /в этой команде уже есть/)
  assert.throws(() => patch({ roles: { lead: { title: 'Художник' } } }), /в этой команде уже есть/)
  assert.throws(() => patch({ roles: { lead: { looks: true } } }), /нет настройки looks/)
  assert.throws(() => patch({ roles: { nobody: { title: 'Кто-то' } } }), /нет настройки nobody/)
  assert.throws(() => add({ title: 'Ещё', agents: ['nobody'] }), /Нет агента nobody/)
  assert.throws(() => add({ title: 'Ещё', skills: ['x'] }), /нет настройки skills/)
  assert.throws(() => updateConfig(raw => setCrew(raw, getConfig(), 'other', { roles: { [key]: { title: 'Чужая' } } }, {})), /нет настройки/)
  for (let i = 2; i <= 8; i++) add({ title: `Роль ${i}` })
  assert.throws(() => add({ title: 'Девятая' }), /не больше 8/)
})

test('"only these AIs" of a crew holds for a role made later', () => {
  world({ opus: () => DONE, sonnet: () => DONE }, { crews: { site: { name: 'Сайт', project: temp } } })
  const agentsOf = (key: string) => getConfig().crews.site.roles![key].agents
  assert.equal(agentsOf(add({ title: 'Первый' })), undefined)
  patch({ roles: Object.fromEntries(['lead', 'builder', 'reviewer'].map(role => [role, { agents: ['opus'] }])) })
  assert.deepEqual(agentsOf(add({ title: 'Второй' })), ['opus'])
  assert.deepEqual(agentsOf(add({ title: 'Третий', agents: ['sonnet'] })), ['sonnet'])
})

test('checks are found in the files of the project', () => {
  const dir = folder(false)
  assert.deepEqual(foundChecks(dir), [])
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test', lint: 'x', build: 'y', check: '' } }))
  writeFileSync(join(dir, 'Makefile'), 'test: build\n\tgo\nlint := 1\n')
  writeFileSync(join(dir, 'Cargo.toml'), '')
  writeFileSync(join(dir, 'go.mod'), '')
  mkdirSync(join(dir, 'tests'))
  writeFileSync(join(dir, 'tests/conftest.py'), '')
  assert.deepEqual(foundChecks(dir), ['npm test', 'npm run check', 'npm run lint', 'make test', 'pytest', 'cargo test', 'go test ./...'])
  writeFileSync(join(dir, 'pnpm-lock.yaml'), '')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1', check: 'tsc' } }))
  assert.equal(foundChecks(dir)[0], 'pnpm run check')
  writeFileSync(join(dir, 'package.json'), 'null')
  assert.equal(foundChecks(dir)[0], 'make test')
})

test('a copy is offered only where git can make it', () => {
  const dir = folder()
  writeFileSync(join(dir, 'uv.lock'), '')
  world({ opus: () => DONE }, { crews: { site: { name: 'Сайт', project: dir }, plain: { name: 'Папка', project: folder(false) } } })
  const crew = (id: string) => { const { copy, git, prepares } = settingsOf(getConfig(), id).crew!; return [copy, git, prepares] }
  assert.deepEqual([crew('site'), crew('plain')], [[undefined, true, ['uv sync']], [undefined, false, []]])
  patch({ copy: 'branch' })
  assert.equal(crew('site')[0], 'branch')
  patch({ copy: null })
  assert.equal(getConfig().crews.site.copy, undefined)
  assert.throws(() => patch({ copy: true }), /folder .* branch/)
  assert.throws(() => updateConfig(raw => setCrew(raw, getConfig(), 'plain', { copy: 'folder' }, {})), /Папка не в git/)
})

test('two crews of one folder keep different names', () => {
  world({ opus: () => DONE }, { crews: { site: { name: 'Сайт', project: temp }, docs: { name: 'Тексты', project: temp } } })
  assert.throws(() => updateConfig(raw => setCrew(raw, getConfig(), 'site', {}, { name: 'тексты' })), /уже есть команда «Тексты»/)
})

// ---------- what it changes ----------

test('no fixes: the crew stops right after the findings, and a new limit works without a restart', async () => {
  const dir = folder()
  const w = crew(dir, { reviewer: () => answer(BAD) })
  patch({ limits: { fixes: 0 } })
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.match((await w.until(id, 'stopped')).note!, /^Проверяющий видит ошибки, а исправлять сам вы не разрешили: теряются данные/)
  assert.deepEqual(w.calls.map(call => call.agent), ['lead', 'builder', 'reviewer'])
  patch({ limits: { fixes: 1 } })
  w.runner.resume(id)
  await sleep(20)
  assert.match((await w.until(id, 'stopped')).note!, /^Исправляли 1 раз, а проверяющий/)
  assert.deepEqual(w.calls.slice(3).map(call => call.agent), ['builder', 'reviewer'])
})

test('the limits are changed in the middle of a task, and the agents hear the true numbers', async () => {
  const dir = folder()
  const two = { steps: [{ title: 'А', text: 'а' }, { title: 'Б', text: 'б' }], done: ['x'], review: false }
  const w = crew(dir, {
    lead: () => answer(two),
    builder: (_, call) => { if (call === 1) patch({ limits: { steps: 1, review: 'always' } }); return DONE },
  }, { limits: { steps: 3 } })
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
  assert.deepEqual(w.calls.map(call => call.agent), ['lead', 'builder', 'builder', 'reviewer'])
  assert.match(w.calls[0].prompt, /2-3, только если части независимы, и никогда больше 3/)
  const next = w.runner.submit({ dir, prompt: 'y' })
  await w.until(next.id, 'done')
  assert.match(w.calls[4].prompt, /больше одного нельзя/)
  assert.match(w.calls[5].prompt, /в плане 2 шагов, а можно не больше 1/, 'one reminder')
  assert.deepEqual(w.store.steps(next.id).map(step => step.step), ['plan', 'build', 'review'])
})

test('red checks, their time and the number of tries follow the settings', async () => {
  const dir = folder()
  const w = crew(dir, {}, { limits: { redChecks: 1, checkMinutes: 1 } })
  const red = w.runner.submit({ dir, prompt: 'x', check: 'false', mode: 'solo' })
  assert.match((await w.until(red.id, 'stopped')).note!, /не прошла 1 раз\. Она не проходила/)
  const slow = w.runner.submit({ dir, prompt: 'x', check: 'sleep 20', mode: 'solo' })
  await w.until(slow.id, 'stopped')
  assert.match(w.store.getTask(slow.id)!.checks!.at(-1)!.output!, /не уложилась в 1 мин/)
})

test('tokens from the cache are not counted, and "go on" gives a new allowance', async () => {
  const dir = folder()
  const usage = (input: number, cached: number): AgentEvent => ({ type: 'usage', usage: { input, cached, output: 50_000 } })
  const w = crew(dir, {
    lead: () => [usage(900_000, 900_000), ...answer(PLAN)],
    builder: () => [usage(300_000, 100_000), ...DONE],
  }, { limits: { tokens: 0.3 } })
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.match((await w.until(id, 'stopped')).note!, /потрачено 0,3 млн токенов, а можно 0,3 млн/)
  assert.deepEqual(w.calls.map(call => call.agent), ['lead', 'builder'])
  w.runner.resume(id)
  await w.until(id, 'done')
})

test('the owner keeps a part of the plan for himself while there is somebody else', async () => {
  const dir = folder()
  const w = crew(dir, { builderA: () => DONE, builderB: () => DONE, builder: () => DONE }, {
    reserve: 30, roles: { builder: { agents: ['builderA', 'builderB'] }, lead: { agents: ['lead'] }, reviewer: { agents: ['reviewer'] } },
  })
  w.store.putLimits('builderA', [{ name: '5h', used: 0.75, resetAt: Date.now() + HOUR }])
  const builder = async () => {
    await w.until(w.runner.submit({ dir, prompt: 'x', mode: 'solo' }).id, 'done')
    return w.calls.at(-1)!.agent
  }
  assert.equal(await builder(), 'builderB')
  w.store.putLimits('builderB', [{ name: '5h', used: 0.8, resetAt: Date.now() + HOUR }])
  assert.equal(await builder(), 'builderA', 'with nobody else the task goes on')
  common({ reserve: 10 })
  w.store.putLimits('builderB', [])
  assert.equal(await builder(), 'builderA')
})

test('"done" and "waits" may be silent, questions and failures never are', async () => {
  const dir = folder()
  const w = crew(dir, {
    builder: (_, call) => call === 1 ? [failed('quota', 'limit', { resetAt: Date.now() + HOUR })] : call === 2 ? DONE : [say('BATON: BLOCKED нужен пароль'), end],
  }, { limits: { tell: { done: false, waiting: false } } })
  const { id } = w.runner.submit({ dir, prompt: 'x', mode: 'solo', check: 'true' })
  await w.until(id, 'waiting')
  w.clock.skew = 2 * HOUR
  w.runner.tick()
  await w.until(id, 'done')
  assert.deepEqual(w.notes, [])
  await w.until(w.runner.submit({ dir, prompt: 'y', mode: 'solo' }).id, 'stopped')
  assert.match(w.notes.join(), /^Нужно ваше решение/)
})
