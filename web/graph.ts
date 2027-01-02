/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/// <reference lib="dom.asynciterable" />
// The graph of agents: a circle is one agent, a bunch of circles is a crew, a square is where its tasks come from. Draws a Graph and nothing else,
// so the browser page and the Telegram page share it. Every text comes from agents: it goes to the page only
// through the canvas and textContent.
import type { GoalView } from '../src/goal.ts'
import type { Area, Graph, GraphCrew, GraphMember, GraphSource, Helper, LiveNode, NodeState, Resource, Spent, Voice } from '../src/types.ts'

// This module must also run by itself inside the Telegram graph.
const english = typeof document === 'undefined' ? process.env.RUNMARSHAL_LANG !== 'ru' : document.documentElement.lang !== 'ru'
const labels: Record<string, string> = {
  "общее дело": "shared goal",
  "Отдыхает": "Idle",
  "Ждёт очереди": "Queued",
  "Работает": "Working",
  "Проверяет": "Reviewing",
  "Пауза": "Paused",
  "Нужны вы": "Needs attention",
  "Не получилось": "Failed",
  "Готово": "Done",
  "меньше минуты": "under a minute",
  "мин": "min",
  "дн": "d",
  "ч": "h",
  "до": "until",
  "Молчит": "No activity for",
  "Остановлено": "Stopped",
  "Нет задач": "No tasks",
  "Последнее:": "Latest:",
  "тыс.": "K",
  "млн": "M",
  "не меньше": "at least",
  "Думает:": "Thinking:",
  "Думает": "Thinking",
  "Ждёт": "Waiting",
  "Говорит:": "Says:",
  "Не вышло": "Failed",
  "Не дождались": "Timed out",
  "Не рассказывает, что делает": "No activity reported",
  "от": "≥",
  "Команда": "Team",
  "Общее дело:": "Shared goal:",
  "Задачи приходят отсюда:": "Tasks come from here:",
  "Токенов:": "Tokens:",
  "Отвечает:": "Responds:",
  ". Помогает:": ". Helping:",
  "Свободен": "Available",
  "Связь.": "Linked.",
  "Область": "Scope",
  "» знает итоги «": "» knows the results of «",
  "» и «": "» and «",
  "» в курсе друг друга": "» are in sync",
  "Связь команд": "Link teams",
  "Разорвать связь": "Unlink",
  "Эти команды уже связаны": "These teams are already linked",
  "Отпустите, чтобы связать с": "Drop to link with",
  "Отпустите, чтобы отдать ему": "Drop to hand off to it",
  "роль «": "role «",
  "работу": "work",
  "в": "at"
}

function translate(text: string): string {
  if (!english) return text
  const key = text.trim()
  return Object.hasOwn(labels, key) ? text.replace(key, () => labels[key]!) : text
}

// Translate the static parts of a template, never a project name, prompt or tool output.
function tr(text: string | TemplateStringsArray, ...values: unknown[]): string {
  if (typeof text === 'string') return translate(text)
  let line = translate(text[0]!)
  for (let i = 0; i < values.length; i++) line += String(values[i]) + translate(text[i + 1]!)
  return line
}

// A common thing of several crews, as far as the graph needs it. The Telegram page takes this file as plain code,
// so it imports nothing but types: the pure rules live here and web/goal.ts builds on them.
export const GOAL_NAME = tr('общее дело')
export const goalsOf = (graph: Graph | undefined): GoalView[] => graph?.goals ?? []
/** Neither accepted nor rejected. When one crew was enough, it is an ordinary task of that crew by now. */
export const activeGoal = ({ phase, one }: Pick<GoalView, 'phase' | 'one'>): boolean => phase !== 'accepted' && phase !== 'rejected' && one === undefined
export const activeGoals = (graph: Graph | undefined): GoalView[] => goalsOf(graph).filter(activeGoal)
/** The goal that a task is a part of, as long as it is not decided about. */
export const goalOfPart = (graph: Graph | undefined, task: string | undefined): GoalView | undefined =>
  task === undefined ? undefined : activeGoals(graph).find(({ parts }) => parts.some(part => part.task === task))
export const goalCrewIds = (graph: Graph | undefined): Set<string> => new Set(activeGoals(graph).flatMap(goal => goal.crews))
export const goalLinkIds = (graph: Graph | undefined): Set<string> => {
  const found = new Set<string>()
  for (const goal of activeGoals(graph)) {
    const crews = new Set(goal.crews)
    for (const link of graph?.links ?? []) if (crews.has(link.from) && crews.has(link.to)) found.add(link.id)
  }
  return found
}

// ids: "crew", "crew/member", "crew/source:<id>" or "resource:<id of a spare AI>"
export interface GraphOptions {
  readonly?: boolean
  spare?: boolean
  past?: true // many have finished long ago, so they are paler than those at work
  places?: Places
  grid?: Grid
  areas?: Area[]
  onMenu?: (target: MenuTarget, at: { x: number, y: number }) => void // `at`: client pixels
  onPick?: (ids: string[]) => void // the owner has changed the set, or somebody of it is gone
  onNew?: (at: { x: number, y: number }) => void // in the world
  onAssign?: (ai: string, to: string) => void // `ai`: "resource:<id>", `to`: "crew/member" or "crew"
  onSelect?: (id: string | undefined) => void
  onLink?: (from: string, to: string) => void
  onUnlink?: (links: string[]) => void
  onPlaces?: (places: Places) => void // where everything stands now, for this tab only
  onPlaced?: (spots: Placed) => void // the owner has put something in its place
  shown?: Shown // what is drawn of the live work; unset: nothing, the picture is as in Telegram
  onPass?: (crew: string, from: string, to: string) => void // the label on a line is pressed
  onWord?: (link: string, id: number) => void // the same between two crews; `id`: of what was said
}

export interface Shown { words: boolean, helpers: boolean, passes: boolean, tokens: boolean, motion: boolean }

export interface GraphView {
  update(graph: Graph): void
  select(id: string | undefined): void
  fit(): void
  zoom(factor: number): void
  spare(show: boolean): void
  outline(on: boolean): void
  pick(ids: string[]): void
  grid(kind: Grid): void
  areas(list: Area[]): void
  place(crew: string, world: { x: number, y: number }): void
  rearrange(crew?: string): void // forgets what the owner has placed there, or everywhere
  keep(): void // every crew counts as placed where it stands
  mark(world: { x: number, y: number } | undefined): void // while the owner decides what will stand there, the picture stays under his hand
  reveal(id: string): void
  shown(parts: Shown): void
  live(nodes: LiveNode[]): void // words and numbers only, nothing is built anew
  destroy(): void
}

export type Grid = 'dots' | 'lines' | 'none'
// `ids`: of a link, the ids it has in Graph.links; of a service, its spare AIs; of an area, its own; of the empty place, none.
export interface MenuTarget { kind: 'member' | 'source' | 'crew' | 'spare' | 'service' | 'link' | 'area' | 'many' | 'empty', ids: string[], world: { x: number, y: number } }

// `shape`: width to height of the window they were made for. `wide`: they fill the free place from edge to edge, the older ones do not. `seen`: the camera over them.
export interface Places { shape?: number, wide?: true, spots: Record<string, [number, number]>, seen?: { area: Box, camera: Camera } }
// The ids and points are those of Graph.places. `placed`: what the owner has just put there. `stood`: where everybody stands whom he has not touched.
export interface Placed { placed: Record<string, [number, number]>, stood: Record<string, [number, number]> }

// ---------- words ----------

export const STATE_WORDS: Record<NodeState, string> = {
  idle: tr('Отдыхает'), next: tr('Ждёт очереди'), working: tr('Работает'), checking: tr('Проверяет'),
  waiting: tr('Пауза'), you: tr('Нужны вы'), failed: tr('Не получилось'), done: tr('Готово'),
}

const SILENT = 5 * 60_000

export function span(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return tr('меньше минуты')
  if (minutes < 60) return tr`${minutes} мин`
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return tr`${Math.floor(hours / 24)} дн`
  return minutes % 60 ? tr`${hours} ч ${minutes % 60} мин` : tr`${hours} ч`
}

export function moment(at: number, now: number): string {
  const date = new Date(at)
  const near = date.toDateString() === new Date(now).toDateString() || Math.abs(at - now) < 12 * 3600_000
  return near
    ? date.toLocaleTimeString(english ? 'en-GB' : 'ru', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString(english ? 'en-GB' : 'ru', { day: 'numeric', month: 'short' }).replace('.', '')
}

export function stateLine(node: { state: NodeState, since?: number, until?: number, signalAt?: number }, now: number): string {
  const word = STATE_WORDS[node.state]
  if (node.state === 'waiting' && node.until && node.until > now) return tr`${word} до ${moment(node.until, now)}`
  if (node.state !== 'working' && node.state !== 'checking') return word
  if (node.signalAt && now - node.signalAt > SILENT) return tr`Молчит ${span(now - node.signalAt)}`
  return node.since && now - node.since >= 60_000 ? `${word} ${span(now - node.since)}` : word
}

// One line under the state: what is going on now, or what came out of it.
export function doingLine(member: GraphMember): string | undefined {
  if (member.state === 'idle' || member.state === 'next') return undefined
  const line = member.state === 'done' ? member.result ?? member.doing : member.doing
  return line && line.charAt(0).toUpperCase() + line.slice(1)
}

/** A circle with nothing to do now still has its standing work. */
export const dutyLine = ({ name, words }: GraphSource): string => `${name}: ${words}`

export function crewLine(crew: GraphCrew, now: number): string {
  if (crew.state === 'idle') return crew.task ? tr('Остановлено') : tr('Нет задач')
  return stateLine({ state: crew.state, until: crew.task?.wakeAt }, now)
}

// What matters about a crew when there is room for one phrase only.
export function crewPhrase(crew: GraphCrew): string {
  const { task, state } = crew
  if (!task) return crew.recent[0] ? tr`Последнее: ${crew.recent[0].title}` : ''
  if (state === 'working' || state === 'checking') {
    const busy = crew.members.find(member => member.state === state)
    if (busy) return busy.doing ? `${busy.title}: ${busy.doing}` : busy.title
  }
  return task.note ?? task.step
}

export function split(id: string | undefined): [crew?: string, member?: string] {
  const at = id?.indexOf('/') ?? -1
  return !id ? [] : at < 0 ? [id] : [id.slice(0, at), id.slice(at + 1)]
}

/** `crew/member#helper`: the circle of a helper. The first part is the id of its agent. */
export function helperOf(id: string): [member: string, helper: string] | undefined {
  const at = id.indexOf('#')
  return at < 0 ? undefined : [id.slice(0, at), id.slice(at + 1)]
}

const decimal = (value: number): string => (value < 10 ? value.toFixed(1).replace('.0', '') : String(Math.round(value))).replace('.', english ? '.' : ',')

/** Without the word "токенов". Empty when nothing is known yet. */
export function tokensLine(spent: Spent | undefined): string {
  if (!spent) return ''
  const { tokens, about, partial } = spent
  const count = tokens < 1000 ? String(tokens) : tokens < 999_500 ? tr`${decimal(tokens / 1000)} тыс.` : tr`${decimal(tokens / 1e6)} млн`
  return `${partial ? tr('не меньше ') : about ? '≈ ' : ''}${count}`
}

/** What an agent or its helper does this moment. */
export function voiceLine(voice: Voice | undefined): string | undefined {
  if (!voice) return undefined
  const { kind, text } = voice
  if (kind === 'thinks') return text ? tr`Думает: ${text}` : tr('Думает')
  if (kind === 'waits') return text ? text.charAt(0).toUpperCase() + text.slice(1) : tr('Ждёт')
  return text && (kind === 'says' ? tr`Говорит: ${text}` : text.charAt(0).toUpperCase() + text.slice(1))
}

const ENDS: Partial<Record<Helper['state'], string>> = { done: tr('Готово'), failed: tr('Не вышло'), lost: tr('Не дождались') }

/** What a helper is doing, or how it has ended. */
export function helperLine({ state, voice, mute }: Helper): string {
  return ENDS[state] ?? (mute ? tr('Не рассказывает, что делает') : voiceLine(voice) ?? (state === 'waiting' ? tr('Ждёт') : tr('Работает')))
}

// ---------- circles and lines ----------

// `lines`: how many hold it in its bunch or join its crew with others. `colour`: of a spare one, its own scale.
export interface Circle { id: string, crew?: string, member?: GraphMember, source?: GraphSource, duty?: GraphSource, ai?: Resource, colour?: number, lines: number }
// `source`: from where the tasks of a crew come, at the circle whose standing work it is. `duty`: the first of these. `kin`: spare ones of one service, or agents with models of their own. `relay`: who replaces whom.
// `oneWay`: only `b` knows what `a` does. `used`: work has already been handed over here. `awaits`: which end waits for the other one, who is at work.
export interface Line { id: string, a: string, b: string, kind: 'team' | 'source' | 'link' | 'kin' | 'relay', links?: string[], oneWay?: true, used?: true, awaits?: 'a' | 'b' }
export interface Bunch { id: string, name: string, colour: number, lead?: string, outside?: true }
// `groups` are crews, `services` are bunches of spare ones.
export interface Network { nodes: Circle[], edges: Line[], groups: Bunch[], services: Bunch[] }

const TEAMS = 12, HUES = 12
const MANY = 12

/** Crews of one circle, when there are so many crews that each word counts. */
export function loners({ nodes, groups }: Network): Set<string> {
  const size = new Map<string, number>()
  for (const { crew } of nodes) if (crew) size.set(crew, (size.get(crew) ?? 0) + 1)
  return new Set(groups.length > MANY ? groups.map(({ id }) => id).filter(id => size.get(id) === 1) : [])
}

/** How loud the name of a crew is: among many, one that has finished gives way to those who work or wait. */
export const loudness = (alone: boolean, state?: NodeState): number => alone && state === 'done' ? 0.6 : 1

function hash(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  h = Math.imul(h ^ h >>> 15, 2246822507)
  return (h ^ h >>> 13) >>> 0
}

// Its own colour for every crew. When it is taken, the next one of the least used, so a crew that comes later repaints nobody.
function colours(ids: string[], count: number): number[] {
  const used = Array<number>(count).fill(0)
  return ids.map(id => {
    const own = hash(id) % count
    const order = used.map((_, i) => (own + i) % count)
    const free = order.find(colour => used[colour] === Math.min(...used))!
    used[free]!++
    return free
  })
}

const idle = ({ state }: GraphMember) => state === 'idle' || state === 'next'

// The check is not an agent. What happens to it is seen on the builder whose work it looks at.
function handedIn({ members, edges }: GraphCrew): GraphMember | undefined {
  const builders = members.filter(({ role }) => role === 'builder')
  const last = edges.filter(({ to, at }) => to === 'check' && at).sort((a, b) => b.at! - a.at!)[0]
  return builders.find(({ id }) => id === last?.from) ?? builders.findLast(member => !idle(member)) ?? builders[0]
}

function people(crew: GraphCrew): GraphMember[] {
  const check = crew.members.find(({ role }) => role === 'check')
  const author = handedIn(crew)
  const shown = check?.state === 'checking' || (check?.state === 'failed' && author?.state !== 'failed')
  return crew.members.filter(({ role }) => role !== 'check').map(member => shown && member === author
    ? { ...member, state: check.state, by: check.by, doing: check.doing, since: check.since, signalAt: undefined, until: undefined } : member)
}

// Where a hand-over is seen: the check between two people falls out, and what it has sent back stays at the builder.
export function trace(crew: GraphCrew, from: string, to: string): [from: string, to: string] | undefined {
  if (to === 'check') return undefined
  if (from !== 'check') return [from, to]
  return crew.members.some(({ id, role }) => id === to && role === 'builder') ? [to, to] : [handedIn(crew)?.id ?? 'lead', to]
}

// Who is at work, and who takes it from him next. After the check comes the one behind it, as soon as nobody has still to begin before it.
function queue({ edges }: GraphCrew, team: GraphMember[]): [from: string, to: string][] {
  const stateOf = (id: string) => team.find(member => member.id === id)?.state, busy = (id: string) => stateOf(id) === 'working' || stateOf(id) === 'checking'
  const flow = edges.filter(({ kind }) => kind === 'flow'), builders = team.filter(({ role }) => role === 'builder')
  return flow.flatMap(({ from, to }): [string, string][] => {
    if (stateOf(to) !== 'next') return []
    if (from !== 'check') return busy(from) ? [[from, to]] : []
    return builders.some(({ state }) => state === 'next') ? [] : builders.filter(({ id }) => busy(id)).map(({ id }) => [id, to])
  })
}

export function network(graph: Graph, { spare = true }: { spare?: boolean } = {}): Network {
  const nodes: Circle[] = [], edges = new Map<string, Line>()
  const join = (a: string | undefined, b: string | undefined, kind: Line['kind']): Line | undefined => {
    if (!a || !b || a === b) return undefined
    const known = edges.get(`${a}|${b}`) ?? edges.get(`${b}|${a}`)
    if (known) return known
    const line: Line = { id: `${a}|${b}`, a, b, kind }
    edges.set(line.id, line)
    return line
  }

  const paint = colours(graph.crews.map(({ id }) => id), TEAMS)
  const groups = graph.crews.map((crew, i): Bunch => {
    const team = people(crew)
    const of = (role: GraphMember['role']) => team.filter(member => member.role === role).map(({ id }) => `${crew.id}/${id}`)
    const [lead] = of('lead'), builders = of('builder'), [reviewer] = of('reviewer')
    nodes.push(...team.map(member => ({ id: `${crew.id}/${member.id}`, crew: crew.id, member, lines: 0 })))
    builders.forEach((builder, i) => {
      join(lead, builder, 'team')
      join(builders[i - 1], builder, 'team')
      join(builder, reviewer, 'team')
    })
    join(lead, reviewer, 'team')
    for (const { from, to, count } of crew.edges) {
      const [a, b] = count ? trace(crew, from, to) ?? [] : []
      const line = edges.get(`${crew.id}/${a}|${crew.id}/${b}`) ?? edges.get(`${crew.id}/${b}|${crew.id}/${a}`)
      if (line) line.used = true
    }
    for (const [from, to] of queue(crew, team)) {
      const line = edges.get(`${crew.id}/${from}|${crew.id}/${to}`) ?? edges.get(`${crew.id}/${to}|${crew.id}/${from}`)
      if (line) line.awaits = line.a === `${crew.id}/${to}` ? 'a' : 'b'
    }
    const hub = lead ?? builders[0] ?? reviewer
    for (const source of graph.sources ?? []) {
      if (source.crew !== crew.id || !hub) continue
      nodes.push({ id: `${crew.id}/source:${source.id}`, crew: crew.id, source, lines: 0 })
      const at = of(source.who)[0] ?? hub, circle = nodes.find(({ id }) => id === at)!
      circle.duty ??= source
      join(at, `${crew.id}/source:${source.id}`, 'source')
    }
    return { id: crew.id, name: crew.name, colour: paint[i]!, lead: hub }
  })

  const leadOf = (id: string) => groups.find(group => group.id === id)?.lead
  for (const { id, from, to } of graph.links) {
    const line = join(leadOf(from), leadOf(to), 'link')
    if (!line) continue
    line.links = [...line.links ?? [], id]
    if (line.links.length === 1) line.oneWay = true
    else if (line.b !== leadOf(to)) delete line.oneWay
  }

  // Who works for no crew is still at work. The idle ones are seen only when asked for, and those who cannot work never are.
  const services: Bunch[] = []
  const taken = new Set(graph.crews.flatMap(({ members }) => members.flatMap(({ by }) => by ?? [])))
  const free = graph.spare.ais.filter(({ id, busy, state }) => !taken.has(id) && (busy || spare && state !== 'down' && state !== 'off')), known = new Map(free.map(ai => [ai.id, ai]))
  // the busy ones count too, or everybody would change the colour each time somebody gets a job
  const kinds = [...new Set(graph.spare.ais.map(({ id, service }) => service ?? id))], tints = colours(kinds, HUES)
  for (const ai of free) {
    const id = `resource:${ai.id}`, colour = tints[kinds.indexOf(ai.service ?? ai.id)]!, bunch = bunchOf({ id, ai, lines: 0 }), home = ai.outside?.crew && leadOf(ai.outside.crew)
    const service = services.find(other => other.id === bunch)
    nodes.push({ id, ai, colour, lines: 0 })
    if (!service) services.push({ id: bunch, name: ai.service ?? '', colour, lead: id, ...(ai.outside && { outside: true }) })
    else if (ai.service) join(service.lead, id, 'kin')
    if (home) join(home, id, 'kin')
  }
  const relays = graph.spare.relays.map(relay => relay.filter(id => known.has(id)))
  const chain = (ids: string[], kind: Line['kind']) => ids.forEach((id, i) => { if (i) join(`resource:${ids[i - 1]}`, `resource:${id}`, kind) })
  for (const relay of relays) chain(relay.filter(id => !known.get(id)!.service), 'kin')
  for (const relay of relays) chain(relay, 'relay')

  const byId = new Map(nodes.map(node => [node.id, node]))
  for (const { a, b, kind } of edges.values()) if (kind !== 'relay' && kind !== 'source') for (const id of [a, b]) byId.get(id)!.lines++
  return { nodes, edges: [...edges.values()], groups, services }
}

const bunchOf = ({ crew, ai }: Circle) => crew ?? `${ai!.outside ? 'outside' : 'service'}:${ai!.service ?? ''}`

const radius = ({ crew, member, source, ai, lines }: Circle, alone: boolean) => source ? 7.5 : crew
  ? member!.role === 'lead' ? Math.min(30, 20 + 1.5 * lines) : Math.min(16, 10.5 + lines)
  : ai!.outside ? 16 : (ai!.service ? Math.min(11, 4.8 + 1.5 * lines) : 12) * (alone ? 1.35 : 1)

// ---------- physics ----------

interface Point { x: number, y: number }
// `group`: the number of its bunch, crews first and services after them. `free`: its bunch looks for a place, the others only give way.
// `fixed`: the owner has shown the place of its bunch, and everybody else makes room. Fixed and not free, it does not move at all.
export interface Body extends Point { id: string, vx: number, vy: number, r: number, group: number, lead: boolean, free: boolean, held?: true, fixed?: true }
interface Spring { a: Body, b: Body, kind: Line['kind'] }
// `groups`: how many of the bunches are crews. `aspect`: width to height of the free place. `heat` falls to nothing, and then everything stands still.
// `wide`: bunches of sessions from outside, which have names as crews do.
// `stretch`: so many times longer than high is a crew, when only a few of them have a wide place.
export interface Space { bodies: Body[], springs: Spring[], groups: number, aspect: number, heat: number, stretch: number, wide?: Set<number> }

const COLD = 0.004, COOLING = 0.975, DRAG = 0.6

// Distances between the rims of circles in one bunch, and the place around it for its words: they stand on the outer side.
const TEAM = { line: 21, gap: 22, charge: 90, w: 78, h: 56 }
const SPARE = { line: 13, gap: 9, charge: 12, w: 26, h: 22 }
const ALONE = { line: 15, gap: 14, charge: 40, w: 56, h: 40 } // without crews the spare ones are the whole picture, and all have names

// Changes the places of crews with each other while it makes the lines between them shorter and keeps them off the others.
function untangle(slots: Point[], links: [number, number][]): void {
  const cost = () => links.reduce((sum, [a, b]) => sum + Math.hypot(slots[a]!.x - slots[b]!.x, slots[a]!.y - slots[b]!.y)
    + slots.filter((slot, i) => i !== a && i !== b && aside(slot, slots[a]!, slots[b]!).far < 130).length * 400, 0)
  let best = cost()
  for (let better = true; better;) {
    better = false
    for (let i = 0; i < slots.length; i++) for (let j = 0; j < i; j++) {
      const swap = () => { [slots[i], slots[j]] = [slots[j]!, slots[i]!] }
      swap()
      const now = cost()
      if (now < best - 1) { best = now; better = true } else swap()
    }
  }
}

// How far a point is from a line between two others, and in which direction.
function aside(p: Point, a: Point, b: Point): Point & { far: number } {
  const dx = b.x - a.x, dy = b.y - a.y, t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)))
  const x = p.x - a.x - t * dx, y = p.y - a.y - t * dy
  return { x, y, far: Math.hypot(x, y) || 1 }
}

// New circles are born beside those they are joined to, the known ones stay where they were.
export function space(net: Network, aspect: number, known: (id: string) => Point | undefined = () => undefined, stretch = 1): Space {
  const inhabited = net.groups.filter(({ lead }) => lead), crews = inhabited.length, bunches = [...inhabited, ...net.services]
  const index = new Map(bunches.map(({ id }, i) => [id, i]))
  const places = new Map<string, Point>()
  for (const { id } of net.nodes) {
    const place = known(id)
    if (place) places.set(id, { x: place.x, y: place.y })
  }
  const old = [...places.values()], fresh = net.nodes.length > old.length
  const far = Math.max(0, ...old.map(({ x, y }) => Math.hypot(x, y))) + 150
  const at = (turn: number, away: number): Point => ({ x: away * Math.cos(turn) * Math.sqrt(aspect), y: away * Math.sin(turn) / Math.sqrt(aspect) })
  // The first crews go around the middle and the services around them all. A later one comes from the outside.
  const slots = bunches.map(({ id }, i): Point => {
    if (old.length) return at(hash(id), far)
    if (i < crews) return at(i * 2.4, 200 * Math.sqrt(i))
    const nth = i - crews, count = bunches.length - crews
    return crews ? at(nth / count * 2 * Math.PI, 200 * Math.sqrt(crews) + 120) : at(nth * 2.4, 130 * Math.sqrt(nth))
  })
  if (!old.length) {
    const middles = slots.slice(0, crews)
    untangle(middles, net.edges.filter(({ kind }) => kind === 'link').map(({ a, b }) => [a, b].map(id => index.get(split(id)[0]!)!) as [number, number]))
    slots.splice(0, crews, ...middles)
  }
  bunches.forEach(({ id, lead }, i) => {
    const mates = net.nodes.filter(node => bunchOf(node) === id), others = mates.filter(node => node.id !== lead)
    const middle = [lead!, ...others.map(node => node.id)].map(id => places.get(id)).find(place => place) ?? slots[i]!
    if (!places.has(lead!)) places.set(lead!, { x: middle.x + (middle === slots[i] ? 0 : 40), y: middle.y })
    others.forEach((node, nth) => {
      const turn = hash(id) + nth * 2 * Math.PI / Math.max(4, others.length)
      if (!places.has(node.id)) places.set(node.id, { x: middle.x + 40 * Math.cos(turn), y: middle.y + 40 * Math.sin(turn) })
    })
  })
  const leads = new Set(bunches.map(({ lead }) => lead))
  const bodies = net.nodes.map((node): Body => ({ id: node.id, ...places.get(node.id)!, vx: 0, vy: 0, r: radius(node, !crews), group: index.get(bunchOf(node))!, lead: leads.has(node.id), free: true }))
  const byId = new Map(bodies.map(body => [body.id, body]))
  const springs = net.edges.map(({ a, b, kind }) => ({ a: byId.get(a)!, b: byId.get(b)!, kind }))
  // Remembered at different times, two of a bunch may stand in one place: that bunch settles anew, the others only make room.
  const tight = new Set(fresh ? [] : bodies.filter((a, i) => bodies.some((b, j) => j > i && a.group === b.group && Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r)).map(({ group }) => group))
  if (tight.size) for (const body of bodies) body.free = tight.has(body.group)
  const wide = new Set(bunches.flatMap(({ outside }, i) => outside ? [i] : []))
  return { bodies, springs, groups: crews, wide, aspect, stretch, heat: fresh ? old.length ? 0.4 : 1 : tight.size ? 0.4 : 0 }
}

// `w` and `h`: from the middle to the edge, with the words.
interface Crowd extends Point { team: Body[], w: number, h: number, free: boolean, fixed?: true }

function crowd(team: Body[], { w, h }: { w: number, h: number }): Crowd {
  const rest = team.filter(({ held }) => !held), seen = rest.length ? rest : team, count = seen.length || 1
  const x = seen.reduce((sum, body) => sum + body.x, 0) / count, y = seen.reduce((sum, body) => sum + body.y, 0) / count
  return { team, free: team.some(({ free }) => free), ...(team.some(({ fixed }) => fixed) && { fixed: true }), x, y, w: Math.max(0, ...seen.map(body => Math.abs(body.x - x))) + w, h: Math.max(0, ...seen.map(body => Math.abs(body.y - y))) + h }
}

const push = ({ team }: Crowd, x: number, y: number) => { for (const body of team) { body.vx += x; body.vy += y } }

export function tick(space: Space): void {
  const { bodies, springs, groups, heat, stretch } = space
  if (!bodies.length) return void (space.heat = 0)
  const firm = 0.1 + 0.4 * (1 - heat) // the hotter, the easier bunches pass through each other to a better place
  const measures = (group: number) => group < groups || space.wide?.has(group) ? TEAM : groups ? SPARE : ALONE
  const teams: Body[][] = []
  for (const body of bodies) (teams[body.group] ??= []).push(body)
  const crowds = teams.map((team, i) => crowd(team, measures(i)))

  // The hub holds its bunch, a source is near its circle, the other lines only say who stands beside whom, so the bunch is round.
  for (const { a, b, kind } of springs) {
    if (kind === 'link' || kind === 'relay' || !(a.free || b.free)) continue
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1
    const far = (a.r + b.r + measures(a.group).line) * (a.group < groups ? 1 + (stretch - 1) * (dx / d) ** 2 : 1)
    const pull = (d - far) / d * heat * (a.lead || b.lead || kind === 'source' ? 0.24 : 0.03)
    a.vx += dx * pull; a.vy += dy * pull
    b.vx -= dx * pull; b.vy -= dy * pull
  }

  crowds.forEach(({ team, free, x, y }, group) => {
    if (!free) return
    const { gap, charge } = measures(group), flat = group < groups ? stretch : 1
    team.forEach((a, i) => {
      a.vx += (x - a.x) * 0.04 * heat / flat; a.vy += (y - a.y) * 0.04 * heat * flat
      for (const b of team.slice(i + 1)) {
        const dx = b.x - a.x || 0.1, dy = b.y - a.y || 0.1, d = Math.hypot(dx, dy), room = a.r + b.r + gap
        const force = charge * heat / (d * d) + (d < room ? (room - d) / d * 0.5 * firm : 0)
        a.vx -= dx * force; a.vy -= dy * force
        b.vx += dx * force; b.vy += dy * force
      }
    })
  })

  // Everything is pulled to the middle, and more so along the side on which the picture has outgrown the free place.
  const wide = Math.max(...crowds.map(({ x, w }) => x + w)) - Math.min(...crowds.map(({ x, w }) => x - w))
  const high = Math.max(...crowds.map(({ y, h }) => y + h)) - Math.min(...crowds.map(({ y, h }) => y - h))
  const shape = between(space.aspect * (space.aspect * high / wide) ** 2, 0.2, 5)

  // While one circle is in the hand, the other bunches wait where they are, or nobody could be linked with them.
  const pulled = bodies.some(({ held }) => held), whole = bodies.every(({ free }) => free)
  // Whoever comes when everybody has a place looks for his own around them.
  const firmly = crowds.filter(({ fixed }) => fixed), x = firmly.reduce((sum, { x }) => sum + x, 0) / firmly.length, y = firmly.reduce((sum, { y }) => sum + y, 0) / firmly.length
  const weight = ({ free, fixed }: Crowd, i: number) => fixed ? 1e9 : whole ? 1 : (free ? 1 : 4) * (i < groups ? 3 : 1)
  if (!pulled) crowds.forEach((a, i) => {
    // the weaker pull leaves the spare ones outside
    const pull = (i < groups || !groups ? 0.06 : 0.015) * heat
    if (whole) push(a, -a.x * pull / shape, -a.y * pull * shape)
    else if (a.free && !a.fixed && firmly.length) push(a, (x - a.x) * pull / shape, (y - a.y) * pull * shape)
    crowds.slice(i + 1).forEach((b, j) => {
      if (a.fixed && b.fixed) return
      const dx = b.x - a.x || 1, dy = b.y - a.y || 1, near = Math.hypot(dx / (a.w + b.w), dy / (a.h + b.h))
      if (near >= 1) return
      const force = (1 / near - 1) * 0.8 * firm, [p, q] = [weight(a, i), weight(b, i + 1 + j)], [one, two] = [force * q / (p + q), force * p / (p + q)]
      push(a, -dx * one, -dy * one)
      push(b, dx * two, dy * two)
    })
  })

  const faces = new Map<Body, Point>()
  if (whole && !pulled) for (const { a, b, kind } of springs) {
    if (kind !== 'link') continue
    const from = crowds[a.group]!, to = crowds[b.group]!
    const dx = to.x - from.x, dy = to.y - from.y, d = Math.hypot(dx, dy) || 1, far = 1 - 1 / Math.hypot(dx / (from.w + to.w), dy / (from.h + to.h))
    if (far > 0) {
      const pull = Math.min(far * d, 400) / d * 0.04 * heat
      push(from, dx * pull, dy * pull)
      push(to, -dx * pull, -dy * pull)
    }
    for (const [lead, side] of [[a, 1 / d], [b, -1 / d]] as const) {
      const { x, y } = faces.get(lead) ?? { x: 0, y: 0 }
      faces.set(lead, { x: x + dx * side, y: y + dy * side })
    }
    // whoever stands on the way of somebody else's line steps aside
    for (const other of crowds) {
      if (other === from || other === to) continue
      const { x, y, far } = aside(other, a, b), room = 1.15 * Math.hypot(other.w * x, other.h * y) / far
      if (far >= room) continue
      const shift = (room - far) / far * 0.5 * firm
      push(other, x * shift, y * shift)
      push(from, -x * shift / 2, -y * shift / 2)
      push(to, -x * shift / 2, -y * shift / 2)
    }
  }
  // A crew turns its lead to those it is linked with, so that the line does not go over its own people.
  for (const [lead, face] of faces) {
    const { team, x, y } = crowds[lead.group]!, turn = ((lead.x - x) * face.y - (lead.y - y) * face.x) * 0.002 * heat
    for (const body of team) { body.vx -= (body.y - y) * turn; body.vy += (body.x - x) * turn }
    lead.vx += face.x * 2 * heat; lead.vy += face.y * 2 * heat
  }

  for (const body of bodies) {
    const speed = Math.hypot(body.vx, body.vy), slow = body.held || (body.fixed && !body.free) ? 0 : speed > 60 ? 60 / speed : 1
    body.vx *= DRAG * slow; body.vy *= DRAG * slow
    body.x += body.vx; body.y += body.vy
  }
  space.heat = heat * COOLING < COLD ? 0 : heat * COOLING
}

export function settle(space: Space): void {
  // A picture made from nothing is warmed up twice more: later a small push must not find it a better shape.
  const again = space.heat === 1 ? [0.5, 0.5] : []
  while (space.heat || (space.heat = again.pop() ?? 0)) tick(space)
}

// ---------- what the owner has placed ----------

const LEAST = { touch: 4, mates: 6, spare: 16, crews: 44 } // the least between two rims: of anybody, in one bunch, of a spare one and a stranger, of two crews

// The shortest way for all of them together to where they come close to nobody.
function wayOut(team: Body[], others: Body[], room: (a: Body, b: Body) => number): Point {
  const fits = (x: number, y: number) => team.every(a => others.every(b => Math.hypot(a.x + x - b.x, a.y + y - b.y) >= a.r + b.r + room(a, b)))
  for (let far = 0; far < 6000; far += 12) for (let i = 0, count = Math.max(1, Math.round(far / 2)); i < count; i++) {
    const turn = i / count * 2 * Math.PI, x = Math.round(far * Math.cos(turn)), y = Math.round(far * Math.sin(turn))
    if (fits(x, y)) return { x, y }
  }
  return { x: 0, y: 0 }
}
const carry = (team: Body[], { x, y }: Point) => { for (const body of team) { body.x += x; body.y += y } }
const roomIn = ({ groups }: Space) => (a: Body, b: Body) => a.group === b.group ? LEAST.mates : Math.max(a.group, b.group) < groups ? LEAST.crews : LEAST.spare

// Whole numbers are what is kept, so nobody moves by a hair when they are read again.
function halt(space: Space): void {
  space.heat = 0
  for (const body of space.bodies) { Object.assign(body, { x: Math.round(body.x), y: Math.round(body.y), vx: 0, vy: 0, free: false }); delete body.fixed }
}

/** Nobody known moves. Those in `lost` have no place yet: one of a crew comes to his own, a new crew into the free place around. Those in `fresh` may have come back to a place that is taken. */
export function join(space: Space, lost: Set<string>, fresh = lost): void {
  const { bodies } = space
  for (const body of bodies) { body.free = lost.has(body.id); if (!body.free) body.fixed = true }
  space.heat = lost.size ? 1 : 0
  settle(space)
  for (const group of new Set(bodies.map(({ group }) => group))) {
    const team = bodies.filter(body => body.group === group), came = team.filter(({ id }) => fresh.has(id))
    for (const some of came.length === team.length ? [team] : came.map(body => [body])) carry(some, wayOut(some, bodies.filter(body => !some.includes(body)), roomIn(space)))
  }
  halt(space)
}

/** `moved` have just been put there by the owner, `whole` when it is a crew. Who is not `firm` gives way when he is covered: alone if somebody of his bunch is firm, or else with all of it. */
export function makeWay(space: Space, moved: Set<string>, firm: (id: string) => boolean, whole: boolean): void {
  const { bodies } = space, mine = bodies.filter(({ id }) => moved.has(id)), others = bodies.filter(({ id }) => !moved.has(id)), room = roomIn(space)
  // Two that he has placed never cover each other.
  carry(mine, wayOut(mine, others.filter(({ id }) => firm(id)), () => LEAST.touch))
  const covered = (a: Body) => mine.some(b => Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r + (whole || a.group === b.group ? room(a, b) : LEAST.touch))
  for (const group of new Set(others.map(({ group }) => group))) {
    const team = others.filter(body => body.group === group)
    for (const some of team.some(({ id }) => firm(id)) ? team.filter(({ id }) => !firm(id)).map(body => [body]) : [team]) {
      if (some.some(covered)) carry(some, wayOut(some, bodies.filter(body => !some.includes(body)), room))
    }
  }
  halt(space)
}

// ---------- the grid, the loop and the outlines of areas ----------

const STEP = 24 // between the dots of the grid, in the world at its natural size

// Every level is twice denser than the one before. While the denser one comes the sparser one goes, so the step on the screen
// stays the same to the eye at any zoom.
export function levels(k: number): { step: number, share: number }[] {
  const depth = Math.log2(k), part = depth - Math.floor(depth), step = STEP * 2 ** part, dense = part * part * (3 - 2 * part)
  return [{ step, share: 1 - dense }, { step: step / 2, share: dense }].filter(({ share }) => share > 0.01)
}

export function within({ x, y }: Point, loop: Point[]): boolean {
  let inside = false
  loop.forEach((a, i) => {
    const b = loop.at(i - 1)!
    if (a.y > y !== b.y > y && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) inside = !inside
  })
  return inside
}

// What the hand has outlined: its own loop, or a rectangle when it has gone straight from corner to corner.
export function loopOf(path: Point[]): Point[] {
  const a = path[0]!, b = path.at(-1)!, chord = Math.hypot(b.x - a.x, b.y - a.y)
  return path.some(point => aside(point, a, b).far > Math.max(6, chord * 0.15)) ? path : [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }]
}

// A convex figure, clockwise on the screen, and how much it is swollen: of one point it is a circle, of two a thick line.
export interface Shape { points: Point[], r: number }

export function hull(points: Point[]): Point[] {
  const sorted = points.toSorted((a, b) => a.x - b.x || a.y - b.y)
  const half = (points: Point[]) => {
    const side: Point[] = []
    for (const p of points) {
      for (let a, b; side.length > 1 && (b = side.at(-1)!, a = side.at(-2)!, (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) <= 0);) side.pop()
      side.push(p)
    }
    return side.slice(0, -1)
  }
  return sorted.length < 3 ? sorted : [...half(sorted), ...half(sorted.reverse())]
}

const SOFT = 20, CELL = 14
// `x`, `y` and `size`: a circle around the whole figure.
interface Solid extends Shape, Point { size: number }
function solid({ points, r }: Shape): Solid {
  const [xs, ys] = [points.map(({ x }) => x), points.map(({ y }) => y)], x = (Math.min(...xs) + Math.max(...xs)) / 2, y = (Math.min(...ys) + Math.max(...ys)) / 2
  return { points, r, x, y, size: r + Math.max(...points.map(point => Math.hypot(point.x - x, point.y - y))) }
}

// How far a point is from the nearest of these, less than nothing inside, with soft joints where they meet. It is asked for thousands of points in a frame.
function away(x: number, y: number, shapes: Solid[]): number {
  let sum = 0
  for (const { points, r, x: cx, y: cy, size } of shapes) {
    const reach = size + SOFT * 5
    if ((x - cx) * (x - cx) + (y - cy) * (y - cy) > reach * reach) continue // too far to matter
    let near = Infinity, deep = points.length > 2
    for (let i = 0, a = points[points.length - 1]!; i < points.length; i++) {
      const b = points[i]!, dx = b.x - a.x, dy = b.y - a.y, px = x - a.x, py = y - a.y, size = dx * dx + dy * dy
      const t = size ? Math.max(0, Math.min(1, (px * dx + py * dy) / size)) : 0, ax = px - t * dx, ay = py - t * dy
      near = Math.min(near, ax * ax + ay * ay)
      if (dx * py - dy * px < 0) deep = false
      a = b
    }
    sum += Math.exp((r - (deep ? -1 : 1) * Math.sqrt(near)) / SOFT)
  }
  return -SOFT * Math.log(sum)
}

// Closed lines `room` away from the outside of `own`. What is `alien` stays outside, but never at the cost of `core`.
// A hole is left only for a crew that stands in it; a spare one alone is a dot, and the area may lie under it.
// The longest line goes first, and all of them have the inside on the left hand.
export function hug(own: Shape[], alien: Shape[], room: number, core: Shape[] = own): Point[][] {
  const ends = own.flatMap(({ points }) => points), edge = Math.max(...own.map(({ r }) => r)) + room + SOFT * 2
  // the cells keep their places when everything moves, or the line would shiver
  const cell = (at: number) => Math.floor(at / CELL)
  const left = cell(Math.min(...ends.map(({ x }) => x)) - edge), top = cell(Math.min(...ends.map(({ y }) => y)) - edge)
  const wide = cell(Math.max(...ends.map(({ x }) => x)) + edge) - left + 2, high = cell(Math.max(...ends.map(({ y }) => y)) + edge) - top + 2
  const [mine, others, heart] = [own, alien, core].map(shapes => shapes.map(solid)) as [Solid[], Solid[], Solid[]]
  const field = new Float64Array(wide * high)
  for (let j = 0; j < high; j++) for (let i = 0; i < wide; i++) {
    const x = (left + i) * CELL, y = (top + j) * CELL, far = away(x, y, mine) - room
    field[j * wide + i] = far < CELL * 4 && others.length ? Math.max(far, room / 2 - away(x, y, others)) : far
  }
  if (others.length) {
    // The bites that the strangers have taken get round corners, and then nobody of its own is left outside.
    for (const [step, count] of [[1, wide], [wide, high], [1, wide], [wide, high]] as const) blur(field, step, count, step === 1 ? wide : 1, step === 1 ? high : wide)
    field.forEach((far, at) => { if (Math.abs(far) < CELL * 4) field[at] = Math.min(far, away((left + at % wide) * CELL, (top + Math.floor(at / wide)) * CELL, heart) - 7) })
  }
  // Every cell that the line crosses says by which side it comes in and by which it goes out.
  const next = new Map<number, number>()
  for (let j = 0; j < high - 1; j++) for (let i = 0; i < wide - 1; i++) {
    const at = j * wide + i, sides = [at * 2, (at + 1) * 2 + 1, (at + wide) * 2, at * 2 + 1] // over, right, under, left
    const corners = [at, at + 1, at + wide + 1, at + wide].reduce((sum, corner, nth) => sum + (field[corner]! < 0 ? 1 << nth : 0), 0)
    for (const [from, to] of TURNS[corners]!) next.set(sides[from]!, sides[to]!)
  }
  const pointOf = (side: number): Point => {
    const at = side >> 1, other = side & 1 ? at + wide : at + 1, t = field[at]! / (field[at]! - field[other]!), x = left + at % wide, y = top + Math.floor(at / wide)
    return side & 1 ? { x: x * CELL, y: (y + t) * CELL } : { x: (x + t) * CELL, y: y * CELL }
  }
  const loops: Point[][] = []
  for (const start of next.keys()) {
    const loop: Point[] = []
    for (let side: number | undefined = start; side !== undefined;) {
      const to = next.get(side)
      if (to === undefined) break
      loop.push(pointOf(side))
      next.delete(side)
      side = to
    }
    loops.push(softer(softer(softer(loop))))
  }
  const holds = (loop: Point[], shapes: Shape[]) => shapes.some(({ points }) => points.some(point => within(point, loop)))
  return loops.filter(loop => holds(loop, placeIn(loop) > 0 ? core : alien.filter(({ points }) => points.length > 2))).sort((a, b) => b.length - a.length)
}
// Along a row or a column: every value becomes a little of its neighbours.
function blur(field: Float64Array, step: number, count: number, next: number, lines: number): void {
  for (let line = 0; line < lines; line++) {
    let before = field[line * next]!
    for (let i = 1, at = line * next + step; i < count - 1; i++, at += step) {
      const now = field[at]!
      field[at] = (before + 2 * now + field[at + step]!) / 4
      before = now
    }
  }
}
// How much place a line goes around; less than nothing when it is a hole.
const placeIn = (line: Point[]) => line.reduce((sum, { x, y }, i) => { const next = line[(i + 1) % line.length]!; return sum + (next.x * y - x * next.y) / 2 }, 0)
const softer = (loop: Point[]) => loop.map((p, i) => { const a = loop.at(i - 1)!, b = loop[(i + 1) % loop.length]!; return { x: (a.x + 2 * p.x + b.x) / 4, y: (a.y + 2 * p.y + b.y) / 4 } })
// By which corners of a cell are inside, clockwise from the upper left one: the sides the line goes through.
const TURNS: [from: number, to: number][][] = [[], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], [[3, 0], [1, 2]], [[0, 2]], [[3, 2]], [[2, 3]], [[2, 0]], [[0, 1], [2, 3]], [[2, 1]], [[1, 3]], [[1, 0]], [[0, 3]], []]

// One whole of several crews. Those with no stranger between them get one plain convex figure. Around a stranger they are joined two by two,
// and where he stands right in between, by a neck as thin as the place beside him, or not at all: then the outline is of several parts.
export function cloth(crews: Point[][], strangers: Point[], alien: Shape[], room: number): Shape[] {
  const known = new Map<Point[], Map<Point[], Point[] | undefined>>()
  const both = (a: Point[], b: Point[]): Point[] | undefined => {
    const mine = known.get(a) ?? known.set(a, new Map()).get(a)!
    if (!mine.has(b)) { const all = hull([...a, ...b]); mine.set(b, strangers.some(point => within(point, all)) ? undefined : all) }
    return mine.get(b)
  }
  const whole = hull(crews.flat())
  if (!strangers.some(point => within(point, whole))) return [{ points: whole, r: 0 }]
  const near = (a: Point[], b: Point[]) => a.flatMap(p => b.map(q => [p, q] as const)).reduce((best, pair) => apart(pair) < apart(best) ? pair : best)
  const nearest = (pairs: { a: Point[], b: Point[] }[]) => pairs.map(({ a, b }) => ({ a, b, ends: near(a, b) })).toSorted((one, two) => apart(one.ends) - apart(two.ends))
  let sheets = crews.map(crew => ({ points: crew, crews: [crew] }))
  for (;;) {
    const [pair] = nearest(sheets.flatMap(({ points: a }, i) => sheets.slice(i + 1).flatMap(({ points: b }) => both(a, b) ? { a, b } : [])))
    if (!pair) break
    const [one, two] = [pair.a, pair.b].map(points => sheets.find(sheet => sheet.points === points)!) as [typeof sheets[0], typeof sheets[0]]
    sheets = [...sheets.filter(sheet => sheet !== one && sheet !== two), { points: both(pair.a, pair.b)!, crews: [...one.crews, ...two.crews] }]
  }
  const found: Shape[] = sheets.map(({ points }) => ({ points, r: 0 })), joined = sheets.slice(0, 1), left = sheets.slice(1), others = alien.map(solid)
  while (left.length) {
    const pairs = left.flatMap(sheet => nearest(joined.flatMap(other => other.crews.flatMap(a => sheet.crews.map(b => ({ a, b }))))).map(pair => ({ ...pair, sheet })))
    const open = pairs.filter(({ a, b }) => both(a, b)).toSorted((one, two) => apart(one.ends) - apart(two.ends))[0]
    const { sheet, ends: [a, b] } = open ?? pairs.toSorted((one, two) => apart(one.ends) - apart(two.ends))[0]!
    if (open) found.push({ points: both(open.a, open.b)!, r: 0 })
    else {
      const steps = Math.ceil(apart([a, b]) / CELL) || 1
      const clear = Math.min(...Array.from({ length: steps + 1 }, (_, i) => away(a.x + (b.x - a.x) * i / steps, a.y + (b.y - a.y) * i / steps, others)))
      const r = Math.min(room * -0.4, clear - room * 1.5)
      if (r > room * -1.5) found.push({ points: [a, b], r })
    }
    joined.push(...left.splice(left.indexOf(sheet), 1))
  }
  return found
}
const apart = ([a, b]: readonly [Point, Point]) => Math.hypot(a.x - b.x, a.y - b.y)

// ---------- what has changed ----------

export type Change =
  | { kind: 'pass', crew: string, from: string, to: string, back?: true }
  | { kind: 'state', crew: string, member: string }
  | { kind: 'joined', crew: string, member: string }
  | { kind: 'crew', crew: string }
  | { kind: 'link', link: string, said?: true }

export function changes(before: Graph | undefined, after: Graph): Change[] {
  if (!before) return []
  const found: Change[] = []
  for (const crew of after.crews) {
    const old = before.crews.find(other => other.id === crew.id)
    if (!old) {
      found.push({ kind: 'crew', crew: crew.id })
      continue
    }
    for (const member of crew.members) {
      const was = old.members.find(other => other.id === member.id)
      if (!was) found.push({ kind: 'joined', crew: crew.id, member: member.id })
      else if (was.state !== member.state) found.push({ kind: 'state', crew: crew.id, member: member.id })
    }
    for (const edge of crew.edges) {
      const was = old.edges.find(other => other.from === edge.from && other.to === edge.to && other.kind === edge.kind)
      if (edge.at && edge.at > (was ? was.at ?? 0 : before.at)) found.push({ kind: 'pass', crew: crew.id, from: edge.from, to: edge.to, ...(edge.kind === 'back' && { back: true as const }) })
    }
  }
  // A question goes out before its answer.
  for (const link of after.links.toSorted((a, b) => (a.last?.id ?? 0) - (b.last?.id ?? 0))) {
    const was = before.links.find(other => other.id === link.id)
    if (!was) continue
    if (link.last && link.last.id > (was.last?.id ?? 0)) found.push({ kind: 'link', link: link.id, said: true })
    else if (link.at && link.at > (was.at ?? 0)) found.push({ kind: 'link', link: link.id })
  }
  return found
}

// ---------- picture ----------

type RGB = [red: number, green: number, blue: number]

const lightOf = (colour: RGB) => colour.map(part => { const c = part / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }).reduce((sum, part, i) => sum + part * [0.2126, 0.7152, 0.0722][i]!, 0)
/** Black or white, whichever is easier to read on this colour. */
export const inkOn = (colour: RGB): RGB => lightOf(colour) > 0.179 ? [0, 0, 0] : [255, 255, 255]
type Box = { x: number, y: number, w: number, h: number }
type Camera = { x: number, y: number, k: number }

const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
const css = ([r, g, b]: RGB, alpha = 1) => `rgba(${r | 0},${g | 0},${b | 0},${alpha})`
const between = (x: number, low: number, high: number) => Math.max(low, Math.min(high, x))
const meet = (a: Box, b: Box) => a.x >= b.x + b.w || b.x >= a.x + a.w || a.y >= b.y + b.h || b.y >= a.y + a.h ? 0 : (Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * (Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
const inside = (box: Box, { x, y }: Point, room = 0) => x >= box.x - room && x <= box.x + box.w + room && y >= box.y - room && y <= box.y + box.h + room

const COLOURS = ['ground', 'grid', 'area', 'ink', 'ink-2', 'ink-3', 'line', 'working', 'checking', 'waiting', 'you', 'failed', 'plate', 'edge', ...Array.from({ length: TEAMS }, (_, i) => `team-${i}`)] as const
const FILL = 0.09 // how much of its colour is inside the line of an area
const HOLD = 450 // a finger that rests so long asks for the menu
const YOU = 13 // how far the wave of the one who waits for the owner goes
// How much of its colour a circle keeps in each state.
const VIVID: Record<NodeState, number> = { idle: 0.2, next: 0.42, waiting: 0.55, failed: 0.62, you: 0.9, working: 1, checking: 1, done: 0.9 }
// Whose words are more important when there is no room for everybody.
const RANK: Record<NodeState, number> = { you: 6, failed: 5, working: 5, checking: 5, waiting: 4, next: 2, done: 2, idle: 1 }

const READ = 4000, COUNT = 2000 // how long words and numbers stand before the next ones come
// What is handed over goes along its line, then its label lies there. `APART`: between those that go out at once.
const RIDE = 1500, LIE = 8000, APART = 320
const PLAQUE = 220 // the longest words of a label
const AROUND_LINE = [26, 44, 66, 92].flatMap(far => Array.from({ length: 12 }, (_, i): [number, number, number] => [Math.cos(i * Math.PI / 6), Math.sin(i * Math.PI / 6), far]))
const FAR = 120 // from its line; farther it would seem to be about somebody else
const SPIN = 2600, GLOW = 1100 // one turn of the ring of whoever works; how long whoever has got something is lit up
const FRESH = 10_000 // a helper called so long ago is still news
const LINGER = 8000 // a helper that has finished is still seen
const MOONS = 5 // so many helpers stand around one agent; of more, four and how many there are besides
const LOUD = 3 // so many have two lines for their words
const AWAY = 24 // from the rim of an agent to the middle of its helper
const CLOSE = 0.6 // from farther away helpers are only a number, or they would lie over others

const matters = ({ member }: Circle) => member !== undefined && RANK[member.state] >= RANK.waiting

// `from`: where it comes out of at the first look. `wait`: how long it is not seen yet.
// `slide`: how far it still is from its body, on the way back to it. `tries`, `pressed`: its words found no free place; so many times, and until when they choose first.
// `spin`: how far the ring of work has come in, `orbit`: which one it is. `hit`: something has just been brought to it.
interface Dot { node: Circle, body: Body, grow: number, gone?: true, lit: number, title: number, words: number, side?: Side, off?: Point, said?: Said, tone: RGB, from?: Point, slide?: Point, wait: number,
  phrase?: Kept, count?: Kept, moons: Map<string, Moon>, ends: Map<string, number | undefined>, fan?: Way & { key: string, at: number }, spread?: boolean, called?: number, colour?: string, tries?: number, pressed?: number,
  spin: number, orbit?: 'working' | 'checking', hit?: Hit }
interface Hit { at: number, colour: RGB, power: number }
// How helpers stand around their agent: in a column beside it, with so much room for words, or without words in a bow that looks that way.
interface Way { room: number, turn: number, lift: number }
// `at`: when it has come to the screen.
interface Kept { text: string, at: number, halves?: [number: string, unit: string] }
// A helper beside its agent, or `+6` for those who have no room. `x`, `y`: from the middle of the agent. `label`: where its words stand. `sent`: a request goes to it, or its answer back.
interface Moon extends Point { id: string, helper?: Helper, more?: number, grow: number, gone?: true, phrase?: Kept, label?: Box, words: [name: string, deed: string], sent?: { start: number, back: boolean }, hit?: Hit }
// Something handed over that is still seen. `from` and `to` are as the crew has them; `spot`: of its label, from the middle of the line,
// `said`: words between two crews, and then these are the crews. `room`: for its words, `aim`: where the label goes to, and when that was found. `mute`: there is no place for them, and only the line is bright.
interface Handed { crew: string, from: string, to: string, a: Dot, b: Dot, text: string, back?: true, said?: { link: string, id: number }, start: number, ride: boolean, room?: number, spot?: Point, aim?: Point & { room: number, price: number, at: number }, box?: Box, mute?: boolean }
// The lines of its words and the place they take.
interface Said { heading: string[], count: string, rows: string[], tail: string[], box: Box }
interface Wire { line: Line, a: Dot, b: Dot, grow: number, gone?: true, lit: number }
// Where the words stand from their circle: to the left or to the right of it, over or under.
// `off`: how much farther than its rim.
type Side = readonly [x: number, y: -1 | 0 | 1, cost: number, off?: number]
const GAP = 6 // between a name and the number beside it
const LEAP = 26 // words that have farther to go do not slide
const SIDES: Side[] = [[0, 1, 0], [0, -1, 6], [1, 0, 4], [-1, 0, 4], [1, 1, 8], [-1, 1, 8], [1, -1, 11], [-1, -1, 11]]
// Long words have more places to choose from, and those of an agent with helpers may stand behind them.
const MORE_SIDES: Side[] = [...SIDES, [0.5, 1, 9], [-0.5, 1, 9], [0.5, -1, 13], [-0.5, -1, 13]]
const BEHIND: Side[] = [[1, 0, 24], [-1, 0, 24], [0, 1, 24], [0, -1, 28], [1, 1, 30], [-1, 1, 30], [1, -1, 32], [-1, -1, 32]].map(([x, y, cost]) => [x, y, cost, AWAY + 8] as Side)
const FARTHER: Side[] = [[0, -1, 50, 58], [0.5, -1, 54, 58], [-0.5, -1, 54, 58], [0, 1, 50, 58], [0.5, 1, 54, 58], [-0.5, 1, 54, 58]] // over the name of the crew
const AROUND: Side[] = [...MORE_SIDES, ...BEHIND, ...FARTHER]
interface Name { group: Bunch, box: Box, dx: number, dy: number, lit: number, shown: number, room: number, placed: boolean }
type Stance = 'whole' | 'chosen' | 'own'
// `loops` are counted from the zero of the world, on the screen; `key` says for what.
interface Fence { area: Area, loops: Point[][], key: string, signs: Sign[], lit: number }
// The name of an area stands at every outline of it.
type Sign = Box
// Everything that happens once: a hand-over along a line, a ring around a circle, a spare AI that takes a place.
type Play = { kind: 'pass' | 'ring' | 'fly', from: Dot, to: Dot, start?: number, colour: () => RGB, left?: Point }

export function mountGraph(root: HTMLElement, options: GraphOptions = {}): GraphView {
  const readonly = options.readonly ?? false
  root.classList.add('graph')
  root.lang = english ? 'en' : 'ru'
  root.tabIndex = 0
  root.replaceChildren()
  const canvas = html('canvas', '', root)
  const ctx = canvas.getContext('2d')!
  const marks = html('div', 'marks', root)
  const hint = html('p', 'hint', root)
  hint.hidden = true
  // The same through a frame: to ask the browser takes time.
  let hushed: boolean | undefined, narrow: boolean | undefined, clear: Box | undefined
  let parts = options.shown, lively = false // `lively`: the graph tells of the live work, and the owner wants to see it
  const still = matchMedia('(prefers-reduced-motion: reduce)'), calm = { get matches() { return hushed ?? (still.matches || parts?.motion === false) } }, dark = matchMedia('(prefers-color-scheme: dark)')
  const stop = new AbortController()

  let graph: Graph | undefined
  let goalCrews = new Set<string>(), goalLinks = new Set<string>()
  let net: Network = { nodes: [], edges: [], groups: [], services: [] }
  let alone = new Set<string>()
  let world: Space = space(net, 1)
  let withSpare = options.spare ?? false
  const spots = new Map<string, Point>(Object.entries(options.places?.spots ?? {}).map(([id, [x, y]]) => [id, { x, y }]))
  const dots = new Map<string, Dot>(), wires = new Map<string, Wire>(), names = new Map<string, Name>(), signs = new Map<string, Name>()
  let events: Play[] = []
  const handed = new Map<string, Handed>() // by its line, or by the circle it has come back to; between crews by its link, so a question and its answer are both there
  let loud = new Set<string>()
  let due = Infinity // when the next words, or the end of something, have to be drawn though nothing moves
  // Everything looks for its place only when something has changed. While circles only breathe, the live work is drawn where it stands.
  // `stirs`: something has changed. `looks`: the words and the helpers look for their places too; while the camera flies, not in every frame.
  let changed = true, stirs = true, looks = true, looked = 0
  let selected: string | undefined, hovered: string | undefined, focused: string | undefined
  let camera: Camera = { x: 0, y: 0, k: 1 }, aim: Camera | undefined
  // The camera keeps everything in sight, or the chosen crew, until the owner moves it himself.
  let stance: Stance = 'whole'
  // Whom the owner has put in his place: ids of Graph.places. The first one stops everybody, and from then on only those who are covered or have just come look for a place.
  const pins = new Set<string>()
  let told = '' // the places as the graph has given them last
  // `known`: the two are linked already. `set`: all that go with the hand, `many`: they are more than one crew. `homes`: where they stood, only to look also their bunches.
  let drag: { dot: Dot, over?: string, known?: boolean, many: boolean, set: { dot: Dot, dx: number, dy: number }[], homes: Map<string, Point> } | undefined
  let goals = new Set<string>() // the crews with which the one in the hand can be linked
  let bubble: { box: HTMLElement, line: string } | undefined
  let kind = options.grid ?? 'dots'
  let picked = new Set<string>() // the set of circles that the owner has outlined or gathered with Shift
  let tool = false // every drag over the empty place outlines
  let loop: { path: Point[], shape: Point[], caught: Set<string>, more: boolean } | undefined // `more`: adds to the set
  const fences = new Map<string, Fence>()
  const plans = new Map<string, Point>() // where the crews that are about to appear will stand
  let marked: { at: Point, stance: Stance } | undefined // `stance`: what to come back to when nothing has appeared there

  // ---------- colours and texts ----------

  const probe = html('i', 'probe', root)
  const dye = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  const palette = {} as Record<string, RGB>
  let font = 'sans-serif'

  // Only the browser knows what light-dark() and color-mix() come to, so it paints one pixel with each.
  function readColours(): void {
    const quiet = Array.from({ length: HUES }, (_, i) => [`hue-${i}`, `oklch(from var(--spare) l 0.095 ${i * 360 / HUES})`] as const)
    for (const [name, colour] of [...COLOURS.map(name => [name, `var(--${name})`] as const), ...quiet]) {
      probe.style.color = colour
      dye.clearRect(0, 0, 1, 1)
      dye.fillStyle = getComputedStyle(probe).color
      dye.fillRect(0, 0, 1, 1)
      const [r, g, b] = dye.getImageData(0, 0, 1, 1).data
      palette[name] = [r!, g!, b!]
    }
    font = getComputedStyle(root).fontFamily
    wake()
  }

  const colourOf = (crew: string): RGB => palette[`team-${names.get(crew)?.group.colour ?? 0}`]!
  const hueOf = ({ crew, colour }: Circle): RGB => crew ? colourOf(crew) : palette[`hue-${colour}`]!
  const face = (size: number, weight = 500) => `${weight} ${size}px ${font}`

  const widths = new Map<string, number>()
  function widthOf(text: string, style: string): number {
    if (lively) return wide(text, style)
    const key = style + text
    let width = widths.get(key)
    if (width === undefined) {
      if (widths.size > 4000) widths.clear()
      ctx.font = style
      widths.set(key, width = ctx.measureText(text).width)
    }
    return width
  }
  // The live words are many, and at every step of a zoom their size is another: each is measured once and scaled.
  const sizes = new Map<string, [whole: string, share: number]>()
  function wide(text: string, style: string): number {
    let known = sizes.get(style)
    if (!known) {
      if (sizes.size > 400) sizes.clear()
      sizes.set(style, known = [style.replace(/[\d.]+px/, '100px'), parseFloat(style.split(' ')[1]!) / 100])
    }
    const [whole, share] = known, key = whole + text
    let width = widths.get(key)
    if (width === undefined) {
      if (widths.size > 4000) widths.clear()
      ctx.font = whole
      widths.set(key, width = ctx.measureText(text).width)
    }
    return width * share
  }
  function cut(text: string, style: string, room: number): string {
    if (widthOf(text, style) <= room) return text
    let [low, high] = [0, text.length]
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (widthOf(`${text.slice(0, middle).trimEnd()}…`, style) <= room) low = middle
      else high = middle - 1
    }
    return `${text.slice(0, low).trimEnd()}…`
  }
  function wrap(text: string, style: string, room: number, most: number): string[] {
    const lines: string[] = []
    for (const word of text.split(/\s+/)) {
      const longer = lines.length ? `${lines.at(-1)} ${word}` : word
      if (lines.length && widthOf(longer, style) <= room) lines[lines.length - 1] = longer
      else lines.push(word)
    }
    return (lines.length > most ? [...lines.slice(0, most - 1), lines.slice(most - 1).join(' ')] : lines).map(line => cut(line, style, room))
  }

  function write(text: string, x: number, y: number, style: string, colour: RGB, alpha: number, ground = palette.ground!): void {
    ctx.font = style
    ctx.globalAlpha = alpha
    ctx.lineWidth = 4
    ctx.strokeStyle = css(ground, 0.75)
    ctx.strokeText(text, x, y)
    ctx.fillStyle = css(colour)
    ctx.fillText(text, x, y)
    ctx.globalAlpha = 1
  }

  function wordsOf({ member, source, duty, ai }: Circle): { title: string, words: string, whole?: string, more: string, colour: string } {
    if (ai) return { title: ai.name, words: ai.short || (ai.busy ? tr('Работает') : ''), more: ai.service ?? '', colour: 'ink-3' }
    if (source) return { title: source.name, words: source.words, whole: source.note ?? source.words, more: '', colour: source.state === 'error' ? 'failed' : source.state === 'late' ? 'waiting' : 'ink-3' }
    const now = Date.now(), state = duty && member!.state === 'idle' ? dutyLine(duty) : stateLine(member!, now)
    const busy = (member!.state === 'working' || member!.state === 'checking') && !state.startsWith(tr('Молчит'))
    return {
      title: member!.title, words: busy ? doingLine(member!) ?? state : state,
      whole: [state, doingLine(member!)].filter(Boolean).join('. '), more: member!.model?.startsWith(member!.agent ?? '') ? member!.model : [member!.model, member!.agent].filter(Boolean).join(' · '),
      colour: member!.state === 'you' || member!.state === 'failed' ? member!.state : 'ink-2',
    }
  }

  // ---------- camera ----------

  const onScreen = ({ x, y }: Point): Point => ({ x: x * camera.k + camera.x, y: y * camera.k + camera.y })
  const inWorld = ({ x, y }: Point): Point => ({ x: (x - camera.x) / camera.k, y: (y - camera.y) / camera.k })
  const seat = ({ body, from, grow, slide }: Dot): Point => onScreen(from ? { x: from.x + (body.x - from.x) * grow, y: from.y + (body.y - from.y) * grow }
    : slide ? { x: body.x + slide.x, y: body.y + slide.y } : body)
  // Circles shrink slower than the distances between them, so a far view still has something to look at.
  const sized = (dot: Dot, k = camera.k) => dot.body.r * k ** 0.7
  // a letter of a new size is drawn from nothing, so with many words the sizes go by steps
  const step = (size: number) => lively ? Math.round(size * 4) / 4 : size
  const titleSize = () => step(12.5 * between(camera.k ** 0.4, 0.95, 1.25))
  const nameSize = () => tiny() ? 15 : 18
  const margin = () => tiny() ? 12 : 20 // between the circles of an area and its line
  const nameRoom = () => tiny() ? 150 : 270

  const tiny = () => narrow ?? root.clientWidth < 640
  const wordy = () => parts!.words && !tiny()

  // Who has a label from so far: those that matter now are heard from the farthest.
  const speaks = ({ id, crew, member, source, ai }: Circle, k: number) => {
    if (lively && member && RANK[member.state] > 4) return { title: k > 0.45 || (loud.has(id) && k > 0.3), words: k > (loud.has(id) ? 0.3 : 0.45) }
    // Of one who has ended long ago the name of the work is enough when there are many.
    if (lively && member?.role === 'lead') return { title: k > (alone.has(crew!) && ['done', 'idle'].includes(member.state) ? 1.3 : 0.3), words: k > 0.85 }
    const [title, words] = source ? [0.7, 1] : member && RANK[member.state] > 4 ? [0.45, 0.62] : crew || ai?.outside ? [0.55, 0.85] : net.groups.length ? [1.7, 2] : [0.45, 1.4]
    return { title: k > title, words: k > words }
  }

  // The page around keeps its panels over the graph: the padding of the root says how much of it they cover.
  function open(): Box {
    if (clear) return clear
    const style = getComputedStyle(root)
    const [top, right, bottom, left] = [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].map(parseFloat) as [number, number, number, number]
    return { x: left, y: top, w: Math.max(80, root.clientWidth - left - right), h: Math.max(80, root.clientHeight - top - bottom) }
  }

  // Words may go a little over the padding of the page, but are never cut by its edge.
  const edges = ({ x, w }: Box, over: number) => ({ left: Math.max(3, x - over), right: Math.min(root.clientWidth - 3, x + w + over) })

  let shape = 1
  const reshaped = (from: number) => !pins.size && Math.abs(Math.log(root.clientWidth / root.clientHeight / from)) > 0.4
  // The page with the live work leaves the graph a wide and low place, and it is filled from edge to edge.
  const aspect = () => {
    const { w, h } = open(), beside = lively && tiny() ? 120 : 0 // on a phone the names take a third of the width
    return between((w - beside) / h, 0.42, lively ? 4 : 2.4)
  }
  const longer = (aspect: number) => lively && net.groups.length < 4 ? between(aspect / net.groups.length, 1, 2.4) : 1

  // What this crew stands on: the areas around it have a colour of their own.
  const groundOf = (crew: string | undefined): RGB => [...fences.values()].reduce((ground, { area, lit }) => crew !== undefined && area.crews.includes(crew) ? mix(ground, palette.area!, FILL * lit) : ground, palette.ground!)
  const fenced = (crew: string | undefined) => crew !== undefined && [...fences.values()].some(({ area }) => area.crews.includes(crew))

  // Everything that these circles and the names of their crews take on the screen, from the zero of the world.
  function extent(some: Dot[], k: number): Box {
    let [left, right, top, bottom] = [Infinity, -Infinity, Infinity, -Infinity]
    const add = (x: number, y: number, w: number, up: number, down: number) => {
      left = Math.min(left, x - w); right = Math.max(right, x + w); top = Math.min(top, y - up); bottom = Math.max(bottom, y + down)
    }
    // what an agent and its helpers say is longer than a name
    const side = lively && !tiny() ? between(open().w * 0.11, 60, 150) : 46
    const teams = new Map<string, Point[]>()
    for (const { node, body } of some) {
      const r = body.r * k ** 0.7 + 6, { title, words } = speaks(node, k)
      // there is always room for helpers, so nothing moves when they come
      const text = Math.max(words ? 28 : title ? 18 : 0, lively && node.member && parts!.helpers && !tiny() ? AWAY + 4 : 0)
      add(body.x * k, body.y * k, title ? r + side : r, r + text, r + text)
      if (fenced(node.crew)) add(body.x * k, body.y * k, (title ? r + 70 : r) + margin(), r + margin(), r + margin())
      if (node.crew) teams.set(node.crew, [...teams.get(node.crew) ?? [], body])
    }
    for (const [id, team] of teams) {
      const x = (Math.min(...team.map(p => p.x)) + Math.max(...team.map(p => p.x))) / 2 * k, y = Math.min(...team.map(p => p.y)) * k
      const tag = goalTag(id), w = Math.max(widthOf(names.get(id)?.group.name ?? '', face(nameSize(), 600)), tag ? widthOf(tag, tagFace()) : 0)
      add(x, y, Math.min(nameRoom(), w) / 2, 40 + 24 * k ** 0.7 + (fenced(id) ? margin() + 14 : 0) + (tag ? tagHeight() : 0), 0)
    }
    return { x: left, y: top, w: right - left, h: bottom - top }
  }

  function around(some: Dot[], most: number): Camera {
    const area = open()
    let [low, high] = [0.05, most]
    for (let i = 0; i < 16; i++) {
      const k = i ? (low + high) / 2 : most, { w, h } = extent(some, k)
      if (w <= area.w && h <= area.h) low = k
      else high = k
    }
    const { x, y, w, h } = extent(some, low)
    return { k: low, x: area.x + (area.w - w) / 2 - x, y: area.y + (area.h - h) / 2 - y }
  }

  const living = () => [...dots.values()].filter(dot => !dot.gone)
  const teamOf = (crew: string) => living().filter(({ node }) => node.crew === crew)

  // While everything still fits, a change in one crew does not move the picture.
  let seen = options.places?.seen
  function wholeView(all: Dot[]): Camera {
    const area = open(), camera = around(all, lively ? 4 : 2.5)
    // What the owner has placed stays under his eyes where he has left it, though a name may go over the edge.
    const room = pins.size ? 40 : 6
    if (seen && !world.bodies.every(({ free }) => free) && Object.entries(area).every(([side, size]) => size === seen!.area[side as keyof Box]) && camera.k < seen.camera.k * 1.2) {
      const { k, x, y } = seen.camera, box = extent(all, k)
      if (box.x + x > area.x - room && box.y + y > area.y - room && box.x + box.w + x < area.x + area.w + room && box.y + box.h + y < area.y + area.h + room) return seen.camera
    }
    seen = { area, camera }
    return camera
  }

  function target(): Camera | undefined {
    const all = living()
    if (!all.length) return undefined
    const whole = wholeView(all)
    const team = stance === 'chosen' ? teamOf(split(selected)[0] ?? '') : []
    if (!team.length || whole.k > (lively ? 0.6 : 0.85)) return whole
    return around(team, Math.max(whole.k, 1))
  }

  // Whatever the owner does, a part of the graph stays on the screen.
  function held(next: Camera): Camera {
    const all = living()
    if (!all.length) return next
    const box = extent(all, next.k), area = open(), room = 70
    return {
      k: next.k, x: between(next.x, area.x + room - box.x - box.w, area.x + area.w - room - box.x),
      y: between(next.y, area.y + room - box.y - box.h, area.y + area.h - room - box.y),
    }
  }

  function zoomAt(factor: number, { x, y }: Point, now = false): void {
    const from = aim ?? camera, least = between(around(living(), 4).k * 0.6, 0.08, 0.5), k = between(from.k * factor, Math.min(least, from.k), 5), by = k / from.k
    move({ k, x: x - (x - from.x) * by, y: y - (y - from.y) * by }, now)
  }

  function move(next: Camera, now = false): void {
    stance = 'own'
    if (marked) marked.stance = 'own'
    aim = held(next)
    if (now) camera = aim
    wake()
  }

  // ---------- what is drawn ----------

  // `lost`: they have to look for their place anew.
  function rebuild(first: boolean, lost?: (id: string) => boolean): void {
    const before = new Map([...dots].map(([id, { node, gone }]) => [id, gone ? undefined : node])), old = net
    net = network(graph!, { spare: withSpare })
    alone = loners(net)
    if (first) shape = root.clientWidth / root.clientHeight || 1
    const stood = new Map([...dots].map(([id, dot]) => [id, inWorld(seat(dot))]))
    const fresh = new Set(net.groups.map(({ id }) => id).filter(id => plans.has(id) && !old.groups.some(group => group.id === id)))
    // While a spare AI worked, its mates may have moved. Then it comes back to them and not to its old place.
    const near = (id: string) => {
      const spot = spots.get(id), node = net.nodes.find(node => node.id === id)
      if (first || !spot || !node || node.crew) return spot
      const mates = net.nodes.filter(mate => mate.id !== id && bunchOf(mate) === bunchOf(node)).flatMap(({ id }) => dots.get(id)?.body ?? [])
      return !mates.length || mates.some(({ x, y, r }) => Math.hypot(x - spot.x, y - spot.y) < r * 5) ? spot : undefined
    }
    const leads = new Set(net.groups.map(({ lead }) => lead)), rows = graph!.places, heard = rows ? JSON.stringify(rows) : told, news = heard !== told
    told = heard
    const kept = (id: string): Point | undefined => {
      const [x, y] = rows?.[id] ?? [], crew = split(id)[0]!, [left, top] = rows?.[crew] ?? []
      return left !== undefined && leads.has(id) ? { x: left, y: top! } : x === undefined ? undefined : net.groups.some(({ id }) => id === crew) ? left === undefined ? undefined : { x: x + left, y: y! + top! } : { x, y: y! }
    }
    // Another page may have placed something, or have let it go.
    let anew = (_: string) => false
    if (news && rows) {
      const gone = [...pins].filter(id => !rows[id])
      if (gone.length) anew = Object.keys(rows).length ? id => gone.includes(id) || gone.includes(split(id)[0]!) : () => true
      pins.clear()
      for (const [id, [, , hand]] of Object.entries(rows)) if (hand) pins.add(id)
    }
    if (lost) anew = lost
    const known = (id: string): Point | undefined => {
      const dot = dots.get(id), crew = split(id)[0]!
      if (dot?.body.held) return dot.body
      if (fresh.has(crew)) return leads.has(id) ? plans.get(crew) : undefined
      return anew(id) ? undefined : (news || !dot ? kept(id) : undefined) ?? dot?.body ?? near(id)
    }
    if (news && drag) for (const id of drag.homes.keys()) { const home = kept(id); if (home) drag.homes.set(id, home) }
    const every = net.nodes.every(({ id }) => anew(id)), free = first || every ? aspect() : world.aspect, next = space(net, free, known, longer(free))
    if (every) { shape = root.clientWidth / root.clientHeight || 1; seen = undefined }
    for (const crew of fresh) pins.add(crew)
    const placed = pins.size > 0 || (lost !== undefined && !every)
    let stirred = every
    if (first && options.places?.shape && (reshaped(options.places.shape) || (lively && !options.places.wide))) next.heat = Math.max(next.heat, 0.6)
    // the camera that was over this picture will do
    else if (first && !next.heat) for (const body of next.bodies) body.free = false
    if (placed) {
      const came = new Set(net.nodes.filter(({ id, crew }) => !known(id) || fresh.has(crew ?? '')).map(({ id }) => id))
      const back = net.nodes.map(({ id }) => id).filter(id => !first && !before.get(id) && !pins.has(id) && !leads.has(id))
      join(next, came, new Set([...came, ...back]))
      stirred = came.size + back.length > 0 || news
    } else if (every && !first) settle(next)
    else if (!first) {
      // New crews and links are news for everybody, new people only for their own bunch.
      const whole = ({ groups, edges }: Network) => [...groups, ...edges.filter(({ kind }) => kind === 'link')].map(({ id }) => id).sort().join()
      const people = ({ nodes }: Network, crew: string) => nodes.filter(node => node.crew === crew).map(({ id }) => id).join()
      const all = whole(net) !== whole(old)
      const stirred = new Set(net.nodes.filter(({ id, crew }) => all || !known(id) || (crew && people(net, crew) !== people(old, crew))).map(bunchOf))
      const moving = new Set(world.heat ? world.bodies.filter(({ free }) => free).map(({ id }) => id) : [])
      next.bodies.forEach((body, i) => { body.free = moving.has(body.id) || stirred.has(bunchOf(net.nodes[i]!)) })
      // whoever comes back to his place may find it taken
      const back = net.nodes.some(({ id }) => !before.get(id))
      next.heat = Math.max(world.heat, all ? 0.4 : stirred.size || back ? 0.3 : 0)
      // A session of the owner comes and goes all the time, and the crews stand still for it.
      if (!moving.size && !all && net.nodes.every(({ id, ai }) => known(id) || ai?.outside)) next.bodies.forEach((body, i) => { if (net.nodes[i]!.crew) { body.free = false; body.fixed = true } })
    }
    world = next
    for (const crew of fresh) stand(crew, plans.get(crew)!)

    for (const [id, dot] of dots) if (!world.bodies.some(body => body.id === id)) dot.gone = true
    for (const [known, bunches] of [[names, net.groups], [signs, net.services.filter(({ name }) => name)]] as const) {
      known.forEach((_, id) => { if (!bunches.some(group => group.id === id)) known.delete(id) })
      for (const group of bunches) {
        const name = known.get(group.id)
        if (name) name.group = group
        else known.set(group.id, { group, box: { x: 0, y: 0, w: 0, h: 0 }, dx: 0, dy: 0, lit: known === names ? 1 : 0, shown: 1, room: 1, placed: false })
      }
    }
    world.bodies.forEach((body, i) => {
      const node = net.nodes[i]!, dot = dots.get(body.id)
      if (dot) {
        if (dot.body.held) body.held = true
        Object.assign(dot, { node, body })
        delete dot.gone
      } else dots.set(body.id, { node, body, grow: calm.matches ? 1 : 0, lit: 1, title: 0, words: 0, tone: toneOf(node), wait: 0, moons: new Map(), ends: new Map(), spin: 0 })
    })
    for (const [id, wire] of wires) if (!net.edges.some(line => line.id === id)) wire.gone = true
    for (const line of net.edges) {
      const ends = { a: dots.get(line.a)!, b: dots.get(line.b)! }, wire = wires.get(line.id)
      if (wire) { Object.assign(wire, { line, ...ends }); delete wire.gone }
      else {
        wires.set(line.id, { line, ...ends, grow: calm.matches ? 1 : 0, lit: 1 })
        if (line.links && !first && !calm.matches && !document.hidden) greet(ends.a, ends.b)
      }
    }

    if (first && !calm.matches && world.heat === 1) blossom()
    else if (first) for (const dot of [...dots.values(), ...wires.values()]) dot.grow = 1
    if ((first || calm.matches) && world.heat) {
      settle(world)
      arrive()
    }
    if (!first && !calm.matches && !document.hidden) celebrate(before)
    drawMarks()
    if (bubble && !wires.get(bubble.line)?.line.links) closeBubble()
    if (drag?.dot.gone) drop()
    if (!first && !fresh.size && stirred) glide(stood)
    if (fresh.size) placedNow(fresh)
    keep([...picked].filter(id => net.nodes.some(node => node.id === id)))
    fence()
    if (fresh.size && !first) {
      glide(stood)
      show(living().filter(({ node }) => fresh.has(node.crew ?? '')))
    }
  }

  // Of those whom the owner has placed: a crew stands as it is, but in the one whose circle he has just moved the others may step aside.
  const firm = (id: string, busy?: string) => { const { crew } = net.nodes.find(node => node.id === id)!, lead = net.groups.find(({ id }) => id === crew)?.lead; return pins.has(id) || (crew !== undefined && pins.has(crew) && (crew !== busy || id === lead)) }

  // Puts the middle of a crew there, and the others make room.
  function stand(crew: string, { x, y }: Point): void {
    const team = world.bodies.filter(({ id }) => split(id)[0] === crew)
    carry(team, { x: x - team.reduce((sum, body) => sum + body.x, 0) / team.length, y: y - team.reduce((sum, body) => sum + body.y, 0) / team.length })
    makeWay(world, new Set(team.map(({ id }) => id)), id => firm(id), true)
    pins.add(crew)
    plans.delete(crew)
    marked = undefined
  }

  // The place of a crew is that of its lead, and its people are kept by how far they are from him: they come and go, and the crew stays.
  function placedNow(ids: Set<string>): void {
    const spots: Placed = { placed: {}, stood: {} }, at = new Map(world.bodies.map(body => [body.id, body]))
    for (const { id, crew } of net.nodes) {
      const { x, y } = at.get(id)!, lead = net.groups.find(group => group.id === crew)?.lead, key = lead === id ? crew! : id, from = lead === undefined || lead === id ? { x: 0, y: 0 } : at.get(lead)!
      if (ids.has(key)) spots.placed[key] = [x - from.x, y - from.y]
      else if (!pins.has(key)) spots.stood[key] = [x - from.x, y - from.y]
    }
    options.onPlaced?.(spots)
  }

  // The hand has let go of them, and here they stay.
  function put({ set, many }: NonNullable<typeof drag>): void {
    const moved = new Set(set.map(({ dot }) => dot.node.id)), crews = new Set(set.flatMap(({ dot }) => dot.node.crew ?? [])), [first] = crews
    const whole = many || net.groups.some(({ lead }) => moved.has(lead!)), ids = new Set([...crews, ...[...moved].filter(id => !whole || !crewOf(id))])
    const stood = new Map(living().map(dot => [dot.node.id, inWorld(seat(dot))]))
    for (const id of ids) pins.add(id)
    makeWay(world, moved, id => firm(id, whole ? undefined : first), whole)
    if (stance === 'chosen') stance = 'own'
    glide(stood)
    placedNow(ids)
  }

  // Everything finds its new place at once and is brought there smoothly from where it was seen.
  function glide(stood: Map<string, Point>): void {
    settle(world)
    if (!calm.matches) for (const [id, { x, y }] of stood) {
      const dot = dots.get(id)
      if (dot && !dot.gone && Math.hypot(x - dot.body.x, y - dot.body.y) > 1) dot.slide = { x: x - dot.body.x, y: y - dot.body.y }
    }
    arrive()
    wake()
  }

  function fence(list = [...fences.values()].map(({ area }) => area)): void {
    for (const id of fences.keys()) if (!list.some(area => area.id === id)) fences.delete(id)
    for (const area of list) {
      const known = fences.get(area.id)
      if (known) known.area = area
      else fences.set(area.id, { area, loops: [], key: '', signs: [], lit: 0 })
    }
  }

  function arrive(): void {
    // Who is away now comes back to where he stood among his own, wherever they are by then.
    for (const { id: crew, lead } of net.groups) {
      const was = spots.get(lead ?? ''), now = dots.get(lead ?? '')?.body
      if (was && now) for (const [id, { x, y }] of spots) if (split(id)[0] === crew) spots.set(id, { x: x + now.x - was.x, y: y + now.y - was.y })
    }
    for (const { id, x, y } of world.bodies) spots.set(id, { x, y })
    remember()
  }
  const remember = () => options.onPlaces?.({ shape, ...(lively && { wide: true }), spots: Object.fromEntries(world.bodies.map(({ id, x, y }) => [id, [Math.round(x), Math.round(y)]])), ...(stance === 'whole' && seen && { seen }) })
  addEventListener('pagehide', () => { if (graph) remember() }, { signal: stop.signal })

  // Two crews have just been linked.
  function greet(a: Dot, b: Dot): void {
    const colour = (dot: Dot) => () => mix(hueOf(dot.node), palette.ink!, 0.2)
    events.push({ kind: 'pass', from: a, to: b, colour: colour(a) }, { kind: 'pass', from: b, to: a, colour: colour(b) }, ...[a, b].map((dot): Play => ({ kind: 'ring', from: dot, to: dot, colour: colour(dot) })))
  }

  // At the first look every bunch comes out of its hub, one after another.
  function blossom(): void {
    const order = [...net.groups, ...net.services]
    for (const dot of dots.values()) {
      const nth = order.findIndex(({ id }) => id === bunchOf(dot.node)), hub = order[nth]!.lead!
      dot.from = dots.get(hub)!.body
      dot.wait = nth / order.length * 500 + (hub === dot.node.id ? 0 : 160)
    }
  }

  // A spare AI that has got a job flies to its place in the crew, and back when it is free again.
  function celebrate(before: Map<string, Circle | undefined>): void {
    const taken = (nodes: Iterable<Circle | undefined>, ai: string) => {
      for (const node of nodes) if (node?.member?.by === ai) return node.id
      return undefined
    }
    for (const [id, dot] of dots) {
      const was = before.get(id), ai = dot.node.ai?.id, member = dot.node.member
      if (ai && dot.gone && was) {
        const to = dots.get(taken(net.nodes, ai) ?? '')
        if (to) { dot.grow = 0; events.push({ kind: 'fly', from: dot, to, colour: () => hueOf(to.node), left: { ...dot.body } }) }
      }
      if (ai && !dot.gone && !was) {
        const from = dots.get(taken(before.values(), ai) ?? '')
        if (from) { dot.wait = Infinity; events.push({ kind: 'fly', from, to: dot, colour: () => hueOf(dot.node) }) }
      }
      if (member?.state === 'done' && was?.member && ['working', 'checking'].includes(was.member.state)) events.push({ kind: 'ring', from: dot, to: dot, colour: () => hueOf(dot.node) })
    }
  }

  function play(list: Change[]): void {
    if (lively && parts!.passes) list = list.filter(change => !(change.kind === 'pass' ? hand(change) : change.kind === 'link' && speak(change.link)))
    if (calm.matches || document.hidden) return
    for (const change of list) {
      if (change.kind === 'pass') {
        const crew = graph!.crews.find(({ id }) => id === change.crew)!
        const [from, to] = trace(crew, change.from, change.to)?.map(id => dots.get(`${crew.id}/${id}`)) ?? []
        if (from && to) events.push({ kind: from === to ? 'ring' : 'pass', from, to, colour: () => change.back ? palette.failed! : mix(colourOf(crew.id), palette.ink!, 0.2) })
      }
      if (change.kind === 'link') {
        const [from, to] = endsOf(change.link)
        if (from && to) events.push({ kind: 'pass', from, to, colour: () => mix(hueOf(from.node), palette.ink!, 0.2) })
      }
    }
  }

  // Says whether its words are known; without them only a spark goes along the line.
  function hand({ crew: id, from, to, back }: Change & { kind: 'pass' }): boolean {
    const crew = graph!.crews.find(crew => crew.id === id)!, pass = crew.edges.find(edge => edge.from === from && edge.to === to && (edge.kind === 'back') === Boolean(back))?.last
    const [a, b] = trace(crew, from, to)?.map(member => dots.get(`${id}/${member}`)) ?? []
    if (!pass || !a || !b) return false
    sendOut([`${a.node.id}|${b.node.id}`, `${b.node.id}|${a.node.id}`].find(line => wires.has(line)) ?? a.node.id, { crew: id, from, to, a, b, text: pass.text, ...(back && { back }) })
    return true
  }

  // The same between two crews: what one has told the other goes from its lead to theirs.
  function speak(id: string): boolean {
    const { from, to, last } = graph!.links.find(link => link.id === id)!, [a, b] = endsOf(id)
    if (!last || !a || !b) return false
    sendOut(id, { crew: from, from, to, a, b, text: last.text, said: { link: id, id: last.id } })
    return true
  }
  function endsOf(id: string): (Dot | undefined)[] {
    const link = graph!.links.find(link => link.id === id)!
    return [link.from, link.to].map(crew => dots.get(net.groups.find(({ id }) => id === crew)?.lead ?? ''))
  }

  function sendOut(key: string, what: Omit<Handed, 'start' | 'ride'>): void {
    const { a, b } = what, now = performance.now(), riding = [...handed].filter(([line, { ride, start }]) => line !== key && ride && now - start < RIDE).length
    const ride = a !== b && riding < 6 && !calm.matches && !document.hidden, one: Handed = { ...what, start: now + (ride ? riding * APART : 0), ride }
    handed.set(key, one)
    if (a === b && !calm.matches) a.hit = { at: now, colour: passColour(one), power: 1 }
  }

  const toneOf = (node: Circle): RGB => mix(palette.ground!, hueOf(node), node.source ? (['off', 'locked'].includes(node.source.state) ? 0.28 : 0.8) : node.member ? rests(node.member) ? 0.75 : options.past && node.member.state === 'done' ? 0.45 : VIVID[node.member.state] : net.groups.length ? 0.75 : 1)

  // ---------- frames ----------

  let frameId = 0, timer = 0, last = 0, moving = false, inSight = true
  let gliding = false // only lights move: the next frame is wanted, but nobody has to look for a place

  // Something is about to change, so nobody may take the picture for a still one until the next frame.
  function wake(): void {
    delete root.dataset.still
    changed = true
    request()
  }

  function request(): void {
    clearTimeout(timer)
    timer = 0
    if (!frameId && inSight && !document.hidden) frameId = requestAnimationFrame(frame)
  }

  // Goes to the wanted value and remembers that something still moves.
  function ease(from: number, to: number, dt: number, tau: number): number {
    if (from === to || calm.matches || Math.abs(to - from) < 0.004) return to
    moving = true
    return to + (from - to) * Math.exp(-dt / tau)
  }

  let owed = 0
  function frame(now: number): void {
    frameId = 0
    const dt = Math.min(50, now - last || 16)
    last = now
    moving = gliding = false
    narrow = tiny()
    clear = open()

    if (drag && readonly) world.heat = Math.max(world.heat, 0.3)
    if (world.heat) {
      if (calm.matches && !drag) settle(world)
      else for (owed += dt; owed >= 16 && world.heat; owed -= 16) tick(world)
      if (world.heat) moving = true
      else arrive()
    }

    if (stance !== 'own' && !drag) aim = target()
    if (aim && !drag) {
      const tau = stance === 'own' ? 55 : 130, k = ease(camera.k * 100, aim.k * 100, dt, tau) / 100
      camera = { k, x: near(camera.x, aim.x, dt, tau), y: near(camera.y, aim.y, dt, tau) }
      if (k === aim.k && camera.x === aim.x && camera.y === aim.y) aim = undefined
    }

    const mine = readonly || drag?.dot.node.source ? undefined : drag?.dot.node.crew
    goals = new Set(drag && gives() ? names.keys() : mine === undefined || drag!.many ? [] : [...names.keys()].filter(id => id !== mine && !linked(mine, id)))
    const bright = brightness()
    for (const [id, dot] of dots) {
      if (dot.wait > 0) { dot.wait -= dt; moving = true } else dot.grow = ease(dot.grow, dot.gone ? 0 : 1, dt, dot.gone ? 90 : 190)
      if (dot.grow === 1) delete dot.from
      if (dot.slide) {
        const [x, y] = [near(dot.slide.x, 0, dt, 140), near(dot.slide.y, 0, dt, 140)]
        if (x || y) dot.slide = { x, y }
        else delete dot.slide
      }
      if (dot.gone && dot.grow < 0.01 && !events.some(({ from }) => from === dot)) { dots.delete(id); continue }
      dot.lit = ease(dot.lit, bright.dot(dot), dt, 55)
      if (spins(dot)) dot.orbit = dot.node.member?.state === 'checking' ? 'checking' : 'working'
      const spin = spins(dot) ? 1 : 0
      dot.spin = calm.matches || Math.abs(dot.spin - spin) < 0.01 ? spin : spin + (dot.spin - spin) * Math.exp(-dt / 150)
      if (dot.spin !== spin) gliding = true
      const tone = toneOf(dot.node)
      dot.tone = [0, 1, 2].map(i => near(dot.tone[i]!, tone[i]!, dt, 120)) as RGB
    }
    for (const [id, wire] of wires) {
      wire.grow = ease(wire.grow, wire.gone ? 0 : 1, dt, wire.gone ? 80 : 260)
      wire.lit = ease(wire.lit, isSeen(wire.line) ? bright.wire(wire) : 0, dt, 55)
      if (wire.gone && wire.grow < 0.01) wires.delete(id)
    }
    for (const [id, name] of names) name.lit = ease(name.lit, bright.name(id), dt, 55)
    for (const fence of fences.values()) fence.lit = ease(fence.lit, Math.max(0.3, ...fence.area.crews.filter(id => names.has(id)).map(bright.name)), dt, 90)
    for (const [id, name] of signs) name.lit = ease(name.lit, camera.k > (net.groups.length && !name.group.outside ? 1.7 : 0.65) ? bright.name(id) : 0, dt, 90)

    hushed = undefined
    hushed = calm.matches
    const flies = lively && aim !== undefined && !drag
    stirs = changed || !lively || now >= due - 1
    looks = stirs && !(flies && now - looked < 45)
    if (stirs && !looks) moving = true
    draw(now, flies ? Math.min(60, now - looked) : dt)
    follow()
    hushed = narrow = clear = undefined
    if (moving) return wake()
    if (gliding) return request()
    root.dataset.still = 'true'
    const alive = !calm.matches && living().some(dot => dot.lit > 0.01 && ((spins(dot) && !stuck(dot)) || dot.node.member?.state === 'you' || [...dot.moons.values()].some(({ helper }) => helper?.state === 'working' && !helper.mute)))
    // a little less than two refreshes of the screen
    if ((alive || due < Infinity) && !timer && !frameId) timer = window.setTimeout(request, alive ? 25 : Math.max(25, due - now))
  }

  // As ease, for screen points and colours: half a unit is not seen.
  function near(from: number, to: number, dt: number, tau: number): number {
    if (Math.abs(to - from) < 0.3 || calm.matches) return to
    moving = true
    return to + (from - to) * Math.exp(-dt / tau)
  }

  // The order of replacement is seen only at the one who is asked about, or it looks like links between crews.
  const isSeen = ({ kind, a, b }: Line) => kind !== 'relay' || !net.groups.length || [a, b].includes(hostOf(hovered ?? selected) ?? '')

  // When the camera is at the chosen crew, the others may come under the blocks of the page. Whoever would be cut by them is not seen at all.
  function hidden(): (id: string | undefined, box: Box) => boolean {
    const chosen = split(selected)[0], area = open(), room = 8
    if (!lively || stance !== 'chosen' || drag) return () => false
    return (crew, { x, y, w, h }) => crew !== chosen && (x < area.x - room || y < area.y - room || x + w > area.x + area.w + room || y + h > area.y + area.h + room)
  }

  function brightness() {
    const bright = attention(), covered = hidden(), away = (dot: Dot, { node, body } = dot) => ![hovered, focused].includes(node.id) && covered(node.crew, boxOf(dot, onScreen(body)))
    return {
      dot: (dot: Dot) => away(dot) ? 0 : bright.dot(dot),
      wire: (wire: Wire) => away(wire.a) || away(wire.b) ? 0 : bright.wire(wire),
      name: (id: string) => covered(id, names.get(id)?.box ?? { x: 0, y: 0, w: 0, h: 0 }) ? 0 : bright.name(id),
    }
  }

  // Around what is under the pointer everything stays bright, the rest goes to the background.
  function attention() {
    const set = new Set([...dots.keys()].filter(gathered))
    if ((loop || set.size) && (!drag || drag.many)) {
      const crews = new Set([...set].map(id => dots.get(id)?.node.crew)), quiet = 0.5
      return {
        dot: ({ node }: Dot) => set.has(node.id) || node.id === hovered ? 1 : quiet,
        wire: ({ line, a, b }: Wire) => (set.has(a.node.id) && set.has(b.node.id)) || line.id === hovered ? 1 : quiet,
        name: (id: string) => crews.has(id) || id === hovered ? 1 : quiet,
      }
    }
    const id = drag?.dot.body.id ?? hostOf(hovered) ?? '', node = dots.get(id)?.node, line = wires.get(id)?.line
    const chosen = split(selected)[0]
    const rest = chosen !== undefined && names.has(chosen) ? 0.45 : 1
    if (!node && !line && !names.has(id)) return {
      dot: ({ node }: Dot) => rest === 1 || node.crew === chosen ? 1 : rest,
      wire: ({ a, b }: Wire) => rest === 1 || a.node.crew === chosen || b.node.crew === chosen ? 1 : rest,
      name: (id: string) => rest === 1 || id === chosen ? 1 : rest,
    }
    const over = split(drag?.over)[0], own = node && bunchOf(node)
    const crews = new Set(line ? [line.a, line.b].map(end => split(end)[0]) : drag ? [own, ...over ? [over] : goals] : [id])
    const close = new Set([id])
    for (const { a, b, kind } of net.edges) {
      if (drag && kind === 'relay') continue
      if (a === id) close.add(b)
      if (b === id) close.add(a)
    }
    return {
      dot: ({ node }: Dot) => close.has(node.id) || crews.has(node.crew) ? 1 : 0.22,
      wire: ({ line, a, b }: Wire) => [line.id, a.node.id, b.node.id, a.node.crew, b.node.crew].includes(id) || (a.node.crew === b.node.crew && crews.has(a.node.crew)) ? 1 : 0.2,
      name: (name: string) => name === own ? drag ? 0 : 1 : crews.has(name) ? 1 : 0.3,
    }
  }

  // ---------- drawing ----------

  function draw(now: number, dt: number): void {
    if (looks) {
      changed = false
      due = Infinity
      looked = now
    }
    const ratio = window.devicePixelRatio || 1, w = root.clientWidth, h = root.clientHeight
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio)
      canvas.height = Math.round(h * ratio)
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    ctx.clearRect(0, 0, w, h)
    ctx.lineCap = ctx.lineJoin = 'round'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    placeNames(dt)
    drawFences(dt)
    if (kind !== 'none') drawGrid(kind, w, h, ratio)
    for (const kinds of [['relay'], ['team', 'source', 'kin'], ['link']]) for (const wire of wires.values()) if (kinds.includes(wire.line.kind)) drawWire(wire, now)
    if (drag?.over && !drag.known) drawPromise(now)
    events = events.filter(event => event.kind === 'ring' || drawEvent(event, now))
    // the brighter, the later: what is under the pointer lies over the faded
    const order = [...dots.values()].sort((a, b) => Number(a === drag?.dot) - Number(b === drag?.dot) || a.lit - b.lit)
    if (lively) for (const pass of handed.values()) drawPass(pass, now)
    for (const dot of order) drawDot(dot, now)
    if (lively) drawMoons(now, dt)
    events = events.filter(event => event.kind !== 'ring' || drawEvent(event, now))
    if (lively && looks) placePlaques(now, dt)
    drawLabels(now, dt)
    drawNames()
    if (lively && (tiny() || camera.k < CLOSE)) for (const dot of dots.values()) drawBadge(dot)
    if (lively) drawPlaques(now)
    if (marked) drawMark(marked.at)
    if (loop) drawLoop(loop)
  }

  // One piece of the grid, five steps wide, with the stronger dot in its middle.
  const tiles = new Map<string, HTMLCanvasElement>()
  function tileOf(size: number, ratio: number): HTMLCanvasElement {
    const key = [size, ratio, palette.grid].join()
    let tile = tiles.get(key)
    if (tile) return tile
    if (tiles.size > 40) tiles.clear()
    tile = document.createElement('canvas')
    tile.width = tile.height = size
    const pen = tile.getContext('2d')!
    pen.fillStyle = css(palette.grid!)
    for (let i = 0; i < 25; i++) {
      pen.beginPath()
      pen.arc((i % 5 + 0.5) * size / 5, (Math.floor(i / 5) + 0.5) * size / 5, (i === 12 ? 1.8 : 1.15) * ratio, 0, 2 * Math.PI)
      pen.fill()
    }
    tiles.set(key, tile)
    return tile
  }

  function drawGrid(kind: Grid, w: number, h: number, ratio: number): void {
    for (const { step, share } of levels(camera.k)) {
      if (kind === 'dots') {
        const wide = step * 5, tile = tileOf(Math.round(wide * ratio), ratio), pattern = ctx.createPattern(tile, 'repeat')!, scale = wide / tile.width
        pattern.setTransform(new DOMMatrix([scale, 0, 0, scale, camera.x % wide - wide / 2, camera.y % wide - wide / 2]))
        ctx.globalAlpha = share
        ctx.fillStyle = pattern
        ctx.fillRect(0, 0, w, h)
        continue
      }
      ctx.fillStyle = css(palette.grid!)
      const through = (from: number, size: number, strong: boolean, draw: (at: number) => void) => {
        for (let i = Math.ceil(-from / step); i * step + from < size; i++) if ((i % 5 === 0) === strong) draw(Math.round((i * step + from) * ratio) / ratio)
      }
      for (const strong of [false, true]) {
        ctx.beginPath()
        through(camera.x, w, strong, x => ctx.rect(x, 0, 1, h))
        through(camera.y, h, strong, y => ctx.rect(0, y, w, 1))
        ctx.globalAlpha = share * (strong ? 0.6 : 0.3)
        ctx.fill()
      }
    }
    ctx.globalAlpha = 1
  }

  // The line goes through the middles of its pieces, so it has no corners.
  function trail(points: Point[]): void {
    points.forEach((point, i) => {
      const next = points[(i + 1) % points.length]!, x = (point.x + next.x) / 2, y = (point.y + next.y) / 2
      if (i) ctx.quadraticCurveTo(point.x, point.y, x, y)
      else ctx.moveTo(x, y)
    })
    const [first, second] = points
    if (second) ctx.quadraticCurveTo(first!.x, first!.y, (first!.x + second.x) / 2, (first!.y + second.y) / 2)
  }

  // What a crew takes on the screen, from the zero of the world: its circles, its name and as much of the words as is seen.
  const corners = ({ x, y, w, h }: Box): Point[] => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]
  const saidBox = (dot: Dot): Box | undefined => {
    const { x, y } = seat(dot), { off, said } = dot
    return off && said && { ...said.box, x: x + off.x - said.box.w / 2, y: y + off.y }
  }
  function placeOf(crew: string): Point[] {
    const points = teamOf(crew).flatMap(dot => {
      const { x, y } = seat(dot), r = sized(dot), { title } = dot, words = saidBox(dot)
      const around = Array.from({ length: 8 }, (_, i) => ({ x: x + r * Math.cos(i * Math.PI / 4), y: y + r * Math.sin(i * Math.PI / 4) }))
      return words ? [...around, ...corners(words).map(corner => ({ x: x + (corner.x - x) * title, y: y + (corner.y - y) * title }))] : around
    })
    const { box, placed } = names.get(crew)!
    return hull([...points, ...placed ? corners(box) : []].map(({ x, y }) => ({ x: x - camera.x, y: y - camera.y })))
  }

  // What an outline never leaves out.
  function coreOf(crew: string): Shape[] {
    const { box: { x, y, w, h }, placed } = names.get(crew)!, away = ({ x, y }: Point): Point => ({ x: x - camera.x, y: y - camera.y })
    const words = teamOf(crew).flatMap(dot => { const box = saidBox(dot); return box && dot.title > 0.5 ? [box] : [] })
    return [...teamOf(crew).map(dot => ({ points: [away(seat(dot))], r: sized(dot) })), ...placed ? [{ points: [away({ x: x + h / 2, y: y + h / 2 }), away({ x: x + w - h / 2, y: y + h / 2 })], r: h / 3 }] : [],
      ...words.map(box => ({ points: corners(box).map(away), r: -3 }))]
  }

  // Where a stranger stands, and not what is said beside him.
  const standing = (crew: string): Point[] => {
    const { box: { x, y, w, h } } = names.get(crew)!
    return [...teamOf(crew).map(seat), { x: x + w * 0.25, y: y + h / 2 }, { x: x + w * 0.75, y: y + h / 2 }].map(({ x, y }) => ({ x: x - camera.x, y: y - camera.y }))
  }

  function drawFences(dt: number): void {
    if (!fences.size) return
    const crews = [...names.keys()].filter(id => teamOf(id).length), places = new Map(crews.map(id => [id, placeOf(id)]))
    // A spare one at the edge pushes the line a little. Farther in it changes nothing: the area is about crews, and lies under it.
    const free = living().filter(({ node }) => !node.crew).map((dot): Shape => { const { x, y } = seat(dot); return { points: [{ x: x - camera.x, y: y - camera.y }], r: sized(dot) } })
    const key = JSON.stringify([...places, ...free], (_, value) => typeof value === 'number' ? Math.round(value * 4) : value)
    const taken: Box[] = [], before: Area[] = []
    for (const fence of fences.values()) {
      const { area, lit } = fence, own = crews.filter(id => area.crews.includes(id)), size = nameSize() * 0.72, style = face(size, 600)
      // an outline around an outline
      const room = margin() + 9 * before.filter(({ crews }) => crews.some(id => own.includes(id))).length
      before.push(area)
      if (fence.key !== `${own}${room}${key}`) {
        fence.key = `${own}${room}${key}`
        const alien = crews.filter(id => !own.includes(id)), shapes = (ids: string[]) => ids.map((id): Shape => ({ points: places.get(id)!, r: 0 }))
        const figure = cloth(own.map(id => places.get(id)!), alien.flatMap(standing), shapes(alien), room), edge = free.filter(({ points: [at] }) => !figure.some(({ points }) => within(at!, points)))
        fence.loops = own.length ? hug(figure, [...shapes(alien), ...edge], room, own.flatMap(coreOf)) : []
      }
      ctx.save()
      ctx.translate(camera.x, camera.y)
      ctx.beginPath()
      for (const points of fence.loops) trail(points)
      ctx.fillStyle = css(palette.area!, FILL * lit)
      ctx.fill('evenodd')
      ctx.lineWidth = 1.2
      ctx.strokeStyle = css(palette.area!, 0.8 * lit)
      ctx.stroke()
      ctx.restore()
      const text = cut(area.name, style, nameRoom()), w = widthOf(text, style), h = size * 1.35
      fence.signs = fence.loops.filter(line => placeIn(line) > w * h).map((line, nth) => {
        const sign = placeSign(line, fence.signs[nth], w, h, taken, dt), { x, y } = shifted(sign)
        write(text, x + w / 2, y + h * 0.76, style, palette['ink-2']!, lit)
        return sign
      })
    }
  }

  const shifted = (box: Box): Box => ({ ...box, x: box.x + camera.x, y: box.y + camera.y })

  // The name of an area stands outside at its line, the higher the better, where it covers nobody.
  function placeSign(line: Point[], old: Sign | undefined, w: number, h: number, taken: Box[], dt: number): Sign {
    const area = open(), top = Math.min(...line.map(({ y }) => y))
    const words = living().flatMap(({ body, off, said, title }) => {
      const { x, y } = onScreen(body)
      return off && said && title > 0.1 ? { ...said.box, x: x + off.x - said.box.w / 2, y: y + off.y } : []
    })
    const busy = [...[...names.values()].map(({ box }) => box), ...taken, ...words, ...living().map(dot => boxOf(dot))]
    let best = { price: Infinity, x: 0, y: 0, w, h }
    line.forEach((point, i) => {
      if (i % 2) return
      const next = line[(i + 3) % line.length]!, last = line.at(i - 3)!, d = Math.hypot(next.x - last.x, next.y - last.y) || 1
      const [nx, ny] = [-(next.y - last.y) / d, (next.x - last.x) / d], far = Math.abs(nx) * w / 2 + Math.abs(ny) * h / 2 + 4
      const spot = { x: point.x + nx * far - w / 2, y: point.y + ny * far - h / 2, w, h }, box = shifted(spot)
      let price = (spot.y - top) * 0.4 + Math.abs(nx) * 30 - (old && Math.hypot(spot.x - old.x, spot.y - old.y) < 30 ? 30 : 0)
      for (const other of busy) if (meet(box, other)) price += 400
      if (line.some(other => inside(spot, other))) price += 150
      const out = Math.max(0, area.x - box.x, box.x + w - area.x - area.w, area.y - box.y, box.y + h - area.y - area.h)
      if (out) price += 300 + out * 5
      if (price < best.price) best = { price, ...spot }
    })
    const slides = old && Math.hypot(best.x - old.x, best.y - old.y) < 60
    const sign = { x: slides ? near(old.x, best.x, dt, 90) : best.x, y: slides ? near(old.y, best.y, dt, 90) : best.y, w, h }
    taken.push(shifted(sign))
    return sign
  }

  // The size of the lead who will stand there.
  function drawMark(at: Point): void {
    const { x, y } = onScreen(at), r = 24 * camera.k ** 0.7, arm = Math.max(4, r * 0.24)
    ctx.strokeStyle = css(palette['ink-2']!)
    ctx.lineWidth = 1.6
    ctx.setLineDash([4, 5])
    circle(x, y, r)
    ctx.stroke()
    ctx.setLineDash([])
    ctx.beginPath()
    ctx.moveTo(x - arm, y)
    ctx.lineTo(x + arm, y)
    ctx.moveTo(x, y - arm)
    ctx.lineTo(x, y + arm)
    ctx.stroke()
  }

  function drawLoop({ path, shape }: { path: Point[], shape: Point[] }): void {
    ctx.beginPath()
    for (const { x, y } of shape) ctx.lineTo(x, y)
    ctx.closePath()
    ctx.fillStyle = css(palette.ink!, 0.05)
    ctx.fill()
    ctx.lineWidth = 1.2
    if (shape === path) {
      // the part that the hand has not drawn
      ctx.beginPath()
      ctx.moveTo(path.at(-1)!.x, path.at(-1)!.y)
      ctx.lineTo(path[0]!.x, path[0]!.y)
      ctx.setLineDash([4, 5])
      ctx.strokeStyle = css(palette.ink!, 0.4)
      ctx.stroke()
      ctx.setLineDash([])
      ctx.beginPath()
      for (const { x, y } of path) ctx.lineTo(x, y)
    }
    ctx.strokeStyle = css(palette.ink!, 0.75)
    ctx.stroke()
  }

  function drawWire({ line, a, b, grow, lit }: Wire, now: number): void {
    if (lit < 0.01) return
    const from = seat(a), to = seat(b), asked = hostOf(hovered ?? selected)
    const strong = asked !== undefined && lit > 0.9 && [line.id, a.node.id, b.node.id].includes(asked)
    const together = line.kind === 'link' && Boolean(line.links?.some(id => goalLinks.has(id)))
    ctx.globalAlpha = Math.min(grow, a.grow, b.grow) * lit
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(to.x, to.y)
    if (line.kind === 'link') {
      const [one, two] = [hueOf(a.node), hueOf(b.node)]
      const blend = ctx.createLinearGradient(from.x, from.y, to.x, to.y)
      blend.addColorStop(0.1, css(one, together ? 1 : line.oneWay ? 0.35 : 0.85))
      blend.addColorStop(0.9, css(two, together ? 1 : 0.85))
      if (together) {
        ctx.save()
        ctx.globalAlpha *= 0.3
        ctx.strokeStyle = css(mix(one, two, 0.5))
        ctx.lineWidth = 9
        ctx.stroke()
        ctx.restore()
      }
      ctx.strokeStyle = blend
      ctx.lineWidth = together ? 3.2 : strong ? 3 : 1.8
      ctx.stroke()
      if (line.oneWay) {
        // the head of the arrow stands a little after the middle, so it is never under a circle
        const turn = Math.atan2(to.y - from.y, to.x - from.x), x = from.x + (to.x - from.x) * 0.56, y = from.y + (to.y - from.y) * 0.56
        ctx.beginPath()
        for (const side of [2.6, -2.6]) { ctx.moveTo(x, y); ctx.lineTo(x + 7 * Math.cos(turn + side), y + 7 * Math.sin(turn + side)) }
        ctx.strokeStyle = css(mix(one, two, 0.6))
        ctx.stroke()
      }
    } else {
      const relay = line.kind === 'relay', awaited = line.awaits && (line.awaits === 'a' ? b : a)
      ctx.strokeStyle = css(mix(palette.line!, hueOf(asked === b.node.id ? b.node : a.node), strong ? 0.75 : relay ? 0 : 0.35), strong ? 1 : relay ? 0.45 : awaited ? 0.55 : line.used ? 1 : 0.75)
      ctx.lineWidth = strong ? 1.6 : relay ? 0.8 : 1.2
      ctx.stroke()
      if (awaited) drawAwaited(awaited, awaited === a ? b : a, now)
    }
    ctx.globalAlpha = 1
  }

  // Somebody waits for what this one is making: quiet beads go to him, and stand while the work stands.
  function drawAwaited(from: Dot, to: Dot, now: number): void {
    const [a, b] = [rimOf(from, to, 0), rimOf(to, from, 0)], hue = hueOf(from.node), fade = ctx.createLinearGradient(a.x, a.y, b.x, b.y)
    fade.addColorStop(0, css(hue, 0.95))
    fade.addColorStop(1, css(hue, 0.3))
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.lineTo(b.x, b.y)
    ctx.setLineDash([0.1, 10])
    ctx.lineDashOffset = calm.matches || !spins(from) || stuck(from) ? 0 : -now / 80
    ctx.lineWidth = 2.6
    ctx.strokeStyle = fade
    ctx.stroke()
    ctx.setLineDash([])
    ctx.lineDashOffset = 0
  }

  const circle = (x: number, y: number, r: number, from = 0, to = 2 * Math.PI) => { ctx.beginPath(); ctx.arc(x, y, Math.max(0, r), from, to) }

  function ring(x: number, y: number, r: number, width: number, colour: RGB, alpha: number): void {
    circle(x, y, r)
    ctx.lineWidth = width
    ctx.strokeStyle = css(colour, alpha)
    ctx.stroke()
  }

  const gathered = (id: string) => loop ? loop.caught.has(id) || (loop.more && picked.has(id)) : picked.has(id)

  function drawDot(dot: Dot, now: number): void {
    const { node, body, lit } = dot, { x, y } = seat(dot)
    const r = sized(dot) * dot.grow * (drag?.over === node.id ? 1.25 : 1)
    if (r < 0.3) return
    const ground = groundOf(node.crew), fill = mix(ground, dot.tone, lit)
    const mark = () => {
      if (gathered(node.id)) ring(x, y, r + 7.5, 1.2, palette.ink!, 0.85 * dot.grow)
      if (node.id === selected) ring(x, y, r + 8, 1.6, palette.ink!, 0.9)
      if (node.id === focused) ring(x, y, r + 9, 3, palette.working!, 1)
    }
    if (node.ai && !node.ai.busy) return drawSpare(node.ai, x, y, r, fill), mark()
    if (node.source) return drawSource(node.source, x, y, r, fill, lit), mark()

    const state = node.member?.state ?? 'working', colour = hueOf(node), waits = rests(node.member), { spin } = dot, { gap, width } = band(r), far = r + gap + width / 2
    const shine = (reach: number, colour: RGB, power: number) => {
      const glow = ctx.createRadialGradient(x, y, r * 0.8, x, y, reach)
      for (const [at, part] of [[0, 1], [0.35, 0.42], [0.7, 0.1], [1, 0]] as const) glow.addColorStop(at, css(colour, power * part))
      circle(x, y, reach)
      ctx.fillStyle = glow
      ctx.fill()
    }
    const flash = flashOf(dot, now)
    if (spin) shine(r * 2.3 + 8, colour, (state === 'checking' ? 0.26 : 0.38) * spin * lit)
    if (flash) shine(r * 2 + 26, dot.hit!.colour, (onDark() ? 0.85 : 0.5) * flash * lit)
    if (ringed(dot)) {
      circle(x, y, far + width / 2 + 1.5)
      ctx.fillStyle = css(ground)
      ctx.fill()
    }
    const skin = flash ? mix(mix(fill, colour, 0.7 * flash * lit), [255, 255, 255], 0.35 * flash * lit) : fill
    circle(x, y, r)
    ctx.fillStyle = css(skin)
    ctx.fill()
    if (spin) orbit(x, y, far, width, colour, spin * lit, dot.orbit!, calm.matches ? 0 : stuck(dot) ? 1 : now / SPIN + body.r)
    if (waits && spin < 1) dashes(x, y, far, width * 0.8, colour, (1 - spin) * lit)
    if (state === 'idle') ring(x, y, r - 0.6, 1.1, colour, 0.5 * lit)
    if (state === 'next') dashes(x, y, far - width * 0.2, width * 0.6, colour, 0.75 * lit)
    if (state === 'waiting') dashes(x, y, far, width * 0.9, palette.waiting!, lit)
    if (state === 'failed') ring(x, y, far, width * 0.8, palette.failed!, lit)
    if (state === 'you') {
      const wave = calm.matches ? 0.35 : now / 1900 % 1
      ring(x, y, r + 4, 2.6, palette.you!, lit)
      ring(x, y, r + 5 + (YOU - 5) * (1 - (1 - wave) ** 2), 2.4 * (1 - wave) + 0.4, palette.you!, 0.75 * (1 - wave) * lit)
    }
    if (node.id === drag?.over) ring(x, y, r + 7, 2.4, colour, 1)
    else if (goals.has(node.crew ?? '') && (body.lead || gives())) ring(x, y, r + 7, 1.4, colour, 0.55 * lit)
    const counted = drawCount(dot, x, y, r, skin, now), sign = waits ? 'rests' : state
    if (!counted) r > 6 && glyph(sign, x, y, between(r * 0.4, 3, 11), inkOn(skin), (state === 'done' ? 0.75 : 0.9) * lit * dot.grow)
    else if (sign in GLYPHS) {
      // the number has taken the middle, so the mark sits on the rim
      const size = between(r * 0.24, 7, 11), at = (state === 'done' ? r : far) * Math.SQRT1_2, plate = state === 'failed' || state === 'waiting' ? palette[state]! : fill
      for (const [more, tone] of [[2, ground], [0, plate]] as const) {
        circle(x + at, y + at, size + more)
        ctx.fillStyle = css(tone)
        ctx.fill()
      }
      glyph(sign, x + at, y + at, size * 0.52, inkOn(plate), lit)
    }
    mark()
  }

  // The ring around a circle: how far from it and how wide. It grows with the circle, and is never too thin to be seen from afar.
  const band = (r: number) => ({ gap: between(r * 0.13, Math.min(3, 1.4 + r * 0.12), 6.5), width: between(r * 0.11, Math.min(2.6, 1.6 + r * 0.08), 5) })
  const ringed = ({ node: { member, ai }, spin }: Dot) => spin > 0 || Boolean(ai?.busy) || (member !== undefined && !['idle', 'done'].includes(member.state))
  // From its rim to the end of everything that is around it.
  const skirt = (dot: Dot) => {
    const { gap, width } = band(sized(dot))
    return dot.node.member?.state === 'you' ? YOU : ringed(dot) ? gap + width + 1 : 3
  }

  // Whoever works has a long light going around him, whoever checks has two short ones that look from side to side.
  function orbit(x: number, y: number, r: number, width: number, colour: RGB, alpha: number, kind: 'working' | 'checking', turns: number): void {
    ring(x, y, r, width * 0.6, colour, 0.3 * alpha)
    colour = spark(colour, 0.3)
    ctx.lineWidth = width
    if (kind === 'checking') {
      const beat = turns * 1.6, stepped = Math.floor(beat) + slow(between((beat % 1) * 1.8 - 0.4, 0, 1))
      ctx.strokeStyle = css(colour, alpha)
      for (const side of [0, Math.PI]) {
        const at = stepped * Math.PI / 2 + side
        circle(x, y, r, at - 0.62, at + 0.62)
        ctx.stroke()
      }
      return
    }
    const head = turns % 1 * 2 * Math.PI - 0.9, tail = 4.4
    // an older browser has no such gradient, and the light has no tail there
    if ('createConicGradient' in ctx) {
      const fade = ctx.createConicGradient(head, x, y)
      fade.addColorStop(1 - tail / 2 / Math.PI, css(colour, 0))
      fade.addColorStop(1, css(colour, alpha))
      ctx.strokeStyle = fade
    } else (ctx as CanvasRenderingContext2D).strokeStyle = css(colour, alpha)
    circle(x, y, r, head - tail, head)
    ctx.stroke()
    circle(x + r * Math.cos(head), y + r * Math.sin(head), width * 0.72)
    ctx.fillStyle = css(spark(colour, 0.5), alpha)
    ctx.fill()
  }

  // Whoever waits: it stands still, and a whole number of dashes goes around.
  function dashes(x: number, y: number, r: number, width: number, colour: RGB, alpha: number): void {
    const round = 2 * Math.PI * r, one = round / Math.max(8, Math.round(round / (width * 3.4)))
    ctx.setLineDash([one * 0.32, one * 0.68])
    ring(x, y, r, width, colour, alpha)
    ctx.setLineDash([])
  }

  // The same marks as in the course of a task.
  const GLYPHS: Partial<Record<NodeState | 'rests', [x: number, y: number][][]>> = {
    done: [[[-0.9, 0.05], [-0.25, 0.7], [0.95, -0.65]]], failed: [[[-0.65, -0.65], [0.65, 0.65]], [[0.65, -0.65], [-0.65, 0.65]]],
    waiting: [[[-0.45, -0.7], [-0.45, 0.7]], [[0.45, -0.7], [0.45, 0.7]]], rests: [[[-1, 0], [-0.99, 0]], [[0, 0], [0.01, 0]], [[1, 0], [1.01, 0]]],
  }
  function glyph(sign: NodeState | 'rests', x: number, y: number, size: number, colour: RGB, alpha: number): void {
    const strokes = GLYPHS[sign]
    if (!strokes) return
    ctx.beginPath()
    for (const points of strokes) points.forEach(([dx, dy], i) => ctx[i ? 'lineTo' : 'moveTo'](x + dx * size, y + dy * size))
    ctx.lineWidth = Math.max(1.5, size * (sign === 'rests' ? 0.55 : 0.36))
    ctx.strokeStyle = css(colour, alpha)
    ctx.stroke()
  }

  const onDark = () => lightOf(palette.ground!) < 0.2
  // The brightest part of a light: nearly white on the dark, and on the light only a deeper colour, or it would look like dirt.
  const spark = (colour: RGB, power: number): RGB => onDark() ? mix(colour, [255, 255, 255], power) : mix(colour, palette.ink!, power * 0.3)
  // How bright whoever has just got something still is.
  function flashOf(dot: Dot | Moon, now: number): number {
    const { hit } = dot, t = hit ? (now - hit.at) / GLOW : 1
    if (!hit || t >= 1) {
      delete dot.hit
      return 0
    }
    gliding = true
    return hit.power * Math.min(1, t * 9) * (1 - t) ** 2
  }

  const atWork = ({ node: { member, ai } }: Dot) => member ? isBusy(member) : Boolean(ai?.busy)
  const spins = (dot: Dot) => atWork(dot) && !rests(dot.node.member)
  const heardOf = (member: GraphMember) => Math.max(member.signalAt ?? 0, member.voice?.at ?? 0, ...(member.helpers ?? []).map(({ voice }) => voice?.at ?? 0))
  // Nothing has been heard of it for long: its ring stands, as the words say.
  const stuck = ({ node: { member } }: Dot) => { const heard = member ? heardOf(member) : 0; return heard > 0 && Date.now() - heard > SILENT }

  // At work, but it can only wait for its helpers or for the model.
  const rests = (member: GraphMember | undefined) => lively && member?.voice?.kind === 'waits'

  // The text that is on the screen now: the new one comes when the old one has been read.
  function steady(old: Kept | undefined, text: string, stands: number, now: number): Kept {
    if (!old || old.text === text) return old ?? { text, at: now }
    if (now - old.at >= stands) return { text, at: now }
    due = Math.min(due, old.at + stands)
    return old
  }

  // whoever has not begun has no number
  const spentBy = (member: GraphMember | undefined) => lively && parts!.tokens && member?.spent?.tokens ? tokensLine(member.spent) : ''

  // «не меньше 84 тыс.» is two short lines inside a circle: «от 84» and «тыс.»
  function halve(count: string): [number: string, unit: string] {
    const [, number = '', unit = ''] = /^(.*\d) ?(\D*)$/.exec(count.replace(tr('не меньше'), tr('от')))!
    return [number, unit]
  }

  // The number stands inside of its circle when there is room, and beside the name when there is none.
  function countOf(dot: Dot, now: number): { inside?: [number: string, unit: string, size: number], beside: string } | undefined {
    const text = spentBy(dot.node.member)
    if (!text) return void delete dot.count
    dot.count = steady(dot.count, text, COUNT, now)
    const beside = dot.count.text, [number, unit] = dot.count.halves ??= halve(beside)
    const r = sized(dot), size = Math.round(between(r * 0.46, 11, 18) * 2) / 2, room = 2 * Math.sqrt(Math.max(0, r * r - size * size)) - 3
    return r >= 22 && widthOf(number, face(size, 700)) <= room ? { inside: [number, unit, size], beside } : tiny() ? undefined : { beside }
  }

  function drawCount(dot: Dot, x: number, y: number, r: number, fill: RGB, now: number): boolean {
    const [number, unit, size] = countOf(dot, now)?.inside ?? []
    if (!number || !size) return false
    if (dot.grow < 0.9) return true
    ctx.fillStyle = css(inkOn(fill), 0.4 + 0.6 * dot.lit)
    ctx.font = face(size, 700)
    ctx.fillText(number, x, y + (unit ? size * 0.05 : size * 0.35))
    ctx.font = face(Math.max(10, size * 0.8), 600)
    if (unit) ctx.fillText(unit, x, y + size * 0.9)
    return true
  }

  // ---------- helpers ----------

  // Whoever has finished is seen a little longer. How long is counted from when it was noticed here.
  function helpersOf({ node: { member }, ends }: Dot, now: number): Helper[] {
    if (!parts!.helpers) return []
    return (member?.helpers ?? []).filter(({ id, state, ended = 0 }) => {
      if (!ENDS[state]) return ends.set(id, undefined)
      if (ends.get(id) === undefined) ends.set(id, ends.has(id) ? now : now - Math.max(0, Date.now() - ended))
      const left = ends.get(id)! + LINGER - now
      if (left > 0) due = Math.min(due, now + left)
      return left > 0
    })
  }

  // They stand around their agent and are no part of the crew for the physics: when they come, nobody has to move.
  function drawMoons(now: number, dt: number): void {
    if (!looks) return living().forEach(dot => dot.moons.forEach(moon => drawMoon(dot, moon, now)))
    const all = living().flatMap(dot => { const list = dot.node.member ? helpersOf(dot, now) : []; return list.length || dot.moons.size || dot.called ? [{ dot, list }] : [] })
    const known = () => all.map(({ dot }) => [...dot.moons.values()].filter(({ gone, helper }) => helper && !gone).map(({ id }) => id)).join()
    const lines = settledLines(), before = known(), few = camera.k > 0.9 && all.filter(({ list }) => list.length).length < 3
    for (const { dot, list } of all) {
      const id = dot.node.id
      if (tiny() || camera.k < CLOSE) {
        dot.moons.clear()
        dot.called = list.filter(({ state }) => !ENDS[state]).length
        continue
      }
      const alive = list.filter(({ state }) => !ENDS[state]), first = list.length > MOONS ? [...alive, ...list.filter(helper => !alive.includes(helper))].slice(0, MOONS - 1) : list
      const wanted: Pick<Moon, 'id' | 'helper' | 'more'>[] = list.filter(helper => first.includes(helper)).map(helper => ({ id: `${id}#${helper.id}`, helper }))
      if (first.length < list.length) wanted.push({ id: `${id}#`, more: list.length - first.length })
      for (const moon of dot.moons.values()) if (!wanted.some(({ id }) => id === moon.id)) moon.gone = true
      for (const one of wanted) {
        const moon = dot.moons.get(one.id)
        const { helper } = one, over = helper && ENDS[helper.state], news = !calm.matches && !document.hidden
        if (moon) {
          if (over && news && helper.state !== 'lost' && !ENDS[moon.helper?.state ?? 'done']) moon.sent = { start: now, back: true }
          Object.assign(moon, one)
          delete moon.gone
          continue
        }
        const asked = helper && !over && Date.now() - helper.since < FRESH
        dot.moons.set(one.id, { ...one, x: 0, y: 0, grow: 0, words: ['', ''], ...(asked && news && { sent: { start: now, back: false } }), ...(asked && helper.asked && { phrase: { text: helper.asked, at: now } }) })
      }
      const moons = [...dot.moons.values()].filter(({ gone }) => !gone), hot = hostOf(hovered) === id
      for (const moon of moons) if (moon.helper) moon.phrase = steady(moon.phrase, answerLine(moon.helper), READ, now)
      const spots = fan(dot, moons, few || [selected, focused].some(other => hostOf(other) === id) || hovered === id || (hot && dot.spread === true), lines, now)
      for (const moon of dot.moons.values()) {
        const spot = spots.get(moon), jumps = moon.grow === 0
        if (spot) Object.assign(moon, { x: jumps ? spot.x : near(moon.x, spot.x, dt, 90), y: jumps ? spot.y : near(moon.y, spot.y, dt, 90) })
        moon.grow = ease(moon.grow, moon.gone ? 0 : 1, dt, moon.gone ? 90 : 160)
        if (moon.gone && moon.grow < 0.01) dot.moons.delete(moon.id)
        else drawMoon(dot, moon, now)
      }
    }
    if (known() !== before) drawMarks()
  }

  // What it has brought says more than that it is ready.
  const answerLine = (helper: Helper) => ENDS[helper.state] && helper.result || helperLine(helper)
  const wordsAt = (dot: Dot, moon: Moon) => moon.helper && (dot.spread || moon.id === hovered)
  const small = () => titleSize() * 0.94

  // Where they stand, from the middle of their agent: on that side of it where they cover the least, and there they stay while they can.
  // Their words are seen only when they cover nobody.
  function fan(dot: Dot, moons: Moon[], worded: boolean, wires: ReturnType<typeof settledLines>, now: number): Map<Moon, Point> {
    const { x, y } = onScreen(dot.body), size = small(), row = size * 1.45, reach = sized(dot) + AWAY, area = open(), n = moons.length
    const [bold, plain] = [face(size, 600), face(size)]
    const say = ({ helper, phrase, id }: Moon, room: number): Moon['words'] => {
      const name = cut(helper?.name ?? '', bold, id === hovered ? 200 : Math.min(room, 140)), left = (id === hovered ? 300 : room) - widthOf(name, bold) - GAP
      // two letters of what it does say nothing
      return [name, phrase && (left > 70 || widthOf(phrase.text, plain) <= left) ? cut(phrase.text, plain, left) : '']
    }
    const wide = ([name, deed]: Moon['words']) => widthOf(name, bold) + GAP + widthOf(deed, plain)
    const spotsOf = ({ room, turn, lift }: Way): Point[] => {
      if (!room) return moons.map((_, i) => { const at = turn + (i - (n - 1) / 2) * 23 / reach; return { x: reach * Math.cos(at), y: reach * Math.sin(at) } })
      const ys = moons.map((_, i) => (i - (n - 1) / 2) * row + lift * row * 0.8), far = Math.max(reach, ...ys.map(y => Math.abs(y) + 8))
      return ys.map(y => ({ x: (turn ? -1 : 1) * Math.sqrt(far * far - y * y), y }))
    }
    const key = `${moons.map(({ id }) => id)}${worded}`, known = dot.fan
    // while the picture moves they keep their side, and look around only now and then
    if (known?.key === key && now - known.at < 200) due = Math.min(due, known.at + 200)
    else dot.fan = { ...choose(), key, at: now }

    function choose(): Way {
      const near = (box: Box) => meet(box, { x: x - reach - 300, y: y - reach - 90, w: 2 * reach + 600, h: 2 * reach + 180 }) > 0
      const mates = teamOf(dot.node.crew!).filter(mate => mate !== dot).map(({ body }) => onScreen(body)), own = saidBox(dot)
      const taken = [
        ...living().filter(other => other !== dot).flatMap(other => [
          { box: boxOf(other, onScreen(other.body)), price: 300 }, ...other.off && other.said && other.title > 0.1 ? [{ box: saidBox(other)!, price: 300 }] : [],
          ...[...other.moons.values()].flatMap(moon => boxesOf(other, moon)).map(box => ({ box, price: 300 })),
        ]),
        ...[...named().map(([, { box }]) => box), ...labels()].map(box => ({ box, price: 300 })),
      ].filter(({ box }) => near(box))
      const lines = wires.filter(({ from, to }) => near({ x: Math.min(from.x, to.x) - 1, y: Math.min(from.y, to.y) - 1, w: Math.abs(from.x - to.x) + 2, h: Math.abs(from.y - to.y) + 2 }))
      const same = (way: Way) => known && way.room === known.room && way.turn === known.turn && way.lift === known.lift
      const weigh = (way: Way, words?: Moon['words'][]) => {
        let cost = Math.abs(way.lift) * 4 - (same(way) ? 40 : 0), bad = 0
        spotsOf(way).forEach((spot, i) => {
          const at = { x: x + spot.x, y: y + spot.y }
          for (const box of [{ x: at.x - 8, y: at.y - 8, w: 16, h: 16 }, ...words ? [labelBox(at, spot.x, wide(words[i]!), row)] : []]) {
            for (const { box: other, price } of taken) if (meet(box, other)) price < 300 ? cost += price : bad += price
            if (own && meet(box, own)) words ? bad += 300 : cost += 300
            for (const { from, to, kind } of lines) if (crosses(from, to, box)) cost += kind === 'link' ? 100 : 14
            const out = Math.max(0, area.x - 6 - box.x, box.x + box.w - area.x - area.w - 6, area.y - box.y, box.y + box.h - area.y - area.h)
            if (out) bad += 200 + out * 5
          }
          // rather away from the people of its own crew
          for (const mate of mates) cost += 10 * Math.max(0, ((mate.x - x) * spot.x + (mate.y - y) * spot.y) / (Math.hypot(mate.x - x, mate.y - y) * Math.hypot(spot.x, spot.y) || 1))
        })
        return { way, bad, cost: cost + bad }
      }
      const best = (ways: ReturnType<typeof weigh>[]) => ways.reduce((best, way) => way.cost < best.cost ? way : best)
      // the less room, the less is said, down to the names alone and to nothing
      for (const room of worded ? [240, 150, 120] : []) {
        const words = moons.map(moon => say(moon, room)), { way, bad } = best([0, Math.PI].flatMap(turn => [0, -1, 1, -2, 2, -3, 3, -4, 4].map(lift => weigh({ room, turn, lift }, words))))
        if (!bad) return way
      }
      return best(Array.from({ length: 16 }, (_, i) => weigh({ room: 0, turn: i * Math.PI / 8, lift: 0 }))).way
    }

    const { fan: way } = dot, spots = spotsOf(way!)
    dot.spread = way!.room > 0
    return new Map(moons.map((moon, i) => {
      moon.words = say(moon, way!.room || 240)
      moon.label = labelBox(spots[i]!, spots[i]!.x, wide(moon.words), row)
      return [moon, spots[i]!]
    }))
  }

  const labelBox = ({ x, y }: Point, side: number, w: number, h: number): Box => ({ x: side < 0 ? x - 14 - w : x + 14, y: y - h / 2, w, h })

  // What a helper takes on the screen, where its agent will stand.
  function boxesOf(dot: Dot, moon: Moon): Box[] {
    if (moon.gone) return []
    const { x, y } = onScreen(dot.body), { label } = moon
    return [{ x: x + moon.x - 8, y: y + moon.y - 8, w: 16, h: 16 }, ...label && wordsAt(dot, moon) ? [{ ...label, x: x + label.x, y: y + label.y }] : []]
  }

  function drawMoon(dot: Dot, moon: Moon, now: number): void {
    const { x, y } = seat(dot), { helper, more, words: [name, deed] } = moon, state = helper?.state, shine = moon.grow * dot.lit * dot.grow
    const far = Math.hypot(moon.x, moon.y) || 1, [ox, oy] = [moon.x / far, moon.y / far], rim = sized(dot) + skirt(dot), end = rim + (far - rim) * moon.grow, r = 6.5 * moon.grow
    const at = { x: x + ox * end, y: y + oy * end }, hue = hueOf(dot.node), ground = groundOf(dot.node.crew), size = small()
    const colour = state === 'failed' ? palette.failed! : state === 'lost' ? palette['ink-3']! : hue
    ctx.globalAlpha = shine
    ctx.beginPath()
    ctx.moveTo(x + ox * rim, y + oy * rim)
    ctx.lineTo(at.x, at.y)
    ctx.lineWidth = 1.3
    ctx.strokeStyle = css(mix(palette.line!, hue, 0.6))
    ctx.stroke()
    circle(at.x, at.y, more ? 10 : r + (state === 'working' && !helper!.mute ? 4 : 2))
    ctx.fillStyle = css(ground)
    ctx.fill()
    ctx.globalAlpha = 1
    if (moon.sent) drawSent(dot, moon, at, { x: x + ox * rim, y: y + oy * rim }, now)
    if (more) return write(`+${more}`, at.x, at.y + size * 0.35, face(size, 600), palette['ink-2']!, shine, ground)
    if (state === 'working' && !helper!.mute) {
      orbit(at.x, at.y, r + 2.6, 1.6, hue, shine, 'working', calm.matches ? 0 : now / SPIN * 1.3 + moon.x)
      circle(at.x, at.y, r)
      ctx.fillStyle = css(colour, shine)
      ctx.fill()
    } else {
      if (helper!.mute && !ENDS[state!]) ctx.setLineDash([2.5, 2.5])
      ring(at.x, at.y, r - 0.7, 1.5, colour, shine)
      ctx.setLineDash([])
    }
    if (ENDS[state!]) {
      ctx.beginPath()
      const stroke: Point[][] = state === 'done' ? [[{ x: -2.7, y: 0.2 }, { x: -0.8, y: 2.2 }, { x: 2.8, y: -2 }]] : [[{ x: -2, y: -2 }, { x: 2, y: 2 }], [{ x: 2, y: -2 }, { x: -2, y: 2 }]]
      for (const points of stroke) points.forEach((point, i) => ctx[i ? 'lineTo' : 'moveTo'](at.x + point.x * moon.grow, at.y + point.y * moon.grow))
      ctx.lineWidth = 1.5
      ctx.strokeStyle = css(colour, shine)
      ctx.stroke()
    }
    if (moon.id === selected || moon.id === focused) ring(at.x, at.y, r + 4, moon.id === focused ? 2.6 : 1.5, palette[moon.id === focused ? 'working' : 'ink']!, shine)
    if (!wordsAt(dot, moon) || !moon.label) return
    const [bold, plain] = [face(size, 600), face(size)], left = x + moon.label.x, line = at.y + size * 0.35, w = widthOf(name, bold)
    write(name, left + w / 2, line, bold, palette.ink!, shine, ground)
    write(deed, left + w + GAP + widthOf(deed, plain) / 2, line, plain, palette[state === 'failed' ? 'failed' : 'ink-2']!, shine, ground)
  }

  function drawSent(dot: Dot, moon: Moon, at: Point, rim: Point, now: number): void {
    const { start, back } = moon.sent!, t = (now - start) / (RIDE / 2), colour = mix(hueOf(dot.node), palette.ink!, 0.2)
    if (t < 1) {
      gliding = true
      return beam(...back ? [at, rim] as const : [rim, at] as const, t, colour, 0.8)
    }
    delete moon.sent;
    (back ? dot : moon).hit = { at: start + RIDE / 2, colour, power: back ? 0.6 : 1 }
  }

  // On a phone and from afar there is room only for their number.
  function drawBadge(dot: Dot): void {
    const { called, node, grow, lit } = dot
    // on a small circle it would hide the ring, and that says more
    if (!called || sized(dot) < 8) return
    const { x, y } = seat(dot), far = (sized(dot) + skirt(dot) + 5) * Math.SQRT1_2, style = face(11, 700), text = `+${called}`, w = widthOf(text, style) + 9, h = 16
    const words = saidBox(dot), busy = [...living().filter(other => other !== dot).map(other => boxOf(other)), ...words ? [words] : []]
    const corners = [[1, -1], [-1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => ({ x: x + sx! * far - w / 2, y: y + sy! * far - h / 2, w, h }))
    const badge = corners.find(corner => !busy.some(box => meet(corner, box))) ?? corners.find(corner => !words || !meet(corner, words)) ?? corners[0]!
    ctx.globalAlpha = grow * lit
    ctx.beginPath()
    ctx.roundRect(badge.x, badge.y, w, h, h / 2)
    ctx.fillStyle = css(palette.plate!)
    ctx.fill()
    ctx.lineWidth = 1.3
    ctx.strokeStyle = css(hueOf(node))
    ctx.stroke()
    ctx.fillStyle = css(palette.ink!)
    ctx.font = style
    ctx.fillText(text, badge.x + w / 2, badge.y + 12)
    ctx.globalAlpha = 1
  }

  // ---------- what is handed over ----------

  const passColour = ({ crew, back }: Handed) => back ? palette.failed! : mix(colourOf(crew), palette.ink!, 0.2)
  const rimOf = (from: Dot, to: Dot, room: number): Point => { const [a, b] = [seat(from), seat(to)], d = Math.hypot(b.x - a.x, b.y - a.y) || 1, r = Math.min(sized(from) + room, d / 2); return { x: a.x + (b.x - a.x) * r / d, y: a.y + (b.y - a.y) * r / d } }
  const slow = (t: number) => t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) ** 2
  const awaitsTurn = ({ ride, start }: Handed, now: number) => ride && now < start // others have gone out just before it
  const shineOf = ({ a, b, start, ride }: Handed, now: number) => Math.max(a.lit, b.lit) * (ride || calm.matches ? 1 : between((start + LIE - now) / 500, 0, 1))

  // Its line is bright from the one who gave to the one who took, with the head of an arrow at him.
  function drawPass(pass: Handed, now: number): void {
    if (pass.ride && now - pass.start >= RIDE) {
      // it came at that very time, though the page may have been in the background since
      const at = pass.start + RIDE
      Object.assign(pass, { ride: false, start: at })
      moving = true
      pass.b.hit = { at, colour: passColour(pass), power: 1 }
    }
    const { a, b, start, ride } = pass
    if ((!ride && now - start >= LIE) || [a, b].some(dot => dots.get(dot.node.id) !== dot || dot.gone)) {
      for (const [key, other] of handed) if (other === pass) handed.delete(key)
      moving = true
      return
    }
    const fades = calm.matches ? LIE : LIE - 500
    if (ride || now - start >= fades) gliding = true
    else due = Math.min(due, start + fades)
    if (a === b) return
    const colour = passColour(pass), from = rimOf(a, b, skirt(a) + 1), to = rimOf(b, a, skirt(b) + 2), t = ride ? slow(between((now - start) / RIDE, 0, 1)) : 1
    const at = (t: number): Point => ({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }), end = at(t), turn = Math.atan2(to.y - from.y, to.x - from.x)
    if (awaitsTurn(pass, now)) return
    ctx.globalAlpha = shineOf(pass, now)
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(end.x, end.y)
    if (!ride) for (const side of [2.6, -2.6]) { ctx.moveTo(to.x, to.y); ctx.lineTo(to.x + 8 * Math.cos(turn + side), to.y + 8 * Math.sin(turn + side)) }
    ctx.lineWidth = 2
    ctx.strokeStyle = css(colour, 0.85)
    ctx.stroke()
    if (ride) beam(from, to, (now - start) / RIDE, colour)
    ctx.globalAlpha = 1
  }

  // A pulse of light on its way from one to another: a soft head and a tail that melts away.
  function beam(from: Point, to: Point, t: number, colour: RGB, size = 1): void {
    const at = (t: number): Point => { const e = slow(between(t, 0, 1)); return { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e } }
    const head = at(t), tail = at(t - 0.2), fade = ctx.createLinearGradient(tail.x, tail.y, head.x, head.y), core = spark(colour, 0.55), shown = Math.min(1, t * 8)
    fade.addColorStop(0, css(colour, 0))
    fade.addColorStop(1, css(core, shown))
    for (const [width, alpha] of [[9, 0.25], [3.6, 1]] as const) {
      ctx.save()
      ctx.globalAlpha *= alpha
      ctx.beginPath()
      ctx.moveTo(tail.x, tail.y)
      ctx.lineTo(head.x, head.y)
      ctx.lineWidth = width * size
      ctx.strokeStyle = fade
      ctx.stroke()
      ctx.restore()
    }
    // on the light a wide glow would look like a stain
    const reach = (onDark() ? 20 : 13) * size, halo = ctx.createRadialGradient(head.x, head.y, 0, head.x, head.y, reach)
    for (const [at, alpha] of [[0, 0.75], [0.3, 0.3], [1, 0]] as const) halo.addColorStop(at, css(colour, alpha * shown * (onDark() ? 1 : 0.6)))
    circle(head.x, head.y, reach)
    ctx.fillStyle = halo
    ctx.fill()
    circle(head.x, head.y, 3.8 * size)
    ctx.fillStyle = css(core, shown)
    ctx.fill()
  }

  const plaqueSize = () => tiny() ? 11 : 12
  // From where to where it goes, where its label will lie, and the words that fit there.
  function wayOf({ a, b, text, room = PLAQUE, spot = { x: 0, y: 0 } }: Handed): { from: Point, to: Point, middle: Point, rows: string[], box: Box } {
    const style = face(plaqueSize(), 600), rows = room < PLAQUE ? wrap(text, style, room, 2) : [cut(text, style, room)], w = Math.max(...rows.map(row => widthOf(row, style))) + 18, h = plaqueSize() * (0.6 + 1.2 * rows.length)
    const [from, to] = a === b ? [seat(a), seat(a)] : [rimOf(a, b, skirt(a)), rimOf(b, a, skirt(b))], middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }
    return { from, to, middle, rows, box: { x: middle.x + spot.x - w / 2, y: middle.y + spot.y - h / 2, w, h } }
  }
  // The line that joins a label with the middle of its way.
  const stemOf = ({ x, y }: Point, box: Box): Point | undefined => {
    const edge = { x: between(x, box.x + 11, box.x + box.w - 11), y: between(y, box.y, box.y + box.h) }
    return Math.hypot(edge.x - x, edge.y - y) > 8 ? edge : undefined
  }

  // Where the labels lie, or will when they have come.
  const labels = () => [...handed.values()].filter(({ spot, mute }) => spot && !mute).map(pass => wayOf(pass).box)

  // A label gets its place as soon as it goes out, near the line and where neither it nor its stem covers anybody. The words go around it.
  function placePlaques(now: number, dt: number): void {
    if (!handed.size) return
    const area = open(), done: Box[] = [], lines = settledLines()
    const round = (dot: Dot): Box => { const { x, y } = seat(dot), r = sized(dot) + skirt(dot) + 1; return { x: x - r, y: y - r, w: 2 * r, h: 2 * r } }
    const taken = [...living().flatMap(dot => [{ box: boxOf(dot), price: 400 }, { box: round(dot), price: 30 }, // its ring may be touched rather than the words lost
      ...dot.off && dot.said && dot.title > 0.1 ? [{ box: saidBox(dot)!, price: 300 }] : [], ...[...dot.moons.values()].flatMap(moon => boxesOf(dot, moon)).map(box => ({ box, price: 160 }))]),
      ...named().map(([, { box }]) => ({ box, price: 400 }))]
    for (const pass of handed.values()) {
      const { a, b, spot: old } = pass, self = a === b
      if (pass.aim && now - pass.aim.at < 200) {
        due = Math.min(due, pass.aim.at + 200)
        settleAt(pass, pass.aim)
        continue
      }
      const { middle: heart } = wayOf(pass), reach = PLAQUE + FAR, about = { x: heart.x - reach, y: heart.y - FAR - 40, w: 2 * reach, h: 2 * FAR + 80 }, close = taken.filter(({ box }) => meet(box, about))
      const others = lines.filter(line => ![line.a, line.b].every(id => id === a.node.id || id === b.node.id))
      // At the line of another hand-over its words would be taken for the words of that one.
      const twin = !self && [...handed.values()].some(other => other.a === b && other.b === a)
      const rivals = [...handed.values()].filter(other => other !== pass && other.a !== other.b && !(other.a === b && other.b === a)).map(({ a, b }) => [onScreen(a.body), onScreen(b.body)] as const)
      const best = (room: number) => {
        const { from, to, middle, box: { w, h } } = wayOf({ ...pass, room }), d = Math.hypot(to.x - from.x, to.y - from.y) || 1, [dx, dy] = self ? [0, 0] : [(to.x - from.x) / d, (to.y - from.y) / d], r = sized(a) + 10 + h / 2
        const spots: [x: number, y: number, cost: number][] = self
          ? [[0, -r, 0], [0, r, 4], [r + w / 2 - h / 2, 0, 8], [h / 2 - r - w / 2, 0, 8]]
          : [0, -0.15, 0.15, -0.3, 0.3, -0.45, 0.45].flatMap(along => [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5].flatMap((off): [number, number, number][] => {
            const push = off * (Math.abs(dy) * w / 2 + Math.abs(dx) * h / 2 + 4) / 2
            return Math.abs(push) > FAR ? [] : [[dx * along * d - dy * push, dy * along * d + dx * push, Math.abs(along) * 40 + Math.abs(off) * 9 + Math.abs(push) * 0.4]]
          // beside a short line there is often no room, but a little farther there is
          })).concat(AROUND_LINE.map(([ax, ay, far]) => [ax * (far + w / 2 - h / 2), ay * far, 40 + far * 0.5]))
        return spots.map(([wx, wy, cost]) => {
          // near the edge of the screen it slides along it
          const sx = between(middle.x + wx, area.x + w / 2, area.x + area.w - w / 2) - middle.x, sy = between(middle.y + wy, area.y + h / 2, area.y + area.h - h / 2) - middle.y
          const box = { x: middle.x + sx - w / 2, y: middle.y + sy - h / 2, w, h }, stem = self ? undefined : stemOf(middle, box), wider = { x: box.x - 6, y: box.y - 6, w: w + 12, h: h + 12 }
          let price = cost - (old && Math.hypot(old.x - sx, old.y - sy) < 6 ? 40 : 0)
          if (!self) {
            // The line under it still has to be seen, and most of all the end with the arrow.
            const under = [0, 0.25, 0.5, 0.75, 1].filter(t => inside(box, { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }))
            // Two that speak to each other lie on both sides of their line, or neither arrow would be seen.
            price += Math.max(0, under.length - (twin ? 0 : 2)) * 45 + (under.includes(1) ? 60 : 0)
          }
          for (const [one, two] of rivals) price += crosses(one, two, wider) ? 220 : stem && passes(middle, stem, one, two) ? 140 : 0
          for (const { box: other, price: one } of close) if (meet(box, other) || (stem && crosses(middle, stem, other))) price += one
          for (const other of done) if (meet(box, other) || (stem && crosses(middle, stem, other))) price += 500
          for (const { from, to } of others) if (crosses(from, to, box)) price += 20
          const out = Math.max(0, area.x - box.x, box.x + w - area.x - area.w, area.y - box.y, box.y + h - area.y - area.h)
          return { x: sx, y: sy, room, price: out ? price + 300 + out * 5 : price }
        }).reduce((best, one) => one.price < best.price ? one : best)
      }
      let spot = best(pass.room ?? PLAQUE)
      // Rather in two lines, or a few letters less, than over somebody.
      for (const room of [PLAQUE / 2, PLAQUE / 3]) if (spot.price > 150 && spot.room > room) { const less = best(room); if (less.price < spot.price - 100) spot = less }
      pass.aim = { ...spot, at: now }
      settleAt(pass, pass.aim)
    }

    function settleAt(pass: Handed, spot: NonNullable<Handed['aim']>): void {
      const { spot: old, ride } = pass
      pass.room = spot.room
      pass.spot = old && !ride ? { x: near(old.x, spot.x, dt, 90), y: near(old.y, spot.y, dt, 90) } : { x: spot.x, y: spot.y }
      // Without words it is still seen who has given the work to whom, and what it was is in the talk.
      pass.mute = spot.price >= (pass.mute ? 200 : 400)
      if (!pass.mute) done.push(wayOf(pass).box)
    }
  }

  // The words come out beside their line while the light goes along it, and stand there: they are read from the first moment, and never ride over anybody.
  function drawPlaques(now: number): void {
    const size = plaqueSize(), style = face(size, 600)
    for (const pass of handed.values()) {
      delete pass.box
      if (pass.mute || awaitsTurn(pass, now)) continue
      const { ride, back, start } = pass, { from, to, middle, rows, box: end } = wayOf(pass), { w, h } = end
      const come = ride ? slow(between(((now - start) / RIDE - 0.2) / 0.35, 0, 1)) : 1, d = Math.hypot(to.x - from.x, to.y - from.y) || 1, behind = 12 * (1 - come) / d
      const x = end.x - (to.x - from.x) * behind, y = end.y - (to.y - from.y) * behind
      if (come) pass.box = { x, y, w, h }
      else continue
      ctx.globalAlpha = shineOf(pass, now) * come
      // Far from its line it would seem to be about something else.
      const edge = pass.a === pass.b ? undefined : stemOf(middle, pass.box)
      if (edge) {
        ctx.beginPath()
        ctx.moveTo(middle.x, middle.y)
        ctx.lineTo(edge.x, edge.y)
        ctx.lineWidth = 1
        ctx.strokeStyle = css(passColour(pass), 0.6)
        ctx.stroke()
      }
      ctx.beginPath()
      ctx.roundRect(x, y, w, h, size * 0.9)
      ctx.fillStyle = css(palette.plate!)
      ctx.fill()
      ctx.lineWidth = 1.4
      ctx.strokeStyle = css(passColour(pass))
      ctx.stroke()
      ctx.fillStyle = css(palette[back ? 'failed' : 'ink']!)
      ctx.font = style
      rows.forEach((row, i) => ctx.fillText(row, x + w / 2, y + size * (1.25 + 1.2 * i)))
      ctx.globalAlpha = 1
    }
  }

  function drawSource({ state }: GraphSource, x: number, y: number, r: number, fill: RGB, lit: number): void {
    const square = (half: number, corner: number) => { ctx.beginPath(); ctx.roundRect(x - half, y - half, 2 * half, 2 * half, corner) }
    square(r + 1.5, r * 0.4)
    ctx.fillStyle = css(palette.ground!)
    ctx.fill()
    square(r, r * 0.3)
    ctx.fillStyle = css(fill)
    ctx.fill()
    if (state !== 'error' && state !== 'late') return
    square(r + 3.5, r * 0.5)
    ctx.lineWidth = 2
    ctx.strokeStyle = css(state === 'late' ? palette.waiting! : palette.failed!, lit)
    ctx.stroke()
  }

  function drawSpare({ state }: Resource, x: number, y: number, r: number, fill: RGB): void {
    circle(x, y, r + 1.5)
    ctx.fillStyle = css(palette.ground!)
    ctx.fill()
    if (state === 'ok') circle(x, y, r)
    else circle(x, y, r, Math.PI * 0.12, Math.PI * 0.88)
    ctx.fillStyle = css(fill)
    if (state === 'ok' || state === 'low') ctx.fill()
    if (state !== 'ok') ring(x, y, r - 0.6, 1.2, fill, state === 'off' ? 0.5 : 1)
  }

  // Says whether the event goes on.
  function drawEvent(event: Play, now: number): boolean {
    const { kind, from, to } = event
    const t = (now - (event.start ??= now)) / { pass: RIDE, ring: 1100, fly: 1000 }[kind]
    if (t >= 1 || (to.gone && kind !== 'fly')) {
      if (kind === 'fly') to.wait = 0
      if (kind === 'pass' && !to.gone) to.hit = { at: event.start + RIDE, colour: event.colour(), power: 1 }
      moving = true
      return false
    }
    gliding = true
    const colour = event.colour(), end = seat(to)
    if (kind === 'pass') {
      beam(rimOf(from, to, skirt(from)), rimOf(to, from, skirt(to)), t, colour)
      return true
    }
    if (kind === 'ring') {
      const r = sized(to)
      ring(end.x, end.y, r + 3 + 34 * (1 - (1 - t) ** 3), 3 * (1 - t) + 0.3, colour, 0.9 * (1 - t))
      return true
    }
    const start = event.left ? onScreen(event.left) : seat(from)
    const dx = end.x - start.x, dy = end.y - start.y, arc = 0.16
    comet(t => {
      const e = slow(t), up = 4 * e * (1 - e) * arc
      return { x: start.x + dx * e + dy * up, y: start.y + dy * e - dx * up }
    }, t, 4.5, colour)
    return true
  }

  function comet(at: (t: number) => Point, t: number, size: number, colour: RGB): void {
    for (let i = 30; i >= 0; i--) {
      const { x, y } = at(Math.max(0, t - i * 0.006)), part = 1 - i / 31
      circle(x, y, size * (0.35 + 0.65 * part))
      ctx.fillStyle = css(colour, i ? part * part * 0.3 : 1)
      ctx.fill()
    }
  }

  // The link that will be if the finger goes up now.
  function drawPromise(now: number): void {
    const [mine, their] = [drag!.dot.node.crew, split(drag!.over)[0]].map(crew => net.groups.find(({ id }) => id === crew))
    const [a, b] = [dots.get(mine?.lead ?? ''), dots.get(their?.lead ?? '')]
    if (!a || !b) return
    const from = seat(a), to = seat(b), blend = ctx.createLinearGradient(from.x, from.y, to.x, to.y)
    blend.addColorStop(0, css(colourOf(mine!.id)))
    blend.addColorStop(1, css(colourOf(their!.id)))
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(to.x, to.y)
    ctx.setLineDash([7, 7])
    ctx.lineDashOffset = calm.matches ? 0 : -now / 45
    ctx.lineWidth = 2.4
    ctx.strokeStyle = blend
    ctx.stroke()
    ctx.setLineDash([])
    moving = true
  }

  // ---------- texts ----------

  // The ring does not count, or the name of the crew would jump each time somebody begins.
  const boxOf = (dot: Dot, { x, y } = seat(dot)): Box => { const r = sized(dot) + (dot.node.member?.state === 'you' ? YOU : 3); return { x: x - r, y: y - r, w: 2 * r, h: 2 * r } }

  // services have names only near, or when there is nobody else
  const named = () => [...names, ...[...signs].filter(([, { lit }]) => lit > 0.02)]
  const nameFace = (group: Bunch) => names.has(group.id) || group.outside ? face(nameSize(), 600) : face(nameSize() * 0.72)
  const goalTag = (id: string): string => goalCrews.has(id) ? GOAL_NAME : ''
  const tagSize = () => nameSize() * 0.72
  const tagFace = () => face(tagSize(), 500)
  const nameHeight = () => parseFloat(face(nameSize(), 600).split(' ')[1]!) * 1.35
  const tagHeight = () => parseFloat(tagFace().split(' ')[1]!) * 1.35

  // Words are placed for where the circles will stand, or they would jump while the graph unfolds.
  const settled = () => living().map(dot => ({ dot, box: boxOf(dot, onScreen(dot.body)) }))
  const settledLines = () => net.edges.filter(({ kind }) => kind !== 'relay' || !net.groups.length).map(({ a, b, kind }) => ({ a, b, kind, from: onScreen(dots.get(a)!.body), to: onScreen(dots.get(b)!.body) }))

  // A name stands beside its bunch where it covers nobody, and keeps its side while it can.
  function placeNames(dt: number): void {
    if (!stirs) return
    const area = open(), circles = settled()
    const lines = settledLines().map(({ from, to, kind }) => [from, to, kind === 'relay' ? 12 : kind === 'link' ? 160 : 90] as const)
    // The words of those that matter now stand where they want, and the names go around them. The live words change all the time,
    // so there it is the other way round, or the name of a crew would jump while nobody moves.
    const urgent = lively ? [] : circles.flatMap(({ dot: { node, body, off, said } }) => {
      if (!off || !said || !matters(node)) return []
      const { x, y } = onScreen(body), { w, h } = said.box
      return { x: x + off.x - w / 2, y: y + off.y, w, h, crew: node.crew }
    })
    const done: Box[] = []
    // Those at work choose first, and whoever finds no place among many shortens his name or keeps it until he is pointed at.
    const edge = edges(area, 4)
    const awake = new Set(circles.filter(({ dot: { node } }) => matters(node)).map(({ dot }) => bunchOf(dot.node)))
    const order = named().sort(([a], [b]) => Number(awake.has(b)) - Number(awake.has(a)))
    for (const [id, name] of order) {
      const team = circles.filter(({ dot }) => bunchOf(dot.node) === id)
      if (!team.length) continue
      const style = nameFace(name.group), tag = goalTag(id)
      const h = parseFloat(style.split(' ')[1]!) * 1.35 + (tag ? tagHeight() : 0)
      const [left, right] = [Math.min(...team.map(({ box }) => box.x)), Math.max(...team.map(({ box }) => box.x + box.w))]
      const [top, bottom] = [Math.min(...team.map(({ box }) => box.y)), Math.max(...team.map(({ box }) => box.y + box.h))]
      const middle = { x: (left + right) / 2, y: (top + bottom) / 2 }
      const choose = (room: number) => {
        const w = Math.max(widthOf(cut(name.group.name, style, nameRoom() * room), style), tag ? widthOf(tag, tagFace()) : 0)
        const spots: [box: Box, cost: number][] = []
        // near the edge of the screen a name slides along its bunch instead of going behind the edge
        const slide = (x: number) => inside(area, middle) ? between(x, area.x + w / 2, Math.max(area.x + w / 2, area.x + area.w - w / 2)) : x
        const reach = Math.max((right - left) / 2, w / 2 + 14)
        for (const part of lively ? [0, -0.16, 0.16, -0.33, 0.33, -0.5, 0.5, -0.66, 0.66, -1, 1] : [0, -0.33, 0.33, -0.66, 0.66, -1, 1]) {
          const x = slide(middle.x + reach * part), cost = Math.abs(part) * 20
          const under = team.filter(({ box }) => box.x < x + w / 2 + 4 && box.x + box.w > x - w / 2 - 4)
          const high = Math.min(bottom, ...under.map(({ box }) => box.y)), low = Math.max(top, ...under.map(({ box }) => box.y + box.h))
          // over the whole bunch, close over the circles that are just here, or below them
          spots.push([{ x: x - w / 2, y: top - h - 5, w, h }, cost])
          if (under.length) spots.push([{ x: x - w / 2, y: high - h - 5, w, h }, cost + (high - top) * 0.3], [{ x: x - w / 2, y: low + 5, w, h }, cost + 30 + (bottom - low) * 0.3])
        }
        for (const part of [0, -0.5, 0.5]) {
          const y = middle.y + (bottom - top) * part - h / 2
          spots.push([{ x: left - w - 10, y, w, h }, 40], [{ x: right + 10, y, w, h }, 40])
        }
        const foot = Math.max(bottom, ...urgent.filter(({ crew }) => crew === id).map(({ y, h }) => y + h))
        if (foot > bottom) spots.push([{ x: slide(middle.x) - w / 2, y: foot + 1, w, h }, 50])
        const price = ([box, cost]: [Box, number]) => {
          let sum = cost
          const around = { x: box.x - 6, y: box.y - 10, w: w + 12, h: h + 20 }
          for (const { dot, box: other } of circles) {
            const over = meet(box, other) // better to touch a circle than to cover words
            if (over) sum += Math.min(dot.node.ai && names.has(id) ? 120 : 400, 100 + over * 2)
            else if (dot.node.crew && dot.node.crew !== id && meet(around, other)) sum += 60 // it would be taken for the name of that crew
          }
          for (const other of urgent) if (meet(box, other)) sum += 450
          for (const other of done) if (meet(box, other)) sum += 900
          for (const [a, b, cost] of lines) if (crosses(a, b, box)) sum += cost
          const hidden = Math.max(0, area.x - box.x) + Math.max(0, box.x + w - area.x - area.w) + Math.max(0, area.y - box.y) + Math.max(0, box.y + h - area.y - area.h)
          if (hidden > 2) sum += 300 + hidden * 10
          if (name.placed) sum += Math.min(25, Math.hypot(box.x + w / 2 - middle.x - name.dx, box.y + h / 2 - middle.y - name.dy) * 0.4)
          return sum
        }
        return spots.map(spot => ({ box: spot[0], price: price(spot), room })).sort((a, b) => a.price - b.price)[0]!
      }
      // a name does not run away from the circle that is brought to it
      const keeps = drag && name.placed && id !== drag.dot.node.crew
      const covers = ({ box }: { box: Box }) => done.some(other => meet(box, other)) || (inside(area, middle) && (box.x < edge.left || box.x + box.w > edge.right)) || circles.some(({ dot }) => {
        const r = sized(dot) * 0.7, { x, y } = onScreen(dot.body)
        return bunchOf(dot.node) !== id && !dot.node.ai && meet(box, { x: x - r, y: y - r, w: 2 * r, h: 2 * r })
      })
      let found = choose(1)
      for (const room of [0.7, 0.45]) if (covers(found)) found = choose(room)
      const none = !keeps && covers(found) && hovered !== id && selected !== id && focused !== id, { w } = found.box
      const best = keeps ? { x: middle.x + name.dx - w / 2, y: middle.y + name.dy - h / 2, w, h } : found.box
      name.room = found.room
      const dx = best.x + w / 2 - middle.x, dy = best.y + h / 2 - middle.y
      // to another side it does not go over the circles: it fades there and appears here
      const away = Math.hypot(dx - name.dx, dy - name.dy) > LEAP, jumps = !name.placed || calm.matches || name.shown < 0.05
      if (!away || jumps) Object.assign(name, { dx: away ? dx : near(name.dx, dx, dt, 90), dy: away ? dy : near(name.dy, dy, dt, 90), placed: true })
      name.shown = ease(name.shown, none || (away && !jumps) ? 0 : 1, dt, 60)
      name.box = { x: middle.x + name.dx - w / 2, y: middle.y + name.dy - h / 2, w, h }
      if (!none) done.push({ ...best, x: best.x - 8, w: w + 16 })
    }
  }

  const side = (a: Point, b: Point, c: Point) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) > 0
  const passes = (a: Point, b: Point, c: Point, d: Point) => side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b)

  // Asked thousands of times in one frame, so it makes nothing new.
  function crosses(a: Point, b: Point, { x, y, w, h }: Box): boolean {
    if (Math.max(a.x, b.x) < x || Math.min(a.x, b.x) > x + w || Math.max(a.y, b.y) < y || Math.min(a.y, b.y) > y + h) return false
    const dx = b.x - a.x || 1e-9, dy = b.y - a.y || 1e-9
    const left = (x - a.x) / dx, right = (x + w - a.x) / dx, top = (y - a.y) / dy, bottom = (y + h - a.y) / dy
    return Math.max(0, Math.min(left, right), Math.min(top, bottom)) < Math.min(1, Math.max(left, right), Math.max(top, bottom))
  }

  function drawNames(): void {
    for (const [id, { group, box, lit, shown, room }] of named()) {
      const style = nameFace(group), crew = names.has(id), lead = dots.get(group.lead ?? ''), grown = (lead?.grow ?? 0) * (id === hovered || id === selected ? 1 : loudness(alone.has(id), lead?.node.member?.state))
      const colour = crew ? mix(colourOf(id), palette.ink!, hovered === id ? 0.45 : 0.18) : mix(palette[`hue-${group.colour}`]!, palette.ink!, 0.25)
      const text = hovered === id ? cut(group.name, style, root.clientWidth - 24) : cut(group.name, style, nameRoom() * room), half = widthOf(text, style) / 2
      const tag = goalTag(id), lines = parseFloat(style.split(' ')[1]!) * 1.35
      write(text, hovered === id ? between(box.x + box.w / 2, half + 12, root.clientWidth - half - 12) : box.x + box.w / 2, box.y + lines * 0.74, style, colour, lit * shown * grown, groundOf(id))
      if (tag) write(tag, box.x + box.w / 2, box.y + lines + tagHeight() * 0.74, tagFace(), palette['ink-2']!, lit * shown * grown, groundOf(id))
      if (id !== selected && id !== focused) continue
      ctx.fillStyle = id === focused ? css(palette.working!) : css(colour, lit * shown * grown)
      ctx.fillRect(box.x, box.y + box.h, box.w, 2)
    }
  }

  // Those whose words matter most now: who waits for the owner, who has failed, the chosen one, and then whoever has spoken last.
  // Whoever is among them stays for a while, or they would change places with every word.
  function loudest(): Set<string> {
    const price = ({ node: { id, member } }: Dot) => {
      const { state, voice } = member!
      if (state === 'you') return 4e15
      if (state === 'failed') return 3e15
      return isBusy(member!) ? (hostOf(selected) === id ? 2e15 : 0) + (voice?.at ?? 0) + (loud.has(id) ? 20_000 : 0) : -1
    }
    return new Set(living().filter(({ node }) => node.member).map(dot => ({ id: dot.node.id, price: price(dot) })).filter(({ price }) => price >= 0).sort((a, b) => b.price - a.price).slice(0, LOUD).map(({ id }) => id))
  }

  const isBusy = ({ state }: GraphMember) => state === 'working' || state === 'checking'

  // What stands under a circle when the live work is shown. That somebody is ready, or waits for his turn, is seen on the circle itself.
  // `long`: for those who have two lines. `live`: these words will soon be others.
  function newsOf(dot: Dot, now: number): ReturnType<typeof wordsOf> & { long?: string, live?: boolean } {
    const text = wordsOf(dot.node), { member, duty } = dot.node
    if (!member) return text
    const state = stateLine({ ...member, signalAt: heardOf(member) || undefined }, Date.now()), busy = isBusy(member) && !state.startsWith(tr('Молчит')), voice = busy ? voiceLine(member.voice) : undefined
    const before = dot.phrase
    if (voice) dot.phrase = steady(before, voice, READ, now)
    else delete dot.phrase
    if (before && dot.phrase && before !== dot.phrase && !calm.matches) dot.words = 0
    const whole = [state, voice ?? doingLine(member)].filter(Boolean).join('. ')
    if (busy) {
      const words = dot.phrase?.text ?? doingLine(member) ?? state
      return { ...text, whole, words: wordy() ? words : '', long: words, live: voice !== undefined }
    }
    if (isBusy(member) || member.state === 'waiting') return { ...text, whole, words: state, long: state }
    if (member.state === 'you' || member.state === 'failed') return { ...text, whole, words: state, long: wordy() ? whole : state }
    return { ...text, whole, words: member.state === 'idle' && duty && !tiny() ? text.words : '' }
  }

  // The words of a circle stand on that side of it where they cover the least.
  let saying: Dot[] = [] // whose words are on the screen
  function drawLabels(now: number, dt: number): void {
    if (!looks) return saying.forEach(drawSaid)
    if (lively) loud = loudest()
    saying = []
    const { k } = camera, size = titleSize(), room = between(118 * k, 92, 210), area = open()
    const edge = edges(area, 6)
    const [titles, lines, small] = [face(size, 600), face(size * 0.92), face(size * 0.88)]
    const circles = settled()
    const wiring = settledLines().map(line => ({ ...line, price: line.kind === 'relay' ? 1 : line.kind === 'link' ? lively ? 160 : 60 : 30 }))
    const called = named().map(([, { box }]) => box), taken: (Box & { of?: Dot })[] = !lively ? [] : [
      ...living().flatMap(dot => [...dot.moons.values()].flatMap(moon => boxesOf(dot, moon)).map(box => ({ ...box, of: dot }))),
      ...labels(),
    ]
    const pressed = ({ pressed = 0 }: Dot) => pressed > now ? pressed : 0
    const ranked = living().map(dot => {
      const { member, source, crew } = dot.node, state = member?.state
      const asked = dot.node.id === hovered || dot.node.id === focused || dot === drag?.dot || (!crew && dot.node.id === selected)
      return {
        dot, asked, rank: asked ? 9 : dot.node.id === selected ? 8 : source ? (source.state === 'error' ? 3 : 0.5) : crew ? RANK[state!] + (member!.role === 'lead' ? 0.5 : 0) : 0,
        // The names stand first, and what somebody says looks for its place around them: its words are many, but they have more places to choose from. If they have found none, the names and its own helpers give way.
        turn: !lively || asked ? 3 : crew && !matters(dot.node) ? 1 : pressed(dot) ? 2 : 0,
        ...asked ? { title: true, words: dot !== drag?.dot } : speaks(dot.node, k),
      }
    }).filter(({ dot, title }) => title || dot.title > 0).sort((a, b) => b.turn - a.turn || pressed(b.dot) - pressed(a.dot) || b.rank - a.rank)

    for (const { dot, asked, title, words } of ranked) {
      const { x, y } = onScreen(dot.body), state = dot.node.member?.state ?? 'idle', around = state === 'you' ? YOU : Math.max(3, skirt(dot) - 3), // the words have a little air of their own
        r = sized(dot) + (gathered(dot.node.id) ? Math.max(9, around) : !dot.node.source ? around : dot.node.id === selected ? 10 : 6)
      const text: ReturnType<typeof newsOf> = lively ? newsOf(dot, now) : wordsOf(dot.node), { colour, long, live } = text, urgent = matters(dot.node), count = lively ? countOf(dot, now) : undefined
      const must = lively ? asked || (dot.lit > 0.5 && (urgent || (k > 0.7 && dot.node.member?.role === 'lead'))) : urgent
      const said = text.words ? asked ? wrap(text.whole ?? text.words, lines, 240, 4) : [cut(text.words, lines, room)] : []
      const more = text.more && (asked || (k > (lively ? 4 : 2.6) && dot.node.crew)) ? [cut(text.more, small, asked ? 240 : room)] : []
      const w = (texts: string[], style: string) => Math.max(0, ...texts.map(text => widthOf(text, style)))
      // what is too far for any of its words is not asked about them
      const reach = r + 330, close = (box: Box) => box.x < x + reach && box.x + box.w > x - reach && box.y < y + reach && box.y + box.h > y - reach
      const [boxes, signs, rounds] = [taken.filter(box => close(box) && !(box.of === dot && pressed(dot))), called.filter(close), circles.filter(({ dot: other, box }) => other !== dot && close(box))]
      const ways = wiring.filter(({ from, to }) => close({ x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), w: Math.abs(from.x - to.x), h: Math.abs(from.y - to.y) }))
      // `wide`: the place kept for words that come and go, so that the name does not jump with each of them
      const look = (heading: string[], { rows, tail, wide = 0, deep = rows.length }: { rows: string[], tail: string[], wide?: number, deep?: number }, count = '') => {
        const last = count ? widthOf(heading.at(-1)!, titles) + GAP + widthOf(count, lines) : 0
        const width = Math.max(w(heading, titles), last, w(rows, lines), w(tail, small), wide), h = size * 1.22 * (heading.length + deep + tail.length)
        const all = (!wide && !long ? lively ? MORE_SIDES : SIDES : AROUND).map(side => {
          const [sx, sy, first, off = 0] = side, far = r + off
          const box: Box = {
            x: x - width / 2 + sx * (sy ? far * 0.5 + width / 2 : far + 4 + width / 2),
            y: y - h / 2 + sy * (sx ? far * 0.75 + 2 + h / 2 : far + 1 + h / 2), w: width, h,
          }
          if (lively && sy) box.x = between(box.x, area.x, Math.max(area.x, area.x + area.w - width))
          const beside = { x: box.x - 6, y: box.y - 4, w: width + 12, h: h + 8 }
          const out = Math.max(0, edge.left - box.x, box.x + width - edge.right, area.y - 6 - box.y, box.y + h - area.y - area.h - 6)
          let bad = out && (lively ? 600 + out * 12 : 200 + out * 5), cost = first - (side === dot.side ? 10 : 0)
          for (const other of boxes) if (meet(box, other)) bad += 200
          for (const other of signs) if (meet(box, other)) urgent && !lively ? cost += 60 : bad += lively ? 400 : 200
          for (const { dot: other, box: round } of rounds) {
            const over = meet(box, round)
            if (over) bad += other.node.ai ? 80 : 300 + (lively ? Math.min(300, over * 0.3) : 0)
            else if (meet(beside, round)) cost += 25 // it would be taken for the words of that one
          }
          let over = 0
          for (const { a, b, from, to, price } of ways) if (crosses(from, to, box)) over += a === dot.node.id || b === dot.node.id ? price * 2 : price
          cost += lively ? Math.min(over, 340) : over // any number of lines is better than other words
          return { heading, count, rows, tail, side, box, bad, cost: cost + bad }
        })
        return all.reduce((best, one) => one.cost < best.cost ? one : best)
      }
      // Whoever matters now never stays without a name: it may take two lines, and at worst lie over something.
      const short = cut(text.title, titles, room)
      const tall = wrap(text.title, titles, Math.min(room, Math.max(widthOf(text.title, titles) * 0.6, w(text.title.split(' '), titles))), 2)
      const headings = asked ? [wrap(text.title, titles, 240, 2)] : short !== text.title ? [tall, [short]] : urgent ? [[short], tall] : [[short]]
      const full = { rows: said, tail: more }, none = { rows: [], tail: [] }, beside = count && !count.inside ? count.beside : ''
      // The words of whoever is at work are never dropped: when it is tight, there is only less of them, and the bare name when even that would lie over others.
      const bodies = !words || !said.length ? [...asked ? [full] : [], none] : asked ? [full, ...lively ? [{ rows: wrap(text.whole ?? text.words, lines, 150, 5), tail: more }, { rows: [cut(long ?? text.words, lines, 150)], tail: [] }] : []] : long
        ? [...loud.has(dot.node.id) ? [240, room].map(room => ({ rows: wrap(long, lines, room, 2), tail: more, ...(live && { wide: room, deep: 2 }) })) : [], ...live ? [240, room].map(room => ({ rows: [cut(long, lines, room)], tail: more, wide: room })) : [full], ...pressed(dot) ? [none] : []] : [full, none]
      let found: ReturnType<typeof look> | undefined
      for (const count of beside ? [beside, ''] : ['']) for (const body of lively ? bodies : [...words ? [full] : [], ...asked ? [] : [none]]) for (const [i, heading] of headings.entries()) {
        if (found && !found.bad && (!lively || !i)) break
        const one = look(heading, body, count)
        one.cost += lively ? i * 30 : 0
        if (one.bad ? must && (!found || one.cost < found.cost) : !found || found.bad || one.cost < found.cost) found = one
      }
      const best = found
      // Those before it, and the helpers, did not know of these words when they looked for their places. They look once more, but not for ever.
      if (!best?.bad) delete dot.tries
      else if (lively && (dot.tries = (dot.tries ?? 0) + 1) < 4) {
        due = Math.min(due, now + 220)
        if (!pressed(dot)) dot.pressed = now + 60_000
      }
      // words that move with their circles only pile up
      const calmDown = dot === drag?.dot ? hint.hidden : dot.grow > 0.85 && !(world.heat && Math.hypot(dot.body.vx, dot.body.vy) * k > 0.8)
      const fits = title && best !== undefined && calmDown
      if (best) taken.push({ ...best.box, x: best.box.x - 5, w: best.box.w + 10 })
      const [dx, dy] = best ? [best.box.x + best.box.w / 2 - x, best.box.y - y] : [0, 0]
      const away = dot.off !== undefined && Math.hypot(dx - dot.off.x, dy - dot.off.y) > LEAP, jumps = calm.matches || dot.title < 0.05
      if (fits && (!away || jumps)) {
        dot.off = dot.off && !away ? { x: near(dot.off.x, dx, dt, 70), y: near(dot.off.y, dy, dt, 70) } : { x: dx, y: dy }
        if (urgent && dot.side !== best.side) moving = true // the names have to look around once more
        Object.assign(dot, { side: best.side, said: best })
      }
      const stays = fits && (!away || jumps)
      dot.title = ease(dot.title, stays ? 1 : 0, dt, stays ? 110 : 60)
      dot.words = ease(dot.words, stays && best.rows.length + best.tail.length ? 1 : 0, dt, stays ? 110 : 60)
      dot.colour = colour
      if (dot.title < 0.02 || !dot.off) continue
      saying.push(dot)
      drawSaid(dot)
    }
  }

  function drawSaid(dot: Dot): void {
    const size = titleSize(), [titles, lines, small] = [face(size, 600), face(size * 0.92), face(size * 0.88)]
    const at = seat(dot), shine = dot.lit * dot.grow, ground = groundOf(dot.node.crew), middle = at.x + dot.off!.x, lean = Math.sign(dot.side![0]), { heading, count: number, rows, tail, box } = dot.said!
    const row = (text: string, line: number, style: string, colour: RGB, alpha: number) =>
      write(text, middle - lean * (box.w - widthOf(text, style)) / 2, line, style, colour, alpha, ground)
    let line = at.y + dot.off!.y + size * 0.95
    heading.forEach((text, i) => {
      if (number && i === heading.length - 1) {
        const [one, two] = [widthOf(text, titles), widthOf(number, lines)], all = one + GAP + two, left = middle - lean * (box.w - all) / 2 - all / 2
        write(text, left + one / 2, line, titles, palette.ink!, dot.title * shine, ground)
        write(number, left + all - two / 2, line, lines, palette['ink-3']!, dot.title * shine, ground)
      } else row(text, line, titles, palette[dot.node.crew ? 'ink' : 'ink-2']!, dot.title * shine)
      line += size * 1.22
    })
    for (const text of rows) { row(text, line, lines, palette[dot.colour!]!, dot.words * shine); line += size * 1.2 }
    for (const text of tail) { row(text, line, small, palette['ink-3']!, dot.words * shine); line += size * 1.2 }
  }

  // ---------- buttons for the keyboard and for those who do not see the canvas ----------

  const AREA = 'area:'
  const signOf = (fence: Fence | undefined) => fence?.signs[0] && shifted(fence.signs[0])
  const signAt = (at: Point) => [...fences.values()].findLast(({ signs }) => signs.some(sign => inside(shifted(sign), at, 4)))
  const buttons = new Map<string, HTMLButtonElement>()

  function drawMarks(): void {
    const now = Date.now(), wanted: [id: string, label: string][] = []
    const goalsByCrew = new Map(activeGoals(graph).flatMap(goal => goal.crews.map(crew => [crew, goal] as const)))
    for (const crew of graph!.crews) {
      const goal = goalsByCrew.get(crew.id)
      wanted.push([crew.id, [tr`Команда ${crew.name}`, crewLine(crew, now), crewPhrase(crew), goal && tr`Общее дело: ${goal.text}`].filter(Boolean).join('. ')])
      for (const { id, member, source } of net.nodes) {
        if (split(id)[0] !== crew.id) continue
        if (source) wanted.push([id, [tr`Задачи приходят отсюда: ${source.name}`, source.words, source.note].filter(Boolean).join('. ')])
        if (!member) continue
        const spent = spentBy(member)
        wanted.push([id, [member.title, stateLine(member, now), (lively && isBusy(member) && voiceLine(member.voice)) || doingLine(member), spent && tr`Токенов: ${spent.replace(/\.$/, '')}`, tr`Отвечает: ${member.duty}`, [member.agent, member.model].filter(Boolean).join(', ')].filter(Boolean).join('. ')])
        for (const { id: name, helper, gone } of dots.get(id)?.moons.values() ?? []) if (helper && !gone) wanted.push([name, tr`${helper.name}. ${helperLine(helper)}. Помогает: ${member.title}`])
      }
    }
    for (const { id, ai } of net.nodes) if (ai) wanted.push([id, [ai.name, ai.service, ai.short || (ai.busy ? tr('Работает') : tr('Свободен'))].filter(Boolean).join('. ')])
    if (!readonly) for (const line of net.edges) if (line.links) wanted.push([line.id, tr`Связь. ${linkWords(line).title}`])
    if (asks) for (const { area } of fences.values()) wanted.push([AREA + area.id, tr`Область ${area.name}`])

    for (const [id, button] of buttons) if (!wanted.some(([other]) => other === id)) { button.remove(); buttons.delete(id) }
    wanted.forEach(([id, label], i) => {
      let button = buttons.get(id)
      if (!button) {
        buttons.set(id, button = html('button', ''))
        button.type = 'button'
        if (id.startsWith(AREA)) button.dataset.area = id.slice(AREA.length)
        else button.dataset[wires.get(id)?.line.links ? 'link' : 'id'] = id
      }
      if (picked.has(id)) button.setAttribute('aria-pressed', 'true')
      else button.removeAttribute('aria-pressed')
      if (id === split(id)[0] && goalCrews.has(id)) button.dataset.goal = 'true'
      else delete button.dataset.goal
      if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label)
      if (marks.children[i] !== button) marks.insertBefore(button, marks.children[i] ?? null)
    })
  }

  // The buttons and the bubble go with what they belong to.
  function follow(): void {
    for (const [id, button] of buttons) {
      const dot = dots.get(id), wire = wires.get(id), host = dots.get(hostOf(id)!), moon = host?.moons.get(id)
      const middle = wire && middleOf(wire)
      const box = moon ? { x: seat(host!).x + moon.x - 9, y: seat(host!).y + moon.y - 9, w: 18, h: 18 } : dot ? boxOf(dot) : middle ? { x: middle.x - 12, y: middle.y - 12, w: 24, h: 24 } : names.get(id)?.box ?? (id.startsWith(AREA) ? signOf(fences.get(id.slice(AREA.length))) : undefined)
      if (!box) continue
      const place = `translate(${box.x.toFixed(1)}px, ${box.y.toFixed(1)}px)`
      if (button.style.transform !== place) button.style.transform = place
      const [w, h] = [`${Math.round(box.w)}px`, `${Math.round(box.h)}px`]
      if (button.style.width !== w) button.style.width = w
      if (button.style.height !== h) button.style.height = h
    }
    const wire = bubble && wires.get(bubble.line)
    if (!wire) return
    const { x, y } = middleOf(wire), area = open(), w = bubble!.box.offsetWidth, h = bubble!.box.offsetHeight
    const left = between(x - w / 2, area.x, Math.max(area.x, area.x + area.w - w))
    const top = between(y - h - 14 < area.y ? y + 14 : y - h - 14, area.y, Math.max(area.y, area.y + area.h - h))
    bubble!.box.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`
  }

  const middleOf = ({ a, b }: Wire): Point => { const [p, q] = [seat(a), seat(b)]; return { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 } }

  // ---------- links ----------

  function linkWords({ a, b, oneWay, links }: Line): { title: string, notes: string[] } {
    const [one, two] = [a, b].map(id => graph!.crews.find(crew => crew.id === split(id)[0])?.name ?? '')
    const notes = graph!.links.filter(({ id }) => links!.includes(id)).flatMap(({ note }) => note ?? [])
    return { title: oneWay ? tr`«${two}» знает итоги «${one}»` : tr`«${one}» и «${two}» в курсе друг друга`, notes: [...new Set(notes)] }
  }

  function openBubble(line: Line): void {
    closeBubble()
    const box = html('div', 'bubble', root), { title, notes } = linkWords(line)
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-label', tr('Связь команд'))
    html('p', 'title', box).textContent = title
    for (const note of notes) html('p', 'note', box).textContent = note
    const button = html('button', '', box)
    button.type = 'button'
    button.textContent = tr('Разорвать связь')
    button.addEventListener('click', () => {
      const { links } = wires.get(line.id)?.line ?? {}
      closeBubble()
      if (links) options.onUnlink?.(links)
    })
    bubble = { box, line: line.id }
    wake()
  }

  function closeBubble(): void {
    const inside = bubble?.box.contains(active())
    bubble?.box.remove()
    if (inside) buttons.get(bubble!.line)?.focus()
    bubble = undefined
  }

  // Inside a shadow root the document sees only its host.
  const active = () => (root.getRootNode() as Document | ShadowRoot).activeElement
  const crewOf = (id: string | undefined): string | undefined => id === undefined ? undefined : names.has(id) ? id : dots.get(hostOf(id)!)?.node.crew
  // a helper goes everywhere with its agent
  const hostOf = (id: string | undefined): string | undefined => id === undefined || dots.has(id) ? id : helperOf(id)?.[0] ?? id
  const linked = (one: string, two: string) => net.edges.some(({ a, b, links }) => links && [a, b].every(id => [one, two].includes(split(id)[0]!)))

  // ---------- hands ----------

  const on = <K extends keyof HTMLElementEventMap>(name: K, run: (event: HTMLElementEventMap[K]) => void) =>
    root.addEventListener(name, run, { signal: stop.signal, passive: false })
  const point = ({ clientX, clientY }: { clientX: number, clientY: number }): Point => {
    const { left, top } = root.getBoundingClientRect()
    return { x: clientX - left, y: clientY - top }
  }

  function circleAt(at: Point, room: number, fits: (dot: Dot) => boolean = () => true): Dot | undefined {
    const away = (dot: Dot) => { const { x, y } = seat(dot); return Math.hypot(x - at.x, y - at.y) - sized(dot) }
    return living().filter(dot => fits(dot) && dot.lit > 0.1 && away(dot) < room).sort((a, b) => away(a) - away(b))[0]
  }
  function moonAt(at: Point, room: number): { dot: Dot, id: string } | undefined {
    if (!lively) return undefined
    for (const dot of living()) for (const moon of dot.moons.values()) {
      const { x, y } = seat(dot), { label } = moon
      if (moon.gone || !(Math.hypot(x + moon.x - at.x, y + moon.y - at.y) < 7 + room || (label && wordsAt(dot, moon) && inside(label, { x: at.x - x, y: at.y - y })))) continue
      return { dot, id: moon.helper ? moon.id : dot.node.id }
    }
    return undefined
  }
  const passAt = (at: Point) => options.onPass && [...handed.values()].findLast(({ box }) => box && inside(box, at, 4))
  const nameAt = (at: Point, room = 4) => [...names].find(([, { box }]) => inside(box, at, room))?.[0]

  function lineAt(at: Point, room: number): Line | undefined {
    return net.edges.find(({ a, b, links }) => {
      if (!links) return false
      const [p, q] = [seat(dots.get(a)!), seat(dots.get(b)!)]
      const t = between(((at.x - p.x) * (q.x - p.x) + (at.y - p.y) * (q.y - p.y)) / ((q.x - p.x) ** 2 + (q.y - p.y) ** 2 || 1), 0, 1)
      return Math.hypot(p.x + t * (q.x - p.x) - at.x, p.y + t * (q.y - p.y) - at.y) < room
    })
  }

  // ---------- the set, the menu and the work for a spare one ----------

  const asks = !readonly && options.onMenu !== undefined
  const gives = () => !readonly && drag?.dot.node.ai !== undefined && !drag.dot.node.ai.outside && !drag.many && options.onAssign !== undefined

  // Says it only when it has changed.
  function keep(ids: string[]): void {
    if (ids.length === picked.size && ids.every(id => picked.has(id))) return
    picked = new Set(ids)
    drawMarks()
    wake()
    options.onPick?.(ids)
  }
  // What is done with a set is done with whole crews, so a crew is gathered by any of its people.
  const circlesOf = (id: string) => { const crew = crewOf(id); return net.nodes.filter(node => node.id === id || (crew !== undefined && node.crew === crew)).map(node => node.id) }
  const several = () => new Set([...picked].map(id => crewOf(id) ?? id)).size > 1

  function toggle(id: string): void {
    const ids = circlesOf(id)
    keep(ids.every(id => picked.has(id)) ? [...picked].filter(id => !ids.includes(id)) : [...new Set([...picked, ...ids])])
  }

  function stretch(at: Point): void {
    const { path, caught } = loop!, last = path.at(-1)!
    if (Math.hypot(at.x - last.x, at.y - last.y) >= 3) path.push(at)
    loop!.shape = loopOf([...path, at])
    if (loop!.shape.length > 4) loop!.shape = path
    caught.clear()
    for (const dot of living()) if (within(seat(dot), loop!.shape)) circlesOf(dot.node.id).forEach(id => caught.add(id))
    wake()
  }

  const kindOf = ({ node }: Dot) => node.source ? 'source' : node.crew ? 'member' : 'spare'

  function targetAt(at: Point, touch: boolean): MenuTarget {
    const world = inWorld(at), many: MenuTarget = { kind: 'many', ids: [...picked], world }, all = (ids: string[]) => several() && ids.length > 0 && ids.every(id => picked.has(id))
    const one = (kind: MenuTarget['kind'], ...ids: string[]): MenuTarget => ({ kind, ids, world })
    const dot = moonAt(at, touch ? 10 : 4)?.dot ?? circleAt(at, touch ? 16 : 6)
    if (dot) return all([dot.node.id]) ? many : one(kindOf(dot), dot.node.id)
    const crew = nameAt(at)
    if (crew) return all(circlesOf(crew)) ? many : one('crew', crew)
    const service = [...signs].find(([, { box, lit }]) => lit > 0.5 && inside(box, at, 4))?.[0]
    if (service) return one('service', ...net.nodes.filter(node => bunchOf(node) === service).map(({ id }) => id))
    const line = lineAt(at, touch ? 16 : 7)
    if (line) return one('link', ...line.links!)
    const area = areaAt(at, touch ? 12 : 6)
    if (area) return one('area', area)
    const boxes = [...picked].flatMap(id => { const dot = dots.get(id); return dot ? boxOf(dot) : [] })
    const [left, top] = [Math.min(...boxes.map(({ x }) => x)), Math.min(...boxes.map(({ y }) => y))]
    const around = { x: left, y: top, w: Math.max(...boxes.map(({ x, w }) => x + w)) - left, h: Math.max(...boxes.map(({ y, h }) => y + h)) - top }
    return several() && inside(around, at) ? many : one('empty')
  }

  // By its name or by its line.
  function areaAt(at: Point, room: number): string | undefined {
    const { x, y } = { x: at.x - camera.x, y: at.y - camera.y }
    return (signAt(at) ?? [...fences.values()].find(({ loops }) => loops.some(points => points.some((a, i) => aside({ x, y }, a, points.at(i - 1)!).far < room))))?.area.id
  }

  function ask(target: MenuTarget, at: Point): void {
    closeBubble()
    const { left, top } = root.getBoundingClientRect()
    options.onMenu!(target, { x: left + at.x, y: top + at.y })
  }

  // From the keyboard: about the circle, the name or the line in focus, or else about the set or the whole graph.
  function askFocused(): void {
    const { id: name, link, area } = (active() as HTMLElement | null)?.dataset ?? {}, id = hostOf(name)
    const dot = dots.get(id ?? ''), wire = wires.get(link ?? ''), fence = fences.get(area ?? ''), free = open()
    const box = dot ? boxOf(dot) : names.get(id ?? '')?.box ?? signOf(fence)
    const at = wire ? middleOf(wire) : box ? { x: box.x + box.w * 0.8, y: box.y + box.h * 0.8 } : { x: free.x + free.w / 2, y: free.y + free.h / 2 }
    const world = inWorld(dot ? seat(dot) : at)
    const ids = wire?.line.links ?? (id ? [id] : area ? [area] : [...picked])
    const many = id !== undefined && several() && circlesOf(id).every(id => picked.has(id))
    ask(many ? { kind: 'many', ids: [...picked], world } : { kind: wire ? 'link' : dot ? kindOf(dot) : id ? 'crew' : area ? 'area' : ids.length ? 'many' : 'empty', ids, world }, at)
  }

  const fingers = new Map<number, Point>()
  // `loop`: it will outline as soon as it moves. With the tool on it may begin on a circle too
  let press: { at: Point, camera: Camera, dot?: Dot, moon?: string, pass?: Handed, name?: string, moved: boolean, touch: boolean, loop: boolean } | undefined
  let holding = 0 // the timer of a finger that rests
  let asked = false // the menu has been asked for, and what the browser still says about the same press or key is not another request
  let tap: { at: Point, time: number, crew?: string, empty: boolean } | undefined
  let parked: Point | undefined // where the pointer has stood since a link was made
  let spread: { far: number, middle: Point } | undefined

  // `here`: they stay where the hand has left them, and otherwise go home. Only to look at, the crew itself takes its own back.
  function drop(here = false): void {
    if (!drag) return
    const was = drag
    for (const { dot } of was.set) delete dot.body.held
    drag = undefined
    hint.hidden = true
    if (readonly) world.heat = Math.max(world.heat, 0.35)
    else if (here) put(was)
    else sendHome(was.homes)
    wake()
  }

  function hover(id: string | undefined): void {
    if (hovered === id) return
    hovered = id
    wake()
  }

  function choose(id: string | undefined): void {
    selected = id
    wake()
    options.onSelect?.(id)
  }

  function zoomTo(crew: string): void {
    const team = teamOf(crew)
    if (team.length) { stance = 'own'; aim = around(team, 2.1); wake() }
  }

  function sendHome(homes: Map<string, Point>): void {
    for (const [id, home] of homes) {
      const dot = dots.get(id)
      if (!dot) continue
      const from = inWorld(seat(dot))
      Object.assign(dot.body, { ...home, vx: 0, vy: 0 })
      if (!calm.matches) dot.slide = { x: from.x - home.x, y: from.y - home.y }
    }
  }

  function grab(at: Point, touch: boolean, shift: boolean): void {
    const pass = passAt(at), moon = pass ? undefined : moonAt(at, touch ? 10 : 4)
    const dot = pass ? undefined : moon?.dot ?? circleAt(at, touch ? 16 : 6), name = dot || pass ? undefined : nameAt(at)
    // a crew taken by its name is taken by its lead
    press = { at, camera, dot: dot ?? dots.get(names.get(name ?? '')?.group.lead ?? ''), moon: moon?.id, pass, name, moved: false, touch, loop: !readonly && (tool || (shift && !dot)) }
    if (stance === 'own') aim = undefined
  }

  const pinched = () => {
    const [a, b] = [...fingers.values()] as [Point, Point]
    return { far: Math.hypot(a.x - b.x, a.y - b.y) || 1, middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }
  }

  on('pointerdown', event => {
    asked = false
    if (event.button || (event.target as Element).closest('.bubble')) return
    const at = point(event), touch = event.pointerType !== 'mouse'
    root.setPointerCapture(event.pointerId)
    fingers.set(event.pointerId, at)
    root.classList.remove('reached')
    closeBubble()
    clearTimeout(holding)
    if (fingers.size === 2) {
      drop()
      press = loop = undefined
      spread = pinched()
    } else if (fingers.size === 1) {
      grab(at, touch, event.shiftKey)
      if (touch && asks) holding = window.setTimeout(() => {
        if (!press || press.moved) return
        asked = true
        press = tap = undefined
        ask(targetAt(at, true), at)
      }, HOLD)
    }
  })

  on('pointermove', event => {
    const at = point(event)
    if (!fingers.has(event.pointerId)) {
      if (parked && Math.hypot(at.x - parked.x, at.y - parked.y) < 4) return
      parked = undefined
      const pass = passAt(at)
      const id = pass || (event.target as Element).closest('.bubble') ? undefined : moonAt(at, 4)?.id ?? circleAt(at, 6)?.node.id ?? nameAt(at) ?? (readonly ? undefined : lineAt(at, 7)?.id)
      hover(id)
      root.classList.toggle('over', id !== undefined || pass !== undefined)
      root.classList.toggle('outlining', !readonly && (tool || event.shiftKey))
      return
    }
    fingers.set(event.pointerId, at)
    if (spread && fingers.size === 2) {
      const next = pinched(), k = between(camera.k * next.far / spread.far, 0.08, 5), by = k / camera.k
      move({ k, x: next.middle.x - (spread.middle.x - camera.x) * by, y: next.middle.y - (spread.middle.y - camera.y) * by }, true)
      spread = next
      return
    }
    if (!press) return
    if (!press.moved && Math.hypot(at.x - press.at.x, at.y - press.at.y) < (press.touch ? 9 : 4)) return
    if (!press.moved) {
      press.moved = true
      clearTimeout(holding)
      if (!press.loop) root.classList.add('pulling')
      if (press.loop) loop = { path: [press.at], shape: [], caught: new Set(), more: event.shiftKey || press.touch } // a finger has no Shift, and every next loop adds
      else if (press.dot && !press.dot.gone) {
        const from = inWorld(press.at)
        const { node } = press.dot, many = !readonly && picked.size > 1 && picked.has(node.id)
        // The lead takes his whole crew along, and so does its name.
        const all = many ? living().filter(({ node }) => picked.has(node.id)) : !readonly && net.groups.some(({ lead }) => lead === node.id) ? teamOf(node.crew!) : [press.dot]
        const set = all.map(dot => { const { x, y } = inWorld(seat(dot)); return { dot, dx: x - from.x, dy: y - from.y } })
        if (!readonly && world.heat) glide(new Map(living().map(dot => [dot.node.id, inWorld(seat(dot))])))
        for (const { dot } of set) delete dot.slide
        const groups = new Set(all.map(({ body }) => body.group))
        drag = { dot: press.dot, many, set, homes: new Map((readonly ? world.bodies.filter(({ group }) => groups.has(group)) : all.map(({ body }) => body)).map(({ id, x, y }) => [id, { x, y }])) }
        if (readonly) for (const other of world.bodies) other.free = groups.has(other.group)
      }
    }
    if (loop) stretch(at)
    else if (drag) pull(at)
    else if (!press.dot) move({ k: press.camera.k, x: press.camera.x + at.x - press.at.x, y: press.camera.y + at.y - press.at.y }, true)
  })

  // A standing work counts as the one whose it is.
  const agentOf = (dot?: Dot) => dot?.node.source ? net.edges.find(({ b, kind }) => kind === 'source' && b === dot.node.id)?.a : dot?.node.id

  function pull(at: Point): void {
    const { dot, set, many } = drag!, { x, y } = inWorld(at)
    for (const { dot, dx, dy } of set) Object.assign(dot.body, { x: x + dx, y: y + dy, held: true })
    const mine = dot.node.source ? undefined : dot.node.crew, gift = gives()
    const over = readonly || many || (!mine && !gift) ? undefined
      : agentOf(circleAt(at, 16, other => (gift ? other.node.crew !== undefined : other.node.member !== undefined) && other.node.crew !== mine)) ?? [...names.keys()].find(id => id !== mine && inside(names.get(id)!.box, at, 8))
    const known = over !== undefined && !gift && linked(mine!, crewOf(over)!)
    Object.assign(drag!, { over, known })
    hint.hidden = !over
    if (over) {
      const target = dots.get(over), project = `«${names.get(crewOf(over)!)!.group.name}»`
      hint.textContent = known ? tr('Эти команды уже связаны') : !gift ? tr`Отпустите, чтобы связать с ${project}`
        : tr`Отпустите, чтобы отдать ему ${target ? tr`роль «${target.node.member!.title}»` : tr('работу')} в ${project}`
      const name = names.get(crewOf(over)!)!.box, box = target ? boxOf(target) : name, gap = 14 + box.w * 0.13
      const above = Math.min(box.y - gap, name.y < box.y && name.y > box.y - 90 ? name.y - 6 : Infinity) - hint.offsetHeight
      hint.style.transform = `translate(${between(box.x + box.w / 2 - hint.offsetWidth / 2, 8, root.clientWidth - hint.offsetWidth - 8)}px, ${above > 8 ? above : box.y + box.h + gap}px)`
    }
    wake()
  }

  on('pointerup', event => {
    if (!fingers.delete(event.pointerId)) return
    const at = point(event), was = press
    root.classList.remove('pulling')
    clearTimeout(holding)
    press = undefined
    if (spread) {
      // the finger that stays goes on moving the graph
      spread = undefined
      const [left] = fingers.values()
      if (left) press = { at: left, camera, moved: true, touch: true, loop: false }
      return
    }
    if (loop) {
      const { caught, more } = loop
      loop = undefined
      wake()
      return keep([...new Set([...more ? picked : [], ...caught])])
    }
    if (drag) {
      const from = drag.dot.node.crew, to = drag.known ? undefined : crewOf(drag.over)
      const { dot, over } = drag, gift = gives() && over !== undefined
      drop(over === undefined)
      if (gift) {
        hover(undefined)
        parked = at
        return options.onAssign!(dot.node.id, over!)
      }
      if (from && to) {
        hover(undefined)
        parked = at
        options.onLink?.(from, to)
      }
      return
    }
    if (!was || was.moved) return
    if (was.touch) hover(undefined)
    if (was.pass && !tool && !event.shiftKey) {
      const { crew, from, to, said } = was.pass
      return said ? options.onWord?.(said.link, said.id) : options.onPass!(crew, from, to)
    }
    if (tap && event.timeStamp - tap.time < 380 && Math.hypot(at.x - tap.at.x, at.y - tap.at.y) < 30 && tap.crew) {
      zoomTo(tap.crew)
      tap = undefined
      return
    }
    const id = was.name ?? was.dot?.node.id
    if (id && !readonly && (event.shiftKey || tool)) return toggle(id)
    if (was.moon) return choose(was.moon)
    const line = id || readonly ? undefined : lineAt(at, was.touch ? 16 : 7)
    const sign = !id && !line && signAt(at) !== undefined, empty = !id && !line && !sign
    const again = tap?.empty && empty && event.timeStamp - tap.time < 380 && Math.hypot(at.x - tap.at.x, at.y - tap.at.y) < 30
    tap = { at, time: event.timeStamp, crew: crewOf(id), empty }
    if (sign && asks) return ask(targetAt(at, was.touch), at)
    if (sign || (empty && event.shiftKey)) return
    if (again && !readonly && options.onNew) {
      tap = undefined
      return options.onNew(inWorld(at))
    }
    if (line) return asks ? ask(targetAt(at, was.touch), at) : openBubble(line)
    if (empty) keep([])
    choose(id)
  })

  on('pointercancel', event => {
    fingers.delete(event.pointerId)
    root.classList.remove('pulling')
    clearTimeout(holding)
    press = spread = loop = undefined
    drop()
    wake()
  })

  // Escape calls off what the hand is doing, wherever the keyboard is.
  addEventListener('keydown', event => {
    if (event.key !== 'Escape' || (!drag && !loop)) return
    event.stopPropagation()
    root.classList.remove('pulling')
    const homes = readonly ? drag?.homes : undefined
    press = loop = undefined
    drop()
    if (homes) sendHome(homes)
    wake()
  }, { signal: stop.signal, capture: true })

  // The right button, ctrl with the left one on a Mac, and a key that the browser takes for them.
  on('contextmenu', event => {
    if (!asks) return
    event.preventDefault()
    if (asked || press?.touch || press?.moved || (event.target as Element).closest('.bubble')) return
    // on a Mac this press goes on as the one of the left button
    for (const id of fingers.keys()) if (root.hasPointerCapture(id)) root.releasePointerCapture(id)
    fingers.clear()
    press = tap = undefined
    ask(targetAt(point(event), false), point(event))
  })
  // the finger goes up over a menu that has just opened there, and must not press it
  on('touchend', event => { if (asked && event.cancelable) event.preventDefault() })
  on('pointerleave', () => hover(undefined))

  // Real presses are handled above; this one comes from a keyboard or a screen reader.
  on('click', event => {
    const { id, link, area } = (event.target as Element).closest<HTMLElement>('.marks button')?.dataset ?? {}
    if (event.detail || (!id && !link && !area)) return
    if (area || (link && asks)) return askFocused()
    if (id) return event.shiftKey && !readonly ? toggle(hostOf(id)!) : choose(id)
    openBubble(wires.get(link!)!.line)
    bubble!.box.querySelector('button')!.focus()
  })

  on('wheel', event => {
    if ((event.target as Element).closest('.bubble')) return
    event.preventDefault()
    const step = event.deltaY * (event.deltaMode ? 16 : 1)
    zoomAt(Math.exp(-between(step, -120, 120) * (event.ctrlKey ? 0.01 : 0.0022)), point(event), event.ctrlKey)
  })

  // Safari reports a trackpad pinch only this way
  let pinch = 1
  root.addEventListener('gesturestart', event => { event.preventDefault(); pinch = 1 }, { signal: stop.signal })
  root.addEventListener('gesturechange', event => {
    event.preventDefault()
    if (fingers.size) return
    const { scale, clientX, clientY } = event as Event & { scale: number, clientX: number, clientY: number }
    zoomAt(scale / pinch, point({ clientX, clientY }), true)
    pinch = scale
  }, { signal: stop.signal })

  on('keydown', event => {
    if (event.key === 'Escape') {
      if (bubble) return closeBubble()
      return picked.size ? keep([]) : choose(undefined)
    }
    asked = false
    if (asks && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
      event.preventDefault()
      askFocused()
      asked = true
      return
    }
    const way = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key]
    if (way) {
      event.preventDefault()
      const from = aim ?? camera
      return move({ k: from.k, x: from.x + way[0]! * 80, y: from.y + way[1]! * 80 })
    }
    if (event.metaKey || event.ctrlKey) return
    if (event.key === '+' || event.key === '=') view.zoom(1.25)
    else if (event.key === '-') view.zoom(0.8)
    else if (event.key === '0') view.fit()
  })

  let tabbed = false
  addEventListener('keydown', event => { if (event.key === 'Tab') tabbed = true }, { signal: stop.signal, capture: true })
  addEventListener('pointerdown', () => { tabbed = false }, { signal: stop.signal, capture: true })
  on('focusin', event => {
    const target = event.target as HTMLElement
    // the browser scrolls a focused element into view; here the camera does it
    root.scrollTo(0, 0)
    marks.scrollTo(0, 0)
    focused = target.matches(':focus-visible') ? target.dataset.id : undefined
    // Escape gives the focus back to the graph after a menu of the mouse too, and only the one who came by Tab needs a frame around it
    root.classList.toggle('reached', target === root && tabbed)
    const dot = dots.get(hostOf(focused) ?? '') ?? dots.get(names.get(focused ?? '')?.group.lead ?? '')
    if (dot) show([dot])
    wake()
  })
  on('focusout', () => { focused = undefined; wake() })

  // Moves the picture only as far as it takes to see these circles.
  function show(some: Dot[]): void {
    if (stance !== 'own' || !some.length) return
    const from = aim ?? camera, area = open(), box = extent(some, from.k)
    const shift = (at: number, size: number, low: number, room: number) => size > room ? low + (room - size) / 2 - at : between(0, low - at, low + room - size - at)
    aim = { k: from.k, x: from.x + shift(box.x + from.x, box.w, area.x, area.w), y: from.y + shift(box.y + from.y, box.h, area.y, area.h) }
  }

  // A turned phone or a very different window gets another shape of the picture, a panel over a part of it does not.
  const watcher = new ResizeObserver(() => {
    if (graph && root.clientHeight && reshaped(shape)) {
      shape = root.clientWidth / root.clientHeight
      world.aspect = aspect()
      world.stretch = longer(world.aspect)
      world.heat = 0.6
      for (const body of world.bodies) body.free = true
    }
    wake()
  })
  watcher.observe(root)
  const sight = new IntersectionObserver(entries => {
    inSight = entries.at(-1)!.isIntersecting
    if (inSight) wake()
  })
  sight.observe(root)
  // the window may go to a screen with other pixels
  const sharpen = () => matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => { wake(); sharpen() }, { once: true, signal: stop.signal })
  sharpen()
  const clock = setInterval(() => { if (graph) { drawMarks(); wake() } }, 20_000)
  dark.addEventListener('change', readColours, { signal: stop.signal })
  // The words have a rim of the ground, and after a change of the theme it must not be the old one.
  const themed = new MutationObserver(readColours)
  themed.observe(document.documentElement, { attributeFilter: ['data-theme', 'data-font'] })
  stop.signal.addEventListener('abort', () => themed.disconnect())
  document.addEventListener('visibilitychange', () => { last = 0; wake() }, { signal: stop.signal })
  readColours()
  fence(options.areas ?? [])

  // Whether there is anything to tell besides what a graph has always had. An older daemon says nothing of it, and the picture stays as it was.
  const tells = ({ task, members, edges }: GraphCrew) => Boolean(task?.course || task?.spent || members.some(({ voice, spent, helpers }) => voice || spent || helpers) || edges.some(({ last }) => last))
  const liven = () => { lively = Boolean(parts && graph?.crews.some(tells)) }

  const view: GraphView = {
    update(next) {
      const first = !graph, list = changes(graph, next)
      graph = next
      goalCrews = goalCrewIds(next)
      goalLinks = goalLinkIds(next)
      liven()
      readColours()
      rebuild(first)
      play(list)
      if (first) { aim = target(); if (aim) camera = aim }
      wake()
    },
    select(id) {
      selected = id
      if (stance === 'own') {
        const dot = dots.get(hostOf(id) ?? ''), team = teamOf(split(id)[0] ?? ''), area = open(), box = extent(team, camera.k)
        show(!team.length || box.w > area.w || box.h > area.h ? dot ? [dot] : [] : team)
      } else stance = id ? 'chosen' : 'whole'
      wake()
    },
    fit() {
      stance = 'whole'
      seen = undefined
      wake()
    },
    zoom(factor) {
      const { x, y, w, h } = open()
      zoomAt(factor, { x: x + w / 2, y: y + h / 2 })
    },
    spare(show) {
      withSpare = show
      if (graph) rebuild(false)
      wake()
    },
    outline(on) {
      tool = on && !readonly
      root.classList.toggle('outlining', tool)
    },
    pick(ids) {
      picked = new Set(readonly ? [] : ids.flatMap(circlesOf))
      if (graph) drawMarks()
      wake()
    },
    grid(next) {
      kind = next
      wake()
    },
    areas(list) {
      fence(list)
      if (graph) drawMarks()
      wake()
    },
    place(crew, at) {
      plans.set(crew, { ...at })
      if (!teamOf(crew).length) return
      // it has come before its place was known
      const stood = new Map(living().map(dot => [dot.node.id, inWorld(seat(dot))]))
      settle(world)
      stand(crew, at)
      glide(stood)
      placedNow(new Set([crew]))
    },
    rearrange(crew) {
      const mine = (id: string) => crew === undefined || split(id)[0] === crew
      for (const id of pins) if (mine(id)) pins.delete(id)
      if (graph) rebuild(false, mine)
      wake()
    },
    keep() {
      halt(world)
      for (const { id } of net.groups) pins.add(id)
      placedNow(new Set(net.groups.map(({ id }) => id)))
    },
    mark(at) {
      if (at) {
        const from = aim ?? camera, area = open(), room = 70, { x, y } = { x: at.x * from.k + from.x, y: at.y * from.k + from.y }
        marked = { at: { ...at }, stance: marked?.stance ?? stance }
        stance = 'own'
        aim = { k: from.k, x: from.x + between(x, area.x + room, area.x + area.w - room) - x, y: from.y + between(y, area.y + room, area.y + area.h - room) - y }
      } else if (marked) {
        stance = marked.stance
        marked = undefined
      }
      wake()
    },
    reveal(id) {
      const dot = dots.get(hostOf(id)!), some = dot ? [dot] : teamOf(id), area = open()
      if (!some.length) return
      const { k } = around(some, between(camera.k, 1, 2)), x = some.reduce((sum, { body }) => sum + body.x, 0) / some.length, y = some.reduce((sum, { body }) => sum + body.y, 0) / some.length
      stance = 'own'
      aim = { k, x: area.x + area.w / 2 - x * k, y: area.y + area.h / 2 - y * k }
      wake()
    },
    shown(next) {
      parts = next
      liven()
      if (!next.passes) handed.clear()
      for (const { moons } of dots.values()) moons.clear()
      if (graph) drawMarks()
      wake()
    },
    live(list) {
      if (!graph || !parts) return
      for (const { step, helper, voice, spent } of list) net.nodes.forEach((node, i) => {
        const { member } = node, dot = dots.get(node.id)
        if (!dot || member?.task !== step) return
        const old = member.helpers ?? [], helpers = helper && (old.some(({ id }) => id === helper.id) ? old.map(other => other.id === helper.id ? helper : other) : [...old, helper])
        // the graph itself is not ours to change
        dot.node = net.nodes[i] = { ...node, member: { ...member, ...(voice && { voice }), ...(spent && { spent }), ...(helpers && { helpers }) } }
        lively = true
      })
      drawMarks()
      wake()
    },
    destroy() {
      stop.abort()
      clearTimeout(holding)
      watcher.disconnect()
      sight.disconnect()
      clearInterval(clock)
      clearTimeout(timer)
      cancelAnimationFrame(frameId)
      root.replaceChildren()
      root.classList.remove('graph', 'over', 'pulling', 'reached', 'outlining')
      delete root.dataset.still
    },
  }
  return view
}

function html<K extends keyof HTMLElementTagNameMap>(tag: K, name: string, parent?: Element): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = name
  parent?.append(node)
  return node
}
