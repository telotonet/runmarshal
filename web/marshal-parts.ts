/// <reference lib="dom" />
import { english, tr } from './language.ts'
import { act, button, el } from './parts.ts'
import type { Child } from './parts.ts'
import type { OfficeView } from '../src/office.ts'
import type { Graph } from '../src/types.ts'
import type { Section } from './settings.ts'

export type Panel = { kind: 'run' | 'step' | 'flow' | 'session' | 'crew' | 'project' | 'check' | 'tie' | 'setup' | 'source' | 'accept' | 'work', id?: string, at?: number, to?: string }
export interface Host {
  office: OfficeView
  graph: Graph
  panel?: Panel
  away?: number // when the owner was last here, while he has not read what went on since
  api(path: string, method?: string, body?: unknown): Promise<any>
  /** Does it, tells what went wrong, and brings fresh data. */
  attempt(run: () => Promise<unknown>, done?: string): Promise<boolean>
  draw(): void
  open(panel?: Panel): void
  go(view: string): void
  tell(text: string, bad?: boolean): void
}

const locale = english ? 'en-GB' : 'ru'
export const clock = (at: number): string => new Date(at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
export const date = (at: number): string => new Date(at).toLocaleDateString(locale, { day: 'numeric', month: 'long', ...(new Date(at).getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) })
export function day(at: number): string {
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400_000)
  return days === 0 ? clock(at) : days === 1 ? tr`завтра ${clock(at)}` : days === -1 ? tr`вчера ${clock(at)}` : `${new Date(at).toLocaleDateString(locale, { day: 'numeric', month: 'short' })} ${clock(at)}`
}
export function span(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  return minutes < 1 ? tr('меньше минуты') : minutes < 60 ? tr`${minutes} мин` : minutes < 60 * 36 ? tr`${Math.round(minutes / 60)} ч` : tr`${Math.round(minutes / 1440)} дн`
}
export const ago = (at: number): string => Date.now() - at < 60_000 ? tr('только что') : tr`${span(Date.now() - at)} назад`

/** Apple machines carry ⌘, the rest carry Ctrl: a shortcut is named after what the machine has. */
export const apple = (): boolean => /Mac|iPhone|iPad/.test(navigator.platform)

// ---------- forms ----------

// What is being typed outlives every redraw.
const drafts = new Map<string, string>()
export const typed = (id: string, usual = ''): string => drafts.get(id) ?? usual
export const write = (id: string, text: string): void => { drafts.set(id, text) }
export function forget(start: string): void { for (const id of [...drafts.keys()]) if (id.startsWith(start)) drafts.delete(id) }

let count = 0
export function field(label: string, control: HTMLElement, hint?: Child): HTMLElement {
  control.id ||= `f${++count}`
  const name = el('label', '', label)
  name.htmlFor = control.id
  return el('div', 'field', name, control, hint && el('p', 'hint', hint))
}
export function input(id: string, usual = '', { hint = '', type = 'text', list = '' }: { hint?: string, type?: string, list?: string } = {}): HTMLInputElement {
  const node = el('input')
  if (list) node.setAttribute('list', list)
  Object.assign(node, { id, type, placeholder: hint, value: typed(id, usual), autocomplete: 'off', spellcheck: false, oninput: () => drafts.set(id, node.value) })
  return node
}
/** The main button that follows the field of a text, if there is one. */
const beside = (box: HTMLTextAreaElement): HTMLButtonElement | undefined => {
  for (let place = box.closest('.field')?.nextElementSibling; place; place = place.nextElementSibling) {
    const found = place.querySelector<HTMLButtonElement>('button.main')
    if (found) return found
  }
}
export function area(id: string, usual = '', { hint = '', rows = 3 } = {}): HTMLTextAreaElement {
  const node = el('textarea')
  Object.assign(node, { id, placeholder: hint, rows, value: typed(id, usual), oninput: () => drafts.set(id, node.value) })
  // ⌘Enter (Ctrl+Enter elsewhere) presses the main button beside the field like a click; a plain Enter stays a new line.
  node.onkeydown = event => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.isComposing) return
    event.preventDefault()
    beside(node)?.click()
  }
  node.onfocus = () => { const go = beside(node); if (go) go.title = apple() ? '⌘Enter' : 'Ctrl+Enter' }
  return node
}
export function choose(id: string, options: [value: string, text: string, off?: boolean][], usual = '', change?: (value: string) => void): HTMLSelectElement {
  const node = el('select')
  node.id = id
  for (const [value, text, off] of options) { const option = new Option(text, value); option.disabled = off === true; node.append(option) }
  node.value = typed(id, usual)
  if (node.selectedIndex < 0) node.selectedIndex = 0
  // A list is always on something, so what is seen is what is sent.
  if (!change) drafts.set(id, node.value)
  node.onchange = () => { drafts.set(id, node.value); change?.(node.value) }
  return node
}
export function tick(id: string, label: string, usual: boolean, change?: (on: boolean) => void, hint?: string): HTMLElement {
  const node = el('input')
  Object.assign(node, { id, type: 'checkbox', checked: change ? usual : typed(id, String(usual)) === 'true' })
  node.onchange = () => change ? change(node.checked) : drafts.set(id, String(node.checked))
  if (!change) drafts.set(id, String(node.checked))
  const name = el('label', 'tick', node, el('span', '', label, hint && el('small', '', hint)))
  return name
}
/** What may be put into a field that names it in `list`. */
export function choices(id: string, options: string[]): HTMLElement {
  const node = el('datalist', '', ...options.map(text => new Option(text, text)))
  node.id = id
  return node
}
export const ticked = (id: string): boolean => drafts.get(id) === 'true'

/** Asks once more in the same place. */
export const main = (text: string, run: () => Promise<unknown>): HTMLButtonElement => act(text, 'main', run)
export const quiet = (text: string, run: () => Promise<unknown>): HTMLButtonElement => act(text, '', run)
export const link = (text: Child, url: string): HTMLAnchorElement => {
  const node = el('a', '', text)
  if (/^https?:/.test(url)) Object.assign(node, { href: url, target: '_blank', rel: 'noreferrer' })
  return node
}

/** Opens the form of a service that is not there yet. */
export function connect(host: Host, type: string): void {
  forget('service-')
  write('service-type', type)
  host.open()
  host.go('keys')
}

// ---------- drawings ----------

const SVG = 'http://www.w3.org/2000/svg'
export function svg(tag: string, attributes: Record<string, string | number>, ...children: SVGElement[]): SVGElement {
  const node = document.createElementNS(SVG, tag)
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value))
  node.append(...children)
  return node
}

/** The marshal himself: he stands, waves while he thinks, and crosses the wands when he needs the owner. */
export function wands(state: 'rest' | 'think' | 'stop'): SVGElement {
  const line = (points: number[], name: string) => svg('line', { x1: points[0], y1: points[1], x2: points[2], y2: points[3], class: name })
  const arm = (side: 'left' | 'right') => {
    const mirror = ([a, b, c, d]: number[]) => side === 'left' ? [a, b, c, d] : [40 - a, b, 40 - c, d]
    const [sleeve, wand] = state === 'stop' ? [[15, 18, 10, 10], [10, 10, 26, -4]] : [[15, 18, 9, 23], [9, 23, 5, 33]]
    return svg('g', { class: side }, line(mirror(sleeve), 'sleeve'), line(mirror(wand), 'wand'))
  }
  return svg('svg', { viewBox: '-2 -6 44 44', class: `wands ${state}`, 'aria-hidden': 'true' }, svg('circle', { cx: 20, cy: 10, r: 4.5, class: 'body' }), svg('path', { d: 'M15 17h10l-1.5 19h-7z', class: 'body' }), arm('left'), arm('right'))
}

export type Mark = 'done' | 'now' | 'you' | 'bad' | 'next' | 'wait'
/** How far a piece of work has come. */
export function track(marks: Mark[], title: string): HTMLElement {
  const node = el('span', 'track', ...marks.slice(0, 24).map(mark => el('i', mark)))
  node.role = 'img'
  node.ariaLabel = title
  return node
}

export function strip({ state, sign, title, note, marks, at, open }: { state: Mark, sign: string, title: string, note?: string, marks?: Mark[], at?: string, open?: () => void }): HTMLElement {
  const node = open ? button('', `strip ${state}`, open) : el('div', `strip ${state}`)
  node.append(el('span', 'sign', sign), el('span', 'what', el('b', '', title), note && el('small', '', note)), ...(marks ? [track(marks, note ?? title)] : []), ...(at ? [el('time', '', at)] : []))
  return node
}

export { rich } from './rich.ts'

export const head = (title: string, about: string, ...actions: Child[]): HTMLElement =>
  el('header', 'head', el('div', '', el('h1', '', title), about && el('p', '', about)), el('div', 'acts', ...actions))
export const empty = (title: string, about: string, ...actions: Child[]): HTMLElement => el('div', 'empty', el('b', '', title), el('p', '', about), el('div', 'acts', ...actions))

const named = (part: HTMLDetailsElement): string => part.dataset.fold ?? part.querySelector('summary')?.textContent ?? ''
// Forms that draw themselves. They stay as they are while their place is on the page.
const sections = new Map<string, Section>()
export function live(key: string, make: () => Section): HTMLElement {
  if (!sections.has(key)) sections.set(key, make())
  const node = el('div', 'setup')
  node.dataset.live = key
  return node
}
function settle(node: HTMLElement): void {
  for (const place of node.querySelectorAll<HTMLElement>('[data-live]')) {
    const section = sections.get(place.dataset.live!)!
    if (!place.contains(section.node)) place.append(section.node)
    section.refresh()
  }
  for (const [key, { node }] of sections) if (!node.isConnected) sections.delete(key)
}
/** New contents only when something is different: then hovers, selections and animations go on undisturbed. */
export function fill(node: HTMLElement, children: Child[], draw: () => void): void {
  const fresh = el('div')
  fresh.append(...children.filter(child => child instanceof Node || Boolean(child)) as (Node | string)[])
  // What the owner has folded or unfolded stays so.
  const folds = new Map([...node.querySelectorAll('details')].filter(part => !part.closest('[data-live]')).map(part => [named(part), part.open]))
  for (const part of fresh.querySelectorAll('details')) part.open = folds.get(named(part)) ?? part.open
  const now = el('div')
  now.append(...[...node.childNodes].map(child => child.cloneNode(true)))
  for (const place of now.querySelectorAll('[data-live]')) place.replaceChildren()
  if (fresh.isEqualNode(now)) return settle(node)
  if (node.querySelector('button:active')) return void setTimeout(draw, 120)
  const held = node.contains(document.activeElement) ? document.activeElement as HTMLInputElement : undefined, { id, selectionStart, selectionEnd } = held ?? {}
  const scrolls = [...node.querySelectorAll<HTMLElement>('[data-scroll]')].map(part => [part.dataset.scroll, part.scrollTop, part.scrollLeft, part.scrollHeight - part.scrollTop - part.clientHeight < 60] as const)
  node.style.setProperty('--phase', `-${Date.now() % 1600}ms`)
  node.replaceChildren(...fresh.childNodes)
  settle(node)
  for (const [name, top, left, end] of scrolls) { const part = node.querySelector<HTMLElement>(`[data-scroll="${name}"]`); if (part) part.scrollTo(left, part.dataset.end !== undefined && end ? part.scrollHeight : top) }
  const again = id ? document.getElementById(id) as HTMLInputElement | null : null
  again?.focus({ preventScroll: true })
  if (again && selectionStart != null && 'setSelectionRange' in again) try { again.setSelectionRange(selectionStart, selectionEnd ?? selectionStart) } catch { /* a field of numbers has no selection */ }
}
