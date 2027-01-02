/// <reference lib="dom" />
import { english, tr } from './language.ts'
import type { NodeState } from '../src/types.ts'

export type Child = Node | string | false | undefined | null
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, name = '', ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (name) node.className = name
  node.append(...children.filter(child => child instanceof Node || Boolean(child)) as (Node | string)[])
  return node
}

/** A circle that tells the state by its form, the colour only helps. */
export function mark(state: NodeState, inside: Child = ''): HTMLElement {
  const node = el('i', 'mark', state === 'done' || state === 'failed' ? '' : state === 'you' ? '?' : inside)
  node.dataset.state = state
  node.ariaHidden = 'true'
  return node
}

export function button(text: string, name: string, run: (self: HTMLButtonElement) => unknown): HTMLButtonElement {
  const node = el('button', name, text)
  node.type = 'button'
  node.onclick = () => run(node)
  return node
}

export function act(text: string, name: string, run: () => Promise<unknown>): HTMLButtonElement {
  return button(text, name, async self => {
    const held = document.activeElement === self
    self.disabled = true
    await run()
    self.disabled = false
    if (held && document.activeElement === document.body) focusOn(self.isConnected ? self : document.getElementById(self.id))
  })
}

/** Writes the text to the clipboard; for two seconds the button says it worked, a failure stays silent. */
export function copy(text: string): HTMLButtonElement {
  const node = button(tr('Скопировать'), 'text', () => { void navigator.clipboard.writeText(text).then(() => { node.textContent = tr('Скопировано'); setTimeout(() => { node.textContent = tr('Скопировать') }, 2000) }, () => {}) })
  return node
}

/** A button that has nothing more to do gives the focus to its neighbour: from the keyboard the way must not begin anew. */
export function focusOn(node: HTMLElement | null): void {
  (node?.matches(':disabled') ? node.parentElement!.querySelector<HTMLElement>('button:enabled') : node)?.focus({ preventScroll: true })
}

/** New contents of a part of the panel. A text being typed, the place in it and the focus stay. */
export function redraw(node: HTMLElement, make: () => Child[]): void {
  // A button replaced under a finger loses its press.
  if (node.querySelector('button:active')) return void setTimeout(() => redraw(node, make), 100)
  const held = node.contains(document.activeElement) ? document.activeElement as HTMLInputElement : undefined
  const [id, start, end] = [held?.id, held?.selectionStart, held?.selectionEnd]
  node.replaceChildren(...make().filter(Boolean) as Node[])
  const again = id ? document.getElementById(id) as HTMLInputElement | null : null
  focusOn(again)
  if (again && start != null) again.setSelectionRange(start, end!)
}

// Asks once more in place, without a window over the page.
export function sure(text: string, question: string | (() => string), run: () => Promise<unknown>): HTMLButtonElement {
  let timer: ReturnType<typeof setTimeout> | undefined
  const reset = () => { clearTimeout(timer); timer = undefined; node.textContent = text }
  const node: HTMLButtonElement = button(text, 'quiet', async () => {
    if (!timer) {
      node.textContent = typeof question === 'string' ? question : question()
      timer = setTimeout(reset, 5000)
      return
    }
    reset()
    node.disabled = true
    await run()
    node.disabled = false
  })
  return node
}

export function plural(count: number, one: string, few: string, many: string): string {
  if (english) return count + ' ' + (count === 1 ? one : many)
  const tens = count % 100, ones = count % 10
  const word = tens > 10 && tens < 20 ? many : ones === 1 ? one : ones > 1 && ones < 5 ? few : many
  return `${count} ${word}`
}
