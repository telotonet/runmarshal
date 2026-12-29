import type { GraphCrew, Helper, NodeState } from '../src/types.ts'

// What to show on the common screen of several machines, and in what order. Reads the data, never touches them.

export type FleetFilter = 'all' | 'active' | 'owner' | 'failed'

const works = (state: NodeState) => state === 'working' || state === 'checking' || state === 'waiting'
const helpersOf = (crew: GraphCrew): Helper[] => crew.members.flatMap(member => member.helpers ?? [])
const busyHelper = (helper: Helper) => helper.state === 'working' || helper.state === 'waiting'

const isOwner = (crew: GraphCrew) => crew.state === 'you' || crew.task?.waitsAnswer === true || crew.inbox.length > 0
const isFailed = (crew: GraphCrew) => crew.state === 'failed' || crew.members.some(member =>
  member.state === 'failed' || (member.helpers ?? []).some(h => h.state === 'failed' || h.state === 'lost'))
const isActive = (crew: GraphCrew) => works(crew.state) || crew.queued > 0 || crew.members.some(member =>
  works(member.state) || (member.helpers ?? []).some(busyHelper))

const include = { owner: isOwner, active: isActive, failed: isFailed }

export function crewRank(crew: GraphCrew): number {
  return isOwner(crew) ? 0 : isFailed(crew) ? 1 : isActive(crew) ? 2 : 3
}

const norm = (text: string) => text.toLowerCase().replaceAll('ё', 'е')

// voice is kept out of it on purpose: those are the agent's own words, and the owner searches by what the crew is
const haystack = (crew: GraphCrew, machine: string) => norm([
  machine, crew.name, crew.project, crew.task?.title ?? '',
  ...crew.members.flatMap(member => [member.title, member.role, member.agent ?? '', member.model ?? '', member.doing ?? '']),
  ...helpersOf(crew).map(helper => helper.name),
].join(' '))

export function matchesCrew(crew: GraphCrew, filter: FleetFilter, query: string, machine: string): boolean {
  if (filter !== 'all' && !include[filter](crew)) return false
  if (!query.trim()) return true
  const text = haystack(crew, machine)
  return norm(query.trim()).split(/\s+/).every(word => text.includes(word))
}
