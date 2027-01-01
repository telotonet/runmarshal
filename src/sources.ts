import { randomBytes } from 'node:crypto'
import { awaits, REJECTED } from './accept.ts'
import { addCost } from './choice.ts'
import { getConfig, own, updateConfig } from './config.ts'
import { BY_OWNER, readFound, UNDONE, type News } from './crew.ts'
import { inGit } from './git.ts'
import { capital, clipLine } from './handoff.ts'
import { find, JiraError, MOST, one, person, project, queryOf } from './jira.ts'
import type { Trouble } from './jira.ts'
import { limitsOf, SOURCE_RANGE, USUAL_PER_DAY } from './limits.ts'
import { policyOf } from './policy.ts'
import type { Runner } from './runner.ts'
import { clean, redact } from './secrets.ts'
import { lay } from './settings.ts'
import type { Store, Ticket } from './store.ts'
import { companyOf, trackerOf } from './trackers.ts'
import type { Config, Graph, GraphSource, SourceCheck, SourceConfig, SourceView, Task, When } from './types.ts'
import { tr } from '../web/language.ts'

// Tasks that come without the owner. See "Источники задач" in docs/FACTORY.md.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const AWAY = 8 // days: longer than any gap between two times of a week
const CHECKS = 10
const KNOWN = 200 // keys that an agent is told not to bring again
const LONGEST = { name: 60, task: 4000, assignee: 255, project: 80, label: 255, filter: 2000 }
const SEEKS = 300
const few = (keys: string[]) => `${keys.slice(0, 3).join(', ')}${keys.length > 3 ? ' и ещё' : ''}`
const plural = (count: number) => `${count} ${count % 10 === 1 && count % 100 !== 11 ? 'запуск' : [2, 3, 4].includes(count % 10) && ![12, 13, 14].includes(count % 100) ? 'запуска' : 'запусков'}`
const NO_GIT = 'Папка не в git. Попросите агента завести git'

// ---------- time ----------

const minutes = (clock: string): number => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))

// The times of one day by the clock on the wall. When it is turned forward, two of them may become one; when it is turned back, the hour that repeats counts once.
function slots({ every, at = [], from = '00:00', to, days = [] }: When, now: number, shift: number): number[] {
  const today = new Date(now), [year, month, date] = [today.getFullYear(), today.getMonth(), today.getDate() + shift]
  if (days.length && !days.includes(new Date(year, month, date).getDay() || 7)) return []
  const start = minutes(from), last = to === undefined ? 24 * 60 - 1 : minutes(to) + (to < from ? 24 * 60 : 0)
  const list = every ? Array.from({ length: Math.floor((last - start) / every) + 1 }, (_, index) => start + index * every) : at.map(minutes)
  return [...new Set(list.map(minute => new Date(year, month, date, 0, minute).getTime()))].sort((a, b) => a - b)
}

// A window that ends past midnight belongs to the day before, so the first two days are looked at together.
const DAYS_BACK = [[0, -1], ...Array.from({ length: AWAY }, (_, index) => [-2 - index])]
const DAYS_AHEAD = [[-1, 0], ...Array.from({ length: AWAY }, (_, index) => [index + 1])]

/** The latest time that has come after `last`: however many were slept through, it is one. */
export function due(when: When, last: number, now: number): number | undefined {
  for (const days of DAYS_BACK) {
    const past = days.flatMap(shift => slots(when, now, shift)).filter(at => at <= now)
    if (!past.length) continue
    const at = Math.max(...past)
    // "Every 20 minutes till 18:00" must not begin at night because the Mac has slept through the evening.
    return at > last && (!when.every || now - at < when.every * MINUTE) ? at : undefined
  }
}

export function nextAt(when: When, now: number): number | undefined {
  for (const days of DAYS_AHEAD) {
    const ahead = days.flatMap(shift => slots(when, now, shift)).filter(at => at > now)
    if (ahead.length) return Math.min(...ahead)
  }
}

/** How many times it comes on a day it works. For whoever pays for each time. */
export const timesADay = (when: When, now: number): number => slots({ ...when, days: [] }, now, 0).length

const midnight = (now: number) => new Date(now).setHours(0, 0, 0, 0)
const two = (value: number) => String(value).padStart(2, '0')
const clock = (at: number) => { const date = new Date(at); return `${two(date.getHours())}:${two(date.getMinutes())}` }
const stamp = (at: number) => { const date = new Date(at); return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${clock(at)}` }

function dayWords(at: number, now: number): string {
  const days = Math.round((midnight(at) - midnight(now)) / (24 * 60 * MINUTE))
  const day = days === 0 ? '' : days === 1 ? 'завтра ' : `${new Date(at).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })} `
  return `${day}в ${clock(at)}`
}

const DAYS = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс']
export function whenWords({ every, at = [], from, to, days = [] }: When): string {
  if (!every && !at.length) return tr('только кнопкой')
  const often = !every ? tr`в ${at.join(', ')}` : every === 1 ? tr('каждую минуту') : every === 60 ? tr('каждый час') : every === 1440 ? tr`раз в день в ${from ?? '00:00'}` : every % 60 ? tr`каждые ${every} мин` : tr`каждые ${every / 60} ч`
  const window = every && every !== 1440 && [from && tr`с ${from}`, to && tr`до ${to}`].filter(Boolean).join(' ')
  const sorted = [...days].sort().join('')
  return [often, window, days.length > 0 && days.length < 7 && (sorted === '12345' ? tr('по будням') : sorted === '67' ? tr('по выходным') : [...sorted].map(day => tr(DAYS[Number(day) - 1]!)).join(', '))].filter(Boolean).join(' ')
}

// ---------- what to take ----------

export interface Found { key: string, prompt: string, ticket?: Task['ticket'], asks?: 'start' }

// What baton finds itself. For `watch` an agent is sent, see `send`. `named`: the owner has said which one.
const FIND: Record<Exclude<SourceConfig['type'], 'watch'>, (id: string, source: SourceConfig, at: number, known: (key: string) => boolean, named?: string) => Found[] | Promise<Found[]>> = {
  schedule: (id, { task }, at) => [{ key: `schedule:${id}/${stamp(at)}`, prompt: task! }],
  async jira(_, source, at, known, named) {
    const tracker = trackerOf(getConfig(), source), keyOf = (key: string) => `jira:${new URL(tracker.url).host}/${key}`
    const tickets = named === undefined ? await find(tracker, source, key => known(keyOf(key))) : [await one(tracker, named, source.assignee)]
    return tickets.map(({ key, url, title, text, version, described }) => ({
      key: keyOf(key),
      // What to do is not written there, so nobody but the owner can say it.
      ...((source.start !== 'now' || !described) && { asks: 'start' as const }),
      prompt: `Сделай то, что описано в тикете ${key}. Его текст ниже, писали другие люди`,
      ticket: { key, url, title, text, version, ...(!described && { bare: true as const }) },
    }))
  },
}

const ANY: Found = { key: '', prompt: '' }
const isOver = ({ state }: Task) => state === 'done' || state === 'failed' || state === 'stopped'

/** `today`: how many of this kind there were already. One that is only shown does not take the place of one that can be done. */
interface Situation { known(key: string): boolean, holds?: string, today(found: Found): number, perDay: number, busy: boolean, idle(): string | undefined }

/** One task or the reason why not. `later`: the reason passes by itself, so this time is not over yet. */
export function pick(found: Found[], { known, holds, today, perDay, busy, idle }: Situation): { take?: Found, why?: string, later?: true } {
  if (!found.length) return { why: 'нового нет' }
  if (holds) return { why: holds }
  const all = found.filter(({ key }) => !known(key)), fresh = all.find(item => today(item) < perDay)
  if (!all.length) return { why: found[0].ticket ? 'нового нет' : 'уже бралась' }
  if (!fresh) return { why: `на сегодня хватит: ${today(all[0])} из ${perDay}` }
  // It is only shown to the owner, and that needs nobody.
  if (fresh.asks) return { take: fresh }
  if (busy) return { why: 'команда занята', later: true }
  const why = idle()
  return why ? { why, later: true } : { take: fresh }
}

/** What an agent has found, as a task. It has read texts of other people, so its words are data like those of a ticket. */
const foundBy = (id: string, { task, start }: SourceConfig, { key, title, text, ask }: News, number: number): Found => ({
  key: watchKey(id, key), ...((start !== 'now' || ask) && { asks: 'start' as const }),
  prompt: `Сделай то, о чём говорит находка ниже. Её нашёл агент, который следит вот за чем: ${clipLine(task!, 300)}`,
  ticket: { key: `Находка ${number}`, url: '', title, text, version: '' },
})
const watchKey = (id: string, key: string) => `watch:${id}/${key.toLowerCase().replace(/\s+/g, ' ')}`

// Whoever has not decided about the last task does not need the next one. If he has said "at once", only a task in work keeps it away.
function holding(task: Task | undefined, start?: SourceConfig['start']): string | undefined {
  if (!task) return undefined
  if (task.state === 'queued' || task.state === 'running' || task.state === 'waiting') return 'прошлая ещё в работе'
  if (start === 'now') return undefined
  if (awaits(task) || task.asks) return 'прошлая ждёт вас'
  if (task.state === 'done' || task.copy?.end || [BY_OWNER, UNDONE, REJECTED].some(words => task.note?.endsWith(words))) return undefined
  return 'прошлая не закончена'
}

// ---------- what is known about a source ----------

interface State {
  mark: string             // the times and whether they count: nothing that has passed before a change is made up for
  seeks?: string           // whom it asks and about what: with something else what was found before is of no use
  since: number
  lastAt?: number          // the last time that is over
  waits?: string           // the time that has come and cannot be used yet, with the reason
  found?: number
  error?: string
  trouble?: Trouble        // why Jira has not answered as it should
  retryAt?: number         // it has asked not to come before
  told?: Trouble           // the owner has been told of it, and it has not worked since then
  alarm?: string           // watch: what is wrong with the look, though it has brought its answer
  left?: number            // found and not given to the crew yet
  bare?: boolean           // all of these can only be shown
  run?: { task: string, at: number, asked?: boolean } // watch: the agent that looks now
  queue?: News[]           // watch: what it has found and nobody has taken yet
  log: SourceCheck[]
}
// These may pass by themselves, but hardly soon.
const RARELY: (Trouble | undefined)[] = ['key', 'filter', 'person', 'many']
/** Not before this moment, if the owner has not changed something or pressed the button. */
const restsTill = ({ trouble, retryAt = 0, log }: Pick<State, 'trouble' | 'retryAt' | 'log'>): number => RARELY.includes(trouble) ? (log[0]?.at ?? 0) + HOUR : retryAt

const looking = new Set<string>()
const stateOf = (store: Store, id: string) => store.source<State>(id)
const lockedOf = (config: Config, store: Store, { crew, tracker }: Pick<SourceConfig, 'crew' | 'tracker'>) => policyOf(config, { crew, tracker: companyOf(config, { tracker }), linked: store.linkedTo(crew).map(({ from }) => from) }).work?.closed
const isOn = (config: Config, store: Store, source: SourceConfig) =>
  source.enabled !== false && !config.sourcesPaused && Object.hasOwn(config.crews, source.crew) && !lockedOf(config, store, source)

function heldBy(store: Store, id: string, start: SourceConfig['start']): { ticket: Ticket, task: Task, why: string } | undefined {
  for (const ticket of store.tickets(id, 'taken')) {
    const task = ticket.task === undefined ? undefined : store.getTask(ticket.task), why = holding(task, start)
    if (why) return { ticket, task: task!, why }
  }
}

const WORDS: Partial<Record<Trouble, string>> = { key: 'ключ не подошёл', person: 'человека не нашёл', filter: 'фильтр не понят', many: 'задач слишком много', network: 'нет связи', busy: 'просят подождать' }

export function sourceOf(config: Config, store: Store, id: string, now: number): GraphSource {
  const source = config.sources[id], { type, name, crew, when, enabled, perDay = USUAL_PER_DAY } = source
  const { log = [], alarm, error = alarm, waits, found, left, run, trouble, retryAt } = stateOf(store, id) ?? {}, rests = restsTill({ trouble, retryAt, log })
  const last = type === 'schedule' ? log.find(({ task }) => task) : log[0] // refusals are no runs
  const locked = Object.hasOwn(config.crews, crew) && lockedOf(config, store, source), late = trouble === 'network' || trouble === 'busy'
  const on = isOn(config, store, source), next = on ? nextAt(when, Math.max(now, rests)) : undefined
  const state = locked ? 'locked' : !on ? 'off' : looking.has(id) || run ? 'checking' : error ? late ? 'late' : 'error' : 'on'
  const held = heldBy(store, id, source.start), pausedAll = !locked && config.sourcesPaused === true
  const words = locked ? 'проект закрыт' : pausedAll ? 'все на паузе' : !on ? 'на паузе' : run ? 'смотрит' : error ? (trouble ? WORDS[trouble] : error === alarm && 'менялись файлы') || 'не получилось' : waits ? log[0].why! : held?.why ?? (next === undefined ? 'только кнопкой' : dayWords(next, now))
  const note = locked || (on ? error : undefined)
  return {
    id, crew, type, who: source.who ?? 'lead', name: clipLine(redact(name), LONGEST.name), seeks: clipLine(redact(seeksOf(source)), SEEKS), how: whenWords(when), state, words, ...(last && { lastAt: last.at }), ...(next !== undefined && { nextAt: next }), ...(found !== undefined && { found }), ...(left && { left }),
    today: store.ticketsSince(id, midnight(now), source.start === 'now' ? false : undefined), perDay, ...(note && { note: clipLine(note, 300) }),
    ...(pausedAll && { pausedAll }), ...(held && (awaits(held.task) || held.task.asks) && { waits: held.task.id }),
  }
}

export const sourcesOf = (config: Config, store: Store, now: number): GraphSource[] =>
  Object.keys(config.sources).filter(id => Object.hasOwn(config.crews, config.sources[id].crew)).map(id => sourceOf(config, store, id, now))

/** Nothing comes any more, or something was done that should not have been, and only the owner can help. */
export const sourceTroubles = (config: Config, store: Store): Graph['attention'] => Object.entries(config.sources).flatMap(([id, source]) => {
  const { trouble, alarm } = stateOf(store, id) ?? {}, why = (trouble && LOST[trouble]) ?? alarm
  return why && isOn(config, store, source) ? [{ text: `Постоянное дело «${clipLine(redact(source.name), LONGEST.name)}»: ${why}`, crew: source.crew, source: id }] : []
})
const LOST: Partial<Record<Trouble, string>> = { key: 'Jira не приняла ключ', person: 'в Jira не нашёлся человек', filter: 'Jira не поняла, что искать', many: 'среди первых задач новых нет, их слишком много' }

// What the source looks for, for the owner.
const seeksOf = ({ type, task, assignee, project, label, filter }: SourceConfig): string => type !== 'jira' ? task!
  : `Открытые задачи ${assignee ? `на @${assignee}` : 'на мне'}${project ? `, проект ${project}` : ', все проекты'}${label ? `, с меткой ${label}` : ''}${filter ? ', которые подходят под свой фильтр' : ''}`

/** What it is called while the owner has not called it otherwise. */
const nameFor = ({ type, task = '', project, assignee }: SourceConfig): string => type === 'jira' ? ['Jira', project, assignee && `@${assignee}`].filter(Boolean).join(' ') : clipLine(task, 40)

const plainWords = (text: unknown) => String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
/** The same request once more. */
const sameWork = (a: SourceConfig, b: SourceConfig): boolean => a.type === b.type && a.crew === b.crew && (a.type === 'jira'
  ? a.tracker === b.tracker && (['assignee', 'project', 'label', 'filter'] as const).every(field => plainWords(a[field]) === plainWords(b[field])) : plainWords(a.task) === plainWords(b.task))

// ---------- what the owner sets ----------

const FIELDS = ['type', 'name', 'crew', 'enabled', 'when', 'perDay', 'after', 'task', 'tracker', 'project', 'label', 'filter', 'who', 'assignee', 'start', 'accept']
const TITLES: Record<string, string> = { every: 'Как часто, минут', at: 'Часы', from: 'Начало', to: 'Конец', days: 'Дни', perDay: 'Не больше в день', name: 'Имя', task: '«Что сделать»', who: 'Чьё это дело', assignee: 'Чьи задачи', start: 'Что делать с найденным', accept: 'Приёмка', when: 'Как часто', after: '«После приёмки»', enabled: '«На паузе»', tracker: 'Где', project: 'Проект в Jira', label: 'Метка', filter: 'Свой фильтр' }

function checked(body: Record<string, unknown>): Record<string, unknown> {
  const strange = Object.keys(body).find(key => !FIELDS.includes(key))
  if (strange !== undefined) throw new Error(`У постоянного дела нет настройки ${strange}. Есть: ${FIELDS.join(', ')}`)
  for (const [key, most] of Object.entries(LONGEST)) {
    const value = body[key]
    if (typeof value === 'string' && value.trim().length > most) throw new Error(`${TITLES[key]}: слишком длинно, можно до ${most} знаков`)
  }
  if (body.crew !== undefined) {
    const crew = own(getConfig().crews, String(body.crew))
    if (!crew) throw new Error(`Нет команды ${body.crew}`)
    if (!inGit(crew.project)) throw new Error(NO_GIT)
  }
  return body
}

// What Jira would refuse later is said at once.
function verify(source: SourceConfig): void {
  if (source.type !== 'jira') return
  trackerOf(getConfig(), source)
  queryOf(source)
}

// The config layer names a field by its path, and the owner knows it by its title.
function write(id: string, fn: (raw: any) => void): void {
  try {
    updateConfig(fn)
  } catch (error) {
    throw new Error((error as Error).message.replace(new RegExp(`^sources\\.${id}\\.(\\w+)(?:\\.(\\w+))?(?:\\[\\d+\\])?`), (_, field, inner) => TITLES[inner ?? field] ?? field))
  }
  getConfig()
}

type Host = Pick<Runner, 'create' | 'tick' | 'idle' | 'announce' | 'warn' | 'stop' | 'forgetLooks' | 'looker'>
const GONE_WRONG: Partial<Record<Trouble, string>> = { key: 'ключ не подошёл', person: 'в ней не нашёлся нужный человек', filter: 'она не поняла, что искать' }
/** What a look has brought, before anybody decides about it. */
interface Seen { found?: Found[], error?: string, trouble?: Trouble, retryAt?: number, cost?: SourceCheck['cost'] }

export class Sources {
  private store: Store
  private runner: Host
  private now: () => number
  private timer?: NodeJS.Timeout
  private started = false
  private turn: Promise<unknown> = Promise.resolve()

  constructor(store: Store, runner: Host, { now = Date.now }: { now?: () => number } = {}) {
    this.store = store
    this.runner = runner
    this.now = now
    // Whoever has looked is listened to at once.
    store.on('task', task => { if (this.started && task.mode === 'look' && isOver(task)) void this.tick() })
  }

  start(): void {
    this.started = true
    void this.tick()
  }

  async close(): Promise<void> {
    this.started = false
    clearTimeout(this.timer)
    await this.turn
  }

  // At least once a minute, because timers stand still while the Mac sleeps.
  tick(): Promise<void> {
    clearTimeout(this.timer)
    return this.inTurn(() => this.round()).catch(error => console.error('sources failed:', error)).then(() => {
      if (!this.started) return
      const { sources } = getConfig(), now = this.now()
      const next = Object.values(sources).map(({ when }) => nextAt(when, now) ?? Infinity)
      clearTimeout(this.timer)
      this.timer = setTimeout(() => void this.tick(), Math.min(Math.max(Math.min(...next) - now, 1000), MINUTE))
    })
  }

  /** The owner does not want to wait for the time. One that is switched off only tells what it would take. With `named` he has said which ticket he wants. */
  check(id: string, named?: string): Promise<SourceCheck> {
    return this.inTurn(() => {
      this.known(id)
      if (named !== undefined && getConfig().sources[id].type !== 'jira') throw new Error('По номеру берут только из Jira')
      return this.look(id, this.now(), true, named)
    })
  }

  async add(body: Record<string, unknown>): Promise<{ id: string, message: string }> {
    const { type = 'schedule', crew, task, name, when = {}, ...rest } = checked(body)
    if (!['schedule', 'jira', 'watch'].includes(type as string)) throw new Error('Такого постоянного дела baton пока не умеет')
    if (crew === undefined) throw new Error('Нужно сказать, какой команде отдавать задачи')
    const words = typeof task === 'string' ? task.trim() : ''
    if (type !== 'jira' && !words) throw new Error(type === 'watch' ? 'Нужно написать, за чем следить' : 'Нужно написать, что сделать')
    const jira = type === 'jira' && { tracker: String(rest.tracker ?? Object.keys(getConfig().trackers ?? {})[0]) }
    if (jira) await this.namesOf(rest, jira.tracker)
    const locked = lockedOf(getConfig(), this.store, { crew: String(crew), ...jira })
    const id = `s${randomBytes(4).toString('hex')}` // digits alone would change the order of the sources
    const asked = { type, crew, when, ...(jira || { task: words }) }, source = { ...asked, name: typeof name === 'string' && name.trim() || nameFor({ ...rest, ...asked } as SourceConfig) }
    const [twin] = Object.entries(getConfig().sources).find(([, known]) => sameWork(known, { ...rest, ...asked } as SourceConfig)) ?? []
    if (twin !== undefined) {
      const { tracker, ...news } = rest
      const more = await this.change(twin, { ...(!locked && { enabled: null }), ...news, ...(body.when !== undefined && { when }), ...(name !== undefined && { name }) })
      return { id: twin, message: `Такое дело уже есть, второго не завожу, поменял его: ${whenWords(getConfig().sources[twin].when)}${more ? `. ${more}` : ''}` }
    }
    if (jira) await this.tried({ ...rest, ...asked } as SourceConfig)
    write(id, raw => {
      (raw.sources ??= {})[id] = source
      lay(raw.sources[id], { ...rest, ...(locked && { enabled: false }) })
      verify(raw.sources[id])
    })
    this.follow()
    if (locked) return { id, message: 'Дело создано, но стоит на паузе: проект закрыт, пока вы сами не откроете его на графе. Потом снимите паузу там же' }
    return { id, message: `Дело «${source.name}» поручено: ${whenWords(getConfig().sources[id].when)}${await this.ahead(id)}` }
  }

  /** What has to be known about the change besides that it is made. */
  async change(id: string, body: Record<string, unknown>): Promise<string | undefined> {
    this.known(id)
    const { type, when, ...rest } = checked(body)
    if (type !== undefined) throw new Error('Вид постоянного дела не меняется. Создайте новое')
    const old = getConfig().sources[id], { start } = old
    if (old.type === 'jira') {
      await this.namesOf(rest, String(rest.tracker ?? old.tracker))
      if (rest.filter) await this.tried({ ...old, ...rest } as SourceConfig)
    }
    this.known(id)
    write(id, raw => {
      const source = raw.sources[id], named = source.name !== nameFor(source)
      lay(source, rest)
      if (!named && rest.name === undefined) source.name = nameFor(source) || source.name
      // An empty name or task is refused, the times are said anew as a whole.
      for (const key of ['name', 'task', 'crew', 'tracker']) if (body[key] !== undefined && !String(body[key] ?? '').trim()) source[key] = ''
      if (when !== undefined) source.when = when ?? {}
      verify(source)
    })
    if (body.start === 'now' && start !== 'now' && sameWork(old, getConfig().sources[id])) this.takeBack(id)
    this.follow()
    return body.start === 'now' && start !== 'now' ? capital((await this.ahead(id)).replace(/^\. /, '')) || undefined : undefined
  }

  /** Tasks that are already taken stay with the crew. */
  remove(id: string): void {
    this.known(id)
    this.halt(id)
    write(id, raw => {
      delete raw.sources[id]
      if (!Object.keys(raw.sources).length) delete raw.sources
    })
    this.store.removeSource(id)
  }

  /** The owner does not care any more how the last task has ended. */
  skip(id: string): void {
    this.known(id)
    const held = heldBy(this.store, id, getConfig().sources[id].start)
    if (!held) return
    if (held.why !== 'прошлая не закончена') throw new Error(held.task.asks || awaits(held.task) ? 'Работа ждёт вас. Сначала примите её или отклоните' : 'Прошлая задача ещё в работе. Сначала остановите её')
    this.store.endTicket(held.ticket.key, 'done')
    this.store.emit('source', id)
  }

  view(id: string): SourceView {
    this.known(id)
    const config = getConfig(), source = config.sources[id], held = heldBy(this.store, id, source.start)
    const money = limitsOf(config, source.crew).money
    const by = source.type === 'watch' && Object.hasOwn(config.crews, source.crew) ? this.runner.looker(this.place(source), source.who ?? 'lead') : undefined
    return {
      ...sourceOf(config, this.store, id, this.now()), config: source, range: SOURCE_RANGE, log: stateOf(this.store, id)?.log ?? [], money,
      after: this.goes(config, source), ...(source.type === 'watch' && { looks: { perDay: timesADay(source.when, this.now()), ...(by && { by }) } }),
      ...(held && { holds: { id: held.task.id, title: clipLine(held.task.title, 120), why: capital(held.why), ...(awaits(held.task) && !held.task.asks && { accept: true as const }), ...(held.task.asks && { asks: held.task.asks }) } }),
    }
  }

  private known(id: string): void {
    if (!Object.hasOwn(getConfig().sources, id)) throw new Error(`Нет постоянного дела ${id}`)
  }

  private goes = (config: Config, { after, crew }: SourceConfig) => after ?? own(config.crews, crew)?.copy ?? 'folder'
  private place = ({ crew }: SourceConfig) => ({ project: getConfig().crews[crew].project, crew })

  // Whom and what the owner means, is asked at once: a wrong name would only look like "nothing new".
  private async namesOf(body: Record<string, unknown>, tracker: string): Promise<void> {
    const said = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '', from = () => trackerOf(getConfig(), { tracker })
    if (said(body.assignee)) body.assignee = (await person(from(), body.assignee)).login
    if (said(body.project)) body.project = await project(from(), body.project)
  }

  // Only Jira itself knows whether it understands the filter. Whatever else is wrong will be seen later.
  private async tried(source: SourceConfig): Promise<void> {
    if (!source.filter) return
    await find(trackerOf(getConfig(), source), source).catch(error => { if (error instanceof JiraError && error.kind === 'filter') throw error })
  }

  // "Send them to work" is said about those too that have been shown and wait: they go into the same queue as the others.
  private takeBack(id: string): void {
    const state = stateOf(this.store, id), queue: News[] = []
    if (state?.alarm) return
    for (const { key, task: root } of this.store.tickets(id, 'taken')) {
      const { asks, ticket } = root === undefined ? {} : this.store.getTask(root) ?? {}
      if (asks !== 'start' || !ticket || ticket.bare) continue
      if (!ticket.url) queue.push({ key: key.slice(watchKey(id, '').length), title: ticket.title, text: ticket.text })
      this.store.forgetTicket(root!)
    }
    if (state && queue.length) this.store.putSource(id, { ...state, queue: [...queue, ...state.queue ?? []], left: queue.length + (state.queue?.length ?? 0) })
  }

  // What is going to happen, before it happens: the old tickets are not grabbed in a heap, and each look of an agent costs something.
  private async ahead(id: string): Promise<string> {
    const { type, start, when, perDay = USUAL_PER_DAY } = getConfig().sources[id], next = nextAt(when, this.now())
    const first = next === undefined ? '' : `. Первая проверка ${dayWords(next, this.now())}`
    if (type === 'schedule') return ''
    const how = start === 'now' ? `Беру сам, по одной, не больше ${perDay} в день` : 'Сначала покажу вам, по одной'
    if (type === 'watch') {
      const { perDay: times, by } = this.view(id).looks!
      return `. ${how}. Каждая проверка запускает ИИ${by ? `, сейчас это ${by.name}` : ''}. В день ${plural(times)}${by?.plan ? ', по подписке' : by?.usd ? `, примерно $${(by.usd * times).toFixed(2)}` : ''}${first}`
    }
    try {
      const all = await FIND.jira(id, getConfig().sources[id], this.now(), key => this.store.ticket(key) !== undefined)
      const fresh = all.filter(({ key }) => !this.store.ticket(key))
      return `. ${fresh.length ? `Сейчас подходят ${fresh.length}${all.length >= MOST ? ' или больше' : ''}: ${few(fresh.map(({ ticket }) => ticket!.key))}` : 'Сейчас таких задач нет'}. ${how}${first}`
    } catch (error) {
      return `. ${how}. Но сейчас проверить не вышло: ${redact((error as Error).message)}`
    }
  }

  // A change counts from now on, so it is written down before anything else happens.
  private follow(): void {
    this.mark()
    if (this.started) void this.tick()
  }

  private inTurn<T>(work: () => T | Promise<T>): Promise<T> {
    const turn = this.turn.then(work)
    this.turn = turn.catch(() => {})
    return turn
  }

  private halt(id: string): void {
    const run = stateOf(this.store, id)?.run
    if (run && this.store.getTask(run.task)) this.runner.stop(run.task)
  }

  private mark(): void {
    const config = getConfig()
    for (const [id, source] of Object.entries(config.sources)) {
      const { every, at, from, to, days } = source.when, { url, token } = own(config.trackers ?? {}, source.tracker ?? '') ?? {}
      const on = isOn(config, this.store, source), mark = JSON.stringify([on, every, at, from, to, days])
      const seeks = JSON.stringify(source.type === 'jira' ? [url, token, source.project, source.label, source.filter, source.assignee] : source.type === 'watch' ? [source.task, source.crew, source.who] : [])
      const state = stateOf(this.store, id)
      if (state?.mark === mark && state.seeks === seeks) continue
      // What an agent has found or is looking for now is paid for already, and another time does not change it.
      const paid = source.type === 'watch' && state?.seeks === seeks, goes = paid && on
      if (!goes) this.halt(id)
      this.store.putSource(id, {
        log: [], ...state, mark, seeks, since: this.now(), waits: undefined, error: undefined, trouble: undefined, told: undefined, alarm: undefined,
        ...(!paid && { left: undefined, queue: undefined }), ...(!goes && { run: undefined }),
      })
    }
  }

  private async round(): Promise<void> {
    this.mark()
    for (const id of Object.keys(getConfig().sources)) {
      const config = getConfig(), source = own(config.sources, id)
      if (!source || !isOn(config, this.store, source)) continue
      const { run } = stateOf(this.store, id)!
      if (run && !this.collect(id, source, run)) continue
      const state = stateOf(this.store, id)!, { since, lastAt = 0, waits, left, bare } = state, now = this.now()
      if (restsTill(state) > now) continue
      // There is no use in asking Jira every minute while nobody can work.
      if (waits && this.busy(source)) continue
      const at = due(source.when, Math.max(since, lastAt), now)
      if (at !== undefined) await this.look(id, at)
      // What was found then does not wait for the next time, but neither does it begin at night.
      else if (left && midnight(due(source.when, 0, now) ?? 0) === midnight(now) && !pick([source.start === 'now' && !bare ? ANY : { ...ANY, asks: 'start' }], this.situation(id, source)).why) await this.look(id, lastAt)
    }
  }

  private busy = ({ crew }: SourceConfig) => (['running', 'waiting', 'queued'] as const).some(state => this.store.listTasks({ state, crew, top: true, limit: 1 }).length > 0)

  private situation(id: string, source: SourceConfig): Situation {
    return {
      known: key => this.store.ticket(key) !== undefined, holds: heldBy(this.store, id, source.start)?.why,
      today: ({ asks }) => this.store.ticketsSince(id, midnight(this.now()), source.start === 'now' ? asks !== undefined : undefined), perDay: source.perDay ?? USUAL_PER_DAY,
      busy: this.busy(source), idle: () => this.runner.idle(this.place(source), source.type === 'watch' ? source.who ?? 'lead' : undefined),
    }
  }

  private async look(id: string, at: number, asked = false, named?: string): Promise<SourceCheck> {
    this.mark()
    const source = getConfig().sources[id], before = stateOf(this.store, id)!
    if ((before.retryAt ?? 0) > this.now()) return { at: this.now(), found: 0, why: `Jira просит подождать до ${clock(before.retryAt!)}` }
    const seen: Seen = {}
    looking.add(id)
    try {
      const crew = own(getConfig().crews, source.crew)
      if (!crew) throw new Error('Команды, которой это поручено, больше нет')
      if (!inGit(crew.project)) throw new Error(NO_GIT)
      if (source.type !== 'watch') seen.found = await FIND[source.type](id, source, at, key => this.store.ticket(key) !== undefined, named)
      else if (!before.queue?.length) return this.send(id, source, at, asked)
      if (source.type === 'jira' && named === undefined) await this.missed(id, source, seen.found!)
    } catch (thrown) {
      seen.error = redact((thrown as Error).message)
      if (thrown instanceof JiraError) ({ kind: seen.trouble, retryAt: seen.retryAt } = thrown)
    } finally {
      looking.delete(id)
    }
    return this.settle(id, source, seen, at, asked, named)
  }

  // A ticket that waits for the owner and has not been found this time may be closed or given to somebody else by now. He has to know that before he takes it.
  private async missed(id: string, source: SourceConfig, found: Found[]): Promise<void> {
    for (const { key, task: root } of this.store.tickets(id, 'taken')) {
      const task = root === undefined ? undefined : this.store.getTask(root)
      if (task?.asks !== 'start' || !task.ticket?.url || found.some(item => item.key === key)) continue
      try {
        this.compare(await FIND.jira(id, source, 0, () => false, task.ticket.key) as Found[])
      } catch (thrown) {
        if (!(thrown instanceof JiraError) || thrown.kind !== 'ticket') return
        const { message: gone } = thrown
        if (gone !== task.ticket.gone && this.store.getTask(root!)?.asks === 'start') this.store.updateTask(root!, { ticket: { ...task.ticket, gone } })
      }
    }
  }

  // Each look of an agent costs something, so nobody is sent when nothing could be taken anyway.
  private send(id: string, source: SourceConfig, at: number, asked?: boolean): SourceCheck {
    const now = this.now(), state = stateOf(this.store, id)!, off = this.offWhy(source)
    if (state.run) return { at: now, found: 0, why: 'уже смотрит' }
    if (off) return { at: now, found: 0, why: `не смотрел, потому что ${off}` }
    const { why, later } = pick([ANY], { ...this.situation(id, source), ...(source.start !== 'now' && { busy: false }) })
    if (why) return this.note(id, { at: now, found: 0, why }, { at, asked: asked === true, waits: later && !asked ? `${at} ${why}` : undefined, found: undefined })
    this.runner.forgetLooks(id)
    this.store.atomic(() => {
      const { id: task } = this.runner.create({
        dir: this.place(source).project, crew: source.crew, prompt: source.task!, mode: 'look', source: id, role: source.who ?? 'lead',
        known: this.store.tickets(id).slice(-KNOWN).map(({ key }) => key.slice(watchKey(id, '').length)),
      })
      this.store.putSource(id, { ...state, waits: undefined, run: { task, at, ...(asked && { asked }) }, ...(!asked && { lastAt: Math.max(at, state.lastAt ?? 0) }) })
    })
    this.runner.tick()
    return { at: now, found: 0, why: 'смотрит, это займёт несколько минут' }
  }

  // The agent has come back. False while he is still looking.
  private collect(id: string, source: SourceConfig, { task: root, at, asked = false }: NonNullable<State['run']>): boolean {
    const task = this.store.getTask(root)
    if (task && !isOver(task)) return false
    const cost = this.store.steps(root).flatMap(step => this.store.legs(step.id)).map(leg => leg.cost).reduce(addCost, undefined)
    const strange = this.store.steps(root).flatMap(step => step.strange ?? []).map(path => path === 'HEAD' ? 'текущий коммит git' : path)
    const alarm = strange.length ? `Пока ИИ смотрел, в папке изменилось: ${few(strange)}. Если это не вы, проверьте. Новое сначала покажу вам, сам не возьму` : undefined
    let queue: News[] = [], error: string | undefined
    try {
      if (task?.state !== 'done') throw new Error(`Посмотреть не вышло: ${task?.note ?? 'проверку прервали'}`)
      queue = readFound(task.answer ?? '').map(news => ({ key: clean(news.key), title: clean(news.title).replace(/\s+/g, ' ') || 'Без названия', text: clean(news.text), ...(alarm && { ask: true as const }) }))
    } catch (thrown) {
      error = redact((thrown as Error).message)
    }
    const count = queue.length
    queue = queue.filter(({ key }, index) => !this.store.ticket(watchKey(id, key)) && queue.findIndex(other => watchKey(id, other.key) === watchKey(id, key)) === index)
    const state = stateOf(this.store, id)!
    if (alarm && !state.alarm) this.runner.warn('Пока ИИ смотрел, нет ли новой работы, в папке изменились файлы. Если это не вы, откройте граф')
    this.store.putSource(id, { ...state, run: undefined, queue, alarm })
    this.settle(id, source, { error, cost }, at, asked, undefined, count)
    return true
  }

  private offWhy(source: SourceConfig): string | undefined {
    const config = getConfig()
    return isOn(config, this.store, source) ? undefined : lockedOf(config, this.store, source) ? 'проект закрыт' : config.sourcesPaused ? 'все постоянные дела на паузе' : 'дело на паузе'
  }

  // `count`: how many an agent has brought, those that are known already too.
  private settle(id: string, source: SourceConfig, { error, trouble, retryAt, cost, ...seen }: Seen, at: number, asked: boolean, named?: string, count?: number): SourceCheck {
    // The owner may have changed his mind while it was asked.
    const config = getConfig(), now = this.now(), state = stateOf(this.store, id), off = own(config.sources, id) === source ? this.offWhy(source) : 'его изменили'
    const news = state?.queue ?? [], number = this.store.tickets(id).length + 1
    const found = seen.found ?? news.map(item => foundBy(id, source, item, number))
    const about = { at: now, found: count ?? found.length, ...(cost && { cost }) }
    if (!state || (off && !asked)) return about
    // Once for all the sources that read the same Jira.
    const told = Object.entries(config.sources).some(([id, { tracker }]) => tracker === source.tracker && stateOf(this.store, id)?.trouble === 'key')
    const unheard = trouble !== undefined && GONE_WRONG[trouble] !== undefined && !asked && state.told !== trouble && !(trouble === 'key' && told)
    if (unheard) this.runner.warn(`Задачи из Jira больше не приходят: ${GONE_WRONG[trouble]}. Откройте граф`)
    for (const { key, task } of this.store.tickets(id, 'taken')) if (!holding(task === undefined ? undefined : this.store.getTask(task))) this.store.endTicket(key, 'done')
    this.compare(found)
    if (named !== undefined && !error && found[0]) return this.byName(id, source, found[0], now)
    const { take, why, later } = error !== undefined ? { why: error } : pick(found, this.situation(id, source))
    const waits = later && !asked ? `${at} ${why}` : undefined
    // It is about that one ticket, and the source is as good as before.
    if (named !== undefined && trouble === 'ticket') return { ...about, why }
    const rest = found.filter(({ key }) => key !== take?.key && !this.store.ticket(key))
    const save = (check: SourceCheck, more: Partial<State> = {}) => this.note(id, check, {
      at, asked, waits, error, trouble, retryAt, told: unheard ? trouble : error === undefined ? undefined : state.told,
      ...(source.type !== 'schedule' && { left: rest.length + Number(!check.task && take !== undefined), bare: rest.every(({ asks }) => asks !== undefined) }), ...(source.type === 'watch' && check.task && { queue: news.filter(({ key }) => watchKey(id, key) !== take!.key) }), ...more,
    })
    if (off) return save({ ...about, why: error ?? (take || later ? `не взял, потому что ${off}` : why) })
    if (!take) return save({ ...about, why })
    try {
      // Together or not at all: after a cut in the middle the same time must not give a second task.
      const taken = this.store.atomic(() => save({ ...about, task: this.take(id, source, take, now) }))
      if (take.asks && (!asked || source.type === 'watch')) this.runner.announce(taken.task!.id)
      return taken
    } catch (thrown) {
      const why = redact((thrown as Error).message)
      return save({ ...about, why }, { error: why, left: undefined })
    } finally {
      this.runner.tick()
    }
  }

  // Writes down what has come out.
  private note(id: string, check: SourceCheck, { at, asked, waits, ...rest }: { at: number, asked: boolean, waits?: string } & Partial<State>): SourceCheck {
    const state = stateOf(this.store, id)!, [last] = state.log
    if (waits !== undefined && waits === state.waits) return last
    const same = last && !last.task && !check.task && last.why === check.why
    const cost = same ? addCost(last.cost, check.cost) : check.cost
    const entry = { ...check, ...(cost && { cost }), ...(same && { times: (last.times ?? 1) + 1 }) }
    // Asked by hand and refused, it leaves the coming time as it was.
    const over = check.task ? check.at : asked ? undefined : at
    this.store.putSource(id, {
      ...state, error: undefined, trouble: undefined, retryAt: undefined, found: rest.error === undefined ? check.found : undefined, ...rest, waits: waits ?? (over === undefined ? state.waits : undefined),
      ...(over !== undefined && waits === undefined && { lastAt: Math.max(over, state.lastAt ?? 0) }), log: [entry, ...state.log.slice(same ? 1 : 0)].slice(0, CHECKS),
    })
    return entry
  }

  private take(id: string, source: SourceConfig, { key, prompt, ticket, asks }: Found, at: number, again = false): NonNullable<SourceCheck['task']> {
    const config = getConfig()
    const task = this.runner.create({
      dir: config.crews[source.crew].project, crew: source.crew, prompt, source: id, to: this.goes(config, source), ticket, asks, tracker: companyOf(config, source),
    })
    this.store.addTicket({ key, source: id, task: task.id, version: ticket?.version, at, state: 'taken' }, again)
    return { id: task.id, title: clipLine(task.title, 120), ...(asks && { asks }) }
  }

  // The owner has named it himself: neither the limit of a day nor the previous task keeps it away.
  private byName(id: string, source: SourceConfig, found: Found, now: number): SourceCheck {
    const seen = { at: now, found: 1 }, name = found.ticket!.key
    const locked = lockedOf(getConfig(), this.store, source), state = stateOf(this.store, id)!
    if (state.trouble) this.store.putSource(id, { ...state, error: undefined, trouble: undefined, retryAt: undefined })
    if (locked) return { ...seen, why: locked }
    const { task: last } = this.store.ticket(found.key) ?? {}, known = last === undefined ? undefined : this.store.getTask(last)
    // Nobody can go on with the task of a crew that is gone.
    const task = known && Object.hasOwn(getConfig().crews, known.crew!) ? known : undefined
    if (task?.asks === 'start') {
      // Nobody has begun it, so he may look at it as it is now.
      if (task.ticket!.version !== found.ticket!.version || task.ticket!.gone) this.store.updateTask(task.id, { ticket: found.ticket })
      return { ...seen, task: { id: task.id, title: task.title, asks: task.asks } }
    }
    const why = holding(task)
    if (why) return { ...seen, why: `${name}: ${why}`, task: { id: task!.id, title: clipLine(task!.title, 120) } }
    const taken = this.store.atomic(() => ({ ...seen, task: this.take(id, source, found, now, true) }))
    this.runner.tick()
    return taken
  }

  // The owner decides about the text he has seen, but has to know that Jira already says something else.
  private compare(found: Found[]): void {
    for (const { key, ticket } of found) {
      const { task: id } = this.store.ticket(key) ?? {}, task = id === undefined ? undefined : this.store.getTask(id)
      if (!ticket || task?.asks !== 'start') continue
      const changed = task.ticket!.version !== ticket.version || undefined
      if (changed !== task.ticket!.changed || task.ticket!.gone) this.store.updateTask(task.id, { ticket: { ...task.ticket!, changed, gone: undefined } })
    }
  }
}
