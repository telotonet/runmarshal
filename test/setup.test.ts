import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { getConfig, parseJsonc, projectFor } from '../src/config.ts'
import { claudeEnv, setupClaudeTakeover, takeoverFromHook } from '../src/setup/claude.ts'
import { setupCodex } from '../src/setup/codex.ts'
import { importOpencode } from '../src/setup/import.ts'
import { down, label, plist, plistPath, stableNode, up } from '../src/setup/launchd.ts'
import { setupOpencode } from '../src/setup/opencode.ts'
import type { Config } from '../src/types.ts'

const dir = () => mkdtempSync(join(tmpdir(), 'baton-setup-'))
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const backups = (folder: string) => readdirSync(folder).filter(name => name.includes('.bak-baton-'))

const config: Config = {
  port: 4141, defaultChain: 'best', defaultTeam: 'default', maxParallel: 3, maxLegs: 40, idleMinutes: 15,
  agents: {}, teams: {}, crews: {}, sources: {}, roles: {}, groups: {}, exclude: [], projects: { '/x/on': { autoTakeover: true } },
  providers: {
    a: {
      type: 'openai', baseUrl: 'http://127.0.0.1:1/v1',
      models: { big: { id: 'big', context: 200_000, output: 32_000 }, small: { id: 'small', context: 64_000 }, mid: { id: 'mid' }, tiny: { id: 'tiny', context: 8000 } },
    },
  },
  chains: { best: ['a/big', 'a/small', 'a/mid', 'a/tiny'], empty: ['a/none'] },
}

test('opencode: adds only its provider, keeps a private backup, is idempotent and removable', () => {
  const folder = dir()
  const file = join(folder, 'opencode.json')
  const original = { model: 'x/y', providers: { x: { settings: { apiKey: '{env:K}' } } } }
  writeFileSync(file, JSON.stringify(original, null, 4), { mode: 0o600 })
  const options = { config, port: 4141, tokenFile: '/t/token' }
  const { backup } = setupOpencode(file, options)
  assert.deepEqual(read(backup!), original)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(backup!).mode & 0o777, 0o600)
  const { providers: { baton, x }, model } = read(file)
  assert.deepEqual([model, x], [original.model, original.providers.x])
  assert.deepEqual(baton.settings, { baseURL: 'http://127.0.0.1:4141/v1', apiKey: '{file:/t/token}', headers: { 'x-baton-task': '{env:BATON_TASK}' } })
  assert.deepEqual(Object.keys(baton.models), ['best'])
  assert.deepEqual(baton.models.best.limit, { context: 64_000, output: 16_000 })
  assert.match(readFileSync(file, 'utf8'), /\n {4}"model"/)
  assert.equal(setupOpencode(file, options).backup, undefined)
  setupOpencode(file, { ...options, remove: true })
  assert.deepEqual(read(file), original)
  assert.equal(backups(folder).length, 2)
})

test('opencode: a broken file and empty chains are left alone', () => {
  const file = join(dir(), 'opencode.json')
  writeFileSync(file, '{ broken')
  assert.throws(() => setupOpencode(file, { config, port: 1, tokenFile: '/t' }), /ошибка в JSON/)
  assert.equal(readFileSync(file, 'utf8'), '{ broken')
  assert.throws(() => setupOpencode(join(dir(), 'none.json'), { config: { ...config, chains: {} }, port: 1, tokenFile: '/t' }), /цепочки/)
})

test('codex: a separate profile without the token, never removes a foreign file', () => {
  const folder = dir()
  const file = join(folder, 'baton.config.toml')
  setupCodex(file, { config, port: 5000, tokenFile: '/t/token' })
  const text = readFileSync(file, 'utf8')
  assert.match(text, /base_url = "http:\/\/127\.0\.0\.1:5000\/v1"\nwire_api = "responses"/)
  assert.match(text, /args = \["\/t\/token"\]/)
  setupCodex(file, { config, port: 5000, tokenFile: '/t/token', remove: true })
  assert.equal(existsSync(file), false)
  writeFileSync(file, 'model = "mine"')
  assert.throws(() => setupCodex(file, { config, port: 1, tokenFile: '/t', remove: true }), /не удаляю/)
})

test('claude env points at baton and drops a real API key', () => {
  const env = claudeEnv(config, 5000, 'tok', '/x/on', { ANTHROPIC_API_KEY: 'real', HOME: '/h' })
  assert.deepEqual([env.ANTHROPIC_BASE_URL, env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_DEFAULT_HAIKU_MODEL, env.HOME], ['http://127.0.0.1:5000', 'tok', 'best', '/h'])
  assert.equal('ANTHROPIC_API_KEY' in env, false)
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, 'x-baton-project: /x/on/')
})

test('claude env: the fast chain is used only while the project leaves somebody in it', () => {
  const small = (extra: Partial<Config>) =>
    claudeEnv({ ...config, chains: { ...config.chains, fast: ['a/tiny'] }, ...extra }, 5000, 'tok', '/x/on', {}).ANTHROPIC_DEFAULT_HAIKU_MODEL
  assert.deepEqual([small({}), small({ exclude: ['model:tiny'] }), small({ projects: { '/x': { exclude: ['model:tiny'] } } })], ['fast', 'best', 'best'])
})

test('claude env: the project path survives the trimming of header values', () => {
  const allowed = { ...config, projects: { '/x/БОР': { allow: ['a'] } } }
  const { ANTHROPIC_CUSTOM_HEADERS: header } = claudeEnv(config, 5000, 'tok', '/x/БОР', {})
  const value = header!.slice(header!.indexOf(':') + 1).trim()
  assert.deepEqual(projectFor(allowed, Buffer.from(value, 'latin1').toString()).allow, ['a'])
})

test('claude takeover hook sits next to the other hooks and leaves them on removal', () => {
  const file = join(dir(), 'settings.json')
  const original = { model: 'opus', hooks: { StopFailure: [{ matcher: 'server_error', hooks: [{ type: 'command', command: 'mine' }] }] } }
  writeFileSync(file, JSON.stringify(original))
  setupClaudeTakeover(file, { launcher: "/o'k/baton" })
  setupClaudeTakeover(file, { launcher: "/o'k/baton" })
  const [mine, ours, ...rest] = read(file).hooks.StopFailure
  assert.deepEqual([mine, rest.length, ours.matcher], [original.hooks.StopFailure[0], 0, 'rate_limit|billing_error'])
  assert.equal(ours.hooks[0].command, `'/o'\\''k/baton' take claude --hook`)
  setupClaudeTakeover(file, { launcher: "/o'k/baton", remove: true })
  assert.deepEqual(read(file), original)
})

test('the hook starts a task only for an allowed, idle, foreign session', async () => {
  const submitted: object[] = []
  const deps = (tasks: any[] = [], env = {}) => ({
    config, env,
    tasks: async () => tasks,
    session: () => ({ id: 's', entries: [], prompt: 'цель' }),
    submit: async (body: object) => (submitted.push(body), { id: 't1' } as any),
  })
  const payload = (extra: object = {}) => JSON.stringify({ cwd: '/x/on', session_id: 's', error: 'rate_limit', ...extra })
  for (const [input, context] of [
    ['garbage', deps()],
    [payload({ cwd: '/x/off' }), deps()],
    [payload({ error: 'server_error' }), deps()],
    [payload(), deps([], { BATON_TASK: 't0' })],
    [payload(), deps([{ state: 'waiting', dir: '/x/on', project: '/x/on' }])],
  ] as const) assert.equal(await takeoverFromHook(input, context), undefined)
  assert.equal(submitted.length, 0)
  await takeoverFromHook(payload(), deps([{ state: 'done', dir: '/x/on', project: '/x/on' }]))
  assert.deepEqual(submitted, [{ dir: '/x/on', prompt: 'цель', seed: [] }])
})

test('launchd: the plist is escaped, up and down use bootstrap and bootout', async () => {
  const text = plist({ node: '/n/bin/node', cli: '/a&b/cli.ts', log: '/l', home: '/h' })
  assert.match(text, /\/a&amp;b\/cli\.ts<\/string><string>serve/)
  assert.match(text, /\/opt\/homebrew\/bin:.*\/h\/\.local\/bin:\/h\/\.opencode\/bin/)
  process.env.BATON_HOME = dir()
  const file = join(dir(), 'x.plist')
  let loaded = false
  const calls: string[] = []
  const exec = (_: string, [verb]: string[]) => {
    calls.push(verb)
    const status = verb === 'print' ? loaded ? 0 : 1 : verb === 'bootout' && !loaded ? 3 : 0
    if (verb !== 'print') loaded = verb === 'bootstrap'
    return { status, stderr: '' }
  }
  await up({ file, exec, uid: 1 })
  await up({ file, exec, uid: 1 })
  assert.deepEqual(calls, ['print', 'bootstrap', 'print'])
  assert.ok(readFileSync(file, 'utf8').includes(`<string>${stableNode(process.execPath)}</string>`))
  assert.equal(await down({ exec, uid: 1 }), true)
  assert.equal(await down({ exec, uid: 1 }), false)
  await assert.rejects(up({ file, exec: (_, [verb]) => ({ status: verb === 'print' ? 1 : 5, stderr: 'no' }), uid: 1 }), /не запустил/)
})

test('launchd: the language once chosen stays when the service is started without it', async () => {
  const { BATON_HOME, RUNMARSHAL_LANG } = process.env
  const file = join(dir(), 'x.plist'), exec = (_: string, [verb]: string[]) => ({ status: verb === 'print' ? 1 : 0, stderr: '' })
  try {
    process.env.BATON_HOME = dir()
    delete process.env.RUNMARSHAL_LANG
    await up({ file, exec, uid: 1 })
    assert.doesNotMatch(readFileSync(file, 'utf8'), /RUNMARSHAL_LANG/)
    process.env.RUNMARSHAL_LANG = 'ru'
    await up({ file, exec, uid: 1 })
    delete process.env.RUNMARSHAL_LANG
    await up({ file, exec, uid: 1 })
    assert.match(readFileSync(file, 'utf8'), /<key>RUNMARSHAL_LANG<\/key><string>ru</)
  } finally {
    for (const [name, value] of Object.entries({ BATON_HOME, RUNMARSHAL_LANG })) if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
})

test('launchd: another home is another service, so it never stops the owner\'s one', () => {
  const { HOME, BATON_HOME } = process.env
  try {
    delete process.env.BATON_HOME
    process.env.HOME = userInfo().homedir
    assert.equal(label(), 'com.baton.daemon')
    assert.doesNotMatch(plist({ node: '/n', cli: '/c', log: '/l' }), /<key>HOME/)
    process.env.HOME = dir()
    const other = label()
    assert.match(other, /^com\.baton\.daemon\.[0-9a-f]{8}$/)
    assert.equal(plistPath(), join(process.env.HOME, `Library/LaunchAgents/${other}.plist`))
    const text = plist({ node: '/n', cli: '/c', log: '/l' })
    assert.ok(text.includes(`<string>${other}</string>`) && text.includes(`<key>HOME</key><string>${process.env.HOME}</string>`))
    process.env.BATON_HOME = dir()
    assert.notEqual(label(), other)
  } finally {
    process.env.HOME = HOME
    if (BATON_HOME === undefined) delete process.env.BATON_HOME
    else process.env.BATON_HOME = BATON_HOME
  }
})

test('launchd: the node path survives a Homebrew upgrade', () => {
  const prefix = realpathSync(dir())
  const install = (version: string) => {
    mkdirSync(join(prefix, 'Cellar/node', version, 'bin'), { recursive: true })
    writeFileSync(join(prefix, 'Cellar/node', version, 'bin/node'), version)
    rmSync(join(prefix, 'opt'), { recursive: true, force: true })
    mkdirSync(join(prefix, 'opt'))
    symlinkSync(join('../Cellar/node', version), join(prefix, 'opt/node'))
    return join(prefix, 'Cellar/node', version, 'bin/node')
  }
  const old = install('24.5.0')
  const stable = stableNode(old)
  const next = install('26.1.0')
  rmSync(join(prefix, 'Cellar/node/24.5.0'), { recursive: true })
  assert.equal(readFileSync(stable, 'utf8'), '26.1.0')
  assert.equal(stableNode(next), stable)
  // Another version is linked, or node is not from Homebrew: the path stays as it is.
  const other = join(prefix, 'Cellar/node/24.9.0/bin/node')
  mkdirSync(join(other, '..'), { recursive: true })
  writeFileSync(other, '24.9.0')
  assert.equal(stableNode(other), other)
  assert.equal(stableNode(stable), stable)
})

test('import: known addresses come from the presets, a stored key stays with its address', async () => {
  const home = process.env.BATON_HOME = dir()
  const file = join(home, 'opencode.json')
  writeFileSync(join(home, 'config.json'), JSON.stringify({ providers: {
    moved: { type: 'openai', baseUrl: 'https://old.example.com/v1', key: 'env:MOVED', models: { m: { id: 'm' } } },
    same: { type: 'openai', baseUrl: 'https://same.example.com/v1', key: 'env:SAME', models: { m: { id: 'm' } } },
    deepseek: { type: 'openai', baseUrl: 'https://proxy.example.com/v1', key: 'env:PROXY', models: { m: { id: 'm' } } },
  } }))
  writeFileSync(file, JSON.stringify({ provider: {
    groq: { options: { apiKey: 'k-123456' }, models: { m: {} } },
    anthropic: { options: { apiKey: 'k-123456' }, models: { m: {} } },
    openrouter: { options: { apiKey: 'k-123456' } },
    mistral: { models: { m: {} } },
    unknown: { models: { m: {} } },
    deepseek: { options: { apiKey: 'k-123456' }, models: { m: {} } },
    moved: { options: { baseURL: 'https://proxy.example.com/v1' }, models: { m: {} } },
    same: { options: { baseURL: 'https://same.example.com/v2' }, models: { m: {} } },
  } }))
  const result = await importOpencode(file)
  assert.deepEqual(result.skipped, [
    { id: 'openrouter', reason: 'модели не перечислены: baton provider add openrouter' },
    { id: 'mistral', reason: 'в opencode нет ключа: baton provider add mistral' },
    { id: 'unknown', reason: 'не задан baseURL: baton provider add unknown --url АДРЕС' },
    { id: 'deepseek', reason: 'в baton у него свой адрес https://proxy.example.com/v1' },
  ])
  const { providers } = getConfig()
  assert.deepEqual([providers.groq.type, providers.groq.baseUrl], ['openai', 'https://api.groq.com/openai/v1'])
  assert.deepEqual([providers.anthropic.type, providers.anthropic.baseUrl], ['anthropic', 'https://api.anthropic.com'])
  assert.deepEqual([providers.moved.baseUrl, providers.moved.key], ['https://proxy.example.com/v1', undefined])
  assert.deepEqual([providers.same.baseUrl, providers.same.key], ['https://same.example.com/v2', 'env:SAME'])
  assert.deepEqual([providers.deepseek.baseUrl, providers.deepseek.key], ['https://proxy.example.com/v1', 'env:PROXY'])
  assert.deepEqual(result.warnings, ['moved: адрес сменился, прежний ключ не перенесён: baton provider add moved'])
})

test('import: both opencode shapes, /v1 probing, references instead of keys, hand edits survive', async () => {
  const home = process.env.BATON_HOME = dir()
  const server = createServer((req, res) => {
    if (req.url !== '/v1/models') return void res.end('<html>')
    res.end('{"data":[]}')
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const file = join(home, 'opencode.json')
  writeFileSync(file, `{
    // comment
    "model": "old/m1",
    "providers": {
      "new": { "name": "New", "settings": { "baseURL": "http://127.0.0.1:1/v1", "apiKey": "literal-secret-1" }, "models": {
        "k": { "modelID": "real", "limit": { "context": 10, "output": 5 }, "cost": { "input": 1, "output": 2 },
          "capabilities": { "tools": true, "input": ["text", "image"] }, "compatibility": { "reasoningField": "reasoning_content" } } } },
      "baton": { "settings": { "baseURL": "http://127.0.0.1:4141/v1" } },
      "builtin": { "settings": {} }
    },
    "provider": { "old": { "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "${url}", "apiKey": "literal-secret-2" }, "models": { "m1": {} } } }
  }`)
  try {
    const result = await importOpencode(file)
    assert.deepEqual(result.providers.map(item => item.id).sort(), ['new', 'old'])
    assert.deepEqual(result.skipped.map(item => item.id), ['builtin'])
    assert.deepEqual(result.chain, ['old/m1', 'new/k'])
    const { providers } = getConfig()
    assert.equal(providers.old.baseUrl, `${url}v1`)
    assert.equal(providers.new.key, 'opencode:new')
    assert.deepEqual(providers.new.models.k, {
      id: 'real', context: 10, output: 5, images: true, tools: true, reasoningField: 'reasoning_content', cost: { input: 1, output: 2 },
    })
    const written = readFileSync(join(home, 'config.json'), 'utf8')
    assert.ok(!written.includes('literal-secret'))

    const edited = parseJsonc(written) as any
    edited.chains.best = ['new/k']
    edited.providers.new.idleSeconds = 7
    edited.providers.new.models.extra = { id: 'extra' }
    writeFileSync(join(home, 'config.json'), JSON.stringify(edited))
    assert.equal((await importOpencode(file)).chain, undefined)
    const again = getConfig()
    assert.deepEqual(again.chains.best, ['new/k'])
    assert.equal(again.providers.new.idleSeconds, 7)
    assert.ok(again.providers.new.models.extra)
  } finally {
    server.close()
  }
})
