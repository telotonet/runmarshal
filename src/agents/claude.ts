import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { classifyText } from '../classify.ts'
import { getConfig, parseJsonc } from '../config.ts'
import { closedFolders, shellPatterns } from '../permit.ts'
import { viaGateway } from '../policy.ts'
import { redact } from '../secrets.ts'
import type { AgentConfig, AgentDriver, AgentEvent, Failure, Helper, LimitWindow, RunRequest, Usage } from '../types.ts'
import { projectRoot } from '../skill-files.ts'
import { skillFlags, withSkills } from '../skills.ts'
import { claudeLogin } from './login.ts'
import { binary, childEnv, clip, crashed, drive, parseLine, plus, privateFile, summarize } from './process.ts'

const MAX_RETRIES = 5
const WINDOWS: Record<string, string> = { five_hour: '5h', seven_day: 'week', seven_day_opus: 'week opus', seven_day_sonnet: 'week sonnet' }

const STATES: Record<string, Helper['state']> = { completed: 'done', failed: 'failed', killed: 'failed', stopped: 'failed' }

/** The helpers of one run, as its stream tells of them. */
function crowd() {
  const byCall = new Map<string, string>()   // the call that has started a helper -> its id
  const callers = new Map<string, string>()  // a call -> the helper that has made it
  const awaited = new Map<string, { nested: boolean, over?: true }>() // helpers whose host waits for the answer; nested: the host is a helper too
  const heard = new Set<string>()            // helpers whose own words and deeds come here
  const known = new Set<string>()
  const say = (id: string, patch: Extract<AgentEvent, { type: 'helper' }>['patch']): AgentEvent => {
    known.add(id)
    return { type: 'helper', id, patch }
  }
  // How many the agent itself still waits for.
  const waits = (): AgentEvent[] => {
    const count = [...awaited.values()].filter(({ nested, over }) => !nested && !over).length
    return count ? [{ type: 'waits', on: 'helpers', count }] : []
  }
  return {
    known,
    /** Whose message it is. A helper nobody has announced is introduced: older versions do not do it. */
    speaker(message: any): { helper?: string, events: AgentEvent[] } {
      const call = message.parent_tool_use_id
      if (!call) return { events: [] }
      const helper: string = message.agent_id ?? byCall.get(call) ?? call
      heard.add(helper)
      if (known.has(helper)) return { helper, events: [] }
      byCall.set(call, helper)
      awaited.set(helper, { nested: callers.has(call) })
      return { helper, events: [say(helper, { state: 'working', ...(message.task_description && { name: redact(message.task_description) }) })] }
    },
    called(call: string, helper?: string): void {
      if (helper) callers.set(call, helper)
    },
    /** The host has got the answer he was waiting for. */
    answered(call: string, ok: boolean, output: string): AgentEvent[] {
      const id = byCall.get(call), it = id === undefined ? undefined : awaited.get(id)
      if (id === undefined || !it) return []
      awaited.delete(id)
      return [say(id, { state: ok ? 'done' : 'failed', result: output }), ...(it.nested || it.over ? [] : waits())]
    },
    /** What the program itself says about its background work. A command that runs in the background is no helper. */
    task(message: any): AgentEvent[] {
      const { subtype, task_id: id, tool_use_id: call } = message
      if (subtype === 'task_started' && (message.subagent_type || /agent|teammate/.test(message.task_type ?? ''))) {
        const parent = callers.get(call)
        if (call) byCall.set(call, id)
        if (!message.is_backgrounded) awaited.set(id, { nested: parent !== undefined })
        return [
          say(id, { name: redact(message.description || message.subagent_type), state: 'working', ...(message.prompt && { asked: redact(message.prompt) }), ...(parent && { parent }) }),
          ...(message.is_backgrounded || parent ? [] : waits()),
        ]
      }
      if (!known.has(id)) return []
      if (subtype === 'task_progress' && message.last_tool_name && !heard.has(id)) {
        const summary = redact(String(message.description ?? '')).replace(/^\w+ing /, '')
        return [{ type: 'tool', name: message.last_tool_name, summary, helper: id }, { type: 'tool_end', ok: true, helper: id }]
      }
      if (subtype === 'task_updated' && message.patch?.is_backgrounded) awaited.delete(id)
      const state = STATES[subtype === 'task_updated' ? message.patch?.status : subtype === 'task_notification' ? message.status : '']
      if (!state) return []
      const it = awaited.get(id), fewer = it && !it.nested && !it.over
      if (it) it.over = true
      return [say(id, { state, ...(message.summary && { result: redact(message.summary) }) }), ...(fewer ? waits() : [])]
    },
  }
}

/** The stream gives exact numbers only at the end. Until then: what every answer has read is told, what it has written is guessed by its length. */
function meter() {
  const sums = new Map<string | undefined, { tokens: number, answer?: string }>()
  let thought = 0
  let fresh = 0 // of all since the last exact number
  return {
    fresh: (): Usage => ({ input: Math.round(fresh), output: 0 }),
    settle(): void { fresh = 0 },
    think(tokens: number): void { thought += tokens },
    count({ id, usage, content = [] }: any, helper?: string): AgentEvent {
      const sum = sums.get(helper) ?? { tokens: 0 }
      sums.set(helper, sum)
      const before = sum.tokens
      if (id === undefined || sum.answer !== id) sum.tokens += (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0)
      sum.answer = id
      for (const part of content) {
        const written = (part.text ?? part.thinking ?? (part.input ? JSON.stringify(part.input) : '')).length / 4
        const known = part.type === 'thinking' && helper === undefined ? thought : 0
        if (known) thought = 0
        sum.tokens += Math.max(written, known)
      }
      fresh += sum.tokens - before
      return { type: 'spent', spent: { tokens: Math.round(sum.tokens), about: true }, ...(helper !== undefined && { helper }) }
    },
  }
}

// Only what the owner has set up himself: a project could bring a server of its own under an allowed name.
function ownServers(config: AgentConfig, request: RunRequest): [name: string, server: unknown][] {
  const file = join(childEnv(config, request).CLAUDE_CONFIG_DIR || homedir(), '.claude.json')
  // Not JSON.parse: its error quotes the text around the mistake, and that may be a key.
  const own: any = existsSync(file) ? parseJsonc(readFileSync(file, 'utf8')) : {}
  return Object.entries({ ...own.mcpServers, ...own.projects?.[request.dir]?.mcpServers })
}

/** Of two flags with settings Claude Code obeys only the last, so ours are laid over those of the owner.
 *  Arrays add up and nested objects merge, so his own rules and plugins stay in place next to ours. */
function merge(his: any, ours: any): any {
  if (Array.isArray(ours)) return [...(Array.isArray(his) ? his : []), ...ours]
  if (ours && typeof ours === 'object' && !Array.isArray(ours)) {
    const base = his && typeof his === 'object' && !Array.isArray(his) ? his : {}
    const keys = [...new Set([...Object.keys(base), ...Object.keys(ours)])]
    return Object.fromEntries(keys.map(key => [key, key in ours ? merge(base[key], ours[key]) : base[key]]))
  }
  return ours
}

function withSettings(args: string[], ours: Record<string, any>, dir: string): { args: string[], file?: string } {
  if (!Object.keys(ours).length) return { args }
  const rest: string[] = []
  let own: string | undefined
  for (let index = 0; index < args.length; index++) {
    const [flag, value] = /^(--settings)(?:=([\s\S]*))?$/.exec(args[index])?.slice(1) ?? []
    if (!flag) rest.push(args[index])
    else own = value ?? args[++index]
  }
  let his: Record<string, any> = {}
  if (own !== undefined) try {
    his = parseJsonc(own.trimStart().startsWith('{') ? own : readFileSync(resolve(dir, own), 'utf8')) as Record<string, any>
  } catch {
    throw new Error('не прочитать настройки, которые названы в --settings. Без них умения не закрыть, поэтому шаг не начат')
  }
  const joined = Object.fromEntries(Object.entries(ours).map(([key, value]) => [key, merge(his[key], value)]))
  const file = privateFile({ ...his, ...joined })
  return { args: [...rest, '--settings', file], file }
}

/** Reads of the service and of other tasks' copies, closed by Claude Code's own deny rules. */
function accessRules(request: RunRequest): Record<string, any> {
  const open = [request.skills?.dir, ...request.materials ?? []].filter((path): path is string => !!path)
  const deny = [...new Set(closedFolders(request.dir, request.reads, open).flatMap(path => {
    const abs = path.replaceAll('\\', '/').replace(/\/+$/, '')
    const body = abs.startsWith('/') ? abs.slice(1) : abs
    return [`Read(//${body})`, `Read(//${body}/**)`]
  }))]
  return { permissions: { deny: [...deny, ...shellPatterns(request.dir, request.reads, open).map(seen => `Bash(${seen})`)] } }
}

/** Behind the gateway stand models of other companies, and the common instructions of the owner are not meant for them. Those of the project stay. */
function closedRules(config: AgentConfig, dir: string): { claudeMdExcludes?: string[] } {
  if (!viaGateway(getConfig(), config)) return {}
  const root = projectRoot(getConfig(), dir)
  return { claudeMdExcludes: [root === undefined ? '/**' : `!${root.replace(/[\\*?[\]{}()!+@|]/g, '\\$&')}/**`] }
}

// There is a result after every round of work, and a helper that has finished in the background begins a new round. `usage` leaves the helpers out,
// and `total_cost_usd` is the sum of the whole session, so both serve only when an older version gives nothing better.
function counted(message: any, before?: { usage: Usage, cost: number, exact: boolean }) {
  const { usage = { input: 0, output: 0, cached: 0 }, cost = 0 } = before ?? {}
  const models: any[] | undefined = message.model_usage_since_last_result && Object.values(message.model_usage_since_last_result)
  if (models) {
    const all = models.map(({ inputTokens = 0, outputTokens = 0, cacheReadInputTokens = 0, cacheCreationInputTokens = 0 }) =>
      ({ input: inputTokens + cacheCreationInputTokens + cacheReadInputTokens, output: outputTokens, cached: cacheReadInputTokens }))
    return { usage: all.reduce(plus, usage), cost: models.reduce((sum, { costUSD = 0 }) => sum + costUSD, cost), exact: true }
  }
  if (!message.usage) return before
  const { input_tokens = 0, output_tokens = 0, cache_read_input_tokens: cached = 0, cache_creation_input_tokens = 0 } = message.usage
  return { usage: plus(usage, { input: input_tokens + cache_creation_input_tokens + cached, output: output_tokens, cached }), cost: message.total_cost_usd, exact: false }
}

export const claude: AgentDriver = {
  servers: async (config, request) => ownServers(config, request).map(([name]) => name),
  login: config => claudeLogin(config),
  async *run(_id, config, request) {
    const files: string[] = []
    const skills = request.skills && skillFlags('claude', request.skills)
    const argv = (args: string[], servers?: string) => [binary('claude', config), '-p', '--output-format', 'stream-json', '--verbose',
      '--strict-mcp-config', ...(servers ? ['--mcp-config', servers] : []),
      ...(config.model ? ['--model', config.model] : []),
      ...(request.resume ? ['--resume', request.resume] : []),
      ...(request.reads ?? []).flatMap(dir => ['--add-dir', dir]),
      ...skills?.args ?? [],
      ...args,
      // A deny rule holds even when the owner's flags skip all permissions.
      ...(request.readonly ? ['--disallowedTools', 'Edit,Write,NotebookEdit'] : [])]
    let session: string | undefined
    let limit: Failure | undefined
    let failure: Failure | undefined
    let finished = false
    const helpers = crowd()
    const estimate = meter()
    let spent: { usage: Usage, cost: number, exact: boolean } | undefined
    let loose = false // something was said after the last count

    const start = () => {
      const servers = request.tools?.length ? privateFile({ mcpServers: Object.fromEntries(ownServers(config, request).filter(([name]) => request.tools!.includes(name))) }) : undefined
      if (servers) files.push(servers)
      const { args, file } = withSettings(config.args ?? [], { ...skills?.settings, ...closedRules(config, request.dir), ...accessRules(request) }, request.dir)
      if (file) files.push(file)
      return { argv: argv(args, servers), env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_FORWARD_SUBAGENT_TEXT: '1', ...skills?.env } }
    }
    const events = drive(start, config, request, withSkills(request.prompt, skills), {
      line(text) {
        const message = parseLine(text)
        if (!message) return {}
        const events: AgentEvent[] = []
        if (message.type === 'system' && message.subtype === 'init' && message.session_id !== session) {
          session = message.session_id
          events.push({ type: 'session', id: message.session_id })
        } else if (message.type === 'system' && message.subtype === 'api_retry' && message.attempt >= MAX_RETRIES) {
          const status = message.error_status ?? undefined
          const reason = status === undefined && message.error === 'unknown' ? 'connection error' : message.error
          return { stop: limit ?? classifyText(`API error ${status ?? ''}: ${reason}`, { status, type: message.error }) }
        } else if (message.type === 'rate_limit_event') {
          const info = message.rate_limit_info ?? {}
          const resetAt = info.resetsAt ? info.resetsAt * 1000 : undefined
          const window: LimitWindow = {
            name: WINDOWS[info.rateLimitType] ?? info.rateLimitType ?? 'limit',
            ...(typeof info.utilization === 'number' && { used: info.utilization }),
            ...(resetAt && { resetAt }),
          }
          events.push({ type: 'limits', account: config.account ?? 'claude', windows: [window] })
          if (info.status === 'rejected') {
            limit = {
              kind: 'quota',
              message: `Лимит Claude исчерпан (${window.name})`,
              scope: /_(?:opus|sonnet)$/.test(info.rateLimitType) ? 'model' : 'provider',
              ...(resetAt && { resetAt }),
            }
          }
        } else if (message.type === 'assistant') {
          const content: any[] = message.message?.content ?? []
          // What has stopped a helper has not stopped the agent.
          if ((message.error || message.is_api_error_message) && !message.parent_tool_use_id) {
            failure = classifyText(content.map(part => part.text ?? '').join('\n') || String(message.error), { type: message.error })
            return {}
          }
          const { helper, events: news } = helpers.speaker(message)
          const by = helper !== undefined && { helper }
          events.push(...news)
          for (const part of content) {
            if (part.type === 'thinking' || part.type === 'redacted_thinking') events.push({ type: 'thought', text: redact(part.thinking ?? ''), ...by })
            if (part.type === 'text' && part.text) events.push({ type: 'text', text: redact(part.text), ...by })
            if (part.type === 'tool_use') {
              helpers.called(part.id, helper)
              events.push({ type: 'tool', name: part.name, summary: summarize(part.input), id: part.id, ...by })
            }
          }
          events.push(estimate.count(message.message ?? {}, helper))
          loose = true
        } else if (message.type === 'user' && Array.isArray(message.message?.content)) {
          const { helper, events: news } = helpers.speaker(message)
          events.push(...news)
          for (const part of message.message.content) {
            if (part.type !== 'tool_result') continue
            const [ok, output] = [!part.is_error, clip(part.content)]
            events.push({ type: 'tool_end', id: part.tool_use_id, ok, output, ...(helper !== undefined && { helper }) }, ...helpers.answered(part.tool_use_id, ok, output))
          }
        } else if (message.type === 'system' && message.subtype === 'thinking_tokens') {
          estimate.think(message.estimated_tokens_delta ?? 0)
          events.push({ type: 'thought', text: '' })
        } else if (message.type === 'system' && message.task_id) {
          events.push(...helpers.task(message))
        } else if (message.type === 'result') {
          finished = true
          loose = false
          estimate.settle()
          spent = counted(message, spent)
          // a rejected window with a successful result means extra usage carried the run through
          if (!message.is_error) failure = limit = undefined
          else {
            const reason = message.result || message.errors?.join('\n') || message.subtype
            failure ??= classifyText(String(reason), { status: message.api_error_status ?? undefined })
          }
        }
        return { events }
      },
      end(exit) {
        const { usage, cost, exact } = spent ?? {}
        // The price is of the whole session, and what it was before this run nobody says.
        const events: AgentEvent[] = usage ? [{ type: 'usage', usage: loose ? plus(usage, estimate.fresh()) : usage, ...((exact || !request.resume) && { cost }), ...(loose && { about: true as const }), ...(!exact && helpers.known.size && { partial: true as const }) }] : []
        if (finished) return { events, failure: failure && (limit ?? failure) }
        return { events, failure: limit ?? failure ?? crashed(exit) }
      },
    })
    try {
      yield* events
    } finally {
      for (const file of files) rmSync(file, { force: true })
    }
  },
}
