import type { Outside, Snapshot } from '../src/external.ts'
import { el } from './parts.ts'
import { requestPage, type Machine } from './peers.ts'

const labels = { busy: 'Работает', failed: 'Сбой', idle: 'Завершил ход', stale: 'Давно нет сигнала', unknown: 'Нет данных' }
const tools: Record<string, string> = { commandExecution: 'Команда', fileChange: 'Правка файла', webSearch: 'Поиск', mcpToolCall: 'Вызов MCP', collabAgentToolCall: 'Помощник', imageView: 'Просмотр изображения' }
const statuses: Record<string, string> = { running: 'в работе', completed: 'готово', error: 'ошибка', pending: 'ожидание' }

export function branches(rows: Outside[], query: string) {
  const seen = new Set<string>(), ids = new Set(rows.map(s => s.id))
  const roots = rows.filter(s => !s.parent || !ids.has(s.parent))
  const result: { row: Outside, depth: number }[][] = []
  for (const first of [...roots, ...rows]) {
    if (seen.has(first.id)) continue
    const group: typeof result[number] = []
    function visit(row: Outside, depth: number) {
      if (seen.has(row.id)) return
      seen.add(row.id)
      group.push({ row, depth })
      for (const child of rows) if (child.parent === row.id) visit(child, depth + 1)
    }
    visit(first, 0)
    if (group.some(({ row }) => Object.values(row).join(' ').toLowerCase().includes(query))) result.push(group)
  }
  return result.sort((a,b) => Number(b.some(x => x.row.state === 'busy')) - Number(a.some(x => x.row.state === 'busy')))
}

export function monitor(draw: () => void) {
  const data = new Map<Machine, Snapshot>(), pending = new Map<Machine, AbortController>()
  async function refresh(machine: Machine) {
    if (pending.has(machine)) return
    const controller = new AbortController()
    pending.set(machine, controller)
    try {
      const response = await requestPage(machine, '/api/external', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
      const next = response.ok && await response.json()
      if (!Array.isArray(next.sessions)) throw new Error()
      if (!controller.signal.aborted) data.set(machine, next)
    } catch {
      if (!controller.signal.aborted) data.set(machine, { sessions: [], limited: false, error: 'unavailable' })
    } finally {
      if (!controller.signal.aborted) { pending.delete(machine); draw() }
    }
  }
  function clear() {
    for (const c of pending.values()) c.abort()
    pending.clear()
    data.clear()
  }
  function render(machine: Machine, search: string) {
    const snap = data.get(machine)
    const block = el('section', 'outside-sessions', el('h3', '', machine.name))
    const note = (text: string) => block.append(el('p', '', text))
    if (!snap) note('Читаем сессии…')
    else if (snap.error) note(snap.error === 'missing' ? 'База OpenCode не найдена' : 'Сессии недоступны. Проверьте связь и версию RunMarshal.')
    else {
      if (snap.issues?.length) note('Нет данных от ' + snap.issues.join(', '))
      const groups = branches(snap.sessions, search.trim().toLowerCase())
      const shown = groups.flat().map(item => item.row)
      if (shown.length) block.querySelector('h3')!.append(el('span', '', [
        'В работе ' + shown.filter(s => s.state === 'busy').length,
        'Помощников ' + shown.filter(s => s.parent).length,
        'Всего ' + shown.length,
      ].join('  ·  ')))
      if (!groups.length) note(search ? 'Нет совпадений' : 'Внешних сессий пока нет')
      if (snap.limited) note('Показаны не все сессии.')
      for (const group of groups) {
        const card = el('div', 'fleet-card')
        for (const { row: s, depth } of group) {
          const title = el('strong', '', s.title || s.id)
          title.title = s.id
          const action = s.tool && [Object.hasOwn(tools, s.tool) ? tools[s.tool] : s.tool, s.status && Object.hasOwn(statuses, s.status) && statuses[s.status]].filter(Boolean).join(' · ')
          const line = el('div', 'outside-line',
            el('span', 'outside-state', labels[s.state]),
            el('div', '', title, el('p', '', [s.source || 'OpenCode', s.project, s.agent || (s.parent ? 'Помощник' : ''), s.model].filter(Boolean).join('  /  '))),
            el('span', 'outside-tool', action), el('time', '', new Date(s.updated).toLocaleString('ru', { day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' })))
          line.dataset.state = s.state
          if (depth) line.style.marginInlineStart = Math.min(depth, 4) * 14 + 'px'
          card.append(line)
        }
        block.append(card)
      }
    }
    return block
  }
  return { refresh, clear, render }
}
