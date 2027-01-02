import { tr } from './language.ts'
import { el } from './parts.ts'
import { runNote, sendWord } from './marshal-chat.ts'
import { sessionName } from './marshal-agents.ts'
import type { Host } from './marshal-parts.ts'
import { flowName, runName } from './marshal-you.ts'

// One field for everything: a ticket, a team, a session, a page. What is nowhere goes to the marshal as a question.

export interface Hit { title: string, note: string, kind: string, open(): void }
const MOST = 9

export function hits(host: Host, query: string, views: [id: string, title: string][]): Hit[] {
  const { runs, ended, sessions, flows, crews } = host.office, words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const all: Hit[] = [
    ...[...runs].reverse().map((run): Hit => ({ title: runName(run), note: `${flowName(host, run)} · ${runNote(run)}`, kind: tr('Работа'), open: () => host.open({ kind: 'run', id: run.id }) })),
    ...ended.map(({ id, title, crew, state }): Hit => ({ title, kind: tr('Сделано'), note: [crews.find(one => one.id === crew)?.name, tr(state === 'done' ? 'готово' : state === 'failed' ? 'не получилось' : 'остановлена')].filter(Boolean).join(' · '), open: () => host.open({ kind: 'work', id }) })),
    ...crews.map(({ id, name, folder = '' }): Hit => ({ title: name, note: folder, kind: tr('Команда'), open: () => host.open({ kind: 'crew', id }) })),
    ...sessions.filter(({ parent }) => !parent).map((row): Hit => ({ title: sessionName(row), note: [row.source, row.project].filter(Boolean).join(' · '), kind: tr('Сессия'), open: () => host.open({ kind: 'session', id: row.id }) })),
    ...flows.map(({ id, name }): Hit => ({ title: name, note: tr('настроить'), kind: tr('Процесс'), open: () => { host.go('flows'); host.open({ kind: 'flow', id }) } })),
    ...views.map(([id, title]): Hit => ({ title, note: '', kind: tr('Раздел'), open: () => { host.open(); host.go(id) } })),
    { title: tr('Новый проект'), note: '', kind: tr('Создать'), open: () => host.open({ kind: 'project' }) },
    { title: tr('Новый процесс'), note: '', kind: tr('Создать'), open: () => { host.go('flows'); host.open({ kind: 'flow' }) } },
  ]
  // With nothing typed: what goes on, then where one may go.
  if (!words.length) return [...all.filter((_, index) => index < Math.min(3, runs.length)), ...all.slice(-views.length - 2, -2)].slice(0, MOST)
  const rank = ({ title, note, kind }: Hit): number => {
    const name = title.toLowerCase(), whole = `${name} ${note} ${kind}`.toLowerCase()
    return !words.every(word => whole.includes(word)) ? 0 : name.startsWith(words[0]) ? 3 : words.every(word => name.includes(word)) ? 2 : 1
  }
  const found = all.map(hit => ({ hit, rank: rank(hit) })).filter(({ rank }) => rank).sort((a, b) => b.rank - a.rank).slice(0, MOST - 1).map(({ hit }) => hit)
  return [...found, { title: query.trim(), note: '', kind: tr('Спросить Маршала'), open: () => { host.open(); host.go('marshal'); sendWord(host, query) } }]
}

export function openFind(host: Host, views: [id: string, title: string][]): void {
  const dialog = document.getElementById('find') as HTMLDialogElement
  if (dialog.open) return dialog.close()
  const box = el('input'), list = el('div', 'hits')
  let at = 0, rows: Hit[] = []
  Object.assign(box, { type: 'text', placeholder: tr('Тикет, команда, сессия или вопрос'), autocomplete: 'off', spellcheck: false, ariaLabel: tr('Найти') })
  box.setAttribute('role', 'combobox')
  box.setAttribute('aria-controls', list.id = 'hits')
  box.setAttribute('aria-expanded', 'true')
  list.role = 'listbox'
  const take = (index: number) => { dialog.close(); rows[index]?.open() }
  const mark = () => {
    for (const [index, node] of [...list.children].entries()) node.ariaSelected = String(index === at)
    list.children[at]?.scrollIntoView({ block: 'nearest' })
    box.setAttribute('aria-activedescendant', `hit-${at}`)
  }
  const show = () => {
    rows = hits(host, box.value, views)
    at = 0
    list.replaceChildren(...rows.map(({ title, note, kind }, index) => {
      const node = el('div', 'hit', el('small', '', kind), el('b', '', title), note && el('span', '', note))
      node.id = `hit-${index}`
      node.role = 'option'
      node.onclick = () => take(index)
      node.onpointermove = () => { if (at !== index) { at = index; mark() } }
      return node
    }))
    mark()
  }
  box.oninput = show
  box.onkeydown = event => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (step) { event.preventDefault(); at = (at + step + rows.length) % rows.length; mark() }
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); take(at) }
  }
  dialog.onclick = event => { if (event.target === dialog) dialog.close() }
  dialog.replaceChildren(box, list)
  show()
  dialog.showModal()
}
