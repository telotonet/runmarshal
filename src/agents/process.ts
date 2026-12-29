import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, uptime } from 'node:os'
import { delimiter, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import { classifyText } from '../classify.ts'
import { NOT_INSTALLED } from '../handoff.ts'
import { paths } from '../paths.ts'
import { redact, redactAnswer, withoutTrackerKeys } from '../secrets.ts'
import { GatewayError } from '../types.ts'
import type { AgentConfig, AgentEvent, Failure, RunRequest, Usage } from '../types.ts'

const STDERR_TAIL = 8192
const PLAIN_TAIL = 4096
const KILL_AFTER_MS = 5000
const DRAIN_MS = 1000
const TOOL_START_MS = 1000
const OUTPUT_LIMIT = 2000
const ASK_MS = 30_000
// An empty beginning is every address, and git takes the longest one: folders of this Mac stay open, because tests push there.
const FOLDERS = ['/', './', '../', '~/', 'file://']
const NOWHERE = 'no-push:'

export interface Exit {
  code: number | null
  signal: NodeJS.Signals | null
  error?: NodeJS.ErrnoException
  stderr: string
  plain: string            // the end of stdout without JSON events
}

export function startProcess(argv: string[], options: { cwd: string, env: NodeJS.ProcessEnv, input?: string, signal?: AbortSignal, killAfterMs?: number, tracked?: boolean }) {
  const [command, ...args] = argv
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: true, stdio: 'pipe' })
  const startedAt = String(Date.now())
  const record = options.tracked && child.pid !== undefined ? join(runDir(), String(child.pid)) : undefined
  if (record) {
    mkdirSync(runDir(), { recursive: true, mode: 0o700 })
    writeFileSync(record, startedAt)
  }
  const queue: string[] = []
  const decoder = new StringDecoder('utf8')
  let parts: string[] = []
  let stderr = Buffer.alloc(0)
  let plain = ''
  let error: NodeJS.ErrnoException | undefined
  let exited = false
  let exit: Exit | undefined
  let wake = () => {}
  let killTimer: NodeJS.Timeout | undefined
  let drainTimer: NodeJS.Timeout | undefined
  let watchTimer: NodeJS.Timeout | undefined
  const groups: Groups = new Map(child.pid === undefined ? [] : [[child.pid, undefined]])

  const signalAll = (signal: NodeJS.Signals) => {
    follow(groups)
    signalGroups(groups, signal)
  }
  const kill = () => {
    if (exit || killTimer) return
    signalAll('SIGTERM')
    killTimer = setTimeout(() => signalAll('SIGKILL'), options.killAfterMs ?? KILL_AFTER_MS)
  }
  // Remembers what the agent has just started: once the agent is dead, its commands cannot be traced back to it.
  const watch = () => {
    if (exited) return
    watchTimer ??= setTimeout(() => {
      watchTimer = undefined
      follow(groups)
      if (!record) return
      try {
        writeFileSync(record, [startedAt, ...[...groups].map(([group, leader]) => `${group} ${leader ?? ''}`)].join('\n'))
      } catch { /* a full disk must not bring the daemon down */ }
    }, TOOL_START_MS)
  }
  const push = (line: string) => {
    if (!line.startsWith('{')) plain = `${plain}${line}\n`.slice(-PLAIN_TAIL)
    queue.push(line.endsWith('\r') ? line.slice(0, -1) : line)
    wake()
  }

  child.stdout.on('data', (chunk: Buffer) => {
    const text = decoder.write(chunk)
    const pieces = text.split('\n')
    const last = pieces.pop()!
    for (const piece of pieces) {
      parts.push(piece)
      push(parts.join(''))
      parts = []
    }
    if (last) parts.push(last)
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr = Buffer.concat([stderr, chunk]).subarray(-STDERR_TAIL) })
  child.stdin.on('error', () => {})
  child.stdin.end(options.input ?? '')
  child.on('error', cause => { error = cause })
  child.on('exit', code => {
    exited = true
    clearTimeout(watchTimer)
    // After a clean end only the agent's own group is swept: what it left running elsewhere was left on purpose.
    if (code === 0 && !killTimer) signalGroups(new Map([[child.pid!, undefined]]), 'SIGKILL')
    else signalAll('SIGKILL')
    if (record) rmSync(record, { force: true })
    // a grandchild that left the group may still hold the pipes open
    drainTimer = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, DRAIN_MS)
  })
  child.on('close', (code, signal) => {
    clearTimeout(killTimer)
    clearTimeout(drainTimer)
    options.signal?.removeEventListener('abort', kill)
    const rest = parts.join('') + decoder.end()
    if (rest) push(rest)
    exit = { code, signal, error, stderr: stderr.toString('utf8'), plain }
    wake()
  })
  if (options.signal?.aborted) kill()
  else options.signal?.addEventListener('abort', kill, { once: true })

  async function* lines(): AsyncGenerator<string, Exit> {
    let next = 0
    while (true) {
      if (next < queue.length) {
        yield queue[next++]
        continue
      }
      queue.length = next = 0
      if (exit) return exit
      await new Promise<void>(resolve => { wake = resolve })
    }
  }

  return { pid: child.pid, lines: lines(), kill, watch }
}

// ---------- process groups ----------

// Agents run commands in groups of their own, which a signal to the agent's group does not reach.
// A group is stored with the start time of its leader, to tell it from a stranger that got the same number later;
// '' means the leader was already gone, undefined that nobody has looked yet.
type Groups = Map<number, string | undefined>

// The time zone is fixed: a Mac that travels would otherwise take its own agents for strangers.
function processes(): { pid: number, parent: number, group: number, started: string }[] {
  const { stdout } = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
  return (stdout ?? '').split('\n').filter(Boolean).map(row => {
    const [pid, parent, group, ...started] = row.trim().split(/\s+/)
    return { pid: Number(pid), parent: Number(parent), group: Number(group), started: `${started.join(' ')} UTC` }
  })
}

// Adds the groups of all descendants and drops the groups whose number now belongs to a stranger.
function follow(groups: Groups, table = processes()): void {
  const starts = new Map(table.map(({ pid, started }) => [pid, started]))
  for (const [group, leader] of groups) {
    const now = starts.get(group)
    if (leader === undefined) groups.set(group, now)
    else if (now !== undefined && now !== leader) groups.delete(group)
  }
  const ours = new Set<number>()
  for (let size = -1; size < ours.size;) {
    size = ours.size
    for (const { pid, parent, group } of table) {
      if (!ours.has(parent) && !groups.has(group)) continue
      ours.add(pid)
      if (!groups.has(group)) groups.set(group, starts.get(group) ?? '')
    }
  }
}

function signalGroups(groups: Groups, signal: NodeJS.Signals): boolean {
  let reached = false
  for (const group of groups.keys()) {
    try {
      process.kill(-group, signal)
      reached = true
    } catch { /* the group is already gone */ }
  }
  return reached
}

const runDir = () => join(paths().data, 'run')

// Agents that outlived a daemon killed the hard way would keep editing files next to their successors.
export function reapOrphans(): number {
  let killed = 0
  const table = processes()
  const booted = Date.now() - uptime() * 1000
  for (const name of (existsSync(runDir()) ? readdirSync(runDir()) : []).filter(name => /^\d+$/.test(name))) {
    const file = join(runDir(), name)
    const [startedAt, ...known] = readFileSync(file, 'utf8').split('\n')
    rmSync(file, { force: true })
    // The numbers of the previous boot mean nothing now.
    if (Number(startedAt) < booted) continue
    const groups: Groups = new Map(known.map(line => [Number.parseInt(line), line.slice(line.indexOf(' ') + 1)]))
    // The start time tells our process from a stranger that got the same number later.
    const agent = table.find(({ pid }) => pid === Number(name))
    if (!agent || Math.abs(Date.parse(agent.started) - Number(startedAt)) < 3000) groups.set(Number(name), agent?.started ?? '')
    follow(groups, table)
    if (signalGroups(groups, 'SIGKILL')) killed++
  }
  return killed
}

// ---------- what a run has on the disk ----------

/** For what may hold the owner's keys or name what is closed: arguments are visible to every process. Whoever has started the run removes it. */
export function privateFile(data: object): string {
  const folder = join(paths().data, 'files'), path = join(folder, `${randomUUID()}.json`)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(data), { mode: 0o600 })
  return path
}

/** Copied together with their modes, folders may be closed for writing, and then nobody could remove them. */
export function openFolders(root: string): void {
  chmodSync(root, 0o700)
  for (const item of readdirSync(root, { withFileTypes: true })) if (item.isDirectory()) openFolders(join(root, item.name))
}

/** Never throws: what is left behind must not spoil the work that is done. */
export function dropFolder(path: string): void {
  try {
    if (!existsSync(path)) return
    openFolders(path)
    rmSync(path, { recursive: true, force: true })
  } catch (error) {
    console.error(`could not remove ${path}: ${(error as NodeJS.ErrnoException).code}`)
  }
}

/** Copies of skills and settings with keys that a daemon killed the hard way has left. Only before the first run. */
export function sweepRuns(): void {
  for (const name of ['skills', 'files']) dropFolder(join(paths().data, name))
}

// baton may itself be started from inside a Claude session, whose variables would redirect the child.
export function childEnv(config: AgentConfig, request: Pick<RunRequest, 'dir' | 'env'>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(?:CLAUDE|ANTHROPIC)|^AI_AGENT$/.test(name)) env[name] = value
  }
  Object.assign(env, config.env, request.env)
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin'), join(homedir(), '.cargo/bin')]
  env.PATH = [...new Set([...(env.PATH?.split(delimiter) ?? []), ...extra])].filter(Boolean).join(delimiter)
  env.PWD = request.dir
  return withoutPush(env, request.dir)
}

/** Against a push by accident: the address to send to leads nowhere, reading works as before. The keys of trackers stay with us too. */
export function withoutPush(given: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const env = withoutTrackerKeys(given)
  const count = Number(env.GIT_CONFIG_COUNT) || 0
  const settings = [[`url.${NOWHERE}.pushInsteadOf`, ''], ...FOLDERS.map(folder => [`url.${folder}.pushInsteadOf`, folder]), ...remotesClosed(dir, env)]
  for (const [index, [key, value]] of settings.entries()) {
    env[`GIT_CONFIG_KEY_${count + index}`] = key
    env[`GIT_CONFIG_VALUE_${count + index}`] = value
  }
  env.GIT_CONFIG_COUNT = String(count + settings.length)
  return env
}

// A folder may be a remote too, and an address that is set for pushing alone git does not replace.
function remotesClosed(dir: string, env: NodeJS.ProcessEnv): string[][] {
  const { stdout } = spawnSync('git', ['config', '-z', '--get-regexp', '^remote\\..*\\.(push)?url$'], { cwd: dir, env, encoding: 'utf8', timeout: ASK_MS })
  const known = (stdout ?? '').split('\0').filter(Boolean).map(row => {
    const at = row.indexOf('\n'), [, name, push] = /^remote\.(.*)\.(push)?url$/s.exec(row.slice(0, at))!
    return { name, push: push !== undefined, address: row.slice(at + 1) }
  }).filter(({ address }) => address)
  const read = known.filter(({ push }) => !push).map(({ address }) => address)
  return known.flatMap(({ name, push, address }) => [
    [`url.${NOWHERE}.pushInsteadOf`, address],
    // An empty one forgets those before it, but git older than 2.46 does not know that.
    ...(push ? [...(read.includes(address) ? [] : [[`url.${NOWHERE}.insteadOf`, address]]), [`remote.${name}.pushurl`, ''], [`remote.${name}.pushurl`, `${NOWHERE}x`]] : []),
  ])
}

export function binary(name: 'claude' | 'codex' | 'opencode', config: AgentConfig): string {
  const variable = `BATON_BIN_${name.toUpperCase()}`
  return config.env?.[variable] || process.env[variable] || name
}

/** Names of the MCP servers the agent would start by itself. Throws when they are unknown: the run must not begin with all of them open. */
export async function askSettings<T>(argv: string[], config: AgentConfig, request: RunRequest, read: (answer: any) => T): Promise<T> {
  try {
    const asked = promisify(execFile)(argv[0], argv.slice(1), {
      cwd: request.dir, env: childEnv(config, request), signal: request.signal, timeout: ASK_MS, maxBuffer: 16 * 1024 * 1024,
    })
    asked.child.stdin?.end()
    return read(JSON.parse((await asked).stdout))
  } catch (error) {
    const { code, killed, stderr } = error as { code?: unknown, killed?: boolean, stderr?: string }
    if (code === 'ENOENT') throw error
    // The answer holds the owner's keys, so it is never quoted.
    const why = killed ? 'не ответил вовремя' : stderr?.trim().split('\n').at(-1)?.slice(0, 200) || 'ответ не прочитать'
    throw new Error(`не удалось узнать список подключений ${config.type} (${why}). Без него шаг получил бы их все, поэтому он не начат`)
  }
}

export interface Start { argv: string[], env?: Record<string, string> }

export interface Parser {
  // `stop` kills the agent without waiting for it to give up by itself
  line(text: string): { events?: AgentEvent[], stop?: Failure }
  end(exit: Exit): { events?: AgentEvent[], failure?: Failure }
  // For what the program writes elsewhere. Without anything new it stays silent, or a hung agent would look alive.
  tick?: { ms: number, run(): AgentEvent[] }
}

// Between the lines an undefined every `ms`. A line that is on its way at that moment is waited for further, not lost.
async function* withPulse(lines: AsyncGenerator<string, Exit>, ms?: number): AsyncGenerator<string | undefined, Exit> {
  if (ms === undefined) return yield* lines
  const beat = () => new Promise<undefined>(done => { setTimeout(() => done(undefined), ms).unref() })
  let line = lines.next()
  let pulse = beat()
  while (true) {
    const step = await Promise.race([line, pulse])
    if (step?.done) return step.value
    if (step) line = lines.next()
    else pulse = beat()
    yield step?.value
  }
}

export async function* drive(start: () => Start | Promise<Start>, config: AgentConfig, request: RunRequest, input: string, parser: Parser): AsyncGenerator<AgentEvent> {
  if (request.signal.aborted) return yield { type: 'end', failure: stopped() }
  if (!statSync(request.dir, { throwIfNoEntry: false })?.isDirectory()) {
    return yield { type: 'end', failure: { kind: 'crash', message: `Нет папки: ${request.dir}`, scope: 'none' } }
  }
  let child: ReturnType<typeof startProcess> | undefined
  let finished = false
  let failure: Failure | undefined
  try {
    const { argv, env } = await start()
    child = startProcess(argv, { cwd: request.dir, env: { ...childEnv(config, request), ...env }, input, signal: request.signal, tracked: request.env?.BATON_TASK !== undefined })
    let stop: Failure | undefined
    const lines = withPulse(child.lines, parser.tick?.ms)
    let step = await lines.next()
    while (!step.done) {
      if (!stop) {
        const result: ReturnType<Parser['line']> = step.value === undefined ? { events: parser.tick!.run() } : parser.line(step.value)
        yield* result.events ?? []
        if (result.events?.some(event => event.type === 'tool')) child.watch()
        stop = result.stop
        if (stop) child.kill()
      }
      step = await lines.next()
    }
    const exit = step.value
    finished = true
    if (exit.error) {
      failure = exit.error.code === 'ENOENT' ? missing(argv[0])
        : { kind: 'crash', message: redact(`Не удалось запустить ${argv[0]}: ${exit.error.message}`), scope: 'model' }
    } else {
      const result = parser.end(exit)
      yield* result.events ?? []
      failure = stop ?? result.failure
    }
  } catch (error) {
    const { code, path, message } = error as NodeJS.ErrnoException
    failure = error instanceof GatewayError ? error.failure : code === 'ENOENT' && path ? missing(path) : { kind: 'crash', message: redact(`Ошибка запуска агента: ${message}`), scope: 'model' }
  } finally {
    if (!finished) child?.kill()
  }
  if (request.signal.aborted) failure = stopped()
  yield failure ? { type: 'end', failure } : { type: 'end' }
}

const missing = (command: string): Failure => ({ kind: 'auth', message: `${NOT_INSTALLED}: ${command}`, scope: 'model' })

function stopped(): Failure {
  return { kind: 'unknown', message: 'Остановлено', scope: 'none' }
}

// For a run that ended without saying why.
export function crashed(exit: Exit): Failure {
  // A killed agent did not choose to stop, so whatever it printed is not the reason.
  const tail = exit.signal ? '' : [exit.stderr.trim(), exit.plain.trim()].filter(Boolean).join('\n')
  const failure = tail ? classifyText(tail) : undefined
  if (failure && failure.kind !== 'unknown') return failure
  const how = exit.signal ? `сигнал ${exit.signal}` : `код ${exit.code}`
  const last = redactAnswer(exit.stderr.trim() || exit.plain.trim()).split('\n').at(-1)?.slice(0, 200)
  return { kind: 'crash', message: `Агент не закончил работу (${how})${last ? `: ${last}` : ''}`, scope: 'model' }
}

export function parseLine(text: string): any {
  if (!text.startsWith('{')) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** One number for people and for the limit: what was read from the cache costs next to nothing. */
export const tokensOf = ({ input, output, cached = 0 }: Usage): number => input - cached + output

export const plus = (a: Usage, b: Usage): Usage => ({ input: a.input + b.input, output: a.output + b.output, cached: (a.cached ?? 0) + (b.cached ?? 0) })

export function summarize(input: unknown): string {
  let value: unknown = input
  if (typeof input === 'object' && input !== null) {
    const fields = input as Record<string, unknown>
    const key = ['command', 'cmd', 'pattern', 'file_path', 'filePath', 'path', 'notebook_path', 'url', 'query', 'description', 'prompt']
      .find(key => fields[key])
    value = key ? fields[key] : JSON.stringify(input)
    if (Array.isArray(value)) value = value.join(' ')
  }
  const line = redact(String(value ?? '')).replace(/\s+/g, ' ').trim()
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

/** Lists folders a driver can only open by naming them, once each and with absolute paths, and only for reading. */
export function withReads(prompt: string, reads?: string[]): string {
  const list = [...new Set((reads ?? []).filter(dir => dir && !prompt.includes(dir)))]
  return list.length ? `${prompt}\n\nТолько для чтения, ничего в этих папках не меняй:\n${list.map(dir => `- ${dir}`).join('\n')}` : prompt
}

/** For a program without access rules: a request in words. No paths and no secrets, see docs/FACTORY.md. */
export const PRIVATE_BOUNDS = 'Не читай папку службы baton и копии чужих задач.'

export function withBounds(prompt: string): string {
  return prompt.includes(PRIVATE_BOUNDS) ? prompt : `${prompt}\n\n${PRIVATE_BOUNDS}`
}

// Errors are usually at the end of an output, so both ends are kept.
export function clip(output: unknown): string {
  const text = redact(Array.isArray(output)
    ? output.map(part => part?.text ?? '').join('\n')
    : typeof output === 'string' ? output : output === undefined || output === null ? '' : JSON.stringify(output))
  return text.length > OUTPUT_LIMIT ? `${text.slice(0, 500)}\n…\n${text.slice(-(OUTPUT_LIMIT - 503))}` : text
}
