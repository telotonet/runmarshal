import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { boardOf } from '../src/board.ts'
import { getConfig } from '../src/config.ts'
import { buildGraph } from '../src/graph.ts'
import { Health } from '../src/health.ts'
import { ensureToken, startServer } from '../src/server.ts'
import type { Deps } from '../src/server.ts'
import { openStore } from '../src/store.ts'
import type { Config, JournalEntry, Task } from '../src/types.ts'

const home = process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-board-'))
process.env.HOME = join(home, 'home')
mkdirSync(process.env.HOME)

const NOW = Date.parse('2026-05-10T12:00:00')
const DAY = 24 * 60 * 60_000
const project = join(home, 'work', 'calc')
mkdirSync(project, { recursive: true })

const model = { m: { id: 'm', name: 'Большая' }, n: { id: 'n' } }
const config = (patch: Partial<Config> = {}): Config => ({
  port: 4141, defaultChain: 'best', defaultTeam: 'default', maxParallel: 3, maxLegs: 40, idleMinutes: 15,
  projects: {}, roles: {}, groups: {}, exclude: [], sources: {},
  providers: { a: { type: 'openai', name: 'Alpha', baseUrl: 'http://127.0.0.1:1/v1', models: model } },
  chains: { best: ['a/m', 'a/n'] },
  agents: { opus: { type: 'claude', name: 'Opus', model: 'opus' }, oc: { type: 'opencode', name: 'Свои модели', model: 'baton/best' } },
  teams: { default: ['opus', 'oc'] },
  crews: { calc: { name: 'Калькулятор', project, duty: 'Считает' } },
  ...patch,
})

function setup() {
  const store = openStore(':memory:')
  const health = new Health(store, () => NOW)
  let at = NOW - DAY / 2
  const task = (id: string, patch: Partial<Task> = {}): Task => store.createTask({
    id, title: id, dir: project, project, prompt: 'SECRET-PROMPT', team: 'default', crew: 'calc',
    state: 'queued', createdAt: ++at, updatedAt: at, ...patch,
  })
  const leg = (id: string, agent = 'oc', startedAt = ++at) => store.startLeg({ task: id, agent, startedAt })
  const say = (id: string, kind: JournalEntry['kind'], text: string) => store.addJournal(id, { at: ++at, leg: 1, agent: 'oc', kind, text })
  return { store, health, task, leg, say, board: (patch?: Partial<Config>) => boardOf(config(patch), store, health, NOW) }
}

test('the board puts what waits for the owner first, then work, queue and done, the newest on top in each', () => {
  const { task, board } = setup()
  task('done-old', { state: 'done', createdAt: NOW - 9000 })
  task('done-new', { state: 'failed', createdAt: NOW - 8000 })
  task('queue-old', { state: 'queued', createdAt: NOW - 7000 })
  task('queue-new', { state: 'queued', createdAt: NOW - 6000 })
  task('work-old', { state: 'waiting', createdAt: NOW - 5000 })
  task('work-new', { state: 'running', createdAt: NOW - 4000 })
  task('wait-old', { state: 'stopped', asks: 'answer', createdAt: NOW - 3000 })
  task('wait-new', { state: 'done', copy: { to: 'folder', made: 1 }, createdAt: NOW - 2000 })
  assert.deepEqual(board().map(({ id, group }) => [id, group]), [
    ['wait-new', 'owner'], ['wait-old', 'owner'],
    ['work-new', 'work'], ['work-old', 'work'],
    ['queue-new', 'queue'], ['queue-old', 'queue'],
    ['done-new', 'done'], ['done-old', 'done'],
  ])
})

test('the groups are the three filters of the page: waits for me, at work, done, and all of them', () => {
  const { task, board } = setup()
  task('owner', { state: 'done', copy: { to: 'folder', made: 1 } })
  task('work', { state: 'running' })
  task('queue', { state: 'queued' })
  task('done', { state: 'done' })
  task('failed', { state: 'failed' })
  const all = board()
  const ids = (group: string) => all.filter(row => row.group === group).map(({ id }) => id).sort()
  assert.deepEqual(ids('owner'), ['owner'])
  assert.deepEqual(ids('work'), ['work'])
  assert.deepEqual(ids('queue'), ['queue'])
  assert.deepEqual(ids('done'), ['done', 'failed'])
  assert.deepEqual(all.map(({ id }) => id).sort(), ['done', 'failed', 'owner', 'queue', 'work'])
})

test('what the owner has to do is named in a short word, and is empty otherwise', () => {
  const { task, board } = setup()
  task('accept', { state: 'done', copy: { to: 'folder', made: 1 } })
  task('answer', { state: 'stopped', asks: 'answer' })
  task('start', { state: 'stopped', asks: 'start' })
  task('running', { state: 'running' })
  task('queued', { state: 'queued' })
  task('done', { state: 'done' })
  const from = Object.fromEntries(board().map(({ id, fromOwner }) => [id, fromOwner]))
  assert.deepEqual(from, { accept: 'Принять', answer: 'Ответить', start: 'Решить, брать ли', running: '', queued: '', done: '' })
})

test('who works and what happens come from the same words as the graph, and the step and tokens are counted', () => {
  const { store, task, leg, say, board } = setup()
  const root = task('root', { state: 'running', title: 'Скидки' })
  task('p', { parent: root.id, step: 'plan', role: 'lead', who: 'Ведущий', state: 'done', answer: '```json\n{"steps":[{"title":"a","text":"a"},{"title":"b","text":"b"}],"done":[]}\n```\nBATON: DONE' })
  const build = task('b', { parent: root.id, step: 'build', role: 'builder', who: 'Мастер', title: 'Корзина', state: 'running' })
  leg('p')
  const run = leg(build.id, 'oc')
  store.updateLeg(run, { model: 'a/m' })
  say(build.id, 'tool', 'edit: cart.ts')
  const row = board().find(({ id }) => id === root.id)!
  assert.equal(row.title, 'Скидки')
  assert.equal(row.crew, 'calc')
  assert.equal(row.crewName, 'Калькулятор')
  assert.equal(row.who, 'Мастер, Большая')
  assert.equal(row.doing, 'правит cart.ts')
  assert.equal(row.step, '2 из 3')
  assert.equal(row.tokens, '')
  assert.equal(row.group, 'work')
  assert.equal(row.fromOwner, '')

  store.updateLeg(run, { usage: { input: 300, output: 50, cached: 100 } })
  const withTokens = board().find(({ id }) => id === root.id)!
  assert.equal(withTokens.tokens, '250')
})

test('several who work at once are all named', () => {
  const { task, board } = setup()
  const root = task('root', { state: 'running', title: 'Скидки' })
  task('p', { parent: root.id, step: 'plan', role: 'lead', who: 'Ведущий', title: 'План', state: 'done', answer: 'BATON: DONE' })
  task('b1', { parent: root.id, step: 'build', role: 'builder', who: 'Мастер корзины', title: 'Корзина', state: 'running', after: ['p'] })
  task('b2', { parent: root.id, step: 'build', role: 'builder', who: 'Художник', title: 'Значок', state: 'running', after: ['p'] })
  const [row] = board()
  assert.deepEqual([row.who, row.doing], ['Мастер корзины, Художник', 'Работают двое'])
  assert.match(row.step, /^2, 3 из \d$/)
})

test('at most 200 rows are returned, and they are the first ones of the sorted order', () => {
  const { task, board } = setup()
  for (let i = 0; i < 205; i++) task(`t${i}`, { state: i < 5 ? 'done' : 'queued', createdAt: NOW + i })
  const rows = board()
  assert.equal(rows.length, 200)
  assert.equal(rows[0]!.id, 't204', 'the newest queued task is on top')
  assert.ok(!rows.some(({ id }) => id === 't0'), 'the oldest ones are cut off')
})

test('a closed work project looks on the board the same as the graph shows it to the page', () => {
  const { store, health, task, board } = setup()
  const closed = config({ projects: { [project]: { work: true } } })
  const root = task('secret', { state: 'running', title: 'Секретная задача' })
  store.updateTask(root.id, { work: true })
  const graph = buildGraph(closed, store, health, NOW)
  const shown = graph.crews[0]!
  const [row] = boardOf(closed, store, health, NOW)
  assert.equal(row!.title, shown.task!.title)
  assert.equal(row!.crewName, shown.name)
  assert.ok(!row!.title.startsWith('Рабочая задача'), 'the page shows the title itself, not the hub word')
})

test('GET /api/board is only for the page: the page gets rows, the main key gets 403', async t => {
  const configFile = join(home, 'config.json')
  writeFileSync(configFile, JSON.stringify({ providers: {}, agents: {}, teams: {}, crews: { calc: { name: 'Калькулятор', project } } }))
  const store = openStore(':memory:')
  const health = new Health(store)
  const unused = async function* () { yield* [] }
  const server = await startServer({ store, health, engine: { run: unused }, protocols: { chat: {}, responses: {}, messages: {} }, callUpstream: unused } as unknown as Deps, { port: 0 })
  t.after(() => server.close())
  const token = ensureToken()
  const base = `http://127.0.0.1:${server.port}`
  const call = async (method: string, path: string, body?: unknown, key = token) => {
    const answer = await fetch(base + path, { method, headers: { ...(key && { authorization: `Bearer ${key}` }), ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) })
    return { status: answer.status, body: await answer.json() as any }
  }
  getConfig()
  store.createTask({ id: 'one', title: 'Задача', dir: project, project, prompt: 'p', team: 'default', crew: 'calc', state: 'queued', createdAt: NOW, updatedAt: NOW })
  const main = await call('GET', '/api/board')
  assert.equal(main.status, 403)
  const { body: { url } } = await call('POST', '/api/ui', {})
  const { body: { token: page } } = await call('POST', '/ui/login', { code: url.split('#')[1] }, '')
  const answer = await call('GET', '/api/board', undefined, page)
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body.rows.map(({ id }: any) => id), ['one'])
})
