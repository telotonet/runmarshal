import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { pageFile } from '../src/ui.ts'
import type { Graph, GraphMember, Helper, NodeState } from '../src/types.ts'
import { canvasFile, demo, enliven } from '../web/demo.ts'
import { cloth, hug, hull, inkOn, levels, loners, loopOf, loudness, network, settle, space, within, type MenuTarget, type Network } from '../web/graph.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// ---------- the grid, the loop and the outlines without a browser ----------

test('the step of the grid stays pleasant at any zoom and never jumps', () => {
  const seen = (k: number, step: number) => levels(k).find(level => Math.abs(level.step - step) < step * 0.03)?.share ?? 0
  for (let k = 0.08; k < 5; k *= 1.02) {
    const all = levels(k)
    assert.ok(Math.abs(all.reduce((sum, { share }) => sum + share, 0) - 1) < 0.02, `${k}`)
    for (const { step, share } of all) {
      assert.ok(step >= 12 && step <= 48)
      assert.ok(Math.abs(seen(k * 1.02, step * 1.02) - share) < 0.1, `${step} at ${k}`)
    }
    // the dots belong to the world: every level is a whole number of halvings
    const halvings = Math.log2(all[0]!.step / k / 24)
    assert.ok(Math.abs(halvings - Math.round(halvings)) < 1e-9)
  }
})

test('the grid is seen in both themes, and quieter than the thinnest line of a team', () => {
  const css = readFileSync(new URL('../web/graph.css', import.meta.url), 'utf8')
  const [ground, grid, line] = ['ground', 'grid', 'line'].map(name => new RegExp(`--${name}: light-dark\\((#\\w+), (#\\w+)\\)`).exec(css)!.slice(1).map(colour => [1, 3, 5].reduce((sum, at) => sum + parseInt(colour.slice(at, at + 2), 16), 0) / 3))
  for (const theme of [0, 1]) {
    const far = (colour: number[]) => Math.abs(colour[theme]! - ground![theme]!)
    assert.ok(far(grid!) > 30 && far(grid!) < far(line!), `${far(grid!)} ${far(line!)}`)
  }
})

const around = (x: number, y: number, r: number, count = 24) => Array.from({ length: count }, (_, i) => ({ x: x + r * Math.cos(i / count * 2 * Math.PI), y: y + r * Math.sin(i / count * 2 * Math.PI) }))

test('a loop of the hand keeps its shape, a straight one is a rectangle', () => {
  const ring = around(100, 100, 80)
  assert.equal(loopOf(ring), ring)
  assert.ok(within({ x: 100, y: 100 }, ring) && !within({ x: 35, y: 35 }, ring))
  const box = loopOf([{ x: 0, y: 0 }, { x: 52, y: 30 }, { x: 120, y: 76 }, { x: 200, y: 120 }])
  assert.ok(within({ x: 190, y: 5 }, box) && within({ x: 5, y: 115 }, box) && !within({ x: 210, y: 60 }, box))
})

test('only among many crews does one of a single circle go without the name of its agent', () => {
  const net = (many: number): Network => ({ edges: [], services: [], groups: Array.from({ length: many }, (_, i) => ({ id: `c${i}`, name: '', colour: 0 })),
    nodes: Array.from({ length: many }, (_, i) => ({ id: `c${i}/lead`, crew: `c${i}`, lines: 0 })).concat({ id: 'c0/b', crew: 'c0', lines: 0 }) })
  assert.equal(loners(net(12)).size, 0)
  assert.deepEqual([loudness(true, 'done'), loudness(true, 'working'), loudness(true, 'you'), loudness(false, 'done')], [0.6, 1, 1, 1])
  assert.deepEqual([loners(net(13)).size, loners(net(13)).has('c0')], [12, false])
})

test('an outline is one calm figure around its crews, and leaves the others out', () => {
  const crew = (x: number, y: number) => hull(around(x, y, 60)), shape = (points: { x: number, y: number }[]) => ({ points, r: 0 })
  const outline = (own: { x: number, y: number }[], strangers: { x: number, y: number }[]) => {
    const [mine, others] = [own, strangers].map(list => list.map(({ x, y }) => crew(x, y))) as [{ x: number, y: number }[][], { x: number, y: number }[][]]
    return hug(cloth(mine, strangers, others.map(shape), 20), others.map(shape), 20, mine.map(shape))
  }
  const bends = (line: { x: number, y: number }[]) => line.filter((b, i) => { const a = line.at(i - 4)!, c = line[(i + 4) % line.length]!; return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) > 40 }).length

  // Nobody between them: no hole in the middle of three, and no bays at the edge.
  for (const own of [[{ x: 0, y: 0 }, { x: 400, y: 0 }], [{ x: 0, y: 0 }, { x: 420, y: 40 }, { x: 200, y: 360 }], [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 400 }, { x: 0, y: 400 }]]) {
    const lines = outline(own, [])
    assert.equal(lines.length, 1)
    const sides = [lines[0]!, lines[0]!.toReversed()].map(bends)
    assert.equal(Math.min(...sides), 0, 'it only ever turns one way')
    for (const { x, y } of own) for (const point of crew(x, y)) assert.ok(within(point, lines[0]!))
  }

  // Around one who stands in the middle it goes from three sides.
  const ring = outline([{ x: 0, y: 0 }, { x: 500, y: 0 }, { x: 500, y: 500 }, { x: 0, y: 500 }], [{ x: 250, y: 250 }])
  assert.equal(ring.length, 1)
  for (const point of crew(250, 250)) assert.ok(!within(point, ring[0]!))

  // A stranger between two parts the outline, and never lies inside.
  const parted = outline([{ x: 0, y: 0 }, { x: 400, y: 0 }], [{ x: 200, y: 0 }])
  assert.equal(parted.length, 2)
  for (const point of crew(200, 0)) assert.ok(!parted.some(line => within(point, line)))

  // A crew inside has a hole of its own, a spare AI has none.
  const corners = [[-250, -250], [250, -250], [250, 250], [-250, 250]].map(([x, y]) => ({ x: x!, y: y! })), frame = corners.map((corner, i) => shape([corner, corners[(i + 1) % 4]!]))
  assert.deepEqual([shape(crew(0, 0)), { points: [{ x: 0, y: 0 }], r: 12 }].map(inner => hug(frame, [inner], 20).length), [2, 1])

  // Too close: the stranger is still left out, and nobody of its own is.
  const near = shape(crew(110, 0)), tight = hug([shape(crew(0, 0))], [near], 20, [{ points: [{ x: 45, y: 0 }], r: 12 }])
  assert.ok(within({ x: 56, y: 0 }, tight[0]!) && !within({ x: 80, y: 0 }, tight[0]!))
})

test('a crew whose place the owner has shown stands there, and the others make room', () => {
  const first = space(network(demo(3, 0)), 1.6)
  settle(first)
  const known = new Map(first.bodies.map(body => [body.id, body])), taken = known.get('shop/lead')!
  const next = space(network(demo(4, 0)), 1.6, id => known.get(id)), fresh = next.bodies.filter(({ id }) => !known.has(id) && next.bodies.find(body => body.id === id)!.group < next.groups)
  const crew = fresh.filter(({ id }) => id.split('/')[0] === fresh[0]!.id.split('/')[0]), middle = (axis: 'x' | 'y') => crew.reduce((sum, body) => sum + body[axis], 0) / crew.length
  const shift = { x: taken.x + 60 - middle('x'), y: taken.y - middle('y') }
  for (const body of next.bodies) body.free = false
  for (const body of crew) Object.assign(body, { x: body.x + shift.x, y: body.y + shift.y, free: true, fixed: true })
  next.heat = 0.5
  settle(next)
  assert.ok(Math.hypot(middle('x') - taken.x - 60, middle('y') - taken.y) < 5)
  for (const [i, a] of next.bodies.entries()) for (const b of next.bodies.slice(i + 1)) assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > a.r + b.r, `${a.id} lies on ${b.id}`)
})

test('two of a bunch remembered in one place part, and the others only make room', () => {
  const first = space(network(demo(3, 0)), 1.6)
  settle(first)
  const known = new Map(first.bodies.map(({ id, x, y }) => [id, { x, y }])), [a, b] = first.bodies.filter(({ id }) => id.startsWith('site/'))
  assert.equal(space(network(demo(3, 0)), 1.6, id => known.get(id)).heat, 0, 'a good picture is left alone')
  known.set(b!.id, known.get(a!.id)!)
  const next = space(network(demo(3, 0)), 1.6, id => known.get(id))
  settle(next)
  for (const body of next.bodies) if (body.group !== a!.group) assert.ok(Math.hypot(body.x - known.get(body.id)!.x, body.y - known.get(body.id)!.y) < 15, body.id)
  const [c, d] = [a!, b!].map(({ id }) => next.bodies.find(body => body.id === id)!)
  assert.ok(Math.hypot(c!.x - d!.x, c!.y - d!.y) > c!.r + d!.r)
})

// ---------- the hands, in a real browser ----------

let crews = 3
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url!, 'http://localhost'), file = pageFile(pathname) ?? canvasFile(pathname)
  if (file) return void res.writeHead(200, file.headers).end(file.body)
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(demo(crews)))
})
let chrome: Awaited<ReturnType<typeof openChrome>>
before(async () => {
  if (!hasChrome) return
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  chrome = await openChrome()
})
after(async () => {
  if (!hasChrome) return
  await chrome.close()
  server.closeAllConnections()
  server.close()
})

interface Point { x: number, y: number }
const [DESK, PHONE] = [[1440, 900], [390, 844]] as const
function check(name: string, [width, height]: readonly [number, number], query: string, body: (page: Page) => Promise<void>, count = 3): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 60_000 }, async () => {
    crews = count
    const page = await chrome.open(`http://127.0.0.1:${(server.address() as AddressInfo).port}/canvas?${query}`, width, height)
    try {
      await rest(page)
      await body(page)
    } finally {
      await page.close()
    }
  })
}
const rest = (page: Page) => page.until(`window.canvas && document.querySelector('[data-id]')?.offsetWidth && document.getElementById('graph').dataset.still`)
const spots = (page: Page, kind = 'id') => page.run<Record<string, Point>>(`Object.fromEntries([...document.querySelectorAll('#graph [data-${kind}]')].map(node => {
  const { left, right, top, bottom } = node.getBoundingClientRect()
  return [node.dataset.${kind}, { x: (left + right) / 2, y: (top + bottom) / 2 }]
}))`)
const told = (page: Page, name: string) => page.run<any[][]>(`canvas.calls.filter(([name]) => name === '${name}').map(([, ...given]) => given)`)
const forget = (page: Page) => page.run(`canvas.calls.length = 0`)
const SHIFT = 8, CTRL = 2
async function mouse(page: Page, type: 'Pressed' | 'Moved' | 'Released', { x, y }: Point, { modifiers = 0, button = 'left' } = {}): Promise<void> {
  await page.say('Input.dispatchMouseEvent', { type: `mouse${type}`, x, y, button, buttons: type === 'Released' ? 0 : button === 'right' ? 2 : 1, clickCount: 1, modifiers })
}
async function click(page: Page, at: Point, more = {}): Promise<void> {
  await mouse(page, 'Pressed', at, more)
  await mouse(page, 'Released', at, more)
}
async function path(page: Page, points: Point[], more = {}): Promise<void> {
  await mouse(page, 'Pressed', points[0]!, more)
  for (const point of points.slice(1)) await mouse(page, 'Moved', point, more)
  await mouse(page, 'Released', points.at(-1)!, more)
}
// Far from everything that can be pressed.
async function empty(page: Page, width = 1440, height = 900): Promise<Point> {
  const all = [...Object.values(await spots(page)), ...Object.values(await spots(page, 'link'))]
  const room = ({ x, y }: Point) => Math.min(...all.map(p => Math.hypot(p.x - x, p.y - y)))
  return Array.from({ length: 1200 }, (_, i) => ({ x: 20 + i % 40 * (width - 40) / 40, y: 20 + Math.floor(i / 40) * (height - 40) / 30 })).reduce((best, p) => room(p) > room(best) ? p : best)
}
const menus = async (page: Page) => (await told(page, 'menu')).map(([target, at]) => ({ ...target as MenuTarget, at: at as Point }))
const settled = async (page: Page) => { await new Promise(done => setTimeout(done, 120)); await rest(page) }

check('the right button asks for the menu of what is under it, and the browser keeps its own to itself', DESK, 'areas=1', async page => {
  const at = await spots(page), links = await spots(page, 'link'), areas = await spots(page, 'area')
  await page.run(`addEventListener('contextmenu', event => { window.prevented = (window.prevented ?? 0) + event.defaultPrevented })`)
  const link = Object.values(links)[0]!
  for (const spot of [at['shop/lead']!, at.shop!, at['resource:model:subq/savant']!, link, areas.sale!, await empty(page)]) await click(page, spot, { button: 'right' })
  const asked = await menus(page)
  assert.deepEqual(asked.map(({ kind, ids }) => [kind, ids]), [
    ['member', ['shop/lead']], ['crew', ['shop']], ['spare', ['resource:model:subq/savant']], ['link', ['l1', 'l1-back']], ['area', ['sale']], ['empty', []],
  ])
  assert.ok(Math.hypot(asked[0]!.at.x - at['shop/lead']!.x, asked[0]!.at.y - at['shop/lead']!.y) < 1)
  assert.equal(await page.run('window.prevented'), 6)
  assert.deepEqual(await told(page, 'select'), [])
  // a click on the name of an area selects nothing
  await click(page, areas.sale!)
  assert.deepEqual(await told(page, 'select'), [])
})

check('the name of a service has a menu when it is seen', DESK, '', async page => {
  await page.run(`canvas.view.reveal('resource:model:subq/savant'); canvas.view.zoom(2)`)
  await settled(page)
  const { x, y } = (await spots(page))['resource:model:subq/savant']!
  for (const dy of [-34, -30, -26, 26, 30, 34, 40]) await click(page, { x, y: y + dy }, { button: 'right' })
  const service = (await menus(page)).find(({ kind }) => kind === 'service')
  assert.ok(service, JSON.stringify(await menus(page)))
  assert.deepEqual(service.ids, ['resource:model:subq/savant'])
})

check('ctrl and a click is the right button on a Mac, and does not take the circle', DESK, '', async page => {
  const { 'shop/lead': lead } = await spots(page)
  await mouse(page, 'Pressed', lead!, { modifiers: CTRL })
  await mouse(page, 'Moved', { x: lead!.x + 60, y: lead!.y }, { modifiers: CTRL })
  await mouse(page, 'Released', { x: lead!.x + 60, y: lead!.y }, { modifiers: CTRL })
  if (process.platform === 'darwin') {
    assert.deepEqual((await menus(page)).map(({ ids }) => ids), [['shop/lead']])
    assert.deepEqual((await spots(page))['shop/lead'], lead)
  }
  assert.deepEqual(await told(page, 'select'), [])
})

check('the keyboard asks for the menu of the focused circle, and nothing asks twice', DESK, '', async page => {
  await page.run(`document.querySelector('[data-id="shop/lead"]').focus()`)
  await page.key('ContextMenu', 93)
  await page.say('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F10', windowsVirtualKeyCode: 121, modifiers: SHIFT })
  await page.say('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F10', windowsVirtualKeyCode: 121, modifiers: SHIFT })
  assert.deepEqual((await menus(page)).map(({ kind, ids }) => [kind, ids]), [['member', ['shop/lead']], ['member', ['shop/lead']]])
  // the mouse is heard again after it
  await click(page, (await spots(page))['site/lead']!, { button: 'right' })
  assert.equal((await menus(page)).length, 3)
})

check('a finger that rests asks for the menu, one that moves or goes up does not', PHONE, '', async page => {
  const { 'shop/lead': lead } = await spots(page), wait = (ms: number) => new Promise(done => setTimeout(done, ms))
  await page.touch('touchStart', [lead!])
  await page.touch('touchMove', [{ x: lead!.x + 30, y: lead!.y + 10 }])
  await wait(600)
  await page.touch('touchEnd', [])
  await settled(page)
  const next = (await spots(page))['shop/lead']!
  await page.touch('touchStart', [next])
  await wait(100)
  await page.touch('touchEnd', [])
  await wait(500)
  assert.deepEqual(await menus(page), [])
  await forget(page)
  await settled(page)
  const last = (await spots(page))['shop/lead']!
  await page.touch('touchStart', [last])
  await wait(650)
  await page.touch('touchEnd', [])
  assert.deepEqual((await menus(page)).map(({ kind, ids }) => [kind, ids]), [['member', ['shop/lead']]])
  assert.deepEqual(await told(page, 'select'), [])
  // a second finger is a zoom
  await page.touch('touchStart', [last])
  await page.touch('touchStart', [last, { x: last.x + 80, y: last.y + 80 }])
  await wait(600)
  await page.touch('touchEnd', [])
  assert.equal((await menus(page)).length, 1)
})

const loopAround = (points: Point[], room = 45) => {
  const [x, y] = [points.reduce((sum, p) => sum + p.x, 0) / points.length, points.reduce((sum, p) => sum + p.y, 0) / points.length]
  return around(x, y, Math.max(...points.map(p => Math.hypot(p.x - x, p.y - y))) + room, 30)
}
const crewSpots = async (page: Page, crew: string) => Object.entries(await spots(page)).filter(([id]) => id.startsWith(`${crew}/`))
const ringed = (page: Page) => page.run<string[]>(`[...document.querySelectorAll('#graph [aria-pressed=true]')].map(node => node.dataset.id).sort()`)

check('a loop drawn with Shift gathers a set, and the empty place or Escape lets it go', DESK, '', async page => {
  const people = await crewSpots(page, 'site'), ids = people.map(([id]) => id).sort(), before = await spots(page)
  await path(page, loopAround(people.map(([, spot]) => spot)), { modifiers: SHIFT })
  assert.deepEqual((await told(page, 'pick')).map(([ids]) => ids.toSorted()), [ids])
  assert.deepEqual(await ringed(page), ids)
  assert.deepEqual(await spots(page), before) // the graph has stayed
  // one more, and whole: what is done with a set is done with whole crews
  const shop = (await crewSpots(page, 'shop')).map(([id]) => id)
  await click(page, before['shop/lead']!, { modifiers: SHIFT })
  assert.deepEqual(await ringed(page), [...ids, ...shop].sort())
  // the menu of any of them, of their name and of the place between them is about all of them
  for (const spot of [people[0]![1], before.site!]) await click(page, spot, { button: 'right' })
  await click(page, before['bot/lead']!, { button: 'right' })
  assert.deepEqual((await menus(page)).map(({ kind, ids }) => [kind, ids.toSorted()]), [['many', [...ids, ...shop].sort()], ['many', [...ids, ...shop].sort()], ['member', ['bot/lead']]])
  await click(page, people[0]![1], { modifiers: SHIFT })
  assert.deepEqual(await ringed(page), shop.sort())
  // of one crew each keeps its own menu
  await click(page, before['shop/lead']!, { button: 'right' })
  assert.deepEqual((await menus(page)).at(-1)!.ids, ['shop/lead'])
  assert.deepEqual(await told(page, 'select'), [])
  await page.key('Escape', 27)
  assert.deepEqual((await told(page, 'pick')).at(-1), [[]])
  await click(page, before.site!, { modifiers: SHIFT }) // the whole crew by its name
  assert.deepEqual(await ringed(page), ids)
  await click(page, await empty(page))
  assert.deepEqual([await ringed(page), (await told(page, 'pick')).at(-1)], [[], [[]]])
})

check('with the tool a straight drag outlines a rectangle, without it the graph moves', DESK, '', async page => {
  const before = await spots(page), all = Object.values(before), box = [{ x: 4, y: 4 }, { x: Math.max(...all.map(({ x }) => x)) + 30, y: Math.max(...all.map(({ y }) => y)) + 30 }]
  const line = Array.from({ length: 12 }, (_, i) => ({ x: box[0]!.x + (box[1]!.x - box[0]!.x) * i / 11, y: box[0]!.y + (box[1]!.y - box[0]!.y) * i / 11 }))
  await page.run(`canvas.view.outline(true)`)
  await path(page, line)
  assert.equal((await told(page, 'pick'))[0]![0].length, Object.keys(before).filter(id => /[/:]/.test(id)).length)
  await page.run(`canvas.view.outline(false); canvas.view.pick([])`)
  assert.equal((await told(page, 'pick')).length, 1) // the page knows what it has said itself
  const free = await empty(page)
  await path(page, [free, { x: free.x + 20, y: free.y + 5 }, { x: free.x + 40, y: free.y + 10 }])
  const after = await spots(page)
  assert.ok(Math.abs(after['shop/lead']!.x - before['shop/lead']!.x - 40) < 2)
  assert.equal((await told(page, 'pick')).length, 1)
})

check('with the tool a stroke that begins on a circle outlines too and moves nobody', DESK, '', async page => {
  const before = await spots(page), from = before['shop/lead']!
  await page.run(`canvas.view.outline(true)`)
  await path(page, [0, 1, 2, 3, 4, 5].map(i => ({ x: from.x + i * 30, y: from.y + i * 30 })))
  assert.equal((await told(page, 'pick')).length, 1)
  assert.deepEqual(await spots(page), before)
})

check('on a phone the tool outlines with one finger, a tap adds and removes, two fingers still zoom', PHONE, '', async page => {
  const people = await crewSpots(page, 'site'), ids = people.map(([id]) => id).sort(), before = await spots(page)
  await page.run(`canvas.view.outline(true)`)
  const line = loopAround(people.map(([, spot]) => spot), 30)
  await page.touch('touchStart', [line[0]!])
  for (const point of line.slice(1)) await page.touch('touchMove', [point])
  await page.touch('touchEnd', [])
  assert.deepEqual((await told(page, 'pick')).map(([ids]) => ids.filter((id: string) => id.startsWith('site/')).sort()), [ids])
  const crewIds = Object.keys(before).filter(id => id.startsWith('shop/')).sort(), other = loopAround((await crewSpots(page, 'shop')).map(([, spot]) => spot), 30)
  await page.touch('touchStart', [other[0]!])
  for (const point of other.slice(1)) await page.touch('touchMove', [point])
  await page.touch('touchEnd', [])
  const both = (await told(page, 'pick')).at(-1)![0] as string[]
  assert.ok([...ids, ...crewIds].every(id => both.includes(id)), 'the second loop adds')
  await page.run(`canvas.view.pick([])`)
  await page.touch('touchStart', [before['shop/lead']!])
  await page.touch('touchEnd', [])
  assert.deepEqual([await ringed(page), await told(page, 'select')], [crewIds, []], 'the whole crew')
  const [a, b] = [{ x: 60, y: 700 }, { x: 160, y: 760 }]
  await page.touch('touchStart', [a])
  await page.touch('touchStart', [a, b])
  for (const step of [10, 20, 30]) await page.touch('touchMove', [{ x: a.x - step, y: a.y }, { x: b.x + step, y: b.y }])
  await page.touch('touchEnd', [])
  const after = await spots(page), size = (all: typeof before) => Math.hypot(all['shop/lead']!.x - all['bot/lead']!.x, all['shop/lead']!.y - all['bot/lead']!.y)
  assert.ok(size(after) > size(before) * 1.2)
  assert.deepEqual(await ringed(page), crewIds)
})

check('Escape lets go of a loop that is being drawn, and the set stays', DESK, '', async page => {
  await page.run(`canvas.view.pick(['site']); document.getElementById('graph').focus()`)
  const line = loopAround((await crewSpots(page, 'shop')).map(([, spot]) => spot))
  await mouse(page, 'Pressed', line[0]!, { modifiers: SHIFT })
  for (const point of line.slice(1, 20)) await mouse(page, 'Moved', point, { modifiers: SHIFT })
  await page.key('Escape', 27)
  await mouse(page, 'Released', line[20]!, { modifiers: SHIFT })
  assert.deepEqual([(await ringed(page)).length, await told(page, 'pick')], [3, []])
})

check('a set moves as one', DESK, '', async page => {
  const people = await crewSpots(page, 'site'), other = (await spots(page))['bot/lead']!
  await page.run(`canvas.view.pick(['site'])`)
  const [, from] = people[0]!, by = { x: -50, y: 40 }
  await mouse(page, 'Pressed', from)
  for (const part of [0.3, 0.7, 1]) await mouse(page, 'Moved', { x: from.x + by.x * part, y: from.y + by.y * part })
  const now = await spots(page)
  for (const [id, was] of people) assert.ok(Math.hypot(now[id]!.x - was.x - by.x, now[id]!.y - was.y - by.y) < 2, id)
  assert.ok(Math.hypot(now['bot/lead']!.x - other.x, now['bot/lead']!.y - other.y) < 3)
  await mouse(page, 'Released', { x: from.x + by.x, y: from.y + by.y })
  assert.deepEqual([await told(page, 'link'), await told(page, 'select')], [[], []])
})

check('a spare AI that comes back from work stands with its mates, though they have moved', DESK, '', async page => {
  const mates = () => page.run<string[]>(`canvas.graph.spare.ais.filter(({ service }) => !service).map(({ id }) => 'resource:' + id)`), [gone, ...others] = await mates()
  await page.run(`canvas.graph.spare.ais.forEach(ai => { ai.state = 'ok' })`) // who cannot work is not drawn
  const show = (without: boolean, crews: boolean) => page.run(`canvas.view.update({ ...canvas.graph, areas: undefined, links: ${crews} ? canvas.graph.links : [], crews: ${crews} ? canvas.graph.crews : [], spare: { ...canvas.graph.spare, ais: canvas.graph.spare.ais.filter(({ id }) => ${!without} || 'resource:' + id !== '${gone}') } })`)
  for (const [without, crews] of [[false, false], [true, false], [true, true], [false, true]] as const) { await show(without, crews); await settled(page); await settled(page) }
  const now = await spots(page), far = (a: string, b: string) => Math.hypot(now[a]!.x - now[b]!.x, now[a]!.y - now[b]!.y)
  const seen = others.filter(id => now[id])
  assert.ok(now[gone!] && seen.length, 'nobody to compare with')
  assert.ok(Math.min(...seen.map(id => far(gone!, id))) < 160, `${seen.map(id => far(gone!, id))}`)
})

check('who has left the graph has left the set too', DESK, '', async page => {
  await page.run(`canvas.view.pick(['site', 'shop/lead']); canvas.view.update({ ...canvas.graph, crews: canvas.graph.crews.filter(({ id }) => id !== 'site') })`)
  assert.deepEqual((await told(page, 'pick')).at(-1), [(await crewSpots(page, 'shop')).map(([id]) => id)])
})

check('a spare AI given to a circle or to a crew goes back to its place', DESK, '', async page => {
  const id = 'resource:model:subq/savant', hint = () => page.run<string>(`document.querySelector('.hint:not([hidden])')?.textContent`)
  const source = { id: 'jira', crew: 'shop', type: 'jira', who: 'lead', name: 'Jira', seeks: '', how: '', state: 'on', words: '', today: 0, perDay: 3 }
  await page.run(`canvas.view.update({ ...canvas.graph, sources: [${JSON.stringify(source)}] })`)
  await page.until(`document.querySelector('[data-id="shop/source:jira"]')`)
  await settled(page)
  const home = (await spots(page))[id]!
  const texts: string[] = []
  for (const to of ['shop/lead', 'site', 'shop/source:jira']) {
    const start = (await spots(page))[id]!
    await mouse(page, 'Pressed', start)
    for (const part of [0.2, 0.6, 1, 1]) {
      const end = (await spots(page))[to]!
      await mouse(page, 'Moved', { x: start.x + (end.x - start.x) * part, y: start.y + (end.y - start.y) * part })
    }
    texts.push(await hint())
    await mouse(page, 'Released', (await spots(page))[to]!)
    await settled(page)
    const back = (await spots(page))[id]!
    assert.ok(Math.hypot(back.x - home.x, back.y - home.y) < 12, JSON.stringify([home, back]))
  }
  assert.deepEqual(texts, ['Отпустите, чтобы отдать ему роль «Ведущий» в «Магазин мерча»', 'Отпустите, чтобы отдать ему работу в «Сайт студии»', 'Отпустите, чтобы отдать ему роль «Ведущий» в «Магазин мерча»'])
  assert.deepEqual(await told(page, 'assign'), [[id, 'shop/lead'], [id, 'site'], [id, 'shop/lead']], 'a standing work counts as the one whose it is')
  assert.deepEqual(await told(page, 'link'), [])
})

check('Escape in the middle of a drag gives nobody anything and puts all back', DESK, '', async page => {
  for (const [id, to] of [['resource:model:subq/savant', 'shop/lead'], ['site/lead', 'shop/lead']] as const) {
    await settled(page)
    const spot = await spots(page), start = spot[id]!, end = spot[to]!
    await mouse(page, 'Pressed', start)
    for (const part of [0.2, 0.6, 1, 1]) await mouse(page, 'Moved', { x: start.x + (end.x - start.x) * part, y: start.y + (end.y - start.y) * part })
    await page.key('Escape', 27)
    await mouse(page, 'Released', end)
    await settled(page)
    const back = (await spots(page))[id]!
    assert.ok(Math.hypot(back.x - start.x, back.y - start.y) < 12, JSON.stringify([id, start, back]))
  }
  for (const name of ['assign', 'link', 'select']) assert.deepEqual(await told(page, name), [], name)
})

check('a double click on the empty place asks for a new project there', DESK, '', async page => {
  const all = Object.values({ ...await spots(page), ...await spots(page, 'link') }), room = (p: Point) => Math.min(...all.map(({ x, y }) => Math.hypot(p.x - x, p.y - y)))
  const free = Array.from({ length: 600 }, (_, i) => ({ x: 300 + i % 30 * 28, y: 250 + Math.floor(i / 30) * 20 })).reduce((best, p) => room(p) > room(best) ? p : best)
  await page.run(`canvas.view.zoom(1)`) // from now on the picture is his own, and does not go back to show everything
  await click(page, free)
  await click(page, free)
  const [[world]] = await told(page, 'new') as [[Point]]
  // and the place is the one that place() understands: the crew comes there and nobody else moves
  const before = await spots(page)
  await page.run(`{
    const { graph, view } = canvas, own = structuredClone(graph.crews[2])
    own.id = 'fresh'; own.name = 'Новый проект'
    view.place('fresh', ${JSON.stringify(world)})
    view.update({ ...graph, crews: [...graph.crews, own] })
  }`)
  await rest(page)
  const after = await spots(page), team = Object.entries(after).filter(([id]) => id.startsWith('fresh/')).map(([, spot]) => spot)
  const middle = { x: team.reduce((sum, p) => sum + p.x, 0) / team.length, y: team.reduce((sum, p) => sum + p.y, 0) / team.length }
  assert.ok(team.length === 3 && Math.hypot(middle.x - free.x, middle.y - free.y) < 25, JSON.stringify([middle, free]))
  // the others only step aside from it
  for (const id of ['shop/lead', 'bot/lead', 'site/lead']) {
    const away = (p: Point) => Math.hypot(p.x - free.x, p.y - free.y)
    assert.ok(away(after[id]!) > away(before[id]!) - 12, `${id} ${away(before[id]!)} ${away(after[id]!)}`)
  }
})

check('a crew that has come before its place is known goes there', DESK, '', async page => {
  await page.run(`canvas.view.place('site', { x: 0, y: 0 })`)
  await settled(page)
  const centre = async () => { const people = (await crewSpots(page, 'site')).map(([, spot]) => spot); return { x: people.reduce((sum, { x }) => sum + x, 0) / people.length, y: people.reduce((sum, { y }) => sum + y, 0) / people.length } }
  const { x, y } = await centre()
  await page.run(`canvas.view.place('site', { x: 60, y: 0 })`)
  await settled(page)
  const next = await centre()
  assert.ok(next.x - x > 20 && next.x - x > 3 * Math.abs(next.y - y), JSON.stringify([x, y, next])) // the camera may follow a little
})

check('reveal brings a circle to the middle', DESK, '', async page => {
  await page.run(`canvas.view.reveal('bot/lead')`)
  await settled(page)
  const { x, y } = (await spots(page))['bot/lead']!
  assert.ok(Math.hypot(x - 720, y - 450) < 3)
})

check('areas come, change and go, and are there for the keyboard', DESK, '', async page => {
  const list = (areas: object[]) => page.run(`canvas.view.areas(${JSON.stringify(areas)})`)
  assert.deepEqual(await spots(page, 'area'), {})
  await list([{ id: 'shop', name: 'Продажи', crews: ['shop', 'gone'] }]) // an area may be called like a crew
  await rest(page)
  await page.run(`document.querySelector('[data-area=shop]').focus()`)
  await page.key('Enter', 13, '\r')
  assert.deepEqual((await menus(page)).map(({ kind, ids }) => [kind, ids]), [['area', ['shop']]])
  assert.ok((await spots(page)).shop)
  await list([])
  assert.deepEqual(await spots(page, 'area'), {})
})

check('only to look: the grid and the areas are there, the menu, the set and the drops are not', DESK, 'readonly=1&areas=1', async page => {
  const at = await spots(page), free = await empty(page), people = await crewSpots(page, 'site')
  await page.run(`canvas.view.outline(true)`)
  await click(page, at['shop/lead']!, { button: 'right' })
  await path(page, loopAround(people.map(([, spot]) => spot)), { modifiers: SHIFT })
  await click(page, free)
  await click(page, free)
  await path(page, [at['resource:model:subq/savant']!, at['shop/lead']!, at['shop/lead']!])
  for (const name of ['menu', 'pick', 'new', 'assign', 'link']) assert.deepEqual(await told(page, name), [], name)
  assert.deepEqual(await spots(page, 'area'), {})
  // the dots are really there: with and without them the picture differs far from everything
  const pixels = () => page.run<number>(`(() => { const c = document.querySelector('#graph canvas'), d = c.getContext('2d').getImageData(0, 0, 200, 200).data; let n = 0; for (let i = 3; i < d.length; i += 4) n += d[i] > 0; return n })()`)
  await rest(page)
  const dots = await pixels()
  await page.run(`canvas.view.grid('none')`)
  await rest(page)
  assert.ok(dots > 100 + await pixels())
})

// ---------- the live work ----------

test('the number inside a circle is easy to read on every colour of a crew, in both themes and in every state', () => {
  const css = readFileSync(new URL('../web/graph.css', import.meta.url), 'utf8')
  const colour = (name: string) => new RegExp(`--${name}: light-dark\\((#\\w+), (#\\w+)\\)`).exec(css)!.slice(1).map(hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number])
  const light = (parts: number[]) => parts.map(part => part / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!, 0)
  for (const theme of [0, 1]) for (let team = 0; team < 12; team++) for (const vivid of [1, 0.9, 0.62, 0.55, 0.42]) {
    const ground = colour('ground')[theme]!, fill = colour(`team-${team}`)[theme]!.map((part, i) => ground[i]! + (part - ground[i]!) * vivid) as [number, number, number]
    const [dark, bright] = [light(fill), light(inkOn(fill))].sort((a, b) => a - b) as [number, number]
    assert.ok((bright + 0.05) / (dark + 0.05) >= 4.5, `team ${team}, theme ${theme}, ${vivid}`)
  }
})

const ALL = { words: true, helpers: true, passes: true, tokens: true, motion: true }
const enlivened = (count: number, helpers = 2): Graph => enliven(demo(count), helpers)
// Mounts the graph once more, now with the live work, and writes down everything that is written on the canvas: `wrote` is the last frame, `frames` all of them.
async function alive(page: Page, graph: Graph, shown: object | null = ALL, calm = true): Promise<void> {
  await page.run(`window.ready = false; import('/ui/graph.ts').then(({ mountGraph }) => {
    canvas.view.destroy()
    window.wrote = []
    window.frames = []
    const { clearRect, fillText } = CanvasRenderingContext2D.prototype
    CanvasRenderingContext2D.prototype.clearRect = function (x, y, w, h) { if (w > 1) frames.push({ at: performance.now(), texts: window.wrote = [] }); return clearRect.call(this, x, y, w, h) }
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y) { wrote.push([text, x, y]); return fillText.call(this, text, x, y) }
    const calls = [], graph = ${JSON.stringify(graph)}
    const view = mountGraph(document.getElementById('graph'), { shown: ${JSON.stringify(shown)} ?? undefined, onSelect: id => calls.push(['select', id]), onPass: (...given) => calls.push(['pass', ...given]), onMenu: target => calls.push(['menu', target]) })
    window.canvas = { view, graph, calls }
    view.update(graph)
    window.ready = true
  }); 0`)
  await page.until('window.ready')
  if (calm) await rest(page)
  else await page.until(`document.querySelector('[data-id*="/"]')?.offsetWidth`)
}
const texts = (page: Page) => page.run<[string, number, number][]>('wrote')
const written = async (page: Page) => (await texts(page)).map(([text]) => text)
const shot = async (page: Page) => (await page.say('Page.captureScreenshot', { format: 'png' })).data as string
// On a busy Mac the last movement ends late: two the same in a row are a picture that stands. What moves all the time never is.
async function picture(page: Page): Promise<string> {
  let last = await shot(page)
  for (let more = 0; more < 5; more++) {
    const now = await shot(page)
    if (now === last) break
    last = now
  }
  return last
}
const next = (page: Page, change: string) => page.run(`canvas.graph = structuredClone(canvas.graph); (graph => { const shop = graph.crews[0]; ${change} })(canvas.graph); canvas.view.update(canvas.graph)`)
const CART = 'shop/builder:shop2'

check('without the live work asked for, or with a daemon that knows nothing of it, the picture is the old one', DESK, '', async page => {
  const plain = demo(3), full = enliven(structuredClone(plain))
  const shots: string[] = []
  for (const [graph, shown] of [[plain, null], [full, null], [plain, ALL], [full, ALL]] as const) {
    await alive(page, graph, shown)
    shots.push(await picture(page))
  }
  assert.ok(shots[1] === shots[0], 'new fields alone change nothing')
  assert.ok(shots[2] === shots[0], 'an old daemon')
  assert.ok(shots[3] !== shots[0])
})

for (const [width, height] of [DESK, [390, 700]] as const) check(`however many teams there are, no name lies on another or goes behind the edge, ${width} wide`, [width, height], '', async page => {
  const graph = demo(1), shop = graph.crews[0]!
  graph.crews = Array.from({ length: 26 }, (_, i) => ({ ...structuredClone(shop), id: `t${i}`, name: `Долгое название проекта ${i}`, members: shop.members.slice(0, 1).map(member => ({ ...member, id: `t${i}/lead` })), edges: [], sources: undefined })) as typeof graph.crews
  graph.links = []; graph.areas = []; graph.goals = undefined
  await alive(page, graph)
  const names = await page.run<{ text: string, x: number, y: number, w: number }[]>(`(() => {
    return wrote.filter(([text]) => /^Долг/.test(text)).map(([text, x, y]) => ({ text, x, y, w: text.length * 7 }))
  })()`)
  assert.ok(names.length >= 6, `${names.length} names are seen`)
  for (const [i, a] of names.entries()) {
    assert.ok(a.x - a.w / 2 > -8 && a.x + a.w / 2 < width + 8, `${a.text} is on the screen`)
    for (const b of names.slice(i + 1)) assert.ok(Math.abs(a.x - b.x) > (a.w + b.w) / 2 || Math.abs(a.y - b.y) > 14, `${a.text} and ${b.text}`)
  }
})

check('numbers stand in the circles, words under those who are at work, and nobody else is commented on', DESK, '', async page => {
  await alive(page, enlivened(3))
  const words = await written(page)
  assert.ok(words.includes('21') && words.includes('тыс.'), words.join('|'))
  assert.ok(words.some(text => text.startsWith('Думает: Скидка должна')), words.join('|'))
  assert.ok(words.some(text => text.startsWith('Нужны вы. Спрашивает')))
  for (const text of ['Готово', 'Ждёт очереди', 'Отдыхает']) assert.ok(!words.includes(text), text)
  // for the ear everything stays
  assert.match(await page.run(`document.querySelector('[data-id="shop/lead"]').getAttribute('aria-label')`), /Готово.*Токенов: 21 тыс\./)
  await page.run(`canvas.view.shown({ ...${JSON.stringify(ALL)}, words: false, tokens: false, helpers: false })`)
  await settled(page)
  const quiet = await written(page)
  assert.ok(!quiet.some(text => /^Думает|тыс|Поиск мест/.test(text)), quiet.join('|'))
  assert.ok(quiet.includes('Нужны вы'))
  assert.equal(await page.run(`document.querySelectorAll('[data-id*="#"]').length`), 0)
})

check('helpers come and go, and nobody of the crew moves', DESK, '', async page => {
  await alive(page, enlivened(3, 0))
  const before = await spots(page)
  const helper = (i: number, more: Partial<Helper> = {}): Helper => ({ id: `h${i}`, name: `Помощник ${i}`, state: 'working', since: Date.now(), voice: { kind: 'does', text: `читает ${i}.ts`, at: Date.now() }, ...more })
  const come = (list: Helper[]) => page.run(`canvas.view.live(${JSON.stringify(list.map(helper => ({ step: 'shop-builder2', helper })))})`)
  await come([1, 2, 3].map(i => helper(i)))
  await settled(page)
  const after = await spots(page)
  assert.deepEqual(Object.keys(after).filter(id => id.includes('#')), [1, 2, 3].map(i => `${CART}#h${i}`))
  for (const [id, { x, y }] of Object.entries(before)) if (id.includes('/')) assert.deepEqual(after[id], { x, y }, id)
  assert.match(await page.run(`document.querySelector('[data-id="${CART}#h2"]').getAttribute('aria-label')`), /^Помощник 2\. Читает 2\.ts\. Помогает: Мастер корзины$/)
  // a helper is chosen by itself, and has the menu of its agent
  await click(page, after[`${CART}#h2`]!)
  assert.deepEqual(await told(page, 'select'), [[`${CART}#h2`]])
  await click(page, after[`${CART}#h2`]!, { button: 'right' })
  assert.deepEqual((await told(page, 'menu'))[0]![0].ids, [CART])
  // ten of them: four, and how many there are besides
  await come(Array.from({ length: 10 }, (_, i) => helper(i + 1)))
  await settled(page)
  assert.equal(Object.keys(await spots(page)).filter(id => id.includes('#')).length, 4)
  assert.ok((await written(page)).includes('+6'))
  // whoever has finished is seen for a while and leaves by itself
  const from = Date.now()
  await come(Array.from({ length: 10 }, (_, i) => helper(i + 1, i ? { state: 'done', ended: Date.now() } : {})))
  await settled(page)
  assert.ok((await written(page)).includes('+6'))
  await page.until(`document.querySelectorAll('[data-id*="#"]').length === 1`)
  assert.ok(Date.now() - from > 7500 && Date.now() - from < 11_000, `${Date.now() - from}`)
  const last = await spots(page)
  for (const [id, { x, y }] of Object.entries(before)) if (id.includes('/')) assert.deepEqual(last[id], { x, y }, id)
})

check('words stand for four seconds and numbers for two, however often the new ones come', DESK, '', async page => {
  await alive(page, enlivened(1, 0))
  await page.run(`let i = 0; window.talk = setInterval(() => { i++; canvas.view.live([{ step: 'shop-builder2', voice: { kind: 'says', text: 'слово' + i, at: Date.now() }, spent: { tokens: 200000 + i * 1000 } }]) }, 300); 0`)
  await new Promise(done => setTimeout(done, 13_500))
  const changes = await page.run<{ words: number[], numbers: number[] }>(`(() => {
    clearInterval(talk)
    const when = pattern => { let last; return frames.flatMap(({ at, texts }) => { const found = texts.find(([text]) => pattern.test(text))?.[0]; if (!found || found === last) return []; last = found; return [at] }) }
    return { words: when(/слово/), numbers: when(/^2\\d\\d$/) }
  })()`)
  const gaps = (list: number[]) => list.slice(1).map((at, i) => at - list[i]!)
  assert.ok(changes.words.length >= 3 && gaps(changes.words).every(gap => gap > 3900), JSON.stringify(gaps(changes.words)))
  assert.ok(changes.numbers.length >= 5 && gaps(changes.numbers).every(gap => gap > 1900), JSON.stringify(gaps(changes.numbers)))
})

const HAND = `const edge = shop.edges.find(({ from, to }) => from === 'lead' && to === 'builder:shop1'); edge.at = Date.now(); edge.last = { at: edge.at, text: 'План и правила' };`

check('with less motion what is handed over lies on its line for eight seconds, and a press on it opens it', DESK, '', async page => {
  await alive(page, enlivened(3))
  assert.ok(!(await written(page)).includes('План и правила'), 'what was handed over long ago is not news')
  await next(page, HAND)
  await settled(page)
  const from = Date.now(), [, x, y] = (await texts(page)).find(([text]) => text === 'План и правила')!
  await click(page, { x, y })
  assert.deepEqual(await told(page, 'pass'), [['shop', 'lead', 'builder:shop1']])
  assert.deepEqual(await told(page, 'select'), [])
  await page.until(`!wrote.some(([text]) => text === 'План и правила')`)
  assert.ok(Date.now() - from > 7000 && Date.now() - from < 10_000, `${Date.now() - from}`)
})

check('a label comes out at its place while the light goes, and what is sent back has words too', DESK, '', async page => {
  await page.motion()
  await alive(page, enlivened(3))
  await next(page, `${HAND} shop.edges.push({ from: 'reviewer', to: 'builder:shop2', kind: 'back', count: 1, at: Date.now(), last: { at: Date.now(), text: '2 замечания' } })`)
  await new Promise(done => setTimeout(done, 1600))
  const way = await page.run<[number, number][]>(`frames.flatMap(({ texts }) => texts.filter(([text]) => text === 'План и правила').map(([, x, y]) => [x, y]))`)
  const far = Math.hypot(way.at(-1)![0] - way[0]![0], way.at(-1)![1] - way[0]![1])
  assert.ok(far > 2 && far < 16, JSON.stringify([way[0], way.at(-1)]))
  assert.ok((await written(page)).includes('2 замечания'))
})

check('who only waits for the model is calm', DESK, '', async page => {
  await page.motion()
  await alive(page, enlivened(1, 0))
  const pace = async () => { await new Promise(done => setTimeout(done, 1500)); const from = await page.run<number>('frames.length'); await new Promise(done => setTimeout(done, 1500)); return await page.run<number>('frames.length') - from }
  assert.ok(await pace() > 8, 'a circle at work breathes')
  await page.run(`canvas.view.live([{ step: 'shop-builder2', voice: { kind: 'waits', text: 'ждёт ответа модели', at: Date.now() } }])`)
  await new Promise(done => setTimeout(done, 4500)) // until the words before have been read
  assert.ok(await pace() < 5)
  assert.ok((await written(page)).includes('Ждёт ответа модели'))
}, 1)

check('on a phone there are no words at the circles, and helpers are a number', PHONE, '', async page => {
  await alive(page, enlivened(3))
  const words = await written(page)
  assert.ok(words.includes('+2') && words.includes('Нужны вы'), words.join('|'))
  assert.ok(!words.some(text => /Думает|Поиск мест/.test(text)), words.join('|'))
})

// ---------- who works, who waits, and what goes between them ----------

test('a line shows who waits for whoever is at work, and only while he is', () => {
  const shop = (states: Record<string, NodeState>) => {
    const graph = demo(1)
    for (const member of graph.crews[0]!.members) member.state = states[member.id.replace('builder:shop', '')] ?? 'next'
    return network(graph).edges.filter(({ awaits }) => awaits).map(({ a, b, awaits }) => (awaits === 'b' ? [a, b] : [b, a]).map(id => id.replace('shop/', '').replace('builder:shop', '')).join(' > ')).sort()
  }
  assert.deepEqual(shop({ lead: 'working' }), ['lead > 1'])
  assert.deepEqual(shop({ lead: 'done', 1: 'done', 2: 'working' }), ['2 > 3'], 'the reviewer waits for the third one, who has not begun')
  assert.deepEqual(shop({ lead: 'done', 1: 'done', 2: 'waiting' }), [], 'nobody is at work')
  assert.deepEqual(shop({ lead: 'done', 1: 'done', 2: 'done', 3: 'working' }), ['3 > reviewer'], 'the check between them is not a circle')
  assert.deepEqual(shop({ lead: 'done', 1: 'done', 2: 'working', 3: 'working' }), ['2 > reviewer', '3 > reviewer'], 'two at once')
  assert.deepEqual(shop({ lead: 'done', 1: 'done', 2: 'done', 3: 'done', check: 'done', reviewer: 'checking' }), [])
})

const waits = (text: string): Partial<GraphMember> => ({ voice: { kind: 'waits', text, at: Date.now() } })
const LOOKS: [name: string, state: NodeState, more?: Partial<GraphMember>][] = [
  ['works', 'working'], ['checks', 'checking'], ['waits for the model', 'working', waits('ждёт ответа модели')], ['waits for his turn', 'next'], ['paused', 'waiting'],
  ['needs the owner', 'you'], ['failed', 'failed'], ['done', 'done'], ['has nothing to do', 'idle'],
]
for (const [where, shown] of [['with the live work', ALL], ['in Telegram', null]] as const) check(`every state is told from the others without any movement: ${where}`, DESK, '', async page => {
  // the same agent in the same place, only its state is another
  await page.run('window.looks = []')
  for (const [name, state, more] of LOOKS.filter(([, , more]) => shown || !more)) {
    const graph = enlivened(1, 0)
    graph.crews[0]!.members.splice(1)
    Object.assign(graph.crews[0]!.members[0]!, { state, voice: undefined, spent: undefined, signalAt: Date.now(), ...more })
    await alive(page, graph, shown)
    await settled(page)
    const { x, y } = (await spots(page))['shop/lead']!, reach = Math.round((await page.box('[data-id="shop/lead"]')).width / 2 + 14)
    const near = await page.run<string[]>(`(() => {
      const now = document.querySelector('#graph canvas').getContext('2d').getImageData(${Math.round(x - reach)}, ${Math.round(y - reach)}, ${2 * reach}, ${2 * reach}).data
      const alike = looks.filter(([, was]) => { let other = 0; for (let i = 0; i < now.length; i += 4) other += Math.abs(now[i] - was[i]) + Math.abs(now[i + 1] - was[i + 1]) + Math.abs(now[i + 2] - was[i + 2]) > 90; return other < now.length / 4 * 0.02 })
      looks.push(['${name}', now])
      return alike.map(([name]) => name)
    })()`)
    assert.deepEqual(near, [], name)
  }
}, 1)

check('only whoever works, checks or needs the owner moves', DESK, '', async page => {
  await page.motion()
  const graph = enlivened(1, 0), [crew] = graph.crews
  const all: typeof LOOKS = [...LOOKS, ['is silent for long', 'working', { signalAt: Date.now() - 9 * 60_000 }]]
  crew!.members = all.map(([title, state, more], i) => ({ ...crew!.members[1]!, id: `builder:${i}`, task: `s${i}`, title, state, voice: undefined, result: undefined, signalAt: Date.now(), ...more }))
  crew!.edges = []
  await alive(page, graph, ALL, false)
  await new Promise(done => setTimeout(done, 3000)) // until the words have found their places
  // On a busy machine two pictures may show the same moment of a ring, or of the wave.
  const at = await spots(page), pictures = [await picture(page)]
  for (const pause of [300, 430, 570, 710]) {
    await new Promise(done => setTimeout(done, pause))
    pictures.push(await picture(page))
  }
  const moved = await page.run<string[]>(`Promise.all(${JSON.stringify(pictures)}.map(async data => {
    const canvas = document.createElement('canvas'), paper = canvas.getContext('2d'), image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), char => char.charCodeAt(0))]))
    Object.assign(canvas, { width: 1440, height: 900 })
    paper.drawImage(image, 0, 0)
    return paper
  })).then(papers => { window.moved = ${JSON.stringify(all.map(([title], i) => [title, at[`shop/builder:${i}`]!] as const))}.filter(([, { x, y }]) => {
    const [first, ...others] = papers.map(paper => paper.getImageData(x - 26, y - 26, 52, 52).data)
    return others.some(other => other.some((value, i) => value !== first[i]))
  }).map(([title]) => title) }); 0`).then(async () => { await page.until('window.moved'); return page.run<string[]>('window.moved') })
  assert.deepEqual(moved, ['works', 'checks', 'needs the owner'])
}, 1)

const pace = async (page: Page) => { const from = await page.run<number>('frames.length'); await new Promise(done => setTimeout(done, 1500)); return await page.run<number>('frames.length') - from }
check('while an agent waits its helpers are seen at work, and when all wait nothing is drawn', DESK, '', async page => {
  await page.motion()
  const graph = enlivened(1, 2), cart = graph.crews[0]!.members[2]!
  cart.voice = { kind: 'waits', text: 'ждёт двух помощников', at: Date.now() }
  await alive(page, graph, ALL, false)
  await new Promise(done => setTimeout(done, 1500))
  await page.until(`frames.length > ${await page.run<number>('frames.length')} + 30`)
  await page.run(`canvas.view.live(${JSON.stringify(cart.helpers!.map(helper => ({ step: cart.task, helper: { ...helper, state: 'waiting' } })))})`)
  await new Promise(done => setTimeout(done, 5000)) // until the words before have been read
  assert.ok(await pace(page) < 5)
}, 1)

check('what a helper is asked and what it answers stand beside it', DESK, '', async page => {
  await page.motion()
  await alive(page, enlivened(1, 0), ALL, false)
  const helper: Helper = { id: 'h1', name: 'Поиск', asked: 'Найди, где сумма', state: 'working', since: Date.now(), voice: { kind: 'does', text: 'читает total.ts', at: Date.now() } }
  const say = (more: Partial<Helper>) => page.run(`canvas.view.live([${JSON.stringify({ step: 'shop-builder2', helper: { ...helper, ...more } })}])`)
  await say({})
  await page.until(`wrote.some(([text]) => text === 'Найди, где сумма')`)
  await page.until(`wrote.some(([text]) => text === 'Читает total.ts')`)
  await say({ state: 'done', ended: Date.now(), result: 'Сумма в total.ts' })
  await page.until(`wrote.some(([text]) => text === 'Сумма в total.ts')`)
}, 1)

const AT_ONCE = `const now = Date.now(); for (const [id, from, to, text] of [['shop', 'lead', 'builder:shop1', 'План и правила'], ['bot', 'lead', 'builder:bot1', 'Вся задача'], ['site', 'lead', 'builder:site1', 'Новый план']]) {
  const edge = graph.crews.find(crew => crew.id === id).edges.find(edge => edge.from === from && edge.to === to); edge.at = now; edge.last = { at: now, text } }`
check('several hand-overs at once go out one after another, and each has its words', DESK, '', async page => {
  await page.motion()
  await alive(page, enlivened(3, 0), ALL, false)
  await new Promise(done => setTimeout(done, 1200))
  await next(page, AT_ONCE)
  await new Promise(done => setTimeout(done, 3200))
  const first = await page.run<number[]>(`['План и правила', 'Вся задача', 'Новый план'].map(words => frames.find(({ texts }) => texts.some(([text]) => text === words))?.at)`)
  assert.ok(first.every(Boolean), JSON.stringify(first))
  assert.ok(first[1]! - first[0]! > 150 && first[2]! - first[1]! > 150, JSON.stringify(first))
  for (const text of ['План и правила', 'Вся задача', 'Новый план']) assert.ok((await written(page)).includes(text), text)
})

check('whoever is handed something lights up when it comes to him, and not before', DESK, '', async page => {
  await page.motion()
  await alive(page, enlivened(1, 0), ALL, false)
  await new Promise(done => setTimeout(done, 1500))
  const { x, y } = (await spots(page))['shop/builder:shop1']!
  // over the middle of the circle, where nothing but its own colour is
  await page.run(`window.shine = []; window.watch = () => { const d = document.querySelector('#graph canvas').getContext('2d').getImageData(${Math.round(x)}, ${Math.round(y - 12)}, 3, 3).data; shine.push([performance.now(), d[0] + d[1] + d[2]]); requestAnimationFrame(watch) }; watch()`)
  await new Promise(done => setTimeout(done, 200))
  const from = await page.run<number>('performance.now()')
  await next(page, HAND)
  await new Promise(done => setTimeout(done, 3500))
  const shine = await page.run<[number, number][]>('shine'), usual = shine[0]![1], lit = shine.filter(([, sum]) => sum > usual + 40)
  assert.ok(lit.length, 'it never lights up')
  assert.ok(lit[0]![0] - from > 1300 && lit.at(-1)![0] - from < 3200, JSON.stringify([lit[0]![0] - from, lit.at(-1)![0] - from]))
  assert.equal(shine.at(-1)![1], usual)
}, 1)

check('words of two hand-overs that go out of one circle never touch, and none stands at the line of the other', DESK, '', async page => {
  await page.motion()
  await alive(page, enlivened(3), ALL, false)
  await new Promise(done => setTimeout(done, 1500))
  const from = await page.run<number>('frames.length')
  await next(page, `for (const [to, text] of [['builder:shop3', 'Письма после оплаты'], ['reviewer', 'Вся задача']]) {
    let edge = shop.edges.find(edge => edge.from === 'lead' && edge.to === to && edge.kind === 'flow'); if (!edge) shop.edges.push(edge = { from: 'lead', to, kind: 'flow', count: 0 })
    edge.count++; edge.at = Date.now(); edge.last = { at: edge.at, text } }`)
  await new Promise(done => setTimeout(done, 3500))
  type At = { x: number, y: number } | undefined
  const pairs = await page.run<[At, At][]>(`frames.slice(${from}).map(({ texts }) => ['Письма после оплаты', 'Вся задача'].map(words => { const found = texts.find(([text]) => text === words); return found && { x: found[1], y: found[2] - 4 } }))`)
  const both = pairs.filter((pair): pair is [NonNullable<At>, NonNullable<At>] => Boolean(pair[0] && pair[1]))
  assert.ok(both.length > 5)
  const HALF = [70, 40, 11] as const // the half of each label and of its height
  assert.deepEqual(both.filter(([a, b]) => Math.abs(a.x - b.x) < HALF[0] + HALF[1] - 4 && Math.abs(a.y - b.y) < 2 * HALF[2] - 2), [])
  const at = await spots(page), lead = at['shop/lead']!, [letters, whole] = both.at(-1)!
  const touches = ({ x, y }: { x: number, y: number }, half: number, to: { x: number, y: number }) => Array.from({ length: 101 }, (_, i) => ({ x: lead.x + (to.x - lead.x) * i / 100, y: lead.y + (to.y - lead.y) * i / 100 })).some(p => Math.abs(p.x - x) < half && Math.abs(p.y - y) < HALF[2])
  assert.ok(!touches(letters, HALF[0], at['shop/reviewer']!), 'the letters are not at the line of the reviewer')
  assert.ok(!touches(whole, HALF[1], at['shop/builder:shop3']!), 'the whole task is not at the line of the master of letters')
}, 1)

check('what was handed over while the tab was in the background does not play when he comes back', DESK, '', async page => {
  await page.motion()
  await alive(page, enlivened(1, 0), ALL, false)
  await new Promise(done => setTimeout(done, 1500))
  await next(page, HAND)
  await page.until(`wrote.some(([text]) => text === 'План и правила')`)
  const away = (hidden: boolean) => page.run<number>(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden} }); document.dispatchEvent(new Event('visibilitychange')); frames.length`)
  const from = await away(true)
  await new Promise(done => setTimeout(done, 10_500))
  const back = await away(false)
  assert.ok(back - from < 3, 'nobody draws for a tab that is not seen')
  await new Promise(done => setTimeout(done, 600))
  assert.ok(!await page.run(`frames.slice(${back} + 1).some(({ texts }) => texts.some(([text]) => text === 'План и правила'))`))
}, 1)

for (const [where, size] of [['a wide window', DESK], ['a phone', PHONE]] as const) check(`from the farthest every circle still has a place of its own, and no helper lies over it: ${where}`, size, '', async page => {
  await alive(page, enlivened(10))
  for (let i = 0; i < 12; i++) await page.run('canvas.view.zoom(0.5)')
  await settled(page)
  const all = Object.entries(await spots(page)).filter(([id]) => id.includes('/'))
  assert.ok(!all.some(([id]) => id.includes('#')), 'the helpers are a number now')
  const crowded = all.flatMap(([a, p], i) => all.slice(i + 1).filter(([, q]) => Math.hypot(p.x - q.x, p.y - q.y) < 12).map(([b]) => `${a} ${b}`))
  assert.deepEqual(crowded, [])
}, 1)
