import { tr } from './language.ts'
import { button, el } from './parts.ts'
import type { Child } from './parts.ts'

// Markdown as AIs write it. Nothing goes in as HTML: every piece becomes text in a node of its own.

const PIECES = /(`[^`\n]+`|\*\*(?=\S)[^\n]+?\*\*|__(?=\S)[^\n]+?__|~~[^~\n]+~~|(?<![\p{L}\p{N}*])\*(?=[^\s*])[^*\n]*[^\s*]\*(?![\p{L}\p{N}*])|!?\[[^\]\n]*\]\([^)\s]+\)|https?:\/\/[^\s)|<>]*[^\s)|<>.,;:!?»"'])/u

function away(name: string, url: string): Child {
  // Paths of the project and the like are not addresses for a browser.
  if (!/^https?:\/\//.test(url)) return el('code', '', name || url)
  const node = el('a', '', name || url)
  Object.assign(node, { href: url, target: '_blank', rel: 'noreferrer' })
  return node
}

export function inline(line: string): Child[] {
  return line.split(PIECES).map((part, index) => {
    if (index % 2 === 0) return part.replace(/<br\s*\/?>/gi, '\n').replace(/\\([|*_`~#\\[\]])/g, '$1')
    if (part[0] === '`') return el('code', '', part.slice(1, -1))
    if (part.startsWith('**') || part.startsWith('__')) return el('b', '', ...inline(part.slice(2, -2)))
    if (part.startsWith('~~')) return el('s', '', ...inline(part.slice(2, -2)))
    if (part[0] === '*') return el('em', '', ...inline(part.slice(1, -1)))
    const [, name, url] = /^!?\[([^\]]*)\]\((.+)\)$/.exec(part) ?? [, part.replace(/^https?:\/\//, '').slice(0, 60), part]
    return away(name!, url!)
  })
}

const cells = (line: string) => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|(?=(?:[^`]*`[^`]*`)*[^`]*$)/).map(cell => cell.trim())
const isRule = (line = '') => line.includes('-') && line.includes('|') && cells(line).every(cell => /^:?-+:?$/.test(cell))
const ITEM = /^(\s*)(?:[-*+•]|(\d+)[.)])\s+(.*)$/

function table(lines: string[]): HTMLElement {
  const [top, rule, ...rows] = lines.map(cells), sides = rule!.map(cell => /^:-+:$/.test(cell) ? 'center' : /-:$/.test(cell) ? 'right' : '')
  const row = (kind: 'th' | 'td', found: string[]) => el('tr', '', ...top!.map((_, i) => { const node = el(kind, '', ...inline(found[i] ?? '')); if (sides[i]) node.style.textAlign = sides[i]!; return node }))
  const box = el('div', 'table', el('table', '', el('thead', '', row('th', top!)), el('tbody', '', ...rows.map(found => row('td', found)))))
  box.tabIndex = 0
  return box
}

function code(text: string, language: string): HTMLElement {
  const copy = button(tr('Скопировать'), 'text', () => { void navigator.clipboard.writeText(text).then(() => { copy.textContent = tr('Скопировано'); setTimeout(() => { copy.textContent = tr('Скопировать') }, 2000) }, () => {}) })
  return el('figure', 'block', el('figcaption', '', el('small', '', language), copy), el('pre', '', text))
}

function items(lines: string[]): HTMLElement {
  const [, , first] = ITEM.exec(lines[0]!)!, root = el(first ? 'ol' : 'ul'), base = lines[0]!.search(/\S/)
  if (first && first !== '1') (root as HTMLOListElement).start = Number(first)
  for (let at = 0; at < lines.length;) {
    const [, , , text] = ITEM.exec(lines[at]!)!, under: string[] = []
    while (++at < lines.length && (lines[at]!.search(/\S/) > base + 1 || !ITEM.test(lines[at]!))) under.push(lines[at]!)
    const done = /^\[([ xX])\]\s+(.*)$/.exec(text!), node = el('li', done ? done[1] === ' ' ? 'open' : 'closed' : '', ...inline(done ? done[2]! : text!))
    if (under.length) node.append(...blocks(under.map(line => line.slice(Math.min(line.search(/\S/) < 0 ? 0 : line.search(/\S/), base + 2)))))
    root.append(node)
  }
  return root
}

function blocks(lines: string[]): HTMLElement[] {
  const found: HTMLElement[] = []
  let rest: string[] = []
  const flush = () => { if (rest.length) found.push(el('p', '', ...rest.flatMap((line, i) => [...(i ? [el('br')] : []), ...inline(line)]))); rest = [] }
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!, fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line), title = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/.exec(line)
    const take = (fits: (line: string, at: number) => boolean) => { const from = at; while (at + 1 < lines.length && fits(lines[at + 1]!, at + 1)) at++; return lines.slice(from, at + 1) }
    if (fence) {
      flush()
      const body: string[] = []
      while (++at < lines.length && !lines[at]!.trim().startsWith(fence[1]!)) body.push(lines[at]!)
      found.push(code(body.join('\n'), fence[2]!))
    } else if (line.includes('|') && isRule(lines[at + 1])) {
      flush()
      found.push(table(take((next, at) => next.includes('|') && next.trim() !== '' && !/^\s*```/.test(next) && at >= 0)))
    } else if (title) {
      flush()
      found.push(el(title[1]!.length < 3 ? 'h3' : 'h4', '', ...inline(title[2]!)))
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush()
      found.push(el('hr'))
    } else if (/^\s*>/.test(line)) {
      flush()
      found.push(el('blockquote', '', ...blocks(take(next => /^\s*>/.test(next)).map(line => line.replace(/^\s*> ?/, '')))))
    } else if (ITEM.test(line)) {
      flush()
      // A list goes on over an empty line when an item or something under it comes next.
      found.push(items(take((next, at) => ITEM.test(next) || /^\s{2,}\S/.test(next) || (!next.trim() && (ITEM.test(lines[at + 1] ?? '') || /^\s{2,}\S/.test(lines[at + 1] ?? '')))).filter(line => line.trim())))
    } else if (line.trim()) rest.push(line)
    else flush()
  }
  flush()
  return found
}

export const rich = (text: string): HTMLElement => el('div', 'rich', ...blocks(text.replace(/\r/g, '').split('\n')))
