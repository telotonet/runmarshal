import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, isAbsolute, normalize } from 'node:path'
import { redact } from './secrets.ts'

const LIMIT = 200
type State = 'busy' | 'idle' | 'failed' | 'stale' | 'unknown'
// Match sessions across clients without exposing absolute paths to the page.
export function folderKey(path:unknown) {
  if (typeof path!=='string'||!isAbsolute(path)) return undefined
  const key = createHash('sha256').update(normalize(path).replace(/\/+$/,'')).digest('hex').slice(0,32)
  paths.set(key, path)
  return key
}
// The path itself is needed only here, to tell whether a folder belongs to a company.
const paths = new Map<string, string>()
export const folderOf = (key: string | undefined) => key === undefined ? undefined : paths.get(key)
export interface Outside {
  folderId?: string
  source?: string, id: string, parent: string | null, project: string, title: string, agent: string, model: string,
  state: State, updated: number, tool?: string, status?: string
  crew?: string // whose folder it works in, only for the page
  hidden?: true // the owner has put it away, or its parent
  topic?: string // its first request when it has no title, only for the page
  asks?: string // the question to the owner it has ended with
}
export interface Snapshot {
  issues?: string[], sessions: Outside[], limited: boolean, error?: 'missing' | 'unavailable'
}

/** The name of a folder when it says something: the home and the nameless folders of the Claude app do not. */
export const folderName = (name: string) => /^scratch-\d/.test(name) || name === basename(homedir()) ? '' : name

export const clean = (value: unknown) => typeof value === 'string' ? redact(value.slice(0, 180)).replace(/\p{C}/gu, ' ').trim() : ''

// Only read OpenCode's projection. Never deserialize messages, tool arguments or results.
export function outside(owned: Set<string>, file = join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'opencode/opencode.db'), now = Date.now()): Snapshot {
  const empty = { sessions: [], limited: false }
  if (!existsSync(file)) return { ...empty, error: 'missing' }
  let db
  try {
    db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file, { readOnly: true })
    db.exec('PRAGMA trusted_schema=OFF; BEGIN')
    const rows = db.prepare(`SELECT id,parent_id,directory,title,agent,time_updated,time_busy,time_idle,idle_outcome,
      CASE WHEN json_valid(model) THEN json_extract(model,'$.providerID') END AS provider,
      CASE WHEN json_valid(model) THEN json_extract(model,'$.id') END AS model_id
      FROM session_v2 WHERE time_archived IS NULL
      ORDER BY (coalesce(time_busy,0)>coalesce(time_idle,0)) DESC, time_updated DESC, id LIMIT ?`).all(LIMIT + 1)
    const last = db.prepare(`SELECT json_extract(p.data,'$.name') AS name, json_extract(p.data,'$.state.status') AS status
      FROM session_message m JOIN session_part p ON p.message_id=m.id
      WHERE m.session_id=? AND p.type='tool' AND json_valid(p.data)
      ORDER BY m.seq DESC,p.ordinal DESC LIMIT 1`)
    const sessions: Outside[] = []
    const hidden = new Set(owned)
    // Steps of crews by the number of the task, and short questions of the service itself, which have none.
    for (const r of rows) if (/^baton( [a-z][2-9][a-z][2-9](-\d+)*)?$/.test(String(r.title))) hidden.add(String(r.id))
    for (let i = 0; i < rows.length; i++) {
      const size = hidden.size
      for (const r of rows) if (r.parent_id && hidden.has(String(r.parent_id))) hidden.add(String(r.id))
      if (size === hidden.size) break
    }
    for (const r of rows.slice(0, LIMIT)) {
      const id = String(r.id)
      if (hidden.has(id)) continue
      const tool = last.get(id)
      const busy = Number(r.time_busy) > Number(r.time_idle)
      const updated = Math.max(Number(r.time_updated), Number(r.time_busy), Number(r.time_idle))
      const state = busy ? now - updated > 600_000 ? 'stale' : 'busy'
        : r.idle_outcome === 'failed' ? 'failed' : r.time_idle ? 'idle' : 'unknown'
      sessions.push({ id, folderId:folderKey(r.directory), parent: r.parent_id ? String(r.parent_id) : null, project: clean(basename(String(r.directory))),
        title: clean(r.title), agent: clean(r.agent), model: [clean(r.provider), clean(r.model_id)].filter(Boolean).join('/'),
        state, updated, ...(tool && { tool: clean(tool.name), status: clean(tool.status) }) })
    }
    return { sessions, limited: rows.length > LIMIT }
  } catch {
    return { ...empty, error: 'unavailable' }
  } finally {
    db?.close()
  }
}

export interface Hidden { id: string, at: number, busy?: true }
/** Marks what the owner has put away. What had ended comes back when it is written to again; what was at work is his to bring back. */
export function veil(rows: Outside[], hidden: Hidden[]): Outside[] {
  if (!hidden.length) return rows
  const byId = new Map(rows.map(row => [row.id, row]))
  const away = new Set(hidden.filter(({ id, at, busy }) => busy || (byId.get(id)?.updated ?? 0) <= at + 5000).map(({ id }) => id))
  const under = (row: Outside, seen = new Set<string>()): boolean => away.has(row.id) || Boolean(row.parent && !seen.has(row.id) && byId.has(row.parent) && under(byId.get(row.parent)!, seen.add(row.id)))
  return rows.map(row => under(row) ? { ...row, hidden: true } : row)
}

/** How many sessions are at work. One that waits for its helpers is, too. */
export function working(rows: Outside[]): number {
  const byId = new Map(rows.map(row => [row.id, row]))
  const top = (row: Outside, seen = new Set<string>()): string => { const parent = row.parent ? byId.get(row.parent) : undefined; return parent && !seen.has(row.id) ? top(parent, seen.add(row.id)) : row.id }
  return new Set(rows.filter(({ state }) => state === 'busy').map(row => top(row))).size
}

export function counts({ sessions, limited, error, issues }: Snapshot) {
  const states = { busy: 0, idle: 0, failed: 0, stale: 0, unknown: 0 }
  const sources = { opencode: 0, codex: 0, claude: 0, other: 0 }
  for (const s of sessions) {
    states[s.state]++
    const source = s.id.startsWith('Other:') ? 'other' : s.source === 'Codex' ? 'codex' : s.source === 'Claude Code' ? 'claude' : 'opencode'
    sources[source]++
  }
  return { ...states, sources, helpers: sessions.filter(s => s.parent).length, limited, error, issues }
}
