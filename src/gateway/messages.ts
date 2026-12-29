import type { ServerResponse } from 'node:http'
import type { ChatEvent, ChatMessage, ChatPart, ChatRequest, ChatTool, Failure, Usage } from '../types.ts'
import { badRequest, content, emptySchema, newId, placeholder, relay, textPart } from './chat.ts'
import type { FinishReason, GatewayEvents, Protocol, RespondOptions } from './chat.ts'

export interface MessagesMeta { thinking: boolean }

const DROPPED = new Set(['thinking', 'redacted_thinking', 'server_tool_use', 'web_search_tool_result', 'web_fetch_tool_result'])

const blocksOf = (value: any): any[] => typeof value === 'string' ? [{ type: 'text', text: value }] : Array.isArray(value) ? value : []

function readPart(block: any): ChatPart {
  if (block?.type === 'text') return textPart(block.text)
  const source = block?.type === 'image' ? block.source : undefined
  const url = source?.type === 'base64' ? `data:${source.media_type};base64,${source.data}` : source?.url
  return url ? { type: 'image_url', image_url: { url } } : placeholder(block?.type)
}

function readMessage(message: any): ChatMessage[] {
  const blocks = blocksOf(message?.content).filter(block => !DROPPED.has(block?.type))
  if (message?.role === 'system') return [{ role: 'system', content: content(blocks.map(readPart)) }]
  if (message?.role === 'assistant') {
    const toolCalls = blocks.filter(block => block?.type === 'tool_use')
      .map(block => ({ id: String(block.id ?? ''), name: String(block.name ?? ''), args: JSON.stringify(block.input ?? {}) }))
    const parts = blocks.filter(block => block?.type !== 'tool_use').map(readPart)
    if (!parts.length && !toolCalls.length) return []
    const reasoning = blocksOf(message.content).filter(block => block?.type === 'thinking').map(block => block.thinking).join('\n')
    return [{ role: 'assistant', content: content(parts), ...(reasoning && { reasoning }), ...(toolCalls.length && { toolCalls }) }]
  }
  // Tool results must directly follow the assistant calls, so they go before the rest of the user turn.
  const results: ChatMessage[] = blocks.filter(block => block?.type === 'tool_result').map(block => {
    const parts = blocksOf(block.content).map(readPart)
    if (block.is_error) parts.unshift(textPart('[инструмент вернул ошибку]'))
    return { role: 'tool', toolCallId: String(block.tool_use_id ?? ''), content: content(parts) }
  })
  const rest = blocks.filter(block => block?.type !== 'tool_result').map(readPart)
  return rest.length ? [...results, { role: 'user', content: content(rest) }] : results
}

export function parse(body: any): { request: ChatRequest, stream: boolean, meta: MessagesMeta } {
  if (!Array.isArray(body?.messages)) throw badRequest('В запросе нет списка messages')
  // Claude Code's billing line changes between requests and would break prompt caching upstream.
  const system = blocksOf(body.system).filter(block => !String(block?.text).startsWith('x-anthropic-billing-header:')).map(readPart)
  const messages: ChatMessage[] = [
    ...(system.length ? [{ role: 'system' as const, content: content(system) }] : []),
    ...body.messages.flatMap(readMessage),
  ]
  const tools: ChatTool[] = (body.tools ?? [])
    .filter((tool: any) => tool?.name && (!tool.type || tool.type === 'custom'))
    .map((tool: any) => ({
      name: tool.name,
      ...(tool.description && { description: tool.description }),
      parameters: tool.input_schema ?? emptySchema(),
    }))
  const choice = body.tool_choice
  const effort = body.output_config?.effort
  const format = body.output_config?.format
  const request: ChatRequest = {
    model: String(body.model ?? ''),
    messages,
    ...(tools.length && { tools }),
    ...(tools.length && choice?.type === 'auto' && { toolChoice: 'auto' as const }),
    ...(tools.length && choice?.type === 'any' && { toolChoice: 'required' as const }),
    ...(tools.length && choice?.type === 'none' && { toolChoice: 'none' as const }),
    ...(tools.length && choice?.type === 'tool' && { toolChoice: { name: choice.name } }),
    ...(body.max_tokens != null && { maxTokens: body.max_tokens }),
    ...(body.temperature != null && { temperature: body.temperature }),
    ...(body.top_p != null && { topP: body.top_p }),
    ...(body.stop_sequences?.length && { stop: body.stop_sequences }),
    ...(effort && { effort }),
    ...(format?.type === 'json_schema' && format.schema && { jsonSchema: { name: 'response', schema: format.schema } }),
  }
  const thinking = body.thinking?.type === 'enabled' || body.thinking?.type === 'adaptive'
  return { request, stream: body.stream === true, meta: { thinking } }
}

export function countTokens(body: any): { input_tokens: number } {
  const { messages, tools = [] } = parse(body).request
  const texts = messages.flatMap(message => [
    ...(typeof message.content === 'string' ? [message.content] : message.content.map(part => part.type === 'text' ? part.text : '')),
    ...(message.toolCalls ?? []).flatMap(call => [call.name, call.args]),
  ])
  texts.push(...tools.map(tool => JSON.stringify(tool)))
  return { input_tokens: Math.ceil(texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0) / 4) }
}

export function respond(res: ServerResponse, events: GatewayEvents, options: RespondOptions<MessagesMeta>): Promise<void> {
  return relay(res, events, protocol(options.model, options.meta?.thinking ?? false), options)
}

// Unparsable arguments still reach the client, so its schema check can tell the model what went wrong.
function toolInput(args: string): object {
  try {
    const value = JSON.parse(args || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {}
  return { invalid_arguments: args }
}

function protocol(model: string, thinking: boolean): Protocol {
  const id = newId('msg')
  const blocks: any[] = []
  let open: 'text' | 'thinking' | undefined
  let usage: Usage | undefined
  let reason: FinishReason = 'stop'

  const emit = (type: string, data: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const index = () => blocks.length - 1
  const close = () => {
    if (!open) return ''
    open = undefined
    return emit('content_block_stop', { index: index() })
  }
  const delta = (type: 'text' | 'thinking', text: string) => {
    let out = ''
    if (open !== type) {
      out += close()
      const block = type === 'text' ? { type, text: '' } : { type, thinking: '', signature: '' }
      blocks.push({ ...block })
      open = type
      out += emit('content_block_start', { index: index(), content_block: block })
    }
    blocks[index()][type] += text
    return out + emit('content_block_delta', { index: index(), delta: { type: `${type}_delta`, [type]: text } })
  }
  const stopReason = () => reason === 'length' ? 'max_tokens'
    : reason === 'filter' ? 'refusal'
    : reason === 'tool_calls' || blocks.some(block => block.type === 'tool_use') ? 'tool_use'
    : 'end_turn'
  // Anthropic counts cached tokens apart from input_tokens.
  const tokens = () => ({
    input_tokens: Math.max(0, (usage?.input ?? 0) - (usage?.cached ?? 0)),
    output_tokens: usage?.output ?? 0,
    cache_read_input_tokens: usage?.cached ?? 0,
    cache_creation_input_tokens: 0,
  })
  const message = () => ({ id, type: 'message', role: 'assistant', model, content: [] as any[], stop_reason: null as string | null, stop_sequence: null, usage: tokens() })

  const errorBody = (failure: Failure) => {
    const type = failure.kind === 'context' || failure.kind === 'request' ? 'invalid_request_error'
      : failure.kind === 'model' ? 'not_found_error'
      : failure.kind === 'quota' || failure.kind === 'billing' || failure.kind === 'rate' ? 'rate_limit_error'
      : failure.kind === 'overloaded' ? 'overloaded_error'
      : 'api_error'
    const text = failure.kind === 'context' && !failure.message.startsWith('prompt is too long')
      ? `prompt is too long: ${failure.message}` : failure.message
    return { type: 'error', error: { type, message: text } }
  }

  return {
    ping: emit('ping'),
    start: () => emit('message_start', { message: message() }) + emit('ping'),
    push(event: ChatEvent) {
      if (event.type === 'text') return delta('text', event.text)
      if (event.type === 'reasoning') return thinking ? delta('thinking', event.text) : ''
      if (event.type === 'tool') {
        const out = close()
        const block = { type: 'tool_use', id: event.call.id || newId('toolu'), name: event.call.name, input: toolInput(event.call.args) }
        blocks.push(block)
        return out
          + emit('content_block_start', { index: index(), content_block: { ...block, input: {} } })
          + emit('content_block_delta', { index: index(), delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
          + emit('content_block_stop', { index: index() })
      }
      if (event.type === 'usage') usage = event.usage
      else reason = event.reason
      return ''
    },
    done: () => close()
      + emit('message_delta', { delta: { stop_reason: stopReason(), stop_sequence: null }, usage: tokens() })
      + emit('message_stop'),
    fail: failure => emit('error', { error: errorBody(failure).error }),
    result: () => ({ ...message(), content: blocks, stop_reason: stopReason() }),
    errorBody,
  }
}
