import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Course, Graph, GraphCrew, GraphMember, GraphSource, Helper, JournalEntry, NodeState, Resource, Stop, TalkRow } from '../src/types.ts'
import { decodePercents, diffLines, factSummary } from '../web/accept.ts'
import { spentText } from '../web/choice.ts'
import { broken, checkLine, headline, plural, timeline } from '../web/app.ts'
import { demo, demoDesk, demoSettings, demoSkills, demoTalk, demoWords, enliven, speak, together } from '../web/demo.ts'
import { costLine, lastLook, lookNow, timesADay as timesOnPage } from '../web/duty.ts'
import { timesADay } from '../src/sources.ts'
import { changes, crewLine, crewPhrase, doingLine, dutyLine, helperOf, moment, network, settle, space, span, split, stateLine, tokensLine, trace, voiceLine, type Network } from '../web/graph.ts'
import { courseLine, courses, fit, nearest, openOne, underStop } from '../web/course.ts'
import { apply, reader } from '../web/live.ts'
import { joined, lines as linesOf, told } from '../web/talk.ts'
import { passesOf, summary } from '../web/task.ts'

const NOW = new Date(2026, 11, 24, 15, 0).getTime()
const MINUTE = 60_000

// ---------- circles and lines ----------

const member = (id: string, role: GraphMember['role'], state: GraphMember['state'] = 'done', more: Partial<GraphMember> = {}): GraphMember => ({ id, role, title: id, duty: '', state, ...more })
const crewOf = (id: string, members: GraphMember[], edges: GraphCrew['edges'] = []): GraphCrew =>
  ({ id, name: id, project: id, duty: '', exclude: [], agents: [], state: 'working', queued: 0, recent: [], inbox: [], members, edges })
// "service/model", or an agent with a model of its own
const ai = (id: string): Resource => ({ id, key: id, name: id, ...id.includes('/') ? { kind: 'model', service: id.split('/')[0] } : { kind: 'agent' }, state: 'ok', short: '' })
const graphOf = (crews: GraphCrew[], links: [from: string, to: string][] = [], ais: string[] = [], relays: string[][] = []): Graph =>
  ({ v: 1, at: NOW, crews, links: links.map(([from, to]) => ({ id: `${from}>${to}`, from, to })), resources: [], spare: { ais: ais.map(ai), relays }, exclude: [], attention: [] })
const lines = (graph: Graph) => network(graph).edges.map(({ id }) => id.replaceAll('a/', ''))
const three = (id: string) => crewOf(id, [member('lead', 'lead'), member('b1', 'builder'), member('reviewer', 'reviewer')])

test('one circle is one agent, and the check is not an agent', () => {
  const { nodes, groups } = network(graphOf([crewOf('a', [member('lead', 'lead'), member('b1', 'builder'), member('check', 'check'), member('reviewer', 'reviewer')])]))
  assert.deepEqual(nodes.map(({ id }) => id), ['a/lead', 'a/b1', 'a/reviewer'])
  assert.deepEqual(groups.map(({ id, name, lead }) => [id, name, lead]), [['a', 'a', 'a/lead']])
})

test('inside a crew the lead is joined with everybody, builders pass the work on and the reviewer looks at it', () => {
  const team = [member('lead', 'lead'), member('b1', 'builder'), member('b2', 'builder'), member('reviewer', 'reviewer')]
  assert.deepEqual(lines(graphOf([crewOf('a', team)])), ['lead|b1', 'b1|reviewer', 'lead|b2', 'b1|b2', 'b2|reviewer', 'lead|reviewer'])
  assert.deepEqual(lines(graphOf([crewOf('a', [team[0]!, team[3]!])])), ['lead|reviewer'])
  assert.deepEqual(lines(graphOf([crewOf('a', [team[1]!])])), [])
})

test('the check is seen on the builder who has handed the work in', () => {
  const team = (check: Partial<GraphMember>) => [member('lead', 'lead'), member('b1', 'builder'), member('b2', 'builder', 'done', { by: 'x' }), member('b3', 'builder', 'next'), member('check', 'check', 'checking', { doing: 'проверяет работу', since: 5, ...check })]
  const seen = (members: GraphMember[], edges: GraphCrew['edges'] = []) => network(graphOf([crewOf('a', members, edges)])).nodes.map(({ member }) => [member!.id, member!.state, member!.doing])
  assert.deepEqual(seen(team({}))[2], ['b2', 'checking', 'проверяет работу'], 'the last one who has worked')
  assert.deepEqual(seen(team({}), [{ from: 'b2', to: 'check', kind: 'flow', count: 1, at: 1 }, { from: 'b1', to: 'check', kind: 'flow', count: 1, at: 2 }]).slice(1, 3),
    [['b1', 'checking', 'проверяет работу'], ['b2', 'done', undefined]], 'the last one who has handed in')
  assert.deepEqual(seen(team({ state: 'failed', doing: 'нашла ошибки' }))[2], ['b2', 'failed', 'нашла ошибки'])
  assert.deepEqual(seen(team({ state: 'next' }))[2], ['b2', 'done', undefined])
})

test('a hand-over through the check is a hand-over between two people, and its return stays at the builder', () => {
  const team = [member('lead', 'lead'), member('b1', 'builder'), member('check', 'check'), member('reviewer', 'reviewer')]
  const crew = crewOf('a', team, [{ from: 'b1', to: 'check', kind: 'flow', count: 1, at: 1 }, { from: 'check', to: 'reviewer', kind: 'flow', count: 1, at: 2 }])
  assert.equal(trace(crew, 'b1', 'check'), undefined)
  assert.deepEqual(trace(crew, 'check', 'reviewer'), ['b1', 'reviewer'])
  assert.deepEqual(trace(crew, 'check', 'b1'), ['b1', 'b1'])
  assert.deepEqual(trace(crew, 'reviewer', 'b1'), ['reviewer', 'b1'])
  assert.deepEqual(network(graphOf([crew])).edges.map(({ id, used }) => [id, used]), [['a/lead|a/b1', undefined], ['a/b1|a/reviewer', true], ['a/lead|a/reviewer', undefined]])
})

const source = (id: string, crew: string, more: Partial<GraphSource> = {}): GraphSource => ({ id, crew, type: 'schedule', who: 'lead', name: id, seeks: 'проверить', how: 'каждый час', state: 'on', words: 'в 09:00', today: 0, perDay: 3, ...more })

test('a source is joined with the lead of its crew only, and a graph without sources is as it was', () => {
  const graph = graphOf([three('a'), three('b')], [['a', 'b']])
  const before = network(graph), { nodes, edges } = network({ ...graph, sources: [source('deps', 'a'), source('lost', 'gone')] })
  assert.deepEqual(network({ ...graph, sources: [] }), before)
  assert.deepEqual(nodes.filter(node => node.source).map(({ id, member }) => [id, member]), [['a/source:deps', undefined]])
  assert.deepEqual(edges.filter(({ kind }) => kind === 'source').map(({ a, b }) => [a, b].sort()), [['a/lead', 'a/source:deps']])
  assert.deepEqual(nodes.filter(node => !node.source).map(({ duty: _, ...node }) => node), before.nodes, 'agents are of the same size as before')
})

test('a standing work hangs on the circle it is given to, and is seen on it', () => {
  const crew = crewOf('a', [member('lead', 'lead'), member('b1', 'builder'), member('reviewer', 'reviewer')])
  const { nodes, edges } = network({ ...graphOf([crew]), sources: [{ ...source('jira', 'a'), who: 'reviewer' }, { ...source('deps', 'a'), who: 'lead' }] })
  assert.deepEqual(edges.filter(({ kind }) => kind === 'source').map(({ a, b }) => [a, b]), [['a/reviewer', 'a/source:jira'], ['a/lead', 'a/source:deps']])
  assert.deepEqual(nodes.filter(({ duty }) => duty).map(({ id, duty }) => [id, duty!.id]), [['a/lead', 'deps'], ['a/reviewer', 'jira']])
  assert.equal(dutyLine({ ...source('jira', 'a'), name: 'Jira', words: 'в 14:45' }), 'Jira: в 14:45')
})

test('the page counts the looks of a day as the daemon does, and says the price', () => {
  for (const when of [{ every: 5 }, { every: 60, from: '09:00', to: '19:00' }, { every: 45, from: '22:00', to: '03:10' }, { at: ['09:00', '18:00'], days: [1] }, { every: 1440, from: '09:00' }, {}]) assert.equal(timesOnPage(when), timesADay(when, Date.parse('2026-07-01T10:00:00')), JSON.stringify(when))
  assert.equal(costLine(24, { name: 'Flash', why: '', usd: 0.006 }), 'Каждая проверка запускает ИИ: в день 24 запуска. Сейчас смотреть будет Flash. Примерно $0,14 в день.')
  assert.match(costLine(1, { name: 'Sonnet', why: '', usd: 1, plan: true }), /1 запуск\. .*Денег не тратит, работает по подписке/)
})

test('linked crews are joined by one line between their leads, and a one-way link keeps its direction', () => {
  const crews = ['a', 'b', 'c'].map(three)
  const links = (...pairs: [string, string][]) => network(graphOf(crews, pairs)).edges.filter(({ kind }) => kind === 'link').map(({ a, b, links, oneWay }) => [a, b, links, oneWay])
  assert.deepEqual(links(['a', 'b'], ['b', 'a'], ['c', 'a']), [['a/lead', 'b/lead', ['a>b', 'b>a'], undefined], ['c/lead', 'a/lead', ['c>a'], true]])
  assert.deepEqual(links(['a', 'gone']), [])
})

test('spare ones are those who hold no role now: a service is a bunch around its first model, agents go in the order of replacement', () => {
  const crew = crewOf('a', [member('lead', 'lead', 'working', { by: 'x/1' })])
  const ais = ['opus', 'codex', 'copilot', 'x/1', 'x/2', 'x/3', 'y/1'], relays = [['opus', 'copilot', 'codex', 'x/1', 'y/1', 'x/2', 'x/3'], ['y/1', 'x/1']]
  const spare = (graph: Graph) => {
    const { nodes, edges, services } = network(graph), short = (id: string) => id.replaceAll('resource:', '')
    const kind = (kind: string) => edges.filter(edge => edge.kind === kind).map(({ id }) => short(id))
    return { nodes: nodes.filter(({ ai }) => ai).map(({ id }) => short(id)), services: services.map(({ name, lead }) => [name, short(lead!)]), kin: kind('kin'), relay: kind('relay') }
  }
  assert.deepEqual(spare(graphOf([], [], ais, relays)), {
    nodes: ais, services: [['', 'opus'], ['x', 'x/1'], ['y', 'y/1']],
    kin: ['x/1|x/2', 'x/1|x/3', 'opus|copilot', 'copilot|codex'], relay: ['codex|x/1', 'x/1|y/1', 'y/1|x/2', 'x/2|x/3'],
  })
  assert.deepEqual(spare(graphOf([crew], [], ais, relays)), {
    nodes: ais.filter(id => id !== 'x/1'), services: [['', 'opus'], ['x', 'x/2'], ['y', 'y/1']],
    kin: ['x/2|x/3', 'opus|copilot', 'copilot|codex'], relay: ['codex|y/1', 'y/1|x/2'],
  })
  assert.equal(network(graphOf([crew], [], ais, relays), { spare: false }).nodes.length, 1)
})

test('a service has a colour of its own and keeps it while its models are busy', () => {
  const ais = ['opus', 'codex', 'x/1', 'x/2', 'y/1', 'z/1'], busy = crewOf('a', [member('lead', 'lead', 'working', { by: 'opus' }), member('b1', 'builder', 'working', { by: 'x/1' })])
  const paint = (crews: GraphCrew[]) => new Map(network(graphOf(crews, [], ais)).nodes.filter(({ ai }) => ai).map(({ id, colour }) => [id, colour]))
  const free = paint([])
  assert.equal(free.get('resource:x/1'), free.get('resource:x/2'))
  assert.equal(new Set(free.values()).size, 5)
  for (const [id, colour] of paint([busy])) assert.equal(colour, free.get(id))
})

test('a crew keeps its colour when others come, and the first twelve differ', () => {
  const ids = Array.from({ length: 14 }, (_, i) => `crew${i}`), paint = (count: number) => network(graphOf(ids.slice(0, count).map(three))).groups.map(({ colour }) => colour)
  for (let count = 1; count < 14; count++) assert.deepEqual(paint(count), paint(14).slice(0, count))
  assert.equal(new Set(paint(12)).size, 12)
  assert.ok(paint(14).every(colour => colour >= 0 && colour < 12))
})

// ---------- physics ----------

const many = (crews: number, spare: number) => {
  const ids = Array.from({ length: crews }, (_, i) => `c${i}`), ais = Array.from({ length: spare }, (_, i) => `s${i % 7}/${i}`)
  return network(graphOf(ids.map(three), ids.slice(1).map((id, i): [string, string] => [ids[i >> 1]!, id]), ais, [ais]))
}
const rested = (net: Network, aspect = 1.6) => { const made = space(net, aspect); settle(made); return made }
const gap = (a: { x: number, y: number }, b: { x: number, y: number }) => Math.hypot(a.x - b.x, a.y - b.y)

test('the same graph gives the same picture', () => {
  assert.deepEqual(rested(many(4, 9)).bodies, rested(many(4, 9)).bodies)
})

test('any number of circles comes to rest, apart from each other and not far away', () => {
  for (const [crews, spare] of [[0, 0], [0, 1], [0, 2], [1, 0], [3, 21], [10, 0], [10, 120]] as const) for (const aspect of [1.9, 0.5]) {
    const { bodies, heat } = rested(many(crews, spare), aspect)
    assert.equal(heat, 0)
    for (const [i, a] of bodies.entries()) {
      assert.ok(Math.hypot(a.x, a.y) < 3000, `${crews}+${spare}: ${a.id} at ${a.x} ${a.y}`)
      for (const b of bodies.slice(i + 1)) assert.ok(gap(a, b) > a.r + b.r, `${crews}+${spare}: ${a.id} lies on ${b.id}`)
    }
  }
})

test('squares of sources come to rest near their lead and lie on nobody', () => {
  for (const crews of [1, 3, 8]) for (const aspect of [1.9, 0.5]) {
    const ids = Array.from({ length: crews }, (_, i) => `c${i}`), graph = graphOf(ids.map(three))
    const { bodies } = rested(network({ ...graph, sources: ids.flatMap(crew => ['x', 'y', 'z'].map(id => source(`${crew}${id}`, crew))) }), aspect)
    for (const [i, a] of bodies.entries()) for (const b of bodies.slice(i + 1)) assert.ok(gap(a, b) > a.r + b.r, `${crews}: ${a.id} lies on ${b.id}`)
    for (const a of bodies) if (a.id.includes('source:')) assert.ok(gap(a, bodies.find(({ id }) => id === `${a.id.split('/')[0]}/lead`)!) < 160, a.id)
  }
})

test('every crew and every service is a bunch of its own', () => {
  for (const aspect of [1.9, 0.5]) for (const net of [many(3, 20), many(10, 20), network(demo(0, NOW)), network(demo(10, NOW))]) {
    const { bodies } = rested(net, aspect)
    for (const { id, group, x, y } of bodies) {
      const [own, others] = [bodies.filter(body => body.group === group && body.id !== id), bodies.filter(body => body.group !== group)]
      const near = Math.min(...own.map(body => gap(body, { x, y }))), far = Math.min(...others.map(body => gap(body, { x, y })))
      assert.ok(!own.length || near < far, `${id}: ${Math.round(near)} to its own, ${Math.round(far)} to others`)
    }
  }
})

test('a big crew is a wheel around its lead', () => {
  const { bodies } = rested(network(graphOf([crewOf('a', [member('lead', 'lead'), ...[1, 2, 3, 4, 5, 6].map(i => member(`b${i}`, 'builder')), member('reviewer', 'reviewer')])])))
  const [lead, ...rim] = bodies as [typeof bodies[0], ...typeof bodies], away = rim.map(body => gap(lead, body))
  assert.ok(rim.every(({ r }) => r < lead.r * 0.7))
  assert.ok(Math.max(...away) < Math.min(...away) * 1.4, away.map(Math.round).join())
  const turns = rim.map(({ x, y }) => Math.atan2(y - lead.y, x - lead.x)).sort((a, b) => a - b)
  assert.ok(turns.every((turn, i) => (turns[i + 1] ?? turns[0]! + 2 * Math.PI) - turn < 1.6))
})

test('spare ones stand around the crews', () => {
  const { bodies, groups } = rested(network(demo(3, NOW))), middle = (some: typeof bodies) => ({ x: some.reduce((sum, { x }) => sum + x, 0) / some.length, y: some.reduce((sum, { y }) => sum + y, 0) / some.length })
  const crews = bodies.filter(({ group }) => group < groups), spare = bodies.filter(({ group }) => group >= groups), centre = middle(crews)
  const away = (some: typeof bodies) => some.reduce((sum, body) => sum + gap(body, centre), 0) / some.length
  assert.ok(away(spare) > away(crews))
  assert.ok(spare.some(({ x }) => x < centre.x) && spare.some(({ x }) => x > centre.x))
  assert.ok(gap(centre, middle(bodies)) < 120)
})

test('the picture takes the shape of the free place', () => {
  const ratio = (aspect: number) => { const { bodies } = rested(many(9, 12), aspect), [xs, ys] = [bodies.map(({ x }) => x), bodies.map(({ y }) => y)]; return (Math.max(...xs) - Math.min(...xs)) / (Math.max(...ys) - Math.min(...ys)) }
  assert.ok(ratio(1.9) > 1.3)
  assert.ok(ratio(0.5) < 0.8)
})

test('known circles stand where they stood, a new one is born beside its own', () => {
  const before = rested(many(3, 5)), at = new Map(before.bodies.map(body => [body.id, body]))
  const same = space(many(3, 5), 1.6, id => at.get(id))
  assert.equal(same.heat, 0)
  assert.deepEqual(same.bodies.map(({ x, y }) => [x, y]), before.bodies.map(({ x, y }) => [x, y]))
  const grown = graphOf(['c0', 'c1'].map(three))
  grown.crews[0]!.members.push(member('b2', 'builder'))
  const next = space(network(grown), 1.6, id => at.get(id)), fresh = next.bodies.find(({ id }) => id === 'c0/b2')!
  assert.ok(next.heat > 0 && gap(fresh, at.get('c0/b1')!) < 150)
})

test('when one crew has changed, the others only give way', () => {
  const before = rested(many(4, 9)), at = new Map(before.bodies.map(body => [body.id, body]))
  const next = space(many(4, 9), 1.6, id => at.get(id))
  next.heat = 0.4
  for (const body of next.bodies) body.free = body.group === 0
  settle(next)
  for (const body of next.bodies) if (!body.free) assert.ok(gap(body, at.get(body.id)!) < 12, `${body.id} has gone away by ${gap(body, at.get(body.id)!)}`)
})

test('ids of members keep everything after the crew', () => {
  assert.deepEqual(split('shop/builder:a/b'), ['shop', 'builder:a/b'])
  assert.deepEqual(split('shop'), ['shop'])
  assert.deepEqual(split(undefined), [])
})

// ---------- changes ----------

const pair = () => {
  const before = demo(3, NOW)
  const after = structuredClone(before)
  after.at = NOW + 1000
  return { before, after, crew: after.crews[0]! }
}

test('nothing moves when nothing has happened, nor at the first look', () => {
  const { before, after } = pair()
  assert.deepEqual(changes(before, after), [])
  assert.deepEqual(changes(undefined, after), [])
})

test('text and time are not events', () => {
  const { before, after, crew } = pair()
  Object.assign(crew.members[2]!, { doing: 'читает total.ts', signalAt: NOW + 900 })
  crew.name = 'Лавка'
  assert.deepEqual(changes(before, after), [])
})

test('a hand-over runs along its link once', () => {
  const { before, after, crew } = pair()
  const edge = crew.edges[2]!
  Object.assign(edge, { count: 1, at: NOW + 500 })
  assert.deepEqual(changes(before, after), [{ kind: 'pass', crew: 'shop', from: edge.from, to: edge.to }])
  assert.deepEqual(changes(after, structuredClone(after)), [])
})

test('a new way back is a hand-over, an old one that has just become visible is not', () => {
  const { before, after, crew } = pair()
  crew.edges.push({ from: 'reviewer', to: 'lead', kind: 'back', count: 1, at: NOW + 500 }, { from: 'check', to: 'lead', kind: 'back', count: 1, at: NOW - MINUTE })
  assert.deepEqual(changes(before, after), [{ kind: 'pass', crew: 'shop', from: 'reviewer', to: 'lead', back: true }])
})

test('states, new people, new crews and shared results are noticed', () => {
  const { before, after, crew } = pair()
  crew.members[2]!.state = 'done'
  crew.members.push({ id: 'builder:new', role: 'builder', title: 'Новый', duty: 'Помогает', state: 'next' })
  after.crews.push({ ...structuredClone(crew), id: 'fresh' })
  after.links[0]!.at = NOW + 500
  assert.deepEqual(changes(before, after), [
    { kind: 'state', crew: 'shop', member: crew.members[2]!.id },
    { kind: 'joined', crew: 'shop', member: 'builder:new' },
    { kind: 'crew', crew: 'fresh' },
    { kind: 'link', link: after.links[0]!.id },
  ])
})

test('what one crew tells another goes along their link once, with the words', () => {
  const { before, after } = pair(), link = after.links[0]!, last = { id: 7, at: NOW, kind: 'tells' as const, text: 'Поле total…', whole: 'Поле total теперь sum' }
  Object.assign(link, { last })
  assert.deepEqual(changes(before, after), [{ kind: 'link', link: link.id, said: true }])
  assert.deepEqual([changes(undefined, after), changes(after, structuredClone(after))], [[], []], 'the first look and the same words again')
  link.at = NOW + 500
  assert.deepEqual(changes(before, after), [{ kind: 'link', link: link.id, said: true }], 'one of the two is enough')
  const quiet = structuredClone(after)
  quiet.links[0]!.quiet = true
  assert.deepEqual(changes(after, quiet), [])
  const both = structuredClone(after)
  both.links = [{ ...link, last: { ...last, id: 9 } }, { ...link, id: 'back', from: link.to, to: link.from, last: { ...last, id: 8 } }]
  assert.deepEqual(changes({ ...after, links: [link, { ...both.links[1]!, last: undefined }] }, both).map(change => change.kind === 'link' && change.link), ['back', link.id], 'first the one that was said first')
})

// ---------- words ----------

test('time in plain words', () => {
  assert.deepEqual([20_000, 5 * MINUTE, 60 * MINUTE, 130 * MINUTE, 3000 * MINUTE].map(span), ['меньше минуты', '5 мин', '1 ч', '2 ч 10 мин', '2 дн'])
  assert.equal(moment(NOW + 30 * MINUTE, NOW), '15:30')
  assert.equal(moment(NOW + 10 * 60 * MINUTE, NOW), '01:00')
  assert.match(moment(new Date(2027, 0, 1).getTime(), NOW), /^1 янв$/)
})

test('a state says how long, until when and whether it is silent', () => {
  assert.equal(stateLine({ state: 'working', since: NOW - 7 * MINUTE, signalAt: NOW }, NOW), 'Работает 7 мин')
  assert.equal(stateLine({ state: 'working', since: NOW }, NOW), 'Работает')
  assert.equal(stateLine({ state: 'working', since: NOW - 20 * MINUTE, signalAt: NOW - 9 * MINUTE }, NOW), 'Молчит 9 мин')
  assert.equal(stateLine({ state: 'waiting', until: NOW + 30 * MINUTE }, NOW), 'Пауза до 15:30')
  assert.equal(stateLine({ state: 'waiting', until: NOW - 1 }, NOW), 'Пауза')
})

test('one phrase about a crew', () => {
  const [shop, bot] = demo(2, NOW).crews
  assert.equal(crewPhrase(shop!), 'Мастер корзины: правит cart.ts')
  assert.equal(crewPhrase(bot!), 'Можно ли переносить запись меньше чем за час до визита?')
  assert.equal(crewPhrase({ ...shop!, task: undefined }), 'Последнее: Починить оплату с телефона')
  assert.equal(crewLine({ ...shop!, state: 'idle' }, NOW), 'Остановлено')
  assert.equal(crewLine({ ...shop!, state: 'idle', task: undefined }, NOW), 'Нет задач')
  assert.equal(doingLine(shop!.members[2]!), 'Правит cart.ts')
  assert.equal(doingLine({ ...shop!.members[2]!, state: 'next' }), undefined)
})

test('a difference is told in words, and only the marks of git are gone', () => {
  assert.deepEqual(diffLines(['@@ -3,2 +4,3 @@ export', ' a', '--- b', '+++ c', '+', '\\ No newline at end of file']), [
    { kind: 'place', text: 'Строка 4' }, { kind: 'same', text: 'a' }, { kind: 'minus', text: '-- b' }, { kind: 'plus', text: '++ c' }, { kind: 'plus', text: '' },
  ])
})

test('russian letters in an address are shown as letters, while broken percents and the rest stay', () => {
  assert.equal(decodePercents('%D0%B4%D0%B0'), 'да')
  assert.equal(decodePercents('%D0%9C%D0%B0%D1%80%D0%B8%D1%8F'), 'Мария')
  assert.equal(decodePercents('http://127.0.0.1:3000/api/orders?client=%D0%9C%D0%B0%D1%80%D0%B8%D1%8F&city=%D0%9C%D0%BE%D1%81%D0%BA%D0%B2%D0%B0'),
    'http://127.0.0.1:3000/api/orders?client=Мария&city=Москва')
  assert.equal(decodePercents('Цена 1 800 ₽, адрес /api?q=%D0%B4 — ок'), 'Цена 1 800 ₽, адрес /api?q=д — ок')
  assert.equal(decodePercents('%D0%B4%ZZ%D0%95'), 'д%ZZЕ')
  assert.equal(decodePercents('%D0%D0%B4'), '%D0д')
  assert.equal(decodePercents('%D0%B4%'), 'д%')
  assert.equal(decodePercents('%D0 и %'), '%D0 и %')
  assert.equal(decodePercents('%ED%A0%80%FF'), '%ED%A0%80%FF', 'not UTF-8 stays as it was')
  assert.equal(decodePercents('100% готово'), '100% готово')
  const kept = 'Пробел это %20, косая черта %2F, процент 100%25, строка %0A, знак %E2%80%AE и %E2%82%BD'
  assert.equal(decodePercents(kept), kept, 'only letters are read, or the words would change their meaning')
})

test('the outcome of the common check is one line: how many points and whether all came together', () => {
  const fact = (met: 'yes' | 'no' | 'unknown') => ({ text: 'Статус: не выполнено. Видно в списке', item: 'Статус: не выполнено', met })
  const outcome = (...met: ('yes' | 'no' | 'unknown')[]) => factSummary(met.map(fact))
  assert.deepEqual(factSummary([]), { state: 'empty', text: 'Проверено 0 пунктов' })
  assert.deepEqual(outcome('yes', 'yes'), { state: 'ok', text: 'Проверено 2 пункта: всё сошлось' })
  assert.deepEqual(outcome('yes', 'no', 'unknown', 'no'), { state: 'bad', text: 'Проверено 4 пункта: не всё сошлось — не выполнено: 2, не проверено: 1' })
  assert.deepEqual(outcome('unknown'), { state: 'bad', text: 'Проверено 1 пункт: не всё сошлось — не проверено: 1' })
  assert.deepEqual(outcome('no'), { state: 'bad', text: 'Проверено 1 пункт: не всё сошлось — не выполнено: 1' }, 'whatever the words of the point are')
  const touched = { text: 'Пока общий ведущий читал проекты, в них изменилось: shop/a.ts. Если это не вы, проверьте' }
  assert.deepEqual(factSummary([touched, fact('yes')]), { state: 'ok', text: 'Проверено 1 пункт: всё сошлось' }, 'a warning is not a point')
  assert.deepEqual(factSummary([fact('yes'), fact('yes')], true), { state: 'bad', text: 'Проверено 2 пункта: сошлись, но есть замечания' })
})

test('russian numbers', () => {
  assert.deepEqual([1, 3, 5, 11, 21, 112].map(count => plural(count, 'команда', 'команды', 'команд')),
    ['1 команда', '3 команды', '5 команд', '11 команд', '21 команда', '112 команд'])
})

test('the headline says first whether the owner is needed', () => {
  assert.equal(headline(demo(0)).title, 'Пока нет команд')
  assert.equal(headline(demo(1)).title, '1 команда в работе')
  assert.deepEqual(headline(demo(10)), { title: 'Нужны вы', sub: '3 команды в работе, 1 команда на паузе, 1 неудача' })
  const calm = demo(8)
  assert.equal(headline({ ...calm, attention: [], crews: calm.crews.slice(6) }).title, 'Всё спокойно')
  const failed = calm.crews.filter(crew => crew.state === 'failed')
  assert.deepEqual(headline({ ...calm, attention: [], crews: failed }), { title: 'Всё спокойно', sub: '1 незаконченная задача' })
  const paused = calm.crews.filter(crew => crew.state === 'waiting')
  assert.equal(headline({ ...calm, attention: [], crews: paused }).sub, 'Продолжит сама, от вас ничего не нужно')
})

test('only what the owner has to fix is called broken', () => {
  const tile = (id: string, more: Partial<Resource>): Resource => ({ id, key: id, name: id, kind: 'provider', state: 'down', short: '', ...more })
  assert.deepEqual(broken([tile('a', { state: 'ok' }), tile('b', { short: 'нет денег' }), tile('c', { short: 'до 1 янв', until: NOW }), tile('d', { state: 'off' })]).map(item => item.id), ['b'])
})

test('the check of a project is a line, not a person', () => {
  const check = { id: 'check', role: 'check' as const, title: 'Проверка', duty: '' }
  assert.equal(checkLine({ ...check, state: 'done', result: 'Всё прошло' }), 'Проверка проекта: всё прошло')
  assert.equal(checkLine({ ...check, state: 'checking', doing: 'проверяет работу' }), 'Проверка проекта: идёт сейчас')
  assert.equal(checkLine({ ...check, state: 'next' }), 'Проверка проекта: ещё не запускалась')
})

test('the timeline turns tools into plain words and folds repeats', () => {
  const entry = (minute: number, kind: JournalEntry['kind'], text: string): JournalEntry => ({ at: NOW + minute * MINUTE, leg: 1, agent: 'k', kind, text })
  const deeds = timeline([
    entry(1, 'tool', 'Read: a.ts'), entry(2, 'tool', 'grep: total'), entry(2, 'tool_end', 'long output'), entry(3, 'text', '## Меняю порядок\nподробности'),
    entry(4, 'tool', 'edit: a.ts'), entry(5, 'user', 'не трогай стили'), entry(6, 'tool', 'github.search: x'), entry(7, 'text', '```json\n{}\n```\nBATON: DONE'),
  ], [{ agent: 'k', startedAt: NOW }, { agent: 'z', startedAt: NOW + 8 * MINUTE }], id => id.toUpperCase())
  assert.deepEqual(deeds.map(({ text, count }) => [text, count]), [
    ['Работу взял Z', 1], ['Пользуется инструментом', 1], ['Вы: не трогай стили', 1], ['Правит файлы', 1], ['Меняю порядок', 1], ['Читает проект', 2], ['Начал K', 1],
  ])
})

test('the answers meant for baton are told in words', () => {
  const said = (text: string) => timeline([{ at: NOW, leg: 1, agent: 'k', kind: 'text', text }], [], id => id).map(deed => deed.text)
  const review = { criteria: [{ n: 1, met: 'yes' }, { n: 2, met: 'unknown' }], findings: [] }
  assert.deepEqual(said(JSON.stringify(review)), ['Замечаний нет, не проверено: 1'])
  assert.deepEqual(said('```json\n' + JSON.stringify({ ...review, findings: [{ text: 'а' }] }, null, 2) + '\n```\nBATON: DONE'), ['Замечаний: 1, не проверено: 1'])
  assert.deepEqual(said(`Посмотрел\n${JSON.stringify(review)}`), ['Посмотрел'])
  assert.deepEqual(said(JSON.stringify({ steps: [{ title: 'Скидка' }, { title: 'Чек' }] })), ['План: Скидка, Чек'])
  assert.deepEqual(said('{"other": 1}'), [])
})

test('everything the page needs is served and nothing outside is asked for', async () => {
  const { pageFile } = await import('../src/ui.ts')
  const pages = ['/ui', '/ui/app.js', '/ui/graph.ts', '/ui/graph.css', '/ui/app.css', '/ui/permit.js', '/ui/permit.css'].map(path => pageFile(path)?.body ?? assert.fail(path))
  for (const body of pages) assert.doesNotMatch(body.replaceAll('http://www.w3.org/2000/svg', ''), /https?:\/\/|innerHTML|insertAdjacentHTML/)
  assert.doesNotMatch(pages[0]!, /style=|<style|<script>|onclick/)
})

test('styles of the map touch nothing outside it', async () => {
  const { readFileSync } = await import('node:fs')
  const css = readFileSync(new URL('../web/graph.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/@keyframes[^{]+\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '')
  for (const [, selector] of css.matchAll(/([^{};]+)\{/g)) {
    if (selector!.trim().startsWith('@')) continue
    for (const part of selector!.split(/,(?![^(]*\))/)) assert.match(part.trim(), /^\.graph\b/)
  }
})

test('a sum of zero does not call the whole work free: a subscription may have done a part of it, and it is not counted', () => {
  assert.equal(spentText({ usd: 0 }), 'по ключам ничего не потрачено')
  assert.equal(spentText({ usd: 0.001 }), 'потрачено меньше $0,01')
  assert.match(spentText({ usd: 0, unknown: true }), /неизвестно/)
})

test('a schedule has runs, not checks', () => {
  const at = NOW, deps = { ...source('deps', 'a'), type: 'schedule' as const }
  assert.deepEqual([lookNow('schedule'), lookNow('jira'), lastLook({ ...deps, lastAt: undefined })], ['Сделать сейчас', 'Проверить сейчас', 'Ещё не запускалось'])
  assert.match(lastLook({ ...deps, lastAt: at }), /^Последний запуск: /)
  assert.match(lastLook({ ...deps, type: 'jira', lastAt: at, found: undefined }), /, не вышло$/)
  assert.match(lastLook({ ...deps, type: 'jira', lastAt: at, found: 0 }), /, нового нет$/)
})

test('a line of the fence alone is not a deed', () => {
  assert.deepEqual(timeline([{ at: NOW, leg: 1, agent: 'k', kind: 'text', text: '```sh\nСделал кнопку\n```' }, { at: NOW, leg: 1, agent: 'k', kind: 'text', text: '```' }], [], id => id).map(({ text }) => text), ['Сделал кнопку'])
})

// ---------- the live work ----------

test('tokens are told roughly when they are rough, and nothing is told when nothing is known', () => {
  const lines: [Parameters<typeof tokensLine>[0], string][] = [
    [undefined, ''], [{ tokens: 0 }, '0'], [{ tokens: 940 }, '940'], [{ tokens: 1200 }, '1,2 тыс.'], [{ tokens: 9000 }, '9 тыс.'], [{ tokens: 48_300, about: true }, '≈ 48 тыс.'],
    [{ tokens: 999_600 }, '1 млн'], [{ tokens: 1_240_000 }, '1,2 млн'], [{ tokens: 48_000, partial: true, about: true }, 'не меньше 48 тыс.'],
  ]
  for (const [spent, line] of lines) assert.equal(tokensLine(spent), line)
})

test('a voice says at once what kind of words these are', () => {
  assert.equal(voiceLine(undefined), undefined)
  assert.equal(voiceLine({ kind: 'thinks', at: 1 }), 'Думает')
  assert.equal(voiceLine({ kind: 'thinks', text: 'скидка до доставки', at: 1 }), 'Думает: скидка до доставки')
  assert.equal(voiceLine({ kind: 'says', text: 'Готово', at: 1 }), 'Говорит: Готово')
  assert.equal(voiceLine({ kind: 'does', text: 'правит cart.ts', at: 1 }), 'Правит cart.ts')
  assert.equal(voiceLine({ kind: 'waits', at: 1 }), 'Ждёт')
})

test('the id of a helper leads to its agent', () => {
  assert.deepEqual(helperOf('shop/builder:b1#task_1'), ['shop/builder:b1', 'task_1'])
  assert.equal(helperOf('shop/builder:b1'), undefined)
})

test('the stream of events is read however the network cuts it', () => {
  const text = ': ok\n\nevent: live\ndata: {"at":1}\n\ndata: {}\r\n\r\nevent: talk\ndata: {"row":"слово"}\n\nevent: task\ndata: {'
  for (const size of [1, 2, 7, 1000]) {
    const heard: string[][] = [], take = reader((...event) => heard.push(event))
    for (let i = 0; i < text.length; i += size) take(text.slice(i, i + size))
    assert.deepEqual(heard, [['live', '{"at":1}'], ['', '{}'], ['talk', '{"row":"слово"}']], `by ${size}`)
  }
})

test('the invented data has everything the page can be told', () => {
  const graph = enliven(demo(10, NOW, true, 12), 10), [shop] = graph.crews
  const { course } = shop!.task!, builder = shop!.members.find(({ state }) => state === 'working')!
  assert.deepEqual([course!.stops.length, course!.stops[course!.at! - 1]!.member, course!.stops.at(-1)!.kind], [12, builder.id, 'accept'])
  assert.deepEqual([...new Set(builder.helpers!.map(({ state }) => state))].sort(), ['done', 'failed', 'lost', 'waiting', 'working'])
  assert.ok(builder.voice && builder.spent && builder.skills && shop!.edges.some(({ last }) => last?.whole))
  assert.ok(graph.crews.some(({ task }) => task?.course?.open) && graph.crews.some(({ members }) => members.some(({ helpers }) => helpers?.[0]?.mute)))
  for (const { task } of graph.crews) for (const [i, { n }] of (task?.course?.stops ?? []).entries()) assert.equal(n, i + 1)

  const { tokens } = builder.spent!
  assert.ok(speak(graph, 1).some(({ step, voice }) => step === builder.task && voice))
  enliven(graph, 10)
  assert.ok(builder.spent!.tokens > tokens, 'numbers never go back')

  const rows = demoTalk(shop!)
  assert.deepEqual([...new Set(rows.map(({ kind }) => kind))].sort(), ['answers', 'asks', 'does', 'owner', 'pass', 'says', 'thinks'])
  assert.deepEqual([rows.length, rows.map(({ at }) => at)], [new Set(rows.map(({ key }) => key)).size, rows.map(({ at }) => at).sort((a, b) => a - b)])
  assert.doesNotMatch(JSON.stringify(demo(10, NOW)), /"(voice|course|helpers|spent|last|skills)"/, 'an old daemon sends none of it')

  const skills = demoSkills()
  assert.throws(() => skills('PUT', 'crews', 'shop', { skills: ['release'] }), /Рабочее/)
  assert.throws(() => skills('PUT', 'crews', 'shop', { skills: ['voice'] }), /сначала отметьте/)
  skills('PUT', 'skills', 'voice', { mark: 'plain' })
  assert.ok((skills('PUT', 'crews', 'shop', { skills: ['voice'] }) as any).items.find(({ id }: any) => id === 'voice').on)
})

// ---------- the course ----------

const stop = (n: number, state: NodeState, more: Partial<Stop> = {}): Stop => ({ n, id: `s${n}`, kind: 'build', title: `Часть ${n}`, state, ...more })
const stops = (...states: NodeState[]) => states.map((state, i) => stop(i + 1, state))
type Job = NonNullable<GraphCrew['task']>
const busy = (id: string, state: NodeState, course: Course, job: Partial<Job> = {}, more: Partial<GraphCrew> = {}): GraphCrew =>
  ({ ...crewOf(id, []), state, task: { id: `t-${id}`, title: id, state: 'running', step: '', startedAt: NOW - 21 * MINUTE, course, ...job }, ...more })

test('the line over the course says where the task is, and only what is known', () => {
  const three = { stops: stops('done', 'done', 'working', 'next'), at: 3 }
  const line = (state: NodeState, job: Partial<Job> = {}, course: Course = three, more: Partial<GraphCrew> = {}) => courseLine(busy('a', state, course, job, more), NOW)
  assert.equal(line('working'), 'Шаг 3 из 4, идёт 21 мин')
  assert.equal(line('working', {}, { stops: stops('working'), at: 1, open: true }), 'План ещё пишется, идёт 21 мин', 'how many there will be is not known')
  assert.equal(line('waiting', { state: 'waiting', wakeAt: NOW + 30 * MINUTE }), 'Шаг 3 из 4, пауза до 15:30')
  assert.equal(line('you', { state: 'stopped' }), 'Шаг 3 из 4, ждёт вас')
  assert.equal(line('idle', { state: 'stopped' }), 'Шаг 3 из 4, остановлена')
  assert.equal(line('failed', { state: 'failed' }), 'Шаг 3 из 4, не получилось')
  const over = { members: [member('b1', 'builder', 'done', { since: NOW - 7 * MINUTE })] }, all = { stops: stops('done', 'done') }
  assert.equal(line('done', { state: 'done' }, all, over), 'Готово за 14 мин')
  assert.equal(line('done', { state: 'done', unproven: true }, all, over), 'Готово за 14 мин. Проверьте результат')
  assert.equal(line('you', { state: 'done' }, all, { ...over, inbox: [{ id: 't-a', title: '', state: 'done', at: NOW - 7 * MINUTE }] }), 'Готово за 14 мин, ждёт вас')
  assert.equal(line('done', { state: 'done' }, all), 'Готово', 'when it was over is not known')
  assert.equal(line('idle', { state: 'done', undone: true }, all), 'Файлы снова такие, какими были')
  assert.deepEqual(summary(busy('a', 'working', three, { spent: { tokens: 412_000 }, cost: { usd: 0.42 } }), NOW), { line: '2 из 4 готово, идёт 21 мин', tokens: '412 тыс. токенов, потрачено $0,42' })
  assert.deepEqual(summary(busy('a', 'done', all, { state: 'done' }, over), NOW), { line: 'Готово за 14 мин', tokens: '' }, 'nothing is said of what nobody has counted')
})

test('under a stop is what goes on there, and only the nearest one says what it waits for', () => {
  const under = (state: NodeState, more: Partial<Stop> = {}, after?: number) => underStop(stop(4, state, more), NOW, after)
  assert.deepEqual([under('done', { ms: 11 * MINUTE }), under('done', { ms: 20_000 }), under('done')], ['11 мин', '< 1 мин', ''])
  assert.deepEqual([under('working', { since: NOW - 7 * MINUTE }), under('working')], ['идёт 7 мин', 'идёт'])
  assert.deepEqual([under('checking', { kind: 'check' }), under('checking', { kind: 'review', round: 2 })], ['проверяется', 'проверяется, круг 2'])
  assert.equal(under('working', { kind: 'review', round: 2, fixing: true }), 'исправляют, круг 2')
  assert.deepEqual([under('waiting', { until: NOW + 30 * MINUTE }), under('waiting'), under('you'), under('failed'), under('failed', { kind: 'check' }), under('idle')], ['пауза до 15:30', 'пауза', 'ждёт вас', 'не получилось', 'не прошла', 'остановлен'])
  assert.deepEqual([under('next', {}, 3), under('next'), under('next', { kind: 'accept' }), under('next', { kind: 'check', line: 'не прошла' })], ['ждёт шаг 3', '', 'за вами', 'не прошла'])
  assert.deepEqual(nearest(stops('done', 'working', 'next', 'next')), [2, 2])
  assert.equal(nearest(stops('done', 'done')), undefined)
})

test('the course stays with its crew, then goes to who waits for the owner, then to who works', () => {
  const run = { stops: stops('done', 'working'), at: 2 }, over = { stops: stops('done', 'done') }
  const site = busy('site', 'working', run), bot = busy('bot', 'you', run, { state: 'stopped' }), shop = busy('shop', 'working', run)
  const open = (crews: GraphCrew[], picked?: string, was?: string, now = NOW) => openOne(graphOf(crews), picked, was, now)?.id
  assert.equal(open([site, bot, shop]), 'bot')
  assert.equal(open([site, bot, shop], undefined, 'shop'), 'shop', 'what happens elsewhere does not turn the page')
  assert.equal(open([site, bot, shop], 'site', 'shop'), 'site')
  assert.equal(open([site, shop]), 'site')
  const done = busy('shop', 'done', over, { state: 'done', startedAt: NOW - 5 * MINUTE })
  assert.equal(open([done, site], undefined, 'shop'), 'site', 'its task is over')
  assert.equal(open([done], undefined, 'shop'), 'shop')
  assert.equal(open([done], undefined, 'shop', NOW + 6 * MINUTE), undefined, 'ten minutes later there is nothing to show')
  assert.equal(open([done], 'shop', undefined, NOW + 60 * MINUTE), 'shop', 'but whoever asks for it gets it')
  const waits = { ...done, inbox: [{ id: 't-shop', title: '', state: 'done' as const, at: NOW }] }
  assert.deepEqual(courses(graphOf([waits]), NOW + 600 * MINUTE).map(({ id }) => id), ['shop'], 'unless its work waits for the owner')
  assert.equal(open([three('old')]), undefined, 'a daemon that knows no course')
})

test('stops that have no room lose their names first, then the finished ones become one', () => {
  const many = (count: number, done: number) => Array.from({ length: count }, (_, i) => stop(i + 1, i < done ? 'done' : i === done ? 'working' : 'next'))
  assert.deepEqual(fit(many(7, 2), 3, 1368), { folded: 0 })
  assert.deepEqual(fit(many(12, 5), 6, 800), { folded: 0, names: [4, 6] })
  assert.deepEqual(fit(many(20, 14), 15, 700), { folded: 13, names: [13, 15] })
  assert.deepEqual(fit(many(20, 2), 3, 600), { folded: 0, names: [1, 3], dots: true }, 'one finished is not worth a sum')
  assert.deepEqual(fit(many(20, 12), 13, 330, true), { folded: 12, names: [12, 12], dots: true }, 'a phone')
  assert.deepEqual(fit(many(7, 2), 3, 330, true), { folded: 0, names: [2, 2], dots: true })
  assert.deepEqual(fit(many(7, 2), 3, 352), { folded: 2, names: [2, 2] }, 'beside an open panel only the current one is named, and the marks do not touch')
})

test('a check that was over says that it goes on once more after the corrections', () => {
  const check = stop(5, 'next', { kind: 'check' })
  assert.equal(underStop(check, NOW, 4, true), 'ещё раз')
  assert.equal(underStop(check, NOW, 4), 'ждёт шаг 4')
})

test('a few crews with a wide and low place grow wide themselves', () => {
  const look = (crews: number, aspect: number, stretch?: number) => {
    const made = space(network(demo(crews, NOW)), aspect, undefined, stretch)
    settle(made)
    const size = (axis: 'x' | 'y') => Math.max(...made.bodies.map(body => body[axis])) - Math.min(...made.bodies.map(body => body[axis]))
    return size('x') / size('y')
  }
  assert.ok(look(1, 2.8, 2.4) > 1.8, `${look(1, 2.8, 2.4)}`)
  assert.ok(look(1, 2.8, 2.4) > look(1, 2.8) * 1.2, `${look(1, 2.8, 2.4)} ${look(1, 2.8)}`)
})

// ---------- the talk ----------

const says = (key: string, at: number, more: Partial<TalkRow> = {}): TalkRow => ({ key, at, who: { id: 'b1', name: 'Корзина' }, kind: 'does', text: 'читает проект', ...more })

test('the same deed again and again is one line, and nobody else is counted in', () => {
  const rows = [says('1', 1), says('2', 2), says('3', 3, { who: { id: 'b1', helper: 'h', name: 'Поиск' } }), says('4', 4), says('5', 5, { kind: 'pass', to: { name: 'Письма' }, text: 'Работа готова' }), says('6', 6, { kind: 'pass', to: { name: 'Письма' }, text: 'Работа готова' })]
  assert.deepEqual(linesOf(rows).map(({ key, at, count }) => [key, at, count]), [['1', 2, 2], ['3', 3, 1], ['4', 4, 1], ['5', 5, 1], ['6', 6, 1]])
})

test('the history and the stream meet without a double', () => {
  assert.deepEqual(joined([says('a', 1), says('b', 5)], [says('b', 5, { text: 'правит cart.ts' }), says('c', 3)]).map(({ key, text }) => [key, text]), [['a', 'читает проект'], ['c', 'читает проект'], ['b', 'правит cart.ts']])
})

test('a line of the talk says who speaks and to whom', () => {
  const to = { id: 'b2', name: 'Письма' }
  const end = says('w', 2, { kind: 'says', text: 'Поле готово' }), pass = says('p', 3, { kind: 'pass', to: { id: 'lead', name: 'Ведущий' }, text: 'Поле…', whole: 'Поле готово.' })
  assert.deepEqual(linesOf([end, pass]).map(({ key }) => key), ['p'], 'what is handed over is not said twice')
  assert.deepEqual(linesOf([{ ...end, who: { id: 'b1', helper: 'h', name: 'Поиск' } }, pass]).map(({ key }) => key), ['w', 'p'], 'a helper is somebody else')
  assert.deepEqual(told(says('1', 1)), { who: 'Корзина', text: 'Читает проект' })
  assert.deepEqual(told(says('1', 1, { kind: 'thinks', text: 'Меняю порядок' })), { who: 'Корзина', how: 'думает', text: 'Меняю порядок' })
  assert.deepEqual(told(says('1', 1, { kind: 'thinks', text: '' })), { who: 'Корзина', text: 'Думает' }, 'the words are not given, and none are made up')
  assert.deepEqual(told(says('1', 1, { kind: 'asks', to, text: 'Найди сумму' })), { who: 'Корзина', to: 'Письма', text: 'Просит: найди сумму' })
  assert.deepEqual(told(says('1', 1, { kind: 'asks', to, text: 'API проверь' })).text, 'Просит: API проверь')
  assert.deepEqual([told(says('1', 1, { kind: 'owner', text: 'не трогай' })), told(says('1', 1, { kind: 'note', text: 'пауза' }))], [{ who: 'Вы', text: 'не трогай' }, { who: 'baton', text: 'Пауза' }])
})

test('what has gone from hand to hand is told once, with those before it', () => {
  const crew = crewOf('a', [member('lead', 'lead', 'done', { title: 'Ведущий' }), member('b1', 'builder', 'working', { title: 'Корзина' })],
    [{ from: 'lead', to: 'b1', kind: 'flow', count: 2, at: 9, last: { at: 9, text: 'План: 2 части', whole: 'Скидки, Корзина' } }])
  const row = (at: number, text: string): TalkRow => ({ key: `p:lead:b1:${at}`, at, who: { id: 'lead', name: 'Ведущий' }, to: { id: 'b1', name: 'Корзина' }, kind: 'pass', text })
  assert.deepEqual(passesOf(crew, [row(4, 'Старый план'), row(9, 'План: 2 части'), says('1', 5)]).map(({ at, from, to, text, whole }) => [at, from, to, text, whole]),
    [[9, 'Ведущий', 'Корзина', 'План: 2 части', 'Скидки, Корзина'], [4, 'Ведущий', 'Корзина', 'Старый план', undefined]])
})

test('fresh words go to whoever they are about, and the numbers are of the whole step', () => {
  const helper = (id: string, more: Partial<Helper> = {}): Helper => ({ id, name: id, state: 'working', since: 1, ...more })
  const graph = graphOf([crewOf('a', [member('lead', 'lead'), member('b1', 'builder', 'working', { task: 's1', signalAt: 5, spent: { tokens: 90_000 }, helpers: [helper('h1')], helped: 4 })])])
  const builder = graph.crews[0]!.members[1]!
  const task = graph.crews[0]!.task = { id: 'r', title: 'x', state: 'running', step: 'Работа', startedAt: 1, spent: { tokens: 100_000 }, course: { stops: [{ n: 1, id: 's1', kind: 'build', title: 'x', state: 'working', spent: { tokens: 90_000 } }] } }
  apply(graph, [{ step: 's1', voice: { kind: 'thinks', text: 'Так', at: 8 }, spent: { tokens: 89_000 } }, { step: 'gone', voice: { kind: 'says', text: 'нет', at: 9 } }])
  assert.deepEqual([builder.voice!.text, builder.signalAt, builder.spent!.tokens], ['Так', 8, 89_000], 'the exact number is less than the estimate was')
  apply(graph, [{ step: 's1', spent: { tokens: 95_000 } }, { step: 's1', helper: helper('h1', { state: 'done' }) }, { step: 's1', helper: helper('h2') }])
  assert.deepEqual([builder.voice!.text, builder.spent!.tokens, builder.helpers!.map(({ id, state }) => [id, state]), builder.helped], ['Так', 95_000, [['h1', 'done'], ['h2', 'working']], 5])
  assert.deepEqual([task.spent!.tokens, task.course!.stops[0]!.spent!.tokens], [105_000, 95_000], 'the task grows with its member')
})

test('words between crews: told, asked, answered, and what has come of them', () => {
  const row = (more: Partial<TalkRow>) => says('n5', 1, { who: { name: 'Память' }, to: { name: 'Таблица' }, kind: 'pass', text: 'Поле sum', ...more })
  assert.deepEqual(told(row({})), { who: 'Память', to: 'Таблица', text: 'Поле sum' })
  assert.deepEqual([told(row({ kind: 'asks' })).text, told(row({ kind: 'answers' })).text], ['Спрашивает: Поле sum', 'Отвечает: Поле sum'])
  assert.deepEqual([told(row({ mark: 'waits' })).fate, told(row({ mark: 'held' })).fate], ['ждёт следующую задачу', 'сверх предела, никого не отвлекло'])
  assert.deepEqual(joined([row({ mark: 'waits' })], [row({})]).map(({ key, mark }) => [key, mark]), [['n5', undefined]], 'the row that comes again takes the place of the old one')
  const crew = demo(1).crews[0]!
  assert.deepEqual(passesOf(crew, [row({ kind: 'asks', whole: 'Поле sum уже есть?' })]).filter(({ key }) => key === 'n5').map(({ from, to, text, whole }) => [from, to, text, whole]), [['Память', 'Таблица', 'Спрашивает: Поле sum', 'Спрашивает: Поле sum уже есть?']])
})

test('the lines that are meant for baton are not shown as words of the agent', () => {
  const entry = (text: string): JournalEntry => ({ at: 1, leg: 1, agent: 'a', kind: 'text', text })
  assert.deepEqual(timeline([entry('BATON: TELL «Память» поле'), entry('- **BATON: ASK «Память» когда?**'), entry('`BATON: ANSWER 3 да`'), entry('Готово')], [], id => id).map(({ text }) => text), ['Готово'])
})

test('the invented crew with several at once: who works, who waits for whom, and the roles of the owner', () => {
  const graph = enliven(together(demo(1, NOW))), crew = graph.crews[0]!, { course } = crew.task!
  const own = () => crew.members.flatMap(({ own, state }) => own ? [`${own} ${state}`] : [])
  assert.deepEqual([course!.now, course!.stops.map(({ after }) => after)], [[2, 3, 4], [undefined, [], [], [], [2, 3], undefined, undefined, undefined]])
  assert.deepEqual([crew.members.find(({ title }) => title === 'Мастер писем')!.after, own()], [['builder:shop1', 'builder:shop2'], ['painter working', 'lawyer idle', 'tester next']])
  const settings = demoSettings(graph), { role, made } = settings('shop', { title: 'Переводчик' }, true)
  assert.deepEqual([made.at(-1), own().at(1)], [{ id: role, title: 'Переводчик', duty: '' }, 'lawyer idle'])
  settings('shop', { roles: { lawyer: null } })
  assert.deepEqual(own(), ['painter working', `${role} idle`, 'tester next'])
})

test('invented words between crews: the last lies on the link, a silenced link says nothing, the owner is told who has not heard', () => {
  const graph = demo(9), words = demoWords(graph), desk = demoDesk(graph, words), ask = (method: string, path: string, body = {}): any => desk(method, path, new URLSearchParams(), body)
  const { crews: [from, to], row } = words.next(1)!, link = graph.links.find(link => link.from === from && link.to === to)!
  assert.deepEqual([link.last!.id, link.last!.text.length <= 28, link.last!.whole], [1, true, row.whole ?? row.text])
  assert.deepEqual(ask('GET', `/api/links/${link.id}/news`).rows, [row])
  for (const { id } of graph.links) ask('PATCH', `/api/links/${id}`, { talk: false })
  assert.deepEqual([words.next(), link.quiet, graph.links.some(({ note }) => note)], [undefined, true, true], 'the notes stay')
  const { heard, idle } = ask('POST', '/api/say', { crews: graph.crews.map(({ id }) => id), text: 'стоп' })
  assert.deepEqual([heard.length > 0, heard.length + idle.length], [true, graph.crews.length])
})
