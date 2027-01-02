import { tr } from './language.ts'
import { button, el } from './parts.ts'
import type { Child } from './parts.ts'
import { door } from './kept.ts'
import type { Host } from './marshal-parts.ts'

// How the page looks is a matter of this browser, so nothing of it goes to the service. See paint.ts and themes.css.

export const THEMES: [id: string, name: string][] = [['system', tr('Как в системе')], ['light', tr('Светлая')], ['dark', tr('Тёмная')], ['black', tr('Чёрная')], ['monokai', 'Monokai'], ['dracula', 'Dracula'],
  ['nord', 'Nord'], ['tokyo', 'Tokyo Night'], ['gruvbox', 'Gruvbox'], ['solarized', 'Solarized'], ['rose', 'Rosé Pine']]
const FONTS: [id: string, name: string][] = [['avenir', 'Avenir'], ['system', tr('Системный')], ['round', tr('Круглый')], ['serif', tr('С засечками')], ['mono', tr('Моноширинный')]]
const USUAL = 16

/** A new theme spreads over the page from under the finger. */
function change(run: () => void, from?: HTMLElement): void {
  const paint = () => { run(); dispatchEvent(new Event('look')) }
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return paint()
  const { left = 0, top = 0, width = 0, height = 0 } = from?.getBoundingClientRect() ?? {}, root = document.documentElement
  root.style.setProperty('--from-x', `${left + width / 2}px`)
  root.style.setProperty('--from-y', `${top + height / 2}px`)
  document.startViewTransition(paint)
}

export function lookPanel(host: Host): Child[] {
  const theme = door.get('look-theme') ?? 'system', font = door.get('look-font') ?? 'avenir', size = Number(door.get('look-size') ?? USUAL)
  const pick = (key: string, value: string) => (self: HTMLElement) => { change(() => { door.set(key, value); host.draw() }, self) }
  const card = ([id, name]: [string, string]) => {
    const node = button('', `swatch${theme === id ? ' on' : ''}`, pick('look-theme', id)), view = el('span', 'sample', el('i'), el('i'), el('i'), el('i'))
    view.dataset.theme = id === 'system' ? matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' : id
    node.append(view, el('b', '', name))
    node.ariaPressed = String(theme === id)
    return node
  }
  const range = el('input', '')
  Object.assign(range, { type: 'range', id: 'look-size', min: '13', max: '20', step: '1', value: String(size) })
  const number = el('b', 'roll', String(size))
  range.oninput = () => { door.set('look-size', range.value); number.replaceWith(Object.assign(number, { textContent: range.value })); dispatchEvent(new Event('look')) }
  const label = el('label', '', tr('Размер текста'))
  label.htmlFor = 'look-size'
  return [
    el('header', '', el('h2', '', tr('Внешний вид')), el('p', '', tr('Запоминается в этом браузере.'))),
    el('section', 'part', el('h3', '', tr('Тема')), el('div', 'swatches', ...THEMES.map(card))),
    el('section', 'part', el('h3', '', tr('Шрифт')), el('div', 'fonts', ...FONTS.map(([id, name]) => { const node = button(name, `chip${font === id ? ' on' : ''}`, pick('look-font', id)); node.dataset.font = id; node.ariaPressed = String(font === id); return node }))),
    el('section', 'part size', el('header', '', label, number), range, el('div', 'rich', el('p', '', tr('Так будут выглядеть ответы агентов: '), el('b', '', tr('жирный')), ', ', el('code', '', 'src/pay.ts'), tr(', обычный текст.')))),
  ]
}
