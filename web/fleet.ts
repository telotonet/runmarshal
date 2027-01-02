import { tr } from './language.ts'
import { monitor } from './outside.ts'
import type { Graph, GraphCrew, GraphMember } from '../src/types.ts'
import { crewLine, doingLine, helperLine, mountGraph, stateLine, tokensLine, voiceLine, type GraphView } from './graph.ts'
import { button, el, mark, plural, sure } from './parts.ts'
import { crewRank, matchesCrew, type FleetFilter } from './fleet-filter.ts'
import { current, disconnect, local, machines, pair, snapshot, visit, type Machine } from './peers.ts'

type Entry = { machine: Machine, crew: GraphCrew }
type Reading = { graph?: Graph, error?: string, pending?: boolean }
const filters: [FleetFilter, string][] = [['all', tr('Все')], ['owner', tr('Ждут меня')], ['active', tr('В работе')], ['failed', tr('Сбои')]]

// A projection for the canvas only. The original ids are used for every request.
export function combined(rows: Entry[], readings: Map<Machine, Reading>): Graph {
  const many = new Set(rows.map(row => row.machine)).size > 1
  const crews = rows.map(({ crew, machine }) => ({ ...crew, id: machine.id + '~' + crew.id,
    name: many ? (machine === local ? tr('Здесь') : machine.name) + ' · ' + crew.name : crew.name }))
  const ids = new Set(crews.map(c => c.id))
  const links: Graph['links'] = []
  for (const [machine, { graph }] of readings) {
    const prefix = machine.id + '~'
    for (const link of graph?.links ?? []) {
      const from = prefix + link.from, to = prefix + link.to
      if (ids.has(from) && ids.has(to)) links.push({ ...link, id: prefix + link.id, from, to })
    }
  }
  return { v: 1, at: Date.now(), crews, links, resources: [], spare: { ais: [], relays: [] }, exclude: [], attention: [] }
}

export function mountFleet(open: (target: string) => void) {
  const launcher = document.getElementById('fleet')!
  const dialog = el('dialog', 'fleet')
  dialog.setAttribute('aria-label', tr('Все агенты'))
  const title = el('h2', '', tr('Все агенты')), total = el('span', 'fleet-total')
  const search = el('input')
  search.type = 'search'
  search.placeholder = tr('Проект, агент, модель…')
  search.ariaLabel = tr('Найти команду или агента')
  const close = button('×', 'fleet-close', () => dialog.close())
  close.ariaLabel = tr('Закрыть')
  const hosts = el('div', 'fleet-hosts'), list = el('div', 'fleet-list'), map = el('div', 'fleet-map')
  const add = button(tr('＋ Машина'), 'quiet', () => {
    form.hidden = !form.hidden
    if (!form.hidden) name.focus()
    else link.value = ''
  })
  const name = el('input'), link = el('input'), error = el('p', 'fleet-error'), submit = el('button', 'main', tr('Подключить'))
  name.placeholder = name.ariaLabel = tr('Имя машины')
  name.maxLength = 32
  link.placeholder = link.ariaLabel = tr('Одноразовая ссылка')
  link.type = 'password'
  link.autocomplete = 'off'
  name.required = link.required = true
  const form = el('form', 'fleet-pair',
    el('p', '', tr('Для доверенной машины откройте туннель на этом компьютере '), el('code', '', 'ssh -N -L 127.0.0.1:4142:127.0.0.1:4141 user@host'),
      tr('. На той машине выполните '), el('code', '', 'baton pair 4142'), tr(' и вставьте ссылку в течение двух минут. Подключение действует в этой вкладке.')),
    name, link, submit, error)
  form.hidden = true
  error.role = 'alert'
  form.onsubmit = async event => {
    event.preventDefault()
    if (submit.disabled) return
    submit.disabled = true
    error.textContent = ''
    try {
      const machine = await pair(name.value, link.value)
      form.reset()
      form.hidden = true
      scope = undefined
      refreshPeer(machine)
      drawHosts()
    } catch (e) {
      error.textContent = e instanceof TypeError || e instanceof DOMException ? tr('Проверьте туннель и версию RunMarshal на другой машине') : (e as Error).message
    } finally { submit.disabled = false }
  }

  let scope: Machine | undefined, filter: FleetFilter = 'all', canvas: GraphView | undefined, mapping = false
  const readings = new Map<Machine, Reading>()
  let external = false
  const observer = monitor(() => { if (external) draw() })
  const targets = () => scope ? [scope] : machines
  const outside = button(tr('Внешние агенты'), 'outside-tab', () => {
    external = !external
    if (external) mapping = false
    if (external) targets().forEach(observer.refresh)
    else observer.clear()
    draw(true)
  })
  const tabs = filters.map(([key, label]) => {
    const node = button(label, '', () => { external = false; observer.clear(); filter = key; draw(true) })
    node.dataset.filter = key
    return node
  })
  const toggle = button(tr('Граф'), 'quiet', () => {
    mapping = !mapping
    toggle.textContent = mapping ? tr('Список') : tr('Граф')
    draw(true)
  })
  const fit = button(tr('Вписать'), 'quiet', () => canvas?.fit())
  const toolbar = el('div', 'fleet-tools', ...tabs, outside, toggle, fit)
  const bar = el('div', 'fleet-head', title, total, search, add, close)
  dialog.append(bar, form, hosts, toolbar, list, map)
  document.body.append(dialog)

  function go(machine: Machine, target = '') {
    if (!readings.get(machine)?.graph) return
    if (machine !== current) return visit(machine, target)
    dialog.close()
    if (target) open(target)
  }

  let lastHosts = ''
  function drawHosts() {
    const state = JSON.stringify([scope?.id, machines.map(m => [m.id, readings.get(m)?.error, !!readings.get(m)?.graph])])
    if (lastHosts === state) return
    lastHosts = state
    const all = button(tr('Все машины'), '', () => select())
    all.setAttribute('aria-pressed', String(!scope))
    hosts.replaceChildren(all, ...machines.map(m => {
      const { error, graph } = readings.get(m) ?? {}
      const pick = button('', '', () => select(m))
      pick.append(mark(error ? 'failed' : graph ? 'done' : 'waiting'), m.name, error ? ' · ' + error : graph ? '' : tr(' · Подключение…'))
      pick.setAttribute('aria-pressed', String(scope === m))
      pick.title = '127.0.0.1:' + m.port
      const enter = button(tr('Открыть'), '', () => go(m))
      enter.disabled = !graph
      return el('div', '', pick, enter, m !== local && sure(tr('Отключить'), tr('Отключить?'), async () => {
        readings.delete(m)
        disconnect(m)
        select(scope === m ? undefined : scope)
      }))
    }))
  }
  function select(m?: Machine) {
    scope = m
    if (external) targets().forEach(observer.refresh)
    drawHosts()
    draw(true)
  }

  function person({ machine, crew }: Entry, member: GraphMember) {
    const id = crew.id + '/' + member.id
    const line = button('', 'fleet-person', () => go(machine, member.role === 'check' ? crew.id : id))
    line.dataset.target = id
    const busy = ['working', 'checking', 'waiting'].includes(member.state)
    const words = (busy && voiceLine(member.voice)) || doingLine(member) || member.duty
    const who = [member.agent, member.model].filter(Boolean).join(' · ')
    line.append(mark(member.state), el('b', '', member.title), el('span', '', who), el('span', 'fleet-action', words), el('small', '', stateLine(member, Date.now())))
    const helpers = (member.helpers ?? []).map(h => {
      const child = button('', 'fleet-helper', () => go(machine, id + '#' + h.id))
      const parent = h.parent && member.helpers?.find(other => other.id === h.parent)
      child.dataset.target = id + '#' + h.id
      child.append(mark(h.state === 'lost' ? 'failed' : h.state), el('b', '', parent ? parent.name + ' → ' + h.name : h.name), el('span', '', helperLine(h)))
      return child
    })
    return el('div', 'fleet-branch', line, ...helpers)
  }

  function card(row: Entry) {
    const { machine, crew } = row, task = crew.task
    const header = button('', 'fleet-team', () => go(machine, crew.id))
    header.append(mark(crew.state), el('strong', '', crew.name), el('span', '', machine.name), el('small', '', crewLine(crew, Date.now())))
    const send = button(tr('＋ Задача'), 'quiet', () => go(machine, 'compose:' + crew.id))
    const info = [crew.queued && tr('В очереди ') + crew.queued, task?.spent && tokensLine(task.spent) + tr(' токенов')].filter(Boolean).join(' · ')
    const inbox = crew.inbox.map(item => button((item.asks === 'answer' ? tr('Ответить') : item.asks === 'start' ? tr('Решить') : tr('Проверить')) + (item.id === task?.id ? '' : ' · ' + item.title),
      'fleet-inbox', () => go(machine, 'inbox:' + item.id)))
    const visible = crew.members.filter(m => !['idle', 'next', 'done'].includes(m.state) || m.helpers?.length)
    const people = search.value.trim() ? crew.members : visible
    const details = el('details', '', el('summary', '', tr('Остальные роли')), ...crew.members.filter(m => !people.includes(m)).map(m => person(row, m)))
    const box = el('article', 'fleet-card',
      el('div', 'fleet-row', header, !crew.locked && send),
      el('div', 'fleet-task', el('span', '', task?.title || crew.duty || crew.project), info && el('small', '', info)),
      ...inbox, ...people.map(m => person(row, m)), people.length < crew.members.length && details)
    box.dataset.machine = machine.id
    box.dataset.crew = crew.id
    return box
  }

  function draw(reset = false) {
    if (!dialog.open) return
    outside.setAttribute('aria-pressed', String(external))
    outside.textContent = external ? tr('← Команды') : tr('Внешние агенты')
    for (const tab of tabs) tab.hidden = external
    toggle.hidden = external
    if (external) {
      canvas?.destroy()
      canvas = undefined
      map.hidden = fit.hidden = true
      list.hidden = false
      total.textContent = tr('Внешние сессии · Только просмотр')
      toggle.textContent = tr('Граф')
      mapping = false
      list.replaceChildren(...targets().map(m => observer.render(m, search.value)))
      if (reset) list.scrollTop = 0
      return
    }
    const rows = machines.flatMap(machine => scope && scope !== machine ? [] : (readings.get(machine)?.graph?.crews ?? [])
      .filter(c => matchesCrew(c, 'all', search.value, machine.name)).map(crew => ({ machine, crew })))
    const agents = rows.flatMap(({ crew }) => crew.members.filter(m => m.role !== 'check'))
    const busy = agents.filter(m => m.state === 'working' || m.state === 'checking').length
    const helpers = agents.flatMap(m => m.helpers ?? []).filter(h => h.state === 'working').length
    total.textContent = [plural(rows.length, tr('команда'), tr('команды'), tr('команд')), busy && plural(busy, tr('агент в работе'), tr('агента в работе'), tr('агентов в работе')),
      helpers && plural(helpers, tr('помощник'), tr('помощника'), tr('помощников'))].filter(Boolean).join(' · ')
    const match = (key: FleetFilter) => rows.filter(({ crew, machine }) => matchesCrew(crew, key, '', machine.name))
    tabs.forEach((tab, i) => {
      const [key, label] = filters[i]!
      tab.textContent = label + '  ' + match(key).length
      tab.setAttribute('aria-pressed', String(key === filter))
    })
    const shown = match(filter).sort((a, b) => crewRank(a.crew) - crewRank(b.crew))
    list.hidden = mapping && shown.length > 0
    map.hidden = fit.hidden = !list.hidden
    if (!map.hidden) {
      canvas ??= mountGraph(map, {
        readonly: true, grid: 'dots', shown: { words: true, helpers: true, tokens: true, passes: false, motion: true },
        onSelect(id) {
          if (!id) return
          const machine = machines.find(m => id.startsWith(m.id + '~'))
          if (machine) go(machine, id.slice(machine.id.length + 1))
        },
      })
      canvas.update(combined(shown, readings))
      if (reset) canvas.fit()
      return
    }
    canvas?.destroy()
    canvas = undefined
    if (list.querySelector(':active')) return
    // Keep focus and expanded roles in place when just one machine reports a change.
    const known = new Map([...list.querySelectorAll<HTMLElement>('article')].map(node => [node.dataset.machine + '~' + node.dataset.crew, node]))
    const active = document.activeElement as HTMLElement | null
    const nodes = shown.map(row => {
      const { machine, crew } = row
      const old = known.get(machine.id + '~' + crew.id)
      const fingerprint = JSON.stringify([crew.name, crew.state, crew.duty, crew.queued, crew.locked, crew.task?.title, crew.task?.spent, crew.task?.id, crew.task?.wakeAt,
        crew.inbox, crew.members, Boolean(search.value.trim()), Math.floor(Date.now() / 60000)])
      if (old && fingerprints.get(old) === fingerprint) return old
      const next = card(row)
      fingerprints.set(next, fingerprint)
      if (old?.querySelector('details[open]')) next.querySelector('details')?.setAttribute('open', '')
      if (active && old?.contains(active)) {
        const index = [...old.querySelectorAll('button, summary')].indexOf(active)
        const again = next.querySelectorAll<HTMLElement>('button, summary')[index]
        if (again && again.dataset.target === active.dataset.target) queueMicrotask(() => again.focus({ preventScroll: true }))
      }
      return next
    })
    if (!nodes.length) list.replaceChildren(el('p', 'fleet-empty', search.value || filter !== 'all' ? tr('Нет совпадений') : tr('Нет доступных команд')))
    else {
      nodes.forEach((node, i) => {
        if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null)
      })
      while (list.children.length > nodes.length) list.lastChild!.remove()
    }
    if (reset) list.scrollTop = 0
  }

  const fingerprints = new WeakMap<HTMLElement, string>()
  async function refreshPeer(m: Machine) {
    if (m === current || readings.get(m)?.pending) return
    const state: Reading = { ...readings.get(m), pending: true }
    readings.set(m, state)
    try {
      state.graph = await snapshot(m)
      state.error = undefined
    } catch (e) {
      state.graph = undefined
      state.error = e instanceof TypeError || e instanceof DOMException ? tr('Нет связи') : (e as Error).message
    } finally {
      state.pending = false
      if (dialog.open && readings.get(m) === state) { drawHosts(); draw() }
    }
  }
  const poll = () => {
    if (!document.hidden && dialog.open && external) targets().forEach(observer.refresh)
    if (!document.hidden && dialog.open) for (const m of machines) void refreshPeer(m)
  }
  let timer: ReturnType<typeof setInterval>
  function show() {
    if (dialog.open) return
    dialog.showModal()
    search.focus()
    search.select()
    poll()
    drawHosts()
    draw(true)
    timer = setInterval(poll, 4000)
  }
  dialog.onclose = () => {
    clearInterval(timer)
    observer.clear()
    external = false
    canvas?.destroy()
    canvas = undefined
    link.value = ''
    form.hidden = true
    for (const m of machines) if (m !== current) readings.delete(m)
    list.replaceChildren()
  }
  search.oninput = () => draw(true)
  launcher.onclick = show
  addEventListener('keydown', event => {
    if (dialog.open && event.key === 'Escape') event.stopImmediatePropagation()
    if (event.key.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey)) return
    if (!dialog.open && document.querySelector('#board-overlay:not([hidden]), dialog[open]')) return
    event.preventDefault()
    if (dialog.open) dialog.close()
    else show()
  }, true)
  document.addEventListener('visibilitychange', poll)
  return {
    show,
    showOutside() { external = true; search.value = ''; scope = undefined; show() },
    update(graph?: Graph) {
      readings.set(current, graph ? { graph } : { error: tr('Нет связи') })
      if (dialog.open) { drawHosts(); draw() }
    },
  }
}
