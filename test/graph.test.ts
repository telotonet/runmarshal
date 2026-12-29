import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildGraph, busyWith } from '../src/graph.ts'
import { COPIED } from '../src/handoff.ts'
import { Health } from '../src/health.ts'
import { openStore } from '../src/store.ts'
import type { Config, JournalEntry, Task } from '../src/types.ts'

process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-graph-'))

const NOW = Date.parse('2026-05-10T12:00:00')
const DAY = 24 * 60 * 60_000
const model = { m: { id: 'm', name: 'Большая' }, n: { id: 'n' } }
const config = (patch: Partial<Config> = {}): Config => ({
  port: 4141, defaultChain: 'best', defaultTeam: 'default', maxParallel: 3, maxLegs: 40, idleMinutes: 15,
  projects: {}, roles: {}, groups: {}, exclude: [], sources: {},
  providers: { a: { type: 'openai', name: 'Alpha', baseUrl: 'http://127.0.0.1:1/v1', models: model } },
  chains: { best: ['a/m', 'a/n'] },
  agents: { opus: { type: 'claude', name: 'Opus', model: 'opus' }, haiku: { type: 'claude' }, oc: { type: 'opencode', name: 'Свои модели', model: 'baton/best' } },
  teams: { default: ['opus', 'haiku', 'oc'] },
  crews: { calc: { name: 'Калькулятор', project: '/work/calc', duty: 'Считает' } },
  ...patch,
})

function setup() {
  const store = openStore(':memory:')
  const health = new Health(store, () => NOW)
  let at = NOW - DAY / 2
  const task = (id: string, patch: Partial<Task> = {}): Task => store.createTask({
    id, title: id, dir: '/work/calc', project: '/work/calc', prompt: 'SECRET-PROMPT', team: 'default', crew: 'calc',
    state: 'queued', createdAt: ++at, updatedAt: at, ...patch,
  })
  const leg = (id: string, agent = 'opus', startedAt = ++at) => store.startLeg({ task: id, agent, startedAt })
  const say = (id: string, kind: JournalEntry['kind'], text: string) => store.addJournal(id, { at: ++at, leg: 1, agent: 'opus', kind, text })
  return { store, health, task, leg, say, graph: (patch?: Partial<Config>) => buildGraph(config(patch), store, health, NOW) }
}
const answer = (value: object) => `Вот.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`
const PLAN = answer({ steps: [{ who: 'Мастер', title: 'a', text: 'a' }, { who: 'Маляр', title: 'b', text: 'b' }], done: [] })

test('a crew without a task shows its three roles', () => {
  const { graph } = setup()
  const [crew] = graph().crews
  assert.deepEqual(crew.members.map(({ id, title, state }) => [id, title, state]), [['lead', 'Ведущий', 'idle'], ['builder', 'Исполнитель', 'idle'], ['reviewer', 'Проверяющий', 'idle']])
  assert.deepEqual([crew.state, crew.task, crew.project, crew.duty], ['idle', undefined, 'calc', 'Считает'])

  const crews = Object.fromEntries(['z', 'calc', 'b'].map(id => [id, { name: id, project: `/work/${id}`, check: 'true' }]))
  const all = graph({ crews }).crews
  assert.deepEqual(all.map(({ id }) => id), ['z', 'calc', 'b'])
  assert.deepEqual(all[0].members.map(({ id }) => id), ['lead', 'builder', 'check', 'reviewer'])
})

test('a key in the words of the owner or the lead stays off the map', () => {
  const { task, graph } = setup()
  const key = 'sk-abcdefgh12345678'
  task('root', { state: 'running', title: key, note: key })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: `Мастер ${key}`, duty: `Знает ${key}`, state: 'running' })
  task('f', { parent: 'root', step: 'fix', role: 'builder', who: `Мастер ${key}`, title: key, state: 'queued' })
  const { crews: [crew] } = graph({ crews: { calc: { name: 'Калькулятор', project: '/work/calc', duty: `Ключ ${key}` } } })
  assert.ok(!JSON.stringify(crew).includes(key))
  assert.equal(crew.members.filter(({ role }) => role === 'builder').length, 1, 'a correction still belongs to its author')
})

test('only agents that may work here are offered for a hand-over', () => {
  const { task, graph } = setup()
  task('root', { state: 'running', exclude: ['agent:haiku'] })
  assert.deepEqual(graph({ crews: { calc: { name: 'Калькулятор', project: '/work/calc', exclude: ['agent:opus'] } } }).crews[0].agents, ['agent:oc'])
  const { nobody } = graph({ crews: { calc: { name: 'Калькулятор', project: '/work/calc', exclude: ['agent:opus', 'agent:oc'] } } }).crews[0]
  assert.equal(nobody, true)
})

test('a crew never names a model that the crew may not use', () => {
  const { store, task, leg, graph } = setup()
  task('root', { state: 'running' })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер', state: 'running' })
  leg('b', 'oc')
  const named = (exclude: string[]) => graph({ crews: { calc: { name: 'Калькулятор', project: '/work/calc', exclude } } }).crews[0].members[1].model
  assert.deepEqual([named([]), named(['model:m'])], ['Большая', 'n'])
  assert.equal(store.steps('root').length, 1)
  store.updateLeg(store.legs('b')[0]!.id, { model: 'a/n' })
  assert.equal(named([]), 'n', 'the model that has really answered is stronger than the guess')
})

test('while the project is checked before the work, nobody has handed in anything', () => {
  const { store, task, graph } = setup()
  task('root', { state: 'running', check: 'npm test' })
  store.updateTask('root', { checks: [{ at: NOW, step: 'b', before: true }] })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер', state: 'running' })
  assert.deepEqual(graph().crews[0].members.slice(1, 3).map(({ state, result }) => [state, result]), [['next', undefined], ['checking', undefined]])
})

test('the work goes from hand to hand: plan, builders, a red check, review, corrections', () => {
  const { store, task, leg, say, graph } = setup()
  const root = task('root', { state: 'queued', title: 'Скидки', check: 'npm test', note: 'Ведущий читает проект' })
  task('p', { parent: 'root', step: 'plan', role: 'lead', who: 'Ведущий' })
  const view = () => graph().crews[0]
  const states = () => view().members.map(({ title, state }) => [title, state])
  const edges = () => view().edges.filter(({ count }) => count).map(({ from, to, kind, count }) => [from, to, kind, count])
  assert.deepEqual(states(), [['Ведущий', 'next'], ['Исполнитель', 'next'], ['Проверка', 'next'], ['Проверяющий', 'next']])

  store.updateTask('root', { state: 'running' })
  store.updateTask('p', { state: 'running' })
  leg('p')
  assert.deepEqual([view().state, view().task?.step, view().members[0].doing, view().members[0].agent], ['working', 'План', 'читает проект', 'Opus'])

  store.updateTask('p', { state: 'done', answer: PLAN })
  task('b1', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер', duty: 'Делает', state: 'running' })
  task('b2', { parent: 'root', step: 'build', role: 'builder', who: 'Маляр', duty: 'Красит' })
  const first = leg('b1', 'oc')
  say('b1', 'tool', 'edit: /work/calc/calc.py')
  const [lead, builder] = view().members
  assert.equal(lead.result, 'План готов, шагов: 2')
  assert.deepEqual([builder.id, builder.doing, builder.agent, builder.model, builder.task], ['builder:b1', 'правит calc.py', 'Свои модели', 'Большая', 'b1'])
  assert.ok(builder.signalAt! > builder.since!)
  assert.equal(view().task?.step, 'Шаг 1 из 2')
  assert.deepEqual(edges(), [['lead', 'builder:b1', 'flow', 1]], 'the second builder has not been given anything yet')

  store.updateLeg(first, { endedAt: NOW - 1000 })
  store.updateTask('b1', { state: 'done', answer: 'Сделал сложение.\nBATON: DONE' })
  store.updateTask('b2', { state: 'running' })
  const second = leg('b2')
  store.updateLeg(second, { endedAt: NOW - 900 })
  store.updateTask('root', { checks: [{ at: NOW - 800, step: 'b2', leg: second }] })
  assert.deepEqual(states().slice(1), [['Мастер', 'done'], ['Маляр', 'done'], ['Проверка', 'checking'], ['Проверяющий', 'next']])
  assert.deepEqual([view().state, view().task?.step, view().members[1].result], ['checking', 'Проверка', 'Сделал сложение.'])

  store.updateTask('root', { checks: [{ at: NOW - 700, step: 'b2', leg: second, ok: false }] })
  assert.deepEqual(states().slice(2, 4), [['Маляр', 'working'], ['Проверка', 'next']])
  assert.deepEqual(view().edges.find(({ from }) => from === 'builder:b2'), { from: 'builder:b2', to: 'check', kind: 'flow', count: 1, at: NOW - 900, last: { at: NOW - 900, text: 'Работа готова' } })
  assert.ok(edges().some(edge => String(edge) === 'check,builder:b2,back,1'))

  store.updateTask('root', { checks: [...store.getTask('root')!.checks!, { at: NOW - 600, step: 'b2', leg: second, ok: true }] })
  store.updateTask('b2', { state: 'done', answer: 'Покрасил' })
  task('r', { parent: 'root', step: 'review', role: 'reviewer', who: 'Проверяющий', state: 'done', answer: answer({ criteria: [], findings: [{ serious: true, text: 'криво' }] }) })
  leg('r')
  assert.equal(view().members.at(-1)!.result, 'Замечаний: 1')
  task('f', { parent: 'root', step: 'fix', role: 'builder', who: 'Исполнитель', state: 'running' })
  leg('f')
  assert.deepEqual(states(), [['Ведущий', 'done'], ['Мастер', 'done'], ['Маляр', 'working'], ['Проверка', 'done'], ['Проверяющий', 'next']])
  assert.deepEqual([view().members[2].doing, view().members[2].result, view().task?.step], ['исправляет замечания', undefined, 'Исправления'])
  assert.deepEqual(edges().filter(edge => edge.includes('reviewer')), [['check', 'reviewer', 'flow', 1], ['reviewer', 'builder:b2', 'back', 1]])
  assert.doesNotMatch(JSON.stringify(graph()), /SECRET|\/work\//)
  assert.equal(root.id, view().task?.id)
})

test('a crew shows the task in work, then the queue, then the last one', () => {
  const { store, task, graph } = setup()
  const now = () => [graph().crews[0].task?.id, graph().crews[0].queued, graph().crews[0].recent.map(({ id }) => id)]
  task('old', { state: 'done' })
  assert.deepEqual(now(), ['old', 0, []])
  task('one')
  task('two')
  assert.deepEqual(now(), ['one', 1, ['old']])
  store.updateTask('two', { state: 'running' })
  assert.deepEqual(now(), ['two', 1, ['old']])
})

test('what an agent does is said without tools and commands', () => {
  const { task, leg, say, graph } = setup()
  task('root', { state: 'running', mode: 'solo' })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Исполнитель', state: 'running' })
  leg('b')
  const doing = () => graph().crews[0].members[1].doing
  assert.equal(doing(), 'начинает работу')
  for (const [text, words] of [
    ['Edit: /work/calc/src/calc.py', 'правит calc.py'], ['edit: a/b.ts, c.ts', 'правит b.ts'], ['patch: {"patchText":"x"}', 'правит файлы'],
    ['Read: /work/calc/readme.md', 'читает readme.md'], ['Grep: test', 'читает проект'],
    ['shell: /bin/zsh -lc "cd /work/calc && npm test"', 'запускает проверку'], ['bash: git diff tests/', 'читает проект'], ['Bash: rm -rf dist', 'выполняет команду'],
    ['web_search: node sqlite', 'ищет в интернете'], ['jira.search: x', 'работает'],
  ]) {
    say('b', 'tool', text)
    assert.equal(doing(), words, text)
  }
  say('b', 'text', 'Next I will call apply_patch')
  assert.equal(doing(), 'обдумывает')
  assert.deepEqual(graph().crews[0].members.map(({ state }) => state), ['idle', 'working', 'idle'], 'nobody plans or reviews a small task')
})

test('tiles say in a word what is wrong with an agent or a provider', () => {
  const { store, health, graph } = setup()
  const tile = (id: string, patch?: Partial<Config>) => {
    const { state, short } = graph(patch).resources.find(item => item.key === id)!
    assert.ok(short.length <= 14, short)
    return [state, short]
  }
  assert.deepEqual(tile('agent:opus'), ['ok', ''])
  store.putLimits('claude', [{ name: '5h', used: 0.3, resetAt: NOW + DAY }, { name: 'week', used: 0.88, resetAt: NOW + 2 * DAY }])
  assert.deepEqual(tile('agent:opus'), ['low', 'осталось 12%'])
  assert.match(graph().resources[0].detail!, /^На 5 часов: осталось 70%, .*На неделю: осталось 12%, обновится 12 мая/)
  health.fail('account:claude', { kind: 'quota', message: 'weekly limit', scope: 'provider', resetAt: NOW + 10 * DAY })
  assert.deepEqual(tile('agent:opus'), ['down', 'до 20 мая'])
  health.fail('account:claude', { kind: 'auth', message: 'x', scope: 'provider' })
  assert.deepEqual(tile('agent:opus', { agents: { opus: { type: 'claude', enabled: false } } }), ['off', 'выключен'])
  assert.deepEqual(tile('agent:opus', { exclude: ['group:claude'] }), ['off', 'запрещён'])
  assert.deepEqual(tile('provider:a', { exclude: ['provider:a'] }), ['off', 'запрещён'])

  health.fail('model:a/m', { kind: 'billing', message: 'x', scope: 'model' })
  assert.deepEqual(tile('provider:a'), ['ok', ''], 'the other model still works')
  health.fail('model:a/n', { kind: 'billing', message: 'x', scope: 'model' })
  assert.deepEqual(tile('provider:a'), ['down', 'нет денег'])
})

test('everybody who can take work: agents with their own model, and the models instead of an agent of the gateway', () => {
  const { store, health, graph } = setup()
  const beta = { type: 'openai' as const, baseUrl: 'http://127.0.0.1:2/v1', models: { m: { id: 'm', name: 'Большая' } } }
  const patch: Partial<Config> = {
    providers: { ...config().providers, b: beta }, chains: { best: ['a/m', 'b/m'], rest: ['b/m', 'a/n', 'a/m'], idle: ['a/m'] },
    agents: { ...config().agents, oc2: { type: 'opencode', model: 'baton/rest' }, asleep: { type: 'codex', enabled: false } },
    teams: { default: ['opus', 'oc', 'asleep', 'oc2', 'ghost', 'haiku'], alone: ['opus', 'asleep'], empty: [] },
  }
  const { ais, relays } = graph(patch).spare
  assert.deepEqual(ais.map(({ id, name, service, state }) => [id, name, service, state]), [
    ['agent:opus', 'Opus', undefined, 'ok'], ['agent:haiku', 'haiku', undefined, 'ok'],
    ['model:a/m', 'Большая', 'Alpha', 'ok'], ['model:b/m', 'Большая', 'b', 'ok'], ['model:a/n', 'n', 'Alpha', 'ok'],
  ])
  assert.deepEqual(relays, [['agent:opus', 'model:a/m', 'model:b/m', 'model:a/n', 'agent:haiku']])

  const { spare: banned, exclude } = graph({ ...patch, exclude: ['provider:a', 'agent:haiku', 'model:b/m2'] })
  assert.deepEqual([banned.ais.map(({ id }) => id), banned.relays], [['agent:opus', 'model:b/m'], [['agent:opus', 'model:b/m']]])
  assert.deepEqual(exclude, ['Alpha', 'haiku', 'модели b/m2'])
  assert.deepEqual(graph({ agents: {}, teams: {} }).spare, { ais: [], relays: [] })

  const one = (id: string) => {
    const { key, state, short, detail } = graph(patch).spare.ais.find(ai => ai.id === id)!
    return [key, state, short, detail]
  }
  store.putLimits('claude', [{ name: 'week', used: 0.88 }])
  assert.deepEqual(one('agent:opus'), ['agent:opus', 'low', 'осталось 12%', 'На неделю: осталось 12%'])
  health.fail('model:a/m', { kind: 'billing', message: 'x', scope: 'model' })
  assert.deepEqual(one('model:a/m').slice(0, 3), ['model:a/m', 'down', 'нет денег'])
  assert.deepEqual([one('model:a/n')[1], one('model:b/m')[1]], ['ok', 'ok'], 'the same model of another service works')
  health.fail('provider:a', { kind: 'auth', message: 'x', scope: 'provider' })
  assert.deepEqual(one('model:a/n'), ['provider:a', 'down', 'нужен ключ', 'Ключ не подошёл'])
  assert.equal(one('model:a/m')[0], 'provider:a')
})

test('a member at work names the circle of whoever does it', () => {
  const { store, health, task, leg, graph } = setup()
  task('root', { state: 'running', check: 'npm test' })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер', state: 'running' })
  const by = (patch?: Partial<Config>) => graph(patch).crews[0].members.map(member => member.by)
  assert.deepEqual(by(), [undefined, undefined, undefined, undefined], 'nobody has begun')
  const first = leg('b', 'opus')
  assert.deepEqual(by(), [undefined, 'agent:opus', undefined, undefined])
  assert.equal(by({ exclude: ['agent:opus'] })[1], undefined)
  store.updateLeg(first, { endedAt: NOW })
  const second = leg('b', 'oc')
  health.fail('model:a/m', { kind: 'quota', message: 'x', scope: 'model' })
  assert.equal(by()[1], 'model:a/n', 'the first one that is free')
  store.updateLeg(second, { model: 'a/m' })
  assert.equal(by()[1], 'model:a/m', 'the one that has really answered')
  assert.equal(by({ crews: { calc: { name: 'К', project: '/work/calc', exclude: ['model:m'] } } })[1], undefined)
  assert.ok(graph().spare.ais.some(({ id }) => id === by()[1]))

  store.updateTask('root', { checks: [{ at: NOW, step: 'b', leg: second }] })
  assert.deepEqual(by(), [undefined, undefined, 'model:a/m', undefined], 'whose work is checked')
  store.updateTask('root', { state: 'waiting', checks: undefined })
  store.updateTask('b', { state: 'waiting' })
  assert.equal(by()[1], 'model:a/m')
  for (const state of ['queued', 'stopped', 'failed', 'done'] as const) {
    store.updateTask('b', { state })
    assert.equal(by()[1], undefined, state)
  }
})

test('attention: one line per account, only what the owner alone can fix', () => {
  const { store, health, graph } = setup()
  const texts = (patch?: Partial<Config>) => graph(patch).attention.map(({ text }) => text)
  health.fail('account:claude', { kind: 'quota', message: 'x', scope: 'provider' })
  health.fail('provider:a', { kind: 'overloaded', message: 'x', scope: 'provider' })
  assert.deepEqual(texts(), [])
  store.clearHealth('account:claude')
  store.clearHealth('provider:a')
  health.fail('account:claude', { kind: 'auth', message: 'x', scope: 'provider' })
  for (const name of ['m', 'n']) health.fail(`model:a/${name}`, { kind: 'billing', message: 'x', scope: 'model' })
  assert.deepEqual(graph().attention, [
    { text: 'Скажите агенту «войди в Claude»', action: 'heal', key: 'agent:opus' },
    { text: 'Alpha: кончились деньги, пополните баланс', action: 'heal', key: 'provider:a' },
  ])
  // Time does not log anybody in.
  assert.equal(buildGraph(config(), store, health, NOW + 30 * DAY).attention.length, 2)
  assert.deepEqual(texts({ chains: {}, teams: {} }), [], 'nobody uses them')
  assert.deepEqual(texts({ exclude: ['group:claude', 'provider:a'] }), [])
  const { a } = config().providers
  assert.deepEqual(texts({ providers: { a, b: { ...a, name: 'Beta' } }, chains: { best: ['a/m', 'b/m'] } }), ['Скажите агенту «войди в Claude»'], 'another service does the work')
})

test('whoever is not signed in says it on the circle, and one sign-in is asked for once', () => {
  const agents = { opus: { type: 'claude' }, inner: { type: 'opencode', model: 'claude-agent/opus' }, gpt: { type: 'opencode', model: 'openai/m' }, old: { type: 'opencode', model: 'anthropic/m' } } as Config['agents']
  const { health, graph } = setup()
  for (const key of ['login:claude', 'login:opencode:claude-agent', 'login:opencode:openai']) health.mark(key, 'Нужен вход', DAY)
  health.mark('login:opencode:anthropic', COPIED, DAY)
  const now = graph({ agents, teams: { default: Object.keys(agents) } })
  const circle = (id: string) => now.resources.find(({ key }) => key === `agent:${id}`)!
  assert.deepEqual([circle('opus').short, circle('opus').detail], ['нужен вход', 'Нужен вход. Скажите своему агенту «войди в Claude» и подтвердите в браузере'])
  assert.match(circle('gpt').detail!, /«войди в ChatGPT через opencode»/)
  assert.equal(circle('old').detail, COPIED)
  assert.deepEqual(now.attention.map(({ text }) => text), ['Скажите агенту «войди в Claude»', 'Скажите агенту «войди в ChatGPT через opencode»', `old: ${COPIED}`])
})

test('attention: a task that waits for the owner, until he does something about it', () => {
  const { store, task, leg, graph } = setup()
  task('root', { state: 'stopped', note: 'Мастер: какой цвет?', updatedAt: NOW - 1000 })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер', state: 'stopped', note: 'какой цвет?' })
  store.updateLeg(leg('b'), { outcome: 'blocked' })
  assert.deepEqual(graph().attention, [{ text: 'Мастер: какой цвет?', action: 'say', crew: 'calc', task: 'root' }])
  assert.deepEqual([graph().crews[0].state, graph().crews[0].members[1].state], ['you', 'you'])
  assert.deepEqual(buildGraph(config(), store, new Health(store), NOW + 4 * DAY).attention, [])

  store.updateTask('root', { note: 'остановлена владельцем', updatedAt: NOW - 1000 })
  store.updateTask('b', { note: 'остановлена владельцем' })
  assert.deepEqual([graph().attention, graph().crews[0].state, graph().crews[0].members[1].state], [[], 'idle', 'idle'])
  task('c', { parent: 'root', step: 'build', role: 'builder', who: 'Сборщик', state: 'queued' })
  assert.equal(graph().crews[0].members[2].state, 'idle', 'nobody waits for a turn in a stopped task')
  assert.equal(graph().crews[0].task!.note, 'Остановлена владельцем')
  assert.equal(graph().crews[0].task!.undone, undefined)
  store.updateTask('root', { note: 'изменения отменены' })
  assert.equal(graph().crews[0].task!.undone, true, 'the page offers neither to continue nor to undo once more')
  store.updateTask('b', { state: 'done' })
  assert.equal(graph().crews[0].members[1].state, 'idle', 'nothing is ready in a work that was taken back')
  store.updateTask('root', { note: 'остановлена владельцем' })
  assert.equal(graph().crews[0].members[1].state, 'done')
  store.updateTask('b', { state: 'stopped' })

  store.updateTask('root', { state: 'failed', note: 'упали', updatedAt: NOW - 1000 })
  task('plain', { crew: undefined, project: '/work/site', state: 'failed', note: 'не вышло', updatedAt: NOW - 1000 })
  assert.deepEqual(graph().attention, [
    { text: 'site: не вышло', action: 'resume', task: 'plain' }, { text: 'упали', action: 'resume', crew: 'calc', task: 'root' },
  ])
  task('next')
  task('again', { crew: undefined, project: '/work/site' })
  assert.deepEqual(graph().attention, [])
})

test('a red check of a task that the owner has ended is nobody\'s failure', () => {
  const { store, task, leg, graph } = setup()
  task('root', { state: 'running', check: 'npm test' })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер', state: 'running' })
  store.updateTask('root', { checks: [{ at: NOW, step: 'b', leg: leg('b'), ok: false }] })
  for (const note of ['остановлена владельцем', 'изменения отменены']) {
    for (const id of ['root', 'b']) store.updateTask(id, { state: 'stopped', note })
    const { state, members } = graph().crews[0]
    assert.deepEqual([state, ...members.map(member => member.state)], ['idle', 'idle', 'idle', 'idle', 'idle'], note)
  }
  store.updateTask('root', { state: 'failed', note: 'проверка не прошла' })
  assert.equal(graph().crews[0].members[2].state, 'failed')
})

test('a team that needs the owner shows where it has stopped', () => {
  const { store, task, leg, graph } = setup()
  const states = () => graph().crews[0].members.map(({ state, doing }) => doing ? [state, doing] : state)
  task('root', { state: 'stopped', note: 'не удалось создать папку' })
  assert.deepEqual(states(), [['you', 'не удалось создать папку'], 'idle', 'idle'])
  store.updateTask('root', { note: 'замечания остались после двух исправлений' })
  task('p', { parent: 'root', step: 'plan', role: 'lead', who: 'Ведущий', state: 'done', answer: PLAN })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер', state: 'done' })
  task('r', { parent: 'root', step: 'review', role: 'reviewer', who: 'Проверяющий', state: 'done', answer: answer({ ok: false, findings: [{ serious: true, text: 'криво' }] }) })
  leg('r')
  assert.deepEqual(states(), ['done', 'done', ['you', 'замечания остались после двух исправлений']])
  assert.equal(graph().crews[0].members[2].result, undefined)
})

test('models are out of reach together with the only agent that works through them', () => {
  const { health, graph } = setup()
  const models = (patch?: Partial<Config>) => graph(patch).spare.ais.filter(({ kind }) => kind === 'model').map(({ id, key, state, short }) => [id, key, state, short])
  health.fail('model:a/n', { kind: 'billing', message: 'x', scope: 'model' })
  health.fail('agent:oc', { kind: 'auth', message: 'не установлен', scope: 'provider' })
  assert.deepEqual(models(), [['model:a/m', 'agent:oc', 'down', 'не установлен'], ['model:a/n', 'model:a/n', 'down', 'нет денег']])
  assert.deepEqual(models({ agents: { ...config().agents, oc2: { type: 'opencode', model: 'baton/best' } } })[0], ['model:a/m', 'model:a/m', 'ok', ''])
})

test('whoever works on a task without a crew is not free', () => {
  const { store, task, leg, graph } = setup()
  const busy = () => graph().spare.ais.filter(ai => ai.busy).map(({ id }) => id)
  task('alone', { crew: undefined, state: 'running', agent: 'opus' })
  assert.deepEqual(busy(), ['agent:opus'])
  store.updateLeg(leg('alone', 'oc'), { model: 'a/n' })
  assert.deepEqual(busy(), ['model:a/n'])
  store.updateTask('alone', { state: 'done' })
  assert.deepEqual(busy(), [])
})

test('links join only the crews that exist, and the bans of a linked crew are shown', () => {
  const { store, graph } = setup()
  const crews = { calc: { name: 'К', project: '/work/calc' }, site: { name: 'С', project: '/work/site', exclude: ['group:claude'] } }
  store.addLink({ id: 'l1', from: 'site', to: 'calc', note: 'цены', createdAt: 1 })
  store.addLink({ id: 'l2', from: 'gone', to: 'calc', createdAt: 2 })
  store.touchLink('l1', 77)
  const found = graph({ crews })
  assert.deepEqual(found.links, [{ id: 'l1', from: 'site', to: 'calc', note: 'цены', at: 77 }])
  assert.deepEqual(found.crews.map(({ exclude }) => exclude), [['Claude'], ['Claude']])
})

test('what a crew is busy with, in words for the crews linked with it', () => {
  const { store, health, task, leg, say } = setup()
  const now = () => busyWith(config(), store, health, 'calc')
  assert.equal(now(), undefined)
  task('root', { state: 'running', title: 'Скидки sk-abcdefgh12345678' })
  task('p', { parent: 'root', step: 'plan', role: 'lead', who: 'Ведущий', state: 'done', answer: PLAN })
  task('b1', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер', duty: 'Считает', state: 'running' })
  task('b2', { parent: 'root', step: 'build', role: 'builder', who: 'Маляр', duty: 'Красит' })
  leg('b1')
  say('b1', 'tool', 'edit: /work/calc/calc.py')
  const text = now()!
  assert.doesNotMatch(text, /sk-abc|\/work/)
  assert.deepEqual(text.split('\n').slice(1), [
    '- Ведущий: готово, План готов, шагов: 2', '- Мастер (Считает): работает, правит calc.py', '- Маляр (Красит): на очереди', '- Проверяющий: на очереди',
  ])
  assert.match(text, /^Сейчас задача «Скидки .*»: в работе, Шаг 1 из 2\n/)
  store.updateTask('root', { state: 'done' })
  assert.equal(now(), undefined)
})

test('live words get into the graph only when they are asked for', () => {
  const { store, health, task, leg } = setup()
  task('root', { state: 'running' })
  task('b', { parent: 'root', step: 'build', role: 'builder', state: 'running', agent: 'opus' })
  leg('b')
  const voice = { kind: 'thinks' as const, text: 'про скидку', at: NOW }, helper = { id: 'h', name: 'Поиск', state: 'working' as const, since: NOW }
  const live = { of: (step: string) => step === 'b' ? { voice, spent: { tokens: 5, about: true as const }, helpers: [helper] } : undefined }
  const seen = (...more: [typeof live?]) => buildGraph(config(), store, health, NOW, ...more).crews[0].members.find(({ role }) => role === 'builder')!
  assert.deepEqual([seen(live).voice, seen(live).spent, seen(live).helpers], [voice, { tokens: 5, about: true }, [helper]])
  assert.deepEqual([seen().voice, seen().helpers], [undefined, undefined])
})

test('while its helpers are at work the agent is not silent', () => {
  const { store, health, task, leg } = setup()
  task('root', { state: 'running' })
  task('b', { parent: 'root', step: 'build', role: 'builder', state: 'running', agent: 'opus' })
  const id = leg('b'), signal = (live?: Parameters<typeof buildGraph>[4]) => buildGraph(config(), store, health, NOW, live).crews[0].members[1].signalAt
  store.addTrace({ task: 'b', at: NOW - 5000, leg: id, helper: 'h', kind: 'does', text: 'x' })
  assert.equal(signal(), NOW - 5000, 'the hub knows it too')
  const voice = { kind: 'thinks' as const, at: NOW - 10 }
  assert.equal(signal({ of: () => ({ helpers: [{ id: 'h', name: 'Поиск', state: 'working', since: 1, voice }] }) }), NOW - 10)
})

test('after a restart the helpers come from the database, and those at work are never left out', () => {
  const { store, health, task, leg } = setup()
  task('root', { state: 'running' })
  task('b', { parent: 'root', step: 'build', role: 'builder', state: 'running', agent: 'opus' })
  const id = leg('b')
  for (let i = 0; i < 14; i++) store.putHelper('b', id, { id: `h${i}`, name: `П${i}`, state: i ? 'done' : 'working', since: i })
  const seen = (live: NonNullable<Parameters<typeof buildGraph>[4]>) => buildGraph(config(), store, health, NOW, live).crews[0].members[1]
  const idle = seen({ of: () => undefined })
  assert.deepEqual([idle.helped, idle.helpers!.length, idle.helpers![0].id, idle.helpers![1].id, idle.voice], [14, 12, 'h0', 'h3', undefined])
  const busy = seen({ of: () => ({ helpers: [{ id: 'h0', name: 'П0', state: 'failed', since: 0 }, { id: 'new', name: 'Новый', state: 'working', since: 20 }] }) })
  assert.deepEqual([busy.helped, busy.helpers!.at(-1)!.id, busy.helpers!.some(({ id }) => id === 'h0')], [15, 'new', false])
})

test('the course, the tokens and what was handed over get into the graph', () => {
  const { store, health, task, leg, graph } = setup()
  task('root', { state: 'running', title: 'Скидки', copy: { to: 'folder' } })
  task('p', { parent: 'root', step: 'plan', role: 'lead', who: 'Ведущий', state: 'done', answer: PLAN })
  store.updateLeg(leg('p', 'oc'), { endedAt: NOW - 100, outcome: 'done', model: 'a/n', usage: { input: 900, cached: 500, output: 100 } })
  task('b', { parent: 'root', step: 'build', role: 'builder', who: 'Мастер', state: 'running' })
  store.updateLeg(leg('b'), { usage: { input: 70, output: 0 }, about: true })
  const [{ task: shown, edges, members }] = graph().crews
  assert.deepEqual(shown!.course!.stops.map(({ title, state, ais }) => [title, state, ais]),
    [['План', 'done', ['n']], ['b', 'working', ['opus']], ['Просмотр', 'next', undefined], ['Приёмка', 'next', undefined]])
  assert.deepEqual([shown!.course!.at, shown!.spent, members[1].spent], [2, { tokens: 570, about: true }, { tokens: 70, about: true }])
  assert.deepEqual(edges[0].last, { at: edges[0].at, text: 'План: 2 части', whole: 'a; b' })
  const { crews: [live] } = buildGraph(config(), store, health, NOW, { of: step => step === 'b' ? { spent: { tokens: 90, about: true }, helpers: [] } : undefined })
  assert.deepEqual([live.task!.spent, live.members[1].spent], [{ tokens: 590, about: true }, { tokens: 90, about: true }], 'the run that goes on is counted once')
  // Corrections are work of the same one: his number and his helpers do not begin anew.
  store.updateLeg(store.legs('b')[0].id, { endedAt: NOW, outcome: 'done' })
  store.updateTask('b', { state: 'done' })
  store.putHelper('b', store.legs('b')[0].id, { id: 'h', name: 'Поиск', state: 'done', since: 1, ended: 2 })
  task('f', { parent: 'root', step: 'fix', role: 'builder', who: 'Мастер', state: 'running' })
  leg('f')
  const { crews: [{ members: [, fixing] }] } = buildGraph(config(), store, health, NOW, { of: step => step === 'f' ? { spent: { tokens: 30 }, helpers: [] } : undefined })
  assert.deepEqual([fixing.task, fixing.spent, fixing.helpers?.map(({ name }) => name)], ['f', { tokens: 100, about: true }, ['Поиск']])
  // The owner has forbidden the review, so nobody waits at the reviewer.
  assert.equal(graph({ limits: { review: 'never' } }).crews[0].members.at(-1)!.state, 'idle')
})

test('nobody guesses which model a run has reached when none has answered', () => {
  const { store, task, leg, graph } = setup()
  task('root', { state: 'running' })
  task('b', { parent: 'root', step: 'build', role: 'builder', state: 'running' })
  store.updateLeg(leg('b', 'oc'), { endedAt: NOW, outcome: 'failed' })
  leg('b')
  assert.deepEqual(graph().crews[0].task!.course!.stops[0].ais, ['Свои модели', 'opus'])
})

const TEAM = {
  des: { title: 'Дизайнер', duty: 'вид' }, sec: { title: 'Безопасность', duty: 'дыры', looks: true as const, after: true as const }, test: { title: 'Тестировщик', duty: 'тесты', after: true as const },
}
const withRoles = (more: object = {}) => ({ crews: { calc: { name: 'Калькулятор', project: '/work/calc', ...more } } }) as Partial<Config>
/** Parts of one task: `after` are numbers of parts, as the lead writes them. */
function parted({ task }: ReturnType<typeof setup>, parts: (Partial<Task> & { on?: number[] })[], root: Partial<Task> = {}) {
  task('root', { state: 'running', check: 'npm test', ...root })
  task('p', { parent: 'root', step: 'plan', role: 'lead', state: 'done', answer: PLAN })
  parts.forEach(({ on, ...part }, index) => task(`b${index + 1}`, { parent: 'root', step: 'build', role: 'builder', who: `М${index + 1}`, title: `Ч${index + 1}`, ...(on && { after: on.map(n => `b${n}`) }), ...part }))
}
const lines = (crew: { edges: { from: string, to: string, kind: string }[] }) => crew.edges.filter(({ kind }) => kind === 'flow').map(({ from, to }) => `${from}>${to}`.replaceAll('builder:', ''))

test('the roles of the owner have their circles in the order of the work, with and without a task', () => {
  const all = setup(), config = withRoles({ roles: TEAM, check: 'npm test' })
  const [calm] = all.graph(config).crews
  assert.deepEqual(calm.members.map(({ id, role, own, looks, state }) => [id, role, own, looks, state]), [
    ['lead', 'lead', undefined, undefined, 'idle'], ['builder', 'builder', undefined, undefined, 'idle'], ['role:des', 'builder', 'des', undefined, 'idle'], ['check', 'check', undefined, undefined, 'idle'],
    ['role:sec', 'builder', 'sec', true, 'idle'], ['role:test', 'builder', 'test', undefined, 'idle'], ['reviewer', 'reviewer', undefined, undefined, 'idle']])
  assert.deepEqual(lines(calm), ['lead>builder', 'lead>role:des', 'builder>check', 'check>role:sec', 'check>role:test', 'check>reviewer'])
  parted(all, [{ on: [], state: 'running' }, { on: [], state: 'running', role: 'des', who: 'Дизайнер' }, { on: [], role: 'des', who: 'Дизайнер' }])
  const [crew] = all.graph(config).crews
  assert.deepEqual(crew.members.map(({ id, own, state }) => [id, own, state]), [
    ['lead', undefined, 'done'], ['builder:b1', undefined, 'working'], ['role:des', 'des', 'working'], ['builder:b3', undefined, 'next'],
    ['check', undefined, 'next'], ['role:sec', 'sec', 'next'], ['role:test', 'test', 'next'], ['reviewer', undefined, 'next']], 'his second part is a circle of its own')
  assert.equal(crew.members[3].title, 'Дизайнер'); assert.equal(crew.members[2].task, 'b2')
  assert.equal(crew.members[3].doing, 'ждёт свободного места')
  assert.deepEqual(crew.members.slice(4).map(({ after }) => after), [['builder:b1', 'role:des', 'builder:b3'], ['check'], ['check'], ['check']])
  assert.equal(crew.task!.step, 'Работают двое: М1, Дизайнер')
  // Removed while he works: the circle stays until the task is over.
  assert.deepEqual(all.graph(withRoles({ check: 'npm test' })).crews[0].members.map(({ id, title }) => [id, title])[2], ['role:des', 'Дизайнер'])
})

test('who waits for whom and the resting lines: a fan, a chain, a diamond', () => {
  const show = (parts: Parameters<typeof parted>[1], root?: Partial<Task>) => { const all = setup(); parted(all, parts, root); return all.graph(withRoles({ check: 'npm test' })).crews[0] }
  const waits = (crew: ReturnType<typeof show>) => Object.fromEntries(crew.members.flatMap(({ id, after }) => after ? [[id.replace('builder:', ''), after.map(id => id.replace('builder:', ''))]] : []))

  const fan = show([{ on: [], state: 'running' }, { on: [], state: 'running' }, { on: [1, 2] }])
  assert.deepEqual(waits(fan), { b3: ['b1', 'b2'], check: ['b3'], reviewer: ['check'] })
  assert.deepEqual(lines(fan).sort(), ['b1>b3', 'b2>b3', 'b3>check', 'check>reviewer', 'lead>b1', 'lead>b2'])
  const chain = show([{ on: [], state: 'done' }, { on: [1], state: 'running' }, { on: [2] }])
  assert.deepEqual(waits(chain), { b3: ['b2'], check: ['b3'], reviewer: ['check'] })
  assert.deepEqual(lines(chain).sort(), ['b1>b2', 'b2>b3', 'b3>check', 'check>reviewer', 'lead>b1'])
  const diamond = show([{ on: [], state: 'done' }, { on: [1], state: 'done' }, { on: [1], state: 'running' }, { on: [2, 3] }])
  assert.deepEqual(waits(diamond), { b4: ['b3'], check: ['b4'], reviewer: ['check'] }, 'whoever is ready holds nobody')
  assert.deepEqual(lines(diamond).sort(), ['b1>b2', 'b1>b3', 'b2>b4', 'b3>b4', 'b4>check', 'check>reviewer', 'lead>b1'])
  const bare = show([{ on: [], state: 'running' }, { on: [], state: 'done' }], { check: undefined })
  assert.deepEqual(waits(bare), { reviewer: ['b1'] })

  // Nothing here goes side by side, and nobody hears anything new.
  const row = show([{ state: 'running' }, {}])
  assert.deepEqual(lines(row), ['lead>b1', 'b1>b2', 'b2>check', 'check>reviewer'])
  assert.ok(!/"after"|"own"|"looks"|"now"/.test(JSON.stringify(row)))
})

test('a round of three who look, and corrections that all of them look at again', () => {
  const all = setup(), config = withRoles({ roles: TEAM, check: 'npm test' })
  parted(all, [{ state: 'done' }], { checks: [{ at: 1, step: 'b1', ok: true }] })
  const look = (id: string, patch: Partial<Task>) => all.task(id, { parent: 'root', step: 'review', state: 'done', answer: answer({ findings: [] }), ...patch })
  look('t', { role: 'test', who: 'Тестировщик' }); look('s', { role: 'sec', who: 'Безопасность', looks: true, state: 'running', after: ['t'] }); look('r', { role: 'reviewer', who: 'Проверяющий', state: 'running', after: ['t'] })
  const states = () => all.graph(config).crews[0].members.map(({ id, state }) => `${id} ${state}`)
  assert.deepEqual(states().slice(2), ['role:des idle', 'check done', 'role:test done', 'role:sec working', 'reviewer working'])
  assert.deepEqual(lines(all.graph(config).crews[0]).filter(line => line.startsWith('check')).sort(), ['check>reviewer', 'check>role:sec', 'check>role:test'])
  all.store.updateTask('s', { state: 'done' }); all.store.updateTask('r', { state: 'done' })
  all.task('f', { parent: 'root', step: 'fix', role: 'builder', who: 'М1', state: 'running' })
  assert.deepEqual(states().filter(line => !line.includes('lead')), ['builder:b1 working', 'role:des idle', 'check done', 'role:test next', 'role:sec next', 'reviewer next'])
  assert.deepEqual(all.graph(config).crews[0].members.find(({ id }) => id === 'role:sec')!.after, ['builder:b1'])
})

test('attention: a part that has stopped while the others work, with the id of the part', () => {
  const all = setup(), config = withRoles()
  parted(all, [{ on: [], state: 'running' }, { on: [], state: 'stopped', note: 'какой цвет?', title: 'Корзина' }, { on: [], state: 'failed', note: 'не вышло', title: 'Меню' }])
  all.store.updateLeg(all.leg('b2'), { endedAt: NOW, outcome: 'blocked' })
  const { attention, crews: [crew] } = all.graph(config)
  assert.deepEqual(attention, [
    { text: 'Часть «Корзина» остановилась: какой цвет? Остальные работают', action: 'say', crew: 'calc', task: 'b2' },
    { text: 'Часть «Меню» остановилась: не вышло. Остальные работают', action: 'resume', crew: 'calc', task: 'b3' }])
  assert.deepEqual(crew.members.map(({ id, state }) => [id, state]).slice(1, 4), [['builder:b1', 'working'], ['builder:b2', 'you'], ['builder:b3', 'failed']])
  assert.equal(crew.state, 'working')
})

test('why the parts go one after another is said in the panel', () => {
  const all = setup()
  parted(all, [{ state: 'running' }, {}], { inRow: 'папка не в git' })
  assert.equal(all.graph(withRoles()).crews[0].task!.step, 'Шаг 1 из 2. Части делаются по очереди: папка не в git')
})

test('the time of a task goes from its first step at work, not from its place in the queue', () => {
  const { task, leg, graph } = setup()
  task('root', { state: 'queued' })
  assert.equal(graph().crews[0].task!.startedAt, NOW - DAY / 2 + 1, 'nothing has begun yet')
  task('plan', { parent: 'root', step: 'plan', role: 'lead', state: 'done' })
  leg('plan', 'opus', NOW - 5000)
  task('b', { parent: 'root', step: 'build', role: 'builder', state: 'running' })
  leg('b', 'opus', NOW - 1000)
  assert.equal(graph().crews[0].task!.startedAt, NOW - 5000)
})
