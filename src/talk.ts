import { getConfig, own } from './config.ts'
import { cut, handOvers, placesOf, remembered } from './course.ts'
import { openQuestions } from './crew.ts'
import { redact } from './secrets.ts'
import type { Said, Store } from './store.ts'
import type { CrewNews, Helper, Leg, Party, TalkRow, Task } from './types.ts'
import { CALLS, deedWords, NAMELESS, spoken } from './words.ts'

// The conversation of a task: thoughts, words, deeds and what is handed over, for the owner to read. See docs/LIVE.md.

export interface Talk { rows: TalkRow[], more?: true } // oldest first; more: there is something before them

const LINE = 160
const WHOLE = 2000
const NAME = 60
const OWNER: Party = { name: 'Вы' }, GOAL_LEAD: Party = { name: 'Общий ведущий' }
const BATON: Party = { name: 'baton' }
const CHECK: Party = { id: 'check', name: 'Проверка' }

// ---------- who speaks ----------

interface Cast { root: Task, steps: Task[], party(step: string): Party }

function castOf(store: Store, task: Task): Cast {
  const root = task.parent === undefined ? task : store.getTask(task.parent) ?? task
  const steps = store.steps(root.id), place = placesOf(steps)
  // A member is called as the first one who has stood there.
  const party = (step: string): Party => {
    const id = place.get(step)
    const who = steps.find(other => id === undefined ? other.id === step : place.get(other.id) === id)?.who
    return { ...(id !== undefined && { id }), name: cut(who, NAME) || 'Исполнитель' }
  }
  return { root, steps, party }
}

const helperParty = (host: Party, helper: string, known?: Helper): Party => ({ ...host, helper, name: cut(known?.name, NAME) || NAMELESS })

/** The line and, when it does not say all, the whole. */
function words(text: string): Pick<TalkRow, 'text' | 'whole'> {
  const whole = redact(text).trim(), line = cut(whole, LINE)
  return { text: line, ...(whole.replace(/\s+/g, ' ') !== line && { whole: whole.length > WHOLE ? `${whole.slice(0, WHOLE - 1)}…` : whole }) }
}

const SAID = { tells: 'pass', asks: 'asks', answers: 'answers', facts: 'pass' } as const satisfies Record<CrewNews['kind'], TalkRow['kind']>

/** Words between two crews. `name`: of a crew, undefined when it is gone. */
export function newsRow({ id, at, from, to, kind, text, step, root, held }: CrewNews, name = (crew: string) => own(getConfig().crews, crew)?.name): TalkRow {
  const crew = (id: string): Party => ({ id, name: cut(name(id), NAME) || 'Команда, которой уже нет' })
  return { key: `n${id}`, at, ...(step !== undefined && { step }), who: crew(from), to: crew(to), kind: SAID[kind], ...words(text), ...(held ? { mark: 'held' as const } : root === undefined && { mark: 'waits' as const }) }
}

// ---------- the journal and the trace ----------

/** One row of the journal or of the trace as the page shows it, in the history and at the moment it is said. Undefined: nothing for people in it. */
export function rowOf(store: Store, said: Said): TalkRow | undefined {
  const task = store.getTask(said.task)
  return task && rowIn(castOf(store, task), store, said)
}

function rowIn({ root, party }: Cast, store: Store, said: Said): TalkRow | undefined {
  // Said before the task was given to baton, to somebody who is not in the crew.
  if (said.leg < 0) return undefined
  // What linked crews say has rows of its own, see newsRow().
  if (said.from === 'journal' && (said.kind === 'news' || said.kind === 'aside')) return undefined
  const inside = said.task !== root.id
  const row = (key: string, who: Party, kind: TalkRow['kind'], text: string): TalkRow | undefined =>
    text.trim() ? { key, at: said.at, ...(inside && { step: said.task }), who, kind, ...words(text) } : undefined

  if (said.from === 'trace') {
    const { helper, kind, text } = said, host = party(said.task)
    const who = helper === undefined ? host : helperParty(host, helper, store.helpers(said.task).find(({ id }) => id === helper))
    return isCall(kind, text) ? undefined : row(`t${said.id}`, who, kind, kind === 'does' ? deed(text) : spoken(text))
  }
  const key = `j${said.id}`, { agent, kind, text } = said
  if (isCall(kind, text)) return undefined
  if (kind === 'tool') return row(key, party(said.task), 'does', deedWords(text))
  if (kind === 'text') return row(key, party(said.task), 'says', spoken(text).replace(/^ИТОГ:\s*/gim, ''))
  // The task and its step both keep the words of the owner. What baton or the common lead says to an agent is not from him.
  if (kind === 'user') return agent === 'baton' || agent === 'goal' ? row(key, BATON, 'note', text) : inside ? undefined : row(key, OWNER, 'owner', text)
  if (agent === 'owner') return row(key, OWNER, 'owner', 'Продолжайте')
  if (agent !== 'baton') return row(key, party(said.task), 'says', text) // why it cannot go on
  return row(key, BATON, 'note', noteWords(text, inside))
}

// What a helper is asked for has a line of its own, see asksOf().
const isCall = (kind: string, text: string): boolean => (kind === 'tool' || kind === 'does') && CALLS.test(text.split(':')[0]!.toLowerCase())

/** Of a helper the driver may have said it in plain words already. */
const deed = (text: string): string => /^[\w.-]+(?:: |$)/.test(text) ? deedWords(text) : text

function noteWords(text: string, inside: boolean): string {
  // A red check of a crew is handed over by itself, see handOvers().
  if (text.startsWith('Проверка «')) return inside ? '' : text
  return text.startsWith('Ответ не годится') ? 'Ответ неполный, прошу прислать его ещё раз' : text.charAt(0).toUpperCase() + text.slice(1)
}

// ---------- what follows from the rest of the database ----------

const ENDS: Partial<Record<Helper['state'], string>> = { done: 'Закончил', failed: 'Не получилось', lost: 'Не дождались' }

/** What a helper was asked for and what it has answered. */
export function helperRows(store: Store, step: string, helper: Helper): TalkRow[] {
  const task = store.getTask(step)
  return task ? asksOf(castOf(store, task), step, helper, store.helpers(step)) : []
}

function asksOf({ root, party }: Cast, step: string, { id, parent, asked, name, state, since, ended, result }: Helper, all: Helper[]): TalkRow[] {
  const member = party(step), it = helperParty(member, id, { id, name, state, since })
  const host = parent === undefined ? member : helperParty(member, parent, all.find(other => other.id === parent))
  const row = (key: string, at: number, who: Party, to: Party, kind: TalkRow['kind'], text: string): TalkRow =>
    ({ key: `${key}:${step}:${id}`, at, ...(step !== root.id && { step }), who, to, kind, ...words(text) })
  const end = result?.trim() ? spoken(result) || ENDS[state] : ENDS[state]
  // Not every program tells what it has asked for, and then nobody is quoted.
  return [asked?.trim() ? row('a', since, host, it, 'asks', asked) : row('a', since, host, it, 'does', 'Зовёт на помощь'), ...(ended !== undefined && end ? [row('r', ended, it, host, 'answers', end)] : [])]
}

function derived({ root, steps, party }: Cast, store: Store, ai?: (leg: Leg) => string): TalkRow[] {
  const place = placesOf(steps), legs = remembered(store)
  const names = new Map(steps.flatMap(({ id }): [string, Party][] => place.has(id) ? [[place.get(id)!, party(id)]] : []))
  const nameOf = (id: string): Party => id === 'check' ? CHECK : names.get(id) ?? { id, name: 'Исполнитель' }
  // A task that has come by itself was not given in the words of the owner.
  const first: TalkRow = { key: 'task', at: root.createdAt, ...(root.goal !== undefined ? { who: GOAL_LEAD, kind: 'says', ...words(root.prompt) } : root.source === undefined ? { who: OWNER, kind: 'owner', ...words(root.prompt) } : { who: BATON, kind: 'note', ...words(`Новая задача: ${root.title}`) }) }
  const passes = handOvers({ root, steps, place, legs }).filter(({ text }) => text).map(({ from, to, kind, at, step, text, whole }): TalkRow =>
    ({ key: `p:${from}:${to}:${at}`, at, step, who: nameOf(from), to: nameOf(to), kind: kind === 'back' ? 'back' : 'pass', text, ...(whole && { whole }) }))
  const green = (root.checks ?? []).filter(({ ok, before }) => ok && !before).map(({ at, step }): TalkRow => ({ key: `c${at}`, at, step, who: CHECK, kind: 'says', text: 'Всё прошло' }))
  const questions = steps.filter(({ step, state }) => step === 'plan' && state === 'done').flatMap((step): TalkRow[] => {
    const asked = openQuestions([step])
    return asked.length ? [{ key: `q:${step.id}`, at: legs(step.id).at(-1)?.endedAt ?? step.updatedAt, step: step.id, who: party(step.id), to: OWNER, kind: 'asks', ...words(asked.join('\n')) }] : []
  })
  const helpers = [root, ...steps].flatMap(({ id }) => { const all = store.helpers(id); return all.flatMap(helper => asksOf({ root, steps, party }, id, helper, all)) })
  // Somebody else has gone on with the step, for example because the limit of the first one was over.
  const others = !ai ? [] : steps.flatMap(({ id }) => legs(id).flatMap((leg, index, all): TalkRow[] => {
    const name = ai(leg)
    return index && all[index - 1]!.agent !== leg.agent && ai(all[index - 1]!) !== name ? [{ key: `l${leg.id}`, at: leg.startedAt, step: id, who: BATON, kind: 'note', ...words(`${party(id).name}: вместо ${ai(all[index - 1]!)} теперь работает ${name}`) }] : []
  }))
  const news = store.newsOf(root.id).map(one => newsRow(one))
  return [first, ...news, ...passes, ...green, ...questions, ...helpers, ...others]
}

/** The history of a task with all its steps. `before`: only what was said earlier than that. `ai`: the plain name of who had a run. */
export function talkOf(store: Store, task: Task, limit: number, before = Number.MAX_SAFE_INTEGER, ai?: (leg: Leg) => string): Talk {
  const cast = castOf(store, task), tasks = [cast.root, ...cast.steps].map(({ id }) => id)
  let said: TalkRow[] = [], from = before, over = false
  // Not every row of the journal is for people, so one page of it may be too little.
  while (!over && said.length <= limit) {
    const page = store.talk(tasks, limit, from)
    said = [...page.flatMap(one => rowIn(cast, store, one) ?? []), ...said]
    over = !page.length
    if (!over) from = page[0].at
  }
  const rows = [...derived(cast, store, ai).filter(({ at }) => at < before && (over || at >= from)), ...said].sort((a, b) => a.at - b.at)
  // Rows of one moment are never parted, or the next page would miss some.
  const start = rows.at(-limit)?.at ?? 0, shown = rows.filter(({ at }) => at >= start)
  return { rows: shown, ...((!over || shown.length < rows.length) && { more: true }) }
}
