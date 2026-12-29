import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { ServerResponse } from 'node:http'
import * as chat from '../src/gateway/chat.ts'
import * as responses from '../src/gateway/responses.ts'
import * as messages from '../src/gateway/messages.ts'
import { GatewayError } from '../src/types.ts'
import type { ChatEvent, FailKind } from '../src/types.ts'

async function call(handler: (res: ServerResponse) => Promise<void>) {
  const server = createServer((_, res) => void handler(res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`)
    return { status: response.status, headers: response.headers, body: await response.text() }
  } finally {
    server.close()
  }
}

async function* play(events: ChatEvent[], error?: Error, delayMs = 0) {
  if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs))
  for (const event of events) yield { ...event, via: { provider: 'subq', model: 'savant' } as any }
  if (error) throw error
}

const fail = (kind: FailKind, extra: object = {}) => new GatewayError({ kind, message: `boom ${kind}`, scope: 'none', ...extra })
const frames = (body: string) => body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))
const finish: ChatEvent = { type: 'finish', reason: 'stop' }
const usage: ChatEvent = { type: 'usage', usage: { input: 100, output: 7, cached: 40 } }
const all = { chat, responses, messages }

test('failure before the first event becomes a proper HTTP status in each dialect', async () => {
  const cases: [FailKind, number][] = [['quota', 429], ['billing', 429], ['rate', 429], ['context', 400], ['request', 400], ['model', 404], ['auth', 503], ['crash', 503]]
  for (const [name, protocol] of Object.entries(all)) {
    for (const [kind, status] of cases) {
      for (const stream of [true, false]) {
        const got = await call(res => protocol.respond(res, play([], fail(kind, { resetAt: Date.now() + 30_000 })), { model: 'best', stream }))
        assert.equal(got.status, status, `${name} ${kind}`)
        assert.ok(JSON.parse(got.body).error.message.includes(`boom ${kind}`))
        assert.equal(got.headers.has('retry-after'), status === 429)
        if (status === 429) assert.ok(Math.abs(Number(got.headers.get('retry-after')) - 30) <= 1)
        if (kind === 'context' && name !== 'messages') assert.equal(JSON.parse(got.body).error.code, 'context_length_exceeded')
        if (kind === 'context' && name === 'messages') assert.match(JSON.parse(got.body).error.message, /^prompt is too long: /)
      }
    }
  }
})

test('failure after the headers goes out in the protocol own error event', async () => {
  const run = (protocol: typeof chat | typeof responses | typeof messages) =>
    call(res => protocol.respond(res, play([{ type: 'text', text: 'hi' }], fail('context')), { model: 'best', stream: true }))
  const a = await run(chat)
  assert.equal(a.status, 200)
  assert.equal(frames(a.body).at(-1).error.code, 'context_length_exceeded')
  assert.doesNotMatch(a.body, /\[DONE\]/)
  const b = frames((await run(responses)).body).at(-1)
  assert.equal(b.type, 'response.failed')
  assert.equal(b.response.error.code, 'context_length_exceeded')
  const c = frames((await run(messages)).body).at(-1)
  assert.equal(c.type, 'error')
  assert.equal(c.error.type, 'invalid_request_error')
})

test('a stream that ends without finish is reported as broken', async () => {
  const got = await call(res => messages.respond(res, play([{ type: 'text', text: 'hi' }]), { model: 'best', stream: true }))
  assert.equal(frames(got.body).at(-1).type, 'error')
  assert.doesNotMatch(got.body, /message_stop/)
})

test('keep-alive opens the stream while the model is silent, so a later failure stays in-stream', async () => {
  for (const [protocol, ping] of [[chat, /: ping/], [responses, /: ping/], [messages, /event: ping/]] as const) {
    const got = await call(res => protocol.respond(res, play([], fail('quota'), 80), { model: 'best', stream: true, keepAliveMs: 20 }))
    assert.equal(got.status, 200)
    assert.match(got.body, ping)
    assert.match(got.body, /boom quota/)
  }
})

test('a client that disconnects releases the response while the model is silent', async () => {
  let done!: () => void
  const released = new Promise<void>(resolve => { done = resolve })
  const server = createServer((_, res) => void chat.respond(res, play([], undefined, 500), { model: 'best', stream: true, keepAliveMs: 10 }).then(done))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const abort = new AbortController()
  await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`, { signal: abort.signal })
  const at = Date.now()
  abort.abort()
  await released
  assert.ok(Date.now() - at < 300)
  server.close()
})

test('chat: parses history and streams tool calls, usage and the serving model', async () => {
  const { request, stream, meta } = chat.parse({
    model: 'best', stream: true, stream_options: { include_usage: true }, max_completion_tokens: 50, stop: 'END',
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'rules' }] },
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'input_audio' }] },
      { role: 'assistant', content: null, reasoning_content: 'hmm', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ],
  })
  assert.equal(request.messages[0].role, 'system')
  assert.match(request.messages[1].content as string, /input_audio/)
  assert.equal(request.messages[2].reasoning, 'hmm')
  assert.deepEqual(request.stop, ['END'])
  const got = await call(res => chat.respond(res, play([{ type: 'tool', call: { id: 'c2', name: 'f', args: '{"a":1}' } }, usage, finish]), { model: 'best', stream, meta }))
  assert.equal(got.headers.get('x-baton-model'), 'subq/savant')
  const list = frames(got.body)
  assert.equal(list[1].choices[0].delta.tool_calls[0].function.arguments, '{"a":1}')
  assert.equal(list[2].choices[0].finish_reason, 'tool_calls')
  assert.equal(list[3].usage.prompt_tokens, 100)
  assert.match(got.body, /data: \[DONE\]\n\n$/)
})

test('responses: previous_response_id is refused', () => {
  assert.throws(() => responses.parse({ previous_response_id: 'resp_1', input: [] }), (error: any) => error.failure.kind === 'request' && /previous_response_id/.test(error.message))
})

const codex = {
  model: 'best', stream: true, instructions: 'sys',
  tools: [
    { type: 'function', name: 'shell', parameters: { type: 'object' } },
    { type: 'custom', name: 'apply_patch', description: 'edit', format: { type: 'grammar', syntax: 'lark', definition: 'start: "x"' } },
    { type: 'namespace', name: 'mcp__docs__', tools: [{ type: 'function', name: 'search' }] },
    { type: 'namespace', name: 'n'.repeat(70), tools: [{ type: 'function', name: 'search' }] },
    { type: 'web_search' },
    { type: 'local_shell' },
  ],
  input: [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'dev' }] },
    { role: 'user', content: 'go' },
    { type: 'reasoning', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'doing' }] },
    { type: 'function_call', call_id: 'a', name: 'search', namespace: 'mcp__docs__', arguments: '{}' },
    { type: 'custom_tool_call', call_id: 'b', name: 'apply_patch', input: '*** patch' },
    { type: 'function_call_output', call_id: 'a', output: 'found' },
    { type: 'custom_tool_call_output', call_id: 'b', output: [{ type: 'input_text', text: 'applied' }] },
    { type: 'item_reference', id: 'x' },
  ],
}

test('responses: codex history and tools are translated', () => {
  const { request } = responses.parse(codex)
  const names = request.tools!.map(tool => tool.name)
  assert.deepEqual(names.slice(0, 3), ['shell', 'apply_patch', 'mcp__docs__search'])
  assert.ok(names[3].length <= 64)
  assert.equal(names.length, 5)
  assert.match(request.tools![1].description!, /lark grammar[\s\S]*start: "x"/)
  assert.deepEqual(request.messages.map(message => message.role), ['system', 'system', 'user', 'assistant', 'tool', 'tool'])
  assert.deepEqual(request.messages[3].toolCalls, [
    { id: 'a', name: 'mcp__docs__search', args: '{}' },
    { id: 'b', name: 'apply_patch', args: '{"input":"*** patch"}' },
  ])
  assert.equal(request.messages[5].content, 'applied')
})

test('responses: reasoning goes to the assistant turn that follows it', () => {
  const think = (text: string) => ({ type: 'reasoning', summary: [{ type: 'summary_text', text }] })
  const run = (name: string) => ({ type: 'function_call', call_id: name, name, arguments: '{}' })
  const { request } = responses.parse({ input: [
    think('a'), { role: 'assistant', content: 'doing' }, think('b'), run('x'), { type: 'function_call_output', call_id: 'x', output: '' },
    think('c'), run('y'), { type: 'function_call_output', call_id: 'y', output: '' },
    think('lost'), { role: 'user', content: 'stop' }, { role: 'assistant', content: 'ok' },
  ] })
  assert.deepEqual(request.messages.filter(message => message.role === 'assistant').map(message => message.reasoning), ['a\nb', 'c', undefined])
})

test('responses: calls come back in the shape codex declared, then response.completed', async () => {
  const { meta, request } = responses.parse(codex)
  const long = request.tools![3].name
  const tool = (name: string, args: string): ChatEvent => ({ type: 'tool', call: { id: name, name, args } })
  const got = await call(res => responses.respond(res, play([
    { type: 'reasoning', text: 'think' }, { type: 'text', text: 'he' }, { type: 'text', text: 'llo' },
    tool('apply_patch', '{"input":"P"}'), tool('mcp__docs__search', '{}'), tool(long, '{}'), tool('local_shell', '{"command":["ls"]}'),
    usage, { type: 'finish', reason: 'tool_calls' },
  ]), { model: 'best', stream: true, meta }))
  const list = frames(got.body)
  assert.deepEqual(list.map(event => event.sequence_number), list.map((_, i) => i))
  assert.equal(list[0].type, 'response.created')
  const items = list.filter(event => event.type === 'response.output_item.done').map(event => event.item)
  assert.deepEqual(items.map(item => item.type), ['reasoning', 'message', 'custom_tool_call', 'function_call', 'function_call', 'local_shell_call'])
  assert.equal(items[0].summary[0].text, 'think')
  assert.equal(items[1].content[0].text, 'hello')
  assert.equal(items[2].input, 'P')
  assert.deepEqual([items[3].namespace, items[3].name], ['mcp__docs__', 'search'])
  assert.deepEqual([items[4].namespace, items[4].name], ['n'.repeat(70), 'search'])
  assert.deepEqual(items[5].action, { type: 'exec', command: ['ls'] })
  const last = list.at(-1)
  assert.equal(last.type, 'response.completed')
  assert.equal(last.response.usage.total_tokens, 107)
  assert.equal(last.response.usage.input_tokens_details.cached_tokens, 40)
  assert.equal(last.response.output.length, 6)
})

const claude = {
  model: 'best', max_tokens: 100, thinking: { type: 'enabled', budget_tokens: 10 }, tool_choice: { type: 'any' }, stop_sequences: ['S'],
  system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=1' }, { type: 'text', text: 'sys' }],
  tools: [{ name: 'Read', input_schema: { type: 'object' } }, { type: 'web_search_20250305', name: 'web_search' }],
  messages: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: '' }, { type: 'tool_use', id: 't1', name: 'Read', input: { p: 1 } }] },
    { role: 'user', content: [
      { type: 'text', text: 'and this' },
      { type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'nope' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } }] },
      { type: 'document', source: {} },
    ] },
  ],
}

test('messages: claude code history is translated, tool results first', () => {
  const { request, meta } = messages.parse(claude)
  assert.equal(meta.thinking, true)
  assert.equal(request.messages[0].content, 'sys')
  assert.deepEqual(request.messages.map(message => message.role), ['system', 'user', 'assistant', 'tool', 'user'])
  assert.equal(request.messages[2].reasoning, 't')
  assert.deepEqual(request.messages[2].toolCalls, [{ id: 't1', name: 'Read', args: '{"p":1}' }])
  const result = request.messages[3].content as any[]
  assert.match(result[0].text, /ошибку/)
  assert.equal(result[2].image_url.url, 'data:image/png;base64,AA')
  assert.match(request.messages[4].content as string, /document/)
  assert.deepEqual(request.tools!.map(tool => tool.name), ['Read'])
  assert.equal(request.toolChoice, 'required')
  assert.ok(messages.countTokens(claude).input_tokens > 5)
})

test('messages: stream blocks, stop reason and usage; thinking only when asked', async () => {
  const events: ChatEvent[] = [
    { type: 'reasoning', text: 'r' }, { type: 'text', text: 'ok' },
    { type: 'tool', call: { id: 't2', name: 'Read', args: '{"p":2}' } }, usage, finish,
  ]
  const got = await call(res => messages.respond(res, play(events), { model: 'best', stream: true, meta: { thinking: true } }))
  const list = frames(got.body)
  assert.deepEqual(list.map(event => event.type), [
    'message_start', 'ping',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'message_delta', 'message_stop',
  ])
  assert.equal(list[9].delta.partial_json, '{"p":2}')
  assert.equal(list[11].delta.stop_reason, 'tool_use')
  assert.equal(list[11].usage.input_tokens, 60)
  assert.equal(list[11].usage.cache_read_input_tokens, 40)

  const plain = await call(res => messages.respond(res, play(events), { model: 'best', stream: false, meta: { thinking: false } }))
  const answer = JSON.parse(plain.body)
  assert.deepEqual(answer.content.map((block: any) => block.type), ['text', 'tool_use'])
  assert.deepEqual(answer.content[1].input, { p: 2 })
  assert.equal(answer.stop_reason, 'tool_use')
})

test('non-stream answers are gathered for chat and responses', async () => {
  const events: ChatEvent[] = [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, usage, { type: 'finish', reason: 'length' }]
  const a = JSON.parse((await call(res => chat.respond(res, play(events), { model: 'best', stream: false }))).body)
  assert.equal(a.choices[0].message.content, 'ab')
  assert.equal(a.choices[0].finish_reason, 'length')
  const b = JSON.parse((await call(res => responses.respond(res, play(events), { model: 'best', stream: false }))).body)
  assert.equal(b.status, 'incomplete')
  assert.equal(b.output[0].content[0].text, 'ab')
})
