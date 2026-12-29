import { createHash } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { ChatEvent, ChatMessage, ChatPart, ChatRequest, ChatTool, Failure, ToolCall, Usage } from '../types.ts'
import { badRequest, content, emptySchema, newId, placeholder, relay, textPart } from './chat.ts'
import type { FinishReason, GatewayEvents, Protocol, RespondOptions } from './chat.ts'

export interface ToolOrigin { kind: 'function' | 'custom' | 'local_shell', name: string, namespace?: string }
export interface ResponsesMeta { tools: Map<string, ToolOrigin> } // keyed by the upstream tool name

const SHELL_SCHEMA = {
  type: 'object',
  properties: {
    command: { type: 'array', items: { type: 'string' } },
    working_directory: { type: 'string' },
    timeout_ms: { type: 'number' },
  },
  required: ['command'],
}

// Providers limit tool names to 64 characters of [A-Za-z0-9_-].
function flatName(namespace: string | undefined, name: string): string {
  if (!namespace || namespace === 'functions') return name
  const flat = `${namespace.replace(/_+$/, '')}__${name}`.replace(/[^\w-]/g, '_')
  if (flat.length <= 64) return flat
  return `${flat.slice(0, 55)}_${createHash('sha1').update(`${namespace}\0${name}`).digest('hex').slice(0, 8)}`
}

function readTools(list: any[]): { tools: ChatTool[], origins: Map<string, ToolOrigin> } {
  const tools: ChatTool[] = []
  const origins = new Map<string, ToolOrigin>()
  const add = (tool: any, namespace?: string) => {
    if (tool?.type === 'namespace') {
      for (const member of tool.tools ?? []) add(member, tool.name)
      return
    }
    const kind = tool?.type
    if (kind !== 'function' && kind !== 'custom' && kind !== 'local_shell') return
    const name: string = kind === 'local_shell' ? 'local_shell' : tool.name
    if (!name) return
    let flat = flatName(namespace, name)
    for (let n = 2; origins.has(flat); n++) flat = `${flatName(namespace, name).slice(0, 60)}_${n}`
    origins.set(flat, { kind, name, ...(namespace && namespace !== 'functions' && { namespace }) })
    if (kind === 'function') {
      tools.push({ name: flat, ...(tool.description && { description: tool.description }), parameters: tool.parameters ?? emptySchema() })
    } else if (kind === 'local_shell') {
      tools.push({ name: flat, description: 'Run a command on the user machine', parameters: SHELL_SCHEMA })
    } else {
      const format = tool.format?.definition
        ? `The "input" string must follow this ${tool.format.syntax ?? tool.format.type} grammar, as raw text:\n${tool.format.definition}`
        : ''
      tools.push({
        name: flat,
        description: [tool.description, format].filter(Boolean).join('\n\n'),
        parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
      })
    }
  }
  for (const tool of list) add(tool)
  return { tools, origins }
}

function readContent(value: any): string | ChatPart[] {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return JSON.stringify(value)
  return content(value.map((part: any) => {
    if (part?.type === 'input_text' || part?.type === 'output_text' || part?.type === 'text') return textPart(part.text)
    if (part?.type === 'refusal') return textPart(part.refusal)
    if (part?.type === 'input_image' && typeof part.image_url === 'string') return { type: 'image_url', image_url: { url: part.image_url } }
    return placeholder(part?.type)
  }))
}

export function parse(body: any): { request: ChatRequest, stream: boolean, meta: ResponsesMeta } {
  if (body?.previous_response_id) {
    throw badRequest('previous_response_id не поддерживается: пришлите всю историю в input (store=false)')
  }
  const input = typeof body?.input === 'string' ? [{ role: 'user', content: body.input }] : body?.input
  if (!Array.isArray(input)) throw badRequest('В запросе нет input')

  const { tools, origins } = readTools(body.tools ?? [])
  const upstreamName = (name: string, namespace?: string) =>
    [...origins].find(([, origin]) => origin.name === name && origin.namespace === (namespace === 'functions' ? undefined : namespace))?.[0]
    ?? flatName(namespace, name)

  const messages: ChatMessage[] = []
  if (body.instructions) messages.push({ role: 'system', content: String(body.instructions) })
  let reasoning = ''   // belongs to the assistant message or call that follows it
  const attach = (message: ChatMessage) => {
    if (reasoning) message.reasoning = [message.reasoning, reasoning].filter(Boolean).join('\n')
    reasoning = ''
  }
  const call = (toolCall: ToolCall) => {
    let last = messages.at(-1)
    if (last?.role !== 'assistant') messages.push(last = { role: 'assistant', content: '' })
    attach(last)
    ;(last.toolCalls ??= []).push(toolCall)
  }

  for (const item of input) {
    const type = item?.type ?? (item?.role ? 'message' : undefined)
    const id = String(item?.call_id ?? item?.id ?? '')
    if (type === 'message') {
      const role = item.role === 'developer' || item.role === 'system' ? 'system' : item.role === 'assistant' ? 'assistant' : 'user'
      const message: ChatMessage = { role, content: readContent(item.content) }
      if (role === 'assistant') attach(message)
      else reasoning = ''
      messages.push(message)
    } else if (type === 'reasoning') {
      reasoning = [reasoning, ...(item.summary ?? []).map((part: any) => part?.text)].filter(Boolean).join('\n')
    } else if (type === 'function_call') {
      call({ id, name: upstreamName(item.name, item.namespace), args: String(item.arguments ?? '') })
    } else if (type === 'custom_tool_call') {
      call({ id, name: upstreamName(item.name, item.namespace), args: JSON.stringify({ input: String(item.input ?? '') }) })
    } else if (type === 'local_shell_call') {
      const { type: _, ...action } = item.action ?? {}
      call({ id, name: 'local_shell', args: JSON.stringify(action) })
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output' || type === 'local_shell_call_output') {
      messages.push({ role: 'tool', toolCallId: id, content: readContent(item.output) })
    }
  }

  const choice = body.tool_choice
  const format = body.text?.format
  const request: ChatRequest = {
    model: String(body.model ?? ''),
    messages,
    ...(tools.length && { tools }),
    ...(tools.length && typeof choice === 'string' && { toolChoice: choice as 'auto' }),
    ...(tools.length && choice?.name && { toolChoice: { name: upstreamName(choice.name, choice.namespace) } }),
    ...(body.max_output_tokens != null && { maxTokens: body.max_output_tokens }),
    ...(body.temperature != null && { temperature: body.temperature }),
    ...(body.top_p != null && { topP: body.top_p }),
    ...(body.reasoning?.effort && { effort: body.reasoning.effort }),
    ...(format?.type === 'json_object' && { jsonSchema: 'object' as const }),
    ...(format?.type === 'json_schema' && format.schema && { jsonSchema: { name: format.name ?? 'response', schema: format.schema } }),
  }
  return { request, stream: body.stream === true, meta: { tools: origins } }
}

export function respond(res: ServerResponse, events: GatewayEvents, options: RespondOptions<ResponsesMeta>): Promise<void> {
  return relay(res, events, protocol(options.model, options.meta?.tools ?? new Map()), options)
}

function readArgs(args: string): any {
  try {
    return JSON.parse(args)
  } catch {
    return undefined
  }
}

function protocol(model: string, origins: Map<string, ToolOrigin>): Protocol {
  const response = {
    id: newId('resp'),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'in_progress',
    model,
    output: [] as any[],
  }
  let sequence = 0
  let open: { type: 'message' | 'reasoning', id: string, text: string } | undefined
  let usage: Usage | undefined
  let reason: FinishReason = 'stop'

  const emit = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`
  const at = () => ({ output_index: response.output.length })

  const add = (item: any) => emit('response.output_item.added', { ...at(), item })
  const finishItem = (item: any) => {
    const out = emit('response.output_item.done', { ...at(), item })
    response.output.push(item)
    return out
  }

  const close = () => {
    if (!open) return ''
    const { type, id, text } = open
    open = undefined
    const where = { item_id: id, ...at() }
    if (type === 'reasoning') {
      const part = { type: 'summary_text', text }
      return emit('response.reasoning_summary_text.done', { ...where, summary_index: 0, text })
        + emit('response.reasoning_summary_part.done', { ...where, summary_index: 0, part })
        + finishItem({ type, id, summary: [part] })
    }
    const part = { type: 'output_text', text, annotations: [] }
    return emit('response.output_text.done', { ...where, content_index: 0, text })
      + emit('response.content_part.done', { ...where, content_index: 0, part })
      + finishItem({ type, id, role: 'assistant', status: 'completed', content: [part] })
  }

  const delta = (type: 'message' | 'reasoning', text: string) => {
    let out = ''
    if (open?.type !== type) {
      out += close()
      open = { type, id: newId(type === 'message' ? 'msg' : 'rs'), text: '' }
      const where = { item_id: open.id, ...at() }
      out += type === 'reasoning'
        ? add({ type, id: open.id, summary: [] })
          + emit('response.reasoning_summary_part.added', { ...where, summary_index: 0, part: { type: 'summary_text', text: '' } })
        : add({ type, id: open.id, role: 'assistant', status: 'in_progress', content: [] })
          + emit('response.content_part.added', { ...where, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
    }
    open.text += text
    const where = { item_id: open.id, ...at(), delta: text }
    return out + (type === 'reasoning'
      ? emit('response.reasoning_summary_text.delta', { ...where, summary_index: 0 })
      : emit('response.output_text.delta', { ...where, content_index: 0 }))
  }

  const tool = (call: ToolCall) => {
    const origin = origins.get(call.name) ?? { kind: 'function' as const, name: call.name }
    const callId = call.id || newId('call')
    const common = { call_id: callId, status: 'completed' }
    const named = { name: origin.name, ...(origin.namespace && { namespace: origin.namespace }) }
    const out = close()
    if (origin.kind === 'local_shell') {
      const item = { type: 'local_shell_call', id: newId('lsh'), ...common, action: { type: 'exec', ...readArgs(call.args) } }
      return out + add({ ...item, status: 'in_progress' }) + finishItem(item)
    }
    const custom = origin.kind === 'custom'
    const id = newId(custom ? 'ctc' : 'fc')
    const wrapped = custom ? readArgs(call.args)?.input : undefined
    // A model that ignored the wrapper and sent the raw text still gets its call through.
    const value: string = custom ? (typeof wrapped === 'string' ? wrapped : call.args) : call.args
    const field = custom ? 'input' : 'arguments'
    const event = custom ? 'response.custom_tool_call_input' : 'response.function_call_arguments'
    const item = { type: custom ? 'custom_tool_call' : 'function_call', id, ...common, ...named, [field]: value }
    return out + add({ ...item, status: 'in_progress', [field]: '' })
      + emit(`${event}.delta`, { item_id: id, call_id: callId, ...at(), delta: value })
      + emit(`${event}.done`, { item_id: id, ...at(), [field]: value })
      + finishItem(item)
  }

  const errorBody = (failure: Failure) => {
    const code = failure.kind === 'context' ? 'context_length_exceeded'
      : failure.kind === 'quota' || failure.kind === 'billing' ? 'insufficient_quota'
      : failure.kind === 'rate' ? 'rate_limit_exceeded'
      : failure.kind === 'model' ? 'model_not_found'
      : failure.kind === 'request' ? 'invalid_prompt'
      : 'server_error'
    const type = failure.kind === 'context' || failure.kind === 'request' || failure.kind === 'model' ? 'invalid_request_error' : code
    return { error: { message: failure.message, type, code } }
  }

  return {
    ping: ': ping\n\n',
    start: () => emit('response.created', { response }) + emit('response.in_progress', { response }),
    push(event: ChatEvent) {
      if (event.type === 'text') return delta('message', event.text)
      if (event.type === 'reasoning') return delta('reasoning', event.text)
      if (event.type === 'tool') return tool(event.call)
      if (event.type === 'usage') usage = event.usage
      else reason = event.reason
      return ''
    },
    done() {
      const out = close()
      const cut = reason === 'length' ? 'max_output_tokens' : reason === 'filter' ? 'content_filter' : undefined
      response.status = cut ? 'incomplete' : 'completed'
      Object.assign(response, {
        ...(cut && { incomplete_details: { reason: cut } }),
        usage: {
          input_tokens: usage?.input ?? 0,
          input_tokens_details: { cached_tokens: usage?.cached ?? 0 },
          output_tokens: usage?.output ?? 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: (usage?.input ?? 0) + (usage?.output ?? 0),
        },
      })
      return out + emit(`response.${response.status}`, { response })
    },
    fail(failure) {
      const { code, message } = errorBody(failure).error
      return emit('response.failed', { response: { ...response, status: 'failed', error: { code, message } } })
    },
    result: () => response,
    errorBody,
  }
}
