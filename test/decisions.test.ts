import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GoalView } from '../src/goal.ts'
import type { Graph, GraphCrew, GraphMember, GraphSource, Helper } from '../src/types.ts'
import { local, type Machine } from '../web/peers.ts'
import { HOUR, MINUTE, SIGN, SILENT, asked, broken, heard, lost, matches, merge, ordered, prune, reasons, signals, split, stalled, type Kind, type Signal } from '../web/decisions.ts'

// The rules of the decision column, checked without a page: what the owner is to see, in what order, and where a line leads.

const NOW = 1_700_000_000_000
const here = local
const there: Machine = { id: 'peer-1', name: 'Сервер', port: 4142 }

function member(over: Partial<GraphMember> & { id: string }): GraphMember {
  return { role: 'lead', title: 'Ведущий', duty: '', state: 'working', ...over } as GraphMember
}
function crew(over: Partial<GraphCrew> & { id: string }): GraphCrew {
  return { name: 'Магазин', project: 'shop', duty: '', exclude: [], agents: [], state: 'working', queued: 0, recent: [], inbox: [], members: [], edges: [], ...over } as GraphCrew
}
function graph(over: Partial<Graph> = {}): Graph {
  return { v: 1, at: NOW, crews: [], links: [], resources: [], spare: { ais: [], relays: [] }, exclude: [], attention: [], ...over } as Graph
}
function source(over: Partial<GraphSource> & { id: string, state: GraphSource['state'] }): GraphSource {
  return { crew: 'shop', type: 'jira', who: 'lead', name: 'Jira', seeks: 'билеты', how: 'каждый час', words: 'ищет билеты', today: 0, perDay: 3, ...over } as GraphSource
}
function goal(over: Partial<GoalView> & { id: string, text: string }): GoalView {
  return { crews: ['shop'], phase: 'accept', state: 'stopped', line: 'ждёт вас', parts: [], at: NOW - 2 * 60 * MINUTE, ...over } as GoalView
}
const kindOf = (rows: Signal[]): Kind[] => rows.map(row => row.kind)

test('a question of another machine keeps that machine and leads to that very work', () => {
  const rows = signals([{
    machine: there,
    graph: graph({ crews: [crew({ id: 'shop', inbox: [{ id: 'q1', title: 'Прайс', state: 'stopped', at: NOW - 40 * MINUTE, asks: 'answer', note: 'Где брать цены?' }] })] }),
  }], NOW)
  assert.equal(rows.length, 1)
  const [row] = rows
  assert.deepEqual([row!.kind, row!.text, row!.do], ['ask', 'Где брать цены?', 'Ответить'])
  assert.deepEqual([row!.where, row!.host], ['Магазин', 'Сервер'])
  assert.equal(row!.target, 'inbox:q1', 'the line leads to the work, not to a list of works')
  assert.equal(row!.wait, 'ждёт 40 мин')
})

test('questions go first, then the acceptance, then failures; the longest waiting goes in front', () => {
  const rows = ordered([
    { id: 'd', job: 'd', kind: 'stall', text: 'd', where: 'Молчит', machine: here, host: 'Здесь', do: 'Посмотреть', target: 'x/1', wait: '', at: NOW - 90 * MINUTE, other: '', more: 0 },
    { id: 'a', job: 'a', kind: 'ask', text: 'a', where: 'А', machine: here, host: 'Здесь', do: 'Ответить', target: 'inbox:a', wait: '', at: NOW - MINUTE, other: '', more: 0 },
    { id: 'b', job: 'b', kind: 'accept', text: 'b', where: 'Б', machine: here, host: 'Здесь', do: 'Проверить', target: 'inbox:b', wait: '', at: NOW - 2 * MINUTE, other: '', more: 0 },
    { id: 'c', job: 'c', kind: 'fail', text: 'c', where: 'В', machine: here, host: 'Здесь', do: 'Разобрать', target: 'x', wait: '', at: NOW - 3 * MINUTE, other: '', more: 0 },
    { id: 'e', job: 'e', kind: 'ask', text: 'e', where: 'Д', machine: here, host: 'Здесь', do: 'Ответить', target: 'inbox:e', wait: '', at: NOW - 30 * MINUTE, other: '', more: 0 },
  ])
  assert.deepEqual(kindOf(rows), ['ask', 'ask', 'accept', 'fail', 'stall'])
  assert.deepEqual(rows.map(row => row.id), ['e', 'a', 'b', 'c', 'd'], 'what has waited longest is not to be forgotten at the end')
})

test('one work says one line: the strongest reason stands in front, the rest goes behind it', () => {
  const rows = signals([{
    machine: here,
    graph: graph({
      crews: [crew({
        id: 'shop', task: { id: 'job-1', title: 'Выгрузка клиентов', state: 'stopped', step: '1 из 2', startedAt: NOW - 3 * HOUR },
        inbox: [{ id: 'job-1', title: 'Выгрузка клиентов', state: 'stopped', at: NOW - 20 * MINUTE }],
        members: [member({ id: 'builder', role: 'builder', task: 'job-1', signalAt: NOW - 9 * MINUTE })],
      })],
      sources: [source({ id: 'jira', state: 'error', note: 'Jira не отвечает' })],
    }),
  }], NOW)
  assert.deepEqual(kindOf(rows), ['accept', 'source'])
  const [job] = rows
  assert.equal(job!.more, 1, 'the silence of the agent is told inside the same line')
  assert.equal(job!.other, SIGN.stall)
  assert.equal(job!.text, 'Выгрузка клиентов', 'the kind of the line is said in front of it already')
  assert.equal(job!.wait, 'ждёт 20 мин')
})

test('two machines with a crew of the same name are two lines', () => {
  const one = crew({ id: 'shop', inbox: [{ id: 'q', title: 'Отчёт', state: 'stopped', at: NOW - MINUTE, asks: 'answer', note: 'Куда слать?' }] })
  const rows = signals([{ machine: here, graph: graph({ crews: [one] }) }, { machine: there, graph: graph({ crews: [one] }) }], NOW)
  assert.equal(rows.length, 2)
  assert.equal(new Set(rows.map(row => row.id)).size, 2)
  assert.deepEqual(rows.map(row => row.host), ['Здесь', 'Сервер'])
})

test('a new event of the same work shows again, what was pushed aside stays hidden', () => {
  const asking = (note: string) => [{ machine: here, graph: graph({ crews: [crew({ id: 'shop', inbox: [{ id: 'q', title: 'Отчёт', state: 'stopped', at: NOW - 10 * MINUTE, asks: 'answer', note }] })] }) }]
  const [first] = signals(asking('Где шаблон?'), NOW)
  const until = { [first!.id]: NOW + HOUR }
  assert.deepEqual(split(reasons(asking('Где шаблон?'), NOW), until, NOW).live, [], 'the same question waits in the pocket')
  const askedAgain = signals(asking('А где данные?'), NOW)
  assert.equal(askedAgain.length, 1)
  assert.notEqual(askedAgain[0]!.id, first!.id, 'a new question of the same work is a new event')
  assert.equal(askedAgain[0]!.job, first!.job, 'and it is still the same work')
  assert.deepEqual(split(askedAgain, until, NOW).live.map(row => row.text), ['А где данные?'])
})

test('what was put aside for an hour comes back by itself, and "вернуть" brings it at once', () => {
  const rows = signals([{ machine: there, graph: graph({ sources: [source({ id: 'jira', state: 'late', note: 'прошлая задача ждёт вас' })] }) }], NOW)
  const [row] = rows
  const until = { [row!.id]: NOW + HOUR }
  assert.equal(split(rows, until, NOW).held.length, 1)
  assert.equal(split(rows, until, NOW + HOUR + 1).live.length, 1, 'an hour has passed and the line is back')
  assert.deepEqual(prune(until, NOW + HOUR + 1), {}, 'what has waited its hour is forgotten, not to grow over the tab')
  assert.equal(split(rows, {}, NOW).live.length, 1, '"вернуть" simply takes the line out of the pocket')
})

test('an agent is called silent only when it has given no sign of life for a long time', () => {
  const working = (over: Partial<GraphMember>): GraphMember => member({ id: 'builder', role: 'builder', task: 'job-1', since: NOW - 30 * MINUTE, ...over })
  const helper = (voice: Helper['voice']): Helper[] => [{ id: 'h1', name: 'Разбор', state: 'working', since: NOW - MINUTE, voice }]
  const of = (over: Partial<GraphMember>) => stalled(here, graph({ crews: [crew({ id: 'shop', members: [working(over)] })] }), NOW)
  assert.deepEqual(kindOf(of({ signalAt: NOW - SILENT - MINUTE })), ['stall'])
  assert.deepEqual(of({ signalAt: NOW - MINUTE }), [], 'he is just thinking')
  assert.deepEqual(of({ signalAt: NOW - SILENT - MINUTE, voice: { kind: 'does', text: 'правит файлы', at: NOW - MINUTE } }), [], 'his own words are a sign of life')
  assert.deepEqual(of({ signalAt: NOW - SILENT - MINUTE, helpers: helper({ kind: 'does', text: 'читает', at: NOW - MINUTE }) }), [], 'what a helper says counts too')
  assert.equal(heard(working({ signalAt: NOW - SILENT, voice: { kind: 'says', at: NOW - 2 * MINUTE }, helpers: helper({ kind: 'does', at: NOW - 3 * MINUTE }) })), NOW - MINUTE, 'the newest of them all')
  assert.deepEqual(of({ state: 'idle', signalAt: NOW - 4 * HOUR }), [], 'one who rests cannot hang')
  assert.deepEqual(of({ role: 'check', state: 'checking', signalAt: NOW - 4 * HOUR }), [], 'the check is baton\'s own command')
  assert.equal(of({ signalAt: NOW - SILENT - MINUTE })[0]!.target, 'shop/builder')
  assert.equal(of({ signalAt: NOW - SILENT - MINUTE })[0]!.wait, 'молчит 6 мин')
})

test('sources that stopped bringing work are told apart from the works themselves', () => {
  const rows = broken(there, graph({ sources: [
    source({ id: 'ok', state: 'on' }),
    source({ id: 'jira', state: 'error', note: 'Jira не пускает', lastAt: NOW - 25 * MINUTE }),
    source({ id: 'walk', state: 'late', nextAt: NOW + 10 * MINUTE }),
  ] }), NOW)
  assert.deepEqual(kindOf(rows), ['source', 'source'])
  assert.deepEqual(rows.map(row => row.target), ['shop/source:jira', 'shop/source:walk'], 'the line leads to that source')
  assert.deepEqual(rows.map(row => row.text), ['Jira не пускает', 'ищет билеты'])
  assert.equal(rows[0]!.do, 'Разобрать')
  assert.equal(rows[1]!.do, 'Посмотреть', 'one has broken, the other has only missed its turn')
})

test('a machine that does not answer gives one line and leads to the machine itself', () => {
  const rows = signals([{ machine: there, error: 'Нет связи', errorAt: NOW - 4 * MINUTE }], NOW)
  assert.deepEqual(kindOf(rows), ['offline'])
  const [row] = rows
  assert.deepEqual([row!.where, row!.do, row!.target], ['Сервер', 'Открыть машину', ''])
  assert.match(row!.text, /машина не отвечает/)
  assert.equal(row!.wait, 'пропал 4 мин назад')
  assert.deepEqual(lost(there, undefined, undefined, NOW), [], 'a machine that was simply not read yet says nothing')
  assert.deepEqual(signals([{ machine: there, graph: graph({}) }], NOW), [], 'a machine that answers is not a failure')
})

test('filters keep only what the owner asked for', () => {
  const kinds: Kind[] = ['ask', 'accept', 'fail', 'source', 'stall', 'offline']
  const by = (filter: 'me' | 'fail' | 'stall') => kinds.filter(kind => matches(kind, filter))
  assert.deepEqual(by('me'), ['ask', 'accept'])
  assert.deepEqual(by('fail'), ['fail', 'source', 'offline'])
  assert.deepEqual(by('stall'), ['stall'])
  assert.ok(kinds.every(kind => matches(kind, 'all')))
})

test('a common goal waits for its owner like a work of one crew does', () => {
  const rows = asked(here, graph({
    crews: [crew({ id: 'shop' })],
    goals: [goal({ id: 'g1', text: 'Вывести прайс', at: NOW - 3 * HOUR })],
    attention: [{ text: 'Ждёт приёмки: Вывести прайс', action: 'accept', goal: 'g1' }],
  }), NOW)
  assert.deepEqual(kindOf(rows), ['accept'])
  assert.deepEqual([rows[0]!.where, rows[0]!.target, rows[0]!.text], ['Общее дело', 'goal:g1', 'Вывести прайс'])
  assert.equal(rows[0]!.wait, 'ждёт 3 ч')
  assert.deepEqual(merge(rows).map(row => row.job), [here.id + '|goal:g1'])
})
