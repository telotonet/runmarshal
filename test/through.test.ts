import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { Account } from '../src/agents/login.ts'
import { getConfig } from '../src/config.ts'
import { COPIED } from '../src/handoff.ts'
import { start } from '../src/server.ts'
import type { Server } from '../src/server.ts'
import { findService, mayUse, put, throughOf } from '../src/through.ts'
import type { Facts } from '../src/through.ts'
import type { AgentConfig, Config, Login, Through } from '../src/types.ts'

// AIs that only opencode can reach: what the owner sees, and what a tick does.

const config = (extra: Partial<Config> = {}): Config => ({
  port: 1, defaultChain: 'best', defaultTeam: 'default', maxParallel: 3, maxLegs: 40, idleMinutes: 15,
  teams: { default: ['opus', 'codex'] }, projects: {}, crews: {}, sources: {}, roles: {}, groups: {}, exclude: [], chains: {},
  providers: { subq: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', name: 'SubQ', models: { m: { id: 'm' } } } },
  agents: { opus: { type: 'claude', name: 'Opus' }, codex: { type: 'codex', name: 'Codex' } },
  ...extra,
})
const account = (id: string, ...ways: string[]): Account => ({ id, name: `${id} (их имя)`, ways })
const facts = (accounts: Account[], models: Record<string, string[]>, claude?: Login): Facts => ({ accounts, models: new Map(Object.entries(models)), claude })
const MODELS = { openai: ['gpt-6-luna', 'gpt-6-sol', 'text-embedding-4'], 'github-copilot': ['auto', 'claude-opus-5.5', 'gpt-6-luna'], 'claude-agent': ['opus'], anthropic: ['claude-opus-5-6'], subq: ['m'], baton: ['best'], free: ['x'] }
const ALL = ['openai', 'github-copilot', 'claude-agent', 'anthropic'].map(id => account(id, 'oauth'))
const item = (all: Through, id: string) => all.items.find(item => item.id === id)!

test('a list of models is not a sign-in, and whoever has a key goes through the gateway', () => {
  const all = throughOf(config(), facts([account('github-copilot', 'oauth')], MODELS))
  assert.deepEqual(Object.fromEntries(all.items.map(({ id, state }) => [id, state])), { 'github-copilot': 'signed', 'claude-agent': 'unseen', free: 'unseen', openai: 'unseen', anthropic: 'unseen' })
  assert.deepEqual(all.gateway, ['SubQ'])
  assert.deepEqual(item(all, 'github-copilot').models, ['claude-opus-5.5', 'gpt-6-luna'], 'nobody knows what "auto" would take')
  assert.deepEqual(item(all, 'openai').models, ['gpt-6-luna', 'gpt-6-sol'])
})

test('what is in the way is said in words', () => {
  const why = (id: string, extra?: Partial<Config>, claude: Login = 'in', accounts = ALL) => item(throughOf(config(extra), facts(accounts, MODELS, claude)), id).why
  assert.equal(why('anthropic'), COPIED)
  assert.equal(why('anthropic', {}, 'in', [account('anthropic', 'key')]), undefined)
  assert.equal(why('claude-agent'), undefined)
  assert.equal(why('claude-agent', {}, 'unknown'), undefined, 'a check that broke is not in the way')
  assert.match(why('claude-agent', {}, 'out')!, /«войди в Claude»/)
  assert.match(why('claude-agent', {}, 'missing')!, /не установлен/)
  assert.match(why('openai', {}, 'in', [{ ...account('openai', 'oauth'), broken: true }])!, /«войди в ChatGPT через opencode»/)
  assert.match(why('gone', {}, 'in', [account('gone', 'key')])!, /ни одной его модели/)
})

test('the bans of the owner hold here too', () => {
  const models = (...exclude: string[]) => Object.fromEntries(throughOf(config({ exclude }), facts(ALL, MODELS, 'in')).items.map(({ id, models }) => [id, models]))
  assert.deepEqual([models('group:claude')['claude-agent'], models('group:claude')['github-copilot']], [[], ['gpt-6-luna']])
  assert.deepEqual([models('group:codex').openai, models('model:*gpt*').openai, models('model:*gpt*')['github-copilot']], [[], [], ['claude-opus-5.5']])
  assert.deepEqual(models('group:subscriptions')['github-copilot'], [])
  assert.match(item(throughOf(config({ exclude: ['group:codex'] }), facts(ALL, MODELS)), 'openai').why!, /запретили/)
  assert.deepEqual([mayUse(config({ exclude: ['group:claude'] }), 'github-copilot/auto'), mayUse(config(), 'github-copilot/auto')], [false, true])
})

test('one wallet for one plan: it is said, and may be told apart; a key has a wallet of its own', () => {
  const wallet = (agents: Record<string, AgentConfig>, way = 'oauth') => {
    const { wallet, apart } = item(throughOf(config({ agents: { ...config().agents, ...agents } }), facts([account('openai', way)], MODELS)), 'openai')
    return [wallet, apart]
  }
  assert.deepEqual(wallet({}), ['Codex', undefined])
  assert.deepEqual(wallet({}, 'key'), [undefined, undefined])
  assert.deepEqual(wallet({ gpt: { type: 'opencode', model: 'openai/gpt-6-luna', account: 'opencode:openai' } }), ['Codex', true])
})

test('put: a new agent, the same one with another model, and one that the owner has made himself', () => {
  const raw = (config: Config) => JSON.parse(JSON.stringify(config))
  const signed = facts([account('openai', 'oauth')], MODELS), mine = config(), first = raw(mine)
  assert.equal(put(first, mine, signed, 'openai', 'gpt-6-luna'), 'opencode-openai')
  assert.deepEqual(first.agents['opencode-openai'], { type: 'opencode', model: 'openai/gpt-6-luna', name: 'ChatGPT · gpt-6-luna' })
  assert.deepEqual(first.teams.default, ['opus', 'codex', 'opencode-openai'])

  const now: Config = { ...mine, agents: { ...first.agents, 'opencode-openai': { ...first.agents['opencode-openai'], enabled: false } }, teams: first.teams }, second = raw(now)
  assert.equal(put(second, now, signed, 'openai', 'gpt-6-sol'), 'opencode-openai')
  assert.deepEqual(second.agents['opencode-openai'], { type: 'opencode', model: 'openai/gpt-6-sol', name: 'ChatGPT · gpt-6-sol' })
  assert.deepEqual(second.teams.default, ['opus', 'codex', 'opencode-openai'], 'its place stays')

  const own = config({ agents: { copilot: { type: 'opencode', name: 'Мой Copilot', model: 'github-copilot/a', args: ['--x'] } } }), third = raw(own)
  assert.equal(put(third, own, signed, 'github-copilot', 'a'), 'copilot')
  assert.deepEqual(third.agents, own.agents)

  const paid = raw(mine)
  put(paid, mine, facts([account('openai', 'key')], MODELS), 'openai', 'gpt-6-luna')
  assert.deepEqual([paid.agents['opencode-openai'].account, paid.agents['opencode-openai'].name], ['opencode:openai', 'openai (их имя) · gpt-6-luna'])
  assert.equal(paid.agents['opencode-openai'].byKey, true, 'paid by tokens, so it is no subscription')
  const later = raw(paid)
  put(later, { ...mine, agents: paid.agents }, signed, 'openai', 'gpt-6-luna')
  assert.equal(later.agents['opencode-openai'].byKey, undefined, 'he has signed in with his plan')
})

test('models with marks go first, the strongest above, and an unknown one is not hidden', () => {
  const ratings = { at: 1, models: { 'gpt-6-luna': { code: 26, in: 0.1, out: 0.5 }, 'gpt-6-sol': { code: 52, in: 2, out: 10 } } }
  const { models, marks } = item(throughOf(config(), facts(ALL, { openai: ['gpt-6-luna', 'gpt-new', 'gpt-6-sol'] }), ratings), 'openai')
  assert.deepEqual(models, ['gpt-6-sol', 'gpt-6-luna', 'gpt-new'])
  assert.deepEqual(marks, { 'gpt-6-sol': { code: 52, in: 2, out: 10 }, 'gpt-6-luna': { code: 26, in: 0.1, out: 0.5 } })
})

test('a service is found by the words of the owner', () => {
  const all = throughOf(config(), facts(ALL, MODELS))
  for (const [word, id] of Object.entries({ chatgpt: 'openai', 'ChatGPT Plus': 'openai', codex: 'openai', Copilot: 'github-copilot', 'клод': 'claude-agent', anthropic: 'anthropic', free: 'free' })) assert.equal(findService(all, word)?.id, id, word)
  assert.equal(findService(all, 'gemini'), undefined)
})

// ---------- the daemon with a fake opencode ----------

const home = realpathSync(mkdtempSync(join(tmpdir(), 'baton-through-')))
Object.assign(process.env, { HOME: home, BATON_HOME: home, BATON_BIN_OPENCODE: join(home, 'opencode') })
const answers = (text: string) => writeFileSync(join(home, 'answer'), text)
const OK = [{ type: 'text', part: { id: 'p', type: 'text', text: 'ready' } }, { type: 'step_finish', part: { reason: 'stop' } }].map(line => JSON.stringify(line)).join('\n')
const refusal = (error: object) => JSON.stringify({ type: 'error', error })
let server: Server, page: string
before(async () => {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents: { codex: { type: 'command', command: ['true'], name: 'Codex' } }, teams: { default: ['codex'] } }))
  writeFileSync(join(home, 'opencode'), `#!${process.execPath}
const fs = require('node:fs'), line = process.argv.slice(2).join(' ')
// A question that lets the servers of tools start leaves them running for good.
if (/^(auth list|models)/.test(line) && !/"mcp.use","resource":"\\*","effect":"deny"/.test(process.env.OPENCODE_CONFIG_CONTENT)) process.exit(1)
if (line.startsWith('auth list')) console.log(JSON.stringify([{ id: 'openai', name: 'OpenAI', connections: [{ type: 'credential', method: 'oauth', label: 'owner@mail.test' }] }, { id: 'anthropic', name: 'Anthropic', connections: [{ type: 'credential', method: 'oauth' }] }]))
else if (line.startsWith('models')) console.log('openai/gpt-6-luna\\nopenai/gpt-6-sol\\nanthropic/claude-opus-5-6\\nfree/x')
else if (line.startsWith('debug')) console.log('[]')
else { fs.appendFileSync('${home}/runs', JSON.stringify({ line, dir: process.cwd(), files: fs.readdirSync('.') }) + '\\n'); console.log(fs.readFileSync('${home}/answer', 'utf8')) }
`)
  chmodSync(join(home, 'opencode'), 0o755)
  server = await start({ port: 0 })
  const { url } = (await call('POST', '/api/ui', {})).body
  page = (await call('POST', '/ui/login', { code: new URL(url).hash.slice(1) })).body.token
  assert.ok(page)
})
after(() => server.close())
async function call(method: string, path: string, body?: object, token = readFileSync(join(home, 'token'), 'utf8')) {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) })
  return { status: response.status, body: await response.json() as any }
}
const change = (body: object) => call('POST', '/api/through', body, page)
const runs = () => existsSync(join(home, 'runs')) ? readFileSync(join(home, 'runs'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []

test('the page connects a service: a model is chosen, one short request in an empty folder, a place in the queue', async () => {
  const { body } = await call('GET', '/api/through', undefined, page)
  assert.deepEqual(body.items.map(({ id, state }: any) => [id, state]), [['openai', 'signed'], ['anthropic', 'blocked'], ['free', 'unseen']])
  assert.doesNotMatch(JSON.stringify(body), /mail\.test/)

  const choose = (await change({ service: 'chatgpt' })).body
  assert.deepEqual([choose.status, choose.models], ['choose', ['gpt-6-luna', 'gpt-6-sol']])
  assert.deepEqual(runs(), [], 'nothing was asked of a model')

  answers(refusal({ type: 'provider.auth', message: 'Missing bearer authentication', status: 401 }))
  const refused = (await change({ service: 'openai', model: 'gpt-6-luna' })).body
  assert.deepEqual([refused.status, refused.message], ['failed', 'Не подключено. ChatGPT: Нужен вход. Скажите своему агенту «войди в ChatGPT через opencode» и подтвердите в браузере'])
  assert.deepEqual(Object.keys(getConfig().agents), ['codex'], 'nothing is written')

  answers(OK)
  const good = (await change({ service: 'openai', model: 'gpt-6-luna' })).body
  assert.deepEqual([good.status, good.agent], ['ok', 'opencode-openai'])
  assert.deepEqual(getConfig().teams.default, ['codex', 'opencode-openai'])
  assert.equal(item(good.through, 'openai').on, true)
  const last = runs().at(-1)
  assert.match(last.line, /-m openai\/gpt-6-luna.*--agent plan/)
  assert.deepEqual([last.files, readdirSync(tmpdir()).includes(last.dir.split('/').at(-1))], [[], false], 'an empty folder that is gone now')
  const graph = (await call('GET', '/api/graph', undefined, page)).body
  assert.ok(graph.resources.some(({ key }: any) => key === 'agent:opencode-openai'))
})

test('a plan at its limit is connected and rests, and the graph says until when', async () => {
  answers(refusal({ type: 'provider.unknown', message: 'You have exceeded your monthly quota', status: 402, retryAfterMs: 3 * 3_600_000 }))
  const { body } = await change({ service: 'openai', model: 'gpt-6-sol' })
  assert.equal(body.status, 'ok', body.message)
  assert.match(body.message, /подключён, но сейчас/)
  const node = (await call('GET', '/api/graph')).body.resources.find(({ key }: any) => key === 'agent:opencode-openai')
  assert.deepEqual([node.state, node.name], ['down', 'ChatGPT · gpt-6-sol'])
  assert.match(item((await call('GET', '/api/through', undefined, page)).body, 'openai').rests!, /^\d* ?.*в \d\d:\d\d$/)
})

test('off, on again, and nothing but what opencode has named', async () => {
  assert.equal((await change({ service: 'openai', on: false })).body.status, 'ok')
  assert.equal(getConfig().agents['opencode-openai'].enabled, false)
  answers(OK)
  assert.equal((await change({ service: 'openai', on: true })).body.status, 'ok', 'the model is remembered')
  assert.equal(getConfig().agents['opencode-openai'].enabled, undefined)
  assert.equal((await change({ service: 'openai', apart: true })).body.status, 'ok')
  assert.equal(getConfig().agents['opencode-openai'].account, 'opencode:openai')

  const before = runs().length
  for (const [body, status, message] of [
    [{ service: 'openai', model: 'nope --x' }, 400, /нет модели/], [{ service: 'nobody', model: 'x' }, 404, /не знает/], [{ service: 'anthropic', model: 'claude-opus-5-6' }, 409, /копия вашей подписки/],
    [{ service: 'claude' }, 409, /Claude Agent.*«войди в Claude»/], [{ service: 'copilot' }, 409, /«войди в GitHub Copilot через opencode»/], [{}, 400, /service/], [{ service: 'free', on: false }, 409, /не подключён/],
  ] as const) {
    const answer = await change(body)
    assert.equal(answer.status, status, JSON.stringify(answer.body))
    assert.match(answer.body.error.message, message)
  }
  assert.equal(runs().length, before)
  assert.equal((await call('POST', '/api/agents', { id: 'x', type: 'command', command: ['id'] }, page)).status, 403, 'the page still adds no commands')
})
