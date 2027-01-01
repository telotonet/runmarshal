import { mountSessions } from './sessions.ts'
import { tr } from './language.ts'
import type { Graph, GraphCrew, GraphMember, RoleId } from '../src/types.ts'
import { button, el, plural } from './parts.ts'
import { crewLine, doingLine, helperLine, moment, tokensLine, voiceLine } from './graph.ts'
import { matchesCrew } from './fleet-filter.ts'
import { keptHere } from './kept.ts'
import { current, visit } from './peers.ts'
import { mountDecisions } from './decisions.ts'

interface Actions {
  workspace(): void
  mission(text?: string, preferred?: string): void
  open(target: string): void
  graph(): void
  fleet(): void
  outside(): void
  registry(): void
  project(): void
  settings(): void
  board(): void
  ask(crew?: string, text?: string, who?: RoleId): void
  charts(): void
}

const paths = {
  space: 'M3 3h7v8H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 15h7v6H3z',
  compass: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M16 8l-2 6-6 2 2-6Z',
  logo: 'M2 14L10 6M6 18L18 6M14 18L22 10',
  graph: 'M8 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0M22 8a3 3 0 1 1-6 0 3 3 0 1 1 6 0M14 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0M8 6l8 2M6 9l4 7m3 1 4-6',
  chart: 'M4 20v-6m8 6V4m8 16V9',
  tasks: 'M9 6h12M9 12h12M9 18h12M2 6l1 1 2-2m-3 7 1 1 2-2m-3 7 1 1 2-2',
  screen: 'M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2M8 21h8m-4 0v-4',
  tune: 'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  plus: 'M12 5v14M5 12h14', search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  send: 'M5 12h14m-7-7 7 7-7 7', inbox: 'M3 13l4-9h10l4 9v7H3zm0 0h5l2 3h4l2-3h5',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  chat: 'M5 4h14q2 0 2 2v9q0 2-2 2H9l-5 4v-4q-2 0-2-2V6q0-2 3-2zM7 10h.2M12 10h.2M17 10h.2',
}
function icon(name: keyof typeof paths) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const line = document.createElementNS(svg.namespaceURI!, 'path')
  line.setAttribute('d', paths[name])
  svg.append(line)
  return svg
}
function control(name: keyof typeof paths, label: string, run: () => void, style = '') {
  const node = button('', style, run)
  node.append(icon(name), el('span', '', label))
  node.title = node.ariaLabel = label
  return node
}

interface Request { title: string, text: string, action: string, target: string, tone: string }
export function decisions(graph: Graph): Request[] {
  const items = new Map<string, Request>()
  for (const crew of graph.crews) {
    for (const item of crew.inbox) {
      const question = item.asks === 'answer', take = item.asks === 'start'
      items.set(item.id, { title: crew.name, text: question && item.note || item.title, target: 'inbox:' + item.id,
        action: question ? tr('Ответить') : take ? tr('Решить') : tr('Проверить'), tone: item.asks ? 'you' : 'checking' })
    }
  }
  for (const item of graph.attention) {
    const { task, goal, source, action, text } = item
    const crew = graph.crews.find(c => c.id === item.crew)
    const member = crew?.members.find(m => m.task === task && m.role !== 'check')
    if (task && items.has(task)) continue
    if (crew && !member && action === 'say' && crew.inbox.some(i => i.asks === 'answer' && i.note === text)) continue
    const target = goal ? 'goal:' + goal : source ? item.crew + '/source:' + source : member ? crew!.id + '/' + member.id : crew?.id
    const ask = action === 'say'
    items.set(goal ? 'goal:' + goal : task ?? target ?? text, { title: crew?.name ?? (goal ? tr('Общее дело') : 'RunMarshal'), text,
      action: ask ? tr('Ответить') : action === 'accept' ? tr('Проверить') : tr('Разобрать'), target: target || 'settings:', tone: ask ? 'you' : action === 'accept' ? 'checking' : 'failed' })
  }
  return [...items.values()].sort((a, b) => Number(b.tone === 'you') - Number(a.tone === 'you'))
}

const roles = { lead: tr('Ведущему'), builder: tr('Исполнителю'), reviewer: tr('Проверяющему') }
const live = (m: GraphMember) => ['working', 'checking', 'you', 'waiting', 'failed'].includes(m.state)
const rank = (c: GraphCrew) => ({ working: 0, checking: 1, you: 2, failed: 3, waiting: 4, next: 5, idle: 7, done: 6 })[c.state]
const filters = [['all', tr('Все')], ['active', tr('В работе')], ['failed', tr('Сбои')], ['done', tr('Готово')]] as const

export function mountDesk(root: HTMLElement, actions: Actions) {
  const sample = document.documentElement.hasAttribute('data-demo')
  const feed = sample ? undefined : mountSessions(root,actions.outside)
  const brand = el('div', 'd-brand', icon('logo'), sample ? 'RunMarshal · Demo' : 'RunMarshal')
  const nav = el('nav', '', control('space', tr('Холст'), actions.workspace), control('graph', tr('Граф'), actions.graph), control('tasks', tr('Все задачи'), actions.board),
    control('chart', tr('Диаграммы'), actions.charts), control('screen', tr('Машины'), actions.fleet))
  const project = control('plus', tr('Проект'), actions.project, 'd-add')
  const header = el('header', '', brand, nav, control('tune', tr('Настройки'), actions.settings, 'd-icon'), project)
  const status = el('span', 'd-status', el('i'), current.name), summary = el('p')
  const intro = el('div', 'd-intro', el('h1', '', tr('Обзор')), status, button(tr('Агенты ↗'), 'd-outside', actions.outside), button("Registry", "d-outside d-registry", actions.registry), button(tr('Маршал'), 'd-outside d-marshal', () => { location.href = '/ui/marshal' }), summary)

  const field = el('textarea'), address = el('select'), role = el('select')
  address.ariaLabel = tr('Команда')
  role.ariaLabel = tr('Роль')
  for (const [id, label] of Object.entries(roles)) role.append(new Option(label, id))
  field.rows = 2
  field.ariaLabel = tr('Поручение')
  field.placeholder = tr('Что поручить команде?')
  const send = control('send', tr('Написать'), submit, 'd-send')
  send.title = '⌘ Enter / Ctrl Enter'
  const director = control('compass', tr('Директор'), () => actions.mission(field.value.trim(), address.value), 'd-director')
  const composer = el('section', 'd-compose', field, el('div', 'd-address', address, role, director, send))
  const welcome = el('section', 'd-welcome', icon('graph'), el('h2', '', tr('С чего начнём?')),
    el('p', '', tr('Выберите папку проекта. Затем дайте первое поручение ведущему команды.')), control('plus', tr('Добавить проект'), actions.project, 'd-add'))
  if(!sample) welcome.replaceChildren(el('div','',el('h2','','Run a team here'),el('p','','Connect a project to assign tasks. Sessions started elsewhere stay read-only.')),control('plus','Add project',actions.project,'d-add'))
  const search = el('input')
  search.type = 'search'
  search.placeholder = tr('Поиск')
  search.ariaLabel = tr('Найти проект, задачу, модель или помощника')
  const list = el('div', 'd-list'), pending = el('section', 'd-requests'), agenda = el('section', 'd-agenda')
  const stack = el('aside', '', pending, agenda)
  const inbox = mountDecisions(pending, (machine, target) => {
    if (!target) actions.fleet()
    else if (machine === current) actions.open(target)
    else visit(machine, target)
  })
  let graph: Graph, filter: typeof filters[number][0] = 'all'
  const tabs = filters.map(([id, label]) => {
    const tab = button(label, '', () => { filter = id; draw() })
    tab.dataset.filter = id
    return tab
  })
  const toolbar = el('div', 'd-tools', el('div', 'd-tabs', ...tabs), el('label', 'd-search', icon('search'), search, el('kbd', '', '/')))
  const work = el('div', 'd-work', composer, toolbar, list)
  const grid = el('div', 'd-grid', work, stack)
  root.replaceChildren(header, el('div', 'd-wrap', intro, feed?.section, welcome, grid))

  let previous = '', selected = keptHere.get('baton-desk-crew') ?? ''
  const draftKey = () => 'baton-desk-text:' + address.value + ':' + role.value
  function ready() {
    const crew = graph.crews.find(c => c.id === address.value)
    send.disabled = !crew
    send.querySelector('span')!.textContent = crew?.locked ? tr('Доступ') : field.value.trim() ? tr('Отправить') : tr('Написать')
  }
  function restore() {
    field.value = keptHere.get(draftKey()) ?? ''
    ready()
  }
  field.oninput = () => {
    if (field.value) keptHere.set(draftKey(), field.value)
    else keptHere.drop(draftKey())
    ready()
  }
  address.onchange = () => { keptHere.set('baton-desk-crew', selected = address.value); restore() }
  role.onchange = restore
  function submit() {
    const crew = graph.crews.find(c => c.id === address.value)
    if (!crew) return
    if (crew.locked) return actions.open(crew.id)
    const goal = /^директор[,.:\s]+([\s\S]+)$/i.exec(field.value.trim())
    if (goal) actions.mission(goal[1], crew.id)
    else actions.ask(crew.id, field.value.trim() || undefined, role.value as RoleId)
    keptHere.drop(draftKey())
    field.value = ''
    ready()
  }
  field.onkeydown = event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) { event.preventDefault(); submit() }
  }
  addEventListener('keydown', event => {
    if (root.hidden || document.querySelector('dialog[open], #board-overlay:not([hidden])') || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.target === search && event.key === 'Escape') {
      event.preventDefault()
      event.stopImmediatePropagation()
      search.value = ''
      draw()
      search.blur()
    }
    if ((event.target as Element)?.closest?.('textarea,input,select,[contenteditable]')) return
    if (event.key === '/') { event.preventDefault(); search.focus() }
  }, true)
  search.oninput = () => draw()

  const target = (id: string) => () => actions.open(id)
  function person(c: GraphCrew, m: GraphMember) {
    const id = c.id + '/' + m.id
    const line = button('', 'd-member', target(m.role === 'check' ? c.id : id))
    const words = (m.state === 'working' || m.state === 'checking') && voiceLine(m.voice) || doingLine(m)
    const helpers = m.helpers?.filter(h => ['working', 'waiting', 'lost', 'failed'].includes(h.state)) ?? []
    line.append(el('b', '', m.title), el('span', '', m.model || m.agent || ''), words ? el('span', 'd-words', words) : el('span'),
      helpers.length ? el('small', '', '+' + helpers.length) : el('small'))
    const row = el('div', 'd-person', line)
    row.dataset.state = m.state
    if (m.role !== 'check') {
      const who = m.role
      row.append(control('chat', roles[who], () => actions.ask(c.id, undefined, who), 'd-icon'))
    }
    return row
  }

  function card(c: GraphCrew) {
    const task = c.task, course = task?.course
    const box = el('article')
    box.dataset.crew = c.id
    box.dataset.state = c.state
    const team = button(c.name, 'd-team', target(c.id))
    const status = c.locked ? tr('Доступ закрыт') : c.nobody ? tr('Нет исполнителя') : task?.unproven ? tr('Нужна проверка') : crewLine(c, Date.now())
    const title = button(task?.title || c.duty || c.project, 'd-title', target(task && course ? 'steps:' + task.id : c.id))
    const label = el('span', 'd-state', el('i'), status)
    const ask = control('chat', tr('Написать ведущему'), () => actions.ask(c.id, undefined, 'lead'), 'd-icon')
    const head = el('div', 'd-head', team, label, !c.locked && ask)
    const row = el('div', 'd-row', title)
    if (course?.stops.length && !course.open) {
      const steps = course.stops
      const bar = button('', 'd-bar', target('steps:' + task!.id))
      for (const step of steps) {
        const part = el('i')
        part.dataset.state = step.state
        part.title = step.title
        bar.append(part)
      }
      const amount = steps.filter(s => s.state === 'done').length + '/' + steps.length
      bar.ariaLabel = tr('Завершено шагов ') + amount
      bar.append(el('small', '', amount))
      row.append(bar)
    }
    box.append(head, row)
    const people = c.members.filter(live)
    box.append(...people.map(m => person(c, m)))
    if (!people.length && (task?.note || task?.step)) box.append(el('p', 'd-note', task.note || task.step))
    const helpers = c.members.flatMap(m => (m.helpers ?? []).map(h => ({ m, h })))
    if (helpers.length) {
      const detail = el('details', '', el('summary', '', plural(helpers.length, tr('помощник'), tr('помощника'), tr('помощников'))))
      for (const { m, h } of helpers) detail.append(button(h.name + ' · ' + helperLine(h), '', target(c.id + '/' + m.id + '#' + h.id)))
      box.append(detail)
    }
    const tokens = tokensLine(task?.spent)
    const funds = task?.funding
    if (tokens || funds || c.queued) box.append(el('footer', '', tokens && tokens + tr(' токенов'),
      funds ? el('span', '', tr('По цели $') + funds.spent.toFixed(2) + tr(' из $') + funds.budget.toFixed(2)) : null,
      c.queued ? button(tr('В очереди ') + c.queued, '', target(c.id)) : null))
    return box
  }

  const fingerprint = new WeakMap<HTMLElement, string>()
  function draw() {
    const query = search.value.trim()
    const rows = graph.crews.filter(c => matchesCrew(c, 'all', query, current.name)).sort((a, b) => rank(a) - rank(b))
    const show = rows.filter(c => filter === 'done' ? c.state === 'done' : matchesCrew(c, filter, '', ''))
    for (const [i, tab] of tabs.entries()) tab.setAttribute('aria-pressed', String(filters[i]![0] === filter))
    if (list.querySelector(':active')) return
    const known = new Map([...list.querySelectorAll('article')].map(node => [node.dataset.crew, node]))
    show.forEach((crew, index) => {
      const key = JSON.stringify([crew.state, crew.locked, crew.nobody, crew.name, crew.duty, crew.queued, crew.task?.id, crew.task?.step, crew.task?.title, crew.task?.note, crew.task?.unproven, crew.task?.funding, crew.task?.spent, crew.task?.course?.stops.map(s => [s.state, s.title]), crew.members, Math.floor(Date.now() / 60000)])
      let row = known.get(crew.id)
      if (!row || fingerprint.get(row) !== key) {
        const next = card(crew)
        if (row?.querySelector('details[open]')) next.querySelector('details')?.setAttribute('open', '')
        fingerprint.set(next, key)
        if (row) row.replaceWith(next)
        row = next
      }
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null)
    })
    while (list.children.length > show.length) list.lastChild!.remove()
    if (!show.length) list.append(el('p', 'd-empty', query ? tr('Совпадений нет') : tr('Здесь пока нет работ')))
  }

  let previousAgenda = ''
  function update(next: Graph) {
    graph = next
    const crews = graph.crews
    const members = crews.flatMap(c => c.members)
    const active = members.filter(m => m.role !== 'check' && ['working', 'checking'].includes(m.state)).length
    const helpers = members.flatMap(m => m.helpers ?? []).filter(h => h.state === 'working').length
    const count = crews.reduce((n, c) => n + c.queued + Number(c.task?.state === 'queued'), 0)
    summary.textContent = [plural(crews.length, tr('команда'), tr('команды'), tr('команд')), active ? plural(active, tr('агент в работе'), tr('агента в работе'), tr('агентов в работе')) : tr('Нет активных агентов'),
      helpers && plural(helpers, tr('помощник'), tr('помощника'), tr('помощников')), count && tr('В очереди ') + count].filter(Boolean).join('   ·   ')
    if(!sample) summary.textContent = crews.length ? 'Managed · '+summary.textContent : 'No managed teams yet'
    welcome.hidden = Boolean(crews.length)
    grid.hidden = !crews.length
    const changed = JSON.stringify(crews.map(c => [c.id, c.name]))
    if (changed !== previous) {
      const first = !previous
      previous = changed
      address.replaceChildren(...crews.map(c => new Option(c.name, c.id)))
      if (first && !crews.some(c => c.id === selected)) selected = crews[0]?.id ?? ''
      if (!crews.some(c => c.id === selected)) address.prepend(new Option(tr('Выберите команду'), ''))
      address.value = crews.some(c => c.id === selected) ? selected : ''
      if (first || !address.value) restore()
    }
    ready()
    inbox.update(next)
    const sources = [...graph.sources ?? []].sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity))
    const schedule = JSON.stringify([sources, crews.map(c => c.name), graph.goals?.map(g => [g.id, g.text, g.line])])
    if (previousAgenda !== schedule && !agenda.querySelector(':active')) {
      previousAgenda = schedule
      agenda.replaceChildren()
      const goals = graph.goals?.filter(g => !g.one && g.phase !== 'accepted' && g.phase !== 'rejected') ?? []
      if (goals.length) {
        agenda.append(el('h2', '', icon('graph'), tr('Общие цели')))
        for (const g of goals) agenda.append(button(g.text + ' · ' + g.line, 'd-goal', target('goal:' + g.id)))
      }
      if (sources.length) {
        agenda.append(el('h2', '', icon('clock'), tr('По расписанию'), el('small', '', String(sources.length))))
        for (const s of sources) {
          const node = button('', 'd-source', target(s.crew + '/source:' + s.id))
          const at = s.state === 'on' && s.nextAt ? moment(s.nextAt, Date.now()) : s.words
          node.append(el('b', '', s.name), el('small', '', crews.find(c => c.id === s.crew)?.name ?? ''), el('span', '', at))
          node.title = s.note || s.how
          agenda.append(node)
        }
      }
      agenda.hidden = !agenda.childElementCount
    }
    draw()
  }
  return { update, visible:feed?.visible }
}
