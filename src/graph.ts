import { basename } from 'node:path'
import { awaits, unbegun } from './accept.ts'
import { addCost, rate } from './choice.ts'
import { accountOf, aiOf, candidates, configError, healthKeys, own } from './config.ts'
import { byOwner, courseOf, cut, handOvers, isActive, ownOf, placesOf, remembered, spentOf, stateOf, sumOf, takenBack } from './course.ts'
import type { LegsOf } from './course.ts'
import { beforeOf, crowd, isStuck, lastParts, lookers, openStep, openSteps, resultOf, sideBySide, stuckWords, weighty } from './crew.ts'
import { capital, clipLine, isOurs, NOT_INSTALLED, reasonText, remedy, signWords, when } from './handoff.ts'
import { goalView, goalWaits, isGoalRoot } from './goal.ts'
import type { GoalView } from './goal.ts'
import { isDown, OWNER_FIXES } from './health.ts'
import type { Health } from './health.ts'
import { limitsOf } from './limits.ts'
import type { Live } from './live.ts'
import { agentAllowed, gatewayModel, livingLinks, modelAllowed, plainName, policyOf } from './policy.ts'
import type { Policy } from './policy.ts'
import { readRatings } from './ratings.ts'
import { reportOf } from './report.ts'
import { ownRoles, roleOf } from './roles.ts'
import { skillNames } from './skills.ts'
import { sourcesOf, sourceTroubles } from './sources.ts'
import type { Store } from './store.ts'
import type { AgentConfig, AllLimits, Candidate, Config, Course, Graph, GraphCrew, GraphMember, HealthRow, Helper, JournalEntry, Leg, LimitWindow, NodeState, OwnRole, Reason, Resource, Task, TaskState } from './types.ts'
import { deedWords } from './words.ts'

// What the page and Telegram draw. Everything is read from the database, nothing is remembered here.

const DAY = 24 * 60 * 60_000
const FORGOTTEN = 3 * DAY
const LOW = 0.8
const RECENT = 5
const HELPERS = 12

const plainNames = (config: Config, exclude: string[]): string[] => [...new Set(exclude.map(selector => plainName(config, selector)))]

// ---------- what an agent does, in plain words ----------

const FIRST_WORDS: Record<NonNullable<Task['step']>, string> = {
  look: 'смотрит, нет ли нового', plan: 'читает проект', build: 'начинает работу', review: 'смотрит, что изменилось', fix: 'исправляет замечания',
  agree: 'согласовывает договорённость', joint: 'проверяет части вместе',
}

function doingNow(step: Task, journal: JournalEntry[]): string {
  const last = journal.findLast(entry => entry.kind === 'tool' || entry.kind === 'text')
  if (!last && step.news) return 'читает, что сообщили связанные команды'
  if (!last) return FIRST_WORDS[step.step ?? 'build']
  if (last.kind === 'text') return 'обдумывает'
  return deedWords(last.text)
}

// ---------- a crew ----------

type Speaker = Pick<Live, 'of'>

// The task that is shown: the one in work, else the next in the queue, else the last one.
const current = (all: Task[], roots = all.filter(task => !unbegun(task))): Task | undefined =>
  roots.find(({ state }) => state === 'running') ?? roots.find(({ state }) => state === 'waiting') ?? roots.findLast(isActive) ?? roots[0]
const waits = (task: Task): boolean => awaits(task) || task.asks !== undefined

// The models an agent works through; undefined when it has a model of its own.
function chainOf(config: Config, id: string, policy: Policy): Candidate[] | undefined {
  const agent = aiOf(config, id)?.config
  const chain = agent && gatewayModel(agent)
  return chain === undefined ? undefined : candidates(config, chain, policy)
}

const firstFree = (health: Health, models: Candidate[]): Candidate | undefined =>
  models.find(({ provider, model }) => health.available([`provider:${provider}`, `model:${provider}/${model}`])) ?? models[0]

function modelName(config: Config, health: Health, { agent, model }: Pick<Leg, 'agent' | 'model'>, policy: Policy): string | undefined {
  if (model !== undefined) {
    const [provider, name] = [model.slice(0, model.indexOf('/')), model.slice(model.indexOf('/') + 1)]
    return config.providers[provider]?.models[name]?.name ?? name
  }
  const models = chainOf(config, agent, policy)
  if (!models) return aiOf(config, agent)?.config.model
  const first = firstFree(health, models)
  return first?.spec.name ?? first?.model
}

// Nobody knows which model a run that is over has reached, when none of them has answered.
export function aiName(config: Config, health: Health, leg: Leg, policy: Policy): string {
  const base = aiOf(config, leg.agent)?.base ?? leg.agent
  const lost = leg.model === undefined && leg.endedAt !== undefined && chainOf(config, leg.agent, policy)
  return (lost ? undefined : modelName(config, health, leg, policy)) ?? config.agents[base]?.name ?? base
}

// The circle of whoever does the work, if it is allowed here at all.
function workerId(config: Config, health: Health, { agent, model }: Pick<Leg, 'agent' | 'model'>, policy: Policy): string | undefined {
  if (aiOf(config, agent)?.config.enabled === false || !agentAllowed(config, policy, agent)) return undefined
  const models = chainOf(config, agent, policy)
  // All models of a subscription are one circle.
  if (!models) return `agent:${aiOf(config, agent)!.base}`
  const who = model === undefined ? firstFree(health, models) : models.find(item => `${item.provider}/${item.model}` === model)
  return who && `model:${who.provider}/${who.model}`
}

// The gateway replaces a model that does not answer, and then the reason is another one.
function reasonOf(config: Config, { agent, model }: Leg, pick: Reason): Reason {
  if (model === undefined || own(config.agents, agent) || !chainOf(config, agent, policyOf(config)) || model === agent) return { ...pick, why: cut(pick.why, 240)! }
  const [provider, name] = [model.slice(0, model.indexOf('/')), model.slice(model.indexOf('/') + 1)]
  return { why: `${aiOf(config, agent)!.config.name} не ответил, поэтому работу взял следующий`, code: rate(readRatings(), config.providers[provider]?.models[name]?.id ?? name)?.code }
}

// What only the page may know. Without `live` there is nothing: whoever asks is not the page.
function liveOf(config: Config, store: Store, live: Speaker | undefined, step: Task, mine: Task[], policy: Policy, agent?: string): Pick<GraphMember, 'voice' | 'helpers' | 'helped' | 'skills'> {
  if (!live) return {}
  const now = live.of(step.id)
  // Those of the earlier runs and steps, or from before a restart, are only in the database.
  const helpers = [...new Map([...mine.flatMap(({ id }) => store.helpers(id)), ...now?.helpers ?? []].map(helper => [helper.id, helper])).values()]
  const isOpen = ({ state }: Helper) => state === 'working' || state === 'waiting'
  const kept = new Set([...helpers.filter(isOpen), ...helpers.filter(helper => !isOpen(helper)).reverse()].slice(0, HELPERS))
  // Not every AI of a crew may have a skill for work.
  const skills = step.crew !== undefined && own(config.crews, step.crew) ? skillNames(config, step.crew, step.role ?? 'builder', policy, agent) : []
  return { ...(now?.voice && { voice: now.voice }), ...(helpers.length && { helpers: helpers.filter(helper => kept.has(helper)), helped: helpers.length }), ...(skills.length && { skills }) }
}

// `mine`: every step he has had in this task, corrections too; `step` is the last of them.
function memberOf(config: Config, store: Store, health: Health, step: Task, mine: Task[], legsOf: LegsOf, policy: Policy, live?: Speaker): Partial<GraphMember> {
  const legs = legsOf(step.id)
  const last = legs.at(-1)
  const agent = last?.agent ?? step.agent
  const base = agent && (aiOf(config, agent)?.base ?? agent)
  const state = stateOf(step)
  const by = agent && (state === 'working' || state === 'waiting') ? workerId(config, health, last ?? { agent }, policy) : undefined
  const journal = state === 'working' ? store.journal(step.id, 30) : []
  // While its helpers are at work it is not silent. For the hub this is only a time.
  const now = state === 'working' ? live?.of(step.id) : undefined
  const signals = [last?.startedAt, journal.at(-1)?.at, state === 'working' && last ? store.heardAt(step.id, last.id) : undefined, now?.voice?.at, ...(now?.helpers ?? []).map(({ voice }) => voice?.at)]
  const cost = legs.map(leg => leg.cost).reduce(addCost, undefined), spent = sumOf(mine.map(({ id }) => spentOf(legsOf(id), live?.of(id)?.spent)))
  return {
    state, task: step.id, since: step.state === 'running' ? legs[0]?.startedAt ?? step.updatedAt : step.updatedAt,
    ...(last?.pick && { pick: reasonOf(config, last, last.pick) }), ...(cost && { cost }), ...(spent && { spent }),
    ...(agent && { agent: config.agents[base!]?.name ?? base, model: modelName(config, health, last ?? { agent }, policy) }),
    ...(by && { by }),
    ...(state === 'working' && { doing: doingNow(step, journal), signalAt: Math.max(...signals.map(at => at ?? 0)) || undefined }),
    ...(state === 'waiting' && { until: step.wakeAt, doing: cut(step.note, 160) }),
    ...((state === 'you' || state === 'failed') && { doing: cut(step.note, 160) }),
    ...(state === 'done' && { result: cut(resultOf(step), 160) }),
    ...liveOf(config, store, live, step, mine, policy, agent),
  }
}

function checkMember(root: Task, checking: boolean): Partial<GraphMember> {
  const last = root.checks?.at(-1)
  if (!last) return {}
  if (checking) return { state: 'checking', since: last.at, doing: last.before ? 'смотрит, что было до начала' : 'проверяет работу' }
  if (last.before || last.ok === undefined) return {}
  if (last.ok) return { state: 'done', since: last.at, result: 'Всё прошло' }
  return { state: isActive(root) ? 'next' : byOwner(root) ? 'idle' : 'failed', since: last.at, doing: 'нашла ошибки' }
}

export type Team = Pick<GraphCrew, 'members' | 'edges'> & { place: Map<string, string> } // place: step -> member

export function team(config: Config, store: Store, health: Health, id: string, root: Task | undefined, steps: Task[], legs: LegsOf, limits: AllLimits, live?: Speaker): Team {
  const active = root !== undefined && isActive(root)
  const run = root?.checks?.at(-1)
  // A check that was cut off has no result either, but somebody has begun to work after it.
  const checking = root?.state === 'running' && run !== undefined && run.ok === undefined && legs(run.step).at(-1)?.id === run.leg
  const own = ownRoles(config, id), coming = root ? lookers(root, steps, limits, own).map(({ role }) => role) : []
  const blank = (role: 'lead' | 'builder' | 'reviewer', awaited: boolean): GraphMember => {
    const { title, duty } = roleOf(config, role, id), skills = live ? skillNames(config, id, role) : []
    return { ...(skills.length && { skills }), id: role, role, title: cut(title, 60), duty: cut(duty, 300), state: active && awaited ? 'next' : 'idle' }
  }
  const ownBlank = ({ id: role, title, duty, looks }: OwnRole): GraphMember => {
    const skills = live ? skillNames(config, id, role) : []
    return { ...(skills.length && { skills }), id: `role:${role}`, role: 'builder', own: role, ...(looks && { looks }), title: cut(title, 60), duty: cut(duty, 300), state: active && coming.includes(role) ? 'next' : 'idle' }
  }
  const linked = store.linkedTo(id).map(link => link.from)
  const place = placesOf(steps)
  const show = (step: Task) => memberOf(config, store, health, step, steps.slice(0, steps.indexOf(step) + 1).filter(({ id }) => place.get(id) === place.get(step.id)), legs, policyOf(config, { task: step, linked }), live)

  const plan = steps.findLast(({ step }) => step === 'plan')
  const reviews = steps.filter(({ id }) => place.get(id) === 'reviewer')
  const lead: GraphMember = { ...blank('lead', root?.mode !== 'solo'), ...(plan && show(plan)) }
  const reviewer: GraphMember = { ...blank('reviewer', coming.includes('reviewer')), ...(reviews.length && show(reviews.at(-1)!)) }

  const builders: GraphMember[] = [], guests: GraphMember[] = [] // guests: roles of the owner that only come after the work
  let checked: string | undefined // whose work is being checked
  for (const step of steps) {
    const at = place.get(step.id)
    if (at === undefined || at === 'lead' || at === 'reviewer') continue
    const known = [...builders, ...guests].find(({ id }) => id === at), role = at.startsWith('role:') ? step.role : undefined // one that is gone from the crew cannot be set any more
    const member = known ?? { ...blank('builder', true), id: at, ...(own.some(({ id }) => id === role) && { own: role }), ...(step.looks && { looks: true as const }), title: cut(step.who, 60), duty: cut(step.duty ?? step.title, 300) }
    if (!known) (step.step === 'review' ? guests : builders).push(member)
    Object.assign(member, { by: undefined, doing: undefined, result: undefined, until: undefined, signalAt: undefined, voice: undefined, spent: undefined, helpers: undefined, helped: undefined, skills: undefined }, show(step))
    if (!active && step.state === 'queued') member.state = 'idle'
    // Before the work the project is checked as it is, and nobody has handed in anything yet.
    if (checking && step.id === run.step) {
      checked = member.by
      Object.assign(member, { by: undefined, doing: undefined }, run.before ? { state: 'next' } : { state: 'done', result: 'Сдал работу на проверку' })
    }
  }
  if (!builders.length) builders.push(blank('builder', true))
  // While the work is being corrected, the old review is not the last word.
  if (weighty(steps).at(-1)?.step === 'fix' && active) {
    if (reviews.length) reviewer.state = 'next'
    for (const guest of guests) if (coming.includes(guest.own!)) guest.state = 'next'
  }
  // A role without work now has its circle too.
  const idle = own.filter(({ id }) => ![...builders, ...guests].some(({ own }) => own === id))
  builders.push(...idle.filter(({ after }) => !after).map(ownBlank))
  guests.push(...idle.filter(({ after }) => after).map(ownBlank))

  const hasCheck = (root ? root.check : config.crews[id].check) !== undefined
  const check: GraphMember[] = hasCheck
    ? [{ id: 'check', role: 'check', title: 'Проверка', duty: 'Запускает проверку проекта', state: active ? 'next' : 'idle', ...(root && checkMember(root, checking)), ...(checked && { by: checked }) }] : []
  const members = [lead, ...builders, ...check, ...guests, reviewer]
  if (active && (own.length || sideBySide(steps))) heldBy(members, steps, place)

  // Of a work that was taken back nothing is ready any more.
  if (root && takenBack(root)) for (const member of members) if (member.state === 'done') Object.assign(member, { state: 'idle', result: undefined })

  // The task may stop when every step of it is over. Then it is seen at whoever was the last to work.
  const end = root && stateOf(root)
  if ((end === 'you' || end === 'failed') && !members.some(({ state }) => state === end)) {
    const last = steps.findLast(({ state }) => state !== 'queued')
    const member = members.find(({ id }) => id === place.get(last?.id ?? '')) ?? lead
    Object.assign(member, { state: end, doing: cut(root!.note, 160), result: undefined })
  }

  // The lines along which nothing has gone yet, by the rule of handOvers().
  const lasts = [...new Set(lastParts(steps).map(({ id }) => place.get(id)!))], ends = lasts.length ? lasts : [builders[0].id]
  const sources = ({ id, role }: GraphMember): string[] => {
    const step = steps.find(step => place.get(step.id) === id && step.step === 'build')
    if (step) return step.after ? step.after.length ? step.after.map(id => place.get(id)!) : ['lead'] : [place.get(steps[steps.indexOf(step) - 1]?.id ?? '') ?? 'lead']
    if (role === 'check') return ends
    if (role === 'reviewer' || guests.some(guest => guest.id === id)) return hasCheck ? ['check'] : ends
    return ['lead']
  }
  const edges: GraphCrew['edges'] = members.slice(1).flatMap(to => [...new Set(sources(to))].filter(from => from !== to.id).map(from => ({ from, to: to.id, kind: 'flow', count: 0 })))
  for (const { from, to, kind, at, text, whole } of root ? handOvers({ root, steps, place, legs }) : []) {
    let edge = edges.find(other => other.from === from && other.to === to && other.kind === kind)
    if (!edge) edges.push(edge = { from, to, kind, count: 0 })
    edge.count++
    if (at < (edge.at ?? 0)) continue
    edge.at = at
    if (text) edge.last = { at, text, ...(whole && { whole }) }
    else delete edge.last
  }
  return { members, edges, place }
}

/** Says of everybody whose turn has not come whom he waits for. */
function heldBy(members: GraphMember[], steps: Task[], place: Map<string, string>): void {
  const isOver = ({ state, step }: Task) => state === 'done' || (step === 'review' && state === 'failed')
  const open = openSteps(steps), check = members.find(({ id }) => id === 'check')
  const work = (steps.at(-1)?.step === 'fix' ? [steps.at(-1)!] : lastParts(steps)).filter(step => !isOver(step))
  for (const member of members) {
    if (member.state !== 'next' || member.id === 'lead') continue
    const step = steps.find(step => step.id === member.task && !isOver(step))
    let on: string[]
    if (step) {
      const before = steps.filter(({ id }) => step.after ? step.after.includes(id) : beforeOf(steps, step).has(id)).filter(other => !isOver(other))
      on = (step.after ? before : before.filter(({ id }) => !before.some(other => beforeOf(steps, other).has(id)))).map(({ id }) => place.get(id)!)
      if (step.state === 'queued' && open.includes(step)) member.doing = 'ждёт свободного места'
    } else on = member.id !== 'check' && check && check.state !== 'done' ? ['check'] : work.map(({ id }) => place.get(id)!)
    if (on.length) member.after = [...new Set(on)]
  }
}

const STAGES: Record<NonNullable<Task['step']>, string> = { look: 'Смотрит', plan: 'План', build: 'Работа', review: 'Просмотр', fix: 'Исправления', agree: 'Договорённость', joint: 'Общая проверка' }

export function stageOf(root: Task, steps: Task[], checking: boolean): string {
  if (root.asks) return 'Ждёт вас'
  if (root.state === 'done') return awaits(root) ? 'Ждёт приёмки' : 'Готово'
  if (checking) return 'Проверка'
  const together = crowd(steps)
  if (together) return cut(together, 200)
  const step = openSteps(steps).find(({ state }) => state === 'running') ?? openStep(steps) ?? steps.at(-1)
  if (!step?.step) return 'В очереди'
  if (step.news) return step.title
  const builds = steps.filter(({ step }) => step === 'build')
  if (step.step !== 'build' || builds.length < 2) return STAGES[step.step]
  return `Шаг ${builds.indexOf(step) + 1} из ${builds.length}${root.inRow && step === builds[0] ? `. Части делаются по очереди: ${root.inRow}` : ''}`
}

const acceptedOf = ({ state, copy }: Task) => state === 'done' && copy?.end === 'accepted' && { accepted: copy.to }

const refused = (config: Config, store: Store, { id, source, ticket }: Task) => source !== undefined && ticket?.url && Object.hasOwn(config.sources, source)
  && store.tickets(source, 'dropped').some(({ task }) => task === id) && { retake: { source, ticket: ticket.key } }

const brief = (config: Config, store: Store, task: Task): GraphCrew['recent'][number] =>
  ({ id: task.id, title: cut(task.title, 120), state: task.state, ...(task.note && { note: cut(capital(task.note), 200) }), at: task.updatedAt, ...acceptedOf(task), ...refused(config, store, task),
    ...(task.ticket && unbegun(task) && { key: task.ticket.key, title: cut(`${task.ticket.key} ${task.ticket.title}`, 120) }),
    ...(task.source !== undefined && !task.asks && !unbegun(task) && { report: reportOf(task, store.steps(task.id)) }) })

/** The way of one task of a crew from hand to hand, also of a task that is long over. */
export function wayOf(config: Config, store: Store, health: Health, root: Task): Course {
  const id = root.crew!, steps = store.steps(root.id), limits = limitsOf(config, id), legs = remembered(store)
  const { members, place } = team(config, store, health, id, root, steps, legs, limits)
  const policy = policyOf(config, { crew: id, task: root, linked: store.linkedTo(id).map(link => link.from) })
  return courseOf({ root, steps, limits, own: ownRoles(config, id), checking: members.some(({ state }) => state === 'checking'), place, legs, spent: () => undefined, ai: leg => aiName(config, health, leg, policy) })
}

function crewView(config: Config, store: Store, health: Health, id: string, live?: Speaker): GraphCrew {
  const crew = config.crews[id]
  // The root of a common goal is shown in Graph.goals; its parts are ordinary tasks of their crews.
  const roots = store.listTasks({ crew: id, top: true }).filter(task => !isGoalRoot(task))
  const root = current(roots)
  const mission = root?.missionRoot ? store.getTask(root.missionRoot) : root
  const budget = mission?.mission?.budget
  const steps = root ? store.steps(root.id) : []
  const limits = limitsOf(config, id), legs = remembered(store)
  const { members, edges, place } = team(config, store, health, id, root, steps, legs, limits, live)
  const checking = members.some(({ state }) => state === 'checking')
  const policy = policyOf(config, { crew: id, task: root, linked: store.linkedTo(id).map(link => link.from) })
  const cost = steps.flatMap(step => legs(step.id)).map(leg => leg.cost).reduce(addCost, undefined)
  const spent = sumOf(steps.map(step => spentOf(legs(step.id), live?.of(step.id)?.spent)))
  const course = root && courseOf({
    root, steps, limits, own: ownRoles(config, id), checking, place, legs, spent: step => live?.of(step)?.spent, ai: leg => aiName(config, health, leg, policy),
  })
  return {
    id, name: crew.name, project: basename(crew.project), duty: cut(crew.duty, 300),
    exclude: plainNames(config, policy.exclude),
    ...(policy.work && { work: true as const }),
    ...(policy.work?.closed && { locked: cut(policy.work.closed, 300) }),
    ...(!policy.work?.closed && !Object.keys(config.agents).some(agent => config.agents[agent].enabled !== false && agentAllowed(config, policy, agent)) && { nobody: true as const }),
    agents: Object.keys(config.agents).filter(agent => agentAllowed(config, policy, agent)).map(agent => `agent:${agent}`),
    state: !root ? 'idle' : checking ? 'checking' : stateOf(root),
    ...(root && { task: {
      id: root.id, title: cut(root.title, 120), state: root.state, ...(root.note && { note: cut(capital(root.note), 600) }),
      ...(mission && budget && { funding: { budget, spent: store.missionSpend(mission.id).usd } }),
      step: stageOf(root, steps, checking), startedAt: legs(steps[0]?.id ?? root.id)[0]?.startedAt ?? root.createdAt, wakeAt: root.wakeAt, ...(takenBack(root) && { undone: true }),
      ...(root.state === 'done' && root.confirmed === false && { unproven: true }), ...acceptedOf(root),
      ...(root.state === 'stopped' && { waitsAnswer: waitsAnswer(store, root) }),
      ...(cost && { cost }), ...(spent && { spent }), ...(course?.stops.length && { course }), ...(root.source !== undefined && { source: cut(own(config.sources, root.source)?.name ?? 'дело, которого больше нет', 60) }),
    } }),
    queued: roots.filter(task => task.state === 'queued' && task !== root).length,
    recent: roots.filter(task => !isActive(task) && !waits(task) && task !== root).slice(0, RECENT).map(task => brief(config, store, task)),
    inbox: roots.filter(waits).map(task => ({
      ...brief(config, store, task), ...(task.asks && { asks: task.asks }),
    })),
    members, edges,
  }
}

// ---------- a crew in words ----------

export const NODE_STATES: Record<NodeState, string> = {
  idle: 'свободна', working: 'работает', checking: 'идёт проверка', next: 'на очереди', waiting: 'ждёт', you: 'нужен владелец', failed: 'не получилось', done: 'готово',
}
export const TASK_STATES: Record<TaskState, string> = {
  queued: 'в очереди', running: 'в работе', waiting: 'ждёт', done: 'готово', failed: 'не получилось', stopped: 'остановлена',
}

/** What a crew is busy with, for the crews linked with it; undefined when it is free. */
export function busyWith(config: Config, store: Store, health: Health, id: string): string | undefined {
  const { task, members } = crewView(config, store, health, id)
  if (!task || !isActive(task)) return undefined
  if (store.getTask(task.id)?.tracker) return 'Сейчас занята другой задачей'
  return [`Сейчас задача «${task.title}»: ${TASK_STATES[task.state]}, ${task.step}`, ...members.filter(({ state }) => state !== 'idle').map(({ role, title, duty, state, doing, result }) => {
    const what = doing ?? result
    return `- ${title}${role === 'builder' ? ` (${clipLine(duty, 100)})` : ''}: ${NODE_STATES[state]}${what ? `, ${what}` : ''}`
  })].join('\n')
}

// ---------- agents and providers ----------

const WINDOWS: Record<string, string> = { '5h': 'На 5 часов', week: 'На неделю', month: 'На месяц' }

function shortTime(at: number, now: number): string {
  const date = new Date(at)
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '')
}

function shortReason(row: HealthRow, kind: Resource['kind'], now: number): string {
  if (row.kind === 'billing') return 'нет денег'
  if (row.kind === 'auth') return row.message?.startsWith(NOT_INSTALLED) ? NOT_INSTALLED : kind === 'agent' ? 'нужен вход' : 'нужен ключ'
  return `до ${shortTime(row.until!, now)}`
}

function reason(row: HealthRow, agent: AgentConfig | undefined): string {
  if (!agent && row.kind === 'auth') return 'Ключ не подошёл'
  if (agent && row.kind === 'auth') return capital(remedy(row.message, agent))
  // Foreign error texts say nothing to the owner.
  const message = row.kind === 'quota' || row.message?.startsWith(NOT_INSTALLED) ? row.message ?? '' : ''
  const text = reasonText({ kind: row.kind ?? 'unknown', message })
  return cut(capital(text), 160)
}

function windowText({ name, used = 0, resetAt }: LimitWindow, now: number): string {
  return `${WINDOWS[name] ?? 'Лимит'}: осталось ${left(used)}%${resetAt ? `, обновится ${when(resetAt, now)}` : ''}`
}
const left = (used: number): number => Math.max(0, Math.round((1 - used) * 100))

function resource(kind: Resource['kind'], id: string, name: string, closed: string | undefined, rows: HealthRow[], windows: LimitWindow[], now: number, agent?: AgentConfig): Resource {
  const key = `${kind}:${id}` // an agent and a provider may have one name
  const base = { id: key, key, name, kind }
  if (closed) return { ...base, state: 'off', short: closed }
  const row = rows.filter(row => isDown(row, now))
    .sort((a, b) => Number(OWNER_FIXES.has(b.kind)) - Number(OWNER_FIXES.has(a.kind)) || (b.until ?? 0) - (a.until ?? 0))[0]
  if (row) {
    const until = OWNER_FIXES.has(row.kind) ? undefined : row.until
    return { ...base, state: 'down', short: shortReason(row, kind, now), detail: `${reason(row, agent)}${until ? `. Попробую снова ${when(until, now)}` : ''}`, until }
  }
  const live = windows.filter(({ used, resetAt }) => used !== undefined && (resetAt === undefined || resetAt > now))
  const used = Math.max(0, ...live.map(({ used }) => used!))
  const detail = live.map(window => windowText(window, now)).join('. ')
  return { ...base, state: used >= LOW ? 'low' : 'ok', short: used >= LOW ? `осталось ${left(used)}%` : '', ...(detail && { detail }) }
}

function resources(config: Config, store: Store, health: Health, now: number): Resource[] {
  const rows = new Map(health.rows().map(row => [row.key, row]))
  const limits = new Map(store.limits().map(({ account, windows }) => [account, windows]))
  const policy = policyOf(config)
  const pick = (...keys: string[]) => keys.flatMap(key => rows.get(key) ?? [])
  const agents = Object.entries(config.agents).map(([id, agent]) => {
    const account = accountOf(id, agent)
    const closed = agent.enabled === false ? 'выключен' : agentAllowed(config, policy, id) ? undefined : 'запрещён'
    return resource('agent', id, agent.name ?? id, closed, pick(...healthKeys(id, agent)), limits.get(account) ?? [], now, agent)
  })
  const providers = Object.entries(config.providers).map(([id, provider]) => {
    const models = Object.keys(provider.models)
    const allowed = models.filter(model => modelAllowed(policy, id, model, provider.models[model]))
    const closed = provider.enabled === false ? 'выключен' : models.length && !allowed.length ? 'запрещён' : undefined
    const down = allowed.flatMap(model => pick(`model:${id}/${model}`)).filter(row => isDown(row, now))
    // One broken model is not a broken service.
    return resource('provider', id, provider.name ?? id, closed, [...pick(`provider:${id}`), ...(allowed.length && down.length === allowed.length ? down : [])], [], now)
  })
  return [...agents, ...providers]
}

// Who can take work and who replaces whom. An agent that works through the gateway stands for the models of its chain.
function spareAis(config: Config, store: Store, health: Health, all: Resource[], now: number): Graph['spare'] {
  const rows = new Map(health.rows().map(row => [row.key, row]))
  const policy = policyOf(config)
  const modelOf = ({ provider, model, config: { name }, spec }: Candidate): Resource => {
    const [ofProvider, ofModel] = [rows.get(`provider:${provider}`), rows.get(`model:${provider}/${model}`)]
    const ai = resource('model', `${provider}/${model}`, spec.name ?? model, undefined, [ofProvider, ofModel].filter(row => row !== undefined), [], now)
    // To heal only the model is not enough while its provider is down.
    return { ...ai, service: name ?? provider, ...(ofProvider && isDown(ofProvider, now) && { key: ofProvider.key }) }
  }
  const workers = (agent: string): Resource[] => {
    const itself = all.find(({ id, state }) => id === `agent:${agent}` && state !== 'off')
    if (!itself) return []
    const models = chainOf(config, agent, policy)?.map(modelOf)
    const { key, state, short, detail, until } = itself
    // Nobody reaches a model through a broken agent.
    return models?.map(ai => state === 'down' && ai.state !== 'down' ? { ...ai, key, state, short, detail, until } : ai) ?? [itself]
  }
  const known = new Map<string, Resource>()
  // Another agent may still reach the same model.
  for (const ai of Object.keys(config.agents).flatMap(workers)) if (!known.has(ai.id) || ai.state !== 'down') known.set(ai.id, ai)
  // Chosen by its mark, a model may stand in no queue. It has its circle while it works.
  for (const { agent = '' } of store.listTasks({ state: 'running' })) {
    const [model] = own(config.agents, agent) ? [] : chainOf(config, agent, policy) ?? []
    const ai = model && modelOf(model)
    if (ai && !known.has(ai.id)) known.set(ai.id, ai)
  }
  // Work without a crew has no place of its own on the graph.
  const busy = new Set(store.listTasks({ state: 'running' }).filter(({ crew }) => crew === undefined).map(task =>
    workerId(config, health, store.legs(task.id).at(-1) ?? { agent: task.agent ?? '' }, policyOf(config, { task }))))
  return {
    ais: [...known.values()].map(ai => busy.has(ai.id) ? { ...ai, busy: true } : ai),
    relays: Object.values(config.teams).map(team => [...new Set(team.flatMap(workers).map(({ id }) => id))]).filter(relay => relay.length > 1),
  }
}

// ---------- what needs the owner ----------

const ACCOUNTS: Record<string, string> = { 'account:claude': 'Claude', 'account:codex': 'Codex', 'login:claude': 'Claude', 'login:codex': 'Codex' }
const TROUBLES: Record<string, string> = {
  'нужен вход': 'нужен вход', 'нет денег': 'кончились деньги, пополните баланс',
  'нужен ключ': 'ключ не подошёл, пришлите агенту новый', [NOT_INSTALLED]: 'программа не установлена, попросите агента поставить',
}

function accountTroubles(config: Config, all: Resource[], health: Health): Graph['attention'] {
  const rows = health.rows()
  const roles = [config, ...Object.values(config.crews)].flatMap(({ roles = {} }) => Object.values(roles))
  const down = new Set(all.filter(({ state }) => state === 'down').map(({ key }) => key))
  const chains = Object.values(config.chains).map(items => items.map(item => `provider:${item.slice(0, item.indexOf('/'))}`))
  // Whoever is not used by anybody can wait. So can a service while its chains still have a working one: the page has a line for it.
  const used = new Set([
    ...[...Object.values(config.teams), ...roles.map(({ agents = [] }) => agents)].flat().map(id => `agent:${id}`),
    ...chains.filter(chain => chain.every(key => down.has(key))).flat(),
  ])
  const found = new Map<string, Graph['attention'][number]>()
  for (const { kind, key, name, state, short } of all) {
    const trouble = TROUBLES[short]
    if (state !== 'down' || !trouble || !used.has(key)) continue
    const id = key.slice(kind.length + 1)
    const agent = kind === 'agent' ? config.agents[id] : undefined
    const place = agent && rows.find(row => healthKeys(id, agent).slice(1).includes(row.key) && row.state === 'down' && OWNER_FIXES.has(row.kind))?.key || key
    const who = ACCOUNTS[place] ?? name
    const row = rows.find(row => row.key === place)
    const words = agent && short === 'нужен вход' && !isOurs(row?.message) ? signWords(agent) : undefined
    const text = words ? `Скажите агенту «${words}»` : `${who}: ${short === 'нужен вход' && isOurs(row?.message) ? row!.message : trouble}`
    if (!found.has(place)) found.set(place, { text, action: 'heal', key })
  }
  // Claude Code and Claude Agent need one sign-in.
  return [...new Map([...found.values()].map(item => [item.text, item])).values()]
}

const blockedAnswer = (store: Pick<Store, 'steps' | 'legs'>, task: Task): boolean => {
  const open = openSteps(store.steps(task.id))
  return (open.length ? open : [task]).some(({ id }) => store.legs(id).at(-1)?.outcome === 'blocked')
}

/** Whether the owner's words are an answer to this task, not a new task: its questions or an agent that asked for a person. */
export const waitsAnswer = (store: Pick<Store, 'steps' | 'legs'>, task: Task): boolean =>
  task.asks === 'answer' || (task.asks === undefined && task.state === 'stopped' && !byOwner(task) && blockedAnswer(store, task))

// Only the last task of a crew or a folder: a newer one means that the owner has already decided.
// A work that lies in its copy waits for as long as it takes.
function taskTroubles(config: Config, store: Store, now: number): Graph['attention'] {
  const seen = new Set<string>()
  return store.listTasks({ top: true }).flatMap((task): Graph['attention'] => {
    if (isGoalRoot(task)) return []
    const { id, crew, project, note, title, updatedAt, asks: wish } = task
    if (crew && wish && Object.hasOwn(config.crews, crew)) {
      if (wish === 'answer') seen.add(crew)
      return [{ text: cut(wish === 'start' ? `Взять в работу: ${title}` : `${title}. ${note}`, 300), action: wish === 'start' ? 'take' : 'say', crew, task: id }]
    }
    if (unbegun(task)) return []
    // The others go on, but whoever can help need not wait for them.
    if (crew && isActive(task) && Object.hasOwn(config.crews, crew)) {
      seen.add(crew)
      return openSteps(store.steps(id)).filter(step => isStuck(step) && !byOwner(step)).map(step => ({ text: cut(stuckWords(step), 300), action: store.legs(step.id).at(-1)?.outcome === 'blocked' ? 'say' as const : 'resume' as const, crew, task: step.id }))
    }
    const place = crew ?? project
    const older = seen.has(place), kept = awaits(task)
    seen.add(place)
    const state = stateOf(task)
    if ((state !== 'you' && state !== 'failed') || (!kept && (older || now - updatedAt > FORGOTTEN)) || (crew && !Object.hasOwn(config.crews, crew))) return []
    if (kept && (older || task.state === 'done')) return [{ text: cut(`${task.state === 'done' ? 'Ждёт приёмки' : 'Не закончена'}: ${title}`, 200), action: 'accept', crew, task: id }]
    const asks = state === 'you' && blockedAnswer(store, task)
    return [{ text: cut(`${crew ? '' : `${basename(project)}: `}${note ?? title}`, 200), action: asks && crew ? 'say' : 'resume', ...(crew && { crew }), task: id }]
  })
}

// A goal waits for the owner as a whole. What one of its crews asks is among the troubles of that crew.
const goalTroubles = (goals: GoalView[]): Graph['attention'] => goals.filter(goalWaits).map(({ id, text, asks, question, error }) => ({
  text: cut(asks ? question ?? text : error ? `Общее дело стоит: ${error}` : `Ждёт приёмки: ${text}`, 300), action: asks ? 'say' : 'accept', goal: id,
}))

/** `live`: only for the page. What an agent says this moment is not for other agents and not for the hub. */
export function buildGraph(config: Config, store: Store, health: Health, now: number = Date.now(), live?: Speaker): Graph {
  const ids = Object.keys(config.crews)
  const all = resources(config, store, health, now)
  const ratedAt = readRatings()?.at
  const names = Object.fromEntries(Object.entries(config.crews).map(([id, crew]) => [id, crew.name]))
  const goals = store.listTasks({ top: true, looks: true }).filter(root => isGoalRoot(root))
    // One that is over is seen for a day more, its parts stay among the tasks of their crews.
    .filter(({ goalState, updatedAt }) => (goalState?.phase !== 'accepted' && goalState?.phase !== 'rejected') || now - updatedAt < DAY).map(root => {
    const one = root.goalState?.one?.task ? store.getTask(root.goalState.one.task) : undefined
    return goalView(root, [...store.steps(root.id), ...store.goalParts(root.id), ...(one ? [one] : [])], names, {
      stepsOf: id => store.steps(id),
      limitsOf: crew => limitsOf(config, crew),
      ownOf: crew => ownRoles(config, crew),
      legsOf: id => store.legs(id),
      ai: leg => aiName(config, health, leg, policyOf(config, { task: store.getTask(leg.task) ?? root })),
      asks: part => waitsAnswer(store, part),
    })
  })
  return {
    v: 1, at: now, ...(ratedAt && { ratedAt }),
    crews: ids.map(id => crewView(config, store, health, id, live)), sources: sourcesOf(config, store, now),
    ...(goals.length && { goals }),
    links: livingLinks(config, store).map(({ id, from, to, note, at, quiet }) => {
      const last = live && store.lastNews(from, to)
      return { id, from, to, ...(note && { note: cut(note, 200) }), ...(at && { at }), ...(quiet && { quiet }), ...(last && { last: { id: last.id, at: last.at, kind: last.kind, text: cut(last.text, 28), whole: cut(last.text, 600) } }) }
    }),
    resources: all,
    spare: spareAis(config, store, health, all, now),
    exclude: plainNames(config, config.exclude),
    // A crew may be gone from the settings by hand.
    areas: store.areas().map(area => ({ ...area, crews: area.crews.filter(id => ids.includes(id)) })).filter(({ crews }) => crews.length),
    attention: [
      ...(configError() ? [{ text: 'Файл настроек baton испорчен, действуют прежние. Попросите агента его исправить' }] : []),
      ...goalTroubles(goals),
      ...taskTroubles(config, store, now),
      ...sourceTroubles(config, store),
      ...accountTroubles(config, all, health),
    ],
  }
}
