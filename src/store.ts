import { Registry } from './registry.ts'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { keepBefore, USUAL_KEEP_DAYS } from './limits.ts'
import { isGoalOver, isGoalRoot } from './goal.ts'
import { waitsAnswer } from './graph.ts'
import { deedOf } from './memory.ts'
import type { KeptDeed } from './memory.ts'
import { paths } from './paths.ts'
import type { Area, CrewNews, Graph, Helper, HealthRow, JournalEntry, Leg, LimitWindow, Link, Task, TaskState } from './types.ts'

type Spots = Record<string, [x: number, y: number]>

const TRACE_TEXT = 600
const TRACE_ROWS = 1500 // of one leg

export interface StoreEvent {
  id: number
  at: number
  kind: 'switch' | 'down' | 'up' | 'task' | 'limit' | 'error' | 'permit'
  text: string
  task?: string
  data?: unknown
}

export interface UsageRow {
  at: number
  source: 'gateway' | 'agent'
  provider: string
  model: string
  input: number
  output: number
  cached?: number
  cost?: number
  ok: boolean
}

/** What the journal does not hold, because the next agents read it: thoughts and words of the agent, words and deeds of its helpers. */
export interface TraceRow { id: number, task: string, at: number, leg: number, helper?: string, kind: 'thinks' | 'says' | 'does', text: string }

/** One row of the journal or of the trace, for the conversation. */
export type Said =
  | { from: 'journal', id: number, task: string, at: number, leg: number, agent: string, kind: Exclude<JournalEntry['kind'], 'tool_end'>, text: string }
  | { from: 'trace' } & TraceRow

export interface UsageTotal {
  source: UsageRow['source']
  provider: string
  model: string
  input: number
  output: number
  requests: number
  errors: number
  cost: number
}

/** A message of a work chat. It is kept only until the digest has read it, see digest.ts. */
export interface ChatRow { id: string, service: string, room: string, at: number, who: string, mine: boolean, text: string }

const SCHEMA = `
  create table if not exists health (key text primary key, data text not null);
  create table if not exists limits (account text primary key, at integer not null, windows text not null);
  create table if not exists usage (
    at integer not null, source text not null, provider text not null, model text not null,
    input integer not null, output integer not null, cached integer not null, cost real not null, ok integer not null);
  create index if not exists usage_at on usage (at);
  create table if not exists events (
    id integer primary key autoincrement, at integer not null, kind text not null, text text not null, task text, data text);
  create table if not exists tasks (
    id text primary key, state text not null, createdAt integer not null, updatedAt integer not null, data text not null);
  create table if not exists legs (id integer primary key autoincrement, task text not null, data text not null);
  create index if not exists legs_task on legs (task);
  create table if not exists journal (
    id integer primary key autoincrement, task text not null, at integer not null, leg integer not null,
    agent text not null, kind text not null, text text not null);
  create index if not exists journal_task on journal (task);
  create table if not exists helpers (task text not null, id text not null, leg integer not null, data text not null, primary key (task, id));
  create table if not exists trace (
    id integer primary key autoincrement, task text not null, at integer not null, leg integer not null, helper text, kind text not null, text text not null);
  create index if not exists trace_leg on trace (task, leg, id);
  create index if not exists trace_at on trace (task, at);
  create index if not exists journal_at on journal (task, at, kind);
  create index if not exists tasks_parent on tasks (json_extract(data, '$.parent'));
  create table if not exists links (
    id text primary key, "from" text not null, "to" text not null, note text, createdAt integer not null, at integer, unique ("from", "to"));
  create table if not exists sources (id text primary key, data text not null);
  -- What sources have found, one list for all: nothing here is ever taken again by itself.
  create table if not exists tickets (key text primary key, source text not null, task text, version text, at integer not null, state text not null);
  create table if not exists areas (id text primary key, name text not null, crews text not null, createdAt integer not null, work integer);
  drop table if exists layout; -- older versions kept the places of cards here
  -- Where the circles stand on the graph, see Graph.places. hand: the owner has put it there, the others only stood so at that moment.
  create table if not exists places (id text primary key, x real not null, y real not null, hand integer not null, at integer not null);
  -- Crews that have been linked with the others of their project once: what the owner has parted since then stays parted.
  create table if not exists introduced (crew text primary key);
  create table if not exists canvas (id text primary key, data text not null);
  create index if not exists tasks_mission on tasks(json_extract(data, '$.missionRoot'));
  create table if not exists news (
    id integer primary key autoincrement, at integer not null, "from" text not null, "to" text not null, kind text not null, text text not null,
    task text not null, step text, about integer, root text, held integer);
  create index if not exists news_to on news ("to", root);
  create index if not exists news_from on news ("from", "to");
  -- Compact memory of past tasks, kept after their full rows and journals are pruned.
  create table if not exists memories (
    id text primary key, crew text, at integer not null, forget integer not null default 0, data text not null);
  create index if not exists memories_crew on memories (crew, at);
  -- Flows, their runs, links between sessions, letters that wait for the owner: one row each, see docs/MARSHAL.md.
  create table if not exists docs (kind text not null, id text not null, at integer not null, data text not null, primary key (kind, id));
  create table if not exists chat (id text primary key, service text not null, room text not null, at integer not null, who text not null, mine integer not null, text text not null);
  create index if not exists chat_at on chat (at);
`

function openDatabase(file: string): DatabaseSync {
  // node:sqlite announces itself as experimental while loading; a static import would be too early to intercept.
  const emitWarning = process.emitWarning
  process.emitWarning = ((warning: string, ...rest: any[]) => {
    if (!String(warning).startsWith('SQLite is an experimental')) emitWarning.call(process, warning, ...rest)
  }) as typeof process.emitWarning
  try {
    const sqlite = process.getBuiltinModule('node:sqlite')
    return new sqlite.DatabaseSync(file)
  } finally {
    process.emitWarning = emitWarning
  }
}

const PLACED = 500 // agents come and go, and their ids with them: the oldest are forgotten

/** `taken` until its task is over for the owner too. */
export interface Ticket { key: string, source: string, task?: string, version?: string, at: number, state: 'taken' | 'done' | 'dropped' }

export class Store extends EventEmitter<{
  source: [id: string], event: [StoreEvent], journal: [taskId: string, entry: JournalEntry], task: [Task], leg: [Leg], helper: [taskId: string, helper: Helper], trace: [TraceRow],
  news: [CrewNews] // said, and once more when a task gets it
  doc: [kind: string, id: string]
}> {
  readonly registry: Registry
  private db: DatabaseSync
  private statements = new Map<string, StatementSync>()

  constructor(file: string, keepDays: number = USUAL_KEEP_DAYS) {
    super()
    this.db = openDatabase(file)
    this.db.exec('pragma busy_timeout = 5000; pragma journal_mode = wal; pragma synchronous = normal;')
    this.db.exec(SCHEMA)
    this.registry = new Registry(this.db)
    if (!this.all('pragma table_info(links)').some(({ name }) => name === 'auto')) this.db.exec('alter table links add column auto integer')
    if (!this.all('pragma table_info(links)').some(({ name }) => name === 'quiet')) this.db.exec('alter table links add column quiet integer')
    this.prune(keepDays)
  }

  close(): void {
    this.db.close()
  }

  // All or nothing: a daemon killed in the middle leaves no half of a change.
  atomic<T>(change: () => T): T {
    if (this.db.isTransaction) return change()
    this.db.exec('begin immediate')
    try {
      const result = change()
      this.db.exec('commit')
      return result
    } catch (error) {
      this.db.exec('rollback')
      throw error
    }
  }

  health(): HealthRow[] {
    return this.all('select data from health order by key').map(row => JSON.parse(row.data))
  }

  missionSpend(id: string) {
    const rows = this.all(`select json_extract(t.data,'$.crew') crew, sum(json_extract(l.data,'$.cost.usd')) cost
      from tasks t join tasks s on json_extract(s.data,'$.parent')=t.id join legs l on l.task=s.id
      where t.id=? or json_extract(t.data,'$.missionRoot')=? group by crew`, id, id)
    const byCrew = new Map<string, number>(rows.map(r => [r.crew, r.cost ?? 0]))
    return { byCrew, usd: [...byCrew.values()].reduce((a,b) => a+b, 0) }
  }

  canvas() { return this.all('select data from canvas order by rowid').map(row => JSON.parse(row.data)) }
  putCanvas(id: string, item?: object) {
    if (item) this.run('insert into canvas values (?,?) on conflict(id) do update set data=excluded.data', id, JSON.stringify(item))
    else this.run('delete from canvas where id=?', id)
  }

  doc<T>(kind: string, id: string): T | undefined {
    const [row] = this.all('select data from docs where kind = ? and id = ?', kind, id)
    return row && JSON.parse(row.data)
  }

  /** In the order in which they were made. */
  docs<T>(kind: string): T[] {
    return this.all('select data from docs where kind = ? order by at, rowid', kind).map(row => JSON.parse(row.data))
  }

  putDoc<T extends object>(kind: string, id: string, data: T): T {
    this.run('insert into docs values (?, ?, ?, ?) on conflict (kind, id) do update set data = excluded.data', kind, id, Date.now(), JSON.stringify(data))
    this.emit('doc', kind, id)
    return data
  }

  dropDoc(kind: string, id: string): void {
    this.run('delete from docs where kind = ? and id = ?', kind, id)
    this.emit('doc', kind, id)
  }

  /** False when it is known already. */
  addChat(row: ChatRow): boolean {
    return this.prepare('insert or ignore into chat values (?, ?, ?, ?, ?, ?, ?)').run(row.id, row.service, row.room, row.at, row.who, Number(row.mine), row.text).changes > 0
  }

  chatSince(at: number, limit = 2000): ChatRow[] {
    return this.all('select * from (select * from chat where at > ? order by at desc limit ?) order by at', at, limit).map(row => ({ ...row, mine: Boolean(row.mine) }) as ChatRow)
  }

  chatAbout(words: string, limit = 12): ChatRow[] {
    return this.all("select * from (select * from chat where text like ? escape '\\' order by at desc limit ?) order by at", `%${words.replace(/[\\%_]/g, '\\$&')}%`, limit).map(row => ({ ...row, mine: Boolean(row.mine) }) as ChatRow)
  }

  dropChat(before: number): void { this.run('delete from chat where at < ?', before) }

  getHealth(key: string): HealthRow | undefined {
    const [row] = this.all('select data from health where key = ?', key)
    return row && JSON.parse(row.data)
  }

  putHealth(row: HealthRow): void {
    this.run('insert or replace into health values (?, ?)', row.key, JSON.stringify(row))
  }

  clearHealth(key: string): void {
    this.run('delete from health where key = ?', key)
  }

  addUsage(row: UsageRow): void {
    this.run('insert into usage values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      row.at, row.source, row.provider, row.model, row.input, row.output, row.cached ?? 0, row.cost ?? 0, Number(row.ok))
  }

  usageSince(at: number): UsageTotal[] {
    return this.all(`select source, provider, model, sum(input) input, sum(output) output,
      count(*) requests, sum(1 - ok) errors, sum(cost) cost
      from usage where at >= ? group by source, provider, model order by requests desc`, at).map(row => ({ ...row }))
  }

  addEvent(event: Omit<StoreEvent, 'id'>): StoreEvent {
    const id = this.run('insert into events (at, kind, text, task, data) values (?, ?, ?, ?, ?)',
      event.at, event.kind, event.text, event.task ?? null, event.data === undefined ? null : JSON.stringify(event.data))
    const saved = { id, ...event }
    this.emit('event', saved)
    return saved
  }

  // Newest first.
  events(limit: number, afterId = 0): StoreEvent[] {
    return this.all('select * from events where id > ? order by id desc limit ?', afterId, limit).map(({ task, data, ...row }) => ({
      ...row, ...(task !== null && { task }), ...(data !== null && { data: JSON.parse(data) }),
    }))
  }

  // Claude reports one window at a time, so the others stay until they reset.
  putLimits(account: string, windows: LimitWindow[]): void {
    const now = Date.now()
    const merged = new Map((this.limits().find(row => row.account === account)?.windows ?? []).map(window => [window.name, window]))
    for (const window of windows) merged.set(window.name, window)
    const current = [...merged.values()].filter(window => windows.includes(window) || (window.resetAt ?? 0) > now)
    this.run('insert or replace into limits values (?, ?, ?)', account, now, JSON.stringify(current))
  }

  limits(): { account: string, windows: LimitWindow[], at: number }[] {
    return this.all('select * from limits order by account').map(row => ({ account: row.account, windows: JSON.parse(row.windows), at: row.at }))
  }

  createTask(task: Task): Task {
    this.run('insert into tasks values (?, ?, ?, ?, ?)', task.id, task.state, task.createdAt, task.updatedAt, JSON.stringify(task))
    this.emit('task', task)
    return task
  }

  getTask(id: string): Task | undefined {
    const [row] = this.all('select data from tasks where id = ?', id)
    return row && JSON.parse(row.data)
  }

  // A key with an undefined value clears the field.
  updateTask(id: string, patch: Partial<Omit<Task, 'id'>>): Task {
    const current = this.getTask(id)
    if (!current) throw new Error(`unknown task ${id}`)
    const task: Task = { ...current, updatedAt: Date.now(), ...patch }
    this.run('update tasks set state = ?, updatedAt = ?, data = ? where id = ?', task.state, task.updatedAt, JSON.stringify(task), id)
    this.emit('task', task)
    return task
  }

  // Newest first. `top` leaves out the steps of crews and, without `looks`, whoever only looks for work: that is not a task for the owner.
  listTasks({ state, limit = -1, top = false, looks = !top, crew }: { state?: TaskState, limit?: number, top?: boolean, looks?: boolean, crew?: string } = {}): Task[] {
    return this.all(`select data from tasks where state = coalesce(?, state)
      and (? = 0 or json_extract(data, '$.parent') is null) and (? is null or json_extract(data, '$.crew') = ?)
      and (? = 1 or json_extract(data, '$.mode') is not 'look')
      order by createdAt desc, rowid desc limit ?`, state ?? null, Number(top), crew ?? null, crew ?? null, Number(looks), limit)
      .map(row => JSON.parse(row.data))
  }

  /** With everything that is known about it. */
  dropTask(id: string): void {
    this.atomic(() => {
      for (const { id: one } of [...this.steps(id), { id }]) {
        for (const table of ['legs', 'journal', 'events', 'helpers', 'trace']) this.run(`delete from ${table} where task = ?`, one)
        this.run('delete from tasks where id = ?', one)
      }
    })
  }

  /** Compact memories of past tasks kept after pruning, newest first. */
  keptDeeds(crew?: string): KeptDeed[] {
    const rows = crew === undefined
      ? this.all('select forget, data from memories order by at desc, rowid desc')
      : this.all('select forget, data from memories where crew = ? order by at desc, rowid desc', crew)
    return rows.map(({ forget, data }) => this.keptFrom(forget, data))
  }

  keptDeed(id: string): KeptDeed | undefined {
    const [row] = this.all('select forget, data from memories where id = ?', id)
    return row && this.keptFrom(row.forget, row.data)
  }

  private keptFrom(forget: number, data: string): KeptDeed {
    const record = JSON.parse(data) as KeptDeed
    if (forget) record.forget = true
    else delete record.forget
    return record
  }

  private putKeptDeed(record: KeptDeed): void {
    this.run(`insert into memories (id, crew, at, forget, data) values (?, ?, ?, ?, ?)
      on conflict(id) do update set crew = excluded.crew, at = excluded.at, forget = excluded.forget, data = excluded.data`,
      record.id, record.crew ?? null, record.at, record.forget ? 1 : 0, JSON.stringify(record))
  }

  /** A past task that has only its compact memory left, in the shape of a task. */
  keptTask(id: string): Task | undefined {
    const record = this.keptDeed(id)
    if (!record) return undefined
    return {
      id: record.id, title: record.title, dir: '', project: record.project ?? '', prompt: record.prompt, team: '',
      ...(record.crew !== undefined && { crew: record.crew }), ...(record.mode !== undefined && { mode: record.mode }),
      ...(record.tracker !== undefined && { tracker: record.tracker }), ...(record.work && { work: true as const }),
      state: record.state ?? 'done', ...(record.forget === true && { forget: true }),
      createdAt: record.at, updatedAt: record.at,
    }
  }

  /** Hides or returns a task in memory, both while its full rows are here and after they are pruned. */
  setForget(id: string, on: boolean): boolean {
    const live = this.getTask(id), kept = this.keptDeed(id)
    if (!live && !kept) return false
    this.atomic(() => {
      // Nothing has happened to the task itself: an old failure must not look like a new one.
      if (live) this.updateTask(id, { forget: on || undefined, updatedAt: live.updatedAt })
      if (kept) {
        const record: KeptDeed = { ...kept }
        if (on) record.forget = true
        else delete record.forget
        this.run('update memories set forget = ?, data = ? where id = ?', on ? 1 : 0, JSON.stringify(record), id)
      }
    })
    return true
  }

  // In the order of work.
  steps(root: string): Task[] {
    return this.all(`select data from tasks where json_extract(data, '$.parent') = ? order by rowid`, root).map(row => JSON.parse(row.data))
  }

  // Goal parts are top-level tasks of their crews, linked by `goal` to the goal root.
  goalParts(root: string): Task[] {
    return this.all(`select data from tasks where json_extract(data, '$.goal') = ? and json_extract(data, '$.parent') is null order by rowid`, root).map(row => JSON.parse(row.data))
  }

  links(): Link[] {
    return this.all('select * from links order by createdAt, id').map(({ note, at, auto, quiet, ...row }) => ({
      ...row, ...(note !== null && { note }), ...(at !== null && { at }), ...(auto && { auto: true as const }), ...(quiet && { quiet: true as const }),
    }))
  }

  /** The crews whose bans work in this one too. The links that baton has made itself never bring a ban, see `livingLinks`. */
  linkedTo(crew: string): Link[] {
    return this.links().filter(link => link.to === crew && !link.auto)
  }

  // One link per pair and direction: a second one can only change the note, and make it the owner's own.
  addLink({ id, from, to, note, createdAt, auto }: Link): Link {
    this.run(`insert into links (id, "from", "to", note, createdAt, auto) values (?, ?, ?, ?, ?, ?)
      on conflict ("from", "to") do update set note = coalesce(excluded.note, note), auto = excluded.auto`, id, from, to, note ?? null, createdAt, auto ? 1 : null)
    return this.links().find(link => link.from === from && link.to === to)!
  }

  touchLink(id: string, at: number): void {
    this.run('update links set at = ? where id = ?', at, id)
  }

  removeLink(id: string): boolean {
    const link = this.links().find(link => link.id === id)
    if (!link) return false
    this.atomic(() => {
      this.run('delete from links where id = ?', id)
      // Linked anew after a month, they must not hear what was said before they were parted.
      this.run('delete from news where "from" = ? and "to" = ? and root is null', link.from, link.to)
    })
    return true
  }

  introduced(): string[] {
    return this.all('select crew from introduced').map(({ crew }) => crew)
  }

  introduce(crew: string): void {
    this.run('insert or ignore into introduced values (?)', crew)
  }

  /** Its place on the graph and its links. */
  forgetCrew(crew: string): void {
    this.atomic(() => {
      this.dropPlaces(crew)
      this.run('delete from introduced where crew = ?', crew)
      this.run('delete from links where "from" = ? or "to" = ?', crew, crew)
      // The id is made of the folder, so a new crew may get it.
      this.run('delete from news where ("from" = ? or "to" = ?) and root is null', crew, crew)
    })
  }

  source<T>(id: string): T | undefined {
    const [row] = this.all('select data from sources where id = ?', id)
    return row && JSON.parse(row.data)
  }

  putSource(id: string, data: object): void {
    this.run('insert or replace into sources values (?, ?)', id, JSON.stringify(data))
    this.emit('source', id)
  }

  // The keys of a schedule name the source itself, so they are of no use without it.
  removeSource(id: string): void {
    this.atomic(() => {
      this.run('delete from sources where id = ?', id)
      this.run(`delete from tickets where source = ? and key like 'schedule:%'`, id)
    })
  }

  // The second one with the same key is refused.
  // `again`: the owner has asked for it by its name once more.
  addTicket({ key, source, task, version, at, state }: Ticket, again = false): void {
    this.run(`insert ${again ? 'or replace ' : ''}into tickets values (?, ?, ?, ?, ?, ?)`, key, source, task ?? null, version ?? null, at, state)
  }

  ticket(key: string): Ticket | undefined {
    return this.ticketsFrom(this.all('select * from tickets where key = ?', key))[0]
  }

  // Oldest first.
  tickets(source: string, state?: Ticket['state']): Ticket[] {
    return this.ticketsFrom(this.all('select * from tickets where source = ? and state = coalesce(?, state) order by at, rowid', source, state ?? null))
  }

  private ticketsFrom(rows: any[]): Ticket[] {
    return rows.map(({ task, version, ...row }) => ({ ...row, ...(task !== null && { task }), ...(version !== null && { version }) }))
  }

  // What the owner did not want has cost nothing. `shown`: only those that nobody has begun yet, or only the others.
  ticketsSince(source: string, at: number, shown?: boolean): number {
    return this.all(`select count(*) n from tickets left join tasks on tasks.id = tickets.task where source = ? and at >= ? and tickets.state != 'dropped'
      and coalesce(?, json_extract(tasks.data, '$.asks') is 'start') = (json_extract(tasks.data, '$.asks') is 'start')`, source, at, shown === undefined ? null : Number(shown))[0].n
  }

  endTicket(key: string, state: Ticket['state']): void {
    this.run('update tickets set state = ? where key = ?', state, key)
  }

  dropTicket(task: string): void {
    this.run(`update tickets set state = 'dropped' where task = ?`, task)
  }

  /** An empty note takes the old one away. */
  noteLink(id: string, note: string): boolean {
    const known = this.links().some(link => link.id === id)
    this.run('update links set note = ? where id = ?', note || null, id)
    return known
  }

  quietLink(id: string, quiet: boolean): boolean {
    const known = this.links().some(link => link.id === id)
    this.run('update links set quiet = ? where id = ?', quiet ? 1 : null, id)
    return known
  }

  // ---------- what crews say to each other ----------

  addNews(news: Omit<CrewNews, 'id'>): CrewNews {
    const { at, from, to, kind, text, task, step = null, about = null, root = null, held } = news
    const id = this.run('insert into news (at, "from", "to", kind, text, task, step, about, root, held) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      at, from, to, kind, text, task, step, about, root, held ? 1 : null)
    const saved = { id, ...news }
    this.emit('news', saved)
    return saved
  }

  /** A task has got it. */
  giveNews(id: number, root: string, held?: true): CrewNews {
    this.run('update news set root = ?, held = coalesce(held, ?) where id = ?', root, held ? 1 : null, id)
    const news = this.oneNews(id)!
    this.emit('news', news)
    return news
  }

  oneNews(id: number): CrewNews | undefined {
    return this.newsRows('where id = ?', id)[0]
  }

  /** What waits for the next task of a crew, oldest first. */
  waitingNews(to: string): CrewNews[] {
    return this.newsRows('where "to" = ? and root is null order by id', to)
  }

  /** What a task has said and what it has got, oldest first. */
  newsOf(root: string): CrewNews[] {
    return this.newsRows('where task = ? or root = ? order by id', root, root)
  }

  /** Between two crews, both ways, oldest first. */
  newsBetween(a: string, b: string, limit: number): CrewNews[] {
    return this.newsRows('where ("from" = ? and "to" = ?) or ("from" = ? and "to" = ?) order by id desc limit ?', a, b, b, a, limit).reverse()
  }

  lastNews(from: string, to: string): CrewNews | undefined {
    return this.newsRows('where "from" = ? and "to" = ? order by id desc limit 1', from, to)[0]
  }

  private newsRows(rest: string, ...values: SQLInputValue[]): CrewNews[] {
    return this.all(`select * from news ${rest}`, ...values).map(({ held, ...row }) =>
      ({ ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)), ...(held && { held: true }) }) as CrewNews)
  }

  areas(): Area[] {
    return this.all('select id, name, crews, work from areas order by createdAt, id').map(({ id, name, crews, work }) => ({ id, name, crews: JSON.parse(crews), ...(work && { work: true as const }) }))
  }

  // An outline around nobody is gone.
  putArea({ id, name, crews, work }: Area): void {
    if (!crews.length) return this.removeArea(id)
    this.run(`insert into areas values (?, ?, ?, ?, ?) on conflict (id) do update set name = excluded.name, crews = excluded.crews, work = excluded.work`, id, name, JSON.stringify(crews), Date.now(), work ? 1 : null)
  }

  removeArea(id: string): void {
    this.run('delete from areas where id = ?', id)
  }

  places(): NonNullable<Graph['places']> {
    return Object.fromEntries(this.all('select id, x, y, hand from places').map(({ id, x, y, hand }) => [id, hand ? [x, y, 1] : [x, y]]))
  }

  /** `stood` is the whole picture at this moment, and it never moves what the owner has placed. */
  putPlaces(placed: Spots, stood: Spots, at = Date.now()): void {
    this.atomic(() => {
      this.run('delete from places where hand = 0')
      for (const [id, [x, y]] of Object.entries(stood)) this.run('insert or ignore into places values (?, ?, ?, 0, ?)', id, x, y, at)
      for (const [id, [x, y]] of Object.entries(placed)) this.run('insert or replace into places values (?, ?, ?, 1, ?)', id, x, y, at)
      this.run('delete from places where hand = 1 and id not in (select id from places where hand = 1 order by at desc, rowid desc limit ?)', PLACED)
    })
  }

  /** Of one crew with all its circles, or of everybody. */
  dropPlaces(crew?: string): void {
    if (crew === undefined) this.run('delete from places')
    else this.run('delete from places where id = ? or substr(id, 1, ?) = ?', crew, crew.length + 1, `${crew}/`)
  }

  /** As if it had never been found, so any source may find it anew. Only for a task that nobody has begun. */
  forgetTicket(task: string): void {
    this.atomic(() => {
      this.run('delete from tickets where task = ?', task)
      this.dropTask(task)
    })
  }

  startLeg(leg: Omit<Leg, 'id'>): number {
    const id = this.run('insert into legs (task, data) values (?, ?)', leg.task, JSON.stringify(leg))
    this.emit('leg', { ...leg, id })
    return id
  }

  updateLeg(id: number, patch: Partial<Omit<Leg, 'id' | 'task'>>): void {
    const [row] = this.all('select data from legs where id = ?', id)
    if (!row) throw new Error(`unknown leg ${id}`)
    const leg: Leg = { ...JSON.parse(row.data), ...patch }
    this.run('update legs set data = ? where id = ?', JSON.stringify(leg), id)
    this.emit('leg', { ...leg, id })
  }

  knownSessions(): Set<string> {
    return new Set(this.all("select distinct json_extract(data,'$.session') as sid from legs where sid is not null").map(row => row.sid))
  }

  legs(task: string): Leg[] {
    return this.all('select id, data from legs where task = ? order by id', task).map(row => ({ ...JSON.parse(row.data), id: row.id }))
  }

  addJournal(taskId: string, entry: JournalEntry): void {
    const id = this.run('insert into journal (task, at, leg, agent, kind, text) values (?, ?, ?, ?, ?, ?)',
      taskId, entry.at, entry.leg, entry.agent, entry.kind, entry.text)
    this.emit('journal', taskId, { ...entry, id })
  }

  journal(taskId: string, limit = -1): JournalEntry[] {
    return this.all('select at, leg, agent, kind, text from journal where task = ? order by id desc limit ?', taskId, limit)
      .map(row => ({ ...row }) as JournalEntry).reverse()
  }

  /** Ids of the legs in which some tool was used. */
  acted(taskId: string): Set<number> {
    return new Set(this.all("select distinct leg from journal where task = ? and kind = 'tool'", taskId).map(({ leg }) => leg))
  }

  // ---------- live, see docs/LIVE.md ----------

  /** The whole present state of a helper. What it says this very moment is not kept: after a restart it would be old. */
  putHelper(task: string, leg: number, helper: Helper): void {
    const { voice, ...kept } = helper
    this.run('insert into helpers values (?, ?, ?, ?) on conflict (task, id) do update set leg = excluded.leg, data = excluded.data', task, helper.id, leg, JSON.stringify(kept))
    this.emit('helper', task, helper)
  }

  /** In the order in which they were called. */
  helpers(task: string): Helper[] {
    return this.all('select data from helpers where task = ? order by rowid', task).map(row => JSON.parse(row.data))
  }

  /** The daemon has just started, so nobody is there to finish them. */
  loseHelpers(at = Date.now()): void {
    this.run(`update helpers set data = json_set(data, '$.state', 'lost', '$.ended', ?) where json_extract(data, '$.state') in ('working', 'waiting')`, at)
  }

  addTrace({ text, ...row }: Omit<TraceRow, 'id'>): void {
    const short = text.length > TRACE_TEXT ? `${text.slice(0, TRACE_TEXT - 1)}…` : text
    const id = this.run('insert into trace (task, at, leg, helper, kind, text) values (?, ?, ?, ?, ?, ?)', row.task, row.at, row.leg, row.helper ?? null, row.kind, short)
    this.run(`delete from trace where task = ? and leg = ? and id <= (select id from trace where task = ? and leg = ? order by id desc limit 1 offset ${TRACE_ROWS})`,
      row.task, row.leg, row.task, row.leg)
    this.emit('trace', { id, ...row, text: short })
  }

  /** When something was last said or done in a leg. */
  heardAt(task: string, leg: number): number | undefined {
    const [{ at }] = this.all(`select max(at) at from (select * from (select at from journal where task = ? and leg = ? order by id desc limit 1)
      union all select * from (select at from trace where task = ? and leg = ? order by id desc limit 1))`, task, leg, task, leg)
    return at ?? undefined
  }

  /** The last `limit` rows before this time, oldest first. There may be more: rows of one moment are never parted, or the next page would miss some. */
  talk(tasks: string[], limit: number, before = Number.MAX_SAFE_INTEGER): Said[] {
    const ids = JSON.stringify(tasks)
    // First only the times, which are in the indexes: a long work has thousands of rows, and a page needs a few.
    const [{ since }] = this.all(`select coalesce((select at from (
        select at from journal where task in (select value from json_each(?)) and at < ? and kind != 'tool_end'
        union all select at from trace where task in (select value from json_each(?)) and at < ?) order by at desc limit 1 offset ?), 0) since`, ids, before, ids, before, limit - 1)
    return this.all(`select 'journal' "from", id, task, at, leg, agent, null helper, kind, text from journal where task in (select value from json_each(?)) and at >= ? and at < ? and kind != 'tool_end'
        union all select 'trace', id, task, at, leg, null, helper, kind, text from trace where task in (select value from json_each(?)) and at >= ? and at < ?
      order by at, "from", id`, ids, since, before, ids, since, before)
      .map(({ agent, helper, ...row }) => ({ ...row, ...(agent !== null && { agent }), ...(helper !== null && { helper }) }) as Said)
  }

  /**
   * Keeps the history within `keepDays` days: old finished tasks are turned into compact crew memory and removed with
   * all their rows. Unfinished tasks, those waiting for the owner, and news waiting for the next task are never removed.
   */
  prune(keepDays: number = USUAL_KEEP_DAYS, now: number = Date.now()): void {
    const before = keepBefore(keepDays, now)
    this.atomic(() => {
      const rows = this.all('select id, data from tasks').map(row => ({ id: row.id as string, task: JSON.parse(row.data) as Task }))
      const byId = new Map(rows.map(row => [row.id, row]))
      const rootId = (id: string): string => {
        let current = byId.get(id)
        const seen = new Set<string>()
        while (current?.task.parent !== undefined && !seen.has(current.id)) {
          seen.add(current.id)
          const parent = byId.get(current.task.parent)
          if (!parent) break
          current = parent
        }
        return current?.id ?? id
      }
      // What several crews have agreed upon stays: it is in the memory of each of them.
      const waits = (task: Task): boolean => task.mode === 'goal' || waitsAnswer(this, task) || task.state === 'queued' || task.state === 'running' || task.state === 'waiting'
        || task.asks !== undefined || (task.copy?.made !== undefined && task.copy.end === undefined) || task.writing !== undefined
      // A waiting step holds its whole root, and a root holds all its steps.
      const waitingRoots = new Set(rows.filter(({ task }) => waits(task)).map(({ id }) => rootId(id)))
      // A goal that is not over needs its parts, however long the owner thinks about it.
      const going = new Map(rows.filter(({ task }) => isGoalRoot(task) && !isGoalOver(task)).map(({ id, task }) => [id, task.goalState?.one?.task]))
      const ofGoal = new Set([...going.values(), ...rows.filter(({ task }) => task.goal !== undefined && going.has(task.goal)).map(({ id }) => id)])
      const keptIds = new Set(rows.filter(({ id }) => waitingRoots.has(rootId(id)) || ofGoal.has(rootId(id))).map(({ id }) => id))
      const kept = JSON.stringify([...keptIds])
      const old = rows.filter(({ id, task }) => rootId(id) === id && !keptIds.has(id)
        && (task.state === 'done' || task.state === 'failed' || task.state === 'stopped') && task.updatedAt < before)
      for (const { id, task } of old) {
        if (task.crew !== undefined && task.mode !== 'look') {
          const deed = deedOf(this, task)
          this.putKeptDeed({
            ...deed, crew: task.crew, project: task.project,
            ...(task.tracker !== undefined && { tracker: task.tracker }), ...(task.work && { work: true as const }),
            ...(task.mode !== undefined && { mode: task.mode }), state: task.state,
            ...(task.forget === true && { forget: true as const }),
          })
        }
        for (const step of rows.filter(row => rootId(row.id) === id)) {
          for (const table of ['legs', 'journal', 'helpers', 'trace']) this.run(`delete from ${table} where task = ?`, step.id)
          this.run('delete from events where task = ?', step.id)
          // News that a waiting task has got or has said, and news waiting for a next task, stay.
          this.run(`delete from news where (task = ? or root = ?) and root is not null
            and task not in (select value from json_each(?)) and root not in (select value from json_each(?))`, step.id, step.id, kept, kept)
          this.run('delete from tasks where id = ?', step.id)
        }
      }
      for (const table of ['legs', 'journal', 'helpers', 'trace']) this.run(`delete from ${table} where task not in (select id from tasks)`)
      this.run('delete from usage where at < ?', before)
      this.run('delete from events where at < ? and (task is null or task not in (select value from json_each(?)))', before, kept)
      this.run(`delete from news where at < ? and root is not null
        and task not in (select value from json_each(?)) and root not in (select value from json_each(?))`, before, kept, kept)
      // Where a source has been already is never forgotten: a ticket that is still open would be done a second time. Only what the clock has named may go.
      this.run(`delete from tickets where at < ? and key like 'schedule:%' and state in ('done', 'dropped') and (task is null or task not in (select value from json_each(?)))`, before, kept)
    })
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) this.statements.set(sql, statement = this.db.prepare(sql))
    return statement
  }

  private all(sql: string, ...values: SQLInputValue[]): any[] {
    return this.prepare(sql).all(...values)
  }

  private run(sql: string, ...values: SQLInputValue[]): number {
    return Number(this.prepare(sql).run(...values).lastInsertRowid)
  }
}

export function openStore(file: string = paths().db, keepDays: number = USUAL_KEEP_DAYS): Store {
  if (file === ':memory:') return new Store(file, keepDays)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const store = new Store(file, keepDays)
  chmodSync(file, 0o600)
  return store
}
