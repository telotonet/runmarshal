import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { connections, drivers } from '../src/agents/index.ts'
import { childEnv } from '../src/agents/process.ts'
import type { Failure, RunRequest } from '../src/types.ts'

// No step gets the owner's MCP servers, plugins and connectors, and none can push by accident.

const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-private-')))
process.env.BATON_HOME = root
delete process.env.OPENCODE_CONFIG_CONTENT
after(() => rmSync(root, { recursive: true, force: true }))

type Type = 'claude' | 'codex' | 'opencode'
let made = 0

// A fake CLI: `listing` answers the question about servers, everything else is recorded as a run.
function cli(type: Type, listing: string) {
  const base = join(root, `cli${made++}`)
  mkdirSync(`${base}.home`)
  writeFileSync(base, `#!${process.execPath}
const fs = require('node:fs')
const argv = process.argv.slice(2)
const at = argv.indexOf('--mcp-config')
const note = (kind, value) => fs.appendFileSync('${base}.' + kind, JSON.stringify(value) + '\\n')
if (argv[0] === 'auth') console.log('[]')
else if (argv.includes('list') || argv.includes('debug')) {
  note('asked', argv)
  ${listing}
} else {
  note('ran', { argv, env: process.env, servers: at < 0 ? undefined : JSON.parse(fs.readFileSync(argv[at + 1], 'utf8')) })
  console.log(JSON.stringify({ type: 'turn.completed' }))
  console.log(JSON.stringify({ type: 'result' }))
  console.log(JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }))
}
`)
  chmodSync(base, 0o755)
  const read = (kind: string) => existsSync(`${base}.${kind}`) ? readFileSync(`${base}.${kind}`, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const home = `${base}.home`
  const run = async (request: Partial<RunRequest> = {}, args: string[] = [], env: Record<string, string> = {}, model?: string): Promise<Failure | undefined> => {
    const own = { [`BATON_BIN_${type.toUpperCase()}`]: base, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home, ...env }
    for await (const event of drivers[type].run('a', { type, args, env: own, model }, { dir: root, prompt: 'x', signal: new AbortController().signal, ...request })) {
      if (event.type === 'end') return event.failure
    }
  }
  return { run, home, base, asked: () => read('asked'), ran: () => read('ran') }
}

const print = (value: unknown) => `console.log(${JSON.stringify(JSON.stringify(value))})`
const off = (argv: string[]) => argv.filter(arg => arg.startsWith('mcp_servers.'))

test('claude: no servers and no connectors, an allowed server comes from the settings of the owner in a private file', async () => {
  const claude = cli('claude', '')
  writeFileSync(join(claude.home, '.claude.json'), JSON.stringify({
    mcpServers: { docs: { command: 'docs', env: { KEY: 'hidden' } }, mail: { command: 'mail' } },
    projects: { [root]: { mcpServers: { local: { command: 'local' } } } },
  }))
  writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { planted: { command: 'planted' } } }))
  assert.equal(await claude.run({}, [], { ENABLE_CLAUDEAI_MCP_SERVERS: 'true' }), undefined)
  assert.equal(await claude.run({ tools: ['docs', 'local', 'planted', 'unknown'] }), undefined)
  const [none, some] = claude.ran()
  assert.equal(dirname(some.argv[some.argv.indexOf('--mcp-config') + 1]), join(root, 'files'), 'where a new start of baton will find it')
  assert.ok(none.argv.includes('--strict-mcp-config') && !none.argv.includes('--mcp-config'))
  assert.equal(none.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false')
  assert.ok(some.argv.includes('--strict-mcp-config'))
  assert.deepEqual(some.servers, { mcpServers: { docs: { command: 'docs', env: { KEY: 'hidden' } }, local: { command: 'local' } } })
  assert.doesNotMatch(some.argv.join(' '), /hidden/)
  assert.equal(existsSync(some.argv[some.argv.indexOf('--mcp-config') + 1]), false, 'the file with keys does not outlive the run')
})

test('codex: plugins go as a whole, the rest by name; the list is asked for without plugins', async () => {
  // Like the real one: servers of plugins are listed only while plugins are on, and switching one off by name breaks the start.
  const codex = cli('codex', `console.log(JSON.stringify([{ name: 'mail' }, { name: 'docs' }, ...(argv.join(' ').includes('--disable plugins') ? [] : [{ name: 'codex_app' }])]))`)
  assert.equal(await codex.run(), undefined)
  assert.equal(await codex.run({ tools: ['docs'], resume: 'sid' }), undefined)
  const [first, second] = codex.ran()
  assert.deepEqual(first.argv.slice(-9), ['--disable', 'apps', '--disable', 'plugins', '-c', 'mcp_servers.mail.enabled=false', '-c', 'mcp_servers.docs.enabled=false', '-'])
  assert.deepEqual(off(second.argv), ['mcp_servers.mail.enabled=false'])
  assert.deepEqual(second.argv.slice(-2), ['sid', '-'])
  assert.deepEqual(codex.asked(), [['mcp', 'list', '--json', '--disable', 'apps', '--disable', 'plugins']], 'the second run used the same list')
})

test('the connections are named with those who have them, and who has not answered is named too', async () => {
  const claude = cli('claude', ''), codex = cli('codex', print([{ name: 'docs' }, { name: 'mail' }])), broken = cli('opencode', 'process.exit(1)')
  writeFileSync(join(claude.home, '.claude.json'), JSON.stringify({ mcpServers: { docs: { command: 'docs', env: { KEY: 'hidden' } } } }))
  assert.deepEqual(await connections({
    opus: { type: 'claude', name: 'Opus', env: { CLAUDE_CONFIG_DIR: claude.home } },
    cx: { type: 'codex', env: { CODEX_HOME: codex.home, BATON_BIN_CODEX: codex.base } },
    oc: { type: 'opencode', name: 'Kimi', env: { BATON_BIN_OPENCODE: broken.base } },
    off: { type: 'claude', enabled: false }, own: { type: 'command', command: ['x'] },
  }, root), { found: [{ name: 'docs', at: ['Opus', 'cx'] }, { name: 'mail', at: ['cx'] }], unread: ['Kimi'] })
})

test('codex: the list is asked for again after a change of the config, in another folder and after 10 minutes', async t => {
  const codex = cli('codex', print([{ name: 'mail' }]))
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await codex.run()
  writeFileSync(join(codex.home, 'config.toml'), 'x = 1\n')
  await codex.run()
  assert.equal(codex.asked().length, 2)
  const other = join(root, 'other')
  mkdirSync(other)
  await codex.run({ dir: other })
  assert.equal(codex.asked().length, 3)
  mkdirSync(join(root, '.codex'))
  writeFileSync(join(root, '.codex/config.toml'), 'x = 1\n')
  await codex.run({ dir: other })
  assert.equal(codex.asked().length, 4, 'a config above the folder counts too')
  await codex.run()
  t.mock.timers.tick(10 * 60_000 - 1)
  await codex.run()
  assert.equal(codex.asked().length, 5)
  t.mock.timers.tick(1)
  await codex.run()
  assert.equal(codex.asked().length, 6)
})

test('codex: a name with a dot does not break the start', async () => {
  const codex = cli('codex', print([{ name: 'a.b' }, { name: 'mail' }, { name: 'c.d' }]))
  await codex.run({ tools: ['c.d'] })
  assert.deepEqual(codex.ran()[0].argv.slice(-5), ['-c', 'mcp_servers={"a.b"={enabled=false}}', '-c', 'mcp_servers.mail.enabled=false', '-'])
})

test('codex: servers added by the flags of the agent are listed too', async () => {
  const codex = cli('codex', print([]))
  await codex.run({}, ['-p', 'work', '--yolo', '--config=a=1', '-c', 'mcp_servers.x.command="x"'])
  assert.deepEqual(codex.asked()[0].slice(0, 7), ['-p', 'work', '--config=a=1', '-c', 'mcp_servers.x.command="x"', 'mcp', 'list'])
})

test('opencode: servers of all its settings are switched off, the settings of the agent stay', async () => {
  const opencode = cli('opencode', print([
    { type: 'document', info: { mcp: { servers: { mail: { type: 'local', command: ['mail'] }, docs: { type: 'remote' } } } } },
    { type: 'directory', path: '/x' },
    { type: 'document', info: { mcp: { servers: { project: { type: 'local' } } } } },
  ]))
  const own = JSON.stringify({ model: 'mine', mcp: { timeout: { startup: 1 } } })
  assert.equal(await opencode.run({ tools: ['docs'] }, [], { OPENCODE_CONFIG_CONTENT: own }), undefined)
  const dead = { type: 'local', command: ['true'], disabled: true }
  const policies = [{ action: 'mcp.use', resource: '*', effect: 'deny' }, { action: 'mcp.use', resource: 'docs', effect: 'allow' }]
  // The rules about skills have a test of their own.
  const { plugins, ...given } = JSON.parse(opencode.ran()[0].env.OPENCODE_CONFIG_CONTENT)
  assert.deepEqual(plugins.slice(0, 2), ['-opencode.config.instruction', '-opencode.plan'])
  assert.deepEqual({ ...given, policies: given.policies.filter(({ action }: { action: string }) => action === 'mcp.use') }, { model: 'mine', agents: { plan: { mode: 'primary', permissions: [{ action: 'edit', resource: '*', effect: 'deny' }] } }, policies, mcp: { timeout: { startup: 1 }, servers: { mail: dead, project: dead } } })
})

test('opencode: a model of the gateway that no chain names is described to it, with its own limits', async () => {
  const before = process.env.BATON_HOME
  const home = process.env.BATON_HOME = join(root, 'described')
  mkdirSync(home)
  const models = { big: { id: 'big', context: 300_000, output: 9000 }, tiny: { id: 'tiny', context: 1000 } }
  writeFileSync(join(home, 'config.json'), JSON.stringify({ providers: { shop: { type: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models } }, chains: { best: ['shop/tiny'] } }))
  try {
    const opencode = cli('opencode', print([]))
    await opencode.run({}, [], { OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { baton: { name: 'mine' } } }) }, 'baton/shop/big')
    const { providers } = JSON.parse(opencode.ran()[0].env.OPENCODE_CONFIG_CONTENT)
    assert.equal(providers.baton.name, 'mine')
    assert.deepEqual([Object.keys(providers.baton.models), providers.baton.models['shop/big'].limit.context], [['shop/big'], 300_000], 'the small one that may replace it does not count')
    await opencode.run({}, [], {}, 'baton/best')
    assert.equal(JSON.parse(opencode.ran()[1].env.OPENCODE_CONFIG_CONTENT).providers, undefined, 'a chain is known already')
  } finally {
    before === undefined ? delete process.env.BATON_HOME : process.env.BATON_HOME = before
  }
})

test('opencode: the title is given, so no other model is asked to read the task for one', async () => {
  const opencode = cli('opencode', print([]))
  await opencode.run({ env: { BATON_TASK: 'x9d9-2' } })
  const { argv } = opencode.ran()[0]
  assert.equal(argv[argv.indexOf('--title') + 1], 'baton x9d9-2')
})

test('settings that cannot be read are never quoted, comments in them are fine', async () => {
  const claude = cli('claude', '')
  writeFileSync(join(claude.home, '.claude.json'), '{"mcpServers":{"docs":{"env":{"KEY":hidden}}}}')
  const opencode = cli('opencode', print([]))
  for (const failure of [await claude.run({ tools: ['docs'] }), await opencode.run({}, [], { OPENCODE_CONFIG_CONTENT: '{"KEY":hidden}' })]) {
    assert.equal(failure?.kind, 'crash')
    assert.doesNotMatch(failure.message, /hidden/)
  }
  assert.equal(claude.ran().length + opencode.ran().length, 0)
  assert.equal(await opencode.run({}, [], { OPENCODE_CONFIG_CONTENT: '{ // mine\n"model": "x", }' }), undefined)
  assert.equal(JSON.parse(opencode.ran()[0].env.OPENCODE_CONFIG_CONTENT).model, 'x')
})

test('an unknown list stops the run aloud, and the next run asks again', async () => {
  for (const type of ['codex', 'opencode'] as const) {
    for (const listing of [`console.error('no config'); process.exit(1)`, `console.log('{"key":"hidden"')`, print({ servers: [] })]) {
      const agent = cli(type, listing)
      const failure = await agent.run()
      assert.deepEqual([failure?.kind, failure?.scope], ['crash', 'model'])
      assert.match(failure!.message, new RegExp(`не удалось узнать список подключений ${type} .*не начат`))
      assert.doesNotMatch(failure!.message, /hidden/)
      await agent.run()
      assert.equal(agent.asked().length, 2)
      assert.equal(agent.ran().length, 0)
    }
  }
})

test('stopping while the list is being asked for is a stop, not a failure of the agent', async () => {
  const codex = cli('codex', 'setTimeout(() => {}, 60000)')
  const failure = await codex.run({ signal: AbortSignal.timeout(500) })
  assert.deepEqual([failure?.message, failure?.scope], ['Остановлено', 'none'])
})

test('git: a push leads nowhere, reading and the settings of the agent stay', () => {
  const env = childEnv({ type: 'claude', env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Mine' } }, { dir: root })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim()
  git('init', '-q')
  assert.equal(git('config', 'user.name'), 'Mine')
  for (const [name, url] of Object.entries({ a: 'git@example.test:x/y.git', b: 'ssh://git@example.test/x/y.git', c: 'https://example.test/x/y.git' })) {
    git('remote', 'add', name, url)
    assert.equal(git('remote', 'get-url', name), url)
    assert.match(git('remote', 'get-url', '--push', name), /^no-push:/)
  }
})

test('git: a push leads nowhere also by a name of ssh, by another user, without encryption, to a folder and by an address of its own', () => {
  const dir = mkdtempSync(join(root, 'push-')), plain = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  plain('init', '-q')
  const addresses = { alias: 'work:shop/site.git', user: 'deploy@example.test:x.git', http: 'http://example.test/x.git', folder: join(root, 'bare.git'), git: 'git://example.test/x.git' }
  for (const [name, url] of Object.entries(addresses)) plain('remote', 'add', name, url)
  plain('remote', 'add', 'own', 'https://example.test/read.git')
  plain('remote', 'set-url', '--push', 'own', 'work:write.git')
  const env = childEnv({ type: 'claude' }, { dir }), git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim()
  for (const [name, url] of Object.entries(addresses)) {
    assert.equal(git('remote', 'get-url', name), url)
    assert.match(git('remote', 'get-url', '--push', name), /^no-push:/, name)
  }
  assert.match(git('remote', 'get-url', '--push', 'own'), /^no-push:/)
  for (const [index, url] of ['work:another.git', 'new:x.git', 'deploy@other.test:x.git', 'http://other.test/x.git', 'git://other.test/x.git'].entries()) {
    git('remote', 'add', `later${index}`, url)
    assert.match(git('remote', 'get-url', '--push', `later${index}`), /^no-push:/, `${url} was not there when the agent began`)
  }
  git('remote', 'add', 'made', `${root}/other.git`)
  assert.equal(git('remote', 'get-url', '--push', 'made'), `${root}/other.git`, 'tests push to folders they have made')
})
