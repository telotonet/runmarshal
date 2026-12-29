import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildGraph } from '../src/graph.ts'
import { Health } from '../src/health.ts'
import { openStore } from '../src/store.ts'
import type { Config, JournalEntry, Task } from '../src/types.ts'

const DAY = 24 * 60 * 60 * 1000
const tempFile = () => join(mkdtempSync(join(tmpdir(), 'baton-store-')), 'data/baton.db')
const task = (id: string, patch: Partial<Task> = {}): Task => ({
  id, title: id, dir: '/d', project: '/d', prompt: 'p', team: 'default', state: 'queued', createdAt: 1, updatedAt: Date.now(), ...patch,
})
const entry = (text: string): JournalEntry => ({ at: 1, leg: 1, agent: 'opus', kind: 'text', text })

test('loading is silent, other warnings still get through', () => {
  const code = `const { openStore } = await import(${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)}); openStore(':memory:').close(); process.emitWarning('still here')`
  const { stderr, status } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', cwd: mkdtempSync(join(tmpdir(), 'baton-cwd-')) })
  assert.equal(status, 0, stderr)
  assert.doesNotMatch(stderr, /SQLite/)
  assert.match(stderr, /still here/)
})

test('data survives reopening, two connections work together, the file is private', () => {
  const file = tempFile()
  const first = openStore(file)
  const second = openStore(file)
  first.createTask(task('t'))
  second.putHealth({ key: 'k', state: 'down', kind: 'quota', until: 5, exact: true, strikes: 1, since: 1 })
  assert.equal(second.getTask('t')?.title, 't')
  first.close()
  second.close()
  const reopened = openStore(file)
  assert.equal(reopened.getHealth('k')?.until, 5)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  reopened.clearHealth('k')
  assert.deepEqual([reopened.getHealth('k'), reopened.health()], [undefined, []])
  reopened.close()
})

test('old finished tasks and all their rows are pruned on open, while recent, unfinished and owner-waiting tasks stay', () => {
  const file = tempFile()
  const store = openStore(file)
  const now = Date.now(), old = now - 31 * DAY
  const usage = { source: 'gateway', provider: 'a', model: 'm', input: 10, output: 5, cached: 0, cost: 0, ok: true } as const
  const putAll = (id: string, at: number) => {
    store.addJournal(id, { ...entry(id), at })
    store.startLeg({ task: id, agent: 'opus', startedAt: at })
    store.putHelper(id, 1, { id: `h-${id}`, name: 'Поиск', state: 'done', since: at })
    store.addTrace({ task: id, at, leg: 1, kind: 'thinks', text: `trace ${id}` })
    store.addEvent({ at, kind: 'task', text: `event ${id}`, task: id })
  }

  // An old finished crew task with its step, and every growing table around it.
  store.createTask(task('finished', { state: 'done', crew: 'site', createdAt: old, updatedAt: old }))
  store.createTask(task('finished-1', { state: 'done', crew: 'site', parent: 'finished', step: 'build', createdAt: old, updatedAt: old }))
  for (const id of ['finished', 'finished-1']) putAll(id, old)
  store.addNews({ at: old, from: 'site', to: 'other', kind: 'tells', text: 'old news of finished', task: 'finished', root: 'finished-1' })
  store.addNews({ at: old, from: 'site', to: 'other', kind: 'tells', text: 'waits for next task', task: 'finished' })
  store.addTicket({ key: 'jira:x/OLD-1', source: 'x', task: 'finished', state: 'done', at: old })
  store.addTicket({ key: 'jira:x/OLD-2', source: 'x', task: 'finished', state: 'dropped', at: old })
  store.addTicket({ key: 'jira:x/OLD-3', source: 'x', task: 'finished', state: 'taken', at: old })

  store.addTicket({ key: 'schedule:x/2020-01-01', source: 'x', task: 'finished', state: 'done', at: old })

  // Unfinished, asking, waiting for acceptance and caught in the middle of a write: never deleted.
  const kept: [string, Partial<Task>][] = [
    ['waiting', { state: 'waiting' }],
    ['asking', { state: 'stopped', asks: 'answer' }],
    ['blocked', { state: 'stopped', note: 'агенту нужен ответ' }],
    ['copy', { state: 'done', copy: { to: 'folder', made: 1 } }],
    ['writing', { state: 'stopped', writing: { dir: '/d', now: 'a', goal: 'b' } }],
  ]
  for (const [id, patch] of kept) {
    store.createTask(task(id, { crew: 'site', createdAt: old, updatedAt: old, ...patch }))
    putAll(id, old)
    if (id === 'blocked') store.updateLeg(store.legs(id)[0].id, { outcome: 'blocked', endedAt: old })
    store.addNews({ at: old, from: 'site', to: 'other', kind: 'tells', text: `news ${id}`, task: id, root: id })
  }
  store.createTask(task('recent', { state: 'done', crew: 'site', createdAt: now, updatedAt: now }))
  putAll('recent', now)

  store.addEvent({ at: old, kind: 'error', text: 'old event without task' })
  store.addEvent({ at: now, kind: 'error', text: 'new event without task' })
  store.addUsage({ ...usage, at: old })
  store.addUsage({ ...usage, at: now, input: 20 })
  store.close()

  const reopened = openStore(file)
  const gone = reopened.getTask('finished')
  assert.equal(gone, undefined, 'the old finished root is gone')
  assert.equal(reopened.getTask('finished-1'), undefined, 'and its step with it')
  for (const id of ['finished', 'finished-1']) {
    assert.deepEqual([reopened.legs(id), reopened.journal(id), reopened.helpers(id), reopened.talk([id], 100)], [[], [], [], []], id)
  }
  assert.equal(reopened.events(100).some(event => event.text?.startsWith('event finished') || event.text === 'old event without task'), false)
  assert.deepEqual(reopened.newsOf('finished').map(({ text }) => text), ['waits for next task'], 'old news of a finished task is gone, news waiting for the next task stays')
  assert.deepEqual([reopened.newsOf('finished-1'), reopened.waitingNews('other').map(({ text }) => text)], [[], ['waits for next task']])
  assert.deepEqual(reopened.tickets('x').map(({ key, state }) => [key, state]),
    [['jira:x/OLD-1', 'done'], ['jira:x/OLD-2', 'dropped'], ['jira:x/OLD-3', 'taken']],
    'a ticket is never forgotten: it may still be open there and would be done again; old hours of a schedule go')
  assert.deepEqual(reopened.usageSince(0).map(({ input, requests }) => [input, requests]), [[20, 1]], 'old usage is pruned')

  for (const [id] of kept) {
    assert.ok(reopened.getTask(id), `${id} stays`)
    assert.deepEqual([reopened.journal(id).length, reopened.legs(id).length, reopened.helpers(id).length], [1, 1, 1], id)
    assert.ok(reopened.events(100).some(event => event.text === `event ${id}`), `old event of ${id} stays`)
    assert.deepEqual(reopened.newsOf(id).map(({ text }) => text), [`news ${id}`], `old news of ${id} stays`)
  }
  assert.ok(reopened.getTask('recent'))
  assert.equal(reopened.journal('recent').length, 1)
  assert.ok(reopened.events(100).some(event => event.text === 'new event without task'))
  reopened.close()
})

test('prune takes its number of days and cuts off everything older than that', () => {
  const store = openStore(':memory:')
  const now = Date.now(), day = 24 * 60 * 60 * 1000
  store.createTask(task('older', { state: 'done', crew: 'site', createdAt: now - 3 * day, updatedAt: now - 3 * day }))
  store.createTask(task('fresh', { state: 'done', crew: 'site', createdAt: now - day, updatedAt: now - day }))
  for (const id of ['older', 'fresh']) store.addJournal(id, { ...entry(id), at: now - 3 * day })
  store.addUsage({ at: now - 3 * day, source: 'gateway', provider: 'a', model: 'm', input: 1, output: 1, ok: true })
  store.prune(2, now)
  assert.deepEqual([store.getTask('older'), store.getTask('fresh')?.id, store.journal('older'), store.journal('fresh').length], [undefined, 'fresh', [], 1])
  assert.deepEqual(store.usageSince(0), [])
})

test('the parts of a goal stay as long as the goal is not over', () => {
  const store = openStore(':memory:')
  const now = Date.now(), old = { state: 'done' as const, createdAt: 1, updatedAt: 1 }, state = { version: 1, rounds: 0 }
  store.createTask(task('going', { ...old, mode: 'goal', crews: ['a', 'b'], goalState: { ...state, phase: 'parts' } }))
  store.createTask(task('part', { ...old, crew: 'a', goal: 'going' }))
  store.createTask(task('step', { ...old, crew: 'a', parent: 'part' }))
  store.createTask(task('single', { ...old, mode: 'goal', crews: ['a', 'b'], goalState: { ...state, phase: 'parts', one: { crew: 'a', task: 'only' } } }))
  store.createTask(task('only', { ...old, crew: 'a' }))
  store.createTask(task('over', { ...old, mode: 'goal', crews: ['a', 'b'], goalState: { ...state, phase: 'accepted' } }))
  store.createTask(task('taken', { ...old, crew: 'a', goal: 'over' }))
  store.prune(2, now)
  assert.deepEqual(['part', 'step', 'only', 'taken'].map(id => store.getTask(id)?.id), ['part', 'step', 'only', undefined])
})

test('tasks: patch, clearing a field, filter, unknown id', () => {
  const store = openStore(':memory:')
  store.createTask(task('a', { createdAt: 1, note: 'n' }))
  store.createTask(task('b', { createdAt: 2 }))
  const updated = store.updateTask('a', { state: 'running', note: undefined, updatedAt: 7 })
  assert.deepEqual([updated.state, updated.updatedAt], ['running', 7])
  assert.equal('note' in store.getTask('a')!, false)
  assert.deepEqual(store.listTasks().map(item => item.id), ['b', 'a'])
  assert.deepEqual(store.listTasks({ state: 'running' }).map(item => item.id), ['a'])
  assert.deepEqual(store.listTasks({ limit: 1 }).map(item => item.id), ['b'])
  assert.throws(() => store.updateTask('zzz', {}), /unknown task/)
  assert.equal(store.getTask('zzz'), undefined)
})

test('legs and journal keep their order', () => {
  const store = openStore(':memory:')
  const first = store.startLeg({ task: 't', agent: 'opus', startedAt: 1 })
  const second = store.startLeg({ task: 't', agent: 'codex', startedAt: 2 })
  store.updateLeg(first, { endedAt: 2, outcome: 'failed', failure: { kind: 'quota', message: 'm', scope: 'provider' } })
  const legs = store.legs('t')
  assert.deepEqual(legs.map(leg => [leg.id, leg.agent, leg.outcome]), [[first, 'opus', 'failed'], [second, 'codex', undefined]])
  assert.equal(legs[0].failure?.kind, 'quota')
  for (const text of ['1', '2', '3']) store.addJournal('t', entry(text))
  assert.deepEqual(store.journal('t', 2), [entry('2'), entry('3')])
})

test('usage totals, limits', () => {
  const store = openStore(':memory:')
  const usage = { source: 'gateway', provider: 'a', model: 'm', input: 10, output: 5, cached: 0, cost: 0.5 } as const
  store.addUsage({ ...usage, at: 1, ok: true })
  store.addUsage({ ...usage, at: 100, ok: true })
  store.addUsage({ ...usage, at: 101, ok: false })
  assert.deepEqual(store.usageSince(100), [{ source: 'gateway', provider: 'a', model: 'm', input: 20, output: 10, requests: 2, errors: 1, cost: 1 }])
  store.putLimits('claude', [{ name: '5h', used: 0.2 }])
  store.putLimits('claude', [{ name: '5h', used: 0.9 }])
  assert.deepEqual(store.limits().map(({ account, windows }) => [account, windows[0].used]), [['claude', 0.9]])
})

test('limit windows reported one at a time do not erase each other until they reset', () => {
  const store = openStore(':memory:')
  const resetAt = Date.now() + DAY
  store.putLimits('claude', [{ name: '5h', used: 0.99, resetAt }])
  store.putLimits('claude', [{ name: 'week', used: 0.8, resetAt: 1000 }])
  store.putLimits('claude', [{ name: '5h', used: 1, resetAt }])
  assert.deepEqual(store.limits()[0].windows, [{ name: '5h', used: 1, resetAt }])
  store.putLimits('claude', [{ name: 'week', used: 0.8, resetAt }])
  assert.deepEqual(store.limits()[0].windows.map(window => [window.name, window.used]), [['5h', 1], ['week', 0.8]])
})

test('listeners get events, journal entries and tasks', () => {
  const store = openStore(':memory:')
  const seen: unknown[] = []
  store.on('event', event => seen.push(['event', event.id, event.text]))
  store.on('journal', (id, item) => seen.push(['journal', id, item.text]))
  store.on('task', item => seen.push(['task', item.id, item.state]))
  const { id } = store.addEvent({ at: 1, kind: 'switch', text: 'x', task: 't', data: { from: 'a' } })
  store.addJournal('t', entry('j'))
  store.createTask(task('t'))
  store.updateTask('t', { state: 'done' })
  assert.deepEqual(seen, [['event', id, 'x'], ['journal', 't', 'j'], ['task', 't', 'queued'], ['task', 't', 'done']])
  store.addEvent({ at: 2, kind: 'up', text: 'y' })
  assert.deepEqual(store.events(10), [{ id: id + 1, at: 2, kind: 'up', text: 'y' }, { id, at: 1, kind: 'switch', text: 'x', task: 't', data: { from: 'a' } }])
  assert.deepEqual(store.events(10, id).map(event => event.text), ['y'])
})

test('steps belong to their root and are left out of the owner\'s list', () => {
  const store = openStore(':memory:')
  store.createTask({ ...task('r'), crew: 'site' })
  for (const id of ['r-1', 'r-2']) store.createTask({ ...task(id), crew: 'site', parent: 'r' })
  store.createTask(task('other'))
  assert.deepEqual(store.steps('r').map(({ id }) => id), ['r-1', 'r-2'])
  assert.deepEqual(store.steps('other'), [])
  assert.deepEqual(store.listTasks({ top: true }).map(({ id }) => id).sort(), ['other', 'r'])
  assert.deepEqual(store.listTasks({ top: true, crew: 'site' }).map(({ id }) => id), ['r'])
  assert.equal(store.listTasks().length, 4)
})

test('a database of an older version opens, and the places of its cards are gone', () => {
  const file = tempFile()
  const store = openStore(file)
  store.createTask(task('t'))
  store.close()
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const old = new DatabaseSync(file)
  old.exec(`create table layout (id text primary key, x real not null, y real not null); insert into layout values ('a', 1, 2)`)
  for (let i = 0; i < 2; i++) assert.deepEqual(openStore(file).listTasks().map(({ id }) => id), ['t'])
  assert.deepEqual(old.prepare(`select name from sqlite_master where name = 'layout'`).all(), [])
})

test('a database from before the sources opens with its crews, tasks and works that wait, and takes tickets', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-store-')), 'old.db')
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const old = new DatabaseSync(file)
  old.exec(`
    create table health (key text primary key, data text not null);
    create table limits (account text primary key, at integer not null, windows text not null);
    create table usage (at integer not null, source text not null, provider text not null, model text not null, input integer not null, output integer not null, cached integer not null, cost real not null, ok integer not null);
    create table events (id integer primary key autoincrement, at integer not null, kind text not null, text text not null, task text, data text);
    create table tasks (id text primary key, state text not null, createdAt integer not null, updatedAt integer not null, data text not null);
    create table legs (id integer primary key autoincrement, task text not null, data text not null);
    create table journal (id integer primary key autoincrement, task text not null, at integer not null, leg integer not null, agent text not null, kind text not null, text text not null);
    create index usage_at on usage (at); create index legs_task on legs (task); create index journal_task on journal (task); create index tasks_parent on tasks (json_extract(data, '$.parent'));
    create table links (id text primary key, "from" text not null, "to" text not null, note text, createdAt integer not null, at integer, unique ("from", "to"));`)
  const put = (value: Task) => old.prepare('insert into tasks values (?, ?, ?, ?, ?)').run(value.id, value.state, value.createdAt, value.updatedAt, JSON.stringify(value))
  put({ ...task('done'), state: 'done', crew: 'site', copy: { to: 'folder', made: 1 } })
  put({ ...task('done-1'), state: 'done', crew: 'site', parent: 'done', step: 'build' })
  put({ ...task('stopped'), state: 'stopped', crew: 'site', note: 'остановлена' })
  old.close()
  const store = openStore(file)
  assert.deepEqual(store.listTasks({ top: true, crew: 'site' }).map(({ id }) => id).sort(), ['done', 'stopped'])
  assert.deepEqual([store.steps('done').length, store.tickets('jira'), store.source('jira')], [1, [], undefined])
  const config = { projects: {}, roles: {}, groups: {}, exclude: [], sources: {}, providers: {}, chains: {}, agents: {}, teams: { default: [] }, defaultTeam: 'default', crews: { site: { name: 'Сайт', project: '/x/site' } } } as unknown as Config
  const { crews: [crew], attention } = buildGraph(config, store, new Health(store))
  assert.deepEqual([crew.inbox.map(({ id }) => id), attention.length > 0], [['done'], true], 'the work still waits to be accepted')
  store.addTicket({ key: 'jira:demo/DEMO-1', source: 'jira', task: 'stopped', state: 'taken', at: 1 })
  assert.equal(store.ticket('jira:demo/DEMO-1')!.task, 'stopped')
  const { id } = store.addLink({ id: 'l1', from: 'site', to: 'bot', createdAt: 1 })
  assert.deepEqual([store.quietLink(id, true), store.links()[0].quiet, store.waitingNews('bot')], [true, true, []])
})

test('words between crews: they wait, are given once, and go away with the link', () => {
  const store = openStore(':memory:'), seen: unknown[] = []
  for (const [from, to] of [['a', 'b'], ['b', 'a'], ['c', 'b']]) store.addLink({ id: from + to, from, to, createdAt: 1 })
  store.on('news', ({ id, root }) => seen.push([id, root]))
  const said = { at: Date.now(), kind: 'tells' as const, task: 't' }
  const first = store.addNews({ ...said, from: 'a', to: 'b', text: 'раз', step: 't-1' })
  store.addNews({ ...said, from: 'a', to: 'b', text: 'два' })
  store.addNews({ ...said, from: 'c', to: 'b', text: 'три', task: 'u' })
  store.addNews({ ...said, from: 'b', to: 'a', kind: 'answers', about: 1, text: 'да', root: 't', task: 'r', held: true })
  assert.deepEqual(first, { id: 1, at: said.at, from: 'a', to: 'b', kind: 'tells', text: 'раз', task: 't', step: 't-1' })
  assert.deepEqual(store.giveNews(1, 'r'), { ...first, root: 'r' })
  assert.deepEqual(seen, [[1, undefined], [2, undefined], [3, undefined], [4, 't'], [1, 'r']])
  assert.deepEqual(store.waitingNews('b').map(({ text }) => text), ['два', 'три'])
  assert.deepEqual([store.newsOf('t'), store.newsOf('r')].map(all => all.map(({ text }) => text)), [['раз', 'два', 'да'], ['раз', 'да']])
  assert.deepEqual([store.newsBetween('b', 'a', 2).map(({ text, held }) => [text, held]), store.lastNews('a', 'b')!.text], [[['два', undefined], ['да', true]], 'два'])
  store.removeLink('ab')
  assert.deepEqual([store.waitingNews('b').map(({ text }) => text), store.oneNews(1)!.root], [['три'], 'r'], 'what was given stays')
  store.forgetCrew('c')
  assert.deepEqual(store.waitingNews('b'), [])
})

test('links and events of legs', () => {
  const store = openStore(':memory:')
  const first = store.addLink({ id: 'l1', from: 'a', to: 'b', note: 'старое', createdAt: 1 })
  assert.deepEqual(first, { id: 'l1', from: 'a', to: 'b', note: 'старое', createdAt: 1 })
  assert.deepEqual(store.addLink({ id: 'l2', from: 'a', to: 'b', createdAt: 2 }), first, 'no new note, the old one stays')
  assert.equal(store.addLink({ id: 'l2', from: 'a', to: 'b', note: 'новое', createdAt: 2 }).note, 'новое')
  store.addLink({ id: 'l3', from: 'b', to: 'a', createdAt: 3 })
  store.touchLink('l1', 9)
  assert.deepEqual(store.linkedTo('b'), [{ id: 'l1', from: 'a', to: 'b', note: 'новое', createdAt: 1, at: 9 }])
  assert.deepEqual([store.removeLink('l1'), store.removeLink('l1'), store.links().length], [true, false, 1])
  const seen: unknown[] = []
  store.on('leg', leg => seen.push([leg.id, leg.agent, leg.outcome]))
  const id = store.startLeg({ task: 't', agent: 'opus', startedAt: 1 })
  store.updateLeg(id, { outcome: 'done' })
  assert.deepEqual(seen, [[id, 'opus', undefined], [id, 'opus', 'done']])
})

test('a change that fails in the middle leaves nothing behind', () => {
  const store = openStore(':memory:')
  assert.throws(() => store.atomic(() => {
    store.createTask(task('a'))
    store.atomic(() => store.createTask(task('b')))
    throw new Error('no')
  }), /no/)
  assert.equal(store.listTasks().length, 0)
  assert.equal(store.atomic(() => store.createTask(task('a'))).id, 'a')
})

test('helpers of a step live with it, and those left open are lost', () => {
  const store = openStore(':memory:'), heard: string[] = []
  store.on('helper', (task, { id, state }) => heard.push(`${task} ${id} ${state}`))
  store.createTask(task('a'))
  store.putHelper('a', 1, { id: 'h1', name: 'Поиск', state: 'working', since: 5, voice: { kind: 'does', text: 'читает', at: 6 } })
  store.putHelper('a', 1, { id: 'h2', name: 'Чтение', state: 'working', since: 6 })
  store.putHelper('a', 1, { id: 'h1', name: 'Поиск', state: 'done', since: 5, ended: 9, result: 'Нашёл', spent: { tokens: 7 } })
  assert.deepEqual(store.helpers('a'), [{ id: 'h1', name: 'Поиск', state: 'done', since: 5, ended: 9, result: 'Нашёл', spent: { tokens: 7 } }, { id: 'h2', name: 'Чтение', state: 'working', since: 6 }], 'what it says now is not kept')
  store.loseHelpers(20)
  assert.deepEqual(store.helpers('a').map(({ state, ended }) => [state, ended]), [['done', 9], ['lost', 20]])
  assert.deepEqual(heard.slice(0, 3), ['a h1 working', 'a h2 working', 'a h1 done'])
  store.dropTask('a')
  assert.deepEqual(store.helpers('a'), [])
})

test('the conversation is one history of the journal and of the trace, read from its end by pages', () => {
  const store = openStore(':memory:')
  for (const id of ['a', 'b', 'other']) store.createTask(task(id))
  store.addJournal('a', { ...entry('сказал'), at: 10 })
  store.addTrace({ task: 'b', at: 20, leg: 1, kind: 'thinks', text: 'думает' })
  store.addJournal('b', { ...entry('edit: a.ts'), at: 30, kind: 'tool' })
  store.addJournal('b', { ...entry('вывод'), at: 31, kind: 'tool_end' })
  store.addTrace({ task: 'b', at: 30, leg: 1, helper: 'h', kind: 'does', text: 'я'.repeat(2000) })
  store.addTrace({ task: 'other', at: 40, leg: 1, kind: 'says', text: 'чужое' })
  const all = store.talk(['a', 'b'], 10)
  assert.deepEqual(all.map(({ from, at, text }) => [from, at, text.slice(0, 6)]).slice(0, 2), [['journal', 10, 'сказал'], ['trace', 20, 'думает']])
  assert.deepEqual([all.length, all.every(({ text }) => text.length <= 600)], [4, true])
  assert.deepEqual(store.talk(['a', 'b'], 1).map(({ at }) => at), [30, 30], 'two of one moment come together, or the next page would lose one')
  assert.deepEqual(store.talk(['a', 'b'], 1, 30).map(({ at }) => at), [20])
  for (let i = 0; i < 1600; i++) store.addTrace({ task: 'a', at: 100 + i, leg: 2, kind: 'thinks', text: 'x' })
  assert.equal(store.talk(['a'], 5000).length, 1501)
})

test('the conversation is found by its times, and the last sign of a leg by its number', () => {
  const store = openStore(':memory:')
  store.createTask(task('a'))
  assert.equal(store.heardAt('a', 1), undefined)
  store.addJournal('a', { ...entry('x'), at: 10 })
  assert.equal(store.heardAt('a', 1), 10)
  store.addTrace({ task: 'a', at: 20, leg: 1, helper: 'h', kind: 'does', text: 'x' })
  store.addTrace({ task: 'a', at: 99, leg: 2, kind: 'does', text: 'x' })
  assert.equal(store.heardAt('a', 1), 20)
  const index = (sql: string) => (store as any).db.prepare(`explain query plan ${sql}`).all().map(({ detail }: any) => detail).join()
  assert.match(index("select at from trace where task = 'a' and at < 5"), /trace_at/)
  assert.match(index("select id from trace where task = 'a' and leg = 1 order by id desc"), /trace_leg/)
  assert.match(index("select at from journal where task = 'a' and at < 5 and kind != 'x'"), /COVERING INDEX journal_at/)
})
