import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { homedir } from 'node:os'
import { paths, readInside } from './paths.ts'
import { realPath } from './config.ts'
import { clean, folderKey, outside, type Outside, type Snapshot } from './external.ts'

const LIMIT = 100
const GUARD = 'codex-auto-review' // Codex asks it by itself whether a command is safe: nobody's work
const fresh = (at: number, now: number) => now - at > 600_000 ? 'stale' : 'busy'
const empty = (): Snapshot => ({ sessions: [], limited: false })
const parse = (line: string) => { try { return JSON.parse(line) } catch { return null } }

function names(root: string, folders: boolean) {
  try {
    return readdirSync(root, { withFileTypes: true }).filter(d => folders ? d.isDirectory() : d.isFile()).map(d => d.name)
  } catch { return [] }
}

// Bound each read, ignore partial JSON and never open a pipe or a linked transcript.
const TAIL = 65536
const turns = (codex: boolean) => (l: any) => codex ? l.type === 'event_msg' && ['task_started','task_complete','turn_aborted'].includes(l.payload?.type) : ['user','assistant'].includes(l.type)

// One picture takes more than the usual tail, and then nothing in it tells of the state: a live session is read further back.
function tail(file: string, tells: (line: any) => boolean, live: boolean) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return []
    for (let size = TAIL; ; size *= 8) {
      const chunk = Buffer.alloc(Math.min(size, stat.size))
      const n = readSync(fd, chunk, 0, chunk.length, stat.size - chunk.length)
      const lines = chunk.toString('utf8', 0, n).split('\n').reverse().map(parse).filter(Boolean)
      if (!live || size >= stat.size || size >= TAIL * 64 || lines.some(tells)) return lines
    }
  } finally { closeSync(fd) }
}

function transcripts(root: string, codex: boolean, now: number): Snapshot {
  const files: { path: string, parent: string | null, updated: number }[] = []
  let limited = false
  function scan(dir: string, parent: string | null = null) {
    for (const file of names(dir, false)) {
      if (!file.endsWith('.jsonl') || (codex && !file.startsWith('rollout-'))) continue
      const path = join(dir, file)
      const updated = lstatSync(path, { throwIfNoEntry: false })?.mtimeMs
      if (updated) files.push({ path, parent, updated })
      if (files.length >= 2000) { limited = true; break }
    }
  }
  if (codex) {
    let days = [join(root, 'sessions')]
    for (let i = 0; i < 3; i++) days = days.flatMap(dir => names(dir, true).filter(n => /^\d+$/.test(n)).map(n => join(dir, n))).sort().reverse().slice(0, 101)
    for (const day of days) {
      scan(day)
      if (files.length >= LIMIT) { limited = true; break }
    }
  } else {
    for (const dir of names(root, true)) {
      const project = join(root, dir)
      scan(project)
      for (const id of names(project, true)) {
        if (lstatSync(join(project, id, 'subagents'), { throwIfNoEntry: false })?.isDirectory()) scan(join(project, id, 'subagents'), id)
      }
      if (limited) break
    }
  }
  const sessions: Outside[] = []
  for (const { path, parent, updated } of files.sort((a,b) => b.updated - a.updated).slice(0, LIMIT)) {
    try {
      const tells = turns(codex), lines = tail(path, tells, fresh(updated, now) === 'busy')
      if (!lines.length) continue
      const row: Outside = { id: basename(path, '.jsonl'), parent, project: '', title: '', model: '', agent: '', state: 'unknown', updated }
      if (codex) {
        const meta = parse(readInside(root, path.slice(root.length + 1)).split('\n', 1)[0])?.payload
        if (!meta?.id) continue
        row.id = meta.id
        row.parent = meta.source?.subagent?.thread_spawn?.parent_thread_id ?? null
        row.folderId = folderKey(meta.cwd)
        row.project = clean(basename(String(meta.cwd ?? '')))
        row.model = clean(lines.find(l => l.type === 'turn_context')?.payload?.model)
        if (row.model === GUARD) continue
        row.tool = clean(lines.find(l => l.type === 'response_item' && l.payload?.type === 'function_call')?.payload.name)
        const event = lines.find(tells)
        if (event) row.state = event.payload.type === 'task_started' ? fresh(updated, now) : 'idle'
      } else {
        const event = lines.find(tells)
        if (!event) continue
        if (!parent && event.sessionId) row.id = String(event.sessionId)
        row.folderId = folderKey(event.cwd)
        row.project = clean(basename(String(event.cwd ?? '')))
        // Beside a helper lies what it was asked for, in a few words of its parent.
        const about = parent ? parse(readInside(root, path.slice(root.length + 1).replace(/\.jsonl$/, '.meta.json'))) : undefined
        row.title = clean(about?.description ?? lines.find(l => l.type === 'custom-title')?.customTitle)
        row.agent = clean(about?.agentType)
        row.model = clean(lines.find(l => l.type === 'assistant')?.message?.model)
        const tool = lines.flatMap(l => Array.isArray(l.message?.content) ? l.message.content : []).find(p => p?.type === 'tool_use')
        row.tool = clean(tool?.name)
        row.state = event.isApiErrorMessage ? 'failed' : event.message?.stop_reason === 'end_turn' ? 'idle'
          // A helper may end by a call that hands its work back, and says nothing after it.
          : parent && tool?.name === 'SubagentHandback' ? 'idle'
          : event.message?.stop_reason === 'tool_use' || event.type === 'user' ? fresh(updated, now) : 'unknown'
      }
      sessions.push(row)
    } catch { /* A live transcript may disappear during rotation. */ }
  }
  return { sessions, limited: limited || files.length > LIMIT }
}

function codexSessions(home: string, now: number): Snapshot {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  let db, history
  try {
    db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true })
    history = new DatabaseSync(join(home, 'thread_history_1.sqlite'), { readOnly: true })
    for (const d of [db, history]) d.exec('PRAGMA trusted_schema=OFF; BEGIN')
    const rows = db.prepare(`select t.id, t.cwd, t.model, t.agent_role, t.name, t.updated_at_ms, e.parent_thread_id
      from threads t left join thread_spawn_edges e on e.child_thread_id=t.id
      where t.archived=0 and coalesce(t.model,'')<>? order by t.updated_at_ms desc limit ?`).all(GUARD, LIMIT + 1)
    const turn = history.prepare('select status,started_at,completed_at from thread_turns where thread_id=? order by rollout_ordinal desc limit 1')
    const item = history.prepare('select created_at_ms from thread_items where thread_id=? order by rollout_ordinal desc limit 1')
    const tool = history.prepare(`select item_type from thread_items where thread_id=? and item_type in
      ('commandExecution','fileChange','mcpToolCall','webSearch','collabAgentToolCall','imageView','dynamicToolCall') order by rollout_ordinal desc limit 1`)
    const sessions = rows.slice(0, LIMIT).map((r): Outside => {
      const id = String(r.id), t = turn.get(id)
      const updated = Math.max(Number(r.updated_at_ms), Number(item.get(id)?.created_at_ms ?? 0), Number(t?.completed_at ?? t?.started_at ?? 0) * 1000)
      const state = t?.status === 'inProgress' ? fresh(updated, now) : t?.status === 'failed' ? 'failed'
        : ['completed','interrupted'].includes(String(t?.status)) ? 'idle' : 'unknown'
      return { id, folderId:folderKey(r.cwd), parent: r.parent_thread_id ? String(r.parent_thread_id) : null, project: clean(basename(String(r.cwd))),
        title: clean(r.name), agent: clean(r.agent_role), model: clean(r.model), tool: clean(tool.get(id)?.item_type), state, updated }
    })
    return { sessions, limited: rows.length > LIMIT }
  } catch {
    return transcripts(home, true, now)
  } finally { db?.close(); history?.close() }
}

// One atomic snapshot per producer. File name is its namespace, never supplied by an HTTP caller.
function custom(dir: string, now: number): Snapshot {
  const result = empty()
  const files = names(dir, false).filter(n => /^[a-z0-9_-]{1,40}\.json$/i.test(n))
  result.limited = files.length > 20
  for (const file of files.slice(0, 20)) {
    const source = basename(file, '.json'), rows = parse(readInside(dir, file))
    if (!Array.isArray(rows)) { result.error = 'unavailable'; continue }
    const ids = new Set<string>()
    for (const r of rows) {
      if (result.sessions.length >= LIMIT) { result.limited = true; break }
      if (!r || typeof r.id !== 'string' || !/^[\w.-]{1,128}$/.test(r.id) || ids.has(r.id)
          || !Number.isSafeInteger(r.updated) || r.updated <= 0 || r.updated > now + 60000) continue
      ids.add(r.id)
      result.sessions.push({ id: source + '/' + r.id, parent: typeof r.parent === 'string' ? source + '/' + clean(r.parent) : null,
        source, project: clean(r.project), title: clean(r.title), model: clean(r.model), agent: clean(r.agent), tool: clean(r.tool),
        updated: r.updated, state: r.state === 'busy' ? fresh(r.updated, now) : ['idle','failed'].includes(r.state) ? r.state : 'unknown' })
    }
  }
  return result
}

export function observed(owned: Set<string>, now = Date.now()): Snapshot {
  const sources: [string, Snapshot][] = [
    ['OpenCode', outside(owned, undefined, now)],
    ['Codex', codexSessions(process.env.CODEX_HOME || join(homedir(), '.codex'), now)],
    ['Claude Code', transcripts(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'), false, now)],
    ['Other', custom(join(paths().data, 'observers'), now)],
  ]
  const result = empty()
  // There the Marshal and the others who only think keep what they were asked, so it is no session of the owner.
  const room = join(paths().data, 'marshal'), rooms = new Set([folderKey(room), folderKey(realPath(room))])
  result.issues = []
  for (const [source, snap] of sources) {
    if (snap.error === 'unavailable') result.issues.push(source)
    result.limited ||= snap.limited
    const hidden = new Set(source === 'OpenCode' || source === 'Other' ? [] : owned)
    for (let i = 0; i < snap.sessions.length; i++) {
      const size = hidden.size
      for (const row of snap.sessions) if (row.parent && hidden.has(row.parent)) hidden.add(row.id)
      if (size === hidden.size) break
    }
    for (const s of snap.sessions) if (!hidden.has(s.id) && !(s.folderId && rooms.has(s.folderId))) {
      result.sessions.push({ ...s, source: s.source ?? source, id: source + ':' + s.id, parent: s.parent && source + ':' + s.parent })
    }
  }
  result.sessions.sort((a,b) => b.updated - a.updated)
  return result
}
