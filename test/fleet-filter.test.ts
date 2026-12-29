import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GraphCrew, GraphMember, Helper } from '../src/types.ts'
import { crewRank, matchesCrew } from '../web/fleet-filter.ts'

const helper = (over: Partial<Helper> = {}): Helper => ({ id: 'h1', name: 'Помощник', state: 'working', since: 1, ...over })
const member = (over: Partial<GraphMember> = {}): GraphMember => ({ id: 'lead', role: 'lead', title: 'Ведущий', duty: 'Ведёт', state: 'idle', ...over })
const task = (over: Partial<NonNullable<GraphCrew['task']>> = {}): NonNullable<GraphCrew['task']> =>
  ({ id: 't1', title: 'Починить корзину', state: 'running', step: 'build', startedAt: 1, ...over })
const waiting: GraphCrew['inbox'][number] = { id: 't9', title: 'Ждёт ответа', state: 'waiting', at: 1 }
const crew = (over: Partial<GraphCrew> = {}): GraphCrew => ({
  id: 'c1', name: 'Сайт', project: '/w/site', duty: 'Делает сайт', exclude: [], agents: [], state: 'idle',
  queued: 0, recent: [], inbox: [], members: [], edges: [], ...over,
})

test('all shows every crew whatever it is doing', () => {
  for (const state of ['idle', 'done', 'working', 'you', 'failed', 'next'] as const)
    assert.ok(matchesCrew(crew({ state }), 'all', '', 'mac'), state)
})

test('owner is the crew that waits for him', () => {
  const byYou = crew({ state: 'you' })
  const byAnswer = crew({ state: 'waiting', task: task({ waitsAnswer: true }) })
  const byInbox = crew({ inbox: [waiting] })
  for (const c of [byYou, byAnswer, byInbox]) {
    assert.ok(matchesCrew(c, 'owner', '', 'mac'))
    assert.equal(crewRank(c), 0)
  }
  const mixed = crew({ state: 'failed', inbox: [waiting], queued: 1 })
  for (const filter of ['owner', 'active', 'failed'] as const) assert.ok(matchesCrew(mixed, filter, '', 'mac'))
  assert.equal(crewRank(mixed), 0)
})

test('active is work, a queue, a member, a helper', () => {
  for (const state of ['working', 'checking', 'waiting'] as const) assert.ok(matchesCrew(crew({ state }), 'active', '', 'mac'), state)
  assert.ok(matchesCrew(crew({ queued: 2 }), 'active', '', 'mac'), 'a queue')
  assert.ok(matchesCrew(crew({ members: [member({ state: 'checking' })] }), 'active', '', 'mac'), 'a member')
  for (const state of ['working', 'waiting'] as const)
    assert.ok(matchesCrew(crew({ members: [member({ helpers: [helper({ state })] })] }), 'active', '', 'mac'), `a helper ${state}`)
  for (const state of ['done', 'failed', 'lost'] as const)
    assert.ok(!matchesCrew(crew({ members: [member({ helpers: [helper({ state })] })] }), 'active', '', 'mac'), `a helper ${state} says nothing`)
})

test('failed is the crew, a member, a helper', () => {
  assert.ok(matchesCrew(crew({ state: 'failed' }), 'failed', '', 'mac'))
  assert.ok(matchesCrew(crew({ members: [member({ state: 'failed' })] }), 'failed', '', 'mac'), 'a member')
  assert.ok(matchesCrew(crew({ members: [member({ helpers: [helper({ state: 'failed' })] })] }), 'failed', '', 'mac'), 'a helper')
  assert.ok(matchesCrew(crew({ members: [member({ helpers: [helper({ state: 'lost' })] })] }), 'failed', '', 'mac'), 'a helper left without a leg')
  assert.ok(matchesCrew(crew({ state: 'working', members: [member({ state: 'failed' })] }), 'failed', '', 'mac'), 'failed stands above active')
  assert.ok(!matchesCrew(crew({ state: 'working', members: [member({ helpers: [helper({ state: 'done' })] })] }), 'failed', '', 'mac'))
})

test('a crew at rest goes to the end of the list', () => {
  for (const state of ['idle', 'done', 'next'] as const) {
    assert.equal(crewRank(crew({ state })), 3, state)
    for (const filter of ['owner', 'active', 'failed'] as const) assert.ok(!matchesCrew(crew({ state }), filter, '', 'mac'), `${state} ${filter}`)
  }
})

test('the rank is owner, failed, active, and everyone else after', () =>
  assert.deepEqual([crew({ state: 'failed', inbox: [waiting] }), crew({ state: 'failed' }), crew({ queued: 1 }), crew()].map(crewRank), [0, 1, 2, 3]))

test('the query is looked for in everything but voice, and asks for all the words', () => {
  const rich = crew({
    state: 'working', task: task(),
    members: [member({ state: 'working', agent: 'Claude', model: 'opus', doing: 'правит catalog',
      voice: { kind: 'says', text: 'сказал кофе', at: 1 },
      helpers: [helper({ name: 'Ищун', voice: { kind: 'does', text: 'ищет шеф', at: 1 } })] })],
  })
  for (const words of ['mac-mini', 'Сайт', '/w/site', 'корзин', 'Ведущий', 'lead', 'claude', 'opus', 'catalog', 'Ищун'])
    assert.ok(matchesCrew(rich, 'all', words, 'mac-mini'), words)
  assert.ok(!matchesCrew(rich, 'all', 'кофе', 'mac-mini'), 'the voice of a member is not searched')
  assert.ok(!matchesCrew(rich, 'all', 'шеф', 'mac-mini'), 'nor the voice of a helper')
  assert.ok(matchesCrew(rich, 'all', 'opus правит', 'mac-mini'), 'all the words together')
  assert.ok(!matchesCrew(rich, 'all', 'opus кофе', 'mac-mini'), 'one word missing and the crew is gone')
  assert.ok(!matchesCrew(rich, 'active', 'нет', 'mac-mini'), 'the query works under any filter')
  for (const empty of ['', '   ', '\t\n']) assert.ok(matchesCrew(rich, 'all', empty, 'mac-mini'), 'an empty query fits all')
})

test('the search does not care about case or about ё', () => {
  assert.ok(matchesCrew(crew({ name: 'Ещё одна' }), 'all', 'еще ОдНА', 'mac'))
  assert.ok(matchesCrew(crew({ project: '/w/ёлка' }), 'all', 'Елка', 'mac'))
})

test('the query does not touch the data', () => {
  const rich = crew({ state: 'failed', queued: 1, inbox: [waiting], members: [member({ state: 'working', helpers: [helper()] })] })
  const before = structuredClone(rich)
  for (const filter of ['all', 'owner', 'active', 'failed'] as const) matchesCrew(rich, filter, 'ещё нет', 'mac')
  crewRank(rich)
  assert.deepEqual(rich, before)
})
