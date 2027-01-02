import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { getConfig, updateConfig } from '../src/config.ts'
import * as messages from '../src/gateway/messages.ts'
import * as responses from '../src/gateway/responses.ts'
import { Several } from '../src/crew.ts'
import { Health } from '../src/health.ts'
import { ensureToken, startServer } from '../src/server.ts'
import type { Deps, Server } from '../src/server.ts'
import { Live } from '../src/live.ts'
import { openStore } from '../src/store.ts'
import { GatewayError } from '../src/types.ts'
import type { Candidate, ChatEvent, Task } from '../src/types.ts'
import { PageAccess } from '../src/ui.ts'

delete process.env.BATON_TASK // a crew may be running these very tests

const home = process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-server-'))
process.env.HOME = join(home, 'home') // the page may ask for the skills that lie there
mkdirSync(process.env.HOME)
const file = join(home, 'config.json')
const project = join(home, 'work', 'проект')
mkdirSync(project, { recursive: true })
const write = (value: object) => writeFileSync(file, JSON.stringify(value))
const base = {
  providers: {
    a: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models: { m: { id: 'm' } } },
    b: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models: { n: { id: 'n' } } },
  },
  chains: { best: ['a/m', 'b/n'] },
}

const store = openStore(':memory:')
let made = 0
const calls: any[] = []
const asked: any[] = []
const protocol = {
  parse(body: any) {
    if (!body.messages) throw new Error('нет messages')
    return { request: { model: body.model, messages: body.messages }, stream: false }
  },
  async respond(res: any, events: AsyncGenerator<any>) {
    let text = ''
    for await (const event of events) if (event.type === 'text') text += event.text
    res.end(JSON.stringify({ text }))
  },
}
let upstreamFails = false
let replacing: string[] | undefined
let allowed: string[] | undefined
let payable = true
const live = new Live(store)
const deps: Deps = {
  store, live,
  health: new Health(store),
  engine: {
    async *run(req, { signal, instead, only, ...options }) {
      replacing = instead?.()
      allowed = only?.()
      calls.push({ ...options, ...(options.policy && { policy: options.policy() }) })
      if (req.model === 'paid') yield { type: 'usage', usage: { input: 1_000_000, output: 100_000 }, via: { provider: 'b', model: 'n', spec: { id: 'n', cost: { input: 2, output: 10 } } } as Candidate }
      if (req.model === 'busy') throw new GatewayError({ kind: 'quota', message: 'все заняты', scope: 'none' })
      yield { type: 'text', text: 'привет', via: { provider: 'b', model: 'n' } as Candidate }
    },
  },
  protocols: { chat: protocol, responses: protocol, messages: protocol },
  async *callUpstream(candidate) {
    if (upstreamFails) throw new GatewayError({ kind: 'auth', message: 'bad key sk-abcdefgh12345678', scope: 'provider' })
    yield { type: 'tool', call: { id: '1', name: 'ping', args: '{}' } }
  },
  runner: {
    submit(input) {
      asked.push(['submit', input])
      const task: Task = {
        id: `t${++made}`, title: input.prompt, dir: input.dir, project: input.dir, prompt: input.prompt,
        team: input.team ?? 'default', state: 'queued', createdAt: Date.now(), updatedAt: Date.now(),
      }
      store.createTask(task)
      setTimeout(() => {
        store.addJournal(task.id, { at: Date.now(), leg: 1, agent: 'x', kind: 'text', text: 'сделал\x1b[2J' })
        store.updateTask(task.id, { state: 'done' })
      }, 300)
      return task
    },
    instead: () => ['b/n'],
    only: () => ['b/n', 'b/m'],
    mayPay: () => payable,
    ais: () => ({ choice: 'off', money: 0, source: '', who: [], looks: {}, offers: [{ ai: 'b/n', name: 'n (B)', now: '' }] }),
    stop: id => store.updateTask(id, { state: 'stopped' }),
    resume: () => { throw new Error('задача не на паузе') },
    switch: (...args) => { asked.push(['switch', ...args]) },
    say: () => {},
    heal: key => { asked.push(['heal', key]) },
    failed: (id, failure) => { asked.push(['failed', id, failure]) },
    undo: async id => { asked.push(['undo', id]) },
    accept: async (id, agreed) => { asked.push(['accept', id, ...agreed]) },
    reject: async id => { asked.push(['reject', id]) },
    handover: async id => ({ id, title: 'x', state: 'done', to: 'folder', asked: 'x', said: [], facts: [], files: [], along: [], lost: [] }),
    changes: async () => ['calc.py'],
    diffs: async () => [{ path: 'calc.py', kind: 'changed' as const, added: 1, removed: 0, lines: ['@@ -1 +1 @@', '+print(4)'] }],
    tick: () => { asked.push(['tick']) },
  },
}

let server: Server
let token: string
before(async () => {
  write(base)
  token = ensureToken()
  server = await startServer(deps, { port: 0 })
})
after(() => server.close())
beforeEach(() => {
  write(base)
  upstreamFails = false
  deps.health.heal()
  asked.length = 0
  for (const { id } of store.links()) store.removeLink(id)
})

function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number, body: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, method, path, headers: { authorization: `Bearer ${token}`, ...headers } }, res => {
      let text = ''
      res.on('data', chunk => text += chunk)
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }))
    })
    req.on('error', reject)
    // A string body would make Node encode the headers as UTF-8 along with it.
    req.end(body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
  })
}

test('the token file is private', () => {
  assert.equal(statSync(join(home, 'token')).mode & 0o777, 0o600)
  assert.equal(ensureToken(), token)
})

test('rejects a missing token, a foreign Host and a foreign Origin', async () => {
  assert.equal((await call('GET', '/healthz', undefined, { authorization: '' })).status, 200)
  assert.equal((await call('GET', '/api/state', undefined, { authorization: '' })).status, 401)
  assert.equal((await call('GET', '/v1/models', undefined, { authorization: 'Bearer nope' })).status, 401)
  assert.equal((await call('GET', '/v1/models', undefined, { authorization: '', 'x-api-key': token })).status, 200)
  for (const host of ['evil.example', '127.0.0.1.evil.example', `localhost.evil.example:${server.port}`]) {
    assert.equal((await call('GET', '/healthz', undefined, { host })).status, 403, host)
  }
  for (const origin of ['https://evil.example', 'null', 'http://localhost.evil.example']) {
    assert.equal((await call('POST', '/api/heal', {}, { origin })).status, 403, origin)
  }
  assert.equal((await call('GET', '/healthz', undefined, { origin: 'http://localhost:3000' })).status, 200)
})

test('gateway: bad bodies, upstream refusals and the project allow list', async () => {
  assert.equal((await call('POST', '/v1/chat/completions', '{oops')).status, 400)
  assert.equal((await call('POST', '/v1/chat/completions', {})).status, 400)
  const busy = await call('POST', '/v1/messages', { model: 'busy', messages: [] })
  assert.deepEqual([busy.status, busy.body.type, busy.body.error.message], [429, 'error', 'все заняты'])

  write({ ...base, projects: { [project]: { allow: ['a'] } } })
  const header = Buffer.from(project).toString('latin1')
  assert.deepEqual((await call('POST', '/v1/responses', { model: 'best', messages: [] }, { 'x-baton-project': header })).body, { text: 'привет' })
  assert.deepEqual(calls.at(-1), { project, policy: { allow: ['a'], exclude: [], rules: [] } })
  const models = await call('GET', '/v1/models', undefined, { 'x-baton-project': header })
  assert.deepEqual(models.body.data.map((model: any) => model.id), ['best', 'a/m'])
  assert.deepEqual([models.body.object, models.body.has_more, models.body.data[0].type], ['list', false, 'model'])

  const count = await call('POST', '/v1/messages/count_tokens', { model: 'best', messages: [{ role: 'user', content: 'x'.repeat(400) }] })
  assert.deepEqual(count.body, { input_tokens: 100 })
})

test('gateway: an agent of a task sees only the providers its project allows', async () => {
  write({ ...base, projects: { [project]: { allow: ['b'] } } })
  const { body: task } = await call('POST', '/api/tasks', { dir: project, prompt: 'p' })
  const ask = (id: string) => call('POST', '/v1/chat/completions', { model: 'best', messages: [] }, { 'x-baton-task': id })
  assert.equal((await ask(task.id)).status, 200)
  assert.deepEqual(calls.at(-1), { project, policy: { allow: ['b'], exclude: [], rules: [] } })
  assert.deepEqual((await call('GET', '/v1/models', undefined, { 'x-baton-task': task.id })).body.data.map((model: any) => model.id), ['best', 'b/n'])
  const leg = store.startLeg({ task: task.id, agent: 'x', startedAt: 1 })
  await ask(task.id)
  assert.equal(store.legs(task.id)[0]!.model, 'b/n', 'the map shows who has really answered')
  store.updateLeg(leg, { endedAt: 2, model: 'a/m' })
  await ask(task.id)
  assert.equal(store.legs(task.id)[0]!.model, 'a/m', 'a late answer does not rewrite a finished leg')
  const before = calls.length
  assert.equal((await ask('nope')).status, 403)
  assert.equal(calls.length, before)
  assert.equal((await ask('')).status, 200)
  assert.deepEqual(calls.at(-1), {})
})

test('gateway: what the protocol learned from the request reaches its answer', async () => {
  const events: ChatEvent[] = [
    { type: 'reasoning', text: 'думаю' },
    { type: 'tool', call: { id: 'c1', name: 'mcp__jira__search', args: '{"q":1}' } },
    { type: 'tool', call: { id: 'c2', name: 'apply_patch', args: '{"input":"*** Begin"}' } },
    { type: 'finish', reason: 'tool_calls' },
  ]
  const real = await startServer({ ...deps, engine: { async *run() { yield* events } }, protocols: { chat: protocol, responses, messages } }, { port: 0 })
  const ask = async (path: string, body: object): Promise<any> => (await fetch(`http://127.0.0.1:${real.port}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  })).json()
  try {
    const { output } = await ask('/v1/responses', {
      model: 'best', input: 'hi',
      tools: [
        { type: 'namespace', name: 'mcp__jira', tools: [{ type: 'function', name: 'search', parameters: { type: 'object' } }] },
        { type: 'custom', name: 'apply_patch' },
      ],
    })
    const [search, patch] = output.filter((item: any) => item.type.endsWith('_call'))
    assert.deepEqual([search.type, search.namespace, search.name, search.arguments], ['function_call', 'mcp__jira', 'search', '{"q":1}'])
    assert.deepEqual([patch.type, patch.name, patch.input], ['custom_tool_call', 'apply_patch', '*** Begin'])

    const claude = await ask('/v1/messages', { model: 'best', max_tokens: 100, thinking: { type: 'adaptive' }, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(claude.content[0].type, 'thinking')
  } finally {
    await real.close()
  }
})

test('providers: discovery, key file, hand edits, removal', async () => {
  const upstream = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer secret-value-123') return void res.writeHead(401).end(`bad ${req.headers.authorization}`)
    res.end(JSON.stringify({ data: [{ id: 'org/one', context_length: 1000, architecture: { input_modalities: ['text', 'image'] } }, { id: 'two' }, { id: 'blind', modalities: { input: ['text'] } }] }))
  })
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done))
  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`
  try {
    const refused = await call('POST', '/api/providers', { id: 'c', baseUrl, key: 'wrong-value-999' })
    assert.equal(refused.status, 502)
    assert.ok(!refused.body.error.message.includes('wrong-value-999'))
    assert.equal(getConfig().providers.c, undefined)
    assert.equal((await call('POST', '/api/providers', { id: '../x', baseUrl, key: 'k' })).status, 400)

    const added = await call('POST', '/api/providers', { id: 'c', baseUrl, key: 'secret-value-123' })
    assert.deepEqual(added.body, { id: 'c', models: ['org/one', 'two', 'blind'] })
    assert.deepEqual(asked, [['heal', 'provider:c']], 'a new key ends the pause of the old one')
    assert.deepEqual(Object.values(getConfig().providers.c.models).map(model => model.images), [true, undefined, false])
    assert.equal(statSync(join(home, 'keys/c')).mode & 0o777, 0o600)
    assert.ok(!readFileSync(file, 'utf8').includes('secret-value-123'))
    assert.equal(getConfig().providers.c.models['org/one'].context, 1000)

    const rejected = await call('POST', '/api/providers', { id: 'c', key: 'broken-value-456', models: { x: { context: 'big' } } })
    assert.equal(rejected.status, 400)
    assert.equal(readFileSync(join(home, 'keys/c'), 'utf8'), 'secret-value-123')
    assert.deepEqual(readdirSync(join(home, 'keys')), ['c'])
    for (const id of ['C', 'hub', 'Hub']) assert.equal((await call('POST', '/api/providers', { id, baseUrl, key: 'secret-value-123' })).status, 400, id)
    assert.deepEqual(readdirSync(join(home, 'keys')), ['c'])

    const moved = await call('POST', '/api/providers', { id: 'c', baseUrl: 'http://127.0.0.1:2/v1' })
    assert.equal(moved.status, 400)

    await call('PUT', '/api/chains/best', { items: ['c/org/one', 'a/m'] })
    assert.equal((await call('PUT', '/api/chains/best', { items: ['c/none'] })).status, 400)
    asked.length = 0
    assert.equal((await call('DELETE', '/api/providers/c')).status, 200)
    assert.deepEqual(asked, [['heal', 'provider:c']])
    assert.deepEqual(getConfig().chains.best, ['a/m'])
    assert.throws(() => statSync(join(home, 'keys/c')))
  } finally {
    upstream.close()
  }
})

test('connect: a link and a key give a checked provider in the chain; a second key is a second account', async () => {
  let turn: number | undefined
  const upstream = createServer(async (req, res) => {
    const known = ['Bearer secret-value-123', 'Bearer secret-value-456'].includes(req.headers.authorization ?? '')
    // The first key is found at once, and while its models are listed the second one comes.
    if (turn !== undefined && req.url === '/api/v1/models' && req.headers.authorization?.endsWith('123') && ++turn === 2) await new Promise(done => setTimeout(done, 150))
    if (!known) return void res.writeHead(401).end('{"error":"no"}')
    if (req.url !== '/api/v1/models') return void res.writeHead(404).end('<html>')
    res.end(JSON.stringify({ data: [{ id: 'coder' }, { id: 'text-embedding' }] }))
  })
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/settings/keys`
  const connect = (body: object) => call('POST', '/api/connect', { url, id: undefined, ...body })
  try {
    const refused = await connect({ key: 'wrong-value-999' })
    assert.equal(refused.body.status, 'bad_key')
    assert.ok(!JSON.stringify(refused.body).includes('wrong-value-999'))
    assert.deepEqual(Object.keys(getConfig().providers), ['a', 'b'])

    const { body } = await connect({ key: 'secret-value-123', chain: 'best' })
    assert.deepEqual([body.status, body.models, body.tests.map((item: any) => [item.model, item.ok])], ['ok', ['coder', 'text-embedding'], [['coder', true]]])
    assert.deepEqual(getConfig().chains.best, ['a/m', 'b/n', `${body.id}/coder`])

    assert.equal((await connect({ key: 'secret-value-123' })).body.id, body.id)
    assert.equal((await connect({ key: 'secret-value-456' })).body.id, `${body.id}-2`)
    assert.equal(readFileSync(join(home, 'keys', body.id), 'utf8'), 'secret-value-123')
    assert.equal((await call('POST', '/api/connect', { url: 'не ссылка' })).status, 400)

    write(base)
    turn = 0
    const both = await Promise.all(['secret-value-123', 'secret-value-456'].map(key => connect({ key })))
    assert.deepEqual(both.map(({ body }) => readFileSync(join(home, 'keys', body.id), 'utf8')), ['secret-value-123', 'secret-value-456'], 'two keys sent at once both stay')
  } finally {
    upstream.close()
  }
})

test('connect: only the free models are added, by the prices of the service or by the word of the agent about the plan', async () => {
  const priced = (id: string, price: string) => ({ id, context_length: 100_000, supported_parameters: ['tools'], pricing: { prompt: price, completion: price } })
  let data: object[] = [...['one', 'two', 'three'].map(name => priced(`a/${name}:free`, '0')), priced('a/dear', '0.001')]
  const upstream = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer secret-value-123') return void res.writeHead(401).end('{"error":"no"}')
    if (req.url !== '/v1/models') return void res.writeHead(404).end('<html>')
    res.end(JSON.stringify({ data }))
  })
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done))
  const connect = async (body: object) => (await call('POST', '/api/connect', { url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`, key: 'secret-value-123', free: true, ...body })).body
  const zero = { input: 0, output: 0 }
  try {
    const { id, status, models, tests } = await connect({})
    assert.deepEqual([status, models, tests.length], ['ok', ['a/one:free', 'a/two:free', 'a/three:free'], 2], 'a test is one of the few requests of a day')
    assert.deepEqual(getConfig().providers[id].models['a/one:free'], { id: 'a/one:free', context: 100_000, tools: true, cost: zero })

    const named = await connect({ models: ['a/two:free', 'a/dear'], trains: true })
    assert.match(named.message, /не бесплатны: a\/dear/)
    assert.deepEqual([getConfig().providers[id].models['a/two:free'].trains, getConfig().providers[id].models['a/one:free'].trains, getConfig().providers[id].models['a/dear']], [true, undefined, undefined])
    assert.equal((await connect({ models: ['a/dear'] })).status, 'no_free')

    write(base)
    data = [{ id: 'stone', context_window: 131_072 }, { id: 'sand' }]
    const unknown = await connect({})
    assert.deepEqual([unknown.status, unknown.models, unknown.tests, Object.keys(getConfig().providers)], ['no_prices', ['stone', 'sand'], undefined, ['a', 'b']], 'nothing is added silently')
    assert.match(unknown.message, /цен .* не даёт/)
    const told = await connect({ models: ['stone', 'nobody'], tokensPerMinute: 8000 })
    assert.match(told.message, /нет у сервиса или не бесплатны: nobody; в минуту сервис даёт 8000 токенов/)
    assert.deepEqual(getConfig().providers[told.id].models, { stone: { id: 'stone', context: 8000, cost: zero } })
    for (const bad of [{ free: 'да' }, { trains: 1 }, { tokensPerMinute: -5 }]) assert.match((await connect(bad)).error.message, /нужно/)
  } finally {
    upstream.close()
  }
})

test('connect: whoever learns from the requests is in a queue only by the word of the owner, whatever was said first', async () => {
  const priced = (id: string) => ({ id, context_length: 100_000, supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' } })
  const upstream = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer secret-value-123') return void res.writeHead(401).end('{"error":"no"}')
    if (req.url !== '/v1/models') return void res.writeHead(404).end('<html>')
    res.end(JSON.stringify({ data: ['spy', 'oak', 'elm'].map(priced) }))
  })
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done))
  const connect = async (body: object) => (await call('POST', '/api/connect', { url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`, key: 'secret-value-123', free: true, ...body })).body
  const best = () => getConfig().chains.best.slice(base.chains.best.length)
  try {
    const { id } = await connect({ models: ['spy'], trains: true })
    const [spy, oak, elm] = ['spy', 'oak', 'elm'].map(name => `${id}/${name}`)
    const again = await connect({ models: ['spy', 'oak'], chain: 'best' })
    assert.deepEqual([best(), again.chain, again.apart], [[oak], 'best', [spy]], 'the mark of the config counts, and not only that of this call')
    assert.match(again.message, new RegExp(`в цепочке best: ${oak}; не поставлены в цепочку best, их сервис учится на запросах: ${spy}$`))
    const alone = await connect({ models: ['spy'], chain: 'best' })
    assert.deepEqual([best(), alone.chain], [[oak], undefined])

    await connect({ models: ['elm'], chain: 'best' })
    await connect({ models: ['elm'], chain: 'fast' })
    assert.deepEqual(best(), [oak, elm])
    const marked = await connect({ models: ['elm'], trains: true })
    assert.deepEqual([best(), marked.chain, marked.stays], [[oak], undefined, [elm]], 'marked later, it leaves the common queue')
    assert.match(marked.message, new RegExp(`убраны из общей цепочки best, их сервис учится на запросах: ${elm}; учатся на запросах, но стоят в цепочке fast: ${elm}$`))

    const named = await connect({ models: ['spy'], trains: true, chain: 'best' })
    assert.deepEqual([best(), named.chain, named.apart], [[oak, spy], 'best', undefined], 'both words at once')
    const kept = await connect({ models: ['spy'], trains: true })
    assert.deepEqual([best(), kept.stays], [[oak, spy], [spy]], 'what the owner has put there stays, and the answer says so')
    assert.doesNotMatch(kept.message, /ничего не добавлено|убраны/)
  } finally {
    upstream.close()
  }
})

test('providers: the key does not follow a redirect of the model list', async () => {
  const keys: unknown[] = []
  const target = createServer((req, res) => {
    keys.push(req.headers['x-api-key'])
    res.end(JSON.stringify({ data: [{ id: 'm' }] }))
  })
  await new Promise<void>(done => target.listen(0, '127.0.0.1', done))
  const from = createServer((_, res) => void res.writeHead(302, { location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/v1/models` }).end())
  await new Promise<void>(done => from.listen(0, '127.0.0.1', done))
  try {
    const answer = await call('POST', '/api/providers', { id: 'r', type: 'anthropic', baseUrl: `http://127.0.0.1:${(from.address() as AddressInfo).port}`, key: 'secret-value-777' })
    assert.equal(answer.status, 502)
    assert.match(answer.body.error.message, /redirect/)
    assert.deepEqual(keys, [])
  } finally {
    target.close()
    from.close()
  }
})

test('providers: a model list of a strange shape is the service\'s fault', async () => {
  let answer = ''
  const upstream = createServer((_, res) => void res.end(answer))
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done))
  try {
    for (answer of ['{"data":{}}', 'null', '5', '{"data":[null]}']) {
      const { status } = await call('POST', '/api/providers', { id: 'c', baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` })
      assert.equal(status, 502, answer)
    }
  } finally {
    upstream.close()
  }
})

test('providers: bad requests are the caller\'s mistake', async () => {
  const baseUrl = 'http://127.0.0.1:1/v1'
  for (const models of [null, 'm', 5]) assert.equal((await call('POST', '/api/providers', { id: 'c', baseUrl, models })).status, 400, String(models))
  assert.equal((await call('POST', '/api/providers/constructor/test', {})).status, 404)
  assert.equal((await call('POST', '/api/providers/a/test', { model: 'constructor' })).status, 404)
  assert.equal((await call('DELETE', '/api/providers/constructor')).status, 404)
  assert.equal((await call('PUT', '/api/chains/best', { items: ['constructor/x'] })).status, 400)
  assert.equal((await call('POST', '/api/heal', { key: 5 })).status, 400)
})

test('the state names the first model of a chain that can answer now', async () => {
  const now = async () => (await call('GET', '/api/state')).body.chains[0].now
  assert.equal(await now(), 'a/m')
  deps.health.fail('provider:a', { kind: 'auth', message: 'ключ не принят', scope: 'provider' })
  assert.equal(await now(), 'b/n')
  // A failed test changes nothing, a successful one ends the pause.
  upstreamFails = true
  await call('POST', '/api/providers/a/test', {})
  assert.equal(await now(), 'b/n')
  upstreamFails = false
  await call('POST', '/api/providers/a/test', {})
  assert.equal(await now(), 'a/m')
})

test('a step that has spent its money gets no more answers', async () => {
  payable = false
  const ask = (headers = {}) => call('POST', '/v1/chat/completions', { model: 'best', messages: [{ role: 'user', content: 'x' }] }, headers)
  assert.equal((await ask({ 'x-baton-task': 't1' })).status, 402)
  assert.equal((await ask()).status, 200, 'the owner himself is not stopped')
  payable = true
  assert.equal((await ask({ 'x-baton-task': 't1' })).status, 200)
})

test('provider test reports the failure without the key', async () => {
  assert.equal((await call('POST', '/api/providers/a/test', {})).body.results[0].ok, true)
  upstreamFails = true
  const [result] = (await call('POST', '/api/providers/a/test', {})).body.results
  assert.deepEqual([result.ok, result.error.kind], [false, 'auth'])
  assert.ok(!result.error.message.includes('sk-abcdefgh'))
})

test('agents and teams', async () => {
  assert.equal((await call('POST', '/api/agents', { id: 'x', type: 'nope' })).status, 400)
  assert.equal((await call('POST', '/api/agents', { id: 'x', type: 'claude' })).status, 200)
  assert.deepEqual(getConfig().teams.default, ['x'])
  assert.deepEqual(asked, [['heal', 'agent:x']], 'a fixed agent is free at once')
  assert.equal((await call('PUT', '/api/teams/default', { agents: ['ghost'] })).status, 400)
  const state = (await call('GET', '/api/state')).body
  assert.deepEqual(state.agents.map((agent: any) => [agent.id, agent.state]), [['x', 'ok']])
  assert.equal((await call('DELETE', '/api/agents/x')).status, 200)
  assert.deepEqual(getConfig().teams.default, [])
})

test('tasks: validation, unknown ids, runner refusals', async () => {
  assert.equal((await call('POST', '/api/tasks', { dir: 'relative', prompt: 'p' })).status, 400)
  assert.equal((await call('POST', '/api/tasks', { dir: project, prompt: ' ' })).status, 400)
  assert.equal((await call('POST', '/api/tasks', { dir: project, prompt: 'p', first: 'ghost' })).status, 400)
  const entry = { at: 1, agent: 'claude', kind: 'text', text: 't' }
  for (const bad of [{ check: 5 }, { worktree: 'yes' }, { seed: null }, { seed: 'x' }, { seed: [null] }, { seed: [{ ...entry, text: 5 }] }, { seed: [{ text: 't' }] }]) {
    assert.equal((await call('POST', '/api/tasks', { dir: project, prompt: 'p', ...bad })).status, 400, JSON.stringify(bad))
  }
  assert.deepEqual(asked, [], 'a refused request creates no task')
  assert.equal((await call('POST', '/api/tasks', { dir: project, prompt: 'p', check: 'true', worktree: false, seed: [entry] })).status, 200)
  for (const limit of ['1.5', '-1', '0', 'x', 'Infinity', '1e30']) assert.equal((await call('GET', `/api/tasks?limit=${limit}`)).status, 200, limit)
  assert.equal((await call('GET', '/api/tasks?limit=1.5')).body.length, 1)
  assert.equal((await call('GET', '/api/tasks/nope')).status, 404)
  assert.equal((await call('POST', '/api/tasks/nope/stop')).status, 404)
  const { body: task } = await call('POST', '/api/tasks', { dir: project, prompt: 'сделай' })
  const resumed = await call('POST', `/api/tasks/${task.id}/resume`)
  assert.deepEqual([resumed.status, resumed.body.error.message], [409, 'задача не на паузе'])
  assert.equal((await call('POST', `/api/tasks/${task.id}/say`, {})).status, 400)
  assert.equal((await call('GET', `/api/tasks/${task.id}?limit=1.5`)).body.task.id, task.id)
  write({ ...base, agents: { x: { type: 'claude' } } })
  asked.length = 0
  assert.equal((await call('POST', `/api/tasks/${task.id}/switch`, { agent: 'ghost' })).status, 400)
  assert.equal((await call('POST', `/api/tasks/${task.id}/switch`, { agent: 'x' })).status, 200)
  assert.deepEqual(asked, [['switch', task.id, 'x']])
  const change = deps.runner.switch
  deps.runner.switch = () => { throw new Several('Сейчас работают несколько: А (1), Б (2). Скажите, кого сменить') }
  try {
    const { status, body } = await call('POST', `/api/tasks/${task.id}/switch`, {})
    assert.deepEqual([status, body.error.message], [400, 'Сейчас работают несколько: А (1), Б (2). Скажите, кого сменить'])
  } finally { deps.runner.switch = change }
})

// ---------- crews ----------

test('bans: the list of models and the tests of providers obey them', async () => {
  write({ ...base, exclude: ['provider:a'] })
  assert.deepEqual((await call('GET', '/v1/models')).body.data.map((model: any) => model.id), ['best', 'b/n'])
  assert.deepEqual((await call('POST', '/api/providers/a/test', {})).body.results, [])
  assert.equal((await call('POST', '/api/providers/a/test', { model: 'm' })).status, 400)

  write({ ...base, crews: { x: { name: 'X', project, exclude: ['model:n'] }, y: { name: 'Y', project: home, exclude: ['model:m'] } } })
  store.createTask({ id: 'step', title: '', dir: project, project, prompt: '', team: '', crew: 'x', parent: 'root', state: 'running', createdAt: 1, updatedAt: 1 })
  const seen = async () => (await call('GET', '/v1/models', undefined, { 'x-baton-task': 'step' })).body.data.map((model: any) => model.id)
  assert.deepEqual(await seen(), ['best', 'a/m'])
  const { body: link } = await call('POST', '/api/links', { from: 'y', to: 'x' })
  assert.deepEqual(await seen(), [], 'what came from the linked crew must not leak to those it forbids')
  assert.equal((await call('DELETE', `/api/links/${link.id}`)).status, 200)
  store.updateTask('step', { state: 'done' })
})

test('what goes through the gateway is priced for the attempt that is running', async () => {
  store.createTask({ id: 'paid', title: '', dir: project, project, prompt: '', team: '', state: 'running', createdAt: 1, updatedAt: 1 })
  const leg = store.startLeg({ task: 'paid', agent: 'b/n', startedAt: 1 })
  const ask = () => call('POST', '/v1/chat/completions', { model: 'paid', messages: [] }, { 'x-baton-task': 'paid' })
  await ask()
  assert.deepEqual([replacing, allowed], [['b/n'], ['b/n', 'b/m']], 'the runner says who comes instead, and who alone may')
  await ask()
  assert.deepEqual([store.legs('paid')[0].cost, store.legs('paid')[0].model], [{ usd: 6 }, 'b/n'])
  store.updateLeg(leg, { endedAt: 2 })
  await ask()
  assert.deepEqual(store.legs('paid')[0].cost, { usd: 6 }, 'an attempt that is over is not changed')
})

test('a helper of an agent is paid by the step, but the step keeps its own model', async t => {
  const heard: unknown[] = []
  t.mock.method(live, 'tap', (step: string, session: object, event: { type: string }) => { heard.push([step, session, event.type]) })
  store.createTask({ id: 'hosted', title: '', dir: project, project, prompt: '', team: '', state: 'running', createdAt: 1, updatedAt: 1 })
  const leg = store.startLeg({ task: 'hosted', agent: 'opus', startedAt: 1 })
  store.updateLeg(leg, { model: 'a/m' })
  const ask = (more: object) => call('POST', '/v1/chat/completions', { model: 'paid', messages: [] }, { 'x-baton-task': 'hosted', 'x-opencode-session-id': 'h', ...more })
  await ask({ 'x-opencode-parent-session-id': 'main' })
  assert.deepEqual([store.legs('hosted')[0].model, store.legs('hosted')[0].cost], ['a/m', { usd: 3 }])
  assert.deepEqual(heard, ['open', 'usage', 'text', 'close'].map(type => ['hosted', { id: 'h', parent: 'main' }, type]))
  await ask({})
  assert.equal(store.legs('hosted')[0].model, 'b/n')
})

test('a new crew chooses its AIs, one from before does so only when asked, and an unknown adviser is told', async () => {
  const crews = { old: { name: 'Старая', project }, off: { name: 'Своя', project, limits: { choice: 'off' } } }
  write({ ...base, agents: { opus: { type: 'claude' }, cx: { type: 'codex' } }, teams: { default: ['opus', 'cx'] }, crews })
  const limits = (id: string) => getConfig().crews[id].limits
  const post = (body: object) => call('POST', '/api/crews', { project, ...body })
  assert.equal((await post({ name: 'Старая' })).status, 200)
  assert.equal(limits('old'), undefined, 'it works as it did')
  const { body } = await post({ name: 'Старая', advice: { builder: { ai: 'N (b)', why: 'дёшево' }, lead: { ai: 'жираф', why: 'высокий' } } })
  assert.deepEqual([limits('old'), getConfig().crews.old.advice, body.lost], [{ choice: 'wise' }, { builder: { ai: 'b/n', why: 'дёшево' } }, ['жираф']])
  await post({ name: 'Своя', advice: { builder: { ai: 'b/n', why: 'дёшево' } } })
  assert.deepEqual(limits('off'), { choice: 'off' }, 'the owner has switched the choice off')
  await post({ name: 'Своя', choice: 'save', money: 1.5 })
  assert.deepEqual(limits('off'), { choice: 'save', money: 1.5 })
  const made = await post({ name: 'Новая' })
  assert.deepEqual([limits(made.body.id), made.body.ais.offers.length], [{ choice: 'wise' }, 1])
  for (const bad of [{ choice: 'дорого' }, { money: -1 }, { advice: { cook: { ai: 'b/n' } } }, { advice: 'opus' }]) assert.equal((await post({ name: 'Старая', ...bad })).status, 400, JSON.stringify(bad))

  updateConfig(raw => { raw.limits = { choice: 'off' } })
  const next = await post({ name: 'Ещё' })
  assert.equal(limits(next.body.id), undefined, 'what is set for all crews holds')
  assert.equal((await call('PATCH', '/api/crews/old', { advice: null })).status, 200)
  assert.equal(getConfig().crews.old.advice, undefined)
  assert.equal((await call('GET', '/api/ais?crew=old')).status, 200)
  assert.equal((await call('GET', '/api/ais?crew=nope')).status, 404)
  assert.equal((await call('GET', `/api/ais?project=${encodeURIComponent(project)}`)).status, 200)
})

test('single models stand in a queue, and those of a subscription are ticked', async () => {
  write({ ...base, agents: { pool: { type: 'opencode', model: 'baton/best' }, cx: { type: 'codex', model: 'big' } }, teams: { default: ['pool', 'cx'] } })
  assert.equal((await call('PATCH', '/api/settings', { models: { cx: ['small', 'small'] } })).status, 200)
  assert.deepEqual(getConfig().agents.cx.models, ['small'])
  const { status, body } = await call('PATCH', '/api/settings', { roles: { builder: { agents: ['cx/small', 'b/n'] } }, ratings: false })
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body.settings.agents.map(({ id }: any) => id), ['pool', 'cx', 'cx/small', 'b/n'])
  assert.equal(getConfig().ratings, false)
  for (const bad of [{ models: { nobody: ['x'] } }, { models: { cx: 'x' } }, { ratings: 'да' }, { roles: { builder: { agents: ['b/none'] } } }]) assert.equal((await call('PATCH', '/api/settings', bad)).status, 400, JSON.stringify(bad))
  await call('PATCH', '/api/settings', { models: { cx: [] } })
  assert.equal(getConfig().agents.cx.models, undefined)
})

test('crews: one folder and name is one crew, bans only add up', async () => {
  write({ ...base, agents: { opus: { type: 'claude' }, cx: { type: 'codex' } }, teams: { default: ['opus', 'cx'] } })
  const made = await call('POST', '/api/crews', { project, name: 'Считалка', exclude: ['claude'], duty: 'Считает' })
  assert.equal(made.status, 200, JSON.stringify(made.body))
  const { id, created, message } = made.body
  assert.ok(created)
  assert.match(message, /Запрещено: Claude\.[^]*Не участвуют: агенты opus[^]*Остались: агенты cx/)
  assert.deepEqual(getConfig().crews[id], { name: 'Считалка', project: realpathSync(project), duty: 'Считает', exclude: ['group:claude'], limits: { choice: 'wise' } }, 'a new crew chooses its AIs by itself')
  assert.ok(asked.some(([name]) => name === 'tick'), 'a forbidden agent stops at once')

  const again = await call('POST', '/api/crews', { project, exclude: ['codex'], check: 'npm test' })
  assert.deepEqual([again.body.id, again.body.created], [id, false])
  assert.deepEqual(getConfig().crews[id], { name: 'Считалка', project: realpathSync(project), duty: 'Считает', exclude: ['group:claude', 'group:codex'], check: 'npm test', limits: { choice: 'wise' } })
  const second = await call('POST', '/api/crews', { project, name: 'Docs' })
  assert.equal(second.body.id, 'docs')

  write({ ...JSON.parse(readFileSync(file, 'utf8')), agents: { cx: { type: 'command', command: ['x'] } } })
  assert.equal((await call('PATCH', `/api/crews/${id}`, { name: ' ' })).status, 400, 'a crew keeps a name')
  assert.equal((await call('PATCH', `/api/crews/${id}`, { duty: '', roles: { lead: { agents: ['cx'] } } })).status, 200)
  assert.deepEqual([getConfig().crews[id].duty, getConfig().crews[id].roles, getConfig().crews[id].name], [undefined, { lead: { agents: ['cx'] } }, 'Считалка'])
  for (const bad of [{ project: 'relative' }, { project: join(home, 'nope') }, { project: '/' }, { project: homedir() }, { project, exclude: ['жираф'] }, { project, exclude: 'x' }, { project, duty: 5 }]) {
    assert.equal((await call('POST', '/api/crews', bad)).status, 400, JSON.stringify(bad))
  }
  assert.equal((await call('PATCH', '/api/crews/constructor', {})).status, 404)
  assert.match((await call('POST', '/api/crews', { project, name: 'я'.repeat(61) })).body.error.message, /Имя: слишком длинно/)
  assert.match((await call('PATCH', '/api/crews/docs', { name: 'Считалка' })).body.error.message, /./, 'two crews of one folder keep different names')
  const shop = join(home, 'shop')
  mkdirSync(shop)
  const { body: twin } = await call('POST', '/api/crews', { project: shop, name: 'Лавка' })
  assert.match((await call('PATCH', `/api/crews/${twin.id}`, { name: 'считалка' })).body.note, /уже есть в папке/)
  assert.equal((await call('DELETE', `/api/crews/${twin.id}`)).status, 200)

  store.createTask({ id: 'busy', title: '', dir: project, project, prompt: '', team: '', crew: 'docs', state: 'queued', createdAt: 1, updatedAt: 1 })
  assert.equal((await call('DELETE', '/api/crews/docs')).status, 409)
  store.updateTask('busy', { state: 'done', copy: { to: 'folder', made: 0 } })
  assert.equal((await call('GET', '/api/tasks/busy/result')).body.awaits, 'accept')
  assert.match((await call('DELETE', '/api/crews/docs')).body.error.message, /ждёт приёмки/)
  store.updateTask('busy', { copy: { to: 'folder', made: 0, end: 'rejected' } })
  await call('POST', '/api/links', { from: 'docs', to: id })
  assert.equal((await call('DELETE', '/api/crews/docs')).status, 200)
  assert.deepEqual([Object.keys(getConfig().crews), store.links()], [[id], []])
  assert.equal((await call('POST', '/api/crews', { project, name: 'docs' })).body.id, 'docs-2', 'the old tasks do not come back in a new crew')
  assert.equal((await call('POST', '/api/crews', { project, name: 'constructor' })).body.id, 'constructor-2')
})

test('bans are added and lifted by the words the owner sees', async () => {
  write({ ...base, agents: { opus: { type: 'claude', name: 'Opus' } }, teams: { default: ['opus'] }, exclude: ['group:codex'], crews: { x: { name: 'X', project, exclude: ['model:gone'] } } })
  const put = (path: string, body: object) => call('PUT', `/api/${path}`, body)
  const added = await put('crews/x/exclude', { add: ['Opus'] })
  assert.deepEqual(added.body.exclude, ['model:gone', 'agent:opus'])
  assert.match(added.body.message, /Работать некому/)
  assert.deepEqual((await put('crews/x/exclude', { remove: ['Opus', 'модели gone'] })).body.exclude, [])
  const wider = await put('crews/x/exclude', { remove: ['Codex'] })
  assert.deepEqual([wider.status, /шире/.test(wider.body.error.message)], [400, true])
  assert.deepEqual((await put('exclude', { remove: ['codex'], add: ['подписки'] })).body.exclude, ['group:subscriptions'])
  assert.deepEqual(getConfig().exclude, ['group:subscriptions'])
  // the page bans one model by its id and lifts the ban by its name
  await put('exclude', { add: ['model:a/m'] })
  const { exclude } = (await call('GET', '/api/graph')).body
  assert.equal(exclude.length, 2)
  assert.deepEqual((await put('exclude', { remove: [exclude[1]] })).body.exclude, ['group:subscriptions'])
  for (const body of [{}, { remove: ['Opus'] }, { add: 'x' }, { add: ['жираф'] }]) assert.equal((await put('exclude', body)).status, 400, JSON.stringify(body))
})

test('two bans at once: the slower request does not lose the faster one', async () => {
  write({ ...base, agents: { opus: { type: 'claude' }, cx: { type: 'codex' } }, crews: { x: { name: 'X', project } } })
  for (const path of ['/api/exclude', '/api/crews/x/exclude']) {
    const slow = request({ host: '127.0.0.1', port: server.port, method: 'PUT', path, headers: { authorization: `Bearer ${token}` } })
    const answered = new Promise<void>(done => slow.on('response', res => res.resume().on('end', done)))
    slow.write('{"add":')
    // The server has seen the beginning by the time it answers a request that came later.
    for (let i = 0; i < 3; i++) await call('GET', '/api/graph')
    assert.equal((await call('PUT', path, { add: ['opus'] })).status, 200)
    slow.end('["cx"]}')
    await answered
  }
  assert.deepEqual([getConfig().exclude, getConfig().crews.x.exclude], [['agent:opus', 'agent:cx'], ['agent:opus', 'agent:cx']])
})

test('the graph: links and an event for every change', async () => {
  write({ ...base, crews: { x: { name: 'X', project }, y: { name: 'Y', project } } })
  const { body: { message, ...link } } = await call('POST', '/api/links', { from: 'x', to: 'y', note: 'цены' })
  assert.equal(message, 'Команды «X» и «Y» теперь знают друг о друге.')
  assert.deepEqual(asked, [['tick']], 'the bans of the other crew work at once')
  assert.deepEqual((await call('POST', '/api/links', { from: 'x', to: 'y' })).body.id, link.id, 'one link per pair')
  for (const [body, status] of [[{ from: 'x', to: 'x' }, 400], [{ from: 'x', to: 'ghost' }, 404], [{ from: 'x' }, 404], [{ from: 'x', to: 'y', both: 'no' }, 400]] as const) {
    assert.equal((await call('POST', '/api/links', body)).status, status)
  }
  const stream = await fetch(`http://127.0.0.1:${server.port}/api/events`, { headers: { authorization: `Bearer ${token}` } })
  assert.equal((await call('POST', '/api/links', { from: 'y', to: 'x', note: 'скидки' })).status, 200)
  let seen = ''
  for await (const chunk of stream.body!) if ((seen += Buffer.from(chunk).toString()).includes('event: graph')) break
  const { body: graph } = await call('GET', '/api/graph')
  assert.equal(graph.v, 1)
  assert.deepEqual(graph.links.map(({ from, to, note }: any) => [from, to, note]).sort(), [['x', 'y', 'скидки'], ['y', 'x', 'скидки']])
  assert.equal((await call('DELETE', `/api/links/${link.id}`)).status, 200)
  assert.equal((await call('DELETE', `/api/links/${link.id}`)).status, 404)
  assert.equal((await call('GET', '/api/graph')).body.links.length, 1)
})

test('a link in one direction, and the bans it brings are named at once', async () => {
  const agents = { opus: { type: 'claude', name: 'Opus' }, cx: { type: 'codex', name: 'Codex' } }
  const link = async (body: object) => (await call('POST', '/api/links', { from: 'x', to: 'y', ...body })).body.message
  write({ ...base, agents, crews: { x: { name: 'Фронт', project, exclude: ['agent:opus', 'agent:cx'] }, y: { name: 'Бэк', project, exclude: ['agent:cx'] } } })
  assert.equal(await link({ both: false }), 'Команда «Бэк» теперь знает, что делает «Фронт». Теперь и в «Бэк» нельзя: Opus.')
  assert.equal((await call('GET', '/api/graph')).body.links.length, 1)
  assert.equal(await link({ from: 'y', to: 'x', both: false }), 'Команда «Фронт» теперь знает, что делает «Бэк».')

  const other = join(project, 'other')
  write({ ...base, agents, projects: { [other]: { allow: ['opus'] } }, crews: { x: { name: 'Фронт', project }, y: { name: 'Бэк', project: other, exclude: ['agent:cx', 'model:a', 'model:b', 'model:c'] } } })
  assert.equal(await link({}), 'Команды «Фронт» и «Бэк» теперь знают друг о друге. '
    + 'Теперь и в «Фронт» нельзя: Codex, модели a, модели b и ещё 1. Теперь в «Фронт» могут работать только те, кому можно в «Бэк».')
})

test('a task for a crew: what is passed on, waiting for the result, undo', async () => {
  write({ ...base, agents: { opus: { type: 'claude' } }, crews: { x: { name: 'X', project } } })
  const { body: task } = await call('POST', '/api/tasks', { crew: 'x', prompt: 'сделай', mode: 'solo', exclude: ['claude'] })
  assert.deepEqual(asked.map(([name, { dir, crew, mode, exclude }]: any) => [name, dir, crew, mode, exclude]), [['submit', project, 'x', 'solo', ['group:claude']]])
  for (const bad of [{ mode: 'fast' }, { exclude: ['жираф'] }]) assert.equal((await call('POST', '/api/tasks', { dir: project, prompt: 'p', ...bad })).status, 400)
  assert.equal((await call('POST', '/api/tasks', { crew: 'ghost', prompt: 'p' })).status, 404)

  const now = await call('GET', `/api/tasks/${task.id}/result`)
  assert.equal(now.body.state, 'queued')
  const later = (await call('GET', `/api/tasks/${task.id}/result?wait=45`)).body
  assert.deepEqual([later.state, later.files, later.check, later.steps], ['done', ['calc.py'], 'проверки нет', []])
  const whole = (await call('GET', `/api/tasks/${task.id}/work`)).body
  assert.deepEqual([whole.state, whole.files[0].lines[1], whole.stops, typeof whole.at], ['done', '+print(4)', [], 'number'], 'the same with the lines and the way')
  const offers = async () => { const { crew, undoable, undone } = (await call('GET', `/api/tasks/${task.id}/work`)).body; return [crew, undoable, undone] }
  store.updateTask(task.id, { crew: 'x' })
  assert.deepEqual(await offers(), ['x', true, undefined])
  for (const [copy, offered] of [[{ to: 'folder', made: 1 }, undefined], [{ to: 'folder', made: 1, end: 'accepted' }, true], [{ to: 'branch', made: 1, end: 'accepted', branch: 'b' }, undefined]] as const) {
    store.updateTask(task.id, { copy } as Partial<Task>)
    assert.deepEqual(await offers(), ['x', offered, undefined], 'only what has come to the folder can be taken back')
  }
  store.updateTask(task.id, { copy: undefined })
  assert.equal(store.listenerCount('task'), 0, 'nobody keeps listening')
  store.updateTask(task.id, { check: 'npm test', checks: [{ at: 1, step: 's', ok: false }] })
  assert.equal((await call('GET', `/api/tasks/${task.id}/result?wait=x`)).body.check, 'не прошла')

  asked.length = 0
  assert.equal((await call('POST', `/api/tasks/${task.id}/undo`)).status, 200)
  assert.deepEqual(asked, [['undo', task.id]])
  store.createTask({ ...task, id: 'child', parent: task.id })
  assert.ok(!(await call('GET', '/api/tasks')).body.some((item: Task) => item.id === 'child'), 'steps are not tasks of their own')
  assert.ok(!(await call('GET', '/api/state')).body.tasks.some((item: Task) => item.id === 'child'))
})

// ---------- the page ----------

const login = async (): Promise<string> => {
  const { body: { url } } = await call('POST', '/api/ui')
  const { body } = await call('POST', '/ui/login', { code: new URL(url).hash.slice(1) }, { authorization: '' })
  return body.token
}

test('crews talk: a switch on the link, what they have said, and the words of the owner to several at once', async () => {
  write({ ...base, crews: { x: { name: 'X', project }, y: { name: 'Y', project }, z: { name: 'Z', project } } })
  const { body: { id } } = await call('POST', '/api/links', { from: 'x', to: 'y', note: 'цены' }), quiet = () => store.links().map(link => [link.from, link.note, link.quiet])
  assert.deepEqual([(await call('PATCH', `/api/links/${id}`, { talk: false })).status, quiet().find(([from]) => from === 'x')], [200, ['x', 'цены', true]], 'the note stays')
  assert.deepEqual([(await call('PATCH', `/api/links/${id}`, { talk: 'no' })).status, (await call('PATCH', '/api/links/gone', { talk: true })).status], [400, 404])
  store.removeLink(store.links().find(({ from }) => from === 'y')!.id)
  await call('POST', '/api/links', { from: 'x', to: 'y' })
  assert.deepEqual(quiet().map(([, , quiet]) => quiet), [true, true], 'the other half is as silent')

  store.addNews({ at: Date.now(), from: 'x', to: 'y', kind: 'asks', text: 'какое поле?', task: 'q1', step: 'q1-2' })
  store.addNews({ at: Date.now(), from: 'y', to: 'x', kind: 'answers', text: 'sum', task: 'q2', about: 1, root: 'q1' })
  assert.equal((await call('GET', `/api/links/${id}/news`)).status, 403, 'not for an agent')
  const page = { authorization: `Bearer ${await login()}` }, { body: { rows } } = await call('GET', `/api/links/${id}/news`, undefined, page)
  assert.deepEqual(rows.map(({ at, ...row }: any) => row), [
    { key: 'n1', step: 'q1-2', who: { id: 'x', name: 'X' }, to: { id: 'y', name: 'Y' }, kind: 'asks', text: 'какое поле?', mark: 'waits' }, { key: 'n2', who: { id: 'y', name: 'Y' }, to: { id: 'x', name: 'X' }, kind: 'answers', text: 'sum' }])
  assert.equal((await call('GET', '/api/links/gone/news', undefined, page)).status, 404)

  const task: Task = { id: 'w1', title: 'т', dir: project, project, prompt: 'т', team: 'default', crew: 'x', state: 'done', createdAt: 1, updatedAt: 1 }
  store.createTask(task)
  assert.equal((await call('POST', '/api/say', { crews: ['x', 'y'], text: 'стоп' }, page)).status, 409, 'an old task does not wake up')
  store.createTask({ ...task, id: 'w2', state: 'waiting' })
  assert.deepEqual((await call('POST', '/api/say', { crews: ['x', 'y'], text: 'формат сменился' }, page)).body, { heard: [{ crew: 'x', task: 'w2' }], idle: ['y'], message: 'Услышат: «X». Сейчас ничего не делают и не услышат: «Y».' })
  assert.deepEqual([(await call('POST', '/api/say', { crews: [], text: 'а' })).status, (await call('POST', '/api/say', { crews: ['x'], text: ' ' })).status, (await call('POST', '/api/say', { crews: ['gone'], text: 'а' })).status], [400, 400, 404])
  store.updateTask('w2', { state: 'done' })
})

test('the page: a code works once and gives a token that can do little', async () => {
  write({ ...base, crews: { x: { name: 'X', project } } })
  const { body: { url } } = await call('POST', '/api/ui')
  assert.match(url, new RegExp(`^http://127\\.0\\.0\\.1:${server.port}/ui#[\\w-]{32}$`))
  const code = url.split('#')[1]
  const enter = (body: unknown, headers = {}) => call('POST', '/ui/login', body, { authorization: '', ...headers })
  assert.equal((await enter({ code }, { origin: 'https://evil.example' })).status, 403)
  assert.equal((await enter({ code }, { host: 'evil.example' })).status, 403)
  assert.equal((await enter({ code: 'x'.repeat(2000) })).status, 413)
  const { status, body: { token: page } } = await enter({ code })
  assert.equal(status, 200)
  for (const body of [{ code }, { code: 'nope' }, { code: null }, {}]) assert.equal((await enter(body)).status, 401)

  const as = (method: string, path: string, body?: unknown, headers = {}) => call(method, path, body, { authorization: `Bearer ${page}`, ...headers })
  const { body: task } = await call('POST', '/api/tasks', { dir: project, prompt: 'p' })
  const may: [string, string, unknown?][] = [
    ['GET', '/api/graph'], ['GET', '/api/tasks'], ['GET', `/api/tasks/${task.id}`], ['GET', `/api/tasks/${task.id}/result`], ['GET', `/api/tasks/${task.id}/work`],
    ['POST', `/api/tasks/${task.id}/stop`], ['POST', `/api/tasks/${task.id}/say`, { text: 'x' }], ['POST', `/api/tasks/${task.id}/switch`, {}], ['POST', `/api/tasks/${task.id}/undo`],
    ['GET', `/api/tasks/${task.id}/handover`], ['POST', `/api/tasks/${task.id}/accept`], ['POST', `/api/tasks/${task.id}/reject`],
    ['POST', '/api/heal', {}], ['PUT', '/api/exclude', { add: ['claude'] }], ['PUT', '/api/crews/x/exclude', { add: ['codex'] }],
    ['GET', '/api/settings'], ['GET', '/api/settings?crew=x'], ['PATCH', '/api/settings', { reserve: 5 }], ['PATCH', '/api/crews/x', { check: 'npm test' }],
    ['GET', '/api/crews/x/connections'], ['POST', '/api/tasks', { crew: 'x', prompt: 'p' }],
    ['GET', `/api/tasks/${task.id}/talk`], ['GET', `/api/tasks/${task.id}/talk?limit=5&before=9`],
  ]
  for (const [method, path, body] of may) assert.equal((await as(method, path, body)).status, 200, path)
  const mayNot: [string, string, unknown?][] = [
    ['GET', '/api/state'], ['GET', '/api/providers'], ['POST', '/api/providers', {}], ['DELETE', '/api/providers/a'], ['POST', '/api/providers/a/test', {}], ['POST', '/api/connect', {}],
    ['PUT', '/api/chains/best', { items: [] }], ['POST', '/api/agents', {}], ['DELETE', '/api/agents/x'], ['PUT', '/api/teams/default', { agents: [] }],
    ['POST', '/api/tasks', { dir: project, prompt: 'p' }], ['POST', '/api/tasks', { crew: 'x', prompt: 'p', check: 'id' }], ['POST', '/api/crews', { project, exclude: [] }], ['POST', '/api/crews', { project, advice: {} }], ['PATCH', '/api/crews/x', { project: '/' }], ['PATCH', '/api/crews/x', { exclude: [] }], ['POST', '/api/ui'],
    ['GET', '/v1/models'], ['POST', '/v1/chat/completions', { model: 'best', messages: [] }],
  ]
  for (const [method, path, body] of mayNot) assert.equal((await as(method, path, body)).status, 403, path)
  assert.equal((await as('GET', '/api/graph', undefined, { origin: 'https://evil.example' })).status, 403)
  assert.equal((await as('GET', '/api/graph', undefined, { host: 'evil.example' })).status, 403)
  assert.notEqual(await login(), page)
})

test('the page hides a past task from memory and returns it; the main token cannot', async () => {
  write({ ...base, crews: { x: { name: 'X', project } } })
  const page = { authorization: `Bearer ${await login()}` }
  const { body: task } = await call('POST', '/api/tasks', { dir: project, prompt: 'запомни меня' })
  const path = `/api/tasks/${task.id}/forget`

  assert.equal((await call('POST', path, { on: true })).status, 403, 'the main token cannot hide tasks')
  for (const body of [undefined, {}, { on: 'yes' }, { on: 1 }, { on: null }]) {
    assert.equal((await call('POST', path, body, page)).status, 400, JSON.stringify(body))
  }
  assert.equal((await call('POST', '/api/tasks/nope/forget', { on: true }, page)).status, 404)

  const hidden = await call('POST', path, { on: true }, page)
  assert.equal(hidden.status, 200)
  assert.equal(hidden.body.task.forget, true)
  assert.equal((await call('GET', `/api/tasks/${task.id}`, undefined, page)).body.task.forget, true)

  const shown = await call('POST', path, { on: false }, page)
  assert.equal(shown.status, 200)
  assert.equal(shown.body.task.forget, undefined)
  assert.equal((await call('GET', `/api/tasks/${task.id}`, undefined, page)).body.task.forget, undefined)

  const past: Task = { id: 'past-forget', title: 'Прошлая', dir: project, project, prompt: 'Прошлая', team: 'default', crew: 'x', state: 'done', createdAt: 1, updatedAt: 1 }
  store.createTask(past)
  assert.equal((await call('GET', '/api/crews/x/memory')).status, 403, 'the memory list is for the page only')
  assert.equal((await call('POST', `/api/tasks/${past.id}/forget`, { on: true }, page)).status, 200)
  const memory = await call('GET', '/api/crews/x/memory', undefined, page)
  assert.equal(memory.status, 200)
  assert.deepEqual(memory.body.deeds.find((deed: any) => deed.id === past.id), { id: 'past-forget', title: 'Прошлая', outcome: 'принято', at: 1, hidden: true })
  await call('POST', `/api/tasks/${past.id}/forget`, { on: false }, page)
  // Nothing has happened to the task, so an old failure does not ask for the owner again.
  assert.equal(store.getTask(past.id)!.updatedAt, 1)
  const returned = (await call('GET', '/api/crews/x/memory', undefined, page)).body.deeds.find((deed: any) => deed.id === past.id)
  assert.equal(returned.hidden, undefined)
})

test('keepDays changes through the API, prunes old tasks at once, and their memory can still be hidden and returned', async () => {
  write({ ...base, crews: { keep: { name: 'Хранение', project } } })
  const page = { authorization: `Bearer ${await login()}` }
  const now = Date.now(), old = now - 2 * 24 * 60 * 60 * 1000
  const root: Task = { id: 'keep-old', title: 'Старая задача', dir: project, project, prompt: 'Старая просьба', team: 'default', crew: 'keep', state: 'done', createdAt: old, updatedAt: old }
  store.createTask(root)
  store.createTask({ ...root, id: 'keep-old-1', parent: root.id, step: 'build' })
  for (const id of [root.id, 'keep-old-1']) store.addJournal(id, { at: old, leg: 1, agent: 'opus', kind: 'text', text: 'старый журнал' })
  store.addUsage({ at: old, source: 'gateway', provider: 'a', model: 'm', input: 1, output: 1, ok: true })

  for (const bad of [0, 3651, 1.5, -5, '7']) {
    assert.equal((await call('PATCH', '/api/settings', { keepDays: bad })).status, 400, String(bad))
  }
  assert.ok(store.getTask(root.id), 'a bad value prunes nothing')
  assert.deepEqual([(await call('GET', '/api/settings')).body.usual.keepDays, (await call('GET', '/api/settings')).body.range.keepDays], [30, [1, 3650]])

  const changed = await call('PATCH', '/api/settings', { keepDays: 1 })
  assert.deepEqual([changed.status, changed.body.settings.common.keepDays, changed.body.settings.usual.keepDays], [200, 1, 30])
  assert.equal(store.getTask(root.id), undefined, 'the old task is pruned at once')
  assert.equal(store.getTask('keep-old-1'), undefined, 'and its step')
  assert.deepEqual([store.journal(root.id), store.journal('keep-old-1'), store.usageSince(0)], [[], [], []])

  const list = await call('GET', '/api/crews/keep/memory', undefined, page)
  assert.equal(list.status, 200)
  assert.deepEqual(list.body.deeds.find((deed: any) => deed.id === root.id), { id: root.id, title: 'Старая задача', outcome: 'принято', at: old })

  const hidden = await call('POST', `/api/tasks/${root.id}/forget`, { on: true }, page)
  assert.deepEqual([hidden.status, hidden.body.task?.forget], [200, true])
  assert.equal((await call('GET', '/api/crews/keep/memory', undefined, page)).body.deeds.find((deed: any) => deed.id === root.id).hidden, true)

  const returned = await call('POST', `/api/tasks/${root.id}/forget`, { on: false }, page)
  assert.deepEqual([returned.status, returned.body.task?.forget], [200, undefined])
  assert.equal((await call('GET', '/api/crews/keep/memory', undefined, page)).body.deeds.find((deed: any) => deed.id === root.id).hidden, undefined)
})

test('the page: files come without a token, but only those of the page', async () => {
  const get = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${server.port}${path}`, init)
  const html = await get('/ui')
  assert.equal(html.status, 200)
  assert.match(html.headers.get('content-security-policy')!, /default-src 'self'/)
  assert.ok(!(await html.text()).includes(token))
  const script = await get('/ui/graph.js')
  assert.match(script.headers.get('content-type')!, /^text\/javascript/)
  assert.equal(script.headers.get('set-cookie'), null)
  assert.doesNotMatch(await script.text(), /^import type|^export interface/m)
  assert.match((await get('/ui/graph.css')).headers.get('content-type')!, /^text\/css/)
  for (const path of ['/ui/nope.js', '/ui/index.html', '/ui/server.js', '/ui/%2e%2e%2fsrc%2fserver.js', '/ui/..%2fsrc%2fserver.js', '/ui/a/b.js', '/ui/graph.js%00.css', '/ui/']) {
    const { status } = await call('GET', path, undefined, { authorization: '' })
    assert.equal(status, 404, path)
  }
  assert.equal((await call('GET', '/ui/../api/state', undefined, { authorization: '' })).status, 401)
  assert.equal((await get('/ui', { method: 'POST' })).status, 401)
})

test('a code for the page lives two minutes, and its token a week', () => {
  let now = 0
  const pages = new PageAccess('secret', () => now)
  const [quick, late] = [pages.issue(), pages.issue()]
  now = 119_000
  const page = pages.login(quick)!
  assert.ok(pages.knows(page))
  now = 120_000
  assert.equal(pages.login(late), undefined)
  const [until, nonce, sign] = page.split('.')
  for (const forged of ['', '.', `${until}.${nonce}`, `${Number(until) + 1}.${nonce}.${sign}`, `${until}.${nonce}.${'0'.repeat(64)}`]) assert.equal(pages.knows(forged), false, forged)
  assert.ok(new PageAccess('secret', () => now).knows(page), 'an open page outlives a restart of the daemon')
  assert.equal(new PageAccess('other', () => now).knows(page), false)
  now += 7 * 24 * 60 * 60_000
  assert.equal(pages.knows(page), false)
})

test('what agents say among themselves and the skills of the owner are for his page only', async () => {
  write({ ...base, crews: { x: { name: 'X', project } } })
  const page = { authorization: `Bearer ${await login()}` }
  const { body: task } = await call('POST', '/api/tasks', { dir: project, prompt: 'p' })
  const talk = `/api/tasks/${task.id}/talk`
  assert.deepEqual(Object.keys((await call('GET', talk, undefined, page)).body), ['rows'])
  assert.deepEqual(Object.keys((await call('GET', '/api/crews/x/skills', undefined, page)).body).sort(), ['items', 'unread'])
  for (const [method, path, body] of [['GET', talk], ['GET', '/api/crews/x/skills'], ['PUT', '/api/crews/x/skills', { skills: [] }], ['PUT', '/api/skills/a', { mark: 'work' }]] as [string, string, unknown?][])
    assert.equal((await call(method, path, body)).status, 403, `an agent holds the main token: ${path}`)
  assert.equal((await call('GET', '/api/tasks/nope/talk', undefined, page)).status, 404)
  assert.equal((await call('GET', '/api/crews/nope/skills', undefined, page)).status, 404)
  // A role of the owner: made from the page, gets skills like the others, goes away.
  const made = await call('POST', '/api/crews/x/roles', { title: 'Художник' }, page), { role } = made.body
  assert.deepEqual([made.status, made.body.settings.made], [200, [{ id: role, title: 'Художник', duty: '' }]])
  assert.deepEqual([(await call('PUT', '/api/crews/x/skills', { role, skills: [] }, page)).status, (await call('PUT', '/api/crews/x/skills', { role: 'nobody', skills: [] }, page)).status], [200, 400])
  assert.deepEqual([(await call('POST', '/api/crews/nope/roles', { title: 'Кто' }, page)).status, (await call('POST', '/api/crews/x/roles', { title: 'Художник' }, page)).status], [404, 400])
  assert.deepEqual((await call('PATCH', '/api/crews/x', { roles: { [role]: null } }, page)).body.settings.made, [])
  const unknown = await call('PUT', '/api/crews/x/skills', { skills: ['nope'] }, page)
  assert.deepEqual([unknown.status, unknown.body.error.message], [400, 'Нет умения nope'])
  assert.equal((await call('PUT', '/api/skills/nope', { mark: 'work' }, page)).status, 400)
})

test('live words reach the page and nobody else', async () => {
  const listen = async (key: string) => (await fetch(`http://127.0.0.1:${server.port}/api/events`, { headers: { authorization: `Bearer ${key}` } })).body!
  const read = async (body: ReadableStream) => {
    let seen = ''
    for await (const chunk of body) if ((seen += Buffer.from(chunk).toString()).includes('event: leg')) break
    return seen
  }
  const streams = await Promise.all([listen(await login()), listen(token)])
  live.emit('live', [{ step: 'b', voice: { kind: 'thinks', text: 'про скидку', at: 1 } }])
  store.createTask({ id: 'heard', title: '', dir: project, project, prompt: '', team: '', state: 'running', createdAt: 1, updatedAt: 1 })
  store.startLeg({ task: 'heard', agent: 'b/n', startedAt: 1 })
  const [page, agent] = await Promise.all(streams.map(read))
  assert.match(page!, /event: live\ndata: \{"at":\d+,"nodes":\[\{"step":"b","voice"/)
  assert.doesNotMatch(agent!, /event: (live|talk)/)
  for (let i = 0; i < 100 && live.listenerCount('live'); i++) await new Promise(done => setTimeout(done, 10))
  assert.deepEqual([live.listenerCount('live'), store.listenerCount('trace')], [0, 0], 'a page that has gone is forgotten')
})

test('words between crews reach the page at once in the talk of both, and a waiting one once more when it is heard', async () => {
  write({ ...base, crews: { x: { name: 'X', project }, y: { name: 'Y', project } } })
  const page = await login(), stop = new AbortController()
  const open = (key: string) => fetch(`http://127.0.0.1:${server.port}/api/events`, { headers: { authorization: `Bearer ${key}` }, signal: stop.signal })
  const [mine, agents] = await Promise.all([open(page), open(token)])
  const read = async ({ body }: Response) => {
    let seen = ''
    for await (const chunk of body!) if ((seen += Buffer.from(chunk).toString()).includes('"agent":"last"')) break
    return seen.split('\n\n')
  }
  const { id } = store.addNews({ at: Date.now(), from: 'x', to: 'y', kind: 'tells', text: 'поле sum', task: 'nx', step: 'nx-2' })
  store.giveNews(id, 'ny')
  store.startLeg({ task: 'nx-2', agent: 'last', startedAt: 1 })
  const [seen, theirs] = await Promise.all([mine, agents].map(read))
  const rows = seen!.filter(event => event.startsWith('event: talk')).map(event => JSON.parse(event.split('data: ')[1]!))
  assert.deepEqual(rows.map(({ root, row }) => [root, row.key, row.who.name, row.to.name, row.text, row.mark]),
    [['nx', `n${id}`, 'X', 'Y', 'поле sum', 'waits'], ['nx', `n${id}`, 'X', 'Y', 'поле sum', undefined], ['ny', `n${id}`, 'X', 'Y', 'поле sum', undefined]])
  assert.equal(seen!.filter(event => event.startsWith('event: graph')).length, 2)
  assert.ok(!theirs!.join().includes('поле sum'), 'an agent does not hear it here')
  stop.abort()
  for (let i = 0; i < 100 && store.listenerCount('news'); i++) await new Promise(done => setTimeout(done, 10))
  assert.equal(store.listenerCount('news'), 0)
})

test('the conversation comes to the page as it goes on, and the numbers are of the whole step', async () => {
  write({ ...base, crews: { x: { name: 'X', project } } })
  const at = Date.now(), base2 = { dir: project, project, prompt: '', team: '', crew: 'x', createdAt: at, updatedAt: at }
  store.createTask({ ...base2, id: 'told', title: 'Скидки', state: 'running' })
  store.createTask({ ...base2, id: 'told-1', parent: 'told', step: 'build', role: 'builder', who: 'Корзина', title: 'Корзина', state: 'running' })
  store.updateLeg(store.startLeg({ task: 'told-1', agent: 'opus', startedAt: at }), { endedAt: at, outcome: 'done', usage: { input: 90, output: 10 } })
  const leg = store.startLeg({ task: 'told-1', agent: 'opus', startedAt: at })
  const page = await login(), stop = new AbortController()
  const read = async (key: string) => {
    const { body } = await fetch(`http://127.0.0.1:${server.port}/api/events`, { headers: { authorization: `Bearer ${key}` }, signal: stop.signal })
    return async () => {
      let seen = ''
      for await (const chunk of body!) if ((seen += Buffer.from(chunk).toString()).includes('"the end"')) break
      return seen.split('\n\n').map(event => /^event: (\w+)\ndata: (.*)$/s.exec(event)).flatMap(found => found ? [[found[1], JSON.parse(found[2])] as [string, any]] : [])
    }
  }
  const streams = await Promise.all([read(page), read(token)])
  store.addTrace({ task: 'told-1', at, leg, kind: 'thinks', text: 'Меняю порядок' })
  store.addJournal('told-1', { at, leg, agent: 'opus', kind: 'text', text: '```json\n{"a": 1}\n```' })
  const helper = { id: 'h', name: 'Поиск мест', asked: 'Найди сумму', state: 'working' as const, since: at }
  store.putHelper('told-1', leg, helper)
  store.putHelper('told-1', leg, { ...helper, spent: { tokens: 5 } })
  store.putHelper('told-1', leg, { ...helper, state: 'done', ended: at, result: 'В total.ts' })
  const late = { id: 'k', name: 'Помощник', state: 'working' as const, since: at }
  for (const more of [{}, { name: 'Чтение' }, { name: 'Чтение', asked: 'Прочитай тесты' }, { name: 'Чтение', asked: 'Прочитай тесты', spent: { tokens: 1 } }]) store.putHelper('told-1', leg, { ...late, ...more })
  live.emit('live', [{ step: 'told-1', spent: { tokens: 7, about: true } }, { step: 'told-1', helper, spent: { tokens: 5 } }])
  store.addEvent({ at, kind: 'task', text: 'the end' })
  const [seen, agent] = await Promise.all(streams.map(next => next()))
  const talk = seen.filter(([name]) => name === 'talk').map(([, data]) => data)
  assert.deepEqual(talk.map(({ root, row }) => [root, row.who.name, row.kind, row.text]), [
    ['told', 'Корзина', 'thinks', 'Меняю порядок'], ['told', 'Корзина', 'asks', 'Найди сумму'], ['told', 'Поиск мест', 'answers', 'В total.ts'],
    ['told', 'Корзина', 'does', 'Зовёт на помощь'], ['told', 'Корзина', 'asks', 'Прочитай тесты'],
  ], 'nobody is told about while it has no name')
  assert.deepEqual(talk.slice(3).map(({ row }) => row.to.name), ['Чтение', 'Чтение'])
  assert.deepEqual(seen.find(([name]) => name === 'live')![1].nodes.map(({ spent }: any) => spent.tokens), [107, 5])
  assert.deepEqual(agent.filter(([name]) => name === 'live' || name === 'talk'), [])
  stop.abort()

  const { body: { rows } } = await call('GET', '/api/tasks/told/talk', undefined, { authorization: `Bearer ${page}` })
  for (const { row } of talk.filter(({ row }) => row.text !== 'Зовёт на помощь')) assert.deepEqual(rows.find(({ key }: any) => key === row.key), row)
  const memberIn = (graph: any) => graph.crews[0].members.find(({ role }: any) => role === 'builder')
  const [forPage, forAgent] = [await call('GET', '/api/graph', undefined, { authorization: `Bearer ${page}` }), await call('GET', '/api/graph')]
  assert.equal(memberIn(forPage.body).helpers[0].name, 'Поиск мест')
  assert.doesNotMatch(JSON.stringify(forAgent.body), /"(voice|helpers|helped|skills)"|Поиск мест|Найди сумму/)
  store.dropTask('told')
})

test('the event stream carries journal and task changes', async () => {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/events`, { headers: { authorization: `Bearer ${token}` } })
  await call('POST', '/api/tasks', { dir: project, prompt: 'следи' })
  let seen = ''
  for await (const chunk of response.body!) {
    seen += Buffer.from(chunk).toString()
    if (seen.includes('"state":"done"')) break
  }
  assert.match(seen, /event: task\n/)
  assert.match(seen, /event: journal\ndata: \{"task":"t\d+".*"text":"сделал/)
})

const cli = (args: string[], input = '', env: NodeJS.ProcessEnv = {}) => new Promise<{ code: number | null, out: string }>(done => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../src/cli.ts'), ...args], { env: { ...process.env, NO_COLOR: '1', ...env } })
  let out = ''
  child.stdout.on('data', chunk => out += chunk)
  child.stderr.on('data', chunk => out += chunk)
  child.on('close', code => done({ code, out }))
  child.stdin.end(input)
})

test('cli talks to the daemon', async () => {
  write({ ...base, port: server.port })
  const status = await cli([])
  assert.equal(status.code, 0, status.out)
  assert.match(status.out, /best \(по умолчанию\): a\/m/)

  const run = await cli(['run', 'почини', '-C', project])
  assert.equal(run.code, 0, run.out)
  assert.match(run.out, /x сделал\[2J/)
  assert.match(run.out, /готово/)

  assert.equal((await cli(['agent', 'add', 'sh', '--type', 'command', '--', 'echo', '--flag'])).code, 0)
  assert.deepEqual(getConfig().agents.sh.command, ['echo', '--flag'])
})

test('cli takes over an interactive session, by hand and from the hook', async () => {
  const claudeHome = join(home, 'claude')
  const session = (name: string) => {
    const dir = join(realpathSync(home), name)
    const folder = join(claudeHome, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir)
    mkdirSync(folder, { recursive: true })
    const line = (type: string, content: string) => JSON.stringify({ type, timestamp: '2026-01-01T00:00:00Z', message: { content } })
    writeFileSync(join(folder, `${name}.jsonl`), [line('user', 'почини сборку'), line('assistant', 'смотрю логи')].join('\n') + '\n')
    return dir
  }
  const env = { CLAUDE_CONFIG_DIR: claudeHome, BATON_TASK: undefined }
  const submitted = () => asked.filter(([name]) => name === 'submit').map(([, { dir, prompt, seed }]) => [dir, prompt, seed.map((entry: any) => entry.text)])

  const byHand = session('byhand')
  const byHook = session('byhook')
  write({ ...base, port: server.port, projects: { [byHook]: { autoTakeover: true } } })
  const taken = await cli(['take', 'claude', '-d', '-C', byHand], '', env)
  assert.equal(taken.code, 0, taken.out)
  assert.deepEqual(submitted(), [[byHand, 'почини сборку', ['почини сборку', 'смотрю логи']]])

  asked.length = 0
  const hook = (dir: string, id: string) => cli(['take', '--hook'], JSON.stringify({ cwd: dir, session_id: id, error: 'rate_limit' }), env)
  assert.equal((await hook(byHand, 'byhand')).code, 0)
  assert.deepEqual(submitted(), [], 'the project did not allow it')
  const hooked = await hook(byHook, 'byhook')
  assert.equal(hooked.code, 0, hooked.out)
  assert.deepEqual(submitted(), [[byHook, 'почини сборку', ['почини сборку', 'смотрю логи']]])
})

test('cli doctor checks the config, the daemon, agents and providers', async () => {
  const doctor = (command: string[]) => {
    write({ providers: { a: base.providers.a }, port: server.port, agents: { sh: { type: 'command', command } }, teams: { default: ['sh'] } })
    return cli(['doctor'])
  }
  const good = await doctor(['echo', 'BATON: DONE'])
  assert.equal(good.code, 0, good.out)
  assert.match(good.out, new RegExp(`демон на порту ${server.port}`))
  assert.equal((await doctor(['baton-no-such-binary'])).code, 1)
  upstreamFails = true
  assert.equal((await doctor(['echo', 'BATON: DONE'])).code, 1)
})

test('cli says how to start a stopped daemon', async () => {
  const closed = createServer()
  await new Promise<void>(done => closed.listen(0, '127.0.0.1', done))
  const { port } = closed.address() as AddressInfo
  await new Promise(done => closed.close(done))
  write({ port })
  const result = await cli(['tasks'])
  assert.equal(result.code, 1)
  assert.match(result.out, /baton up/)
})

test('registry separates owner configuration and shared agent facts', async () => {
  const owner = { authorization: 'Bearer '+await login() }
  const url = '/api/registry'
  assert.equal((await call('GET',url)).status,403)
  assert.equal((await call('POST',url,{op:'policy',level:4})).status,400)
  assert.equal((await call('POST',url,{op:'upsert',id:'hidden',name:'Private',kind:'note',private:true},owner)).status,200)
  assert.equal((await call('POST',url,{op:'get',id:'hidden'})).status,400)
  const body={op:'upsert',id:'demo',name:'Example',kind:'project'}
  assert.equal((await call('POST',url,body)).body.version,1)
  assert.equal((await call('POST',url,{...body,name:'Conflict'})).status,409)
  assert.match((await call('POST',url,{op:'context',query:'Example'})).body.context,/Example/)
  assert.equal((await call('GET',url,undefined,owner)).body.rows.length,2)
})
