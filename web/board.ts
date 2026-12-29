import { tr } from './language.ts'
import type { BoardGroup, BoardRow } from '../src/types.ts'
import { button, el } from './parts.ts'

// All tasks of all crews over the graph: a table in a wide window, a card per task on a phone.

export type BoardFilter = 'owner' | 'work' | 'done' | 'all'
export interface BoardBlock {
  show(): void
  close(): void
  refresh(): void
  opened(): boolean
}
export interface BoardOptions {
  load(): Promise<{ rows: BoardRow[] }>
  onRow(row: BoardRow, fromKeyboard: boolean): void
}

const FILTERS: [BoardFilter, string][] = [['owner', tr('Ждут меня')], ['work', tr('В работе')], ['done', tr('Готово')], ['all', tr('Все')]]
const COLUMNS = [tr('Задача'), tr('Команда'), tr('Кто сейчас'), tr('Что происходит'), tr('Шаг'), tr('Токены'), tr('От вас')] as const
const GROUPS: Record<BoardFilter, BoardGroup[] | undefined> = { owner: ['owner'], work: ['work', 'queue'], done: ['done'], all: undefined }
const visible = (row: BoardRow, filter: BoardFilter): boolean => GROUPS[filter]?.includes(row.group) ?? true

export function mountBoard(options: BoardOptions): BoardBlock {
  const box = el('div', 'board-window')
  box.tabIndex = -1
  const title = el('h2', '', tr('Все задачи'))
  title.id = 'board-title'
  const close = button('×', 'board-close', () => end())
  close.setAttribute('aria-label', tr('Закрыть'))
  const filters = el('div', 'board-filters')
  filters.role = 'group'
  filters.ariaLabel = tr('Отбор задач')
  const filterButtons = FILTERS.map(([key, text]) => {
    const node = button(text, '', () => { filter = key; paintFilters(); draw() })
    node.id = `board-filter-${key}`
    node.dataset.filter = key
    node.setAttribute('aria-pressed', 'false')
    filters.append(node)
    return [key, node] as const
  })
  const table = el('table', 'board-table')
  const head = el('thead', '', el('tr', '', ...COLUMNS.map(text => el('th', '', text))))
  const rows = el('tbody')
  table.append(head, rows)
  const cards = el('ul', 'board-cards')
  const empty = el('p', 'board-empty', tr('Задач пока нет'))
  empty.hidden = true
  const body = el('div', 'board-body', table, cards, empty)
  box.append(el('div', 'board-head', title, close), filters, body)
  const back = el('div', 'board-back')
  back.id = 'board-overlay'
  back.hidden = true
  back.append(box)
  document.body.append(back)

  let list: BoardRow[] = [], filter: BoardFilter = 'all', showing = false, loaded = false, lost = false, asked = 0

  function paintFilters(): void {
    for (const [key, node] of filterButtons) node.setAttribute('aria-pressed', String(key === filter))
  }

  function focusables(): HTMLElement[] {
    return [...box.querySelectorAll<HTMLElement>('button, [tabindex="0"]')].filter(node => node.offsetParent !== null && !node.matches(':disabled'))
  }

  function end(returnFocus = true): void {
    if (!showing) return
    showing = false
    asked++
    back.hidden = true
    if (returnFocus) document.getElementById('board')?.focus({ preventScroll: true })
  }

  function activate(row: BoardRow, fromKeyboard: boolean): void {
    end(false)
    options.onRow(row, fromKeyboard)
  }

  function rowNode(row: BoardRow): HTMLElement {
    const line = el('tr', 'board-row')
    line.dataset.id = row.id
    line.dataset.group = row.group
    line.tabIndex = 0
    line.append(
      el('td', 'board-name', row.title),
      el('td', '', row.crewName),
      el('td', '', row.who),
      el('td', '', row.doing),
      el('td', 'board-step', row.step),
      el('td', 'board-tokens', row.tokens),
      el('td', row.fromOwner ? 'board-owner' : '', row.fromOwner),
    )
    line.onclick = () => activate(row, false)
    line.onkeydown = event => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      activate(row, true)
    }
    return line
  }

  const field = (label: string, value: string, name = '') => el('span', name ? `board-field ${name}` : 'board-field', el('span', 'board-label', label), el('span', 'board-value', value))

  function cardNode(row: BoardRow): HTMLElement {
    let fromKeyboard = false
    const press = button('', 'board-card', () => {
      const keyboard = fromKeyboard
      fromKeyboard = false
      activate(row, keyboard)
    })
    press.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') fromKeyboard = true })
    press.addEventListener('pointerdown', () => { fromKeyboard = false })
    press.addEventListener('blur', () => { fromKeyboard = false })
    press.dataset.id = row.id
    press.dataset.group = row.group
    const known: [string, string, string?][] = [[tr('Задача'), row.title, 'board-name'], [tr('Команда'), row.crewName], [tr('Кто сейчас'), row.who],
      [tr('Что происходит'), row.doing], [tr('Шаг'), row.step], [tr('Токены'), row.tokens], [tr('От вас'), row.fromOwner, 'board-owner']]
    press.append(...known.filter(([, value]) => value).map(([label, value, name]) => field(label, value, name)))
    return el('li', '', press)
  }

  function draw(): void {
    if (!showing) return
    const shown = list.filter(row => visible(row, filter))
    const held = document.activeElement as HTMLElement | null
    const kind = held?.classList.contains('board-row') ? 'row' : held?.classList.contains('board-card') ? 'card' : ''
    const id = kind ? held?.dataset.id : undefined
    rows.replaceChildren(...shown.map(rowNode))
    cards.replaceChildren(...shown.map(cardNode))
    empty.hidden = Boolean(shown.length) || !loaded
    empty.textContent = lost ? tr('Нет связи с baton') : list.length ? tr('Здесь пусто') : tr('Задач пока нет')
    if (kind && id) {
      const again = (kind === 'row' ? rows : cards).querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)
      if (again && again.offsetParent !== null) again.focus({ preventScroll: true })
    }
  }

  function refresh(): void {
    if (!showing) return
    const turn = ++asked
    options.load().then(answer => {
      if (turn !== asked || !showing) return
      list = Array.isArray(answer.rows) ? answer.rows : []
      loaded = true
      lost = false
      draw()
    }).catch(() => {
      if (turn !== asked || !showing) return
      loaded = lost = true
      draw()
    })
  }

  function show(): void {
    if (showing) return void refresh()
    showing = true
    filter = 'all'
    loaded = false
    paintFilters()
    back.hidden = false
    box.focus({ preventScroll: true })
    refresh()
  }

  addEventListener('keydown', event => {
    if (!showing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      end()
      return
    }
    if (event.key !== 'Tab') return
    const all = focusables()
    if (!all.length) return
    const at = all.indexOf(document.activeElement as HTMLElement), last = all.length - 1
    if (at < 0) {
      event.preventDefault()
      ;(event.shiftKey ? all[last] : all[0])!.focus({ preventScroll: true })
    } else if (event.shiftKey && at === 0) {
      event.preventDefault()
      all[last]!.focus({ preventScroll: true })
    } else if (!event.shiftKey && at === last) {
      event.preventDefault()
      all[0]!.focus({ preventScroll: true })
    }
  }, true)

  return { show, close: () => end(), refresh, opened: () => showing }
}
