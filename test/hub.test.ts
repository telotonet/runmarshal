import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Health } from '../src/health.ts'
import { buildGraph } from '../src/graph.ts'
import { folderKey } from '../src/external.ts'
import { hubGraph, hubMarshal, hubPeople, hubTalk, snapshot, startHub } from '../src/hub.ts'
import type { Word } from '../src/marshal.ts'
import { openStore } from '../src/store.ts'
import type { Config, Graph, Task } from '../src/types.ts'

process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-hub-'))
process.env.HUB_TOKEN = 'hub-token-value'

const config: Config = {
  port: 4141, defaultChain: 'best', defaultTeam: 'default', maxParallel: 3, maxLegs: 40, idleMinutes: 15, projects: {}, crews: {}, sources: {}, roles: {}, groups: {}, exclude: [],
  providers: { a: { type: 'openai', name: 'Alpha', baseUrl: 'http://127.0.0.1:1/v1', key: 'env:NOPE', models: { m: { id: 'm' } } } },
  chains: { best: ['a/m'] },
  agents: { opus: { type: 'claude' }, cx: { type: 'codex', enabled: false } },
  teams: { default: ['cx', 'opus'] },
}

function task(id: string, state: Task['state'], at: number, extra: Partial<Task> = {}): Task {
  return { id, title: 'т'.repeat(500), dir: '/x/game', project: '/x/game', prompt: 'SECRET-PROMPT', team: 'default', state, createdAt: at, updatedAt: at, ...extra }
}

test('snapshot: seconds, redaction, health and no prompts', () => {
  const store = openStore(':memory:')
  const health = new Health(store)
  store.createTask(task('t1', 'running', 5000, { agent: 'opus', note: 'key sk-abcdefgh12345678' }))
  store.addJournal('t1', { at: 1, leg: 1, agent: 'opus', kind: 'tool', text: 'SECRET-COMMAND' })
  health.fail('account:claude', { kind: 'quota', message: 'лимит', scope: 'provider' })
  store.addUsage({ at: Date.now(), source: 'gateway', provider: 'a', model: 'm', input: 10, output: 2, ok: false })
  const body = snapshot(config, store, health) as any
  assert.deepEqual(body.agents.map((agent: any) => [agent.id, agent.state, agent.kind]), [['cx', 'off', undefined], ['opus', 'down', 'quota']])
  assert.ok(body.agents[1].until < Date.now() / 1000 + 3600 * 4)
  assert.equal(body.tasks[0].created, 5)
  assert.equal(body.tasks[0].project, 'game')
  assert.equal(body.tasks[0].title.length, 120)
  assert.equal(body.chains[0].now, 'a/m')
  assert.deepEqual(body.usage, [{ id: 'a', name: 'Alpha', requests: 1, errors: 1, input: 10, output: 2, cost: 0 }])
  assert.doesNotMatch(JSON.stringify(body), /SECRET|sk-abcdefgh/)
})

test('what agents think, say and ask of helpers stays on this Mac', () => {
  const NOW = Date.now(), store = openStore(':memory:'), health = new Health(store)
  const crews = { c: { name: 'Калькулятор', project: '/x/game' } }
  store.createTask(task('root', 'running', NOW, { crew: 'c' }))
  store.createTask(task('p', 'done', NOW, { crew: 'c', parent: 'root', step: 'plan' }))
  store.createTask(task('b', 'running', NOW, { crew: 'c', parent: 'root', step: 'build', role: 'builder', who: 'Мастер', agent: 'opus' }))
  store.startLeg({ task: 'b', agent: 'opus', startedAt: NOW })
  const build = () => buildGraph({ ...config, crews }, store, health, NOW)
  const plain = hubGraph({ ...config, crews }, store, build())
  assert.ok(plain.crews[0]!.task && plain.crews[0]!.edges.length && plain.crews[0]!.members.length > 1)

  const MARK = 'НЕ ДЛЯ ХАБА', spent = { tokens: 987654321 }, voice = { kind: 'thinks' as const, text: MARK, at: NOW }
  const full = build(), [crew] = full.crews
  Object.assign(full, { invented: MARK })
  Object.assign(crew!, { invented: MARK })
  Object.assign(crew!.task!, { spent, course: { stops: [{ n: 1, id: 'b', kind: 'build', title: MARK, state: 'working', line: MARK }], at: 1 }, invented: MARK })
  for (const member of crew!.members) Object.assign(member, { voice, spent, helped: 1, skills: [MARK], invented: MARK, helpers: [{ id: 'h', name: MARK, asked: MARK, result: MARK, state: 'done', since: NOW, voice, spent }] })
  for (const edge of crew!.edges) Object.assign(edge, { last: { at: NOW, text: MARK, whole: MARK }, invented: MARK })
  crew!.recent.push({ id: 'r', title: 'r', state: 'done', at: NOW, invented: MARK } as Graph['crews'][number]['recent'][number])
  const sent = hubGraph({ ...config, crews }, store, full)
  assert.doesNotMatch(JSON.stringify(sent), /НЕ ДЛЯ ХАБА|987654321/)
  sent.crews[0]!.recent.pop()
  assert.deepEqual(sent, plain)
})

test('the hub does not hear which roles the owner has made and who waits for whom', () => {
  const store = openStore(':memory:'), health = new Health(store)
  const crews = { shop: { name: 'Магазин', project: '/x/game', roles: { sec: { title: 'Безопасность', duty: 'дыры', looks: true as const, after: true as const } } } }
  store.createTask(task('r', 'running', 1, { crew: 'shop', title: 'Скидки' }))
  const step = (id: string, state: Task['state'], extra: Partial<Task>) => store.createTask(task(id, state, 2, { parent: 'r', crew: 'shop', title: id, who: id, role: 'builder', step: 'build', ...extra }))
  step('p', 'done', { step: 'plan', role: 'lead' }); step('a', 'running', { after: [] }); step('b', 'running', { after: [] }); step('c', 'queued', { after: ['a', 'b'] })
  const graph = buildGraph({ ...config, crews }, store, health)
  assert.ok(/"after"/.test(JSON.stringify(graph)) && /"own"/.test(JSON.stringify(graph)) && /"now"/.test(JSON.stringify(graph)))
  const body = JSON.stringify((snapshot({ ...config, crews }, store, health) as any).graph)
  assert.ok(body.includes('Безопасность'))
  assert.doesNotMatch(body, /"(after|own|looks|now|made)"/)
})

test('snapshot stays under 48 KB: events go first, then legs, then finished tasks', () => {
  const store = openStore(':memory:')
  for (let i = 0; i < 30; i++) {
    const id = `t${i}`
    store.createTask(task(id, i < 3 ? 'waiting' : 'done', i))
    for (let leg = 0; leg < 12; leg++) {
      store.startLeg({ task: id, agent: 'opus', startedAt: leg, failure: { kind: 'quota', message: 'ы'.repeat(500), scope: 'none' } })
    }
  }
  for (let i = 0; i < 40; i++) store.addEvent({ at: i, kind: 'task', text: 'э'.repeat(500) })
  const body = snapshot(config, store, new Health(store)) as any
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 48 * 1024)
  assert.equal(body.events.length, 0)
  assert.deepEqual(['t0', 't1', 't2'].filter(id => body.tasks.some((task: any) => task.id === id)), ['t0', 't1', 't2'])
})

test('snapshot: a crew is one task with the legs of its steps, and its graph has no code', () => {
  const store = openStore(':memory:')
  const crews = { calc: { name: 'Калькулятор', project: '/x/game' } }
  store.createTask(task('root', 'running', 1, { crew: 'calc', title: 'Скидки' }))
  store.createTask(task('p', 'done', 2, { crew: 'calc', parent: 'root', step: 'plan', answer: 'SECRET-PLAN' }))
  store.createTask(task('b', 'running', 3, { crew: 'calc', parent: 'root', step: 'build', who: 'Мастер', agent: 'opus' }))
  store.startLeg({ task: 'p', agent: 'cx', startedAt: 1000 })
  store.startLeg({ task: 'b', agent: 'opus', startedAt: 2000 })
  store.addJournal('b', { at: 1, leg: 2, agent: 'opus', kind: 'text', text: 'считаю скидку' })
  store.addJournal('b', { at: 2, leg: 2, agent: 'opus', kind: 'tool', text: 'bash: SECRET-COMMAND' })
  const body = snapshot({ ...config, crews }, store, new Health(store)) as any
  assert.deepEqual(body.tasks.map(({ id, agent, last, legs }: any) => [id, agent, last, legs.map((leg: any) => leg.agent)]), [['root', 'opus', 'считаю скидку', ['cx', 'opus']]])
  assert.deepEqual([body.graph.crews[0].name, body.graph.crews[0].members[1].doing], ['Калькулятор', 'выполняет команду'])
  assert.equal(body.graph.exclude, undefined, 'the hub refuses fields it does not know')
  assert.doesNotMatch(JSON.stringify(body), /SECRET|\/x\//)
  store.updateTask('root', { state: 'stopped', note: 'изменения отменены' })
  const { crews: [undone] } = (snapshot({ ...config, crews }, store, new Health(store)) as any).graph
  assert.equal(undone.task.note, 'Изменения отменены')
  assert.doesNotMatch(JSON.stringify(undone), /"(agents|undone)"/, 'the hub knows nothing about what only the page needs')
})

test('the hub hears nothing of what crews say to each other', () => {
  const store = openStore(':memory:'), all = { ...config, crews: { calc: { name: 'Калькулятор', project: '/x/game' }, site: { name: 'Сайт', project: '/x/site' } } }
  store.addLink({ id: 'l1', from: 'calc', to: 'site', note: 'цены', createdAt: 1 })
  store.quietLink('l1', true)
  store.addNews({ at: Date.now(), from: 'calc', to: 'site', kind: 'tells', text: 'SECRET-WORDS', task: 't' })
  const page = buildGraph(all, store, new Health(store), undefined, { of: () => undefined } as any)
  assert.deepEqual([page.links[0].quiet, page.links[0].last?.whole], [true, 'SECRET-WORDS'])
  assert.equal(buildGraph(all, store, new Health(store)).links[0].last, undefined, 'only for the page')
  assert.deepEqual(hubGraph(all, store, page).links, [{ id: 'l1', from: 'calc', to: 'site', note: 'цены' }])
  assert.doesNotMatch(JSON.stringify(snapshot(all, store, new Health(store))), /SECRET|quiet/)
})

test('the hub hears nothing of sources, which it does not know yet', () => {
  const store = openStore(':memory:')
  store.createTask(task('root', 'running', 1, { crew: 'calc', title: 'Скидки', source: 'deps' }))
  const leg = store.startLeg({ task: 'root', agent: 'opus', startedAt: 2000 })
  store.updateLeg(leg, { cost: { usd: 1 } })
  const all = { ...config, crews: { calc: { name: 'Калькулятор', project: '/x/game' } }, sources: { deps: { type: 'schedule' as const, name: 'Зависимости', crew: 'calc', when: { every: 5 }, task: 'Проверь' } } }
  const { graph } = JSON.parse(JSON.stringify(snapshot(all, store, new Health(store))))
  assert.equal(graph.sources, undefined)
  assert.deepEqual(['cost', 'source'].filter(key => key in graph.crews[0].task), [])
  assert.doesNotMatch(JSON.stringify(graph), /Зависимости/)
})

test('the hub hears that a work waits, but not what it does not know', () => {
  const store = openStore(':memory:')
  store.createTask(task('root', 'done', 1, { crew: 'calc', title: 'Скидки', copy: { to: 'folder', made: 0 } }))
  store.createTask(task('last', 'done', 0, { crew: 'calc', title: 'Старая', copy: { to: 'folder', made: 0, end: 'accepted' } }))
  const { graph } = snapshot({ ...config, crews: { calc: { name: 'Калькулятор', project: '/x/game' } } }, store, new Health(store)) as any
  assert.deepEqual([graph.crews[0].state, graph.attention.map(({ text, action }: any) => [text, action])], ['you', [['Ждёт приёмки: Скидки', undefined]]])
  assert.doesNotMatch(JSON.stringify(graph), /inbox|accept/)
  store.createTask(task('work', 'done', -1, { crew: 'calc', title: 'СЕКРЕТ', work: true, copy: { to: 'folder', made: 0 } }))
  const hidden = (snapshot({ ...config, crews: { calc: { name: 'Калькулятор', project: '/x/game' } } }, store, new Health(store)) as any).graph
  assert.deepEqual(hidden.crews, [], 'a waiting task of a work project hides its crew')
  assert.doesNotMatch(JSON.stringify(hidden), /СЕКРЕТ|Калькулятор/)
})

test('snapshot stays under 48 KB with many crews, and those at work are kept', () => {
  const store = openStore(':memory:')
  const ids = Array.from({ length: 60 }, (_, i) => `c${i}`)
  const crews = Object.fromEntries(ids.map(id => [id, { name: id, project: `/x/${id}`, duty: 'д'.repeat(300) }]))
  store.createTask(task('busy', 'running', 1, { crew: 'c59' }))
  store.addLink({ id: 'l', from: 'c0', to: 'c58', createdAt: 1 })
  const body = snapshot({ ...config, crews }, store, new Health(store)) as any
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 48 * 1024)
  const left = body.graph.crews.map(({ id }: any) => id)
  assert.ok(left.length > 5 && left.length < 60 && left.includes('c59'), String(left))
  assert.deepEqual([body.graph.links, body.graph.more], [[], 60 - left.length])
})

test('the snapshot gives up spare models before crews', () => {
  const store = openStore(':memory:')
  const models = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`model-with-a-long-name-${i}`, { id: `m${i}` }]))
  const { graph } = snapshot({
    ...config, providers: { a: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models } }, chains: { best: Object.keys(models).map(model => `a/${model}`) },
    agents: { opus: { type: 'claude' }, oc: { type: 'opencode', model: 'baton/best' } }, teams: { default: ['opus', 'oc'] },
    crews: { calc: { name: 'К', project: '/x/calc' } },
  }, store, new Health(store)) as any
  const ids = graph.spare.ais.map(({ id }: any) => id)
  assert.ok(ids.length > 20 && ids.length < 301, String(ids.length))
  assert.deepEqual([ids[0], graph.spare.relays, graph.crews.length, graph.more], ['agent:opus', [ids], 1, undefined])
})

test('push: commands run once, are acked, and a dead hub is retried', async () => {
  const store = openStore(':memory:')
  const health = new Health(store)
  health.fail('provider:a', { kind: 'billing', message: 'no money', scope: 'provider' })
  store.createTask(task('ready', 'done', 1))
  const done: string[] = []
  const bodies: any[] = []
  const commands = [
    { id: 1, do: 'stop', task: 't1' }, { id: 2, do: 'heal', key: 'provider:a' },
    { id: 3, do: 'shell', task: 't1' }, { id: 4, do: 'resume', task: 'gone' },
    { id: 5, do: 'switch', task: 'ready' }, { id: 6, do: 'resume', task: 'ready' },
  ]
  let finish: () => void
  const finished = new Promise<void>(resolve => finish = resolve)
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', chunk => text += chunk)
    req.on('end', () => {
      assert.equal(req.url, '/agents/push')
      assert.equal(req.headers.authorization, 'Bearer hub-token-value')
      bodies.push(JSON.parse(text))
      // 1: outage, 2: commands, 3: the same commands again, 4: done
      if (bodies.length === 1) return void res.writeHead(500).end('boom')
      res.end(JSON.stringify({ ok: true, commands: bodies.length < 4 ? commands : [] }))
      if (bodies.length === 4) finish()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const hub = startHub({
    store, health,
    runner: { stop: id => done.push(`stop ${id}`), resume: id => { done.push(`resume ${id}`); throw new Error('unknown task') }, switch: id => done.push(`switch ${id}`), heal: key => health.heal(key) },
    config: () => ({ ...config, hub: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, token: 'env:HUB_TOKEN' } }),
    delays: { busy: 10, idle: 10, max: 50 },
  })
  try {
    await finished
  } finally {
    hub.close()
    server.close()
  }
  assert.deepEqual(done, ['stop t1', 'resume gone'])
  assert.equal(health.rows().length, 0)
  assert.deepEqual(bodies[2].acks, [1, 2, 3, 4, 5, 6])
})

test('the hub hears which tickets go and what the marshal asks, and of work projects only a number', () => {
  const store = openStore(':memory:'), steps = [{ id: 'a', type: 'work', title: 'Код' }, { id: 'b', type: 'review', title: 'Ревью' }]
  const own = { ...config, crews: { shop: { name: 'Лавка', project: '/p/shop' }, bank: { name: 'Банк', project: '/p/bank' } }, projects: { '/p/bank': { work: true } } } as unknown as Config
  const run = (id: string, crew: string, state: string, more: object = {}) => ({ id, crew, state, at: 1, steps, by: {}, ticket: { key: `K-${id}`, title: 'Тайна' }, ...more })
  const runs = [run('1', 'shop', 'waits'), run('2', 'shop', 'asks', { at: 0 }), run('3', 'shop', 'done'), run('4', 'bank', 'you', { task: 'w4' }), run('5', 'shop', 'you', { task: 'w5' }), run('6', 'shop', 'going', { at: 0 })] as any
  const told = hubMarshal(own, store, { runs, letters: ['4', undefined], unclear: 2, locked: 0, sessions: 3 }, ['w5'])
  assert.deepEqual(told.asks, [{ title: 'Рабочая задача w4', note: '' }, { title: 'K-2 Тайна', note: 'Взять в работу?' }, { title: 'Письма ждут вашего «да»: 1', note: '' }, { title: 'Непонятно, о какой работе сообщения: 2', note: '' }])
  assert.deepEqual(told.works.map(({ title, step, n, of, state }) => [title, step, n, of, state]), [
    ['K-6 Тайна', 'Код', 1, 2, 'now'], ['K-5 Тайна', 'Ревью', 2, 2, 'you'], ['Рабочая задача w4', undefined, undefined, undefined, 'you'], ['K-1 Тайна', 'Ревью', 2, 2, 'wait'],
  ])
  assert.equal(told.sessions, 3)
  assert.doesNotMatch(JSON.stringify(hubMarshal(own, store, { runs: [runs[3]], letters: [], unclear: 0, locked: 0, sessions: 0 })), /K-4|Тайна|Ревью|bank|Банк/)
})

test('the hub hears who is at work and with whom, and nothing of a folder of a company', () => {
  const now = 1_800_000_000_000, own = { ...config, projects: { '/p/bank': { work: true } } } as unknown as Config
  const row = (id: string, folder: string | undefined, more: object = {}) => ({ id, folderId: folderKey(folder), parent: null, source: 'Codex', project: 'shop', title: `Дело ${id}`, agent: '', model: 'x/gpt', state: 'idle', updated: now - 1000, ...more }) as any
  const rows = [
    row('a', '/p/shop'), row('b', '/p/shop', { state: 'busy', tool: 'Bash', updated: now - 9000 }), row('c', '/p/bank', { title: 'Тайна', state: 'busy' }), row('d', undefined, { title: 'Неизвестно где' }),
    row('e', '/p/shop', { updated: now - 2 * 86_400_000 }), row('f', '/p/shop', { parent: 'a', title: 'Поиск', state: 'busy', tool: 'Read' }), row('g', '/p/shop', { parent: 'a', title: 'Проверка' }), row('h', '/p/bank', { parent: 'c', title: 'Тайный помощник' }),
  ]
  const { people, day } = hubPeople(own, rows, now)
  assert.deepEqual(day, { sessions: 2, helpers: 2, projects: 1 })
  assert.deepEqual(people.map(({ title, state, tool, helpers, busy }) => [title, state, tool, helpers, busy]), [['Дело a', 'now', '', 2, 1], ['Дело b', 'now', 'Bash', 0, 0]])
  assert.deepEqual(people[0]!.team, [{ title: 'Поиск', state: 'now', tool: 'Read' }, { title: 'Проверка', state: 'done', tool: '' }])
  assert.equal(people[0]!.model, 'gpt')
  assert.doesNotMatch(JSON.stringify(people), /Тайн|Неизвестно|\/p\//)
  // One that waits for an answer goes first, and its question stays on the Mac. What the owner has put away asks nothing.
  const asking = hubPeople(own, [row('b', '/p/shop', { state: 'busy' }), row('q', '/p/shop', { asks: 'Удалить базу?', topic: 'Почини базу' }), row('z', '/p/shop', { asks: 'Ещё?', hidden: true })], now).people
  assert.deepEqual(asking.map(({ title, state }) => [title, state]), [['Дело q', 'asks'], ['Дело b', 'now'], ['Дело z', 'done']])
  assert.doesNotMatch(JSON.stringify(asking), /Удалить|Почини/)
})

test('the phone gets only its own part of the talk, within its room', () => {
  const store = openStore(':memory:'), crews = { bank: { name: 'Банк', project: '/p/bank' }, shop: { name: 'Лавка', project: '/p/shop' } }
  const own = { ...config, crews, projects: { '/p/bank': { work: true } } } as unknown as Config
  const words: Word[] = [
    { id: '1', at: 1000, by: 'owner', text: 'сказано на Маке' }, { id: '2', at: 2000, by: 'owner', text: 'с телефона', phone: 5 },
    { id: '3', at: 3000, by: 'marshal', text: 'ключ sk-abcdefgh12345678', phone: true, deeds: [{ do: 'task', args: { crew: 'shop', text: 'Починить '.repeat(30) }, state: 'offered' }] },
    { id: '4', at: 4000, by: 'marshal', text: 'Готово: банк', phone: true, crew: 'bank' }, { id: '5', at: 5000, by: 'marshal', text: '', phone: true, thinking: true },
  ]
  const talk = hubTalk(own, store, { on: true, words })
  assert.deepEqual(talk.words.map(({ id, at, state }) => [id, at, state]), [['2', 2, 'said'], ['3', 3, 'said'], ['5', 5, 'thinks']])
  const [deed] = talk.words[1]!.deeds
  assert.match(deed!.title, /^Задача для «Лавка»: Починить/)
  assert.ok(deed!.note.length > deed!.title.length, 'he sees whole what he agrees to')
  assert.doesNotMatch(JSON.stringify(talk), /sk-abcdefgh|на Маке|банк/i)
  assert.deepEqual(hubTalk(own, store, { on: false, words }).words, [])
  const long = hubTalk(own, store, { on: true, words: Array.from({ length: 30 }, (_, n) => ({ id: `${n}`, at: n, by: 'marshal' as const, text: 'ы'.repeat(5000), phone: true as const })) })
  assert.deepEqual(long.words.map(({ id, cut }) => [id, cut]), [['25', true], ['26', true], ['27', true], ['28', true], ['29', true]].slice(-long.words.length))
  // However much he offers, the link must not choke on it, and what is not shown whole is not asked about.
  const offers = hubTalk(own, store, { on: true, words: Array.from({ length: 12 }, (_, n) => ({ id: `${n}`, at: n, by: 'marshal' as const, text: 'ы'.repeat(3000), phone: true as const, deeds: Array.from({ length: 12 }, () => ({ do: 'say', args: { text: 'ж'.repeat(5000) }, state: 'offered' as const })) })) })
  for (const { words } of [long, offers]) assert.ok(words.length && Buffer.byteLength(JSON.stringify(words)) < 32 * 1024)
  assert.ok(offers.words.at(-1)!.deeds.every(({ cut }) => cut))
})

test('words from the phone reach the marshal, and why one was not taken goes back', async () => {
  const store = openStore(':memory:'), heard: string[] = [], bodies: any[] = []
  let finish: () => void
  const finished = new Promise<void>(resolve => finish = resolve)
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', chunk => text += chunk)
    req.on('end', () => {
      bodies.push(JSON.parse(text))
      res.end(JSON.stringify({ ok: true, watched: true, commands: bodies.length === 1 ? [{ id: 1, do: 'say', text: 'привет' }] : bodies.length === 2 ? [{ id: 2, do: 'say', text: 'ещё' }] : [] }))
      if (bodies.length === 3) finish()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const hub = startHub({
    store, health: new Health(store), runner: { stop() {}, resume() {}, switch() {}, heal() {} },
    office: { brief: () => ({ runs: [], letters: [], unclear: 0, locked: 0, sessions: 0, talk: { on: true, words: [] } }), marshal: { calling: () => false, hear: ({ text }) => { heard.push(text!); if (text === 'ещё') throw new Error('Отвечать некому') } } },
    config: () => ({ ...config, hub: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'env:HUB_TOKEN' } }),
    delays: { talk: 10, busy: 5000, idle: 60_000, max: 60_000 }, // the open talk makes the Mac come sooner
  })
  try { await finished } finally { hub.close(); server.close() }
  assert.deepEqual(heard, ['привет', 'ещё'])
  assert.deepEqual(bodies.map(({ acks, marshal }) => [acks, marshal.talk.problem]), [[[], ''], [[1], ''], [[2], 'Отвечать некому']])
})
