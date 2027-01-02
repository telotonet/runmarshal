import { execFileSync } from 'node:child_process'
import { closeSync, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { redact } from '../secrets.ts'
import type { JournalEntry } from '../types.ts'
import { binary, childEnv, clip, parseLine, summarize } from './process.ts'

export const KEEP = 200
const CHUNK = 256 * 1024
const MAX_SCAN = 64 * 1024 * 1024
const WRAPPERS = /<(system-reminder|command-[\w-]+|local-command-[\w-]+|task-notification|bash-[\w-]+|ide_[\w-]+)>[\s\S]*?<\/\1>/g

type Source = 'claude' | 'codex' | 'opencode'
type Entry = Pick<JournalEntry, 'at' | 'kind' | 'text'> & { fallback?: boolean }
export interface Session { id: string, entries: JournalEntry[], prompt: string }

export function latestSession(source: Source, dir: string, id?: string): Session | undefined {
  if (id !== undefined && !/^[\w-]+$/.test(id)) return undefined
  const read = source === 'claude' ? claudeSession : source === 'codex' ? codexSession : opencodeSession
  return read(real(dir), id, resolve(dir))
}

function real(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function session(source: Source, id: string, entries: Entry[]): Session | undefined {
  const hasOwn = entries.some(entry => entry.kind === 'user' && !entry.fallback)
  const kept = hasOwn ? entries.filter(entry => !entry.fallback) : entries
  const prompt = kept.findLast(entry => entry.kind === 'user')?.text
  if (prompt === undefined) return undefined
  return { id, prompt, entries: kept.slice(-KEEP).map(({ at, kind, text }) => ({ at, leg: 0, agent: source, kind, text })) }
}

// Session files reach hundreds of megabytes, so they are read from the end until there is enough.
function tail(path: string, parse: (line: any) => Entry[]): Entry[] {
  const found: Entry[][] = []
  let count = 0
  let prompted = false
  for (const line of linesBackwards(path)) {
    const value = parseLine(line)
    if (!value) continue
    const entries = parse(value)
    if (!entries.length) continue
    found.push(entries)
    count += entries.length
    prompted ||= entries.some(entry => entry.kind === 'user' && !entry.fallback)
    if (prompted && count >= KEEP) break
  }
  return found.reverse().flat()
}

export function* linesBackwards(path: string, end?: number): Generator<string> {
  const handle = openSync(path, 'r')
  try {
    const size = end ?? fstatSync(handle).size
    let position = size
    let parts: Buffer[] = []
    while (position > 0 && size - position < MAX_SCAN) {
      const chunk = Buffer.alloc(Math.min(CHUNK, position))
      position -= chunk.length
      readSync(handle, chunk, 0, chunk.length, position)
      let end = chunk.length
      for (let at = chunk.lastIndexOf(10); at >= 0; at = at === 0 ? -1 : chunk.lastIndexOf(10, at - 1)) {
        yield Buffer.concat([chunk.subarray(at + 1, end), ...parts]).toString('utf8')
        parts = []
        end = at
      }
      parts.unshift(chunk.subarray(0, end))
    }
    if (position === 0) yield Buffer.concat(parts).toString('utf8')
  } finally {
    closeSync(handle)
  }
}

function newestFirst(files: string[]): string[] {
  return files.map(path => ({ path, at: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.at - a.at).map(file => file.path)
}

export function list(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

function userEntry(at: number, text: string, fallback = false): Entry[] {
  const clean = redact(text.replace(WRAPPERS, '')).trim()
  if (!clean || clean.startsWith('[Request interrupted')) return []
  return [{ at, kind: 'user', text: clean, ...(fallback && { fallback }) }]
}

const said = (at: number, text: string): Entry[] => text.trim() ? [{ at, kind: 'text', text: redact(text) }] : []
const used = (at: number, name: string, input: unknown): Entry => ({ at, kind: 'tool', text: `${name}: ${summarize(input)}` })
const got = (at: number, output: unknown, ok: boolean): Entry => ({ at, kind: 'tool_end', text: `${ok ? '' : 'ошибка: '}${clip(output)}` })

// ---------- claude ----------

function claudeSession(dir: string, id?: string, named = dir): Session | undefined {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  const folders = [...new Set([dir, named])].map(path => join(projects, path.replace(/[^a-zA-Z0-9]/g, '-')))
  const files = folders.flatMap(folder => list(folder)
    .filter(name => name.endsWith('.jsonl') && (!id || name === `${id}.jsonl`))
    .map(name => join(folder, name)))
  for (const file of newestFirst(files)) {
    let headless = false
    const entries = tail(file, line => {
      // `claude -p` runs, baton's own legs among them, are not the owner's interactive work
      if (line.entrypoint === 'sdk-cli') headless = true
      return claudeLine(line)
    })
    const found = (id || !headless) && session('claude', file.slice(file.lastIndexOf('/') + 1, -'.jsonl'.length), entries)
    if (found) return found
  }
  return undefined
}

/** How a session of Claude Code begins: its file may be far longer than what is read of it elsewhere. */
export function claudeStart(dir: string, id: string): Pick<Entry, 'kind' | 'text'>[] {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  const file = [...new Set([dir, real(dir)])].map(path => join(projects, path.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`)).find(path => statSync(path, { throwIfNoEntry: false })?.isFile())
  if (!file || !/^[\w-]+$/.test(id)) return []
  const handle = openSync(file, 'r')
  try {
    const chunk = Buffer.alloc(CHUNK), length = readSync(handle, chunk, 0, CHUNK, 0)
    return chunk.toString('utf8', 0, length).split('\n').map(parseLine).filter(Boolean).flatMap(line => claudeLine(line))
  } finally { closeSync(handle) }
}

/** What a helper of Claude Code was asked, did and answered. It has no session of its own, so nobody can write to it. */
export function helperSession(id: string): Session | undefined {
  if (!/^agent-[\w-]+$/.test(id)) return undefined
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
  for (const folder of list(projects)) for (const parent of list(join(projects, folder))) {
    const file = join(projects, folder, parent, 'subagents', `${id}.jsonl`)
    if (!parent.endsWith('.jsonl') && statSync(file, { throwIfNoEntry: false })?.isFile()) return session('claude', id, tail(file, line => claudeLine(line, true)))
  }
}

function claudeLine(line: any, helper = false): Entry[] {
  if ((line.type !== 'user' && line.type !== 'assistant') || (line.isSidechain && !helper) || line.isMeta || line.isCompactSummary || line.isApiErrorMessage) return []
  const at = Date.parse(line.timestamp) || 0
  const content = line.message?.content
  const parts: any[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? []
  // background tasks and other agents also write "user" lines
  const typed = helper || !line.origin?.kind || line.origin.kind === 'human'
  return parts.flatMap(part => {
    // The last words of a helper go to its lead through a tool.
    if (part.type === 'tool_use' && part.name === 'SubagentHandback' && typeof part.input?.message === 'string') return said(at, part.input.message)
    if (part.type === 'tool_use') return [used(at, part.name, part.input)]
    if (part.type === 'tool_result') return [got(at, part.content, !part.is_error)]
    if (part.type !== 'text') return []
    if (line.type === 'assistant') return said(at, part.text)
    return typed ? userEntry(at, part.text) : []
  })
}

// ---------- codex ----------

export function rolloutFiles(home: string): string[] {
  let folders = [join(home, 'sessions')]
  for (let depth = 0; depth < 3; depth++) folders = folders.flatMap(folder => list(folder).map(name => join(folder, name)))
  return folders.flatMap(folder => list(folder).filter(name => name.startsWith('rollout-') && name.endsWith('.jsonl')).map(name => join(folder, name)))
}

export function firstLine(path: string): string {
  const handle = openSync(path, 'r')
  try {
    const parts: Buffer[] = []
    for (let position = 0; position < MAX_SCAN;) {
      const chunk = Buffer.alloc(CHUNK)
      const length = readSync(handle, chunk, 0, CHUNK, position)
      if (!length) break
      const end = chunk.subarray(0, length).indexOf(10)
      parts.push(chunk.subarray(0, end < 0 ? length : end))
      if (end >= 0) break
      position += length
    }
    return Buffer.concat(parts).toString('utf8')
  } finally {
    closeSync(handle)
  }
}

function codexSession(dir: string, id?: string): Session | undefined {
  const files = rolloutFiles(process.env.CODEX_HOME || join(homedir(), '.codex'))
    .filter(path => !id || path.endsWith(`-${id}.jsonl`))
  for (const file of newestFirst(files)) {
    const meta = parseLine(firstLine(file))?.payload
    if (!meta?.cwd || real(meta.cwd) !== dir) continue
    const interactive = meta.originator !== 'codex_exec' && (!meta.thread_source || meta.thread_source === 'user')
    if (!id && !interactive) continue
    const found = session('codex', meta.id ?? meta.session_id, tail(file, codexLine))
    if (found) return found
  }
  return undefined
}

function codexLine(line: any): Entry[] {
  const payload = line.payload
  if (!payload) return []
  const at = Date.parse(line.timestamp) || 0
  const texts = () => (payload.content ?? payload.item?.content ?? []).map((part: any) => part.text ?? '').join('\n')
  if (line.type === 'event_msg') {
    if (payload.type === 'user_message') return userEntry(at, payload.message ?? '')
    return payload.item?.type === 'UserMessage' ? userEntry(at, texts()) : []
  }
  if (line.type !== 'response_item') return []
  if (payload.type === 'message' && payload.role === 'assistant') return said(at, texts())
  if (payload.type === 'message' && payload.role === 'user') {
    // injected context (AGENTS.md, environment) is sent under the user role too
    const text = texts()
    return /^\s*(?:<|# AGENTS\.md)/.test(text) ? [] : userEntry(at, text, true)
  }
  if (payload.type === 'function_call') return [used(at, payload.name, parseLine(payload.arguments ?? '') ?? payload.arguments)]
  if (payload.type === 'custom_tool_call') return [used(at, payload.name, payload.input)]
  if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') return [got(at, payload.output, true)]
  return []
}

// ---------- opencode ----------

function opencodeSession(dir: string, id?: string): Session | undefined {
  try {
    let ids = id ? [id] : []
    if (!id) {
      const listed: any[] = JSON.parse(opencodeOutput(dir, ['session', 'list', '--format', 'json', '-n', '100']) || '[]')
      ids = listed.filter(item => item.directory && real(item.directory) === dir)
        .sort((a, b) => b.updated - a.updated).slice(0, 3).map(item => item.id)
    }
    for (const candidate of ids) {
      const data = JSON.parse(opencodeOutput(dir, ['session', 'export', candidate]))
      const found = session('opencode', candidate, (data.messages ?? []).flatMap(opencodeMessage))
      if (found) return found
    }
  } catch {
    return undefined
  }
  return undefined
}

// Through a file: a large export must not be cut by a pipe buffer.
function opencodeOutput(dir: string, args: string[]): string {
  const folder = mkdtempSync(join(tmpdir(), 'baton-'))
  try {
    const file = join(folder, 'out')
    const handle = openSync(file, 'w', 0o600)
    try {
      const config = { type: 'opencode' as const }
      execFileSync(binary('opencode', config), args, { cwd: dir, env: childEnv(config, { dir }), stdio: ['ignore', handle, 'ignore'], timeout: 30_000 })
    } finally {
      closeSync(handle)
    }
    return readFileSync(file, 'utf8')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

function opencodeMessage(message: any): Entry[] {
  const at = message.time?.created ?? 0
  if (message.type === 'user') return userEntry(at, message.text ?? '')
  if (message.type !== 'assistant') return []
  return (message.content ?? []).flatMap((part: any) => {
    if (part.type === 'text') return said(at, part.text ?? '')
    if (part.type !== 'tool') return []
    const { status, input, output, content, error } = part.state ?? {}
    const call = used(at, part.name, input)
    return status === 'completed' || status === 'error' ? [call, got(at, output ?? content ?? error?.message, status !== 'error')] : [call]
  })
}
