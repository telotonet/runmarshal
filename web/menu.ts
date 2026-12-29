import { tr } from './language.ts'
import { el } from './parts.ts'

// One menu for the whole graph: at the pointer in a wide window, a sheet from below on a phone.

export interface Item {
  text: string
  hint?: string                      // a second quiet line
  key?: string                       // the same thing from the keyboard
  run?(): unknown
  more?(): Item[][] | Promise<Item[][]> // the next list, in the same place
  ask?: string                       // dangerous: says this and waits for a second press
  off?: string                       // it cannot be done now, and this is why
  on?: boolean                       // one of several, and whether it is chosen
  stay?: true                        // each of several has a mark of its own: the list stays, and is asked for anew
  quick?: true                       // also stands in the bar of what is gathered
}

export interface Spot { x: number, y: number }

const GAP = 8
const MANY = 9 // from so many on there is a field to search in
let close: (() => void) | undefined
let gone: (() => string | undefined) | undefined

export const closeMenu = (): void => close?.()

/** The graph has changed: a menu about what is not there any more closes, and the answer says why. */
export function checkMenu(): string | undefined {
  const why = close && gone?.()
  if (why) close!()
  return why
}

export function openMenu(title: string, groups: Item[][], at: Spot, lost?: () => string | undefined): void {
  close?.()
  gone = lost
  const opener = document.activeElement as HTMLElement | null
  const back = el('div', 'menu-back'), box = el('div', 'menu')
  box.tabIndex = -1
  box.role = 'menu'
  box.ariaLabel = title
  const path: { title: string, groups: Item[][], from?: number, again?: Item['more'] }[] = [{ title, groups }]
  let turn = 0

  const end = () => {
    if (close !== end) return
    close = undefined
    turn++
    const inside = back.contains(document.activeElement)
    back.remove()
    removeEventListener('resize', end)
    if (inside) opener?.focus({ preventScroll: true })
  }
  close = end

  const rows = () => [...box.querySelectorAll<HTMLElement>('[role^=menuitem]:not([hidden])')]
  const go = (step: number) => {
    const all = rows(), now = all.indexOf(document.activeElement as HTMLElement)
    all.at(now < 0 ? (step > 0 ? 0 : -1) : (now + step + all.length) % all.length)?.focus()
  }
  const up = () => {
    const { from = 0 } = path.pop()!
    draw()
    rows()[from]?.focus()
  }

  function row(item: Item, index: number): HTMLElement {
    const node = el('button', 'menu-item', el('span', '', el('span', 'menu-text', item.text), (item.off ?? item.hint) && el('span', 'menu-hint', item.off ?? item.hint!)),
      item.key && el('kbd', '', item.key), item.more && !item.off && el('i', 'menu-more'))
    node.type = 'button'
    node.role = item.on === undefined ? 'menuitem' : item.stay ? 'menuitemcheckbox' : 'menuitemradio'
    if (item.on !== undefined) node.ariaChecked = String(item.on)
    if (item.off) node.ariaDisabled = 'true'
    if (item.more) node.ariaHasPopup = 'menu'
    let sure = !item.ask
    node.onclick = async () => {
      if (item.off) return
      if (!sure) {
        sure = true
        node.classList.add('sure')
        node.querySelector('.menu-text')!.textContent = item.ask!
        return
      }
      const { again } = path.at(-1)!
      if (item.stay && again) {
        item.run?.()
        path.at(-1)!.groups = await again()
        if (close !== end) return
        draw()
        return rows()[index]?.focus()
      }
      if (!item.more) {
        end()
        return void item.run?.()
      }
      const mine = ++turn
      node.classList.add('busy')
      const next = await Promise.resolve(item.more()).catch((error: Error): Item[][] => [[{ text: tr('Не получилось узнать'), off: error.message }]])
      if (mine !== turn) return
      path.push({ title: item.text, groups: next, from: index, again: item.more })
      draw()
      const search = box.querySelector('input')
      if (search && !matchMedia('(pointer: coarse)').matches) search.focus()
      else rows()[0]?.focus()
    }
    return node
  }

  function draw(): void {
    const { title, groups } = path.at(-1)!
    const lists = groups.map(group => group.filter(Boolean)).filter(group => group.length)
    let index = 0
    const body = el('div', 'menu-list', ...lists.map(group => {
      const node = el('div', 'menu-group', ...group.map(item => row(item, index++)))
      node.role = 'group'
      return node
    }))
    const head = path.length > 1 ? el('button', 'menu-title menu-up', title) : el('p', 'menu-title', title)
    if (path.length > 1) {
      (head as HTMLButtonElement).type = 'button'
      head.ariaLabel = tr`Назад: ${title}`
      head.onclick = up
    }
    const search = index >= MANY && path.length > 1 && el('input')
    if (search) {
      search.type = 'search'
      search.placeholder = tr('Найти')
      search.setAttribute('aria-label', tr('Найти'))
      search.oninput = () => {
        const word = search.value.trim().toLowerCase()
        for (const node of body.querySelectorAll<HTMLElement>('.menu-item')) node.hidden = !node.textContent!.toLowerCase().includes(word)
        for (const group of body.children as Iterable<HTMLElement> & HTMLCollection) (group as HTMLElement).hidden = !group.querySelector('.menu-item:not([hidden])')
      }
    }
    box.replaceChildren(...[head, search, body].filter(Boolean) as Node[])
    fit()
  }

  // To the right of the pointer, or to the left when there is no room, and never over the edge.
  function fit(): void {
    box.style.left = box.style.top = ''
    const { width, height } = box.getBoundingClientRect()
    const left = at.x + 2 + width + GAP <= innerWidth ? at.x + 2 : at.x - 2 - width
    box.style.left = `${Math.max(GAP, Math.min(left, innerWidth - width - GAP))}px`
    box.style.top = `${Math.max(GAP, Math.min(at.y + 2, innerHeight - height - GAP))}px`
  }

  back.onpointerdown = event => { if (event.target === back) { event.preventDefault(); end() } }
  // The other button beside the menu opens the next one, as everywhere on a Mac.
  back.oncontextmenu = event => {
    event.preventDefault()
    if (event.target !== back) return
    end()
    const { clientX, clientY } = event
    document.elementFromPoint(clientX, clientY)?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY }))
  }
  box.onkeydown = event => {
    const typing = (event.target as Element).matches('input')
    const keys: Record<string, (() => void) | false> = {
      ArrowDown: () => go(1), ArrowUp: () => go(-1), Home: !typing && (() => rows()[0]?.focus()), End: !typing && (() => rows().at(-1)?.focus()), Tab: end,
      ArrowRight: !typing && (() => { const now = document.activeElement as HTMLElement; if (now.ariaHasPopup) now.click() }),
      ArrowLeft: !typing && (() => { if (path.length > 1) up() }), Escape: () => path.length > 1 ? up() : end(),
      Enter: typing && (() => rows()[0]?.click()),
    }
    const act = Object.hasOwn(keys, event.key) && keys[event.key]
    if (!act) return
    event.preventDefault()
    event.stopPropagation()
    act()
  }
  // The row under the pointer is the row of the keyboard, there is never a second one.
  box.onpointermove = event => {
    const node = (event.target as Element).closest<HTMLElement>('[role^=menuitem]')
    if (event.pointerType === 'mouse' && node && node !== document.activeElement && !box.querySelector('input:focus')) node.focus({ preventScroll: true })
  }
  back.append(box)
  document.body.append(back)
  addEventListener('resize', end)
  draw()
  box.focus({ preventScroll: true })
}
