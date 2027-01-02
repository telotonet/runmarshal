import { tr } from './language.ts'
import { asks, type Ask } from './marshal-you.ts'
import type { Host } from './marshal-parts.ts'

// The page calls the owner by a note of the system when something begins to wait and he is not looking at it.

const mark = ({ id, about }: Ask): string => `${id} ${about ?? ''}`

/** What did not wait at the last look. At the first look nothing is new. */
export function begun(last: Set<string> | undefined, now: Ask[]): { known: Set<string>, fresh: Ask[] } {
  return { known: new Set(now.map(mark)), fresh: last ? now.filter(ask => !last.has(mark(ask))) : [] }
}

let last: Set<string> | undefined
export function callOwner(host: Host): void {
  const { known, fresh } = begun(last, asks(host)), [first, ...rest] = fresh
  last = known
  if (!first || document.hasFocus() || !('Notification' in window) || Notification.permission !== 'granted') return
  const note = new Notification(first.title, { body: [first.about, rest.length > 0 && tr`И ещё ${rest.length}`].filter(Boolean).join('\n'), tag: 'runmarshal' })
  note.onclick = () => { window.focus(); location.hash = 'you'; note.close() }
}
