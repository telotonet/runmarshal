import { tr } from './language.ts'
import type { Graph, GraphCrew } from '../src/types.ts'
import type { Chart } from '../src/charts.ts'
import { plot } from './charts.ts'
import { mountPlane, type PlaneNode, type PlaneEdge } from './plane.ts'
import { current, machines, requestPage, snapshot, visit, type Machine } from './peers.ts'
import { el, button, sure, plural } from './parts.ts'
import { crewLine, doingLine, helperLine } from './graph.ts'
import { matchesCrew } from './fleet-filter.ts'

interface Card { id: string, crew: string, title?: string, text?: string, x?: number, y?: number, updatedAt: number }
interface View { graph: Graph, cards: Card[], charts: Chart[] }
type Owner = { m: Machine, c: GraphCrew, key: string, card?: Card }
type Actions = { open(target:string):void, ask(id:string):void, charts():void, mission():void }
async function request(m: Machine, path: string, method = 'GET', body?: unknown) {
  const res = await requestPage(m, '/api/' + path, { method, signal: AbortSignal.timeout(7000),
    ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error?.message || tr('Нет доступа'))
  return data
}
const prefix = (m: Machine, key: string) => m.id + '/' + key

export function mountWorkspace(graph: () => Graph | undefined, actions: Actions) {
  const box = el('dialog', 'studio'), stage = el('div', 'st-map'), side = el('aside'), list = el('div', 'st-list')
  box.ariaLabel = tr('Холст проектов')
  const warning = el('p', 'st-warning'), search = el('input'), stats = el('p'), picker = el('select')
  search.type = 'search'
  search.placeholder = tr('Найти на холсте')
  search.ariaLabel = tr('Поиск по проектам')
  const toggles = new Set([tr('Команды'), tr('Документы'), tr('Диаграммы')])
  const views = new Map<Machine, View>(), owners = new Map<string, Owner>()
  let timer: ReturnType<typeof setTimeout> | undefined, loading = false, changed = false
  let pending = 0, version = 0, selection = ''
  let reveal = ''
  const close = () => box.close()
  const go = (m: Machine, target: string) => { close(); if (m === current) actions.open(target); else visit(m, target) }
  const alert = (message: string) => { warning.textContent = message; warning.hidden = !message }
  async function save(m: Machine, update: Partial<Card>, remove = false) {
    pending++
    version++
    try {
      if (remove) await request(m, 'canvas/' + encodeURIComponent(update.id!), 'DELETE')
      else {
        const card: Card = await request(m, 'canvas', 'POST', update)
        const view = views.get(m)
        if (view) {
          const index = view.cards.findIndex(v => v.id === card.id)
          if (index < 0) view.cards.push(card)
          else view.cards[index] = card
        }
        return card
      }
    } finally { pending--; version++; refresh() }
  }
  const plane = mountPlane(stage, (id, x, y) => {
    const owner = owners.get(id)
    if (!owner || owner.c.locked) return
    const { m, c, key, card } = owner
    void save(m, { id: key, crew: c.id, x, y, updatedAt: card?.updatedAt })
      .catch(e => alert(e.message))
  })
  const editor = el('dialog', 'st-editor'), title = el('input'), text = el('textarea'), error = el('p')
  title.placeholder = tr('Заголовок')
  title.maxLength = 100
  title.ariaLabel = tr('Заголовок документа')
  text.placeholder = tr('Текст, решение или договорённость')
  text.maxLength = 8000
  text.rows = 10
  text.ariaLabel = tr('Текст документа')
  picker.ariaLabel = tr('Проект документа')
  function edit(selected?: Owner) {
    const entries = [...owners.entries()].filter(([,v]) => v.key.startsWith('crew:') && !v.c.locked)
    if (!entries.length) return alert(tr('Добавьте доступный проект'))
    picker.replaceChildren(...entries.map(([key, { m, c }]) => new Option(m.name + ' · ' + c.name, key)))
    if (selected) picker.value = prefix(selected.m, 'crew:' + selected.c.id)
    else if (owners.has(selection)) picker.value = selection
    picker.disabled = !!selected
    title.value = selected?.card?.title ?? ''
    text.value = selected?.card?.text ?? ''
    error.textContent = ''
    const store = button(tr('Сохранить'), 'ms-primary', async self => {
      const o = owners.get(picker.value)
      if (!o) return
      self.disabled = true
      try {
        const key = selected?.key
        const card = await save(o.m, { crew: o.c.id, id: key, updatedAt: selected?.card?.updatedAt, title: title.value || tr('Заметка'), text: text.value })
        editor.close()
        if (card) { search.value = ''; toggles.add(tr('Документы')); syncFilters(); render(); plane.focus(prefix(o.m, card.id)) }
      } catch (e) { error.textContent = (e as Error).message }
      finally { self.disabled = false }
    })
    const del = selected && sure(tr('Удалить'), tr('Точно удалить?'), async () => {
      try { await save(selected.m, { id: selected.key }, true); editor.close() }
      catch (e) { error.textContent = (e as Error).message }
    })
    editor.replaceChildren(el('h2', '', tr('Документ')), picker, title, text, error, el('footer', '', del, button(tr('Закрыть'), '', () => editor.close()), store))
    editor.showModal()
  }
  const add = button(tr('+ Документ'), 'st-add', () => edit())
  const mapTools = el('div', 'st-zoom', button('−', '', () => plane.zoom(.8)), button(tr('Весь холст'), '', () => plane.fit()), button('+', '', () => plane.zoom(1.25)))
  const head = el('header', '', button(tr('← Обзор'), 'st-back', close), el('h2', '', tr('Холст')), stats, add, button(tr('Директор'), 'ms-primary', () => { close(); actions.mission() }))
  const filters = el('div', 'st-filters')
  for (const key of toggles) {
    const btn = button(key, '', self => {
      if (toggles.has(key)) toggles.delete(key)
      else toggles.add(key)
      self.setAttribute('aria-pressed', String(toggles.has(key)))
      render()
    })
    btn.setAttribute('aria-pressed', 'true')
    filters.append(btn)
  }
  side.append(search, list, filters)
  function syncFilters() {
    for (const btn of filters.querySelectorAll('button')) btn.setAttribute('aria-pressed', String(toggles.has(btn.textContent!)))
  }
  box.append(head, side, stage, mapTools, warning)
  document.body.append(box, editor)
  search.oninput = () => { render(); plane.fit() }
  alert('')
  function render() {
    if (!box.open || pending) return
    const nodes: PlaneNode[] = [], edges: PlaneEdge[] = [], menu: HTMLElement[] = []
    const query = search.value.toLowerCase().trim()
    owners.clear()
    let column = 0, total = 0, y = 44, nextRow = y
    for (const [m, view] of views) {
      const { graph: g, cards, charts } = view
      const saved = new Map(cards.map(v => [v.id, v]))
      const local = (id: string) => prefix(m, id)
      const crews = g.crews.filter(c => !query || matchesCrew(c, 'all', query, m.name) ||
        [...cards, ...charts].some(item => item.crew === c.id && (item.title || '').toLowerCase().includes(query)))
      menu.push(el('h3', '', m.name))
      for (const c of crews) {
        if (column === 4) { column = 0; y = nextRow }
        const task = c.task, x = column++ * 338 + 34
        nextRow = Math.max(nextRow, y + 200)
        const root = local('crew:' + c.id)
        const focus = button(c.name, '', () => { selection = root; plane.focus(root) })
        focus.dataset.state = c.state
        menu.push(focus)
        let previous = root
        function card(key: string, type: string, label: string, dy: number, ...children: HTMLElement[]) {
          const grip = el('div', 'st-grip', el('span', '', label), el('i', '', '⠿'))
          grip.dataset.grip = ''
          const item = el('article', 'st-card st-' + type, grip, ...children)
          item.dataset.state = c.state
          item.dataset.node = key
          const pos = saved.get(key)
          const px = pos?.x ?? x, py = pos?.y ?? (y + dy)
          const id = local(key)
          const owner = { m, c, key, card: pos ?? { id: key, crew: c.id, x: px, y: py, updatedAt: 0 } }
          owners.set(id, owner)
          nodes.push({ id, element: item, x: px, y: py })
          if (id !== root) edges.push({ from: previous, to: id })
          previous = id
          nextRow = Math.max(nextRow, y + dy + (type === 'chart' ? 310 : 255))
          return owner
        }
        const start = button(c.name, 'st-title', () => go(m, c.id))
        const action = button(m === current ? tr('Написать') : tr('Перейти'), '', () => {
          if (m !== current || c.locked) go(m, c.id)
          else { close(); actions.ask(c.id) }
        })
        card('crew:' + c.id, 'crew', m.name, 0, start, el('footer', '', el('span', '', crewLine(c, Date.now())), action))
        if (c.locked) continue
        if (task) card('task:' + c.id, 'task', tr('Задача · ') + task.id, 180,
          button(task.title, 'st-title', () => go(m, task.course ? 'steps:' + task.id : c.id)), el('p', '', task.note || task.step))
        if (toggles.has(tr('Команды'))) {
          const members = el('div', 'st-people')
          for (const a of c.members.filter(a => a.role !== 'check')) {
            const row = button('', '', () => go(m, c.id + '/' + a.id))
            row.dataset.state = a.state
            row.title = doingLine(a) || a.duty
            row.append(el('b', '', a.title), el('small', '', a.model || a.agent || (a.state === 'idle' ? tr('Свободен') : doingLine(a))))
            members.append(row)
            for (const h of a.helpers ?? []) members.append(button('↳ ' + h.name + ' · ' + helperLine(h), 'st-helper', () => go(m, c.id + '/' + a.id + '#' + h.id)))
          }
          card('team:' + c.id, 'team', tr('Команда · ') + c.members.filter(a => a.role !== 'check').length, task ? 372 : 180, members)
        }
        const docs = cards.filter(item => item.crew === c.id && item.text)
        const startY = 180 + (task ? 192 : 0) + (toggles.has(tr('Команды')) ? 218 : 0)
        if (toggles.has(tr('Документы'))) for (const [n, doc] of docs.entries()) {
          const open = button(doc.title!, 'st-title', () => edit(owner))
          const owner = card(doc.id, 'note', tr('Документ'), startY + n * 235, open, el('p', '', doc.text))
        }
        if (toggles.has(tr('Диаграммы'))) for (const [n, chart] of charts.filter(v => v.crew === c.id).entries()) {
          const title = button(chart.title, 'st-title', () => { if (m !== current) go(m, c.id); else { close(); actions.charts() } })
          card('chart:' + c.id + ':' + chart.id, 'chart', tr('Диаграмма'), startY + (toggles.has(tr('Документы')) ? docs.length * 235 : 0) + n * 278, title, plot(chart.kind, chart.rows))
        }
        total++
      }
      for (const link of g.links) if (crews.some(c => c.id === link.from) && crews.some(c => c.id === link.to)) edges.push({
        from: local('crew:' + link.from), to: local('crew:' + link.to), label: link.quiet ? tr('Пауза') : '' })
    }
    list.replaceChildren(...menu)
    stats.textContent = plural(total, tr('проект'), tr('проекта'), tr('проектов')) + ' · ' + plural(nodes.length, tr('карточка'), tr('карточки'), tr('карточек'))
    plane.update(nodes, edges)
    if (reveal && owners.has(reveal)) { plane.focus(reveal); reveal = '' }
  }
  async function refresh() {
    if (!box.open) return
    if (loading) { changed = true; return }
    loading = true
    const before = version
    const results = await Promise.all(machines.map(async m => {
      try {
        const [g, space, reports] = await Promise.all([m === current ? graph() : snapshot(m), request(m, 'canvas').catch(() => null), request(m, 'charts').catch(() => null)])
        if (!g || !machines.includes(m)) return
        return { m, graph: g, cards: space?.cards ?? [], charts: reports?.charts ?? [], limited: !space || !reports }
      } catch { return }
    }))
    if (box.open && !pending && version === before) {
      views.clear()
      results.forEach(r => { if (r) views.set(r.m, r) })
      const missing = machines.filter(m => !views.has(m))
      alert(missing.length ? tr('Нет связи · ') + missing.map(m => m.name).join(', ') : results.some(r => r?.limited) ? tr('Часть объектов недоступна') : '')
      render()
    }
    loading = false
    clearTimeout(timer)
    if (box.open) timer = setTimeout(refresh, changed ? 400 : 8000)
    changed = false
  }
  box.onclose = () => { clearTimeout(timer); views.clear(); owners.clear(); plane.update([], []) }
  return {
    show(id?: string) {
      reveal = id ? prefix(current, id) : ''
      if (id) { search.value = ''; toggles.add(tr('Документы')); syncFilters() }
      box.showModal()
      void refresh()
    },
    refresh() { if (box.open) { clearTimeout(timer); timer = setTimeout(refresh, 450) } },
  }
}
