import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { drivers } from '../src/agents/index.ts'
import { opencodeAccounts } from '../src/agents/login.ts'
import { COPIED, LET_IN, NO_MODEL, reasonText, remedy, UNSURE } from '../src/handoff.ts'
import { Health } from '../src/health.ts'
import { Logins } from '../src/logins.ts'
import { openStore } from '../src/store.ts'
import { plainFailure } from '../src/work.ts'
import type { AgentConfig, AgentDriver, AgentType, Failure, Login } from '../src/types.ts'

// Who is signed in, found out without a request to a model.

const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-logins-')))
process.env.BATON_HOME = root
delete process.env.OPENCODE_CONFIG_CONTENT
after(() => rmSync(root, { recursive: true, force: true }))
const MINUTE = 60_000
let made = 0

/** A fake program: `body` sees `line`, all its arguments as one text. */
function program(body: string): string {
  const file = join(root, `bin${made++}`)
  writeFileSync(file, `#!${process.execPath}\nconst line = process.argv.slice(2).join(' ')\n${body}\n`)
  chmodSync(file, 0o755)
  return file
}
const claude = (signed: unknown) => program(`console.log(JSON.stringify({ loggedIn: ${JSON.stringify(signed)} }))\nif (${JSON.stringify(signed)} === false) process.exitCode = 1`)
const connected = (id: string, method: string, status?: string) => ({ id, name: id, connections: [{ type: method === 'env' ? 'env' : 'credential', method, label: 'owner@mail.test', ...(status && { status: { status } }) }] })

function opencode(accounts: object[] | string, { settings = {}, run = '', files = [] as object[] } = {}) {
  const file = program(`const fs = require('node:fs')
if (line.startsWith('auth list')) console.log(${JSON.stringify(typeof accounts === 'string' ? accounts : JSON.stringify(accounts))})
else if (line.startsWith('debug config')) console.log(JSON.stringify([{ info: { providers: { 'claude-agent': { settings: ${JSON.stringify(settings)} } } } }, ...${JSON.stringify(files)}]))
else { fs.writeFileSync(__filename + '.ran', process.env.OPENCODE_CONFIG_CONTENT); ${run || `console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }))`} }`)
  return { file, ran: (): any => existsSync(`${file}.ran`) ? JSON.parse(readFileSync(`${file}.ran`, 'utf8')) : undefined }
}

const login = (type: AgentType, bin: string, more: Partial<AgentConfig> = {}): Promise<Login> => {
  const home = join(root, `home${made++}`)
  mkdirSync(home)
  return drivers[type].login!({ type, ...more, env: { [`BATON_BIN_${type.toUpperCase()}`]: bin, CODEX_HOME: home, ...more.env } })
}

test('claude and codex: only a clear no is a no', async () => {
  assert.equal(await login('claude', claude(true)), 'in')
  assert.equal(await login('claude', claude(false)), 'out')
  for (const broken of [program(`console.log('Error: disk full'); process.exit(1)`), claude('no'), claude(undefined)]) assert.equal(await login('claude', broken), 'unknown')
  assert.equal(await login('claude', join(root, 'nothing')), 'missing')
  assert.equal(await login('claude', claude(false), { args: ['--settings', 'my.json'] }), 'unknown', 'a key may come with the settings')

  // Codex answers on stderr.
  const out = program(`console.error('Not logged in'); process.exit(1)`)
  assert.equal(await login('codex', out), 'out')
  assert.equal(await login('codex', program(`console.error('Logged in using ChatGPT')`)), 'in')
  assert.equal(await login('codex', program(`console.error('Error loading configuration'); process.exit(1)`)), 'unknown')
  for (const more of [{ args: ['-p', 'baton'] }, { args: ['--oss'] }, { args: ['-c', 'model_provider="x"'] }, { env: { CODEX_API_KEY: 'k' } }]) assert.equal(await login('codex', out, more), 'unknown', JSON.stringify(more))
  const home = join(root, 'own-codex')
  mkdirSync(home)
  writeFileSync(join(home, 'config.toml'), 'model = "x"\nmodel_provider = "mine"\n')
  assert.equal(await login('codex', out, { env: { CODEX_HOME: home } }), 'unknown')
})

test('opencode: a list of accounts, and Claude Agent also asks Claude Code', async () => {
  const both = opencode([connected('github-copilot', 'oauth'), connected('openai', 'oauth', 'needs_auth'), connected('claude-agent', 'external')])
  const of = (model: string, bin = both.file, env: Record<string, string> = {}) => login('opencode', bin, { model, env })
  assert.deepEqual([await of('github-copilot/m'), await of('openai/m')], ['in', 'out'])
  assert.deepEqual([await of('inferray/m'), await of('baton/best')], ['unknown', 'unknown'], 'its key may be in the settings')
  const none = opencode([])
  assert.deepEqual([await of('github-copilot/m', none.file), await of('claude-agent/opus', none.file)], ['out', 'out'])
  for (const signed of [true, false]) assert.equal(await of('claude-agent/opus', both.file, { OPENCODE_CLAUDE_PATH: claude(signed) }), signed ? 'in' : 'out')
  const elsewhere = opencode([connected('claude-agent', 'external')], { settings: { configDir: '/other' } })
  assert.equal(await of('claude-agent/opus', elsewhere.file, { OPENCODE_CLAUDE_PATH: claude(false) }), 'unknown')
  assert.equal(await of('github-copilot/m', opencode('not json').file), 'unknown')
  assert.equal(await of('github-copilot/m', join(root, 'nothing')), 'missing')
  assert.deepEqual([await of('anthropic/m', opencode([connected('anthropic', 'oauth')]).file), await of('anthropic/m', opencode([connected('anthropic', 'key')]).file)], ['copied', 'in'])
})

test('nothing private is taken from the list of accounts', async () => {
  const { file } = opencode([connected('openai', 'oauth')])
  assert.deepEqual(await opencodeAccounts({ type: 'opencode', env: { BATON_BIN_OPENCODE: file } }), [{ id: 'openai', name: 'openai', ways: ['oauth'] }])
})

async function run(bin: string, model: string | undefined, env: Record<string, string> = {}, readonly = false): Promise<Failure | undefined> {
  const request = { dir: root, prompt: 'x', readonly, signal: new AbortController().signal }
  for await (const event of drivers.opencode.run('a', { type: 'opencode', model, env: { BATON_BIN_OPENCODE: bin, ...env } }, request)) if (event.type === 'end') return event.failure
}
const banned = (settings: any, action: string, resource: string) => settings.policies.some((rule: any) => rule.action === action && rule.resource === resource && rule.effect === 'deny')

test('a copied plan of Claude is never used, a key is', async () => {
  const copied = opencode([connected('anthropic', 'key'), { ...connected('anthropic', 'oauth') }])
  const failure = await run(copied.file, 'anthropic/claude-opus-5-6')
  assert.deepEqual([failure?.kind, failure?.message, copied.ran()], ['auth', COPIED, undefined])
  assert.equal(plainFailure(failure!).message, COPIED, 'these words are ours and quote no project')
  // Whatever it was started for, a helper could still pick that model.
  assert.equal(await run(copied.file, 'github-copilot/m'), undefined)
  assert.equal(banned(copied.ran(), 'provider.use', 'anthropic'), true)
  const silent = opencode('broken')
  assert.equal((await run(silent.file, 'anthropic/m'))?.kind, 'auth')
  assert.equal(silent.ran(), undefined)
  const key = opencode([connected('anthropic', 'key')])
  assert.equal(await run(key.file, 'anthropic/m'), undefined)
  assert.equal(banned(key.ran(), 'provider.use', 'anthropic'), false)
})

const rule = (effect: string, resource = 'anthropic', action = 'provider.use') => ({ action, resource, effect })
test('a rule of the owner that lets Anthropic in is stronger than ours, so with a copied plan opencode is not started', async () => {
  const copy = [connected('anthropic', 'oauth')]
  const start = async (accounts: object[] | string, model: string | undefined, ...files: object[][]) => {
    const { file, ran } = opencode(accounts, { files: files.map(policies => ({ info: { policies } })) })
    return [(await run(file, model))?.message, ran() !== undefined]
  }
  for (const files of [[[rule('allow')]], [[rule('allow', 'anth*')]], [[rule('allow', '*')]], [[rule('allow', 'anthropi?')]], [[rule('deny'), rule('allow', '*')]], [[rule('allow')], [rule('deny')]]]) {
    assert.deepEqual(await start(copy, 'github-copilot/m', ...files), [LET_IN, false], JSON.stringify(files))
  }
  for (const files of [[], [[rule('allow'), rule('deny')]], [[rule('allow', 'openai')]], [[rule('allow', 'anthropic', 'mcp.use')]], [[rule('allow', 'anthropic.eu')]]]) {
    assert.deepEqual(await start(copy, 'github-copilot/m', ...files), [undefined, true], JSON.stringify(files))
  }
  assert.deepEqual(await start([connected('anthropic', 'key')], 'openai/m', [rule('allow')]), [undefined, true], 'a key is his own business')
  assert.deepEqual(await start('broken', 'openai/m', [rule('allow')]), [UNSURE, false])
  for (const message of [LET_IN, NO_MODEL, UNSURE]) {
    const failure: Failure = { kind: 'auth', message, scope: 'provider' }
    assert.deepEqual([plainFailure(failure).message, reasonText(failure), remedy(message, { type: 'opencode' })], [message, message, message], 'told as it is')
  }
})

test('without a model opencode picks one itself, and with a copied plan nobody knows whose', async () => {
  const { file, ran } = opencode([connected('anthropic', 'oauth')])
  assert.deepEqual([(await run(file, undefined))?.message, ran()], [NO_MODEL, undefined])
  const clean = opencode([connected('openai', 'oauth')])
  assert.deepEqual([await run(clean.file, undefined), clean.ran() !== undefined], [undefined, true])
})

test('a copied plan is noticed at the next run, not after minutes', async () => {
  const list = join(root, 'accounts.json')
  writeFileSync(list, JSON.stringify([connected('anthropic', 'key')]))
  const file = program(`const fs = require('node:fs')
if (line.startsWith('auth list')) console.log(fs.readFileSync(${JSON.stringify(list)}, 'utf8'))
else if (line.startsWith('debug config')) console.log('[]')
else console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }))`)
  assert.equal(await run(file, 'anthropic/m'), undefined)
  writeFileSync(list, JSON.stringify([connected('anthropic', 'oauth')]))
  assert.equal((await run(file, 'anthropic/m'))?.message, COPIED)
})

test('work without edits is closed for the helpers too', async () => {
  const { file, ran } = opencode([])
  await run(file, 'x/y')
  assert.equal(banned(ran(), 'tool.use', 'edit:*'), false)
  await run(file, 'x/y', {}, true)
  assert.equal(banned(ran(), 'tool.use', 'edit:*'), true)
})

test('Claude Agent without a sign-in says so before a run, and its errors are understood', async () => {
  const list = [connected('claude-agent', 'external')]
  const out = opencode(list)
  const failure = await run(out.file, 'claude-agent/opus', { OPENCODE_CLAUDE_PATH: claude(false) })
  assert.deepEqual([failure?.kind, failure?.message, out.ran()], ['auth', 'Нужен вход. Скажите своему агенту «войди в Claude» и подтвердите в браузере', undefined])
  assert.match((await run(out.file, 'claude-agent/opus', { OPENCODE_CLAUDE_PATH: join(root, 'nothing') }))!.message, /не установлен/)

  // As the real opencode 2.3.2 has reported them.
  const said = readFileSync(new URL('fixtures/opencode-claude-agent.jsonl', import.meta.url), 'utf8').trim().split('\n')
  const kinds = []
  for (const line of [...said, JSON.stringify({ type: 'error', error: { type: 'provider.no-route', message: 'Model unavailable: claude-agent/opus' } })]) {
    kinds.push((await run(opencode(list, { run: `console.log(${JSON.stringify(line)}); process.exitCode = 1` }).file, 'claude-agent/opus', { OPENCODE_CLAUDE_PATH: claude(true) }))?.kind)
  }
  assert.deepEqual(kinds, ['quota', 'auth', 'auth', 'billing', 'overloaded', 'unknown'])
})

// ---------- the watcher ----------

function watch(agents: Record<string, AgentConfig>, config: object = {}) {
  writeFileSync(join(root, 'config.json'), JSON.stringify({ agents, teams: { default: Object.keys(agents) }, ...config }))
  const says: Partial<Record<AgentType, Login>> = {}, asked: string[] = [], changes: [string, string?][] = []
  const clock = { now: Date.now() }
  const driver = (type: AgentType) => ({ login: async () => { asked.push(type); return says[type] ?? 'in' } }) as unknown as AgentDriver
  const health = new Health(openStore(':memory:'), () => clock.now)
  const logins = new Logins(health, {
    drivers: { claude: driver('claude'), codex: driver('codex'), opencode: driver('opencode'), command: {} as AgentDriver },
    now: () => clock.now, changed: (key, _agent, message) => changes.push([key, message]),
  })
  const look = async (after = 0, only?: string) => { clock.now += after; asked.length = 0; await logins.look(only); return asked.slice() }
  const row = (key: string) => health.rows().find(row => row.key === key)
  return { says, look, changes, health, clock, row, free: (...keys: string[]) => health.available(keys) }
}

test('whoever is not signed in is out of the queue until he is', async () => {
  const w = watch({ opus: { type: 'claude' }, sonnet: { type: 'claude' }, luna: { type: 'codex' }, own: { type: 'command', command: ['x'] } })
  w.says.claude = 'out'
  assert.deepEqual(await w.look(), ['claude', 'codex'], 'one question for one account')
  assert.deepEqual([w.free('login:claude'), w.free('login:codex')], [false, true])
  assert.equal(w.changes.length, 1)
  assert.deepEqual(await w.look(MINUTE), [])
  assert.deepEqual(await w.look(MINUTE), ['claude'], 'asked sooner while he is out')
  assert.deepEqual([w.free('login:claude'), w.changes.length], [false, 1], 'said once')
  w.says.claude = 'in'
  await w.look(2 * MINUTE)
  assert.deepEqual([w.free('login:claude'), w.changes.at(-1)], [true, ['login:claude', undefined]])
  assert.deepEqual(await w.look(11 * MINUTE), ['codex'])
  assert.deepEqual(await w.look(0, 'agent:luna'), ['codex'], 'the button asks at once')
})

test('a check that broke stops nobody, and forgets what it said before', async () => {
  const w = watch({ opus: { type: 'claude' } })
  w.says.claude = 'unknown'
  await w.look()
  assert.equal(w.free('login:claude'), true)
  w.says.claude = 'out'
  await w.look(20 * MINUTE)
  assert.equal(w.free('login:claude'), false)
  w.says.claude = 'unknown'
  await w.look(2 * MINUTE)
  assert.equal(w.free('login:claude'), true)
})

test('real work is stronger than the check, in both directions', async () => {
  const w = watch({ opus: { type: 'claude' } })
  w.health.ok('login:claude')
  w.says.claude = 'out'
  await w.look()
  assert.equal(w.free('login:claude'), true, 'it has just worked')
  w.says.claude = 'in'
  await w.look(20 * MINUTE)
  // The token is stale, but the program does not know it yet.
  w.clock.now++
  w.health.fail('login:claude', { kind: 'auth', message: '401', scope: 'provider' })
  assert.deepEqual(await w.look(1000), ['claude'], 'a refusal is checked at once')
  assert.equal(w.free('login:claude'), false)
  w.says.claude = 'out'
  await w.look(20 * MINUTE)
  w.says.claude = 'in'
  await w.look(20 * MINUTE)
  assert.equal(w.free('login:claude'), true, 'the owner has signed in')
})

test('whoever is forbidden or switched off is not asked', async () => {
  const w = watch({ opus: { type: 'claude' }, luna: { type: 'codex', enabled: false } }, { exclude: ['group:claude'] })
  assert.deepEqual(await w.look(), [])
})

test('a question to opencode starts none of the servers of tools: they would stay running for good', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-quiet-'))
  const program = join(dir, 'opencode'), heard = join(dir, 'heard')
  writeFileSync(program, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(heard)}, process.env.OPENCODE_CONFIG_CONTENT)\nconsole.log('[]')\n`, { mode: 0o755 })
  const own = { model: 'free/x', policies: [{ action: 'mcp.use', resource: 'mine', effect: 'allow' }] }
  await opencodeAccounts({ type: 'opencode', env: { BATON_BIN_OPENCODE: program, OPENCODE_CONFIG_CONTENT: JSON.stringify(own) } }, true)
  // What the owner has set stays, and the last rule wins.
  assert.deepEqual(JSON.parse(readFileSync(heard, 'utf8')), { ...own, policies: [...own.policies, { action: 'mcp.use', resource: '*', effect: 'deny' }] })
  rmSync(dir, { recursive: true, force: true })
})
