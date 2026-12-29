import { GatewayError } from '../types.ts'
import type { ChatMessage, ChatPart, ChatRequest, ChatTool, ToolCall } from '../types.ts'
import type { Protocol } from './upstream.ts'

const NO_REASONING = '(reasoning not recorded)'

export const openai: Protocol = {
  optional: {
    effort: /reasoning[_.]effort/,
    temperature: /temperature/,
    topP: /top_p/,
    jsonSchema: /response_format|json_schema/,
    toolChoice: /tool_choice/,
  },

  build({ config, spec }, request, key) {
    const { tools, toolChoice, maxTokens, jsonSchema, effort } = request
    const withTools = spec.tools !== false && !!tools?.length
    return {
      url: `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`,
      headers: { ...(key && { authorization: `Bearer ${key}` }) },
      body: {
        model: spec.id,
        messages: toMessages(request.messages, spec.reasoningField),
        stream: true,
        stream_options: { include_usage: true },
        ...(maxTokens !== undefined && { max_tokens: Math.min(maxTokens, spec.output ?? Infinity) }),
        ...(withTools && { tools: tools.map(toTool) }),
        ...(withTools && toolChoice && { tool_choice: typeof toolChoice === 'string' ? toolChoice : { type: 'function', function: toolChoice } }),
        ...(request.temperature !== undefined && { temperature: request.temperature }),
        ...(request.topP !== undefined && { top_p: request.topP }),
        ...(request.stop?.length && { stop: request.stop }),
        ...(jsonSchema && { response_format: jsonSchema === 'object' ? { type: 'json_object' } : { type: 'json_schema', json_schema: jsonSchema } }),
        ...(effort && { reasoning_effort: effort }),
      },
    }
  },

  async *decode(chunks, finishing) {
    const calls: Draft[] = []
    let reason: string | undefined
    let usage: any
    for await (const chunk of chunks) {
      const choice = chunk.choices?.[0]
      usage = chunk.usage ?? choice?.usage ?? usage
      if (!choice) continue
      const delta = choice.delta ?? choice.message ?? {}
      const reasoning = delta.reasoning_content || delta.reasoning
      if (reasoning && typeof reasoning === 'string') yield { type: 'reasoning', text: reasoning }
      const text = delta.content || delta.refusal
      if (text && typeof text === 'string') yield { type: 'text', text }
      for (const part of delta.tool_calls ?? []) {
        if (!collect(calls, part)) continue
        for (const call of calls.slice(0, -1)) if (!call.sent && isObject(call.args)) yield send(call)
      }
      if (choice.finish_reason) {
        reason = String(choice.finish_reason)
        if (reason.includes('error')) throw new GatewayError({ kind: 'network', message: 'Сервис оборвал ответ', scope: 'model' })
        finishing()
      }
    }
    if (!reason) return
    for (const call of calls) if (!call.sent) yield send(call)
    if (usage) {
      const cached = usage.prompt_tokens_details?.cached_tokens
      yield { type: 'usage', usage: { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0, ...(cached && { cached }) } }
    }
    yield { type: 'finish', reason: REASONS[reason] ?? (calls.length ? 'tool_calls' : 'stop') }
  },
}

const REASONS: Record<string, 'length' | 'filter'> = {
  length: 'length', max_tokens: 'length', content_filter: 'filter', sensitive: 'filter',
}

// ---------- answer ----------

interface Draft extends ToolCall { index?: number, sent?: boolean }

export function isObject(json: string): boolean {
  try {
    const value = JSON.parse(json)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  } catch {
    return false
  }
}

function send(draft: Draft) {
  draft.sent = true
  return { type: 'tool' as const, call: { id: draft.id, name: draft.name, args: draft.args } }
}

// Returns true when the part starts a new call. Index and id may both be missing, and some servers give every call index 0.
function collect(calls: Draft[], part: any): boolean {
  const index: number | undefined = part.index ?? undefined
  const id: string = part.id || ''
  const name: string = part.function?.name || ''
  const raw = part.function?.arguments ?? ''
  const args: string = typeof raw === 'string' ? raw : JSON.stringify(raw)
  const current = index !== undefined
    ? calls.findLast(call => call.index === index)
    : (id && calls.findLast(call => call.id === id)) || calls.at(-1)
  const same = current && (!name || (id && current.id ? id === current.id : name === current.name && !isObject(current.args)))
  if (!same) {
    calls.push({ index, id, name, args })
    return true
  }
  current.id ||= id
  current.name ||= name
  current.args += args
  return false
}

// ---------- request ----------

function toTool({ name, description, parameters }: ChatTool) {
  return { type: 'function', function: { name, ...(description && { description }), parameters } }
}

function toMessages(messages: ChatMessage[], reasoningField: string | undefined): object[] {
  // Some chat templates accept only one system message, and only at the beginning.
  const system = messages.filter(message => message.role === 'system').map(message => plainText(message.content)).join('\n\n')
  const result: object[] = system ? [{ role: 'system', content: system }] : []
  let images: ChatPart[] = []
  // Tool messages may hold only text here, so their images follow as a user message after the last result.
  const flushImages = () => {
    if (images.length) result.push({ role: 'user', content: [{ type: 'text', text: 'Images from the tool results above:' }, ...images] })
    images = []
  }
  for (const message of messages) {
    const { role, content } = message
    if (role === 'system') continue
    if (role === 'tool') {
      if (typeof content !== 'string') images.push(...content.filter(part => part.type === 'image_url'))
      result.push({ role, tool_call_id: message.toolCallId, content: plainText(content) })
      continue
    }
    flushImages()
    if (role !== 'assistant') {
      const hasImages = typeof content !== 'string' && content.some(part => part.type === 'image_url')
      result.push({ role, content: hasImages ? content : plainText(content) })
      continue
    }
    const calls = message.toolCalls?.map(({ id, name, args }) => ({ id, type: 'function', function: { name, arguments: args || '{}' } }))
    // Thinking models refuse a tool call without this field, and the call may come from a model that sent no reasoning.
    const reasoning = message.reasoning || (calls?.length && NO_REASONING)
    result.push({
      role,
      content: plainText(content) || (calls?.length ? null : ''),
      ...(calls?.length && { tool_calls: calls }),
      ...(reasoningField && reasoning && { [reasoningField]: reasoning }),
    })
  }
  flushImages()
  return result
}

function plainText(content: ChatMessage['content']): string {
  return typeof content === 'string' ? content : content.flatMap(part => part.type === 'text' ? part.text : []).join('\n')
}
