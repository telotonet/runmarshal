import { english, tr } from './language.ts'
import type { Chart, ChartRow } from '../src/charts.ts'
import type { Graph, GraphCrew } from '../src/types.ts'
import { button, el, sure } from './parts.ts'

type Kind = Chart['kind']
const names: Record<Kind, string> = { bar: tr('Столбцы'), line: tr('Линия'), flow: tr('Связи') }
const number = new Intl.NumberFormat(english ? 'en-GB' : 'ru', { maximumSignificantDigits: 8 })
const short = (s: string, n: number) => s.length <= n ? s : s.slice(0, n - 1) + '…'
const fail = (why: string): never => { throw new Error(why) }

// The first column holds labels. Tab-separated rows round-trip even when names contain commas.
export function parseRows(kind: Kind, raw: string): ChartRow[] {
  const lines = raw.split(/\r?\n/).filter(s => s.trim())
  if (!lines.length) return fail(tr('Добавьте данные для предпросмотра'))
  const limit = kind === 'flow' ? 16 : 40
  if (lines.length > limit) return fail(tr('Максимум строк — ') + limit)
  const rows = lines.map((s, i): ChartRow => {
    if (kind === 'flow') {
      const [label, ...to] = s.includes('\t') ? s.split('\t') : s.split(/->|→|;/)
      return { label: label.trim(), to: (s.includes('\t') ? to : to.flatMap(name => name.split(','))).map(name => name.trim()).filter(Boolean) }
    }
    const match = /^(.+?)[\s;=]+([-+]?(?:\d+[.,]?\d*|[.,]\d+)(?:e[-+]?\d+)?)$/i.exec(s.trim())
    const value = Number(match?.[2].replace(',', '.'))
    if (!match || !Number.isFinite(value)) return fail(tr`В строке ${i + 1} нужны подпись и число`)
    return { label: match[1].trim(), value }
  })
  if (kind === 'flow') {
    const labels = new Set(rows.map(r => r.label))
    if (labels.size !== rows.length || labels.has('')) return fail(tr('Дайте каждому блоку своё имя'))
    for (const row of rows) for (const target of row.to!) {
      if (!labels.has(target)) return fail(tr`Добавьте блок «${short(target, 44)}» отдельной строкой`)
      if (target === row.label) return fail(tr('Проведите стрелку к другому блоку'))
    }
  }
  return rows
}

function svg(tag: string, attrs: Record<string, string | number>, text?: string) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  if (text !== undefined) node.textContent = text
  return node
}
function frame(width: number, height: number, rows: ChartRow[]) {
  const node = svg('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': rows.map(r => r.label + ' ' + (r.value ?? r.to?.join(', '))).join('. ') })
  node.style.minWidth = width * .8 + 'px'
  return node
}

function series(kind: Kind, rows: ChartRow[]) {
  const numbers = rows.map(r => r.value!), lo = Math.min(...numbers, 0), hi = Math.max(...numbers, 0)
  const step = Math.max(96, 540 / rows.length), width = step * rows.length + 20
  const chart = frame(width, 232, rows)
  const y = (v: number) => 184 - (v - lo) / (hi - lo || 1) * 146
  const x = (i: number) => step * (i + .5) + 10
  for (const top of [38, 74, 111, 148, 184, y(0)]) chart.append(svg('line', { x1: 8, x2: width - 8, y1: top, y2: top, class: top === y(0) ? 'axis' : 'grid' }))
  if (kind === 'line') chart.append(svg('polyline', { points: numbers.map((v, i) => x(i) + ',' + y(v)).join(' '), class: 'series' }))
  rows.forEach(({ label, value = 0 }, i) => {
    const group = svg('g', { class: value < 0 ? 'negative' : 'positive' })
    group.append(svg('title', {}, label + ' · ' + number.format(value)))
    group.append(kind === 'line' ? svg('circle', { cx: x(i), cy: y(value), r: 5 }) :
      svg('rect', { x: x(i) - 22, y: Math.min(y(0), y(value)), width: 44, height: Math.max(Math.abs(y(0) - y(value)), 1), rx: 5 }))
    group.append(svg('text', { x: x(i), y: y(value) + (value < 0 ? 16 : -12) }, short(number.format(value), 13)),
      svg('text', { x: x(i), y: 222, class: 'caption' }, short(label, Math.floor(step / 8))))
    chart.append(group)
  })
  return chart
}

// Edges to a later stage run left to right. Feedback loops travel above the boxes.
function flow(rows: ChartRow[]) {
  const at = new Map(rows.map((r, i) => [r.label, i]))
  const edges = rows.flatMap((r, i) => (r.to ?? []).map(label => [i, at.get(label)!] as const))
  const depth = rows.map(() => -1)
  for (let d = 0; depth.includes(-1); d++) {
    const pending = depth.flatMap((n, i) => n < 0 ? [i] : [])
    const ready = pending.filter(i => !edges.some(([a, b]) => b === i && depth[a] === -1))
    for (const i of ready.length ? ready : [pending[0]]) depth[i] = d
  }
  const columns = depth.map(d => depth.flatMap((v, i) => v === d ? [i] : []))
  const count = Math.max(...columns.map(c => c.length))
  const x = (i: number) => 124 + depth[i] * 236
  const y = (i: number) => 82 + 94 * (columns[i].indexOf(i) + (count - columns[i].length) / 2)
  const chart = frame(248 + Math.max(...depth) * 236, 94 * count + 40, rows)
  const arrow = 'end-' + crypto.randomUUID()
  const marker = svg('marker', { id: arrow, markerWidth: 6, markerHeight: 6, refX: 5, refY: 3, orient: 'auto' })
  marker.append(svg('path', { d: 'M0 0 L6 3 L0 6Z', class: 'tip' }))
  chart.append(marker)
  edges.forEach(([a, b], i) => {
    const start = x(a) + 88, end = x(b) - 92, top = 7 + (i % 5) * 6
    const route = depth[b] === depth[a] + 1 ? `C${start + 32} ${y(a)} ${end - 32} ${y(b)} ${end} ${y(b)}` :
      `h20 V${top} H${end - 16} V${y(b)} H${end}`
    const edge = svg('path', { d: `M${start} ${y(a)} ${route}`, class: 'edge', 'marker-end': 'url(#' + arrow + ')' })
    edge.append(svg('title', {}, rows[a].label + ' → ' + rows[b].label))
    chart.append(edge)
  })
  rows.forEach(({ label }, i) => {
    const node = svg('g', { class: 'block' })
    node.append(svg('title', {}, label), svg('rect', { x: x(i) - 88, y: y(i) - 34, width: 176, height: 68, rx: 13 }))
    const lines = label.match(/.{1,17}(?:\s|$)|.{1,17}/gu) ?? []
    lines.forEach((s, j) => node.append(svg('text', { x: x(i), y: y(i) + 4 + (j - (lines.length - 1) / 2) * 17 }, s.trim())))
    chart.append(node)
  })
  return chart
}
export const plot = (kind: Kind, rows: ChartRow[]) => el('div', 'chart-plot', kind === 'flow' ? flow(rows) : series(kind, rows))

function loadOf(crews: GraphCrew[]) {
  const all = crews.map(c => {
    const agents = c.members.filter(m => m.role !== 'check' && ['working', 'checking'].includes(m.state)).length
    const helpers = c.members.flatMap(m => m.helpers ?? []).filter(h => h.state === 'working').length
    return { c, values: [agents, helpers, c.queued, c.inbox.length], work: agents + helpers + c.queued + c.inbox.length }
  }).sort((a, b) => b.work - a.work)
  const totals = [tr('Агенты в работе'), tr('Помощники'), tr('В очереди'), tr('Ждут решения')].map((name, i) =>
    el('div', '', el('strong', '', String(all.reduce((sum, item) => sum + item.values[i], 0))), name))
  const max = Math.max(...all.map(i => i.work), 1)
  const bars = all.filter(item => item.work).map(({ c, values }) => {
    const title = values.map((n, i) => [tr('Агенты'), tr('Помощники'), tr('В очереди'), tr('Ждут решения')][i] + ' ' + n).join(' · ')
    const line = el('div', 'chart-load-row', el('span', '', c.name), el('div', '', ...values.map(n => {
      const part = el('i')
      part.style.width = n / max * 100 + '%'
      return part
    })))
    line.title = line.ariaLabel = title
    return line
  })
  return el('section', 'chart-live', el('div', 'chart-totals', ...totals), bars.length > 0 && el('div', 'chart-load', ...bars))
}

export function mountCharts(api: (path: string, method?: string, body?: unknown) => Promise<any>, graph: () => Graph | undefined) {
  const box = el('dialog', 'charts')
  box.ariaLabel = tr('Диаграммы')
  const close = button('×', 'chart-close', () => box.close())
  close.ariaLabel = tr('Закрыть')
  const picker = el('select')
  picker.ariaLabel = tr('Команда')
  const add = button(tr('+ Диаграмма'), 'main', () => edit())
  const live = el('div'), cards = el('div', 'chart-cards'), form = el('form', 'chart-editor'), warning = el('p', 'chart-warning')
  warning.role = 'alert'
  form.hidden = true
  const body = el('div', 'chart-body', warning, form, live, cards)
  box.append(el('div', 'chart-head', el('h2', '', tr('Диаграммы')), picker, add, close), body)
  document.body.append(box)
  let data: Chart[] = [], last = '', version = 0
  const teams = () => (graph()?.crews ?? []).filter(c => !c.locked)
  const message = (e: unknown) => { warning.textContent = (e as Error).message; body.scrollTop = 0 }

  function draw() {
    const crews = teams(), selected = picker.value
    const options = [['', tr('Все команды')], ...crews.map(c => [c.id, c.name])]
    if (JSON.stringify(options) !== last) {
      last = JSON.stringify(options)
      picker.replaceChildren(...options.map(([id, name]) => new Option(name, id)))
      picker.value = selected
    }
    add.disabled = !crews.length
    const shown = crews.filter(c => !picker.value || c.id === picker.value)
    live.replaceChildren(loadOf(shown))
    const visible = data.filter(item => shown.some(c => c.id === item.crew))
    const key = JSON.stringify([visible.map(c => [c.id, c.updatedAt]), last, picker.value])
    if (key === cards.dataset.key) return
    cards.dataset.key = key
    cards.replaceChildren(...visible.map(item => {
      const team = shown.find(c => c.id === item.crew)!
      const time = new Date(item.updatedAt).toLocaleString(english ? 'en-GB' : 'ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
      const del = sure(tr('Удалить'), tr('Точно удалить?'), async () => {
        try {
          await api('/api/charts/' + encodeURIComponent(item.id), 'DELETE')
          data = data.filter(c => c.id !== item.id)
          draw()
        } catch (e) { message(e) }
      })
      const note = el('details', '', el('summary', '', tr('Данные')), ...item.rows.map(r => el('p', '', r.label, ' · ', r.value !== undefined ? String(r.value) : r.to?.join(', ') || tr('Конец'))))
      return el('article', '', el('small', '', team.name + ' · ' + time), el('h3', '', item.title + (item.unit ? ', ' + item.unit : '')),
        plot(item.kind, item.rows), item.note && el('p', '', item.note), note,
        el('div', 'chart-actions', button(tr('Изменить'), 'quiet', () => edit(item)), del))
    }))
    if (!visible.length) cards.append(el('p', 'chart-empty', crews.length ? tr('Попросите агента построить диаграмму или вставьте данные из таблицы.') : tr('Сначала добавьте команду или откройте доступ к проекту.')))
  }
  picker.onchange = draw

  function edit(item?: Chart) {
    const crew = el('select'), kind = el('select'), title = el('input'), unit = el('input'), note = el('input'), rows = el('textarea')
    crew.ariaLabel = tr('Команда диаграммы')
    kind.ariaLabel = tr('Вид диаграммы')
    crew.append(...teams().map(c => new Option(c.name, c.id)))
    if (item || picker.value) crew.value = item?.crew ?? picker.value
    crew.disabled = Boolean(item)
    kind.append(...Object.entries(names).map(([v, n]) => new Option(n, v)))
    kind.value = item?.kind ?? 'bar'
    title.placeholder = title.ariaLabel = tr('Название')
    title.value = item?.title ?? ''
    title.required = true
    unit.placeholder = unit.ariaLabel = tr('Единицы')
    unit.value = item?.unit ?? ''
    note.placeholder = note.ariaLabel = tr('Пояснение или источник данных')
    note.value = item?.note ?? ''
    rows.ariaLabel = tr('Данные')
    rows.rows = 6
    rows.value = item?.rows.map(r => [r.label, ...(r.to ?? [r.value])].join('\t')).join('\n') ?? ''
    const tip = el('p'), preview = el('div', 'chart-preview'), save = el('button', 'main', tr('Сохранить'))
    const update = () => {
      const flow = kind.value === 'flow'
      unit.hidden = flow
      tip.textContent = flow ? tr('По блоку на строку. После стрелки укажите следующие блоки.') : tr('Вставьте два столбца из таблицы или напишите подпись и число на каждой строке.')
      rows.placeholder = flow ? tr('План → Код, Тесты\nКод → Релиз\nТесты → Релиз\nРелиз') : tr('Январь  12\nФевраль  18\nМарт  24')
      try {
        preview.replaceChildren(plot(kind.value as Kind, parseRows(kind.value as Kind, rows.value)))
        save.disabled = false
      } catch (error) {
        preview.textContent = (error as Error).message
        save.disabled = true
      }
    }
    rows.oninput = kind.onchange = update
    const finish = () => { form.hidden = true; live.hidden = cards.hidden = add.hidden = picker.hidden = false; form.replaceChildren() }
    const fields = el('div', 'chart-fields', crew, kind, title, unit, tip, rows, note)
    form.replaceChildren(fields, preview, el('div', 'chart-actions', button(tr('Отмена'), 'quiet', finish), save))
    form.onsubmit = async event => {
      event.preventDefault()
      if (save.disabled) return
      save.disabled = true
      warning.textContent = ''
      try {
        const { chart } = await api('/api/charts', 'POST', { id: item?.id, updatedAt: item?.updatedAt, crew: crew.value, title: title.value,
          kind: kind.value, rows: parseRows(kind.value as Kind, rows.value), note: note.value, unit: unit.value })
        if (!chart) throw new Error(tr('Служба не поддерживает сохранение диаграмм'))
        version++
        data = [chart, ...data.filter(c => c.id !== chart.id)]
        if (picker.value) picker.value = chart.crew
        finish()
        draw()
      } catch (e) { message(e) } finally { save.disabled = false }
    }
    form.hidden = false
    live.hidden = cards.hidden = picker.hidden = add.hidden = true
    body.scrollTop = 0
    title.focus()
    update()
  }

  let pending = false, again = false
  async function refresh() {
    if (!box.open) return
    draw()
    if (pending) { again = true; return }
    const turn = ++version
    pending = true
    try {
      const { charts } = await api('/api/charts')
      if (turn !== version || !box.open) return
      data = charts ?? []
      if (form.hidden) warning.textContent = ''
      draw()
    } catch (e) { if (turn === version) message(e) }
    finally {
      pending = false
      if (again) { again = false; void refresh() }
    }
  }
  box.addEventListener('keydown', e => e.stopPropagation())
  return { show() { if (!box.open) box.showModal(); void refresh() }, refresh }
}
