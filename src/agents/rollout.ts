import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { redact } from '../secrets.ts'
import type { AgentEvent, Usage } from '../types.ts'
import { clip, parseLine, plus, summarize, tokensOf } from './process.ts'
import { firstLine, linesBackwards, list, rolloutFiles } from './sessions.ts'

// The session files of Codex. What its helpers do and what everybody has spent is written only there.

const DAY = 24 * 60 * 60_000
const NOTHING: Usage = { input: 0, output: 0, cached: 0 }

interface File {
  path: string
  thread: string
  position: number         // what comes before it has been read
  parent?: string          // unset: the agent itself
  name?: string
  since: number
  own: boolean             // the lines are its own; a helper may begin with the history of its host
  told?: true              // the owner has heard of this helper
  earlier?: Usage          // the total before this run, or the one that came with the history of the host
  sure?: boolean           // `earlier` is its own
  base?: Usage             // what of the total was not spent in this run
  total?: Usage
}

const usageOf = (row: any): Usage => ({ input: row?.input_tokens ?? 0, output: row?.output_tokens ?? 0, cached: row?.cached_input_tokens ?? 0 })
const less = (a: number, b: number) => Math.max(0, a - b)
const minus = (a: Usage, b: Usage): Usage => ({ input: less(a.input, b.input), output: less(a.output, b.output), cached: less(a.cached ?? 0, b.cached ?? 0) })
const same = (a: Usage, b: Usage): boolean => a.input === b.input && a.output === b.output

const timeOf = (line: string): number => Date.parse(/"timestamp":\s*"([^"]+)"/.exec(line.slice(0, 200))?.[1] ?? '')
const textOf = (parts: unknown): string => Array.isArray(parts) ? parts.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n').trim() : ''

export class Rollouts {
  private home: string
  private thread: string
  private startedAt: number
  private files = new Map<string, File>() // by thread
  private seen = new Set<string>()        // paths that need no second look
  private strays = new Map<string, any>() // helpers of somebody unknown: he may be a helper himself, found a moment later
  private searched = false

  constructor(home: string, thread: string, startedAt: number) {
    this.home = home
    this.thread = thread
    this.startedAt = startedAt
  }

  /** What has been written since the last time. Empty when nothing has. */
  poll(): AgentEvent[] {
    this.find()
    return [...this.files.values()].flatMap(file => {
      try {
        return this.read(file)
      } catch {
        return [] // the next poll will try again
      }
    })
  }

  knows(thread: string): boolean {
    return this.files.has(thread)
  }

  /** What this run has spent, the helpers included. `told`: the total of the agent by its own words, which may be newer than the file. Undefined: the file does not say what was before. */
  usage(told?: Usage): Usage | undefined {
    const host = this.files.get(this.thread)
    const total = told ?? host?.total
    const base = host?.base ?? host?.earlier
    if (!total || !base) return undefined
    return [...this.files.values()].filter(({ parent }) => parent !== undefined).map(spent).reduce(plus, minus(total, base))
  }

  // ---------- files ----------

  private find(): void {
    // A folder has the date of the day the session has begun.
    const folders = new Set([this.startedAt - DAY, this.startedAt, Date.now()].map(at => {
      const day = new Date(at)
      return join(this.home, 'sessions', String(day.getFullYear()), ...[day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, '0')))
    }))
    const paths = [...folders].flatMap(folder => list(folder).filter(name => name.startsWith('rollout-') && name.endsWith('.jsonl')).map(name => join(folder, name)))
    if (!this.files.has(this.thread)) {
      const mine = (path: string) => path.endsWith(`-${this.thread}.jsonl`)
      // A session that goes on may be months old. All the folders are looked through only once.
      const path = paths.find(mine) ?? (this.searched ? undefined : rolloutFiles(this.home).find(mine))
      this.searched = true
      if (path) this.open(path, { id: this.thread })
    }
    for (const path of paths) if (!this.seen.has(path)) this.look(path)
    for (let size = -1; size !== this.strays.size;) {
      size = this.strays.size
      for (const [path, meta] of this.strays) {
        if (meta.parent_thread_id !== this.thread && !this.files.has(meta.parent_thread_id)) continue
        this.strays.delete(path)
        this.open(path, meta, meta.parent_thread_id)
      }
    }
  }

  // Only the first line is about the session itself: a helper may repeat the one of its host right after it.
  private look(path: string): void {
    try {
      const line = firstLine(path)
      // It is long, and a half of it says nothing yet.
      if (!line.endsWith('}')) return
      const meta = line.includes('"parent_thread_id"') ? parseLine(line)?.payload : undefined
      if (meta?.id && meta.parent_thread_id) this.strays.set(path, meta)
      this.seen.add(path)
    } catch { /* the next poll will try again */ }
  }

  private open(path: string, meta: any, parent?: string): void {
    const at = this.beginning(path)
    this.seen.add(path)
    const spawn = meta.source?.subagent?.thread_spawn
    const name = basename(meta.agent_path ?? spawn?.agent_path ?? '').replace(/[_-]+/g, ' ') || meta.agent_nickname || spawn?.agent_nickname || undefined
    this.files.set(meta.id, {
      path, thread: meta.id, since: Math.max(this.startedAt, Date.parse(meta.timestamp) || 0), ...at, sure: at.earlier !== undefined, own: parent === undefined || at.position > 0,
      ...(parent !== undefined && { parent }), ...(name && { name }),
    })
  }

  // Where the lines of this run begin, and what was spent before them.
  private beginning(path: string): Pick<File, 'position' | 'earlier'> {
    const size = statSync(path).size
    let position = size
    let partial = true
    for (const line of linesBackwards(path, size)) {
      const older = !partial && timeOf(line) < this.startedAt
      if (older) {
        const info = line.includes('"token_count"') && parseLine(line)?.payload?.info
        if (info) return { position, earlier: usageOf(info.total_token_usage) }
        continue
      }
      position -= Buffer.byteLength(line) + Number(!partial)
      partial = false
    }
    return { position: Math.max(0, position) }
  }

  // ---------- lines ----------

  private read(file: File): AgentEvent[] {
    const handle = openSync(file.path, 'r')
    let chunk: Buffer
    try {
      chunk = Buffer.alloc(Math.max(0, fstatSync(handle).size - file.position))
      if (chunk.length) chunk = chunk.subarray(0, readSync(handle, chunk, 0, chunk.length, file.position))
    } finally {
      closeSync(handle)
    }
    const end = chunk.lastIndexOf(10) + 1
    if (!end) return []
    file.position += end
    const lines = chunk.subarray(0, end).toString('utf8').split('\n').filter(line => line.includes('"event_msg"'))
    const events = lines.flatMap(line => {
      const row = parseLine(line)
      return row?.type === 'event_msg' && row.payload ? this.event(file, row.payload, Date.parse(row.timestamp)) : []
    })
    const { thread: id, parent, name, since } = file
    if (parent === undefined || file.told) return events
    file.told = true
    return [{ type: 'helper', id, patch: { state: 'working', since, mute: undefined, ...(name && { name }), ...(parent !== this.thread && { parent }) } }, ...events]
  }

  private event(file: File, row: any, at: number): AgentEvent[] {
    const { thread: id, parent } = file
    const helper = parent === undefined ? {} : { helper: id }
    if (row.type === 'thread_settings_applied' && row.thread_id === id) file.own = true
    if (row.type === 'token_count' && row.info?.total_token_usage) {
      const total = usageOf(row.info.total_token_usage)
      if (!file.own) {
        file.earlier = total
        return []
      }
      // Whether a helper goes on counting from the total of its host is not known in advance, but the last answer is always its own.
      file.base ??= file.earlier && (file.sure || same(file.earlier, total)) ? file.earlier : minus(total, usageOf(row.info.last_token_usage))
      file.total = total
      return [{ type: 'spent', spent: { tokens: tokensOf(spent(file)) }, ...helper }]
    }
    // What the agent itself says and does is in its output.
    if (parent === undefined) return []
    if (row.type === 'item_completed') return row.thread_id === id ? this.item(id, row.item ?? {}) : []
    if (!file.own) return []
    if (row.type === 'task_started' && file.told) return [{ type: 'helper', id, patch: { state: 'working' } }]
    if (row.type === 'task_complete') {
      const result = row.last_agent_message ? redact(row.last_agent_message) : undefined
      return [{ type: 'helper', id, patch: { state: 'done', ended: at, ...(result && { result }) } }]
    }
    return row.type === 'turn_aborted' ? [{ type: 'helper', id, patch: { state: 'failed', ended: at } }] : []
  }

  private item(helper: string, item: any): AgentEvent[] {
    switch (item.type) {
      case 'UserMessage': {
        const asked = redact(textOf(item.content))
        return asked ? [{ type: 'helper', id: helper, patch: { asked } }] : []
      }
      case 'Reasoning': return [{ type: 'thought', text: redact(textOf(item.summary_text)), helper }]
      case 'AgentMessage': {
        const text = redact(textOf(item.content))
        return text ? [{ type: 'text', text, helper }] : []
      }
    }
    const changes = Array.isArray(item.changes) ? item.changes.map((change: any) => change.path) : Object.keys(item.changes ?? {})
    const tool = item.type === 'CommandExecution' ? { name: 'shell', summary: summarize(Array.isArray(item.command) ? item.command.join(' ') : item.command) }
      : item.type === 'FileChange' ? { name: 'edit', summary: summarize(changes.join(', ')) }
      : item.type === 'McpToolCall' ? { name: `${item.server}.${item.tool}`, summary: summarize(item.arguments) }
      : item.type === 'WebSearch' ? { name: 'web_search', summary: summarize(item.query) }
      : undefined
    if (!tool) return []
    const ok = item.status !== 'failed' && item.status !== 'declined' && !item.exit_code
    return [{ type: 'tool', ...tool, id: item.id, helper }, { type: 'tool_end', id: item.id, ok, output: clip(item.aggregated_output), helper }]
  }
}

const spent = ({ total, base }: File): Usage => total && base ? minus(total, base) : NOTHING
