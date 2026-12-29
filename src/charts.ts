import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfig } from './config.ts'
import { paths } from './paths.ts'
import { policyOf } from './policy.ts'
import { clean } from './secrets.ts'
import type { Task } from './types.ts'

export function chartRequested(root: Task, step: Task) {
  return root.crew && !root.ticket && (step.step === 'build' || step.step === 'fix') &&
    /(?:нарису|постро|состав|покаж|визуализир|сдела|опублику|добав)[^.!?\n]{0,80}(?:диаграмм|график(?!\s+работы)|схем)/i.test(root.prompt)
}

export const chartHint = '\nЕсли в твою часть входит диаграмма для владельца, опубликуй её в Baton. Используй только проверенные данные. Перед BATON: DONE напиши отдельную строку без разметки BATON: CHART {"kind":"bar","title":"Название","rows":[{"label":"Подпись","value":1}]}. Для line тоже числа, до 40 строк. Для flow до 16 блоков {"label":"Имя","to":["Имя другого блока"]}. Не копируй пример.'

// Only an explicit final directive, outside a fenced example. The sender cannot choose a project or replace a chart.
export function publishChart(crew: string, said: string) {
  const lines = said.trimEnd().split(/\r?\n/)
  const match = /^BATON: CHART (\{.*\})\s*$/.exec(lines.at(-2) ?? '')
  if (!match || lines.at(-1)?.trim() !== 'BATON: DONE' || lines.filter(l => /^\s*(?:```|~~~)/.test(l)).length % 2) return
  let chart
  try { chart = JSON.parse(match[1]) } catch { throw new ChartError('В строке BATON: CHART нужен корректный JSON') }
  const { kind, title, rows, unit, note } = chart
  return saveChart({ crew, kind, title, rows, unit, note })
}

export interface ChartRow { label: string, value?: number, to?: string[] }
export interface Chart {
  id: string
  crew: string
  title: string
  kind: 'bar' | 'line' | 'flow'
  rows: ChartRow[]
  note?: string
  unit?: string
  updatedAt: number
}

export class ChartError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

const file = () => join(paths().data, 'charts.json')
// Crew ids can be reused after a removal. Never show a previous project's charts to its successor.
type Saved = Chart & { project: string }
const publicChart = ({ project, ...chart }: Saved): Chart => chart

function read(): Saved[] {
  try {
    const data = JSON.parse(readFileSync(file(), 'utf8'))
    if (Array.isArray(data) && data.every(c => c && typeof c.id === 'string' && Array.isArray(c.rows))) return data
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
  }
  throw new ChartError('Не удалось прочитать сохранённые диаграммы', 500)
}

function write(charts: Saved[]): void {
  const temp = file() + '.' + randomUUID()
  const data = JSON.stringify(charts)
  if (charts.length > 200 || Buffer.byteLength(data) > 2_000_000) throw new ChartError('Нет места для новой диаграммы. Удалите ненужные.', 409)
  try {
    mkdirSync(paths().data, { recursive: true, mode: 0o700 })
    writeFileSync(temp, data, { mode: 0o600, flag: 'wx' })
    renameSync(temp, file())
  } catch {
    try { unlinkSync(temp) } catch { /* no temporary file */ }
    throw new ChartError('Не удалось сохранить диаграммы', 500)
  }
}

function projectFor(crew: unknown): string {
  const config = getConfig()
  if (typeof crew !== 'string' || !Object.hasOwn(config.crews, crew)) throw new ChartError('Такой команды нет', 404)
  if (policyOf(config, { crew }).work?.closed) throw new ChartError('Проект закрыт', 423)
  return config.crews[crew].project
}

export function listCharts(crew?: string): Chart[] {
  const config = getConfig()
  const allowed = new Map<string, string>()
  if (crew !== undefined) allowed.set(crew, projectFor(crew))
  else for (const [id, c] of Object.entries(config.crews)) {
    if (!policyOf(config, { crew: id }).work?.closed) allowed.set(id, c.project)
  }
  return read().filter(c => allowed.has(c.crew) && allowed.get(c.crew) === c.project).map(publicChart)
}

function words(raw: unknown, limit: number, name: string): string {
  const value = clean(raw).replace(/\s+/g, ' ')
  if (!value || value.length > limit) throw new ChartError(`Поле «${name}» должно содержать от 1 до ${limit} символов`)
  return value
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

function rowsOf(input: unknown, flow: boolean): ChartRow[] {
  const limit = flow ? 16 : 40
  if (!Array.isArray(input) || !input.length || input.length > limit) throw new ChartError(`Нужно от 1 до ${limit} строк`)
  const labels = new Set<string>()
  const rows = input.map((row): ChartRow => {
    if (!isObject(row)) throw new ChartError('У строки должна быть подпись')
    const label = words(row.label, flow ? 44 : 80, 'Подпись')
    if (!flow) {
      if (typeof row.value !== 'number' || !Number.isFinite(row.value) || Math.abs(row.value) > 1e15) throw new ChartError('Для каждой подписи нужно число до 10¹⁵ по модулю')
      return { label, value: row.value }
    }
    if (labels.has(label)) throw new ChartError('У каждого блока должно быть своё имя')
    labels.add(label)
    const to = row.to ?? []
    if (!Array.isArray(to) || to.length > 15) throw new ChartError('Укажите до 15 связей на блок')
    return { label, to: [...new Set(to.map(v => words(v, 44, 'Связь')))] }
  })
  for (const row of rows) for (const target of row.to ?? []) {
    if (!labels.has(target) || target === row.label) throw new ChartError('Каждая стрелка должна вести к другому блоку из списка')
  }
  return rows
}

export function saveChart(input: unknown): Chart {
  if (!isObject(input) || typeof input.crew !== 'string') throw new ChartError('Выберите команду')
  const { crew, kind, id } = input, project = projectFor(crew)
  if (kind !== 'bar' && kind !== 'line' && kind !== 'flow') throw new ChartError('Выберите вид диаграммы')
  const charts = read()
  const old = charts.find(c => c.id === id && c.crew === crew && c.project === project)
  if (id !== undefined && !old) throw new ChartError('У этой команды нет такой диаграммы', 404)
  if (input.updatedAt !== undefined && old?.updatedAt !== input.updatedAt) throw new ChartError('Диаграмма уже изменилась. Скопируйте свои правки и откройте её заново.', 409)
  const chart: Saved = {
    project, crew, id: old?.id ?? randomUUID(), kind, updatedAt: Math.max(Date.now(), (old?.updatedAt ?? 0) + 1),
    title: words(input.title, 120, 'Название'), rows: rowsOf(input.rows, kind === 'flow'),
    ...(Boolean(input.note) && { note: words(input.note, 500, 'Пояснение') }),
    ...(Boolean(input.unit) && kind !== 'flow' && { unit: words(input.unit, 24, 'Единица измерения') }),
  }
  write([chart, ...charts.filter(c => c !== old)])
  return publicChart(chart)
}

export function removeChart(id: string): void {
  const charts = read(), chart = charts.find(c => c.id === id)
  if (!chart || projectFor(chart.crew) !== chart.project) throw new ChartError('Диаграмма не найдена', 404)
  write(charts.filter(c => c.id !== id))
}
