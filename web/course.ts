import { english, tr } from './language.ts'
import type { GoalView } from '../src/goal.ts'
import type { Graph, GraphCrew, NodeState, Stop } from '../src/types.ts'
import { spentText } from './choice.ts'
import { doingLine, moment, span, tokensLine, voiceLine } from './graph.ts'
import { openMenu } from './menu.ts'
import { button, el, mark, redraw, type Child } from './parts.ts'
export { mark }

// The course of a task over the graph: what is done, who does what now, what waits and for what.

type Job = NonNullable<GraphCrew['task']>
const OVER: string[] = ['done', 'failed', 'stopped']
const isOver = (crew: GraphCrew) => OVER.includes(crew.task!.state)
const STAYS = 10 * 60_000 // how long the course of a finished task is still shown
const NOW: NodeState[] = ['working', 'checking', 'waiting', 'you', 'failed']

// ---------- words ----------

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const small = (text: string) => text.charAt(0).toLowerCase() + text.slice(1)
export const brief = (ms: number) => ms < 60_000 ? tr('< 1 мин') : span(ms)
export const took = (ms: number) => ms < 60_000 ? tr('меньше чем за минуту') : tr`за ${span(ms)}`

/** When the last work was over: the graph does not say it of the task itself. */
export const endOf = ({ task, members, edges, inbox }: GraphCrew): number =>
  Math.max(task!.startedAt, ...members.map(({ since = 0 }) => since), ...edges.map(({ at = 0 }) => at), ...inbox.map(({ id, at }) => id === task!.id ? at : 0))

const MANY = ['', '', tr('двое'), tr('трое'), tr('четверо'), tr('пятеро'), tr('шестеро'), tr('семеро'), tr('восьмеро')]
/** "Работают трое", when several really work at this moment. */
export function atOnce({ task, members }: GraphCrew): { words: string, names: string } | undefined {
  const { now = [], stops = [] } = task!.course ?? {}, busy = stops.filter(({ n, state }) => now.includes(n) && (state === 'working' || state === 'checking'))
  if (busy.length < 2) return undefined
  return { words: english ? `${busy.length} agents working` : tr`Работают ${MANY[busy.length] ?? busy.length}`, names: busy.map(({ who, member, title }) => who ?? members.find(({ id }) => id === member)?.title ?? title).join(', ') }
}

/** Neighbouring parts that do not stand on each other, as numbers of their places. What they stand on decides, not what they do now. */
export function besides(stops: Stop[]): number[][] {
  const groups: number[][] = []
  stops.forEach(({ after }, i) => {
    const last = groups.at(-1)
    if (!after) return void groups.push([])
    if (last?.length && !last.some(index => after.includes(stops[index]!.n))) last.push(i)
    else groups.push([i])
  })
  return groups.filter(({ length }) => length > 1)
}

/** Where the task is and for how long: "Шаг 3 из 7, идёт 21 мин". */
export function courseLine(crew: GraphCrew, now: number): string {
  const { task, state, inbox } = crew, { course, startedAt, wakeAt, undone, unproven } = task!
  if (undone) return tr('Файлы снова такие, какими были')
  if (task!.state === 'done') {
    const end = endOf(crew), ready = end > startedAt ? tr`Готово ${took(end - startedAt)}` : tr('Готово')
    return inbox.some(({ id }) => id === task!.id) ? tr`${ready}, ждёт вас` : unproven ? tr`${ready}. Проверьте результат` : ready
  }
  const { stops = [], at, open } = course ?? {}
  const step = open ? tr('План ещё пишется') : atOnce(crew) ? atOnce(crew)!.words : at ? tr`Шаг ${at} из ${stops.length}` : ''
  const goes = state === 'you' ? tr('ждёт вас') : task!.state === 'failed' ? tr('не получилось') : task!.state === 'stopped' ? tr('остановлена') : task!.state === 'queued' ? tr('в очереди')
    : task!.state === 'waiting' ? wakeAt && wakeAt > now ? tr`пауза до ${moment(wakeAt, now)}` : tr('пауза') : tr`идёт ${span(now - startedAt)}`
  return capital([step, goes].filter(Boolean).join(', '))
}

/** The line under a stop. `after`: the unfinished ones it stands on, said only of the nearest that waits. `again`: it was over, but the corrections go through it once more. */
export function underStop({ kind, state, ms, since, until, round, fixing, line }: Stop, now: number, after?: number | number[], again = false): string {
  if (state === 'done') return ms === undefined ? '' : brief(ms)
  if (state === 'waiting') return until && until > now ? tr`пауза до ${moment(until, now)}` : tr('пауза')
  if (state === 'you') return tr('ждёт вас')
  if (state === 'failed') return kind === 'check' ? tr('не прошла') : tr('не получилось')
  if (state === 'idle') return tr('остановлен')
  const circle = round ? tr`, круг ${round}` : ''
  if (fixing) return tr`исправляют${circle}`
  // The project is looked at before anybody touches it.
  if (state === 'checking') return kind === 'build' ? tr('сначала проверка') : tr`проверяется${circle}`
  if (state === 'working') return tr`идёт${since && now - since >= 60_000 ? ` ${span(now - since)}` : ''}${circle}`
  if (kind === 'accept') return line ? tr('со всем делом') : tr('за вами')
  return kind === 'check' && line ? line : again ? tr('ещё раз') : after === undefined ? '' : waitsFor([after].flat())
}
const waitsFor = (after: number[]) => after.length > 1 ? tr`ждёт шаги ${after.slice(0, -1).join(', ')} и ${after.at(-1)}` : after.length ? tr`ждёт шаг ${after[0]}` : ''

const isAgain = ({ kind, state }: Stop, stops: Stop[]) => kind === 'check' && state === 'next' && stops.some(({ fixing }) => fixing)

/** The nearest stop that waits for its turn, and the numbers of those it waits for. */
export function nearest(stops: Stop[]): [index: number, ...after: number[]] | undefined {
  if (stops.some(({ after }) => after)) {
    // Whoever has nothing said about it stands on everything before it.
    const held = stops.map(({ state, after }, i) => state !== 'next' ? [] : stops.slice(0, i).filter(other => other.state !== 'done' && (!after || after.includes(other.n))).map(({ n }) => n))
    const index = held.findIndex(({ length }) => length)
    return index < 0 ? undefined : [index, ...held[index]!]
  }
  const index = stops.findIndex(({ state }, i) => state === 'next' && i > 0 && stops[i - 1]!.state !== 'done')
  return index < 0 ? undefined : [index, stops[index - 1]!.n]
}

// ---------- which one ----------

const waits = (graph: Graph, crew: GraphCrew) => crew.state === 'you' || crew.inbox.some(({ id }) => id === crew.task!.id) || graph.attention.some(item => item.crew === crew.id)

/** Crews whose course is worth the place: at work, waiting for the owner, or over a moment ago. */
export const courses = (graph: Graph, now: number): GraphCrew[] =>
  graph.crews.filter(crew => crew.task?.course?.stops.length && (!isOver(crew) || waits(graph, crew) || now - endOf(crew) < STAYS))

/** The chosen one, else the one before until its task is over, else who waits for the owner, else who works. */
export function openOne(graph: Graph, picked: string | undefined, was: string | undefined, now: number): GraphCrew | undefined {
  const all = courses(graph, now).sort((a, b) => Number(b.id === was) - Number(a.id === was))
  return graph.crews.find(({ id, task }) => id === picked && task?.course?.stops.length)
    ?? all.find(crew => crew.id === was && !isOver(crew)) ?? all.find(crew => waits(graph, crew)) ?? all.find(crew => !isOver(crew)) ?? all[0]
}

// ---------- how much fits ----------

// `NOW_NAMED`: the longest words are under the current one.
const WIDE = 80, NAMED = 104, NOW_NAMED = 140, TIGHT = 34, BEAD = 24, DOT = 14

export interface Fit { folded: number, names?: [first: number, last: number], dots?: true }
/** `now`: all current ones, when there are several. `folded`: so many finished ones at the beginning become one mark. `names`: only these are named; unset: all. `dots`: the others have no room even for a number. `bare`: a phone, nothing is named there. */
export function fit(stops: Stop[], at: number | undefined, width: number, bare = false, now: number[] = []): Fit {
  if (width / stops.length >= WIDE && !bare) return { folded: 0 }
  const found = stops.findIndex(({ n }) => n === at), current = found < 0 ? stops.length - 1 : found
  const open = stops.findIndex(({ state }) => state !== 'done'), ready = (until: number) => { const count = Math.min(until, open < 0 ? stops.length : open); return count > 1 ? count : 0 }
  const live = stops.flatMap(({ n }, i) => now.includes(n) ? [i] : []), first = live[0] ?? current, last = live.at(-1) ?? current
  if (bare) return { folded: width / stops.length < BEAD ? ready(current) : 0, names: [first, last], dots: true }
  const around: [number, number] = [Math.max(0, current - 1), Math.min(stops.length - 1, current + 1)]
  const each = ([first, last]: [number, number], hidden: number) => {
    const others = stops.length - (last - first + 1) - hidden + Number(hidden > 0), long = Math.max(1, live.filter(i => i >= first && i <= last).length)
    return others ? (width - NAMED * (last - first + 1 - long) - NOW_NAMED * long) / others : live.length > 1 ? width - NAMED * (last - first + 1 - long) - NOW_NAMED * long : width
  }
  // All that go on now have names as long as there is room, the first of them always.
  const all: [number, number][] = last > first ? [[Math.max(0, first - 1), Math.min(stops.length - 1, last + 1)], ...Array.from({ length: last - first }, (_, i): [number, number] => [first, last - i])] : [around]
  const whole = all.find(names => each(names, 0) >= TIGHT)
  if (whole) return { folded: 0, names: whole }
  const names = all.find(names => each(names, ready(names[0])) >= DOT) ?? [current, current], folded = ready(names[0])
  return { folded, names, ...(each(names, folded) < TIGHT && { dots: true as const }) }
}

// ---------- page ----------

const PHONE = globalThis.matchMedia?.('(max-width: 719px)')

export interface CourseLook { picked?: string, now: number, shown: boolean, goal?: GoalView } // goal: shown in place of the course, see mountGoal()
export interface CourseBlock {
  update(graph: Graph, look: CourseLook): void
  root(): string | undefined // the task whose course is open
  crew(): string | undefined
}

/** What the one at the current stop does this moment. */
export function wordsNow(crew: GraphCrew): string {
  const { members, task } = crew, many = atOnce(crew)
  if (many) return `${many.words}: ${many.names}`
  const { stops = [], at } = task!.course ?? {}, stop = stops.find(({ n }) => n === at), member = members.find(({ id }) => id === stop?.member)
  if (!member || !stop || !NOW.includes(stop.state)) return task!.note ?? ''
  if (stop.kind === 'check') return tr('Идёт проверка проекта')
  if (stop.state === 'checking' && stop.line) return stop.line
  const speaks = member.voice?.text && ['thinks', 'says'].includes(member.voice.kind)
  return `${member.title}${speaks ? '' : ':'} ${small(voiceLine(member.voice) ?? doingLine(member) ?? tr('работает'))}`
}

const chipWords = (crew: GraphCrew, now: number): string => crew.state === 'you' || (crew.task!.state === 'done' && crew.inbox.some(({ id }) => id === crew.task!.id)) ? tr('ждёт вас')
  : small(isOver(crew) || crew.state === 'waiting' ? courseLine(crew, now).replace(/^Шаг .*?, /, '') : courseLine(crew, now).replace(/, идёт .*/, ''))

export function mountCourse(node: HTMLElement, options: { onStop(root: string, stop: string): void, onOpen(root: string): void, onCrew(crew: string): void }): CourseBlock {
  const card = el('div', 'route'), others = el('div', 'others')
  node.append(card, others)
  let graph: Graph | undefined, look: CourseLook = { now: 0, shown: true }
  let crew: GraphCrew | undefined, drawn = '', width = 0

  function stopNode(stop: Stop, course: NonNullable<Job['course']>, { names, dots, folded }: Fit, index: number, after: number[] | undefined, group: number[]): HTMLElement {
    // Nobody holds him, and still he does not begin: he himself says why.
    const idle = stop.after?.length === 0 && stop.state === 'next' ? crew!.members.find(({ id }) => id === stop.member)?.doing : undefined
    const words = underStop(stop, look.now, after, isAgain(stop, course.stops)) || (idle ?? ''), named = !names || (index >= names[0] && index <= names[1])
    const press = button('', 'stop', () => options.onStop(crew!.task!.id, stop.id))
    press.append(mark(stop.state, dots && !named ? '' : String(stop.n)), el('b', '', stop.title), el('small', '', words))
    press.id = `stop-${stop.id}`
    press.title = named ? '' : [stop.title, words].filter(Boolean).join(', ')
    const current = stop.n === course.at || Boolean(course.now?.includes(stop.n)), others = group.filter(other => other !== index).map(other => course.stops[other]!.n)
    press.ariaLabel = [tr`Шаг ${stop.n}${course.open ? '' : tr` из ${course.stops.length}`}`, stop.title, capital(words), others.length > 0 && tr`Одновременно с ${others.length > 1 ? tr('шагами') : tr('шагом')} ${others.join(', ')}`].filter(Boolean).join('. ')
    if (current) press.setAttribute('aria-current', 'step')
    const item = el('li', named ? current ? 'named current' : 'named' : dots ? 'bead' : '', press)
    item.dataset.state = stop.state
    // What is left of the bracket when its beginning is folded.
    const seen = group.filter(index => index >= folded)
    if (seen.length > 1) {
      item.classList.add('beside', ...(index === seen[0] ? ['first'] : index === seen.at(-1) ? ['last'] : []))
      if (index === seen[0]) {
        const label = el('span', 'at-once', tr('одновременно'))
        label.ariaHidden = 'true'
        item.prepend(label)
      }
    }
    return item
  }

  function drawCard(): Child[] {
    const { name, task } = crew!, { title, course, spent, cost } = task!, { stops, at, open } = course!
    const fits = fit(stops, at, width - 32, PHONE?.matches, course!.now), near = nearest(stops), groups = besides(stops)
    const head = button('', 'route-head', () => options.onOpen(task!.id))
    head.id = 'route-head'
    const tokens = spent?.tokens ? tokensLine(spent) : '', [step, goes] = courseLine(crew!, look.now).split(', ')
    head.append(el('b', '', title), el('span', 'where', el('span', 'whose', `${name}. `), el('span', '', step!), goes !== undefined && el('span', 'goes', `, ${goes}`)),
      el('span', 'spent', tokens && el('b', '', tokens), tokens && tr(' токенов'), cost && !cost.unknown && el('small', '', spentText(cost))))
    const folded = fits.folded > 0 && el('li', 'folded', button('', 'stop', () => options.onOpen(task!.id)))
    if (folded) {
      folded.dataset.state = 'done'
      folded.firstElementChild!.append(mark('done'), el('b', '', String(fits.folded)))
      folded.firstElementChild!.ariaLabel = tr`Готово шагов: ${fits.folded}`
    }
    return [head, el('ol', groups.length ? 'stops fan' : 'stops', folded, ...stops.slice(fits.folded).map((stop, i) => stopNode(stop, course!, fits, i + fits.folded, near?.[0] === i + fits.folded ? near.slice(1) : undefined, groups.find(group => group.includes(i + fits.folded)) ?? [])),
      open && el('li', 'unknown', el('span', '', tr('остальные шаги появятся вместе с планом')))), el('p', 'now', el('span', '', wordsNow(crew!)), tokens && el('span', 'cost', tr`${tokens} токенов`))]
  }

  function drawOthers(rest: GraphCrew[]): Child[] {
    if (!rest.length) return []
    const room = Math.max(1, Math.min(3, Math.floor((width - 120) / 290))), shown = rest.slice(0, room), left = rest.slice(room)
    const chip = (other: GraphCrew) => {
      const { stops } = other.task!.course!, press = button('', 'other', () => options.onCrew(other.id))
      const dots = el('span', 'beads', ...(stops.length > 10 ? [] : stops).map(({ state }) => mark(state)))
      press.append(el('b', '', other.name), dots, el('span', '', chipWords(other, look.now)))
      press.id = `course-${other.id}`
      press.dataset.state = other.state
      return press
    }
    const list = (all: GraphCrew[], name: string, text: string) => {
      const press = button(text, name, () => {
        const { left, bottom } = press.getBoundingClientRect()
        openMenu(tr('Другие задачи'), [all.map(other => ({ text: other.name, hint: `${other.task!.title}. ${capital(chipWords(other, look.now))}`, run: () => options.onCrew(other.id) }))], { x: left, y: bottom })
      })
      press.id = `course-${name}`
      return press
    }
    return [el('span', 'about-others', rest.some(other => isOver(other) && other.state !== 'you') ? tr('Другие задачи') : tr('Ещё в работе')), ...shown.map(chip), left.length > 0 && list(left, 'left', tr`Ещё ${left.length}`), list(rest, 'all-others', tr`Ещё задачи: ${rest.length}`)]
  }

  function draw(): void {
    node.hidden = !crew || !look.shown
    if (node.hidden) { drawn = ''; return }
    // The width is known only when the block is seen.
    width = node.clientWidth
    const { goal } = look, rest = courses(graph!, look.now).filter(({ id, task }) => goal ? !goal.parts.some(part => part.task === task!.id) : id !== crew!.id), { name, task, state } = crew!
    const now = JSON.stringify([width, name, state, task, courseLine(crew!, look.now), task!.course!.stops.map(stop => underStop(stop, look.now)), wordsNow(crew!),
      rest.map(other => [other.id, other.name, other.state, other.task!.title, chipWords(other, look.now), other.task!.course!.stops.map(({ state }) => state)])])
    if (now === drawn) return
    drawn = now
    card.dataset.state = state
    redraw(card, drawCard)
    redraw(others, () => drawOthers(rest))
    others.hidden = !rest.length
  }

  // Without a crew the block belongs to a common thing, see mountGoal(), and is not to be hidden here.
  new ResizeObserver(() => { if (crew && !node.hidden && node.clientWidth !== width) draw() }).observe(node)

  return {
    update(next, now) {
      graph = next
      look = now
      crew = openOne(next, now.picked, crew?.id, now.now)
      draw()
    },
    root: () => crew?.task?.id,
    crew: () => crew?.id,
  }
}
