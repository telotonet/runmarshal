/// <reference lib="dom" />
import { english, tr } from './language.ts'
import type { Graph, GraphMember, NodeState } from '../src/types.ts'
import { decisions } from './desk.ts'
import { moment, span } from './graph.ts'
import { tab } from './kept.ts'
import { current, local, machines, snapshot, type Machine } from './peers.ts'
import { button, el, plural, redraw } from './parts.ts'

// One place where the owner sees everything that waits for him on every machine. He is not to read chats:
// a line here says what happened, where, and what to do, and it leads only to that machine and that work.
// The rules below are plain functions over a graph, so a test can check them without a page.

export type Kind = 'ask' | 'accept' | 'fail' | 'source' | 'stall' | 'offline'
export type Filter = 'all' | 'me' | 'fail' | 'stall'

/** The word in front of the line. */
export const SIGN: Record<Kind, string> = {
  ask: tr('Вопрос'), accept: tr('Приёмка'), fail: tr('Сбой'), source: tr('Источник'), stall: tr('Молчит'), offline: tr('Нет связи'),
}
/** The shape of the dot: the colour only helps. */
const SHAPE: Record<Kind, NodeState> = { ask: 'you', accept: 'checking', fail: 'failed', source: 'failed', stall: 'waiting', offline: 'failed' }
/** Questions first: a work stands still until he answers. */
const RANK: Record<Kind, number> = { ask: 0, accept: 1, fail: 2, source: 3, stall: 4, offline: 5 }

export const FILTERS: [Filter, string][] = [['all', tr('Все')], ['me', tr('Ждут меня')], ['fail', tr('Сбои')], ['stall', tr('Молчат')]]

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
/** The same silence the graph itself calls "молчит". */
export const SILENT = 5 * MINUTE
/** How often a machine is read again while all is well; a machine that does not answer waits longer. */
export const PACE = 8 * 1000, TICK = 700, SOFT = 4, BACKOFF = 5 * MINUTE

const HELD = 'baton-decisions-held'

export interface Signal {
  /** This exact event: "отложить" holds it, a new event of the same work is a new id. */
  id: string
  /** The work it is about: everything else about the same work goes behind this line. */
  job: string
  kind: Kind
  /** What happened, in the owner's words. */
  text: string
  /** Which work or which machine it is about. */
  where: string
  machine: Machine
  host: string
  /** What the line offers to do. */
  do: string
  /** Where in that machine it leads; empty for a machine that is not answering. */
  target: string
  /** Since when it waits. */
  wait: string
  /** What to sort by: the moment it began to wait. */
  at: number
  /** What else about the same work stands behind this line. */
  other: string
  more: number
}

/** What is known about one machine: its graph, or why it could not be read. */
export interface Row { machine: Machine, graph?: Graph, error?: string, errorAt?: number }

export interface Decisions { update(graph: Graph): void, destroy(): void }

export const hostOf = (machine: Machine): string => machine === local ? tr('Здесь') : machine.name

/** The last moment anything was heard from this agent, himself or through his helpers. */
export function heard(member: GraphMember): number {
  return Math.max(member.since ?? 0, member.signalAt ?? 0, member.voice?.at ?? 0, ...(member.helpers ?? []).map(({ voice, since }) => Math.max(since ?? 0, voice?.at ?? 0)))
}

/** The work a target speaks of, so that several reasons about one work make one line. */
export function jobOf(graph: Graph, target: string, text: string): string {
  const inbox = /^inbox:(.+)$/.exec(target)?.[1], goal = /^goal:(.+)$/.exec(target)?.[1]
  if (inbox) return 'task:' + inbox
  if (goal) return 'goal:' + goal
  const source = /^(.+)\/source:(.+)$/.exec(target)
  if (source) return 'source:' + source[2]
  const member = /^(.+)\/(.+)$/.exec(target)
  if (member) return 'task:' + (graph.crews.find(c => c.id === member[1])?.members.find(m => m.id === member[2])?.task ?? target)
  // What has no work of its own, a broken AI for example, is told apart by its own words.
  return target.endsWith(':') ? 'note:' + text.slice(0, 60) : 'task:' + target
}

function waited(at: number | undefined, now: number): [number, string] {
  // Fresh is not worth a word of its own: the line is new and that is enough.
  if (at === undefined) return [now, '']
  return [at, now - at >= MINUTE ? tr`ждёт ${span(now - at)}` : '']
}

/** What crews themselves ask of the owner: an answer, an acceptance, a work that has stopped. */
export function asked(machine: Machine, graph: Graph, now: number): Signal[] {
  const inbox = graph.crews.flatMap(c => c.inbox), goals = graph.goals ?? []
  return decisions(graph).map(item => {
    const kind: Kind = item.tone === 'you' ? 'ask' : item.tone === 'checking' ? 'accept' : 'fail'
    // The word of the kind is in front of the line already, so the text does not repeat it.
    const text = (kind === 'accept' ? item.text.replace(/^ждёт приёмки:\s*/i, '') : '') || item.text
    const goal = /^goal:(.+)$/.exec(item.target)?.[1]
    const [at, wait] = waited(goal ? goals.find(g => g.id === goal)?.at : inbox.find(i => i.id === item.target.slice(6))?.at, now)
    return {
      id: `${machine.id}|${item.target}|${item.tone}|${text}${at === now ? '' : '|' + at}`,
      job: machine.id + '|' + jobOf(graph, item.target, text),
      kind, text, where: item.title, machine, host: hostOf(machine), do: item.action, target: item.target, wait, at, other: '', more: 0,
    }
  })
}

/** Where work was supposed to come by itself and stopped coming. */
export function broken(machine: Machine, graph: Graph, now: number): Signal[] {
  return (graph.sources ?? []).filter(s => s.state === 'error' || s.state === 'late').map(source => ({
    id: `${machine.id}|source|${source.id}|${source.state}|${source.note ?? source.words}${source.lastAt ? '|' + source.lastAt : ''}`,
    job: machine.id + '|source:' + source.id,
    kind: 'source',
    text: source.note || source.words,
    where: source.name,
    machine, host: hostOf(machine),
    do: source.state === 'error' ? tr('Разобрать') : tr('Посмотреть'),
    target: `${source.crew}/source:${source.id}`,
    wait: source.lastAt ? tr('проверка была ') + moment(source.lastAt, now) : '',
    at: source.lastAt ?? now,
    other: '', more: 0,
  }))
}

/** Agents that work and have given no sign of life for a long time. */
export function stalled(machine: Machine, graph: Graph, now: number, mute = SILENT): Signal[] {
  const rows: Signal[] = []
  for (const crew of graph.crews) {
    for (const member of crew.members) {
      // The check is baton's own command, not an agent, and it cannot be silent in this sense.
      if (member.role === 'check' || !['working', 'checking'].includes(member.state)) continue
      const last = heard(member)
      if (!last || now - last < mute) continue
      rows.push({
        id: `${machine.id}|silent|${crew.id}/${member.id}|${member.task ?? ''}|${member.since ?? ''}`,
        job: machine.id + '|task:' + (member.task ?? crew.id + '/' + member.id),
        kind: 'stall',
        text: [member.title, member.model || member.agent].filter(Boolean).join(' · '),
        where: crew.task?.title || crew.name,
        machine, host: hostOf(machine),
        do: tr('Посмотреть'),
        target: crew.id + '/' + member.id,
        wait: tr('молчит ') + span(now - last),
        at: last,
        other: '', more: 0,
      })
    }
  }
  return rows
}

/** A machine whose graph could not be read: everything on it is out of sight. */
export function lost(machine: Machine, error: string | undefined, errorAt: number | undefined, now: number): Signal[] {
  if (!error) return []
  return [{
    id: machine.id + '|offline|' + error,
    job: machine.id + '|machine',
    kind: 'offline',
    text: error === tr('Нет связи') ? tr('Граф не читается — машина не отвечает') : error,
    where: machine === local ? tr('Этот компьютер') : machine.name,
    machine, host: hostOf(machine),
    do: tr('Открыть машину'),
    target: '',
    wait: errorAt ? tr('пропал ') + span(now - errorAt) + tr(' назад') : '',
    at: errorAt ?? now,
    other: '', more: 0,
  }]
}

/** Everything that waits, without taking repeats away yet. */
export function reasons(rows: Row[], now: number, mute = SILENT): Signal[] {
  return ordered(rows.flatMap(row => row.graph
    ? [...asked(row.machine, row.graph, now), ...broken(row.machine, row.graph, now), ...stalled(row.machine, row.graph, now, mute)]
    : lost(row.machine, row.error, row.errorAt, now)))
}

/** One work says one line: the strongest reason stands in front, the rest goes behind it. */
export function merge(items: Signal[]): Signal[] {
  const jobs = new Map<string, Signal[]>()
  for (const item of items) jobs.set(item.job, [...(jobs.get(item.job) ?? []), item])
  return [...jobs.values()].map(group => {
    const first = group.reduce((best, item) => RANK[item.kind] < RANK[best.kind] || (RANK[item.kind] === RANK[best.kind] && item.at < best.at) ? item : best)
    const rest = group.filter(item => item !== first)
    return { ...first, other: [...new Set(rest.map(item => SIGN[item.kind]))].join(' · '), more: rest.length }
  })
}

/** Questions, then what waits for the acceptance, then failures; the longest waiting goes in front. */
export function ordered(items: Signal[]): Signal[] {
  return [...items].sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.at - b.at || a.where.localeCompare(b.where, english ? 'en' : 'ru'))
}

/** Lines the owner reads now: repeats taken away, what he has pushed aside left out. */
export function lines(items: Signal[]): Signal[] {
  return ordered(merge(items))
}

/** Everything that waits, ready to be read: one line about a work. */
export function signals(rows: Row[], now: number, mute = SILENT): Signal[] {
  return lines(reasons(rows, now, mute))
}

export function matches(kind: Kind, filter: Filter): boolean {
  if (filter === 'all') return true
  if (filter === 'me') return kind === 'ask' || kind === 'accept'
  if (filter === 'stall') return kind === 'stall'
  return kind === 'fail' || kind === 'source' || kind === 'offline'
}

/** What the owner has pushed aside for an hour, and what he has not seen while it was hidden. */
export function split(items: Signal[], until: Record<string, number>, now: number): { live: Signal[], held: Signal[] } {
  const live: Signal[] = [], held: Signal[] = []
  for (const item of items) (until[item.id] > now ? held : live).push(item)
  return { live, held }
}

/** What has been held too long is forgotten: it is not to grow over the tab. */
export function prune(until: Record<string, number>, now: number): Record<string, number> {
  return Object.fromEntries(Object.entries(until).filter(([, to]) => to > now))
}

const paths = {
  inbox: 'M3 13l4-9h10l4 9v7H3zm0 0h5l2 3h4l2-3h5',
  send: 'M5 12h14m-7-7 7 7-7 7',
  fold: 'M9 6l6 6-6 6',
}
function icon(name: keyof typeof paths): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const line = document.createElementNS(svg.namespaceURI!, 'path')
  line.setAttribute('d', paths[name])
  svg.append(line)
  return svg
}

/** A number that stands in the name of a button and comes back with the same button. */
const code = (text: string) => Math.abs([...text].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) | 0, 0)).toString(36)

export function mountDecisions(root: HTMLElement, open: (machine: Machine, target: string) => void): Decisions {
  const count = el('span', 'dc-count', '0')
  const note = el('p', 'dc-note')
  const head = el('h2', 'dc-top', icon('inbox'), tr('Решения'), count)
  head.title = tr('Что ждёт вас на всех подключённых машинах')
  const tabs = el('div', 'dc-tabs')
  const list = el('div', 'dc-list')
  const heldWord = el('span', '', tr('Отложено'))
  const heldToggle = button('', 'dc-held-head', () => { opened = !opened; show() })
  heldToggle.append(icon('fold'), heldWord)
  heldToggle.id = 'dc-held'
  const heldRows = el('div', 'dc-held-list')
  const heldBox = el('section', 'dc-held', heldToggle, heldRows)
  const card = el('section', 'dc', head, note, tabs, list, heldBox)
  card.setAttribute('aria-label', tr('Решения со всех машин'))
  heldBox.hidden = true
  root.append(card)

  const readings = new Map<Machine, Omit<Row, "machine">>()
  const pending = new Set<Machine>()
  const next = new Map<Machine, number>()
  const fails = new Map<Machine, number>()
  let filter: Filter = 'all', opened = false, printed = '', until = prune(stored(), Date.now()), lastFill = 0

  /** What this tab has pushed aside, with the moment each of it comes back. */
  function stored(): Record<string, number> {
    try { return JSON.parse(tab.get(HELD) ?? '{}') } catch { return {} }
  }
  function hold(id: string, to: number): void {
    if (to > Date.now()) until = { ...until, [id]: to }
    else delete until[id]
    if (Object.keys(until).length) tab.set(HELD, JSON.stringify(until))
    else tab.drop(HELD)
    show()
  }

  function line(item: Signal, many: boolean, till?: number): HTMLElement {
    const box = el('article', 'dc-row')
    box.dataset.kind = item.kind
    box.dataset.state = SHAPE[item.kind]
    // A machine is named only when there is more than one.
    const where = many && item.kind !== 'offline' ? `${item.where} · ${item.host}` : item.where
    // A machine that does not answer has no work to lead to: its line is only read, and it opens the machine itself.
    const offline = item.kind === 'offline'
    const go: HTMLElement = offline ? el('div', 'dc-go') : button('', 'dc-go', () => open(item.machine, item.target))
    go.id = 'dc-go-' + code(item.id)
    go.title = item.text
    go.append(el('span', 'dc-line', el('i', 'dc-dot'), el('b', '', SIGN[item.kind]), el('small', '', where)), el('p', 'dc-text', item.text))
    if (!offline) go.append(el('span', 'dc-back', item.do, icon('send')))
    const more = item.more ? el('span', 'dc-more', '+' + item.more) : undefined
    if (more) more.title = tr('Здесь же: ') + item.other
    const foot = el('footer', '',
      el('span', 'dc-side', (item.wait || till !== undefined) && el('span', '', till !== undefined ? tr('вернётся через ') + span(Math.max(0, till - Date.now())) : item.wait), more),
      el('span', 'dc-side',
        offline && button(tr('Открыть машину'), 'dc-open', () => open(item.machine, '')),
        till === undefined
          ? button(tr('Отложить'), 'dc-hush', () => hold(item.id, Date.now() + HOUR))
          : button(tr('Вернуть'), 'dc-hush', () => hold(item.id, 0))))
    foot.title = till === undefined ? tr('Не показывать этот случай час') : tr('Показать снова')
    box.append(go, foot)
    return box
  }

  function show(): void {
    const now = Date.now()
    until = prune(until, now)
    for (const machine of readings.keys()) if (!machines.includes(machine)) readings.delete(machine)
    const wait = split(reasons(machines.map(machine => ({ machine, ...readings.get(machine) })), now), until, now)
    const live = lines(wait.live), held = lines(wait.held)
    const shown = live.filter(item => matches(item.kind, filter))
    const seen = Math.max(0, ...[...readings.values()].map(row => row.graph?.at ?? 0))
    const many = machines.length > 1
    count.textContent = String(live.length)
    head.dataset.empty = live.length ? '' : 'yes'
    note.textContent = [machines.map(hostOf).join(' · '), seen ? tr('графы в ') + moment(seen, now) : ''].filter(Boolean).join('   ·   ')
    heldBox.hidden = !held.length
    heldToggle.setAttribute('aria-expanded', String(opened))
    heldWord.textContent = tr('Отложено · ') + plural(held.length, tr('работа'), tr('работы'), tr('работ'))
    // Nothing of what the owner reads has changed: the lines stay where they are, with the focus on them.
    // A minute is in the key so that the words about how long something waits do not grow old.
    const key = JSON.stringify([filter, opened, Math.floor(now / MINUTE), shown.map(item => [item.id, item.kind, item.text, item.do, item.wait, item.more, item.where]), held.map(item => [item.id, until[item.id]])])
    if (key === printed) return
    printed = key
    redraw(tabs, () => FILTERS.map(([id, label]) => {
      const total = live.filter(item => matches(item.kind, id)).length
      const node = button(total ? `${label} ${total}` : label, '', () => { filter = id; show() })
      node.id = 'dc-tab-' + id
      node.dataset.filter = id
      node.setAttribute('aria-pressed', String(id === filter))
      return node
    }))
    redraw(list, () => shown.length
      ? shown.map(item => line(item, many))
      : [el('p', 'dc-empty', filter === 'all' ? tr('Никто не зовёт — работы идут сами') : tr('Под этот фильтр ничего не ждёт'))])
    redraw(heldRows, () => opened ? held.map(item => line(item, many, until[item.id])) : [])
  }

  function visible(): boolean {
    if (typeof document === 'undefined' || document.hidden || !card.isConnected) return false
    // A hidden overview must not ask anything of the machines: it is nobody's business while it is not seen.
    for (let node: HTMLElement | null = root; node; node = node.parentElement) if (node.hidden) return false
    return true
  }

  const words = (e: unknown) => e instanceof TypeError || e instanceof DOMException ? tr('Нет связи') : (e as Error).message
  async function again(machine: Machine): Promise<void> {
    pending.add(machine)
    try {
      readings.set(machine, { graph: await snapshot(machine) })
      fails.set(machine, 0)
    } catch (e) {
      readings.set(machine, { error: words(e), errorAt: Date.now() })
      fails.set(machine, (fails.get(machine) ?? 0) + 1)
    } finally {
      pending.delete(machine)
      const wrong = fails.get(machine) ?? 0
      // A machine that once did not answer is not to be knocked at as often as a living one.
      next.set(machine, Date.now() + (wrong ? Math.min(PACE * 2 ** wrong, BACKOFF) : PACE))
      show()
    }
  }

  function poll(force = false): void {
    if (!visible()) return
    const now = Date.now()
    if (force) lastFill = now
    for (const machine of machines) {
      // The graph of this machine the page already has, and reads are not to pile up over dozens of machines.
      if (machine === current || pending.has(machine) || pending.size >= SOFT) continue
      if (!force && (next.get(machine) ?? 0) > now) continue
      void again(machine)
    }
  }

  let minute = Math.floor(Date.now() / MINUTE)
  const timer = setInterval(() => {
    poll()
    const now = Math.floor(Date.now() / MINUTE)
    // Words about how long something has waited are to stay true without a new event.
    if (now !== minute) { minute = now; show() }
  }, TICK)
  const wake = () => { if (visible() && Date.now() - lastFill > PACE) poll(true) }
  addEventListener('visibilitychange', wake)

  show()
  poll(true)

  return {
    update(graph: Graph) {
      readings.set(current, { graph })
      show()
      // The overview has just opened, or the page went to sleep and woke: the owner is to see the newest.
      if (Date.now() - lastFill > PACE) poll(true)
    },
    destroy() {
      clearInterval(timer)
      removeEventListener('visibilitychange', wake)
      card.remove()
    },
  }
}
