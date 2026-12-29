import { toDecide } from '../web/duty.ts'
import { tokensLine } from '../web/graph.ts'
import { awaits } from './accept.ts'
import { crowd } from './crew.ts'
import { courseOf, cut, remembered, spentOf, stateOf, sumOf } from './course.ts'
import { goalView, goalWaits, isGoalRoot } from './goal.ts'
import { aiName, stageOf, TASK_STATES, team, waitsAnswer } from './graph.ts'
import type { Health } from './health.ts'
import type { Live } from './live.ts'
import { limitsOf } from './limits.ts'
import { policyOf } from './policy.ts'
import type { Store } from './store.ts'
import type { BoardGroup, BoardRow, Config, Course, Task } from './types.ts'

// Every task of every crew as one table row. Pure: everything is read from what is already in the store.

const LIMIT = 200
const ORDER: Record<BoardGroup, number> = { owner: 0, work: 1, queue: 2, done: 3 }
const ACTIVE = ['working', 'checking', 'waiting'] as const

type Speaker = Pick<Live, 'of'>

const waits = (task: Task): boolean => awaits(task) || task.asks !== undefined

function groupOf(task: Task): BoardGroup {
  if (waits(task)) return 'owner'
  if (task.state === 'running' || task.state === 'waiting') return 'work'
  if (task.state === 'queued') return 'queue'
  return 'done'
}

function fromOwner(task: Task): string {
  if (awaits(task)) return 'Принять'
  if (task.asks === 'answer') return 'Ответить'
  if (task.asks === 'start') return toDecide('start')
  return ''
}

function stepOf(root: Task, course: Course): string {
  if (course.open || !course.stops.length) return ''
  if (root.state === 'done') return `${course.stops.length} из ${course.stops.length}`
  const now = course.now ?? (course.at ? [course.at] : [])
  return now.length ? `${now.join(', ')} из ${course.stops.length}` : ''
}

// Its parts are ordinary tasks of their crews. One for which a single crew was enough is that task.
function goalRow(config: Config, store: Store, root: Task): BoardRow | undefined {
  if (root.goalState?.one || !root.crews?.some(id => Object.hasOwn(config.crews, id))) return undefined
  const names = Object.fromEntries(Object.entries(config.crews).map(([id, { name }]) => [id, name]))
  const goal = goalView(root, [...store.steps(root.id), ...store.goalParts(root.id)], names, { asks: part => waitsAnswer(store, part) }), waits = goalWaits(goal)
  return {
    id: root.id, title: cut(root.title, 120), goal: true, crew: root.crews[0]!, crewName: 'Общее дело', who: goal.crews.map(id => names[id] ?? id).join(', '), doing: cut(goal.line, 160), step: '', tokens: '',
    fromOwner: goal.asks ? 'Ответить' : goal.error && waits ? 'Посмотреть' : waits ? 'Принять' : '',
    group: waits ? 'owner' : goal.state === 'running' || goal.state === 'waiting' || (goal.state === 'queued' && goal.phase !== 'agree') ? 'work' : goal.state === 'queued' ? 'queue' : 'done',
    at: root.createdAt,
  }
}

export function boardOf(config: Config, store: Store, health: Health, now: number = Date.now(), live?: Speaker): BoardRow[] {
  const legs = remembered(store)
  const rows: BoardRow[] = []
  for (const root of store.listTasks({ top: true })) {
    if (isGoalRoot(root)) {
      const row = goalRow(config, store, root)
      if (row) rows.push(row)
      continue
    }
    const crewId = root.crew
    if (crewId === undefined || !Object.hasOwn(config.crews, crewId)) continue
    const crew = config.crews[crewId], steps = store.steps(root.id), limits = limitsOf(config, crewId)
    const { members, place } = team(config, store, health, crewId, root, steps, legs, limits, live)
    const checking = members.some(({ state }) => state === 'checking')
    const policy = policyOf(config, { crew: crewId, task: root, linked: store.linkedTo(crewId).map(link => link.from) })
    const course = courseOf({ root, steps, limits, checking, place, legs, spent: step => live?.of(step)?.spent, ai: leg => aiName(config, health, leg, policy) })
    const state = checking ? 'checking' : stateOf(root)
    const active = members.find(member => member.state === state && (ACTIVE as readonly string[]).includes(member.state))
      ?? members.find(member => (ACTIVE as readonly string[]).includes(member.state))
    const leg = active?.task === undefined ? undefined : legs(active.task).at(-1)
    const model = leg ? aiName(config, health, leg, policy) : active?.model ?? active?.agent
    // Several at once: all their names, what each of them does is on the graph.
    const together = members.filter(member => member.state === 'working')
    const crowded = together.length > 1 ? crowd(steps) : undefined
    const who = crowded ? together.map(({ title }) => title).join(', ') : active ? [active.title, model].filter(Boolean).join(', ') : ''
    const doing = crowded ? crowded.split(':')[0] : active?.doing ?? active?.result
      ?? (root.asks ? stageOf(root, steps, checking) : TASK_STATES[root.state] ?? stageOf(root, steps, checking))
    const spent = sumOf(steps.map(step => spentOf(legs(step.id), live?.of(step.id)?.spent)))
    rows.push({
      id: root.id,
      title: cut(root.title, 120),
      crew: crewId,
      crewName: crew.name,
      who,
      doing,
      step: stepOf(root, course),
      tokens: spent?.tokens ? tokensLine(spent) : '',
      fromOwner: fromOwner(root),
      group: groupOf(root),
      at: root.createdAt,
    })
  }
  return rows.sort((a, b) => ORDER[a.group] - ORDER[b.group] || b.at - a.at).slice(0, LIMIT)
}
