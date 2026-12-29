import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { classifyText } from '../classify.ts'
import { expandHome } from '../paths.ts'
import { closedByName, insidePath, servicePlaces, settledPath, wholeCopies } from '../permit.ts'
import { redact } from '../secrets.ts'
import { GatewayError } from '../types.ts'
import type { AgentConfig, AgentDriver, AgentEvent, Failure, Helper, LimitWindow, RunRequest, Usage } from '../types.ts'
import { skillFlags, withSkills } from '../skills.ts'
import { codexLogin } from './login.ts'
import { binary, childEnv, clip, crashed, drive, parseLine, askSettings, summarize } from './process.ts'
import { Rollouts } from './rollout.ts'
import { rolloutFiles } from './sessions.ts'

const ROLLOUT_TAIL = 1024 * 1024
const LIST_MS = 10 * 60_000
const POLL_MS = 1000
const WINDOWS: Record<number, string> = { 300: '5h', 10080: 'week', 43200: 'month' }
const STATES: Record<string, Helper['state']> = { pending_init: 'working', running: 'working', completed: 'done', shutdown: 'done', interrupted: 'failed', errored: 'failed' }
const CHOOSES_SANDBOX = /^(?:-s.*|--sandbox(?:=.*)?|--full-auto|--approve-for-me|--yolo|--dangerously-bypass-approvals-and-sandbox|(?:--config=|-c)?sandbox_mode=.*)$/

// The sandbox chosen by the owner gives way: every run gets our permission profile, which is the only source of what is readable.
function withoutSandbox(args: string[] = []): string[] {
  const names = (arg?: string) => arg === '-s' || arg === '--sandbox'
  return args.filter((arg, index) => !CHOOSES_SANDBOX.test(arg) && !names(args[index - 1])
    && !(/^(?:-c|--config)$/.test(arg) && CHOOSES_SANDBOX.test(args[index + 1] ?? '')))
}

// Codex lays settings files over each other key by key, so a file of a project must not know the name it could add its own paths to.
const GLOB = /[*?[\]]/
const PROFILE = `baton-${randomUUID().slice(0, 8)}`

const trimQuotes = (value: string): string => {
  const text = value.trim()
  return text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.at(-1) === text[0] ? text.slice(1, -1) : text
}

const tomlComment = (line: string): string => {
  let quote: string | undefined
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (quote) { if (char === '\\' && quote[0] === '"') i++; else if (line.startsWith(quote, i)) { i += quote.length - 1; quote = undefined } }
    else if (char === '"' || char === "'") { quote = line.startsWith(char.repeat(3), i) ? char.repeat(3) : char; i += quote.length - 1 }
    else if (char === '#') return line.slice(0, i)
  }
  return line
}

const balancedToml = (value: string): boolean => {
  let depth = 0, quote: string | undefined
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (quote) { if (char === '\\' && quote[0] === '"') i++; else if (value.startsWith(quote, i)) { i += quote.length - 1; quote = undefined } }
    else if (char === '"' || char === "'") { quote = value.startsWith(char.repeat(3), i) ? char.repeat(3) : char; i += quote.length - 1 }
    else if (char === '[' || char === '{') depth++
    else if (char === ']' || char === '}') depth--
  }
  return depth <= 0 && quote?.length !== 3
}

const splitToml = (text: string): string[] => {
  const parts: string[] = []
  let start = 0, depth = 0, quote: string | undefined
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote) { if (char === '\\' && quote[0] === '"') i++; else if (text.startsWith(quote, i)) { i += quote.length - 1; quote = undefined } }
    else if (char === '"' || char === "'") { quote = text.startsWith(char.repeat(3), i) ? char.repeat(3) : char; i += quote.length - 1 }
    else if (char === '[' || char === '{') depth++
    else if (char === ']' || char === '}') depth--
    else if (char === ',' && depth === 0) { parts.push(text.slice(start, i).trim()); start = i + 1 }
  }
  const last = text.slice(start).trim()
  if (last) parts.push(last)
  return parts
}

const tomlTable = (text: string): Record<string, string> => {
  const values: Record<string, string> = {}
  const lines = text.split(/\r?\n/)
  let section = ''
  for (let i = 0; i < lines.length; i++) {
    const line = tomlComment(lines[i]).trim()
    if (!line) continue
    if (line.startsWith('[[')) continue
    if (line.startsWith('[')) { section = line.slice(1, line.indexOf(']') >= 0 ? line.indexOf(']') : undefined).trim(); continue }
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const name = line.slice(0, eq).trim().replace(/\s*\.\s*/g, '.')
    let value = line.slice(eq + 1).trim()
    // Inside a text of many lines a # is no comment.
    while (!balancedToml(value) && i + 1 < lines.length) { const next = lines[++i]; value += '\n' + (/"""|'''/.test(value) ? next : tomlComment(next).trim()) }
    values[[section, name].filter(Boolean).join('.')] = value
  }
  return values
}

const inlineTable = (value: string): Record<string, string> => {
  const text = value.trim()
  if (!text.startsWith('{') || !text.endsWith('}')) return {}
  return Object.fromEntries(splitToml(text.slice(1, -1)).flatMap(part => {
    const eq = part.indexOf('=')
    return eq < 0 ? [] : [[trimQuotes(part.slice(0, eq)), part.slice(eq + 1).trim()]]
  }))
}

const boolValue = (value: string): boolean | undefined => {
  const text = trimQuotes(value).toLowerCase()
  return text === 'true' ? true : text === 'false' ? false : undefined
}

const stringList = (value: string): string[] | undefined => {
  const text = value.trim()
  if (!text.startsWith('[') || !text.endsWith(']')) return undefined
  return splitToml(text.slice(1, -1)).map(trimQuotes).filter(Boolean)
}

const flagValue = (args: string[], names: string[]): string | undefined => {
  let value: string | undefined
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i])) value = args[++i]
    else for (const name of names) {
      if (args[i].startsWith(`${name}=`)) value = args[i].slice(name.length + 1)
      else if (name.length === 2 && args[i].startsWith(name)) value = args[i].slice(2)
    }
  }
  return value
}

interface OwnerSandbox { readonly: boolean, full: boolean, network?: boolean, roots: string[] }

/** What the owner has chosen of the sandbox. A named profile replaces the old sandbox settings, so his choice is carried into it.
 *  The mode comes only from the flags of the agent: in his config it is about his own work with Codex. The network and the writable roots come from both.
 *  The .codex/config.toml of a project is not read: it comes with the repository, and other agents can write it. */
function ownerSandbox(config: AgentConfig, request: RunRequest, home: string): OwnerSandbox {
  const args = config.args ?? []
  const values: Record<string, string> = {}
  const read = (file: string) => {
    try { Object.assign(values, tomlTable(readFileSync(file, 'utf8'))) } catch { /* no such config */ }
  }
  read(join(home, 'config.toml'))
  const profile = flagValue(args, ['-p', '--profile']) ?? (values.profile === undefined ? undefined : trimQuotes(values.profile))
  if (profile && /^[\w.-]+$/.test(profile)) read(join(home, `${profile}.config.toml`))

  let mode: string | undefined
  let network: boolean | undefined, roots: string[] = []
  const added: string[] = []
  const setMode = (raw: string | undefined) => {
    const value = trimQuotes(raw ?? '').toLowerCase()
    if (value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access') mode = value
  }
  const apply = (key: string, raw: string) => {
    if (key === 'sandbox_workspace_write') {
      const fields = inlineTable(raw)
      if (fields.network_access !== undefined) network = boolValue(fields.network_access) ?? network
      if (fields.writable_roots !== undefined) roots = stringList(fields.writable_roots) ?? roots
    } else if (key === 'sandbox_workspace_write.network_access') network = boolValue(raw) ?? network
    else if (key === 'sandbox_workspace_write.writable_roots') roots = stringList(raw) ?? roots
  }
  for (const [key, raw] of Object.entries(values)) apply(key, raw)
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-s' || arg === '--sandbox') { setMode(args[++i]); continue }
    if (arg.startsWith('--sandbox=')) { setMode(arg.slice('--sandbox='.length)); continue }
    if (/^-s./.test(arg)) { setMode(arg.slice(2).replace(/^=/, '')); continue }
    if (arg === '--yolo' || arg === '--dangerously-bypass-approvals-and-sandbox') { mode = 'danger-full-access'; continue }
    if (arg === '--full-auto' || arg === '--approve-for-me') { mode = 'workspace-write'; continue }
    if (arg === '--add-dir') { added.push(args[++i] ?? ''); continue }
    if (arg.startsWith('--add-dir=')) { added.push(arg.slice('--add-dir='.length)); continue }
    const setting = arg === '-c' || arg === '--config' ? args[++i] : arg.startsWith('--config=') ? arg.slice('--config='.length) : /^-c./.test(arg) ? arg.slice(2) : undefined
    if (setting === undefined) continue
    const eq = setting.indexOf('=')
    const key = setting.slice(0, Math.max(eq, 0)).trim(), raw = setting.slice(eq + 1).trim()
    if (key === 'sandbox_mode') setMode(raw)
    else if (key) apply(key, raw)
  }
  return { readonly: mode === 'read-only', full: mode === 'danger-full-access', network, roots: [...roots, ...added].filter(Boolean).map(path => resolve(request.dir, expandHome(path))) }
}

/** The git folder of a copy lies in the repository it was made from. */
function gitFolder(dir: string): string | undefined {
  for (let at = dir; ; at = dirname(at)) {
    try {
      const named = /^gitdir: (.+)/.exec(readFileSync(join(at, '.git'), 'utf8'))?.[1]
      return named && settledPath(resolve(at, named.trim()))
    } catch (error) {
      // A folder is guarded by nobody when everything is open.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(at) === at) return undefined
    }
  }
}

export const IN_SANDBOX = 'Команды здесь идут в песочнице. Другая песочница внутри неё не запустится (для swift build и swift test добавляй --disable-sandbox), ps не работает.'

/** Codex's own sandbox profile: the service and other copies are closed for every command, not only for the read tool.
 *  The owner may make a run stricter by choosing read-only, and his choice of full access opens the root, but no flag opens a closed folder. */
function profileArgs(request: RunRequest, home: string, config: AgentConfig): string[] {
  const owner = ownerSandbox(config, request, home)
  const readonly = request.readonly === true || owner.readonly
  const full = !readonly && owner.full
  // No flag and no file opens the service.
  const own = servicePlaces([])
  const roots = [...new Set(owner.roots.map(settledPath))].filter(root => !GLOB.test(root) && !own.some(top => insidePath(top, root)))
  const open = [request.skills?.dir, ...request.materials ?? []].filter((path): path is string => !!path)
  const places = servicePlaces([request.dir, ...request.reads ?? [], ...open])
  const work = settledPath(request.dir), closed = (path: string) => places.some(top => insidePath(top, path))
  const wholes = wholeCopies([request.dir, ...request.reads ?? []]).filter(path => path !== work)
  // Codex guards the git folder of a copy by itself, even when everything is open.
  const git = full ? gitFolder(work) : undefined
  const rules: Record<string, string> = {
    ':root': full ? 'write' : 'read', ':minimal': 'read', ':tmpdir': 'write', ':slash_tmp': 'write',
    // More specific wins, so the service is closed whole, and what this run works with is opened by its name.
    ...Object.fromEntries(places.map(top => [top, 'deny'])),
    ...Object.fromEntries([...wholes, ...open.map(settledPath).filter(closed)].map(path => [path, 'read'])),
    ...(git && !closed(git) && { [git]: 'write' }),
    // Codex takes these characters for a pattern and does not start; the working folder has a name of its own there.
    [GLOB.test(work) ? ':workspace_roots' : work]: readonly ? 'read' : 'write',
  }
  // What lies in the working folder stays writable: the docs of a project are often its own material.
  for (const dir of (request.materials ?? []).map(settledPath)) if (![work, ...roots].some(own => insidePath(own, dir)) && !(full && !closed(dir))) rules[dir] = 'read'
  for (const dir of request.reads ?? []) rules[settledPath(dir)] = 'read'
  for (const dir of roots) rules[dir] = readonly ? 'read' : 'write'
  // More specific wins, so a closed folder inside an open one is still closed.
  for (const folder of closedByName(request.dir, request.reads, open)) rules[folder] = 'deny'
  // Outside the service everything can be read anyway; inside it such a path cannot be named at all.
  for (const [path, access] of Object.entries(rules)) if (GLOB.test(path) && access !== 'deny') {
    // It is about this step alone, the model is well.
    if (closed(path)) throw new GatewayError({ kind: 'request', scope: 'none', message: `Codex не умеет открывать папку со знаками [ ] * ? в названии: ${path}. Дайте этот шаг другой модели или переименуйте папку` })
    delete rules[path]
  }
  const table = Object.entries(rules).map(([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`).join(',')
  const access = ['-c', `default_permissions=${JSON.stringify(PROFILE)}`, '-c', `permissions.${PROFILE}.filesystem={${table}}`]
  if (roots.length) {
    const list = roots.map(dir => `${JSON.stringify(dir)}=true`).join(',')
    access.push('-c', `permissions.${PROFILE}.workspace_roots={${list}}`)
  }
  // Codex gives no network to those who only read, and full access always has it.
  const network = readonly ? undefined : full ? true : owner.network
  if (network !== undefined) access.push('-c', `permissions.${PROFILE}.network={enabled=${network}}`)
  return access
}

const homeOf = (config: AgentConfig, request: RunRequest) => childEnv(config, request).CODEX_HOME || join(homedir(), '.codex')

// A server that comes with a plugin or a connector cannot be switched off by name: Codex then refuses to start. So those go first, as a whole.
const NO_PLUGINS = ['--disable', 'apps', '--disable', 'plugins']
const lists = new Map<string, { at: number, names: string[] }>()

async function servers(config: AgentConfig, request: RunRequest): Promise<string[]> {
  // A profile or a setting among the owner's flags can add servers too.
  const sources = (config.args ?? []).filter((arg, index, all) => /^(?:-[cp]|--config|--profile)/.test(arg) || /^(?:-[cp]|--config|--profile)$/.test(all[index - 1]))
  const argv = [binary('codex', config), ...sources, 'mcp', 'list', '--json', ...NO_PLUGINS]
  // In a folder inside a repository the settings of the folders above count too.
  const folders = request.dir.split(sep).map((_, index, parts) => parts.slice(0, index + 1).join(sep) || sep)
  const files = [join(homeOf(config, request), 'config.toml'), ...folders.map(folder => join(folder, '.codex/config.toml'))]
  // Codex also refuses to start when a server that is switched off here is gone, so a changed config is read at once.
  const key = JSON.stringify([argv, request.dir, files, files.map(file => statSync(file, { throwIfNoEntry: false })?.mtimeMs)])
  let list = lists.get(key)
  if (!list || Date.now() - list.at >= LIST_MS) {
    list = { at: Date.now(), names: await askSettings(argv, config, request, (answer: any[]) => answer.map(server => String(server.name))) }
    lists.set(key, list)
  }
  return list.names
}

/** Flags that switch off every server of the owner, except the allowed ones. */
async function closed(config: AgentConfig, request: RunRequest): Promise<string[]> {
  const off = (await servers(config, request)).filter(name => !request.tools?.includes(name))
  // `-c` splits its path at every dot and knows no quotes, so such a name goes inside a value. That value replaces the settings of servers before it, so it comes first.
  const plain = (name: string) => /^[\w-]+$/.test(name)
  const odd = off.filter(name => !plain(name)).map(name => `${JSON.stringify(name)}={enabled=false}`)
  return [...NO_PLUGINS, ...(odd.length ? ['-c', `mcp_servers={${odd.join(',')}}`] : []),
    ...off.filter(plain).flatMap(name => ['-c', `mcp_servers.${name}.enabled=false`])]
}

export const codex: AgentDriver = {
  servers,
  login: codexLogin,
  run(_id, config, request) {
    const args = withoutSandbox(config.args)
    const skills = request.skills && skillFlags('codex', request.skills)
    const own = [...(config.model ? ['-m', config.model] : [])]
    const start = async () => {
      // Of two settings with one name the last wins, so these come after the owner's.
      const access = profileArgs(request, homeOf(config, request), config)
      const off = [...await closed(config, request), ...skills?.args ?? []]
      // `exec resume` has neither -s nor --add-dir; flags placed before `resume` still belong to `exec`
      // Every --add-dir counts as a working folder too, so with a working folder that has no name of its own they are left out.
      const reads = GLOB.test(settledPath(request.dir)) ? [] : (request.reads ?? []).flatMap(dir => ['--add-dir', dir])
      startedAt = Date.now()
      return {
        argv: [binary('codex', config), 'exec', '--json', '--skip-git-repo-check',
          ...(request.resume ? [...reads, ...args, 'resume', ...own, ...access, ...off, request.resume] : [...reads, ...own, ...args, ...access, ...off]), '-'],
        env: skills?.env,
      }
    }
    const started = new Set<string>()
    let thread = request.resume
    let failure: Failure | undefined
    let completed = false
    let startedAt = Date.now()
    let rollouts: Rollouts | undefined
    let total: Usage | undefined // of the whole session, as Codex tells it
    const helpers = new Set<string>()

    // Codex itself names a helper only in one of its two modes; the rest is in the files.
    const collab = (item: any, done: boolean): AgentEvent[] => {
      const events = rollouts?.poll() ?? []
      const called: string[] = item.receiver_thread_ids ?? []
      if (item.tool === 'wait' && !done) return [...events, { type: 'waits', on: 'helpers', count: called.length }]
      if (!done) return events
      const asked = item.prompt && redact(item.prompt)
      for (const id of new Set([...called, ...Object.keys(item.agents_states ?? {})])) {
        helpers.add(id)
        // Its file is ahead of the output and may already know that it has finished.
        if (rollouts?.knows(id)) {
          if (asked) events.push({ type: 'helper', id, patch: { asked } })
          continue
        }
        const { status, message } = item.agents_states?.[id] ?? {}
        const state = STATES[status] ?? (item.tool === 'spawn_agent' ? 'working' : undefined)
        events.push({ type: 'helper', id, patch: { mute: true, ...(asked && { asked }), ...(state && { state }), ...(state && state !== 'working' && message && { result: redact(message) }) } })
      }
      return events
    }

    const item = (event: string, item: any): AgentEvent[] => {
      const done = event === 'item.completed'
      if (item.type === 'reasoning') return done ? [{ type: 'thought', text: redact(item.text ?? '') }] : []
      if (item.type === 'collab_tool_call') return collab(item, done)
      if (item.type === 'agent_message') return done && item.text ? [{ type: 'text', text: redact(item.text) }] : []
      const tool = item.type === 'command_execution' ? { name: 'shell', summary: summarize(item.command) }
        : item.type === 'file_change' ? { name: 'edit', summary: summarize(item.changes?.map((change: any) => change.path).join(', ')) }
        : item.type === 'mcp_tool_call' ? { name: `${item.server}.${item.tool}`, summary: summarize(item.arguments) }
        : item.type === 'web_search' ? { name: 'web_search', summary: summarize(item.query) }
        : undefined
      if (!tool) return []
      const events: AgentEvent[] = []
      if (!started.has(item.id)) events.push({ type: 'tool', ...tool, id: item.id })
      started.add(item.id)
      if (done) {
        const ok = item.status !== 'failed' && item.status !== 'declined' && !item.error && !item.exit_code
        events.push({ type: 'tool_end', id: item.id, ok, output: clip(item.aggregated_output ?? item.error?.message ?? item.result?.content) })
      }
      return events
    }

    const full = !request.readonly && ownerSandbox(config, request, homeOf(config, request)).full
    return drive(start, config, request, withSkills(full ? `${request.prompt}\n\n${IN_SANDBOX}` : request.prompt, skills), {
      line(text) {
        const message = parseLine(text)
        if (!message) return {}
        if (message.type === 'thread.started') {
          thread = message.thread_id
          rollouts = new Rollouts(homeOf(config, request), message.thread_id, startedAt)
          return { events: [{ type: 'session', id: message.thread_id }] }
        }
        if (message.item) return { events: item(message.type, message.item) }
        if (message.type === 'error' || message.type === 'turn.failed') {
          failure = classifyText(String(message.message ?? message.error?.message ?? message.type))
        }
        if (message.type === 'turn.completed') {
          // earlier `error` events were reconnects that worked out
          completed = true
          failure = undefined
          const usage = message.usage
          if (usage) total = { input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0, cached: usage.cached_input_tokens ?? 0 }
        }
        return {}
      },
      tick: { ms: POLL_MS, run: () => rollouts?.poll() ?? [] },
      end(exit) {
        let result = failure ?? (completed ? undefined : crashed(exit))
        const windows = thread ? rateLimits(homeOf(config, request), thread) : []
        if (result?.kind === 'quota' && !result.resetAt) {
          const resets = windows.filter(window => (window.used ?? 0) >= 1 && window.resetAt).map(window => window.resetAt!)
          if (resets.length) result = { ...result, resetAt: Math.max(...resets) }
        }
        const events = rollouts?.poll() ?? []
        const spent = rollouts?.usage(total), usage = spent ?? total
        const partial = [...helpers].some(id => !spent || !rollouts!.knows(id))
        // Of a session that goes on Codex tells the sum from its very beginning, and only the file knows what was there before.
        if (usage) events.push({ type: 'usage', usage, ...((!spent || !completed) && { about: true as const }), ...(partial && { partial: true as const }) })
        if (windows.length) events.push({ type: 'limits', account: config.account ?? 'codex', windows })
        return {
          events,
          failure: result,
        }
      },
    })
  },
}

function rateLimits(home: string, thread: string): LimitWindow[] {
  const file = rolloutFiles(home).find(path => path.endsWith(`-${thread}.jsonl`))
  if (!file) return []
  let lines: string[]
  try {
    const handle = openSync(file, 'r')
    try {
      const size = fstatSync(handle).size
      const buffer = Buffer.alloc(Math.min(size, ROLLOUT_TAIL))
      readSync(handle, buffer, 0, buffer.length, size - buffer.length)
      lines = buffer.toString('utf8').split('\n')
    } finally {
      closeSync(handle)
    }
  } catch {
    return []
  }
  for (let index = lines.length - 1; index >= 0; index--) {
    if (!lines[index].includes('"rate_limits"')) continue
    const payload = parseLine(lines[index])?.payload
    if (payload?.type !== 'token_count' || !payload.rate_limits) continue
    return [payload.rate_limits.primary, payload.rate_limits.secondary].filter(Boolean).map((window: any) => ({
      name: WINDOWS[window.window_minutes] ?? `${Math.round(window.window_minutes / 60)}h`,
      ...(typeof window.used_percent === 'number' && { used: window.used_percent / 100 }),
      ...(window.resets_at && { resetAt: window.resets_at * 1000 }),
    }))
  }
  return []
}
