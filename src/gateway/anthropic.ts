import type { ChatEvent, ChatMessage, ChatRequest, ToolCall } from '../types.ts'
import { isObject } from './openai.ts'
import type { Protocol } from './upstream.ts'

const DEFAULT_MAX_TOKENS = 8192
const CACHE = { cache_control: { type: 'ephemeral' } }

type Block = { type: string, [field: string]: unknown }

export const anthropic: Protocol = {
  optional: {
    effort: /output_config(?!\.format)|effort/,
    jsonSchema: /output_config(?!\.effort)|output_format|json_schema/,
    temperature: /temperature/,
    topP: /top_p/,
    toolChoice: /tool_choice/,
  },

  build({ config, spec }, request, key) {
    const { tools, toolChoice, jsonSchema, effort } = request
    const withTools = spec.tools !== false && !!tools?.length
    const system = request.messages.filter(message => message.role === 'system').flatMap(message => toBlocks(message.content))
    const output = {
      ...(effort && { effort: effort === 'none' || effort === 'minimal' ? 'low' : effort }),
      ...(typeof jsonSchema === 'object' && { format: { type: 'json_schema', schema: jsonSchema.schema } }),
    }
    return {
      url: `${config.baseUrl.replace(/\/+$/, '')}/v1/messages`,
      headers: { 'anthropic-version': '2023-06-01', ...(key && { 'x-api-key': key }) },
      body: {
        model: spec.id,
        max_tokens: Math.min(request.maxTokens ?? spec.output ?? DEFAULT_MAX_TOKENS, spec.output ?? Infinity),
        stream: true,
        ...(system.length && { system: cacheLast(system) }),
        messages: toTurns(request.messages),
        ...(withTools && {
          tools: cacheLast(tools.map(({ name, description, parameters }) => (
            { name, ...(description && { description }), input_schema: { type: 'object', ...parameters } }))),
        }),
        ...(withTools && toolChoice && { tool_choice: toToolChoice(toolChoice) }),
        ...(request.temperature !== undefined && { temperature: Math.min(request.temperature, 1) }),
        ...(request.topP !== undefined && { top_p: request.topP }),
        ...(request.stop?.length && { stop_sequences: request.stop }),
        ...(Object.keys(output).length && { output_config: output }),
      },
    }
  },

  async *decode(chunks, finishing) {
    const open = new Map<number, ToolCall & { input: unknown }>()
    let called = false
    let reason: string | undefined
    let usage: any
    const close = (index: number): ChatEvent => {
      const { id, name, args, input } = open.get(index)!
      open.delete(index)
      called = true
      return { type: 'tool', call: { id, name, args: args || JSON.stringify(input ?? {}) } }
    }
    for await (const chunk of chunks) {
      const reported = chunk.message?.usage ?? chunk.usage
      if (reported) usage = { ...usage, ...Object.fromEntries(Object.entries(reported).filter(([, value]) => value !== null)) }
      // A server that ignores `stream` sends the whole message at once.
      const blocks = chunk.type === 'content_block_start' ? [chunk.content_block] : chunk.type === 'message' ? chunk.content : []
      for (const [position, block] of blocks.entries()) {
        const index = chunk.index ?? position
        if (block.type === 'text' && block.text) yield { type: 'text', text: block.text }
        if (block.type === 'thinking' && block.thinking) yield { type: 'reasoning', text: block.thinking }
        if (block.type === 'tool_use') open.set(index, { id: block.id, name: block.name, args: '', input: block.input })
      }
      if (chunk.type === 'content_block_delta') {
        const { delta } = chunk
        const call = open.get(chunk.index)
        if (delta.type === 'text_delta' && delta.text) yield { type: 'text', text: delta.text }
        if (delta.type === 'thinking_delta' && delta.thinking) yield { type: 'reasoning', text: delta.thinking }
        if (delta.type === 'input_json_delta' && call) call.args += delta.partial_json
      }
      if (chunk.type === 'content_block_stop' && open.has(chunk.index)) yield close(chunk.index)
      reason = chunk.delta?.stop_reason ?? chunk.stop_reason ?? reason
      if (chunk.type === 'message_stop') reason ??= 'end_turn'
      if (reason) finishing()
      if (chunk.type === 'message_stop') break
    }
    if (!reason) return
    for (const index of [...open.keys()]) yield close(index)
    if (usage) {
      const cached = usage.cache_read_input_tokens
      const input = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (cached ?? 0)
      yield { type: 'usage', usage: { input, output: usage.output_tokens ?? 0, ...(cached && { cached }) } }
    }
    yield { type: 'finish', reason: REASONS[reason] ?? (called ? 'tool_calls' : 'stop') }
  },
}

const REASONS: Record<string, 'length' | 'filter'> = {
  max_tokens: 'length', model_context_window_exceeded: 'length', refusal: 'filter',
}

// ---------- request ----------

function cacheLast<T extends object>(items: T[]): object[] {
  return items.map((item, index) => index === items.length - 1 ? { ...item, ...CACHE } : item)
}

function toToolChoice(choice: NonNullable<ChatRequest['toolChoice']>): object {
  if (typeof choice === 'object') return { type: 'tool', name: choice.name }
  return { type: choice === 'required' ? 'any' : choice }
}

// The API rejects blank text blocks.
function toBlocks(content: ChatMessage['content']): Block[] {
  const parts = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content
  return parts.flatMap((part): Block[] => {
    if (part.type === 'text') return part.text.trim() ? [{ type: 'text', text: part.text }] : []
    const { url } = part.image_url
    const [, type, data] = /^data:([^;,]+);base64,(.*)$/s.exec(url) ?? []
    return [{ type: 'image', source: type ? { type: 'base64', media_type: type, data } : { type: 'url', url } }]
  })
}

// Other providers issue ids such as "functions.bash:0", which this API rejects.
const toId = (id: string) => id.replace(/[^\w-]/g, '_')

function toTurns(messages: ChatMessage[]): { role: string, content: Block[] }[] {
  const turns: { role: string, content: Block[] }[] = []
  for (const message of messages) {
    if (message.role === 'system') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const blocks = toBlocks(message.content)
    const content = message.role === 'tool'
      ? [{ type: 'tool_result', tool_use_id: toId(message.toolCallId ?? ''), ...(blocks.length && { content: blocks }) }]
      : [...blocks, ...(message.toolCalls ?? []).map(({ id, name, args }) => (
        { type: 'tool_use', id: toId(id), name, input: isObject(args) ? JSON.parse(args) : {} }))]
    if (!content.length) continue
    const last = turns.at(-1)
    if (last?.role === role) last.content.push(...content)
    else turns.push({ role, content })
  }
  for (const turn of turns) {
    const isResult = (block: Block) => block.type === 'tool_result'
    turn.content = [...turn.content.filter(isResult), ...turn.content.filter(block => !isResult(block))]
  }
  return turns
}
