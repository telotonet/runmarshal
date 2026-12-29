import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, mock, test } from 'node:test'
import { callUpstream } from '../src/gateway/upstream.ts'
import { GatewayError } from '../src/types.ts'
import type { Candidate, ChatEvent, ChatRequest, Failure, ModelConfig, ProviderConfig } from '../src/types.ts'

interface Seen { url: string, headers: IncomingHttpHeaders, body: any }
type Handler = (res: ServerResponse, body: any, attempt: number) => void

const servers: ReturnType<typeof createServer>[] = []
after(() => servers.forEach(server => { server.closeAllConnections(); server.close() }))

async function fake(handler: Handler, provider: Partial<ProviderConfig> = {}, spec: Partial<ModelConfig> = {}) {
  const seen: Seen[] = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const part of req) text += part
    seen.push({ url: req.url!, headers: req.headers, body: JSON.parse(text) })
    handler(res, seen.at(-1)!.body, seen.length)
  }).listen(0, '127.0.0.1')
  servers.push(server)
  await once(server, 'listening')
  const config: ProviderConfig = {
    type: 'openai', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, models: {}, firstByteSeconds: 2, idleSeconds: 2, ...provider,
  }
  const candidate: Candidate = { provider: 'p', model: 'm', config, spec: { id: 'model-id', ...spec } }
  return { seen, candidate }
}

const hello: ChatRequest = { model: 'm', messages: [{ role: 'user', content: 'hi' }] }

async function collect(candidate: Candidate, request: ChatRequest = hello, signal = new AbortController().signal) {
  const events: ChatEvent[] = []
  let failure: Failure | undefined
  try {
    for await (const event of callUpstream(candidate, request, signal)) events.push(event)
  } catch (error) {
    assert.ok(error instanceof GatewayError, String(error))
    failure = error.failure
  }
  return {
    events, failure,
    text: events.flatMap(event => event.type === 'text' ? event.text : []).join(''),
    calls: events.flatMap(event => event.type === 'tool' ? event.call : []),
    finish: events.flatMap(event => event.type === 'finish' ? event.reason : [])[0],
  }
}

const sse = (chunks: unknown[], done = true) => chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '')
const delta = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }], usage: null })
const tool = (part: object) => delta({ tool_calls: [part] })
const streaming = (body: string): Handler => res => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(body)

const openaiCase = async (chunks: unknown[], done = true, request = hello) => collect((await fake(streaming(sse(chunks, done)))).candidate, request)

// ---------- failures ----------

test('real provider errors become the expected failures', async () => {
  const fixtures = JSON.parse(readFileSync(new URL('./fixtures/http.json', import.meta.url), 'utf8'))
  for (const { from, status, headers, body, expect } of fixtures) {
    const { candidate } = await fake(res => res.writeHead(status, headers).end(body))
    const { failure, events } = await collect(candidate)
    assert.deepEqual([failure?.kind, failure?.scope, events.length], [expect.kind, expect.scope, 0], from)
  }
})

test('an error inside a 200 answer is a failure, streamed or not', async () => {
  const error = { error: { message: 'Overloaded', type: 'overloaded_error' } }
  assert.equal((await openaiCase([delta({ content: 'a' }), error])).failure?.kind, 'overloaded')
  const answers: [string, string][] = [
    [JSON.stringify({ error: { message: 'Rate limit exceeded', code: 429 } }), 'rate'],
    [JSON.stringify({ code: 402, message: 'Insufficient balance' }), 'billing'],
    ['event: error\ndata: {"message":"Insufficient balance"}\n\n', 'billing'],
    ['<html><body>Welcome</body></html>', 'unknown'],
    ['', 'network'],
  ]
  for (const [body, kind] of answers) {
    const { failure } = await collect((await fake(res => res.writeHead(200).end(body))).candidate)
    assert.equal(failure?.kind, kind, body)
  }
})

test('a stream without a finish reason is broken, with one it is complete', async () => {
  const cut = await openaiCase([delta({ content: 'half' })], false)
  assert.deepEqual([cut.text, cut.failure?.kind, cut.finish], ['half', 'network', undefined])
  assert.equal((await openaiCase([delta({ content: 'half' })])).failure?.kind, 'network')

  const reset = await fake(res => {
    res.writeHead(200).write(sse([delta({ content: 'all' }, 'stop')], false))
    setTimeout(() => res.destroy(), 20)
  })
  const complete = await collect(reset.candidate)
  assert.deepEqual([complete.text, complete.finish, complete.failure], ['all', 'stop', undefined])
})

test('silence is a timeout: before the first byte and in the middle, but a slow reader is not', async () => {
  const silent = await fake(() => {}, { firstByteSeconds: 0.1 })
  assert.equal((await collect(silent.candidate)).failure?.kind, 'timeout')
  const headersOnly = await fake(res => res.writeHead(200).flushHeaders(), { firstByteSeconds: 0.1 })
  assert.equal((await collect(headersOnly.candidate)).failure?.kind, 'timeout')
  const stalled = await fake(res => { res.writeHead(200).write(sse([delta({ content: 'a' })], false)) }, { idleSeconds: 0.1 })
  const { text, failure } = await collect(stalled.candidate)
  assert.deepEqual([text, failure?.kind, failure?.scope], ['a', 'timeout', 'model'])

  const quick = await fake(streaming(sse([delta({ content: 'a' }), delta({ content: 'b' }, 'stop')])), { firstByteSeconds: 0.1, idleSeconds: 0.1 })
  let seen = ''
  for await (const event of callUpstream(quick.candidate, hello, new AbortController().signal)) {
    if (event.type === 'text') seen += event.text
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  assert.equal(seen, 'ab')
})

// The clock moves only when the client reads: every read brings one keep-alive `stepMs` later.
async function drip(first: string, keepAlive: string, stepMs: number) {
  const encoder = new TextEncoder()
  const startedAt = Date.now()
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startedAt })
  mock.method(globalThis, 'fetch', async (_url: string, { signal }: RequestInit) => new Response(new ReadableStream({
    start(controller) {
      signal!.addEventListener('abort', () => controller.error(signal!.reason))
      if (first) controller.enqueue(encoder.encode(first))
    },
    pull(controller) {
      mock.timers.tick(stepMs)
      if (signal!.aborted) return
      if (Date.now() - startedAt > 3_600_000) controller.close()
      else controller.enqueue(encoder.encode(keepAlive))
    },
  }, { highWaterMark: 0 })))
  try {
    const config: ProviderConfig = { type: 'openai', baseUrl: 'http://fake', models: {} }
    const result = await collect({ provider: 'p', model: 'm', config, spec: { id: 'm' } })
    return { ...result, tookMs: Date.now() - startedAt }
  } finally {
    mock.restoreAll()
    mock.timers.reset()
  }
}

test('keep-alives without data prolong the wait only up to five minutes', async () => {
  for (const keepAlive of [': PROCESSING\n\n', 'event: ping\ndata: {"type":"ping"}\n\n']) {
    const { failure, tookMs } = await drip('', keepAlive, 10_000)
    assert.deepEqual([failure?.kind, failure?.message, tookMs], ['timeout', 'Сервис молчал 300 с', 300_000])
  }
})

test('data that follows a keep-alive is still data', async () => {
  const { failure, tookMs } = await drip('', `event: ping\n\n${sse([delta({ content: 'x' })], false)}`, 10_000)
  assert.deepEqual([failure?.kind, tookMs > 3_600_000], ['network', true])
})

test('keep-alives after the finish reason do not delay a complete answer', async () => {
  const { text, finish, tookMs } = await drip(sse([delta({ content: 'all' }, 'stop')], false), ': ping\n\n', 1000)
  assert.deepEqual([text, finish, tookMs], ['all', 'stop', 3000])
})

test('a missing key and an unreachable server', async () => {
  const { candidate, seen } = await fake(() => {}, { key: 'env:BATON_TEST_MISSING_KEY' })
  const { failure } = await collect(candidate)
  assert.deepEqual([failure?.kind, seen.length], ['auth', 0])
  assert.ok(failure!.resetAt! <= Date.now() + 10_000, 'the key file may be back in a moment')
  const nowhere = { ...candidate, config: { ...candidate.config, key: undefined, baseUrl: 'http://127.0.0.1:1' } }
  assert.equal((await collect(nowhere)).failure?.kind, 'network')
})

test('abort closes the upstream connection', async () => {
  const closed = Promise.withResolvers<void>()
  const { candidate } = await fake(res => {
    res.on('close', closed.resolve)
    res.writeHead(200).write(sse([delta({ content: 'a' })], false))
  })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 50)
  assert.equal((await collect(candidate, hello, controller.signal)).failure?.scope, 'none')
  await closed.promise
})

// ---------- OpenAI answers ----------

test('tool calls are assembled whatever the server leaves out', async () => {
  const a = { name: 'read', arguments: '' }
  const variants: Record<string, object[]> = {
    standard: [{ index: 0, id: 'x', function: a }, { index: 0, function: { arguments: '{"p":' } }, { index: 0, function: { arguments: '1}' } },
      { index: 1, id: 'y', function: { name: 'ls' } }, { index: 1, function: { arguments: '{}' } }],
    'no index': [{ id: 'x', function: a }, { function: { arguments: '{"p":' } }, { function: { arguments: '1}' } }, { id: 'y', function: { name: 'ls', arguments: '{}' } }],
    'no id': [{ index: 0, function: a }, { index: 0, function: { arguments: '{"p":1}' } }, { index: 1, function: { name: 'ls', arguments: '{}' } }],
    'neither, same name twice': [{ function: { name: 'read', arguments: '{"p":1}' } }, { function: { name: 'read', arguments: '{}' } }],
    'index 0 for all': [{ index: 0, id: 'x', function: { name: 'read', arguments: '{"p":1}' } }, { index: 0, id: 'y', function: { name: 'ls', arguments: '{}' } }],
    'name repeated': [{ index: 0, id: 'x', function: { name: 'read', arguments: '{"p"' } }, { index: 0, id: 'x', function: { name: 'read', arguments: ':1}' } }, { index: 1, id: 'y', function: { name: 'ls' } }],
    'object arguments, equal ids': [{ index: 0, id: 'x', function: { name: 'read', arguments: { p: 1 } } }, { index: 1, id: 'x', function: { name: 'ls' } }],
  }
  for (const [name, parts] of Object.entries(variants)) {
    const { calls, finish, failure } = await openaiCase([...parts.map(tool), delta({}, 'stop')])
    assert.equal(failure, undefined, name)
    assert.deepEqual(calls.map(call => JSON.parse(call.args)), [{ p: 1 }, {}], name)
    assert.ok(calls[0].id && calls[1].id && calls[0].id !== calls[1].id, name)
    assert.equal(finish, 'tool_calls', name)
  }
})

test('damaged tool arguments never reach the client', async () => {
  const damaged = tool({ index: 0, id: 'x', function: { name: 'write', arguments: '{"text":"abc' } })
  const normal = await openaiCase([damaged, delta({}, 'tool_calls')])
  assert.deepEqual([normal.calls, normal.failure?.kind], [[], 'network'])
  const limited = await openaiCase([damaged, delta({}, 'length')])
  assert.deepEqual([limited.calls, limited.finish, limited.failure], [[], 'length', undefined])
})

test('reasoning, usage, split UTF-8 and a missing final blank line', async () => {
  const body = Buffer.from([
    ': keep-alive', '',
    ...[delta({ role: 'assistant', content: '', reasoning_content: null, reasoning: 'думаю' }), delta({ reasoning_content: ' ещё', reasoning: ' ещё' }),
      delta({ content: 'Привет' }), delta({}, 'stop')].flatMap(chunk => [`data: ${JSON.stringify(chunk)}`, '']),
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } })}`,
  ].join('\r\n'))
  const { candidate } = await fake(async res => {
    res.writeHead(200)
    for (let at = 0; at < body.length; at += 97) {
      res.write(body.subarray(at, at + 97))
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    res.end()
  })
  const { events } = await collect(candidate)
  assert.deepEqual(events, [
    { type: 'reasoning', text: 'думаю' }, { type: 'reasoning', text: ' ещё' }, { type: 'text', text: 'Привет' },
    { type: 'usage', usage: { input: 10, output: 3, cached: 4 } }, { type: 'finish', reason: 'stop' },
  ])
})

test('a plain JSON answer to a stream request works', async () => {
  const answer = { choices: [{ message: { content: 'hi', tool_calls: [{ id: 'x', function: { name: 'ls', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
  const { candidate } = await fake(res => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer, null, 2)))
  const { text, calls, finish } = await collect(candidate)
  assert.deepEqual([text, calls, finish], ['hi', [{ id: 'x', name: 'ls', args: '{}' }], 'tool_calls'])
})

// ---------- OpenAI requests ----------

test('a rejected optional parameter is dropped and the request repeated once', async () => {
  const picky: Handler = (res, body) => {
    const refuse = (message: string) => res.writeHead(400).end(JSON.stringify({ error: { message } }))
    if (body.reasoning_effort) return refuse("Unsupported parameter: 'reasoning_effort'")
    if (body.max_tokens) return refuse("'max_tokens' is not supported, use 'max_completion_tokens' instead")
    streaming(sse([delta({ content: 'ok' }, 'stop')]))(res, body, 0)
  }
  const { candidate, seen } = await fake(picky, {}, { output: 100 })
  assert.equal((await collect(candidate, { ...hello, effort: 'high', temperature: 0 })).text, 'ok')
  assert.deepEqual([seen.length, seen[1].body.reasoning_effort, seen[1].body.temperature], [2, undefined, 0])
  assert.equal((await collect(candidate, { ...hello, maxTokens: 500 })).text, 'ok')
  assert.deepEqual([seen[2].body.max_tokens, seen[3].body.max_completion_tokens], [100, 100])
  assert.equal((await collect(candidate, { ...hello, effort: 'high', maxTokens: 500 })).failure?.kind, 'request')
  assert.equal(seen.length, 6)
})

test('a rejected JSON schema stays in the request as an instruction', async () => {
  const jsonSchema = { name: 'title', schema: { type: 'object', required: ['title'] } }
  const picky = (message: string, answer: string): Handler => (res, _body, attempt) =>
    attempt === 1 ? res.writeHead(400).end(JSON.stringify({ error: { message } })) : streaming(answer)(res, _body, attempt)
  const openai = await fake(picky('This response_format type is unavailable now', sse([delta({ content: '{}' }, 'stop')])))
  await collect(openai.candidate, { ...hello, jsonSchema })
  const { response_format, messages } = openai.seen[1].body
  assert.deepEqual([response_format, messages.map((message: any) => message.role)], [undefined, ['system', 'user']])
  assert.ok(messages[0].content.includes(JSON.stringify(jsonSchema.schema)))

  const format = { type: 'json_schema', schema: jsonSchema.schema }
  const cases: [string, object | undefined, boolean][] = [
    ['This model does not support the effort parameter.', { format }, false],
    ['output_config.format: Extra inputs are not permitted', { effort: 'high' }, true],
    ['output_config: Extra inputs are not permitted', undefined, true],
  ]
  for (const [message, output, written] of cases) {
    const { candidate, seen } = await fake(picky(message, named([start, ...stop('end_turn')])), { type: 'anthropic' })
    await collect(candidate, { ...hello, jsonSchema, effort: 'high' })
    assert.deepEqual([seen[1].body.output_config, seen[1].body.system !== undefined], [output, written], message)
  }
})

const image = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } }
const history: ChatRequest = {
  model: 'm',
  tools: [{ name: 'read', description: 'reads', parameters: { type: 'object', properties: {} } }, { name: 'ls', parameters: {} }],
  toolChoice: 'required',
  messages: [
    { role: 'system', content: 'be good' },
    { role: 'user', content: [{ type: 'text', text: 'look' }, image] },
    { role: 'assistant', content: '', reasoning: 'hm', toolCalls: [{ id: 'f.read:0', name: 'read', args: '{"p":1}' }, { id: 'lost', name: 'ls', args: '' }] },
    { role: 'user', content: 'hurry' },
    { role: 'tool', toolCallId: 'f.read:0', content: [{ type: 'text', text: 'data' }, image] },
    { role: 'assistant', content: '' },
    { role: 'assistant', content: 'again', toolCalls: [{ id: 'f.read:0', name: 'read', args: '{}' }] },
    { role: 'tool', toolCallId: 'f.read:0', content: 'second' },
  ],
}

test('OpenAI history: results follow their calls, images and reasoning only where supported', async () => {
  const ok = streaming(sse([delta({ content: 'ok' }, 'stop')]))
  const blind = await fake(ok, {}, { images: false })
  await collect(blind.candidate, history)
  const { messages, tool_choice, tools } = blind.seen[0].body
  assert.deepEqual(messages.map((message: any) => message.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user', 'assistant', 'tool'])
  assert.equal(messages[1].content, 'look\n[image omitted: this model cannot see images]')
  assert.deepEqual([messages[2].content, messages[2].reasoning_content, messages[2].tool_calls[1].function.arguments], [null, undefined, '{}'])
  assert.deepEqual([messages[4].tool_call_id, messages[4].content], ['lost', '(no result)'])
  assert.equal(messages[6].tool_calls[0].id, messages[7].tool_call_id)
  assert.notEqual(messages[6].tool_calls[0].id, messages[2].tool_calls[0].id)
  assert.deepEqual([tool_choice, tools.length], ['required', 2])

  const seeing = await fake(ok, {}, { images: true, reasoningField: 'reasoning_content' })
  await collect(seeing.candidate, history)
  const full = seeing.seen[0].body.messages
  assert.equal(full[2].reasoning_content, 'hm')
  assert.deepEqual([full[3].content, full[5].role, full[5].content[1]], ['data', 'user', image])
})

test('a model of unknown sight gets the pictures, and only its refusal removes them', async () => {
  const request: ChatRequest = { model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, image] }] }
  const handler: Handler = (res, body, attempt) => typeof body.messages[0].content === 'string'
    ? streaming(sse([delta({ content: 'ok' }, 'stop')]))(res, body, attempt)
    : res.writeHead(404).end('{"error":{"message":"No endpoints found that support image input"}}')
  const unknown = await fake(handler)
  assert.equal((await collect(unknown.candidate, request)).text, 'ok')
  assert.deepEqual(unknown.seen.map(({ body }) => body.messages[0].content), [request.messages[0].content, 'look\n[image omitted: this model cannot see images]'])
  const seeing = await fake(handler, {}, { images: true })
  assert.deepEqual([(await collect(seeing.candidate, request)).failure?.kind, seeing.seen.length], ['request', 1])
})

test('OpenAI history: one system message at the beginning, a tool call without reasoning gets a placeholder', async () => {
  const { candidate, seen } = await fake(streaming(sse([delta({ content: 'ok' }, 'stop')])), {}, { reasoningField: 'reasoning_content' })
  await collect(candidate, { model: 'm', messages: [
    { role: 'system', content: 'one' }, { role: 'system', content: [{ type: 'text', text: 'two' }] }, { role: 'user', content: 'go' },
    { role: 'assistant', content: 'plain' }, { role: 'system', content: 'three' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'x', name: 'ls', args: '{}' }] }, { role: 'tool', toolCallId: 'x', content: 'r' },
  ] })
  const { messages } = seen[0].body
  assert.deepEqual(messages.map((message: any) => message.role), ['system', 'user', 'assistant', 'assistant', 'tool'])
  assert.equal(messages[0].content, 'one\n\ntwo\n\nthree')
  assert.equal(messages[2].reasoning_content, undefined)
  assert.ok(messages[3].reasoning_content)
})

test('configured headers replace ours, whatever the letter case', async () => {
  process.env.BATON_TEST_KEY = 'test-value'
  const ok = streaming(sse([delta({ content: 'ok' }, 'stop')]))
  const plain = await fake(ok, { key: 'env:BATON_TEST_KEY' })
  await collect(plain.candidate)
  assert.deepEqual([plain.seen[0].url, plain.seen[0].headers.authorization], ['/chat/completions', 'Bearer test-value'])
  const custom = await fake(ok, { key: 'env:BATON_TEST_KEY', headers: { Authorization: 'Token t' } })
  await collect(custom.candidate)
  assert.equal(custom.seen[0].headers.authorization, 'Token t')
})

// ---------- Anthropic ----------

const named = (events: any[]) => events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
const start = { type: 'message_start', message: { usage: { input_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output_tokens: 1 } } }
const block = (index: number, content_block: object, ...deltas: object[]) => [
  { type: 'content_block_start', index, content_block },
  ...deltas.map(delta => ({ type: 'content_block_delta', index, delta })),
  { type: 'content_block_stop', index },
]
const stop = (stop_reason: string) => [{ type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 42 } }, { type: 'message_stop' }]
const useTool = (index: number, ...json: string[]) =>
  block(index, { type: 'tool_use', id: `toolu_${index}`, name: 'read', input: {} }, ...json.map(partial_json => ({ type: 'input_json_delta', partial_json })))

test('Anthropic stream: thinking, text, tools, usage', async () => {
  const { candidate } = await fake(streaming(named([
    start, { type: 'ping' },
    ...block(0, { type: 'thinking', thinking: '' }, { type: 'thinking_delta', thinking: 'hm' }, { type: 'signature_delta', signature: 's' }),
    ...block(1, { type: 'text', text: '' }, { type: 'text_delta', text: 'ok' }),
    ...useTool(2, '', '{"p":', '1}'), ...useTool(3), ...stop('tool_use'),
  ])), { type: 'anthropic' })
  assert.deepEqual((await collect(candidate)).events, [
    { type: 'reasoning', text: 'hm' }, { type: 'text', text: 'ok' },
    { type: 'tool', call: { id: 'toolu_2', name: 'read', args: '{"p":1}' } }, { type: 'tool', call: { id: 'toolu_3', name: 'read', args: '{}' } },
    { type: 'usage', usage: { input: 100, output: 42, cached: 90 } }, { type: 'finish', reason: 'tool_calls' },
  ])
})

test('Anthropic endings: limit, refusal, overload, break, unclosed tool, plain JSON', async () => {
  const run = async (body: string) => collect((await fake(streaming(body), { type: 'anthropic' })).candidate)
  const cut = useTool(0, '{"p":')
  const limited = await run(named([start, ...cut, ...stop('max_tokens')]))
  assert.deepEqual([limited.calls, limited.finish], [[], 'length'])
  assert.equal((await run(named([start, ...stop('refusal')]))).finish, 'filter')
  assert.equal((await run(named([start, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]))).failure?.kind, 'overloaded')
  const lost = await run(named([start, ...cut.slice(0, 2)]))
  assert.deepEqual([lost.calls, lost.failure?.kind], [[], 'network'])
  assert.equal((await run(named([start, ...useTool(0, '{}').slice(0, 2), ...stop('tool_use')]))).calls.length, 1)
  const whole = await run(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'a', name: 'ls', input: { p: 1 } }], stop_reason: 'tool_use' }))
  assert.deepEqual([whole.text, whole.calls, whole.finish], ['hi', [{ id: 'a', name: 'ls', args: '{"p":1}' }], 'tool_calls'])
})

test('Anthropic request: turns, ids, images, caching and required fields', async () => {
  process.env.BATON_TEST_KEY = 'test-value'
  const { candidate, seen } = await fake(streaming(named([start, ...stop('end_turn')])), { type: 'anthropic', key: 'env:BATON_TEST_KEY' }, { images: true })
  await collect(candidate, { ...history, effort: 'high', stop: ['END'] })
  const { url, headers, body } = seen[0]
  assert.deepEqual([url, headers['x-api-key'], headers['anthropic-version']], ['/v1/messages', 'test-value', '2023-06-01'])
  assert.deepEqual(body.system, [{ type: 'text', text: 'be good', cache_control: { type: 'ephemeral' } }])
  assert.deepEqual([body.max_tokens, body.tool_choice, body.output_config, body.stop_sequences], [8192, { type: 'any' }, { effort: 'high' }, ['END']])
  assert.deepEqual(body.tools[1], { name: 'ls', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } })
  assert.equal(body.tools[0].cache_control, undefined)
  const source = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
  assert.deepEqual(body.messages, [
    { role: 'user', content: [{ type: 'text', text: 'look' }, source] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'f_read_0', name: 'read', input: { p: 1 } }, { type: 'tool_use', id: 'lost', name: 'ls', input: {} }] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'f_read_0', content: [{ type: 'text', text: 'data' }, source] },
      { type: 'tool_result', tool_use_id: 'lost', content: [{ type: 'text', text: '(no result)' }] },
      { type: 'text', text: 'hurry' },
    ] },
    { role: 'assistant', content: [{ type: 'text', text: 'again' }, { type: 'tool_use', id: 'f_read_0_2', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'f_read_0_2', content: [{ type: 'text', text: 'second' }] }] },
  ])
})
