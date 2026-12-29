import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { classifyError, classifyHttp } from '../classify.ts'
import { resolveSecret } from '../secrets.ts'
import { GatewayError } from '../types.ts'
import type { Candidate, ChatEvent, ChatMessage, ChatRequest, Failure, ModelConfig, ToolCall } from '../types.ts'
import { anthropic } from './anthropic.ts'
import { isObject, openai } from './openai.ts'

const DEFAULT_SECONDS = 90
const AFTER_FINISH_MS = 3000
const MAX_QUIET_MS = 5 * 60_000   // keep-alives without data prolong the wait only up to this
const SCHEMA = 'Answer only with a JSON object that matches this schema: '
const NO_IMAGE = '[image omitted: this model cannot see images]'
const ABOUT_IMAGES = /image|\bvision|multimodal/i
const UNSUPPORTED = [400, 404, 415, 422]   // the server may accept the same request without some feature
const KEY_RETRY_MS = 10_000

export interface Protocol {
  // Request fields that some servers reject, and how their errors name them.
  optional: Partial<Record<keyof ChatRequest, RegExp>>
  build(candidate: Candidate, request: ChatRequest, key: string | undefined): { url: string, headers: Record<string, string>, body: Record<string, unknown> }
  // Ends without `finish` when the stream stopped early. Tool arguments are not checked here.
  decode(chunks: AsyncIterable<any>, finishing: () => void): AsyncGenerator<ChatEvent>
}

const broken = (message: string): GatewayError => new GatewayError({ kind: 'network', message, scope: 'model' })

export async function* callUpstream(candidate: Candidate, request: ChatRequest, signal: AbortSignal): AsyncGenerator<ChatEvent> {
  const protocol = candidate.config.type === 'anthropic' ? anthropic : openai
  const connection = new Connection(candidate, signal)
  const seen = new Set<string>()
  let invalid: ToolCall | undefined
  let finished = false
  try {
    const key = keyOf(candidate)
    const prepared = { ...request, messages: replay(request.messages, candidate.spec) }
    const { url, headers, body } = protocol.build(candidate, prepared, key)
    const reduce = (error: string) => {
      const blind = candidate.spec.images === undefined && ABOUT_IMAGES.test(error)
      const accepted = withoutRejected(blind ? { ...prepared, messages: prepared.messages.map(withoutImages) } : prepared, error, protocol.optional)
      const reduced = adapt(protocol.build(candidate, accepted, key).body, error)
      return isDeepStrictEqual(reduced, body) ? undefined : reduced
    }
    const sent = new Headers({ 'content-type': 'application/json', accept: 'text/event-stream', ...headers })
    for (const [name, value] of Object.entries(candidate.config.headers ?? {})) sent.set(name, value)
    const response = await connection.open(url, sent, body, reduce)
    for await (const event of protocol.decode(connection.chunks(response), () => { connection.finishing = true })) {
      if (event.type === 'tool') {
        const { id, name, args } = event.call
        const call = { id: id && !seen.has(id) ? id : `call_${randomUUID().replaceAll('-', '')}`, name, args: args.trim() || '{}' }
        seen.add(call.id)
        if (name && isObject(call.args)) yield { type: 'tool', call }
        else invalid = call
        continue
      }
      if (event.type === 'finish') {
        // A call cut by the output limit is dropped: the client sees `length` and knows the answer is incomplete.
        if (invalid && event.reason === 'tool_calls') throw broken('Модель прислала испорченный вызов инструмента')
        finished = true
      }
      yield event
    }
    if (!finished) throw broken('Ответ оборвался')
  } catch (error) {
    throw error instanceof GatewayError ? error : new GatewayError(classifyError(error))
  } finally {
    connection.close()
  }
}

function keyOf({ provider, config }: Candidate): string | undefined {
  if (!config.key) return undefined
  let key: string | undefined
  try {
    key = resolveSecret(config.key)
  } catch {}
  // Nobody has refused the key: its file may be half-written, so it is looked up again soon.
  if (!key) throw new GatewayError({ kind: 'auth', message: `Не найден ключ провайдера ${config.name ?? provider}`, scope: 'provider', resetAt: Date.now() + KEY_RETRY_MS })
  return key
}

// ---------- transport ----------

class Connection {
  finishing = false
  private abort = new AbortController()
  private timer: NodeJS.Timeout | undefined
  private firstByteMs: number
  private idleMs: number
  private signal: AbortSignal
  private cancel = () => this.abort.abort(this.signal.reason)

  constructor({ config }: Candidate, signal: AbortSignal) {
    this.firstByteMs = (config.firstByteSeconds ?? DEFAULT_SECONDS) * 1000
    this.idleMs = (config.idleSeconds ?? DEFAULT_SECONDS) * 1000
    this.signal = signal
    if (signal.aborted) this.cancel()
    signal.addEventListener('abort', this.cancel, { once: true })
  }

  close(): void {
    clearTimeout(this.timer)
    this.signal.removeEventListener('abort', this.cancel)
    this.abort.abort()
  }

  async open(url: string, headers: Headers, body: object, reduce: (error: string) => object | undefined): Promise<Response> {
    const first = await this.post(url, headers, body)
    if (first.ok) return first
    const text = await this.guard(first.text())
    const reduced = UNSUPPORTED.includes(first.status) ? reduce(text) : undefined
    if (!reduced) throw new GatewayError(classifyHttp(first.status, text, first.headers))
    const second = await this.post(url, headers, reduced)
    if (second.ok) return second
    throw new GatewayError(classifyHttp(second.status, await this.guard(second.text()), second.headers))
  }

  // Parsed `data:` payloads of an SSE stream, or the whole body when the server answered with plain JSON.
  async *chunks(response: Response): AsyncGenerator<any> {
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let data: string[] = []
    let event = ''
    let plain = ''
    let streamed = false
    let dataAt = Date.now()
    try {
      while (true) {
        const { done, value } = await this.guard(reader.read())
        clearTimeout(this.timer)
        buffer += done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop()!
        for (const line of lines) {
          if (line.startsWith('data:')) data.push(line.slice(5).trim())
          else if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line && !streamed && !/^(?::|id:|retry:)/.test(line)) plain += `${line}\n`
          if (line) continue
          if (!data.length) {
            event = ''
            continue
          }
          streamed = true
          plain = ''
          const text = data.join('\n')
          if (text === '[DONE]') return
          if (text) yield parseChunk(text, event === 'error', response.headers)
          if (text && event !== 'ping') dataAt = Date.now()
          data = []
          event = ''
        }
        if (done) break
        const left = dataAt + (this.finishing ? AFTER_FINISH_MS : MAX_QUIET_MS) - Date.now()
        this.arm(Math.max(0, this.finishing ? left : Math.min(this.idleMs, left)), dataAt)
      }
      if (!plain.trim()) return
      if (plain.trimStart().startsWith('<')) throw new GatewayError({ kind: 'unknown', message: 'Сервис вернул веб-страницу вместо ответа API', scope: 'model' })
      const answer = parseChunk(plain, false, response.headers)
      if (!answer.choices && !answer.content) throw new GatewayError(classifyHttp(response.status, plain, response.headers))
      yield answer
    } catch (error) {
      // The answer is complete once the finish reason is known; only usage may be lost.
      if (!this.finishing) throw error
    }
  }

  private async post(url: string, headers: Headers, body: object): Promise<Response> {
    this.arm(this.firstByteMs)
    return this.guard(fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      // Following a redirect could hand the key to another host.
      redirect: 'error',
      signal: this.abort.signal,
    }))
  }

  // The timer keeps running between the response headers and the first body bytes, and stops while the reader of our events is slow.
  private arm(ms: number, quietSince = Date.now()): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      const failure: Failure = { kind: 'timeout', message: `Сервис молчал ${Math.round((Date.now() - quietSince) / 1000)} с`, scope: 'model' }
      this.abort.abort(new GatewayError(failure))
    }, ms)
  }

  private async guard<T>(work: Promise<T>): Promise<T> {
    try {
      return await work
    } catch (error) {
      throw this.abort.signal.aborted ? this.abort.signal.reason : error
    }
  }
}

function parseChunk(text: string, isError: boolean, headers: Headers): any {
  let chunk: any
  try {
    chunk = JSON.parse(text)
  } catch {
    if (!isError && text.trimStart().startsWith('{')) throw broken('Ответ оборвался')
  }
  if (isError || typeof chunk !== 'object' || chunk === null || chunk.error || chunk.type === 'error') {
    throw new GatewayError(classifyHttp(200, text, headers))
  }
  return chunk
}

function withoutRejected(request: ChatRequest, error: string, optional: Protocol['optional']): ChatRequest {
  const reduced = { ...request }
  for (const [field, pattern] of Object.entries(optional)) if (pattern.test(error)) delete reduced[field as keyof ChatRequest]
  // A server without structured output still has to know the expected shape.
  if (typeof request.jsonSchema === 'object' && !reduced.jsonSchema) {
    reduced.messages = [...request.messages, { role: 'system', content: SCHEMA + JSON.stringify(request.jsonSchema.schema) }]
  }
  return reduced
}

function adapt(body: Record<string, unknown>, error: string): Record<string, unknown> {
  const { stream_options, max_tokens, ...rest } = body
  return {
    ...rest,
    ...(stream_options !== undefined && !/stream_options|include_usage/.test(error) && { stream_options }),
    ...(max_tokens !== undefined && { [error.includes('max_completion_tokens') ? 'max_completion_tokens' : 'max_tokens']: max_tokens }),
  }
}

// ---------- history ----------

// Every tool call is followed at once by its result, ids are unique, empty assistant turns and invisible images are gone.
function replay(messages: ChatMessage[], spec: ModelConfig): ChatMessage[] {
  const result: ChatMessage[] = []
  const used = new Set<number>()
  const ids = new Set<string>()
  const add = (message: ChatMessage) => result.push(spec.images === false ? withoutImages(message) : message)

  for (const [position, message] of messages.entries()) {
    if (message.role === 'tool') {
      if (used.has(position)) continue
      const label = { type: 'text' as const, text: 'Result of an earlier tool call:' }
      add({ role: 'user', content: [label, ...(typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content)] })
      continue
    }
    if (message.role !== 'assistant') {
      add(message)
      continue
    }
    if (!message.toolCalls?.length) {
      if (message.content.length) add(message)
      continue
    }
    const answers: ChatMessage[] = []
    const toolCalls = message.toolCalls.map(call => {
      let id = call.id
      for (let copy = 2; ids.has(id); copy++) id = `${call.id}_${copy}`
      ids.add(id)
      const answer = findResult(messages, position, call.id, used)
      answers.push({ role: 'tool', content: answer?.content ?? '(no result)', toolCallId: id })
      return { ...call, id }
    })
    add({ ...message, toolCalls })
    answers.forEach(add)
  }
  return result
}

function findResult(messages: ChatMessage[], from: number, id: string, used: Set<number>): ChatMessage | undefined {
  for (let position = from + 1; position < messages.length; position++) {
    const message = messages[position]
    if (message.toolCalls?.some(call => call.id === id)) return undefined
    if (message.role !== 'tool' || message.toolCallId !== id || used.has(position)) continue
    used.add(position)
    return message
  }
  return undefined
}

function withoutImages(message: ChatMessage): ChatMessage {
  if (typeof message.content === 'string') return message
  return { ...message, content: message.content.map(part => part.type === 'text' ? part : { type: 'text', text: NO_IMAGE }) }
}
