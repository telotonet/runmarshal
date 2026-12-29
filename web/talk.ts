import { tr } from './language.ts'
import { kept } from './kept.ts'
import type { Party, TalkRow } from '../src/types.ts'
import { moment } from './graph.ts'
import { button, el } from './parts.ts'

// Who thinks, says and hands over what, under the graph. The newest is below.

export interface TalkBlock {
  show(root: string | undefined, name?: string): void // the task open in the course; only a name: a crew that has said nothing yet
  add(root: string, row: TalkRow): void
  again(): void // the connection was lost, or something has been handed over: the history is read anew
  rows(root: string): TalkRow[]      // nothing while the talk of another one is shown
  hide(hidden: boolean): void
}
export interface TalkOptions {
  load(root: string, before?: number): Promise<{ rows: TalkRow[], more?: true }>
  onRow(root: string, row: TalkRow): void
  onShown?(): void                   // another talk has taken the place of the old one
}

// ---------- words ----------

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const same = (a: Party | undefined, b: Party | undefined) => a?.id === b?.id && a?.helper === b?.helper && a?.name === b?.name

export interface Line extends TalkRow { count: number }

// «Читает cart.ts» and then «Читает letter.ts» is one line: otherwise a few files push out everything that has been said.
const FILES = 4
function together(last: string, next: string): string | undefined {
  const [verb, names] = parted(last), [again, name] = parted(next)
  if (!/^(?:читает|правит)$/i.test(verb) || verb !== again) return undefined
  const all = [...new Set([...names.split(', '), name])].filter((one, _, them) => one !== tr('проект') || them.length === 1)
  return `${verb} ${all.join(', ')}`
}
const parted = (text: string): [verb: string, rest: string] => [text.slice(0, text.indexOf(' ')), text.slice(text.indexOf(' ') + 1)]
/** Of a long row of files the last ones. */
function fewer(text: string): string {
  const [verb, rest] = parted(text), names = rest.split(', ')
  return names.length > FILES ? tr`${verb} ${names.slice(-FILES).join(', ')} и ещё ${names.length - FILES}` : text
}

/** The same thing done by the same one again and again is one line with a number. */
export function lines(rows: TalkRow[]): Line[] {
  const all: Line[] = []
  // What somebody says at the end he also hands over, and once is enough.
  const plain = (text: string) => text.replace(/\s+/g, ' ').replace(/[.…]+$/, '')
  const handed = new Set(rows.filter(({ kind }) => ['pass', 'answers'].includes(kind)).flatMap(({ who, text, whole }) => [text, whole ?? text].map(text => `${who.id}#${who.helper ?? ''} ${plain(text)}`)))
  for (const row of rows) {
    if (row.kind === 'says' && handed.has(`${row.who.id}#${row.who.helper ?? ''} ${plain(row.whole ?? row.text)}`)) continue
    const last = all.at(-1)
    const files = last?.kind === 'does' && row.kind === 'does' && last.text !== row.text && same(row.who, last.who) ? together(last.text, row.text) : undefined
    if (files) all[all.length - 1] = { ...last!, at: row.at, text: files }
    else if (last && row.kind === last.kind && row.text === last.text && same(row.who, last.who) && same(row.to, last.to) && ['does', 'thinks', 'says'].includes(row.kind)) all[all.length - 1] = { ...last, at: row.at, count: last.count + 1 }
    else all.push({ ...row, count: 1 })
  }
  return all.map(line => line.kind === 'does' ? { ...line, text: fewer(line.text) } : line)
}

/** Old and new rows together, each once, in the order of time. */
export function joined(old: TalkRow[], fresh: TalkRow[]): TalkRow[] {
  const all = new Map([...old, ...fresh].map(row => [row.key, row]))
  return [...all.values()].sort((a, b) => a.at - b.at)
}

/** Said by one crew to another, see `newsRow` in src/talk.ts: rows carry the ids of crews, old ones only the names. */
export const ofCrews = ({ key }: Pick<TalkRow, 'key'>): boolean => /^n\d/.test(key)
/** Before the words of a crew: what they are. */
export const howSaid = (kind: TalkRow['kind']): string => kind === 'asks' ? tr('Спрашивает: ') : kind === 'answers' ? tr('Отвечает: ') : ''
export const FATE = { waits: tr('ждёт следующую задачу'), held: tr('сверх предела, никого не отвлекло') } as const satisfies Record<NonNullable<TalkRow['mark']>, string>

/** Who speaks, to whom, and what, for one line. */
export function told(row: TalkRow): { who: string, to?: string, how?: string, text: string, fate?: string } {
  const { who, to, kind, text, mark } = row
  if (ofCrews(row)) return { who: who.name, ...(to && { to: to.name }), text: howSaid(kind) + text, ...(mark && { fate: FATE[mark] }) }
  if (kind === 'owner') return { who: tr('Вы'), text }
  if (kind === 'note') return { who: 'baton', text: capital(text) }
  if (kind === 'thinks') return text ? { who: who.name, how: tr('думает'), text } : { who: who.name, text: tr('Думает') }
  return { who: who.name, ...(to && { to: to.name }), text: kind === 'does' ? capital(text) : kind === 'asks' ? tr`Просит: ${/^.[а-яё ]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text}` : text }
}

// ---------- page ----------

type Mode = 'line' | 'some' | 'wide'
const MODE = 'baton-talk', KEEP = 400, SLOW = 300, PHONE = globalThis.matchMedia?.('(max-width: 719px)'), LOW = globalThis.matchMedia?.('(max-height: 599px)')

export function mountTalk(node: HTMLElement, options: TalkOptions): TalkBlock {
  // `root` and `name` are what is shown now; `wanted` is what was asked for. They change together, after the answer.
  // While the answer is on its way the old pair stays visible; `slow` once that has become long, `failed` if there was no answer.
  let root: string | undefined, name = '', wanted: string | undefined, wantedName = '', loading = false, slow = false, failed = false
  let pending: TalkRow[] = [], timer: ReturnType<typeof setTimeout> | undefined
  let rows: TalkRow[] = [], more = false, read = false, older = false, asked = 0
  let hidden = false, sheet = false, stuck = true, unread = 0
  let mode = (kept.get(MODE) ?? (LOW?.matches ? 'line' : 'some')) as Mode

  const title = el('h2', '', tr('Разговор')), whose = el('span', 'whose')
  const last = button('', 'last', () => set(PHONE.matches ? 'wide' : 'some'))
  const less = button('', 'fold', () => set(PHONE.matches ? 'line' : mode === 'line' ? 'some' : 'line'))
  const wide = button('', 'fold', () => set(mode === 'wide' ? 'some' : 'wide'))
  const list = el('ol', 'said'), fresh = button('', 'fresh', () => { down(); list.querySelector<HTMLElement>('li:last-child button')?.focus({ preventScroll: true }) })
  list.ariaLabel = tr('Что сказано по задаче')
  last.id = 'talk-last'
  less.id = 'talk-less'
  const empty = el('p', 'quiet-words')
  node.append(el('div', 'talk-head', title, whose, last, wide, less), list, empty, fresh)

  function set(next: Mode): void {
    if (PHONE.matches) sheet = next === 'wide'
    else kept.set(MODE, mode = next)
    frame()
    if (next !== 'line') down()
    if (PHONE.matches) (sheet ? less : last).focus({ preventScroll: true })
  }

  function frame(): void {
    const now = PHONE.matches ? sheet ? 'sheet' : 'line' : mode
    node.dataset.mode = now
    less.textContent = now === 'sheet' ? tr('Закрыть') : now === 'line' ? tr('Показать') : tr('Свернуть')
    wide.textContent = now === 'wide' ? tr('Меньше') : tr('Развернуть')
    less.setAttribute('aria-expanded', String(now !== 'line'))
  }

  function down(): void {
    stuck = true
    unread = 0
    list.scrollTop = list.scrollHeight
    count()
  }
  function count(): void {
    fresh.hidden = !unread
    fresh.textContent = tr`Новое: ${unread}`
  }

  const known = new Map<string, { node: HTMLElement, was: string }>()
  function rowNode(line: Line): HTMLElement {
    const now = JSON.stringify([line.text, line.whole, line.at, line.count, line.who.name, line.mark]), old = known.get(line.key)
    if (old?.was === now) return old.node
    const crews = ofCrews(line), { who, to, how, text, fate } = told(crews ? { ...line, text: line.whole ?? line.text } : line)
    const press = button('', 'row', () => options.onRow(root!, line))
    press.tabIndex = -1
    const whole = !crews && (line.kind === 'pass' || line.kind === 'back') && line.whole && line.whole !== line.text ? line.whole : ''
    // A label that is only the beginning of the whole would be read twice.
    const label = whole && !whole.startsWith(text.replace(/…$/, '')) ? `${text}. ` : ''
    press.append(el('time', '', moment(line.at, Date.now())), el('span', 'who', el('b', '', who), how && ` ${how}`, to && el('i', '', '→'), to && el('b', '', to)),
      el('span', 'words', label ? el('b', '', label) : whole ? '' : text, whole, line.count > 1 && el('span', 'times', `×${line.count}`)), ...fate ? [el('span', 'fate', fate)] : [])
    // An arrow says nothing to those who listen.
    if (to) press.querySelector('i')!.ariaHidden = 'true'
    const item = old?.node ?? el('li')
    item.dataset.kind = line.kind
    item.classList.toggle('crews', crews)
    item.replaceChildren(press)
    known.set(line.key, { node: item, was: now })
    return item
  }

  function draw(): void {
    node.hidden = hidden || !(root || name || wanted)
    node.setAttribute('aria-busy', String(loading))
    frame()
    if (node.hidden) return
    whose.textContent = name
    const all = lines(rows), nodes = all.map(rowNode), keys = new Set(all.map(({ key }) => key))
    for (const key of known.keys()) if (!keys.has(key)) known.delete(key)
    const held = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined
    // Only what has changed is moved: a row in focus stays where it is.
    nodes.forEach((item, i) => { if (list.children[i] !== item) list.insertBefore(item, list.children[i] ?? null) })
    while (list.children.length > nodes.length) list.lastChild!.remove()
    if (held && !held.isConnected) nodes.at(-1)?.querySelector('button')?.focus({ preventScroll: true })
    // One stop of the Tab key for the whole list, the arrows go on from there.
    if (!list.querySelector('button[tabindex="0"]')) nodes.at(-1)?.firstElementChild?.setAttribute('tabindex', '0')
    // One line has no room for the name of a crew, so it does not show the words of another one for long.
    const other = wanted !== root && (slow || failed || !root), waits = failed ? tr('Не удалось загрузить разговор, попробую ещё раз') : tr('Загружаю…')
    const newest = other ? undefined : all.at(-1), words = newest && told(newest)
    last.replaceChildren(...words ? [el('b', '', [words.who, words.how].filter(Boolean).join(' ') + (words.to ? ` → ${words.to}` : '')), ` ${words.text}`] : [other ? waits : tr('Пока тихо')])
    empty.hidden = Boolean(all.length) || !(read || !root)
    empty.textContent = wanted !== undefined && !root ? waits : tr('Пока тихо. Здесь будет видно, кто что говорит и кому передаёт работу.')
    if (stuck) down()
    count()
  }

  function clear(): void {
    rows = []
    known.clear()
    list.replaceChildren()
    ;[more, read, older, stuck, unread] = [false, false, false, true, 0]
  }

  // `of`: whose talk to read, by default the one wanted. `from`: what was before it, asked for by scrolling up.
  function load(of = wanted, from?: number): void {
    if (of === undefined) return
    const mine = of, earlier = from !== undefined, turn = earlier ? asked : ++asked
    if (earlier) older = true
    else {
      loading = true
      failed = older = false
      node.setAttribute('aria-busy', 'true')
    }
    options.load(mine, from).then(answer => {
      // A stale answer, of an earlier choice or of an older page, changes nothing.
      if (turn !== asked || mine !== wanted) return
      const swapped = mine !== root
      if (swapped) {
        root = mine
        name = wantedName
        clear()
      }
      const height = list.scrollHeight - list.scrollTop, first = answer.rows[0]
      // After a long break the new end may not reach the old one: nothing may look as if it had not been.
      const torn = earlier ? false : Boolean(answer.more && first && !answer.rows.some(({ key }) => rows.some(row => row.key === key)))
      // What was said after the answer had been written is newer than the answer.
      rows = joined(joined(torn ? rows.filter(({ at }) => at >= first!.at) : rows, answer.rows), pending)
      pending = []
      if (earlier || torn || !read) more = Boolean(answer.more)
      read = true
      if (!earlier) loading = false
      draw()
      if (swapped) options.onShown?.()
      if (earlier) list.scrollTop = list.scrollHeight - height
    }).catch(() => {
      if (turn !== asked) return
      // The old talk stays under its own name, and the next look at this crew asks again.
      if (!earlier) {
        loading = false
        failed = true
      }
      draw()
    }).finally(() => {
      if (turn !== asked) return
      older = false
    })
  }

  list.onscroll = () => {
    stuck = list.scrollHeight - list.scrollTop - list.clientHeight < 12
    if (stuck && unread) { unread = 0; count() }
    if (list.scrollTop < 40 && more && read && !older && wanted === root) load(root, rows[0]!.at)
  }
  list.onkeydown = event => {
    const all = [...list.querySelectorAll<HTMLElement>('button')], at = all.indexOf(event.target as HTMLElement)
    const next = { ArrowUp: all[at - 1], ArrowDown: all[at + 1], Home: all[0], End: all.at(-1) }[event.key]
    if (!next) return
    event.preventDefault()
    all[at]?.setAttribute('tabindex', '-1')
    next.tabIndex = 0
    next.focus()
  }
  node.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !sheet) return
    event.stopPropagation()
    set('line')
  })
  PHONE?.addEventListener('change', () => { sheet = false; frame() })
  new ResizeObserver(() => { if (stuck) list.scrollTop = list.scrollHeight }).observe(list)
  frame()

  return {
    show(next, whose = '') {
      const same = next === wanted
      if (same && whose === wantedName && !failed) return
      wantedName = whose
      // Nothing to read: a crew with no work has only its name and "Пока тихо".
      if (next === undefined) {
        asked++
        wanted = root = undefined
        name = whose
        loading = failed = sheet = false
        pending = []
        clear()
        return draw()
      }
      if (next === root) name = whose
      wanted = next
      // Coming back reads it anew too: something may have been said while he looked at another crew.
      if (!same || failed) {
        if (!same) {
          pending = []
          slow = false
          clearTimeout(timer)
          timer = setTimeout(() => { slow = true; if (wanted !== root) draw() }, SLOW)
        }
        load()
      }
      draw()
    },
    add(of, row) {
      if (of !== root) {
        // Its talk is on the way, and the answer may have been written before this.
        if (of === wanted) pending = joined(pending, [row])
        return
      }
      const isNew = !rows.some(({ key }) => key === row.key)
      rows = joined(rows, [row])
      // Only the end is kept while nobody reads the beginning; the rest is on the disk.
      if (stuck && rows.length > KEEP) { rows = rows.slice(-KEEP); more = true }
      if (isNew && !stuck) unread++
      draw()
    },
    again: () => load(),
    rows: of => of === root ? rows : [],
    hide(value) {
      if (hidden === value) return
      hidden = value
      draw()
    },
  }
}
