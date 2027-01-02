import { awaits, NOT_TAKEN, REJECTED } from './accept.ts'
import { BY_OWNER, findingsOf, isWork, lastParts, lookers, openStep, planOf, resultOf, roundOf, sideBySide, TAKEN_OFF, UNDONE, weighty, WITH_GOAL } from './crew.ts'
import { clipLine } from './handoff.ts'
import { isReader, ROLES } from './roles.ts'
import { redact } from './secrets.ts'
import type { AllLimits, CheckRun, Course, Leg, NodeState, OwnRole, Pass, Spent, Stop, Task, TaskState } from './types.ts'
import { tr } from '../web/language.ts'

// The course of a task from the plan to the acceptance, and what one member has handed to another. Pure functions of what is in the database. See docs/LIVE.md.

const TITLE = 60
const LABEL = 28
const WHOLE = 300

/** One line for the screen: no keys and not too long. */
export const cut = (text: string | undefined, limit: number): string => clipLine(redact(text ?? ''), limit)

// ---------- states ----------

const STATES: Record<TaskState, NodeState> = { queued: 'next', running: 'working', waiting: 'waiting', done: 'done', failed: 'failed', stopped: 'you' }
// Stopped by the owner's own command or because of his words, so nobody waits for him.
export const byOwner = (task: Task): boolean => [BY_OWNER, UNDONE, REJECTED, NOT_TAKEN, TAKEN_OFF, WITH_GOAL].some(words => task.note?.endsWith(words))
export const stateOf = (task: Task): NodeState => task.state === 'stopped' && byOwner(task) ? 'idle' : task.state === 'done' && awaits(task) ? 'you' : STATES[task.state]
export const isActive = ({ state }: Pick<Task, 'state'>): boolean => state === 'running' || state === 'waiting' || state === 'queued'
export const takenBack = ({ note, copy }: Task): boolean => note === UNDONE || copy?.end === 'rejected'

// ---------- who is who ----------

/** The circle of a role that the owner has made; undefined for the usual three. */
export const ownOf = ({ role }: Pick<Task, 'role'>): string | undefined => role === undefined || Object.hasOwn(ROLES, role) ? undefined : `role:${role}`

/** Step -> id of the member who does it. Corrections belong to whoever made the thing, so that the team does not grow. */
export function placesOf(steps: Task[]): Map<string, string> {
  const place = new Map<string, string>(), builders: Task[] = []
  for (const step of steps) {
    const own = step.step !== 'fix' ? ownOf(step) : undefined
    if (step.step === 'plan') place.set(step.id, 'lead')
    else if (step.step === 'review') place.set(step.id, own ?? 'reviewer')
    // A role has one circle, and one more for every further part of the same task.
    else if (own && ![...place.values()].includes(own)) { builders.push(step); place.set(step.id, own) }
    else if (step.step === 'build' || step.step === 'fix') {
      const author = step.step === 'fix' ? builders.findLast(({ who }) => cut(who, TITLE) === cut(step.who, TITLE)) ?? builders.at(-1) : undefined
      if (!author) builders.push(step)
      place.set(step.id, author ? place.get(author.id)! : `builder:${step.id}`)
    }
  }
  return place
}

// ---------- legs ----------

export type LegsOf = (step: string) => Leg[]

/** They are asked for again and again while one picture is made. */
export function remembered(store: { legs: LegsOf }): LegsOf {
  const known = new Map<string, Leg[]>()
  return step => {
    let legs = known.get(step)
    if (!legs) known.set(step, legs = store.legs(step))
    return legs
  }
}

// ---------- tokens ----------

/** What was read from the cache is left out, as the limit of the owner counts. */
const usedBy = ({ usage, about, partial }: Leg): Spent | undefined => usage && {
  tokens: usage.input - (usage.cached ?? 0) + usage.output, ...(about && { about }), ...(partial && { partial }),
}

export const sumOf = (parts: (Spent | undefined)[]): Spent | undefined => parts.reduce((sum, part) => sum && part ? {
  tokens: sum.tokens + part.tokens, ...((sum.about || part.about) && { about: true }), ...((sum.partial || part.partial) && { partial: true }),
} : sum ?? part, undefined)

/** Of a step from its beginning. `now`: of the run that goes on, fresher than what its leg has. */
export function spentOf(legs: Leg[], now?: Spent): Spent | undefined {
  const known = sumOf(legs.map(leg => leg.endedAt === undefined && now ? now : usedBy(leg)))
  // Somebody has worked and left no number. One that was refused has hardly begun.
  const silent = legs.some(({ usage, endedAt, outcome }) => !usage && endedAt !== undefined && outcome !== 'failed')
  return known && silent ? { ...known, partial: true } : known
}

/** Of a member: corrections are his work too. `step` is one of his. */
export function spentWith(steps: Task[], step: string, legs: LegsOf, now: (step: string) => Spent | undefined): Spent | undefined {
  const place = placesOf(steps), mine = steps.filter(({ id }) => place.has(id) && place.get(id) === place.get(step)).map(({ id }) => id)
  return sumOf((mine.length ? mine : [step]).map(id => spentOf(legs(id), now(id))))
}

// ---------- the course ----------

export interface CourseLook {
  root: Task
  steps: Task[]
  limits: AllLimits
  own?: OwnRole[]
  checking: boolean
  place: Map<string, string> // step -> id of the member who does it
  legs: LegsOf
  spent(step: string): Spent | undefined // of the run that goes on
  ai(leg: Leg): string       // plain name of who had this leg
}

// The first of these is where the task stands.
const NOW: NodeState[] = ['you', 'working', 'checking', 'waiting', 'failed']
const JOINS = tr('Соединяет свою правку с чужой')
const total = (times: number[]): Pick<Stop, 'ms'> => times.length ? { ms: times.reduce((sum, ms) => sum + ms, 0) } : {}

/** Every stop in the order of work. Without stops the page draws no course. */
export function courseOf(look: CourseLook): Course {
  const { root, steps, limits, checking, place, own = [] } = look
  if (!steps.length) return { stops: [] }
  const run = root.checks?.at(-1), back = takenBack(root)
  // Nothing goes on by itself any more, so what is left waits for nobody.
  const ahead: NodeState = back || byOwner(root) || root.state === 'done' ? 'idle' : 'next'
  // Until the check says no, the work is handed in, although its step is over only later.
  const handedIn = ({ id, state }: Task) => state === 'running' && run?.step === id && !run.before && (checking || (run.ok === true && look.legs(id).at(-1)?.id === run.leg))
  const stateNow = (step: Task): NodeState => back ? 'idle' : step.state === 'queued' ? ahead
    : handedIn(step) ? 'done' : checking && step.id === run!.step ? 'checking' : stateOf(step)

  const stops: Omit<Stop, 'n'>[] = []
  const holds = new Map<string, Omit<Stop, 'n'>>() // step -> its stop
  // `shown`: the one of them who has it now.
  const add = (kind: Stop['kind'], title: string, of: Task[], shown: Task, patch: Partial<Stop> = {}) => {
    const state = patch.state ?? stateNow(shown)
    const line = state === 'done' ? resultOf(shown) : state === 'next' || state === 'idle' ? undefined
      : state === 'checking' ? tr('Сначала смотрит, что было до начала') : shown.note ?? (state === 'working' && shown.parent && shown.copy && !shown.copy.end && (shown.copy.behind || shown.copy.moved) ? JOINS : undefined)
    const since = state === 'checking' ? run!.at : state === 'working' ? look.legs(shown.id).findLast(({ endedAt }) => endedAt === undefined)?.startedAt : undefined
    const spent = sumOf(of.map(({ id }) => spentOf(look.legs(id), look.spent(id))))
    // Whoever has it now is the last, even when he had it before too.
    const ais = [...new Set(look.legs(shown.id).map(look.ai).reverse())].reverse()
    const stop: Omit<Stop, 'n'> = {
      id: shown.id, kind, title: cut(title, TITLE), state, member: place.get(shown.id), ...(shown.who && { who: cut(shown.who, TITLE) }), ...(ais.length && { ais }),
      ...(since !== undefined && { since }), ...total(of.flatMap(({ id }) => look.legs(id)).flatMap(({ startedAt, endedAt }) => endedAt === undefined ? [] : endedAt - startedAt)),
      ...(state === 'waiting' && shown.wakeAt !== undefined && { until: shown.wakeAt }), ...(spent && { spent }), ...(line && { line: cut(line, 160) }), ...patch,
    }
    stops.push(stop)
    for (const { id } of of) holds.set(id, stop)
  }

  const plans = steps.filter(({ step }) => step === 'plan'), builds = steps.filter(({ step }) => step === 'build')
  if (plans.length) add('plan', tr('План'), plans, plans.at(-1)!)
  // Until the lead is ready nobody knows what comes next.
  const open = !builds.length
  // A part that is the whole task would only repeat its name.
  const alone = ({ title }: Task) => builds.length === 1 && (title === root.title || title === root.ticket?.key)
  for (const step of builds) add('build', alone(step) ? tr('Работа') : step.title, [step], step)
  // The places of the parts are known from here on.
  for (const { id, after } of builds) if (after) holds.get(id)!.after = after.flatMap(before => stops.indexOf(holds.get(before)!) + 1 || [])
  for (const step of steps) if (isWish(step)) add('wish', step.title, [step], step)

  if (!open) {
    if (root.check !== undefined) stops.push(checkStop(look, ahead))
    const reviews = steps.filter(({ step }) => step === 'review'), fixes = steps.filter(step => step.step === 'fix' && !isWish(step))
    // All who look at the end have one stop, and the first who still looks stands there.
    const looking = roundOf(steps), last = looking.find(({ state }) => state === 'running') ?? looking.find(step => !isSeen(step)) ?? reviews.at(-1), work = steps.findLast(isWork)!
    const again = last && steps.indexOf(work) > steps.indexOf(last)
    const fixing = again && !isWish(work) && !['done', 'idle'].includes(stateNow(work))
    // The owner has asked for something else since then, and that is looked at from the beginning.
    const round = 1 + fixes.filter(fix => steps.indexOf(fix) > steps.findLastIndex(({ step, prompt }) => step === 'fix' && !!prompt)).length
    // What it waits for says more than how much was found.
    const held = again && ['you', 'failed', 'waiting'].includes(stateNow(work))
    const found = again ? roundLine(roundOf(steps.slice(0, steps.indexOf(work)))) : looking.length > 1 && looking.every(isSeen) ? roundLine(looking) : undefined
    const more = { ...(round > 1 && { round }), ...(fixing && { fixing }), ...(found && (!again || (!isWish(work) && !held)) && !back && { line: found }) }
    const [next] = root.state === 'done' ? [] : lookers(root, steps, limits, own)
    if (last && fixing) add('review', tr('Просмотр'), [...reviews, ...fixes], work, more)
    else if (last) add('review', tr('Просмотр'), [...reviews, ...fixes], last, { ...more, ...(again && next && { state: ahead }) })
    else if (next) stops.push({ id: 'review', kind: 'review', title: tr('Просмотр'), state: ahead, member: ownOf(next) ?? 'reviewer' })
    if (root.copy) stops.push(acceptStop(root, ahead))
  }

  // The task may stop when every step of it is over. Then it is seen at whoever was the last to work.
  const end = stateOf(root)
  if (root.state !== 'done' && (end === 'you' || end === 'failed') && !stops.some(({ state, kind }) => state === end && kind !== 'check')) {
    const stop = holds.get(steps.findLast(({ state }) => state !== 'queued')?.id ?? '')
    if (stop) Object.assign(stop, { state: end, line: cut(root.note, 160) })
  }

  // Whoever fell down does not hold back a work that is ready.
  const state = root.state === 'done' ? end === 'you' ? 'you' : undefined : NOW.find(state => stops.some(stop => stop.state === state))
  const turn = stops.indexOf(holds.get(openStep(steps)?.id ?? '')!) // nobody has begun it yet, or it was stopped there
  // Of several the first in the order of work; what a red check has to say is seen where the work is.
  const now = sideBySide(steps) && state ? stops.flatMap(({ state, kind }, index) => NOW.includes(state) && !(kind === 'check' && state === 'failed') ? [index + 1] : []) : []
  const at = now.length > 1 ? now[0]! - 1 : state ? stops.findIndex(stop => stop.state === state) : root.state === 'done' || back ? -1 : stops.findIndex((stop, index) => index >= turn && stop.state !== 'done')
  return { stops: stops.map((stop, index) => ({ n: index + 1, ...stop })), ...(at >= 0 && { at: at + 1 }), ...(now.length > 1 && { now }), ...(open && { open }) }
}

const isWish = ({ step, prompt, news }: Task): boolean => step === 'fix' && (!!prompt || news !== undefined)
// Whoever could not look does not hold the rest back.
const isSeen = (step: Task): boolean => step.state === 'done' || (step.state === 'failed' && isReader(step))

/** What all of them have found together. */
function roundLine(round: Task[]): string {
  const one = round.findLast(step => ownOf(step) === undefined) ?? round.at(-1)!
  if (round.length < 2) return resultOf(one)
  const count = round.flatMap(findingsOf).length
  return `${count ? tr`Замечаний: ${count}` : tr('Замечаний нет')}${/, (не проверено|not checked): \d+$/.exec(resultOf(one))?.[0] ?? ''}`
}

function checkStop({ root, steps, checking, place, legs }: CourseLook, ahead: NodeState): Omit<Stop, 'n'> {
  const runs = (root.checks ?? []).filter(({ before }) => !before), last = runs.at(-1)
  // What has been done after it is not checked yet. Parts that were joined before it lie above and below it.
  const writers = weighty(steps).filter(step => step.step !== 'plan' && !isReader(step))
  const fresh = last && writers.every(({ id, state }) => id === last.step || state === 'done') && !writers.some(({ step, id }, index) => step !== 'build' && id !== last.step && index > writers.findIndex(({ id }) => id === last.step)) ? last : undefined
  const work = steps.find(({ id }) => id === fresh?.step) ?? steps.findLast(isWork)!
  const state = takenBack(root) ? 'idle' : checking && fresh && fresh.ok === undefined ? 'checking' : fresh?.ok ? 'done'
    : fresh?.ok === false && !isActive(root) && !byOwner(root) ? 'failed' : ahead
  return {
    id: 'check', kind: 'check', title: tr('Проверка'), state, member: place.get(work.id), ...(state === 'checking' && { since: fresh!.at }),
    ...total(runs.flatMap(run => run.ok === undefined ? [] : lasted(run, legs(run.step)) ?? [])),
    ...(fresh?.ok !== undefined && state !== 'idle' && { line: fresh.ok ? tr('всё прошло') : tr('не прошла') }),
  }
}

// It begins when the leg is over, and `at` moves to its end.
function lasted({ ms, at, leg }: CheckRun, legs: Leg[]): number | undefined {
  const began = legs.find(({ id }) => id === leg)?.endedAt
  return ms ?? (began === undefined ? undefined : Math.max(0, at - began))
}

function acceptStop(root: Task, ahead: NodeState): Omit<Stop, 'n'> {
  const { copy, state } = root, stop = { id: 'accept', kind: 'accept', title: tr('Приёмка') } as const
  if (takenBack(root) || state !== 'done') return { ...stop, state: takenBack(root) ? 'idle' : ahead }
  if (awaits(root)) return { ...stop, state: 'you' }
  if (root.goal !== undefined && copy!.end !== 'accepted') return { ...stop, state: 'next', line: tr('Примете вместе со всем общим делом') }
  return { ...stop, state: 'done', line: copy!.end !== 'accepted' ? tr('Файлы не менялись, принимать нечего') : copy!.to === 'branch' ? cut(tr`Работа в ветке ${copy!.branch ?? ''}`, 160) : tr('Работа в папке проекта') }
}

// ---------- what is handed over ----------

const many = (count: number, one: string, few: string, lots: string): string =>
  `${count} ${count % 10 === 1 && count % 100 !== 11 ? one : [2, 3, 4].includes(count % 10) && ![12, 13, 14].includes(count % 100) ? few : lots}`
const both = (text: string, whole = ''): Omit<Pass, 'at'> => {
  const label = cut(text, LABEL), all = cut(whole, WHOLE)
  return { text: label, ...(all && all !== label && { whole: all }) }
}

/** What goes along the line when somebody hands the work on. `from` is unset for the check, `run` is set when it takes part. An empty text: the line has no label. */
export function passText(from: Task | undefined, to: Task, run?: CheckRun, files?: number): Omit<Pass, 'at'> {
  if (run?.ok === false && !from) {
    const output = redact(run.output ?? '').replace(/\s+/g, ' ').trim() // what went wrong is said in the end
    return both('Проверка не прошла', output.length > WHOLE ? `…${output.slice(1 - WHOLE)}` : output)
  }
  if (!from) return { text: '' }
  if (run || to.step === 'review') {
    const said = from.answer ? cut(resultOf(from), WHOLE - 40).replace(/\.$/, '') : ''
    return both('Работа готова', [said, files && `Изменено файлов: ${files}`].filter(Boolean).join('. '))
  }
  if (from.step === 'plan') {
    const parts = planOf([from])?.steps
    return parts ? both(`План: ${many(parts.length, 'часть', 'части', 'частей')}`, parts.map(({ title }) => title).join('; ')) : both('Вся задача')
  }
  if (from.step === 'review') {
    const findings = findingsOf(from)
    return findings.length ? both(many(findings.length, 'замечание', 'замечания', 'замечаний'), findings.map(({ text }) => text.replace(/\.$/, '')).join('; ')) : { text: '' }
  }
  return both(resultOf(from), resultOf(from))
}

export interface HandOver extends Pass { from: string, to: string, kind: 'flow' | 'back', step: string } // from, to: members; step: whose turn it is now

/** Everything that has been handed over in a task, the check included. */
export function handOvers({ root, steps, place, legs }: Pick<CourseLook, 'root' | 'steps' | 'place' | 'legs'>): HandOver[] {
  const all: HandOver[] = []
  const add = (from: string, to: string, kind: HandOver['kind'], at: number, step: Task, what: Omit<Pass, 'at'>) => all.push({ from, to, kind, at, step: step.id, ...what })
  // The steps are created together, and each is handed over when somebody starts it.
  steps.forEach((step, index) => {
    const at = legs(step.id)[0]?.startedAt, last = steps[index - 1]
    if (!last || at === undefined) return
    const to = place.get(step.id)!, named = step.after && steps.filter(({ id }) => step.after!.includes(id))
    const from = (before: Task) => place.get(before.id) ?? 'lead'
    // Whoever may begin at once has it from the lead.
    if (step.step === 'build') for (const before of named?.length ? named : named ? [steps.findLast(({ step }) => step === 'plan') ?? last] : [last]) add(from(before), to, 'flow', at, step, passText(before, step))
    // A wish of the owner comes from him, and a reviewer has a part in it only when he has found something too.
    if (step.step === 'fix' && !step.news) for (const before of roundOf(steps.slice(0, index))) if (findingsOf(before).length || (!step.prompt && before === last)) add(from(before), to, 'back', at, step, passText(before, step))
    if (step.step !== 'review') return
    // How many files there are is known only as of now.
    const files = steps.slice(index).every(({ step }) => step === 'review') ? root.changes?.files : undefined
    const writers = named?.length ? named : !named && last.step === 'review' ? [last] : []
    const done = steps.slice(0, index), work = done.findLast(isWork) ?? last
    if (writers.length) for (const before of writers) add(from(before), to, 'flow', at, step, passText(before, step))
    else if (root.check !== undefined || work.step !== 'build') add(root.check !== undefined ? 'check' : from(work), to, 'flow', at, step, passText(work, step, undefined, files))
    // Without a check everybody on whose work nobody has built hands it in himself.
    else for (const before of lastParts(done)) add(from(before), to, 'flow', at, step, passText(before, step, undefined, files))
  })
  // A part that was done in a copy is handed in when it is joined. The last one hands in the whole to the check, see below.
  for (const step of steps) if (step.copy?.end === 'accepted' && root.check !== undefined && !root.checks?.some(run => !run.before && run.step === step.id)) add(place.get(step.id)!, 'check', 'flow', step.copy.endedAt!, step, both('Часть готова', resultOf(step)))
  for (const run of root.checks ?? []) {
    const step = steps.find(({ id }) => id === run.step), builder = place.get(run.step)
    if (run.before || root.check === undefined || !builder || !step) continue
    // `at` of a run moves to its end, while the work was handed over before it.
    // Of several reports of one step only the last is kept.
    const { whole, ...label } = passText(step, step, run), last = run === root.checks!.findLast(other => other.step === run.step)
    add(builder, 'check', 'flow', legs(run.step).find(({ id }) => id === run.leg)?.endedAt ?? run.at, step, { ...label, ...(last && whole && { whole }) })
    if (run.ok === false) add('check', builder, 'back', run.at, step, passText(undefined, step, run))
  }
  return all
}
