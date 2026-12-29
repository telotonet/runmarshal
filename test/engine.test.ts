import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { updateConfig } from '../src/config.ts'
import { Engine } from '../src/gateway/engine.ts'
import type { RunOptions, ServedEvent } from '../src/gateway/engine.ts'
import { Health } from '../src/health.ts'
import { Store } from '../src/store.ts'
import { GatewayError } from '../src/types.ts'
import type { ChatRequest, Failure, ModelConfig, ProviderConfig } from '../src/types.ts'

type Handler = (res: ServerResponse, body: any, attempt: number) => void
interface Upstream { handler?: Handler, provider?: Partial<ProviderConfig>, spec?: Partial<ModelConfig> }

const cleanups: (() => void)[] = []
after(() => cleanups.forEach(clean => clean()))

// Every upstream is a provider "a", "b", ... with one model "m"; the chain "best" lists them in this order.
async function setup(upstreams: Upstream[], extra: object = {}) {
  const seen: Record<string, any[]> = {}
  const providers: Record<string, ProviderConfig> = {}
  for (const [position, { handler, provider, spec }] of upstreams.entries()) {
    const id = 'abc'[position]
    const bodies: any[] = seen[id] = []
    const server = createServer(async (req, res) => {
      let text = ''
      for await (const part of req) text += part
      bodies.push(JSON.parse(text))
      handler!(res, bodies.at(-1), bodies.length)
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    if (handler) cleanups.push(() => { server.closeAllConnections(); server.close() })
    else await new Promise(resolve => server.close(resolve))
    providers[id] = {
      type: 'openai', name: id.toUpperCase(), baseUrl: `http://127.0.0.1:${port}/v1`, firstByteSeconds: 1, idleSeconds: 1,
      ...provider, models: { m: { id: `${id}-model`, ...spec } },
    }
  }
  const home = mkdtempSync(join(tmpdir(), 'baton-engine-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  process.env.BATON_HOME = home
  writeFileSync(join(home, 'config.json'), JSON.stringify({ providers, chains: { best: Object.keys(providers).map(id => `${id}/m`) }, defaultChain: 'best', ...extra }))

  const store = new Store(':memory:')
  const health = new Health(store)
  const engine = new Engine(store, health)
  const run = async (request: Partial<ChatRequest> = {}, options: Partial<RunOptions> = {}) => {
    const events: ServedEvent[] = []
    let failure: Failure | undefined
    try {
      for await (const event of engine.run({ model: 'best', messages: [{ role: 'user', content: 'hi' }], ...request }, { signal: new AbortController().signal, ...options })) events.push(event)
    } catch (error) {
      assert.ok(error instanceof GatewayError, String(error))
      failure = error.failure
    }
    return {
      events, failure,
      text: events.flatMap(event => event.type === 'text' ? event.text : []).join(''),
      calls: events.flatMap(event => event.type === 'tool' ? event.call : []),
      finish: events.flatMap(event => event.type === 'finish' ? event.reason : []),
      via: events.at(-1)?.via?.provider,
    }
  }
  const log = () => store.events(100).reverse().map(({ kind, text }) => `${kind}: ${text}`)
  const usage = () => Object.fromEntries(store.usageSince(0).map(row => [row.provider, [row.requests, row.errors, row.input, row.output]]))
  return { seen, store, health, run, log, usage }
}

const chunk = (delta: object, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`
const usageChunk = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`
const say = (text: string): Handler => res => res.writeHead(200).end(chunk({ content: text }) + chunk({}, 'stop') + usageChunk + 'data: [DONE]\n\n')
const refuse = (status: number, message: string, headers = {}): Handler => res => res.writeHead(status, headers).end(JSON.stringify({ error: { message } }))
const breakAfter = (...chunks: string[]): Handler => res => {
  res.writeHead(200).write(chunks.join(''))
  setTimeout(() => res.destroy(), 30)
}
const callTool = (args: string, id = 'call_1') => chunk({ tool_calls: [{ index: 0, id, function: { name: 'write', arguments: args } }] })

test('402, then ok: the switch is silent and logged once, the empty provider is not asked again', async () => {
  const { run, seen, log, usage } = await setup([{ handler: refuse(402, 'Add $25 to use the API') }, { handler: say('hello'), spec: { name: 'Model B' } }])
  const { text, finish, via, failure } = await run()
  assert.deepEqual([text, finish, via, failure], ['hello', ['stop'], 'b', undefined])
  await run()
  assert.equal(seen.a.length, 1)
  assert.deepEqual(log(), ['down: A недоступен: закончились деньги', 'switch: A → B · Model B: закончились деньги'])
  assert.deepEqual(usage(), { a: [1, 1, 0, 0], b: [2, 0, 20, 4] })
})

test('whoever was named instead comes right after the named model, and the common queue after him', async () => {
  const { run, seen } = await setup([{ handler: say('a') }, { handler: refuse(503, 'no healthy backend') }, { handler: say('c') }])
  assert.equal((await run({ model: 'b/m' }, { instead: () => ['b/m', 'c/m', 'none/x'] })).via, 'c')
  assert.equal((await run({ model: 'b/m' })).via, 'a', 'nobody was named')
  assert.equal(seen.b.length, 1)
})

test('when only some may work here, nobody else ever sees the request', async () => {
  const { run, seen } = await setup([{ handler: refuse(429, 'weekly limit', { 'retry-after': '3600' }) }, { handler: say('b') }, { handler: say('c') }])
  const { failure, text } = await run({ model: 'a/m' }, { only: () => ['a/m'] })
  assert.deepEqual([failure?.kind, text, seen.b.length, seen.c.length], ['quota', '', 0, 0])
  assert.equal((await run({ model: 'a/m' }, { only: () => ['a/m', 'c/m'] })).via, 'c', 'another of the chosen goes on')
  assert.equal((await run({ model: 'best' }, { only: () => ['c/m'] })).via, 'c', 'also when a whole chain was asked for')
  assert.match((await run({ model: 'b/m' }, { only: () => [] })).failure!.message, /не разрешена/)
  assert.equal(seen.b.length, 0)
})

test('503, a refused connection and a silent server all give way to the next model', async () => {
  const failing: [string, Upstream][] = [
    ['overloaded', { handler: refuse(503, 'no healthy backend') }],
    ['network', {}],
    ['timeout', { handler: () => {}, provider: { firstByteSeconds: 0.1 } }],
  ]
  for (const [kind, upstream] of failing) {
    const { run, store } = await setup([upstream, { handler: say('ok') }])
    assert.deepEqual([(await run()).text, store.getHealth('model:a/m')?.kind, store.getHealth('provider:a')?.state], ['ok', kind, undefined])
  }
})

test('a break in the text: the next model continues it and its repetition is cut', async () => {
  const start = 'The quick brown fox jumps over'
  const { run, seen, log } = await setup([{ handler: breakAfter(chunk({ content: start })) }, { handler: say('fox jumps over the lazy dog') }])
  const { text, finish } = await run()
  assert.deepEqual([text, finish], [`${start} the lazy dog`, ['stop']])
  const { messages } = seen.b[0]
  assert.deepEqual(messages.map((message: any) => message.role), ['user', 'assistant', 'user'])
  assert.equal(messages[1].content, start)
  assert.deepEqual(log(), ['switch: A → B · m: обрыв связи'])
})

test('a repetition longer than the compared fragment is cut too, wherever it starts', async () => {
  const words = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ')
  for (const from of [words.length - 400, 0]) {
    const pieces = `${words.slice(from)} end`.match(/.{1,20}/g)!.map(content => chunk({ content }))
    const { run } = await setup([{ handler: breakAfter(chunk({ content: words })) }, { handler: res => res.end(pieces.join('') + chunk({}, 'stop')) }])
    assert.equal((await run()).text, `${words} end`)
  }
})

test('an accidental short coincidence at the seam is kept', async () => {
  const { run } = await setup([{ handler: breakAfter(chunk({ content: 'I would like to say hel' })) }, { handler: say('lo') }])
  assert.equal((await run()).text, 'I would like to say hello')
})

test('the only model continues its own answer at once, but not forever', async () => {
  const once = await setup([{ handler: (res, body, attempt) => (attempt === 1 ? breakAfter(chunk({ content: 'one, two, ' })) : say('three'))(res, body, attempt) }])
  const startedAt = Date.now()
  assert.equal((await once.run()).text, 'one, two, three')
  assert.ok(Date.now() - startedAt < 1000)
  assert.deepEqual([once.log(), once.store.getHealth('model:a/m')?.state], [[], 'ok'])

  const controller = new AbortController()
  const forever = await setup([{ handler: (res, body, attempt) => breakAfter(chunk({ content: `${attempt} `.repeat(150) }))(res, body, attempt) }])
  setTimeout(() => controller.abort(), 600)
  await forever.run({}, { signal: controller.signal })
  assert.equal(forever.seen.a.length, 3)
})

test('a break in tool arguments: the client sees one intact call from the second model', async () => {
  const { run } = await setup([
    { handler: breakAfter(callTool('{"path":"a.txt","text":"unfin')) },
    { handler: res => res.end(callTool('{"path":"a.txt"}', 'call_2') + chunk({}, 'tool_calls')) },
  ])
  const { calls, finish } = await run()
  assert.deepEqual([calls, finish], [[{ id: 'call_2', name: 'write', args: '{"path":"a.txt"}' }], ['tool_calls']])
})

test('a break after a complete tool call ends the turn with that call', async () => {
  const second = chunk({ tool_calls: [{ index: 1, id: 'call_2', function: { name: 'write', arguments: '{"pa' } }] })
  const { run, seen, usage } = await setup([{ handler: breakAfter(callTool('{}'), second) }, { handler: say('no') }])
  const { calls, finish } = await run()
  assert.deepEqual([calls.length, finish, seen.b.length, usage().a[1]], [1, ['tool_calls'], 0, 1])
})

test('structured output is never glued together from two models', async () => {
  const { run, seen } = await setup([{ handler: breakAfter(chunk({ content: '{"a":' })) }, { handler: say('{"a":1}') }])
  assert.equal((await run({ jsonSchema: 'object' })).text, '{"a":1}')
  assert.equal(seen.b[0].messages.length, 1)
})

test('429 with a short retry-after and a single model: wait and succeed', async () => {
  const { run, seen, log } = await setup([{ handler: (res, body, attempt) => (attempt === 1 ? refuse(429, 'Rate limit exceeded', { 'retry-after': '1' }) : say('ok'))(res, body, attempt) }])
  assert.deepEqual([(await run()).text, seen.a.length, log()], ['ok', 2, []])
})

test('everything is down: the error names the nearest reset', async () => {
  const { run, seen } = await setup([
    { handler: refuse(402, 'You have exceeded your monthly quota', { 'retry-after': '7200' }) },
    { handler: refuse(429, 'Rate limit exceeded', { 'retry-after': '600' }) },
  ])
  const first = (await run()).failure!
  assert.equal(first.kind, 'rate')
  assert.ok(Math.abs(first.resetAt! - Date.now() - 602_000) < 5000)
  assert.match(first.message, /^Все модели недоступны\. Раньше всех вернётся B · m, .+: слишком частые запросы/)
  assert.equal((await run()).failure?.kind, 'rate')
  assert.deepEqual([seen.a.length, seen.b.length], [1, 1])
})

test('requests that the model rejects move on without a pause; when all reject, the first reason is returned', async () => {
  const { run, store, seen, log } = await setup([{ handler: refuse(400, 'messages.1 is malformed') }, { handler: refuse(400, 'top_k is unknown') }])
  const { failure } = await run()
  assert.deepEqual([failure?.kind, failure?.message], ['request', 'messages.1 is malformed'])
  await run()
  assert.deepEqual([store.health(), seen.a.length], [[], 2])
  assert.deepEqual(log(), ['switch: A → B · m: запрос не принят'])
})

test('a conversation too long for the live models is reported as such: the client can compact it', async () => {
  const parked = await setup([
    { handler: refuse(402, 'You have exceeded your monthly quota', { 'retry-after': '259200' }) },
    { handler: refuse(400, 'maximum context length is 10 tokens') },
  ])
  assert.equal((await parked.run()).failure?.kind, 'context')
  const mixed = await setup([{ handler: refuse(400, 'messages.1 is malformed') }, { handler: refuse(400, 'maximum context length is 10 tokens') }])
  assert.equal((await mixed.run()).failure?.kind, 'context')
})

test('a request over the allowance of a minute goes to another model at once, and the client is not told to compact', async () => {
  const large = refuse(413, 'Request too large for model `m` on tokens per minute (TPM): Limit 8000, Requested 18119')
  const { run, seen, health } = await setup([{ handler: large }, { handler: say('ok') }])
  assert.equal((await run()).text, 'ok')
  assert.deepEqual([seen.a.length, health.rows().filter(({ state }) => state === 'down')], [1, []], 'nobody has to rest')
  health.fail('model:b/m', { kind: 'quota', message: 'лимит', scope: 'model' })
  assert.notEqual((await run()).failure?.kind, 'context')
})

test('a key without access to one model still serves another, a bad key parks the provider', async () => {
  for (const [message, calls, text] of [['key not allowed to access model', 2, 'ok'], ['Invalid proxy server token passed', 1, '']] as const) {
    const { run, seen, store } = await setup([{ handler: (res, body, attempt) => (body.model === 'bad' ? refuse(401, message) : say('ok'))(res, body, attempt) }])
    const file = join(process.env.BATON_HOME!, 'config.json')
    const config = JSON.parse(readFileSync(file, 'utf8'))
    config.providers.a.models = { bad: { id: 'bad' }, good: { id: 'good' } }
    config.chains.best = ['a/bad', 'a/good']
    writeFileSync(file, JSON.stringify(config))
    assert.equal((await run()).text, text, message)
    assert.deepEqual([seen.a.length, store.getHealth('provider:a')?.state === 'down'], [calls, !text], message)
  }
})

test('models that are too small or cannot see images are the last resort', async () => {
  const small = await setup([{ handler: say('small'), spec: { context: 1000 } }, { handler: say('big'), spec: { context: 100_000 } }])
  assert.equal((await small.run()).text, 'small')
  assert.equal((await small.run({ messages: [{ role: 'user', content: 'x'.repeat(4000) }] })).text, 'big')
  assert.equal((await small.run({ maxTokens: 950 })).text, 'big')
  assert.deepEqual(small.log(), [])
  const alone = await setup([{ handler: say('small'), spec: { context: 1000 } }])
  assert.equal((await alone.run({ messages: [{ role: 'user', content: 'x'.repeat(4000) }] })).text, 'small')

  const picture: ChatRequest['messages'] = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]
  const blind = await setup([{ handler: say('blind') }, { handler: say('seeing'), spec: { images: true } }])
  assert.equal((await blind.run({ messages: picture })).text, 'seeing')
  // Pictures go to a model of unknown sight too, so they take their place there.
  const tight = await setup([{ handler: say('tight'), spec: { context: 1500 } }, { handler: say('big'), spec: { context: 100_000 } }])
  assert.equal((await tight.run({ messages: picture })).text, 'big')
})

test('an empty answer is tried once more elsewhere and then returned', async () => {
  const nothing: Handler = res => res.end(chunk({ reasoning: 'hm' }) + chunk({}, 'stop'))
  const helped = await setup([{ handler: nothing }, { handler: say('ok') }])
  assert.equal((await helped.run()).text, 'ok')
  assert.deepEqual(helped.log(), ['switch: A → B · m: пустой ответ'])
  const both = await setup([{ handler: nothing }, { handler: nothing }, { handler: say('no') }])
  const { finish, failure } = await both.run()
  assert.deepEqual([finish, failure, both.seen.c.length, both.store.getHealth('model:a/m')], [['stop'], undefined, 0, undefined])
  const alone = await setup([{ handler: nothing }])
  assert.deepEqual([(await alone.run()).finish, alone.seen.a.length], [['stop'], 2])
})

test('the only live model is asked again after an empty answer', async () => {
  const { run, store } = await setup([
    { handler: (res, body, attempt) => (attempt === 1 ? say('') : say('real'))(res, body, attempt) },
    { handler: say('no') },
  ])
  store.putHealth({ key: 'model:b/m', state: 'down', kind: 'rate', until: Date.now() + 40_000, exact: true, strikes: 1, since: Date.now() })
  assert.equal((await run()).text, 'real')
})

test('a break after an empty answer is reported as a break', async () => {
  const { run, seen } = await setup([{ handler: (res, body, attempt) => (attempt === 1 ? say('') : breakAfter(chunk({ content: 'one, two, ' })))(res, body, attempt) }])
  const { text, failure } = await run()
  assert.deepEqual([text, failure?.kind, seen.a.length], ['one, two, ', 'network', 4])
})

test('an empty answer never ends a text that another model has begun', async () => {
  const controller = new AbortController()
  const { run } = await setup([{ handler: say('') }, { handler: (res, body, attempt) => {
    breakAfter(chunk({ content: 'one, two, ' }))(res, body, attempt)
    // After the third break the engine waits for the pause to end.
    if (attempt === 3) setTimeout(() => controller.abort(), 300)
  } }])
  const { text, finish } = await run({}, { signal: controller.signal })
  assert.match(text, /^one, two, /)
  assert.deepEqual(finish, [])
})

test('the client gets the usage of the answer it received, the statistics count every attempt', async () => {
  const { run, usage } = await setup([{ handler: say('') }, { handler: say('ok') }])
  const { events } = await run()
  assert.deepEqual(events.flatMap(event => event.type === 'usage' ? event.usage : []), [{ input: 10, output: 2 }])
  assert.deepEqual(usage(), { a: [1, 1, 10, 2], b: [1, 0, 10, 2] })
})

test('a client abort is quiet: no error, no pause, no other model, upstream closed', async () => {
  const closed = Promise.withResolvers<void>()
  const { run, store, seen, log } = await setup([{ handler: res => {
    res.on('close', closed.resolve)
    res.writeHead(200).write(chunk({ content: 'a' }))
  } }, { handler: say('b') }])
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 100)
  const { text, failure, finish } = await run({}, { signal: controller.signal })
  await closed.promise
  assert.deepEqual([text, failure, finish, store.health(), seen.b.length, log()], ['a', undefined, [], [], 0, []])
})

test('an abort while waiting for a limit ends at once', async () => {
  const { run } = await setup([{ handler: refuse(429, 'Rate limit exceeded', { 'retry-after': '20' }) }])
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 100)
  const startedAt = Date.now()
  assert.equal((await run({}, { signal: controller.signal })).failure, undefined)
  assert.ok(Date.now() - startedAt < 1000)
})

test('a provider that works again is reported', async () => {
  const { run, store, log } = await setup([{ handler: say('ok') }])
  store.putHealth({ key: 'provider:a', state: 'down', kind: 'billing', until: Date.now() - 1, exact: false, strikes: 1, since: Date.now() - 1000 })
  await run()
  assert.deepEqual([log(), store.getHealth('provider:a')?.state], [['up: A снова работает'], 'ok'])
})

test('an old success does not erase a failure that came after its start', async () => {
  let fail = () => {}
  const { run, store, health } = await setup([{ handler: (res, body, attempt) => { fail(); say('ok')(res, body, attempt) } }])
  store.putHealth({ key: 'provider:a', state: 'down', kind: 'billing', until: Date.now() - 1, exact: false, strikes: 1, since: Date.now() - 1000 })
  // The clock of the failure is ahead, so that both never fall into the same millisecond.
  const later = new Health(store, () => Date.now() + 1000)
  fail = () => later.fail('provider:a', { kind: 'quota', message: 'week', scope: 'provider', resetAt: Date.now() + 400_000_000 })
  await run()
  assert.equal(health.available(['provider:a']), false)
})

test('an unknown model and a forbidden one are explained', async () => {
  const { run } = await setup([{ handler: say('ok') }])
  assert.deepEqual([(await run({ model: 'nope' })).failure?.kind, (await run({}, { policy: () => ({ allow: [], exclude: [], rules: [] }) })).failure?.kind], ['model', 'request'])
})

test('the common ban works without any policy, the fallback chain and a direct name included', async () => {
  const { run, seen } = await setup([{ handler: say('a') }, { handler: say('b') }], { exclude: ['provider:a'] })
  assert.deepEqual([(await run()).via, (await run({ model: 'a/m' })).via, seen.a.length], ['b', 'b', 0])
})

test('a banned model does not replace the one that failed', async () => {
  const { run, seen } = await setup([{ handler: refuse(402, 'no money') }, { handler: say('no') }], { exclude: ['model:b-model'] })
  assert.equal((await run()).failure?.kind, 'billing')
  assert.equal(seen.b.length, 0)
})

test('a ban that comes during a request keeps it from falling back to the forbidden one', async () => {
  let ban = () => {}
  const { run, seen } = await setup([{ handler: (res, body, attempt) => { ban(); refuse(402, 'no money')(res, body, attempt) } }, { handler: say('no') }])
  ban = () => updateConfig(raw => { raw.exclude = ['provider:b'] })
  assert.equal((await run()).failure?.kind, 'billing')
  assert.equal(seen.b.length, 0)
  updateConfig(raw => { raw.exclude = [] })
  ban = () => updateConfig(raw => { raw.exclude = ['provider:a', 'provider:b'] })
  const again = await setup([{ handler: (res, body, attempt) => { ban(); refuse(402, 'no money')(res, body, attempt) } }])
  assert.match((await again.run()).failure!.message, /Запрещено/)
})

test('a named project brings its own bans, and the refusal lists them', async () => {
  const { run, seen } = await setup([{ handler: say('a') }], { projects: { '/p': { exclude: ['provider:a'] } } })
  assert.equal((await run()).via, 'a')
  const { failure } = await run({}, { project: '/p/inner' })
  assert.deepEqual([failure?.kind, failure?.message, seen.a.length], ['request', 'Здесь не разрешена ни одна модель из «best». Запрещено: A', 1])
  assert.equal((await run({ model: 'nope' }, { project: '/p' })).failure?.kind, 'model')
})
