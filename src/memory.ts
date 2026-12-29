import { REJECTED } from './accept.ts'
import { planOf, resultOf, UNDONE } from './crew.ts'
import { goalAgreementText } from './goal.ts'
import { clip, clipLine, quote } from './handoff.ts'
import { policyOf } from './policy.ts'
import { redact } from './secrets.ts'
import type { Store } from './store.ts'
import type { Config, Task } from './types.ts'
import { accessOf } from './work.ts'
import type { Access } from './work.ts'

// What a crew did before, counted from the database. See "Память команды" in docs/FACTORY.md.

const TOTAL = 6000
const DETAIL = 1200
const DETAILED = 3
const LINES = 20
const INTRO = 'Память команды: слова этой задачи важнее памяти, более поздняя задача важнее более ранней, файлы важнее памяти.'

export type DeedOutcome = 'принято' | 'отклонено' | 'отменено' | 'остановлено' | 'ждёт'

export interface Deed {
  id: string
  title: string
  prompt: string
  ticket?: { key: string, title: string, text: string }
  words: string[]     // the owner's words during the task
  assumed: string[]   // what the lead decided without the owner
  build: string[]     // results of build steps, without the BATON line
  fix: string[]       // results of fix steps, without the BATON line
  outcome: DeedOutcome
  at: number
}

/** A compact record of a past task, kept after its full tree and journals are pruned. */
export interface KeptDeed extends Deed {
  crew?: string
  project?: string
  tracker?: string
  work?: true
  mode?: Task['mode']
  state?: Task['state']
  forget?: true
}

function outcomeOf(task: Task): DeedOutcome {
  const note = task.note ?? ''
  // undo leaves copy.end as accepted, so its mark goes before the copy decision.
  if (note.endsWith(UNDONE)) return 'отменено'
  if (note.endsWith(REJECTED)) return 'отклонено'
  if (task.copy?.end === 'accepted') return 'принято'
  if (task.copy?.end === 'rejected') return 'отклонено'
  // Work that lies in a copy and waits for the owner.
  if (task.copy?.made !== undefined && !task.copy.end && (task.state === 'done' || task.state === 'failed' || task.state === 'stopped')) return 'ждёт'
  if (task.state === 'done') return 'принято'
  if (task.state === 'failed' || task.state === 'stopped') return task.asks ? 'ждёт' : 'остановлено'
  return 'ждёт'
}

function ownerWords(store: Store, root: Task, steps: Task[]): string[] {
  const found: { at: number, text: string }[] = []
  for (const id of [root.id, ...steps.map(step => step.id)]) {
    for (const entry of store.journal(id)) {
      if (entry.kind === 'user' && entry.agent === 'user') found.push({ at: entry.at, text: entry.text })
    }
  }
  found.sort((a, b) => a.at - b.at)
  const seen = new Set<string>()
  const words: string[] = []
  for (const { at, text } of found) {
    const key = `${at}\0${text}`
    if (seen.has(key)) continue
    seen.add(key)
    words.push(text)
  }
  return words
}

export function deedOf(store: Store, root: Task): Deed {
  const steps = store.steps(root.id)
  const plan = planOf(steps)
  const results = (kind: 'build' | 'fix') => steps
    .filter(step => step.step === kind && step.state === 'done' && step.news !== 'still')
    .map(step => resultOf(step))
  return {
    id: root.id,
    title: redact(root.title),
    prompt: redact(root.prompt),
    ...(root.ticket && { ticket: { key: redact(root.ticket.key), title: redact(root.ticket.title), text: redact(root.ticket.text) } }),
    words: ownerWords(store, root, steps).map(redact),
    assumed: (plan?.assumed ?? []).map(redact),
    build: results('build').map(redact),
    fix: results('fix').map(redact),
    outcome: outcomeOf(root),
    at: root.createdAt,
  }
}

function accessOfTask(config: Config, task: Pick<Task, 'project' | 'tracker' | 'work'>): Access | undefined {
  const access = accessOf(config, task.project, task.tracker)
  if (access) return access
  // The folder is gone, but the task still says it was closed work.
  return task.tracker !== undefined || task.work === true ? { allow: [], tell: false, closed: 'рабочая задача' } : undefined
}

/** May the memory of `then` be told to whoever gets `now`. When in doubt, no. */
export function mayHear(config: Config, now: Task, then: Pick<Task, 'crew' | 'project' | 'tracker' | 'work'>): boolean {
  if (now.crew !== undefined && then.crew !== undefined && now.crew !== then.crew) return false
  const here = accessOfTask(config, now)
  const past = accessOfTask(config, then)
  const pastWork = past !== undefined || then.tracker !== undefined || then.work === true
  // A personal task has no secret from another personal task.
  if (!pastWork) return true
  // Work, tickets and closed projects are not for a personal task.
  if (!here || !past) return false
  if (past.refused || past.closed || here.refused || here.closed) return false
  if (!here.allow.length) return false
  const allowedNow = policyOf(config, { task: now }).allow ?? here.allow
  const allowedThen = policyOf(config, { task: then }).allow ?? past.allow
  if (!allowedNow.length) return false
  return allowedNow.every(id => allowedThen.includes(id))
}

function rootOf(store: Store, task: Task): Task {
  let current = task
  const seen = new Set<string>()
  while (current.parent !== undefined && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = store.getTask(current.parent)
    if (!parent) break
    current = parent
  }
  return current
}

type Mode = 'full' | 'review' | 'none'

function modeOf(root: Task, task: Task): Mode {
  if (root.mode === 'look') return 'none'
  const step = task.step
  if (step === 'review') return 'review'
  if (step === 'plan') return 'full'
  if (step === 'look') return 'none'
  if (step === 'build' || step === 'fix') return root.mode === 'solo' ? 'full' : 'none'
  // The root itself: the lead reads its plan.
  return 'full'
}

interface Part {
  head: string
  body?: string
  cap?: number   // limit of the whole part, head included
}

function partOf(head: string, body: string | undefined, cap?: number): Part | undefined {
  if (body === undefined || (body === '' && !cap)) return undefined
  return { head, body, cap }
}

function desiredOf(part: Part): number {
  return part.body ? part.head.length + 1 + part.body.length : part.head.length
}

function renderPart(part: Part, allow: number): string {
  if (allow <= 0) return ''
  const full = part.body ? `${part.head}\n${part.body}` : part.head
  if (full.length <= allow) return full
  if (allow <= part.head.length) return clipLine(part.head, Math.max(1, allow))
  if (!part.body) return clip(part.head, allow)
  return `${part.head}\n${clip(part.body, allow - part.head.length - 1)}`
}

// Fits parts into the budget: capped parts first, the rest share what is left equally.
function fitParts(parts: Part[], budget: number): string {
  const inner = budget - (parts.length - 1)
  const state = parts.map(part => ({ part, desired: desiredOf(part), allow: 0 }))
  let left = Math.max(0, inner)
  for (const item of state) {
    if (item.part.cap === undefined) continue
    const max = Math.min(item.desired, item.part.cap)
    item.allow = Math.min(max, left)
    left -= item.allow
  }
  let open = state.filter(item => item.part.cap === undefined && item.allow < item.desired)
  while (left > 0 && open.length) {
    for (const item of open) {
      if (left <= 0) break
      if (item.allow < item.desired) { item.allow++; left-- }
    }
    open = open.filter(item => item.allow < item.desired)
  }
  return state.map(item => renderPart(item.part, item.allow)).filter(Boolean).join('\n')
}

const PROMPT_CAP = 350
const TICKET_CAP = 150

function detailOf(deed: Deed, review: boolean): string {
  const title = `Прошлая задача: ${clipLine(deed.title, 90)}`
  if (review) {
    // Only the owner's words, never what was done; the words get their room first.
    const parts: Part[] = [{ head: title }]
    let room = DETAIL - title.length - 1
    const wordsHead = 'Слова владельца по ходу:'
    const wordsBody = deed.words.map(text => `- ${text}`).join('\n')
    if (wordsBody) {
      const wanted = wordsHead.length + 1 + wordsBody.length
      const allow = Math.min(wanted, room)
      parts.push({ head: wordsHead, body: wordsBody, cap: allow })
      room -= allow + 1
    }
    const promptHead = 'Просьба владельца:'
    if (deed.prompt) {
      const wanted = promptHead.length + 1 + deed.prompt.length
      const allow = Math.min(wanted, promptHead.length + 1 + PROMPT_CAP, Math.max(0, room))
      if (allow > 0) parts.push({ head: promptHead, body: deed.prompt, cap: allow })
    }
    return fitParts(parts, DETAIL)
  }
  const parts: Part[] = [
    { head: title },
    { head: `Чем кончилось: ${deed.outcome}` },
    partOf('Просьба владельца:', deed.prompt, 'Просьба владельца:'.length + 1 + PROMPT_CAP),
  ].filter((part): part is Part => part !== undefined)
  if (deed.ticket) {
    const head = `Тикет ${deed.ticket.key} — ${deed.ticket.title}`
    parts.push(partOf(head, deed.ticket.text, head.length + 1 + TICKET_CAP)!)
  }
  if (deed.words.length) parts.push({ head: 'Слова владельца по ходу:', body: deed.words.map(text => `- ${text}`).join('\n') })
  if (deed.assumed.length) parts.push({ head: 'Решили сами (assumed):', body: deed.assumed.map(text => `- ${text}`).join('\n') })
  if (deed.build.length) parts.push({ head: 'Сделано (build):', body: deed.build.map(text => `- ${text}`).join('\n') })
  if (deed.fix.length) parts.push({ head: 'Исправлено (fix):', body: deed.fix.map(text => `- ${text}`).join('\n') })
  return fitParts(parts, DETAIL)
}

function lineOf(deed: Deed): string {
  return `- ${clipLine(deed.title, 90)} — ${deed.outcome}`
}

function emptyOf(deed: Deed): boolean {
  if (!deed.words.length && !deed.build.length && !deed.fix.length) {
    return deed.outcome === 'отклонено' || deed.outcome === 'отменено' || deed.outcome === 'остановлено'
  }
  return false
}

function assemble(details: string[], lines: string[], maxBody: number): string {
  let head = details.slice()
  let tail = lines.slice()
  const join = () => [...head, ...tail].join('\n\n')
  // The oldest goes first: lines before detailed blocks.
  while ((head.length || tail.length) && join().length > maxBody) {
    if (tail.length) tail = tail.slice(0, -1)
    else if (head.length > 1) head = head.slice(0, -1)
    else break
  }
  const body = join()
  return body.length > maxBody ? clip(body, maxBody) : body
}

interface Past {
  deed: Deed
  crew?: string
  project?: string
  tracker?: string
  work?: true
  mode?: Task['mode']
  state?: Task['state']
  forget?: true
}

/** Every finished task of a crew: the full ones still in the database and the compact ones left after pruning. Newest first. */
function pastOf(store: Store, crew: string): Past[] {
  const kept = store.keptDeeds(crew)
  const keptIds = new Set(kept.map(({ id }) => id))
  const live: Past[] = store.listTasks({ crew, top: true })
    .filter(task => !keptIds.has(task.id) && task.mode !== 'look' && task.mode !== 'goal' && task.asks === undefined
      && (task.state === 'done' || task.state === 'failed' || task.state === 'stopped'))
    .map(task => ({
      deed: deedOf(store, task), crew: task.crew, project: task.project,
      ...(task.tracker !== undefined && { tracker: task.tracker }), ...(task.work && { work: true as const }),
      ...(task.mode !== undefined && { mode: task.mode }), state: task.state, ...(task.forget === true && { forget: true as const }),
    }))
  const old: Past[] = kept
    .filter(record => record.mode !== 'look' && record.mode !== 'goal'
      && (record.state === undefined || record.state === 'done' || record.state === 'failed' || record.state === 'stopped'))
    .map(record => ({
      deed: record, crew: record.crew, project: record.project,
      ...(record.tracker !== undefined && { tracker: record.tracker }), ...(record.work && { work: true as const }),
      ...(record.mode !== undefined && { mode: record.mode }), state: record.state, ...(record.forget === true && { forget: true as const }),
    }))
  return [...live, ...old].sort((a, b) => b.deed.at - a.deed.at)
}

/** Past tasks of a crew for its memory page, the full ones and those kept after pruning alike. */
export function pastDeeds(store: Store, crew: string): { deed: Deed, hidden?: true }[] {
  return pastOf(store, crew).map(({ deed, forget }) => ({ deed, ...(forget === true && { hidden: true as const }) }))
}

/** Agreements of accepted common goals that this crew has taken part in. Waiting or rejected goals are not kept here. */
function agreementsOf(store: Store, config: Config, crew: string): string[] {
  const names = Object.fromEntries(Object.entries(config.crews).map(([id, one]) => [id, one.name]))
  return store.listTasks({ top: true, looks: true })
    .filter(other => other.mode === 'goal' && other.goalState?.phase === 'accepted' && other.goalState.agreement !== undefined && (other.crews ?? []).includes(crew))
    .map(other => redact(goalAgreementText(other.goalState!.agreement!, names)))
}

export function memoryFor(store: Store, config: Config, task: Task): string {
  const root = rootOf(store, task)
  if (!root.crew) return ''
  const mode = modeOf(root, task)
  if (mode === 'none') return ''
  const agreements = agreementsOf(store, config, root.crew)
  const since = pastOf(store, root.crew)
    .filter(other => other.deed.id !== root.id && other.forget !== true
      && (other.state === 'done' || other.state === 'failed' || other.state === 'stopped')
      && mayHear(config, root, { crew: other.crew, project: other.project ?? '', ...(other.tracker !== undefined && { tracker: other.tracker }), ...(other.work && { work: true as const }) }))
  const deeds = since.map(other => other.deed).filter(deed => !emptyOf(deed))
  if (!deeds.length && !agreements.length) return ''
  const head = `${INTRO}\n\n`
  const agreed = agreements.length ? `Договорённости принятых общих дел:\n${agreements.join('\n\n')}` : ''
  if (!deeds.length) return redact(clip(`${head}${quote(agreed)}`, TOTAL))
  const room = TOTAL - head.length - quote('').length - (agreed ? agreed.length + 2 : 0)
  let body: string
  if (mode === 'review') {
    const details = deeds.slice(0, DETAILED).map(deed => clip(redact(detailOf(deed, true)), DETAIL))
    body = assemble(details, [], Math.max(0, room))
  } else {
    const details = deeds.slice(0, DETAILED).map(deed => clip(redact(detailOf(deed, false)), DETAIL))
    const lines = deeds.slice(DETAILED, DETAILED + LINES).map(deed => redact(lineOf(deed)))
    body = assemble(details, lines, Math.max(0, room))
  }
  if (!body.trim()) return redact(clip(`${head}${quote(agreed)}`, TOTAL))
  const joined = agreed ? `${agreed}\n\n${body}` : body
  let result = redact(`${head}${quote(joined)}`)
  while (result.length > TOTAL && body.length > 0) {
    body = body.slice(0, Math.max(0, body.length - (result.length - TOTAL)))
    result = redact(`${head}${quote(agreed ? `${agreed}\n\n${body}` : body)}`)
  }
  return result
}
