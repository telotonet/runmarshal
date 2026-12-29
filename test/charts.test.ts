import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { getConfig } from '../src/config.ts'
import { ChartError, listCharts, removeChart, saveChart } from '../src/charts.ts'

const home = process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-charts-'))
process.env.HOME = join(home, 'home')
mkdirSync(process.env.HOME)
const open = join(home, 'work', 'sales')
const closed = join(home, 'work', 'risk')
mkdirSync(open, { recursive: true })
mkdirSync(closed, { recursive: true })
writeFileSync(join(home, 'config.json'), JSON.stringify({ providers: {}, agents: {}, teams: {},
  crews: { sales: { name: 'Продажи', project: open }, ops: { name: 'Сборки', project: open }, risk: { name: 'Риск', project: closed } },
  projects: { [closed]: { work: true } } }))
getConfig()

type Patch = Record<string, unknown>
const bar = (title: string, patch: Patch = {}) =>
  saveChart({ crew: 'sales', title, kind: 'bar', rows: [{ label: 'mai', value: 3 }], ...patch })
const flow = (patch: Patch = {}) =>
  saveChart({ crew: 'sales', title: 'Поток', kind: 'flow', rows: [{ label: 'a', to: ['b'] }, { label: 'b' }], ...patch })
const failWith = (status: number, run: () => unknown) => assert.throws(run, (err: any) => {
  assert.ok(err instanceof ChartError, `ожидался ChartError, получен ${err}`)
  assert.equal(err.status, status)
  return true
})

test('после сохранения диаграмма возвращается списком своей команды', () => {
  const saved = bar('Топливные', { unit: 'л', note: 'по дням' })
  assert.ok(saved.id && typeof saved.updatedAt === 'number')
  assert.deepEqual(listCharts('sales'), [saved])
  failWith(423, () => listCharts('risk'))
})

test('ключ sk- из заметки не сохраняется', () => {
  const saved = bar('Токен', { note: 'ключ sk-SECRET123456abcdef' })
  assert.ok(!saved.note?.includes('SECRET123456abcdef'))
  assert.ok(!JSON.stringify(listCharts()).includes('SECRET123456abcdef'))
})

test('диаграмму чужой crew нельзя перезаписать', () => {
  const mine = bar('Моя')
  failWith(404, () => saveChart({ crew: 'ops', id: mine.id, title: 'Чужая', kind: 'bar', rows: [{ label: 'x', value: 1 }] }))
  assert.equal(listCharts('sales').find(c => c.id === mine.id)!.title, 'Моя')
})

test('в закрытый рабочий проект нельзя писать', () => {
  failWith(423, () => saveChart({ crew: 'risk', title: 'Риски', kind: 'flow', rows: [{ label: 'a' }] }))
  failWith(423, () => listCharts('risk'))
})

test('устаревший updatedAt даёт 409, свежий позволяет обновить', () => {
  const first = bar('Обновляемая')
  failWith(409, () => bar('Перехлест', { id: first.id, updatedAt: first.updatedAt - 1000 }))
  const second = bar('Перехлест', { id: first.id, updatedAt: first.updatedAt })
  assert.equal(second.title, 'Перехлест')
  assert.ok(second.updatedAt > first.updatedAt)
})

test('Infinity и превышение лимитов строк и блоков отклоняются', () => {
  failWith(400, () => bar('Бесконечность', { rows: [{ label: 'a', value: Infinity }] }))
  failWith(400, () => bar('Сорок одна', { rows: Array.from({ length: 41 }, (_, i) => ({ label: `r${i}`, value: i })) }))
  failWith(400, () => flow({ rows: Array.from({ length: 17 }, (_, i) => ({ label: `n${i}` })) }))
  flow({ title: 'Ровно шестнадцать', rows: Array.from({ length: 16 }, (_, i) => ({ label: `m${i}` })) })
})

test('в flow нельзя ссылаться на несуществующий узел и повторять имена', () => {
  failWith(400, () => flow({ rows: [{ label: 'a', to: ['призрак'] }] }))
  failWith(400, () => flow({ rows: [{ label: 'двойник' }, { label: 'двойник' }] }))
  const ok = flow({ title: 'Рабочий поток', rows: [{ label: 'a', to: ['b', 'c'] }, { label: 'b' }, { label: 'c', to: ['a'] }] })
  assert.ok(listCharts().some(c => c.id === ok.id))
})

test('после удаления диаграммы нет, повторное удаление даёт 404', () => {
  const one = bar('На удаление')
  removeChart(one.id)
  assert.ok(!listCharts().some(c => c.id === one.id))
  failWith(404, () => removeChart(one.id))
})
