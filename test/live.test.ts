import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import type { ServedEvent } from '../src/gateway/engine.ts'
import { Live } from '../src/live.ts'
import { openStore } from '../src/store.ts'
import type { AgentEvent, LiveNode, Session } from '../src/types.ts'

function scene(t: TestContext, gateway = false) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const store = openStore(':memory:'), live = new Live(store)
  store.createTask({ id: 's', title: '', dir: '/x', project: '/x', prompt: '', team: '', state: 'running', createdAt: 1, updatedAt: 1 })
  const begin = () => {
    const leg = store.startLeg({ task: 's', agent: 'opus', startedAt: 1 })
    live.begin('s', leg, gateway)
    return leg
  }
  const told: LiveNode[][] = []
  live.on('live', nodes => told.push(nodes))
  return {
    store, live, told, begin, leg: begin(),
    hear: (...events: AgentEvent[]) => { for (const event of events) live.hear('s', event) },
    tap: (session: Session, ...events: (ServedEvent | { type: 'open' | 'close' })[]) => { for (const event of events) live.tap('s', session, event) },
    pass: (ms: number) => t.mock.timers.tick(ms),
    voice: () => live.of('s')!.voice,
    helper: (id = 'h') => live.of('s')!.helpers.find(helper => helper.id === id)!,
    trace: () => store.talk(['s'], 100).map(({ kind, text }) => `${kind}: ${text}`),
  }
}
const helper = (id: string, patch: Extract<AgentEvent, { type: 'helper' }>['patch']): AgentEvent => ({ type: 'helper', id, patch })

test('what the agent thinks, says and does is told in plain words, one at a time', t => {
  const s = scene(t)
  assert.deepEqual(s.live.of('s'), { helpers: [] })
  s.hear({ type: 'thought', text: '' })
  assert.deepEqual(s.voice(), { kind: 'thinks', at: 1_000_000 }, 'it thinks, but does not say what about')
  s.hear({ type: 'thought', text: '**План**\n\nСкидка должна считаться до доставки' })
  assert.equal(s.voice()!.text, 'Скидка должна считаться до доставки')
  s.hear({ type: 'thought', text: '' })
  assert.equal(s.voice()!.text, 'Скидка должна считаться до доставки', 'silence does not wipe the last thought')
  s.hear({ type: 'text', text: 'Меняю порядок.\nBATON: DONE' })
  assert.deepEqual([s.voice()!.kind, s.voice()!.text], ['says', 'Меняю порядок.'])
  s.hear({ type: 'tool', name: 'Edit', summary: 'src/cart.ts' })
  assert.deepEqual([s.voice()!.kind, s.voice()!.text], ['does', 'правит cart.ts'])
  for (const [count, text] of [[1, 'ждёт помощника'], [2, 'ждёт двоих помощников'], [7, 'ждёт 7 помощников']] as const) {
    s.hear({ type: 'waits', on: 'helpers', count })
    assert.deepEqual([s.voice()!.kind, s.voice()!.text], ['waits', text])
  }
  assert.deepEqual(s.trace(), ['thinks: **План**\n\nСкидка должна считаться до доставки'], 'words and deeds of the agent itself are in the journal')
  s.live.hear('stranger', { type: 'thought', text: 'x' })
  assert.equal(s.live.of('stranger'), undefined)
})

test('the page is told not more often than every 400 ms, only what has changed, and whole', t => {
  const s = scene(t)
  s.hear({ type: 'tool', name: 'Read', summary: 'a.ts' })
  s.pass(0)
  assert.deepEqual(s.told, [[{ step: 's', voice: { kind: 'does', text: 'читает a.ts', at: 1_000_000 } }]])
  for (let i = 0; i < 10; i++) {
    s.hear({ type: 'spent', spent: { tokens: i, about: true } })
    s.pass(39)
  }
  assert.equal(s.told.length, 1)
  s.pass(10)
  assert.deepEqual(s.told[1], [{ step: 's', voice: { kind: 'does', text: 'читает a.ts', at: 1_000_000 }, spent: { tokens: 9, about: true } }])
  s.hear({ type: 'spent', spent: { tokens: 9, about: true } })
  s.pass(1000)
  assert.equal(s.told.length, 2, 'the same once more is no news')
  s.live.end('s')
  s.pass(1000)
  assert.deepEqual(s.told[2], [{ step: 's', spent: { tokens: 9, about: true } }], 'who does not work says nothing')
})

test('a helper has a life of its own, and it outlives the run in the database', t => {
  const s = scene(t)
  s.hear(helper('h', { name: 'Поиск мест', asked: 'найди сумму', state: 'working' }))
  assert.equal(s.voice()!.text, 'зовёт помощника')
  s.hear({ type: 'thought', text: 'где же она', helper: 'h' })
  assert.deepEqual([s.helper().voice!.kind, s.helper().voice!.text, s.voice()!.text], ['thinks', 'где же она', 'зовёт помощника'])
  s.hear({ type: 'tool', name: 'Bash', summary: 'npm test', helper: 'h' }, { type: 'text', text: 'Сумма в cart.ts', helper: 'h' })
  s.hear({ type: 'spent', spent: { tokens: 30 }, helper: 'h' }, { type: 'spent', spent: { tokens: 100, about: true } })
  assert.deepEqual(s.live.of('s')!.spent, { tokens: 130, about: true }, 'the helpers are in the number of the agent')
  s.pass(5)
  s.hear(helper('h', { state: 'done' }))
  const done = { id: 'h', name: 'Поиск мест', asked: 'найди сумму', state: 'done', since: 1_000_000, ended: 1_000_005, result: 'Сумма в cart.ts', spent: { tokens: 30 } }
  assert.deepEqual(s.helper(), done, 'its last words are its answer')
  s.pass(5)
  s.hear(helper('h', { state: 'failed' }))
  assert.deepEqual(s.helper(), done, 'finished once is finished')
  assert.deepEqual(s.store.helpers('s'), [done])
  assert.deepEqual(s.trace(), ['thinks: где же она', 'does: Bash: npm test', 'says: Сумма в cart.ts'])
  assert.deepEqual(s.store.journal('s'), [], 'the next agent will not read it')

  s.hear(helper('h', { state: 'working' }))
  assert.deepEqual([s.helper().state, s.helper().ended, s.helper().result], ['working', undefined, undefined], 'called once more')
  s.hear({ type: 'text', text: 'и я', helper: 'unknown' })
  assert.equal(s.helper('unknown').name, 'Помощник')
  s.live.end('s')
  assert.deepEqual(s.store.helpers('s').map(({ state, ended }) => [state, ended]), [['lost', 1_000_010], ['lost', 1_000_010]])
  assert.equal(s.live.of('s'), undefined)
})

test('texts are cut, and of a long thought the end is shown', t => {
  const s = scene(t)
  s.hear(helper('h', { name: 'и'.repeat(100), asked: 'п'.repeat(3000), state: 'done', result: 'р'.repeat(3000) }))
  assert.deepEqual([s.helper().name.length, s.helper().asked!.length, s.helper().result!.length], [60, 2000, 2000])
  s.hear({ type: 'thought', text: `${'слово '.repeat(60)}. Теперь меняю корзину` })
  assert.ok(s.voice()!.text!.length <= 160 && s.voice()!.text!.endsWith('Теперь меняю корзину'))
  s.hear({ type: 'thought', text: `Раз. ${'слово '.repeat(8)}. Меняю корзину ${'и ещё '.repeat(15)}` })
  assert.match(s.voice()!.text!, /^(Раз|…|Меняю)/)
})

test('a key that comes in two pieces is seen neither on the page nor in the database', t => {
  const s = scene(t, true)
  const heard: string[] = []
  s.live.on('live', nodes => heard.push(JSON.stringify(nodes)))
  const pieces = ['Возьму ключ sk-abcd', 'efgh12345678', ' и bearer abc1', '23def456ghi789', ' для входа']
  for (const session of [{ id: 'main' }, { id: 'h', parent: 'main' }]) {
    for (const text of pieces) {
      s.tap(session, { type: 'reasoning', text })
      s.pass(400)
      heard.push(JSON.stringify(s.live.of('s')))
    }
    s.tap(session, { type: 'close' })
  }
  s.pass(400)
  assert.doesNotMatch(heard.join(), /abcd|efgh|abc1|def456/)
  assert.match(heard.join(), /Возьму ключ/)
  assert.deepEqual(s.trace(), ['thinks', 'thinks'].map(kind => `${kind}: Возьму ключ [скрыто] и bearer [скрыто] для входа`))
})

test('through the gateway: thoughts of the agent, everything of its helpers, nothing twice', t => {
  const s = scene(t, true), main = { id: 'main' }, h = { id: 'h', parent: 'main' }
  const via = {} as ServedEvent['via']
  s.hear({ type: 'session', id: 'main' })
  s.tap(main, { type: 'open' })
  assert.equal(s.voice(), undefined)
  s.pass(2000)
  assert.deepEqual([s.voice()!.kind, s.voice()!.text], ['waits', 'ждёт ответа модели'])
  s.tap(main, { type: 'reasoning', text: 'Надо найти ' }, { type: 'reasoning', text: 'место' }, { type: 'usage', usage: { input: 100, output: 20 }, via },
    { type: 'tool', call: { id: 'c', name: 'edit', args: '{"filePath":"src/cart.ts"}' } }, { type: 'text', text: 'ответ' }, { type: 'close' })
  assert.equal(s.voice()!.text, 'правит cart.ts', 'the program tells of a deed only when it is over')
  s.hear({ type: 'thought', text: 'Надо найти место' }, { type: 'spent', spent: { tokens: 120 } })
  assert.deepEqual(s.trace(), ['thinks: Надо найти место'])
  assert.deepEqual(s.live.of('s')!.spent, { tokens: 120 })

  s.tap(h, { type: 'open' }, { type: 'usage', usage: { input: 60, output: 20, cached: 10 }, via }, { type: 'text', text: 'Нашёл ' }, { type: 'text', text: 'сумму' }, { type: 'finish', reason: 'stop' })
  assert.equal(s.helper().name, 'Помощник', 'its name comes later')
  s.hear(helper('h', { name: 'Поиск', state: 'working' }))
  s.tap(h, { type: 'open' }, { type: 'tool', call: { id: 'd', name: 'read', args: '{"filePath":"a.ts"}' } }, { type: 'usage', usage: { input: 30, output: 0 }, via }, { type: 'close' })
  assert.deepEqual([s.helper().name, s.helper().voice!.text, s.helper().spent], ['Поиск', 'читает a.ts', { tokens: 100 }])
  assert.deepEqual(s.live.of('s')!.spent, { tokens: 220 })
  s.tap({ id: 'g', parent: 'h' }, { type: 'open' })
  assert.equal(s.helper('g').parent, 'h', 'a helper of a helper')
  s.tap({ id: 'other' }, { type: 'reasoning', text: 'чужое' })
  s.tap({ id: 'its', parent: 'other' }, { type: 'open' })
  assert.deepEqual([s.live.of('s')!.helpers.length, s.voice()!.text], [2, 'зовёт помощника'], 'the same program started by a command is somebody else')

  s.hear({ type: 'usage', usage: { input: 100, output: 20 } }, helper('g', { state: 'done' }), helper('h', { state: 'done' }))
  assert.equal(s.helper().result, 'Нашёл сумму')
  s.tap(h, { type: 'open' })
  assert.equal(s.helper().state, 'working', 'it has been asked once more')
  assert.deepEqual(s.live.end('s'), { spent: { tokens: 220, partial: true }, helpers: { input: 90, output: 20, cached: 10 } }, 'nobody knows what the second helper has spent')
  s.tap(h, { type: 'reasoning', text: 'late' })
  assert.equal(s.live.of('s'), undefined)
})

test('a run that does not go through the gateway is not told by it', t => {
  const s = scene(t)
  s.tap({ id: 'x' }, { type: 'open' }, { type: 'reasoning', text: 'чужое' })
  s.pass(5000)
  assert.deepEqual([s.live.of('s'), s.told], [{ helpers: [] }, []])
})

test('what is spent is written down every 20 seconds and replaced by the exact number', t => {
  const s = scene(t), leg = () => s.store.legs('s')[0]!
  s.hear({ type: 'spent', spent: { tokens: 50, about: true } })
  assert.equal(leg().usage, undefined)
  s.pass(20_000)
  s.hear(helper('h', { name: 'Поиск', state: 'working', mute: true }), { type: 'spent', spent: { tokens: 90, about: true } })
  assert.deepEqual([leg().usage, leg().about, leg().partial], [{ input: 90, output: 0 }, true, true])
  s.hear({ type: 'usage', usage: { input: 300, output: 50, cached: 200 } })
  assert.deepEqual(s.live.end('s'), { spent: { tokens: 150 } })
  assert.deepEqual(s.live.end('s'), {})
  s.begin()
  s.hear({ type: 'spent', spent: { tokens: 7, about: true } })
  assert.deepEqual([s.live.of('s')!.spent, s.live.of('s')!.helpers], [{ tokens: 7, about: true }, []], 'the next one begins anew')
})

test('helpers of a helper end with it, or when it goes on after their last word', t => {
  const s = scene(t, true), h = { id: 'h', parent: 'main' }, g = { id: 'g', parent: 'h' }
  const states = () => [s.helper('h').state, s.helper('g').state]
  s.hear({ type: 'session', id: 'main' })
  s.tap(h, { type: 'open' })
  s.tap(g, { type: 'open' }, { type: 'text', text: 'Нашёл' }, { type: 'finish', reason: 'tool_calls' })
  s.tap(h, { type: 'open' })
  assert.deepEqual(states(), ['working', 'working'], 'it is still at it')
  s.tap(g, { type: 'open' }, { type: 'text', text: 'Готово' }, { type: 'finish', reason: 'stop' })
  s.tap(h, { type: 'open' })
  assert.deepEqual([...states(), s.helper('g').result], ['working', 'done', 'Готово'])
  s.tap(g, { type: 'open' })
  assert.deepEqual(states(), ['working', 'working'], 'called again')
  s.hear(helper('h', { state: 'done' }))
  assert.deepEqual(states(), ['done', 'done'])
})

test('a helper of an earlier run keeps its name when it is called again', t => {
  const s = scene(t)
  s.hear(helper('h', { name: 'Поиск', asked: 'найди', state: 'working', spent: { tokens: 5 } }), helper('h', { state: 'done', result: 'нашёл' }))
  s.live.end('s')
  s.begin()
  s.pass(10)
  s.hear({ type: 'thought', text: 'ещё раз', helper: 'h' })
  assert.deepEqual({ ...s.helper(), voice: undefined }, { id: 'h', name: 'Поиск', asked: 'найди', state: 'working', since: 1_000_010, voice: undefined })
  assert.deepEqual(s.store.helpers('s').map(({ name, state }) => [name, state]), [['Поиск', 'working']])
})

test('a late word of the program does not tear a thought with a key in two', t => {
  const s = scene(t, true), heard: string[] = []
  s.live.on('live', nodes => heard.push(JSON.stringify(nodes)))
  s.hear({ type: 'session', id: 'main' })
  for (const late of [{ type: 'tool', name: 'Edit', summary: 'a.ts' }, { type: 'text', text: 'слово' }, { type: 'waits', on: 'model' }, helper('h', { name: 'Поиск', state: 'working' })] as AgentEvent[]) {
    s.tap({ id: 'main' }, { type: 'reasoning', text: 'Беру sk-abcd' })
    s.hear(late)
    s.pass(400)
    s.tap({ id: 'main' }, { type: 'reasoning', text: 'efgh12345678 сейчас' }, { type: 'close' })
    s.pass(400)
  }
  assert.doesNotMatch(heard.join() + s.trace().join(), /abcd|efgh/)
  assert.deepEqual(s.trace(), Array(4).fill('thinks: Беру [скрыто] сейчас'))
})
