import { tr } from './language.ts'
import { door } from './kept.ts'
import { asks } from './marshal-you.ts'
import type { Ask } from './marshal-you.ts'
import { helpersOf } from './marshal-map.ts'
import { sessionName } from './marshal-agents.ts'
import type { Host } from './marshal-parts.ts'
import type { Outside } from '../src/external.ts'

// The page calls the owner by a note of the system while he is not looking at it.

type About = 'ask' | 'end' | 'word'
export const ABOUT: [id: About, name: string, hint: string][] = [
  ['ask', tr('Кому-то нужны вы'), tr('Вопрос, письмо или готовая работа ждёт решения')],
  ['end', tr('Агент закончил'), tr('Если работал дольше минуты. Субагенты не беспокоят')],
  ['word', tr('Маршал ответил'), '']]
export const wanted = (id: About): boolean => door.get(`note-${id}`) !== 'no'
export const allowed = (): NotificationPermission | 'none' => 'Notification' in window ? Notification.permission : 'none'
export const calls = (): boolean => allowed() === 'granted' && wanted('end')

/** The same tag in two open tabs is one note. */
export function note({ title, body, tag, go }: { title: string, body?: string, tag: string, go?: string }): void {
  const node = new Notification(title, { body, tag: `runmarshal-${tag}`, icon: '/ui/icon.svg' })
  node.onclick = () => { window.focus(); if (go) location.hash = go; node.close() }
}

const mark = ({ id, about }: Ask): string => `${id} ${about ?? ''}`
/** What did not wait at the last look. At the first look nothing is new. */
export function begun(last: Set<string> | undefined, now: Ask[]): { known: Set<string>, fresh: Ask[] } {
  return { known: new Set(now.map(mark)), fresh: last ? now.filter(ask => !last.has(mark(ask))) : [] }
}

const LONG = 60_000
/** Who has worked long and stands now, his helpers too. `since`: when each was first seen at work. */
export function ended(since: Map<string, number>, rows: Outside[], now: number): Outside[] {
  return rows.filter(row => !row.parent && !row.hidden).filter(row => {
    if ([row, ...helpersOf(rows, row.id)].some(({ state }) => state === 'busy')) { if (!since.has(row.id)) since.set(row.id, now); return false }
    const from = since.get(row.id)
    since.delete(row.id)
    return from !== undefined && now - from >= LONG
  })
}

let last: Set<string> | undefined, heard: string | undefined
const since = new Map<string, number>()
export function callOwner(host: Host): void {
  const { known, fresh } = begun(last, asks(host)), [first, ...rest] = fresh, done = ended(since, host.office.sessions, Date.now())
  const word = host.office.words.findLast(({ by, thinking }) => by === 'marshal' && !thinking), answered = heard !== undefined && word && word.id !== heard ? word : undefined
  last = known
  heard = word?.id ?? ''
  if (document.hasFocus() || allowed() !== 'granted') return
  if (first && wanted('ask')) note({ title: first.title, body: [first.about, rest.length > 0 && tr`И ещё ${rest.length}`].filter(Boolean).join('\n'), tag: 'ask', go: 'you' })
  if (wanted('end')) for (const row of done.slice(0, 5)) note({ title: row.state === 'failed' ? tr`Сбой: ${sessionName(row)}` : tr`Закончил: ${sessionName(row)}`, body: [row.source, row.project].filter(Boolean).join(' · '), tag: row.id, go: `session:${encodeURIComponent(row.id)}` })
  if (answered && wanted('word')) note({ title: tr('Маршал ответил'), body: answered.text.slice(0, 200), tag: 'word', go: 'marshal' })
}
