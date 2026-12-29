import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { classifyError } from '../classify.ts'
import { redact } from '../secrets.ts'
import { GatewayError } from '../types.ts'
import type { Candidate, ChatEvent, ChatMessage, ChatPart, ChatRequest, ChatTool, Failure, Usage } from '../types.ts'

// ---------- shared by the three client protocols ----------

export type GatewayEvents = AsyncIterable<ChatEvent & { via?: Candidate }>
export type FinishReason = Extract<ChatEvent, { type: 'finish' }>['reason']

export interface RespondOptions<Meta> {
  model: string
  stream: boolean
  meta?: Meta
  keepAliveMs?: number
}

export interface Protocol {
  ping: string
  start(): string
  push(event: ChatEvent): string
  done(): string
  fail(failure: Failure): string
  result(): unknown
  errorBody(failure: Failure, status: number): unknown
}

export const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`

export function badRequest(message: string): GatewayError {
  return new GatewayError({ kind: 'request', message, status: 400, scope: 'none' })
}

export const textPart = (text: unknown): ChatPart => ({ type: 'text', text: String(text ?? '') })
export const placeholder = (type: unknown): ChatPart => textPart(`[неподдерживаемое вложение: ${type ?? 'неизвестно'}]`)

// A lone text part is sent as a plain string: some providers reject part arrays.
export function content(parts: ChatPart[]): string | ChatPart[] {
  return parts.every(part => part.type === 'text') ? parts.map(part => part.text).join('\n') : parts
}

export const emptySchema = () => ({ type: 'object', properties: {} })

export function statusOf(failure: Failure): number {
  if (failure.kind === 'quota' || failure.kind === 'rate' || failure.kind === 'billing') return 429
  if (failure.kind === 'context' || failure.kind === 'request') return 400
  return failure.kind === 'model' ? 404 : 503
}

const TICK = Symbol('tick')
const GONE = Symbol('gone')

export async function relay(res: ServerResponse, events: GatewayEvents, protocol: Protocol, options: RespondOptions<unknown>): Promise<void> {
  const { stream, keepAliveMs = 10_000 } = options
  let served: string | undefined
  let wroteAt = Date.now()
  const gone = new Promise<typeof GONE>(resolve => {
    if (res.destroyed) resolve(GONE)
    res.once('close', () => resolve(GONE))
  })

  const headers = (type: string) => ({
    'content-type': type,
    'cache-control': 'no-cache',
    ...(served && { 'x-baton-model': served.replace(/[^\x20-\x7e]/g, '?') }),
  })
  const write = async (chunk: string) => {
    if (!chunk || res.destroyed) return
    wroteAt = Date.now()
    if (res.write(chunk)) return
    let resume = () => {}
    const drained = new Promise<void>(resolve => { resume = resolve; res.once('drain', resolve) })
    await Promise.race([drained, gone])
    res.off('drain', resume)
  }
  const open = async () => {
    if (res.headersSent) return
    res.writeHead(200, headers('text/event-stream; charset=utf-8'))
    await write(protocol.start())
  }

  const iterator = events[Symbol.asyncIterator]()
  try {
    let pending = iterator.next()
    let finished = false
    while (true) {
      let timer: NodeJS.Timeout | undefined
      const tick = new Promise<typeof TICK>(resolve => {
        if (stream) timer = setTimeout(resolve, Math.max(0, wroteAt + keepAliveMs - Date.now()), TICK)
      })
      const step = await Promise.race([pending, tick, gone]).finally(() => clearTimeout(timer))
      if (step === GONE) {
        pending.catch(() => {})
        iterator.return?.().catch(() => {})
        return
      }
      if (step === TICK) {
        await open()
        await write(protocol.ping)
        continue
      }
      if (step.done) break
      const { via } = step.value
      if (via) served ??= `${via.provider}/${via.model}`
      finished ||= step.value.type === 'finish'
      if (stream) await open()
      const chunk = protocol.push(step.value)
      if (stream) await write(chunk)
      pending = iterator.next()
    }
    if (!finished) throw new GatewayError({ kind: 'network', message: 'Ответ модели оборвался', scope: 'model' })
    if (stream) await open()
    const tail = protocol.done()
    if (stream) await write(tail)
    else {
      res.writeHead(200, headers('application/json'))
      res.write(JSON.stringify(protocol.result()))
    }
  } catch (error) {
    const found = classifyError(error)
    const failure = { ...found, message: redact(found.message) }
    if (res.headersSent) await write(protocol.fail(failure))
    else {
      const status = statusOf(failure)
      const wait = failure.resetAt ? Math.max(1, Math.ceil((failure.resetAt - Date.now()) / 1000)) : 60
      res.writeHead(status, { ...headers('application/json'), ...(status === 429 && { 'retry-after': String(wait) }) })
      res.write(JSON.stringify(protocol.errorBody(failure, status)))
    }
  }
  res.end()
}

// ---------- OpenAI Chat Completions ----------

export interface ChatMeta { includeUsage: boolean }

export function parse(body: any): { request: ChatRequest, stream: boolean, meta: ChatMeta } {
  if (!Array.isArray(body?.messages)) throw badRequest('В запросе нет списка messages')
  const messages: ChatMessage[] = []
  for (const message of body.messages) {
    const role = message?.role
    if (role === 'system' || role === 'developer') messages.push({ role: 'system', content: readContent(message.content) })
    else if (role === 'user') messages.push({ role: 'user', content: readContent(message.content) })
    else if (role === 'tool') messages.push({ role: 'tool', toolCallId: String(message.tool_call_id ?? ''), content: readContent(message.content) })
    else if (role === 'assistant') {
      const reasoning = message.reasoning_content ?? message.reasoning
      const toolCalls = (message.tool_calls ?? []).map((call: any) => ({
        id: String(call?.id ?? ''),
        name: String(call?.function?.name ?? ''),
        args: String(call?.function?.arguments ?? ''),
      }))
      messages.push({
        role: 'assistant',
        content: readContent(message.content),
        ...(typeof reasoning === 'string' && reasoning && { reasoning }),
        ...(toolCalls.length && { toolCalls }),
      })
    }
  }

  const tools: ChatTool[] = (body.tools ?? []).filter((tool: any) => tool?.type === 'function' && tool.function?.name)
    .map(({ function: fn }: any) => ({
      name: fn.name,
      ...(fn.description && { description: fn.description }),
      parameters: fn.parameters ?? emptySchema(),
    }))
  const choice = body.tool_choice
  const format = body.response_format
  const maxTokens = body.max_completion_tokens ?? body.max_tokens
  const stop = typeof body.stop === 'string' ? [body.stop] : body.stop

  const request: ChatRequest = {
    model: String(body.model ?? ''),
    messages,
    ...(tools.length && { tools }),
    ...(tools.length && typeof choice === 'string' && { toolChoice: choice as 'auto' }),
    ...(tools.length && choice?.function?.name && { toolChoice: { name: choice.function.name } }),
    ...(maxTokens != null && { maxTokens }),
    ...(body.temperature != null && { temperature: body.temperature }),
    ...(body.top_p != null && { topP: body.top_p }),
    ...(stop?.length && { stop }),
    ...(body.reasoning_effort && { effort: body.reasoning_effort }),
    ...(format?.type === 'json_object' && { jsonSchema: 'object' as const }),
    ...(format?.type === 'json_schema' && format.json_schema?.schema && {
      jsonSchema: { name: format.json_schema.name ?? 'response', schema: format.json_schema.schema },
    }),
  }
  return { request, stream: body.stream === true, meta: { includeUsage: body.stream_options?.include_usage === true } }
}

function readContent(value: any): string | ChatPart[] {
  if (value == null) return ''
  if (!Array.isArray(value)) return String(value)
  return content(value.map((part: any) => {
    if (part?.type === 'text') return textPart(part.text)
    const url = part?.type === 'image_url' ? part.image_url?.url ?? part.image_url : undefined
    return typeof url === 'string' ? { type: 'image_url', image_url: { url } } : placeholder(part?.type)
  }))
}

export function respond(res: ServerResponse, events: GatewayEvents, options: RespondOptions<ChatMeta>): Promise<void> {
  return relay(res, events, protocol(options.model, options.meta?.includeUsage ?? true), options)
}

function protocol(model: string, includeUsage: boolean): Protocol {
  const id = newId('chatcmpl')
  const created = Math.floor(Date.now() / 1000)
  const calls: { id: string, type: 'function', function: { name: string, arguments: string } }[] = []
  let text = ''
  let reasoning = ''
  let usage: Usage | undefined
  let reason: FinishReason = 'stop'

  const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
  const chunk = (delta: object, finish: string | null = null) =>
    data({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })
  const finishReason = () => reason === 'filter' ? 'content_filter' : reason === 'stop' && calls.length ? 'tool_calls' : reason
  const tokens = () => usage && {
    prompt_tokens: usage.input,
    completion_tokens: usage.output,
    total_tokens: usage.input + usage.output,
    prompt_tokens_details: { cached_tokens: usage.cached ?? 0 },
  }
  const errorBody = (failure: Failure) => {
    const [type, code] = failure.kind === 'context' ? ['invalid_request_error', 'context_length_exceeded']
      : failure.kind === 'request' ? ['invalid_request_error', 'invalid_request']
      : failure.kind === 'model' ? ['invalid_request_error', 'model_not_found']
      : failure.kind === 'rate' ? ['rate_limit_error', 'rate_limit_exceeded']
      : failure.kind === 'quota' || failure.kind === 'billing' ? ['insufficient_quota', 'insufficient_quota']
      : ['server_error', 'server_error']
    return { error: { message: failure.message, type, code } }
  }

  return {
    ping: ': ping\n\n',
    start: () => chunk({ role: 'assistant', content: '' }),
    push(event) {
      if (event.type === 'text') {
        text += event.text
        return chunk({ content: event.text })
      }
      if (event.type === 'reasoning') {
        reasoning += event.text
        return chunk({ reasoning_content: event.text })
      }
      if (event.type === 'tool') {
        const call = { id: event.call.id || newId('call'), type: 'function' as const, function: { name: event.call.name, arguments: event.call.args } }
        calls.push(call)
        return chunk({ tool_calls: [{ index: calls.length - 1, ...call }] })
      }
      if (event.type === 'usage') usage = event.usage
      else reason = event.reason
      return ''
    },
    done: () => chunk({}, finishReason())
      + (includeUsage && usage ? data({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: tokens() }) : '')
      + 'data: [DONE]\n\n',
    fail: failure => data(errorBody(failure)),
    result: () => ({
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: text || null,
          ...(reasoning && { reasoning_content: reasoning }),
          ...(calls.length && { tool_calls: calls }),
        },
        finish_reason: finishReason(),
      }],
      ...(usage && { usage: tokens() }),
    }),
    errorBody,
  }
}
