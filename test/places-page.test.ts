import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import type { Outside } from '../src/external.ts'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { Graph } from '../src/types.ts'
import { crewNow, serve } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// What the owner has put in its place stays there: the page with the service of web/demo.ts, and once with the real one.

const home = process.env.BATON_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'baton-places-')))
process.env.HOME = join(home, 'home')
mkdirSync(process.env.HOME)

let demo: ReturnType<typeof serve>
let chrome: Awaited<ReturnType<typeof openChrome>>
const asked: { method: string, path: string, body: any }[] = []
before(async () => {
  if (!hasChrome) return
  demo = serve(0, (method, path, body) => { asked.push({ method, path, body }) })
  await once(demo.server, 'listening')
  chrome = await openChrome()
})
after(async () => {
  if (!hasChrome) return
  await chrome?.close() // it may not have started
  demo.server.closeAllConnections()
  demo.server.close()
})

type Spot = { x: number, y: number }
type Spots = Record<string, Spot>
const DESK = [1440, 900] as const, still = `document.getElementById('graph').dataset.still && document.querySelector('[data-id]')?.offsetWidth`
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))
const rest = async (page: Page) => { await pause(150); await page.until(still) }
// The page forgets the query, by which web/demo.ts knows its worlds.
const reload = async (page: Page, key: string) => { await page.run(`delete document.getElementById('graph').dataset.still; location.href = '/ui?${key}#code'`); await rest(page) }

/** Circles, helpers and names of crews, in points of the window. */
const spots = (page: Page) => page.run<Spots>(`Object.fromEntries([...document.querySelectorAll('#graph [data-id]')].map(node => {
  const { left, right, top, bottom } = node.getBoundingClientRect()
  return [node.dataset.id, { x: (left + right) / 2, y: (top + bottom) / 2 }]
}))`)
const circles = async (page: Page) => Object.fromEntries(Object.entries(await spots(page)).filter(([id]) => id.includes('/') && !id.includes('#')))
const gap = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y)
/** Who stands elsewhere, whatever the camera does: the picture is laid over the old one by two of its circles. */
function moved(old: Spots, now: Spots, [one, two] = ['shop/lead', 'site/lead'], room = 3): string[] {
  const k = gap(old[one]!, old[two]!) / gap(now[one]!, now[two]!)
  return Object.keys(old).filter(id => now[id] && gap({ x: (now[id].x - now[one]!.x) * k, y: (now[id].y - now[one]!.y) * k }, { x: old[id]!.x - old[one]!.x, y: old[id]!.y - old[one]!.y }) > room)
}
/** The same for the very points of the window. */
const shifted = (old: Spots, now: Spots) => Object.keys(old).filter(id => now[id] && gap(old[id]!, now[id]) > 2)

async function drag(page: Page, id: string, dx: number, dy: number): Promise<void> {
  const { x, y } = (await spots(page))[id]!
  await page.press(x, y)
  for (const part of [0.2, 0.6, 1]) await page.moveTo(x + dx * part, y + dy * part)
  await page.release(x + dx, y + dy)
  await rest(page)
}

interface World { graph: Graph, outside: Outside[], key: string, change(edit: (graph: Graph) => void): Promise<void> }
let turn = 0
const open = (key: string, [width, height]: readonly [number, number] = DESK) => chrome.open(`http://127.0.0.1:${(demo.server.address() as AddressInfo).port}/ui?${key}#code`, width, height)
function check(name: string, body: (page: Page, world: World) => Promise<void>, query = 'old=1'): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 120_000 }, async () => {
    const key = `n=3&live=0&attention=0&sources=0&sessions=0&${query}&places=${++turn}`, { graph, outside, streams } = demo.world(key)
    const page = await open(key)
    const change = async (edit: (graph: Graph) => void) => {
      edit(graph)
      graph.at++
      for (const stream of streams) stream.write('event: task\ndata: {}\n\n')
      await page.until(`document.getElementById('graph').dataset.at === '${graph.at}'`)
      await rest(page)
    }
    try {
      await rest(page)
      await until(() => streams.size > 0, 'the stream of events')
      await page.run(`document.getElementById('learnt').click()`)
      await rest(page)
      asked.length = 0
      await body(page, { graph, outside, key, change })
    } finally {
      await page.close()
    }
  })
}
const puts = () => asked.filter(({ path }) => path.startsWith('/api/places'))
// With an end, or a failed test would keep the process alive.
async function until(ready: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 15_000; !ready(); await pause(20)) if (Date.now() > end) assert.fail(`never came: ${what}`)
}
const saved = (count = 1) => until(() => puts().length >= count, `${count} requests about places`)
const extra = (graph: Graph, id: string) => { const [crew] = graph.crews; crew!.members.push({ ...crew!.members[1]!, id, title: 'Новый' }) }

check('a circle stays where it was dropped, nobody else moves, and a reload changes nothing', async (page, { key }) => {
  const old = await circles(page), at = old['shop/reviewer']!
  // to where nobody is covered
  const [dx, dy] = Array.from({ length: 72 }, (_, i) => [Math.cos(i / 12 * Math.PI) * (90 + 20 * Math.floor(i / 24)), Math.sin(i / 12 * Math.PI) * (90 + 20 * Math.floor(i / 24))] as const)
    .find(([dx, dy]) => at.y + dy > 150 && at.y + dy < 780 && Object.entries(old).every(([id, spot]) => id === 'shop/reviewer' || gap(spot, { x: at.x + dx, y: at.y + dy }) > 95))!
  await drag(page, 'shop/reviewer', dx, dy)
  const now = await circles(page)
  assert.ok(gap(now['shop/reviewer']!, { x: at.x + dx, y: at.y + dy }) < 2, JSON.stringify([at, now['shop/reviewer']]))
  assert.deepEqual(shifted(old, now).filter(id => id !== 'shop/reviewer'), [])
  await saved()
  await pause(600)
  assert.equal(puts().length, 1, 'one drop is one request')
  await reload(page, key)
  assert.deepEqual(shifted(now, await circles(page)), [])
})

check('the name of a crew and its lead take the whole crew along, and the others stay', async page => {
  for (const [id, dx, dy] of [['shop', -60, 50], ['shop/lead', 50, -40]] as const) {
    const old = await circles(page)
    await drag(page, id, dx, dy)
    const now = await circles(page)
    for (const one of Object.keys(old)) {
      const by = one.startsWith('shop/') ? { x: dx, y: dy } : { x: 0, y: 0 }
      assert.ok(gap(now[one]!, { x: old[one]!.x + by.x, y: old[one]!.y + by.y }) < 2, `${id}: ${one}`)
    }
  }
})

check('while nothing is placed a reload keeps the picture too, and nothing is sent', async (page, { change, key }) => {
  await change(graph => extra(graph, 'builder:next'))
  const old = await circles(page)
  await reload(page, key)
  assert.deepEqual(moved(old, await circles(page)), [])
  assert.equal(puts().length, 0)
})

check('new agents and new crews come around those who stand', async (page, { change }) => {
  await drag(page, 'shop/reviewer', -120, 80)
  const old = await circles(page)
  await change(graph => extra(graph, 'builder:next'))
  const more = await circles(page)
  assert.deepEqual(moved(old, more), [])
  const [lead, came] = [more['shop/lead']!, more['shop/builder:next']!]
  for (const id of Object.keys(more)) if (id.startsWith('site/') || id.startsWith('bot/')) assert.ok(gap(more[id]!, lead) > 0 && gap(came, lead) < gap(more[id]!, came) + 400)
  assert.ok(gap(came, lead) < 260, `beside his own: ${gap(came, lead)}`)

  await change(graph => { graph.crews.push(crewNow('fresh', 'Новая')) })
  const all = await circles(page)
  assert.deepEqual(moved(more, all), [])
  const ids = Object.keys(all)
  for (const a of ids) for (const b of ids) if (a < b) assert.ok(gap(all[a]!, all[b]!) > 18, `${a} lies on ${b}`)

  // The next task has people of its own, and the crew has not gone anywhere.
  await change(graph => { const [crew] = graph.crews; crew!.members = crew!.members.filter(({ id }) => ['lead', 'reviewer'].includes(id)); extra(graph, 'builder:other') })
  await change(graph => { graph.crews = graph.crews.filter(({ id }) => id !== 'bot') })
  const last = await circles(page)
  assert.deepEqual(moved(all, last), [])
  assert.ok(gap(last['shop/builder:other']!, last['shop/lead']!) < 260)
})

check('another browser and a window of another shape show the same places', async (page, { key }) => {
  await drag(page, 'shop/reviewer', -120, 80)
  await drag(page, 'site', 40, 60)
  await saved(2)
  const old = await circles(page)
  for (const size of [DESK, [900, 1100], [390, 844]] as const) {
    const other = await open(key, size)
    try {
      await rest(other)
      assert.deepEqual(moved(old, await circles(other)), [], size.join())
      assert.ok(Object.values(await circles(other)).every(({ x, y }) => x > 0 && y > 0 && x < size[0] && y < size[1]), 'the camera shows them all')
    } finally {
      await other.close()
    }
  }
  await page.say('Emulation.setDeviceMetricsOverride', { width: 700, height: 1100, deviceScaleFactor: 1, mobile: false })
  await rest(page)
  assert.deepEqual(moved(old, await circles(page)), [], 'the window has been turned')
})

check('a page that is open follows the last drop of another one', async (page, { key }) => {
  const other = await open(key)
  try {
    await rest(other)
    await drag(page, 'shop', -50, 60)
    await saved()
    await pause(700)
    await rest(other)
    assert.deepEqual(moved(await circles(page), await circles(other)), [])
    await drag(other, 'shop/reviewer', -90, 70)
    await saved(2)
    await pause(700)
    await rest(page)
    assert.deepEqual(moved(await circles(other), await circles(page)), [])
  } finally {
    await other.close()
  }
})

check('a drop on another crew links the two, and the one in the hand goes home', async page => {
  const old = await circles(page), { x, y } = old['site/lead']!, from = old['shop/reviewer']!
  await drag(page, 'shop/reviewer', x - from.x, y - from.y)
  await pause(600)
  assert.deepEqual(asked.map(({ method, path }) => `${method} ${path}`), ['POST /api/links'])
  await rest(page)
  assert.ok(gap((await circles(page))['shop/reviewer']!, from) < 60, 'it is back among its own')
})

check('a crew dropped over another one makes it give way as a whole', async page => {
  const old = await circles(page), from = old['shop/lead']!
  // beside a circle of the other crew and not on it: that would link them
  const mates = Object.entries(old).filter(([id]) => id.startsWith('site/')).map(([, at]) => at), middle = { x: mates.reduce((sum, { x }) => sum + x, 0) / mates.length, y: mates.reduce((sum, { y }) => sum + y, 0) / mates.length }
  const free = Array.from({ length: 400 }, (_, i) => ({ x: middle.x - 100 + i % 20 * 10, y: middle.y - 100 + Math.floor(i / 20) * 10 }))
    .filter(at => Object.entries(old).every(([id, spot]) => id.startsWith('shop/') || gap(at, spot) > 52)).sort((a, b) => gap(a, middle) - gap(b, middle))[0]!
  await drag(page, 'shop/lead', free.x - from.x, free.y - from.y)
  const now = await circles(page), site = Object.keys(old).filter(id => id.startsWith('site/'))
  if (asked.some(({ path }) => path === '/api/links')) assert.fail('it was linked')
  assert.deepEqual(moved(Object.fromEntries(site.map(id => [id, old[id]!])), now, [site[0]!, site[1]!]), [], 'its people keep together')
  const ids = Object.keys(now)
  for (const a of ids) for (const b of ids) if (a < b) assert.ok(gap(now[a]!, now[b]!) > 18, `${a} lies on ${b}`)
})

const menu = async (page: Page, { x, y }: Spot, text: string) => {
  await page.other(x, y)
  const item = `[...document.querySelectorAll('[role=menu] [role^=menuitem]')].find(node => node.textContent.includes('${text}'))`
  await page.until(item)
  await page.run(`${item}.click()`)
}

check('«Расставить заново» forgets one crew, or everybody', async (page, { key, graph }) => {
  const first = await circles(page)
  await drag(page, 'shop/reviewer', -120, 80)
  await drag(page, 'site/reviewer', 60, 70)
  await saved(2)
  const old = await circles(page)
  await menu(page, (await spots(page)).shop!, 'Расставить заново')
  await saved(3)
  await pause(600)
  await rest(page)
  assert.deepEqual(Object.entries(graph.places ?? {}).filter(([, [, , hand]]) => hand).map(([id]) => id).sort(), ['site', 'site/reviewer'])
  const now = await circles(page)
  assert.deepEqual(moved(old, now, ['site/lead', 'site/reviewer']).filter(id => !id.startsWith('shop/')), [], 'the others stay')
  assert.ok(moved(old, now, ['site/lead', 'site/reviewer']).some(id => id.startsWith('shop/')))

  const taken = Object.values(await spots(page)), empty = Array.from({ length: 500 }, (_, i) => ({ x: 200 + i % 25 * 40, y: 250 + Math.floor(i / 25) * 25 })).sort((a, b) => Math.min(...taken.map(at => gap(b, at))) - Math.min(...taken.map(at => gap(a, at))))[0]!
  await menu(page, empty, 'Расставить заново')
  await saved(4)
  await pause(600)
  await rest(page)
  assert.deepEqual(graph.places, {})
  assert.deepEqual(moved(first, await circles(page), undefined, 8), [], 'as the page has arranged them by itself')
  const other = await open(key)
  try {
    await rest(other)
    assert.deepEqual(moved(first, await circles(other), undefined, 8), [])
  } finally {
    await other.close()
  }
})

check('places from before are taken over once', async (page, { graph, key }) => {
  const old = await page.run<{ spots: Record<string, [number, number]> }>(`JSON.parse(sessionStorage.getItem('baton-places-now') ?? localStorage.getItem('baton-places'))`)
  old.spots['shop/reviewer'] = [old.spots['shop/lead']![0] - 130, old.spots['shop/lead']![1] - 90]
  await page.run(`sessionStorage.removeItem('baton-places-now'); localStorage.setItem('baton-places', ${JSON.stringify(JSON.stringify({ ...old, shape: 1 }))})`)
  await reload(page, key)
  await saved()
  await page.until(`localStorage.getItem('baton-places') === null`)
  assert.deepEqual(graph.places!['shop/reviewer']!.slice(0, 2), [-130, -90])
  assert.equal(graph.places!.shop![2], 1)
  await reload(page, key)
  assert.equal(puts().length, 1)
})

check('a drop made while the service is away is told when it is back', async (page, { graph }) => {
  await page.run(`window.real = fetch; window.fetch = (url, ...rest) => String(url).includes('places') ? Promise.reject(new TypeError('off')) : real(url, ...rest)`)
  await drag(page, 'shop/reviewer', -120, 80)
  const old = await circles(page)
  await pause(300)
  assert.equal(puts().length, 0)
  await page.run(`window.fetch = real; document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))`)
  await saved()
  await pause(500)
  await rest(page)
  assert.equal(graph.places!['shop/reviewer']![2], 1)
  assert.deepEqual(shifted(old, await circles(page)), [])
})

check('with the live work on the screen a dropped crew stays too', async (page, { change, key }) => {
  await drag(page, 'shop/reviewer', -100, 40)
  await drag(page, 'site/lead', 50, 40)
  const old = await circles(page)
  await change(graph => extra(graph, 'builder:next'))
  assert.deepEqual(moved(old, await circles(page)), [])
  await reload(page, key)
  assert.deepEqual(moved(old, await circles(page)), [])
}, 'helpers=2')

test('the real service keeps the places over its own restart, for any browser', { skip: !hasChrome && 'needs Google Chrome', timeout: 120_000 }, async () => {
  const folders = ['one', 'two', 'three'].map(name => join(home, 'home', name))
  for (const folder of folders) mkdirSync(folder)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ crews: Object.fromEntries(['shop', 'site', 'bot'].map((id, i) => [id, { name: id, project: folders[i] }])) }))
  const [{ ensureToken, startServer }, { openStore }, { Health }, { Live }] = await Promise.all([import('../src/server.ts'), import('../src/store.ts'), import('../src/health.ts'), import('../src/live.ts')])
  const start = async (port = 0) => {
    const store = openStore(join(home, 'baton.db'))
    const server = await startServer({ store, health: new Health(store), live: new Live(store), engine: {}, protocols: {}, runner: { tick() {} } } as any, { port })
    return { port: server.port, async stop() { await server.close(); store.close() } }
  }
  const token = ensureToken()
  const enter = async (port: number) => {
    const { url } = await (await fetch(`http://127.0.0.1:${port}/api/ui`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).json() as { url: string }
    const page = await chrome.open(url, ...DESK)
    await rest(page)
    return page
  }
  let service = await start(), page: Page | undefined
  try {
    page = await enter(service.port)
    await drag(page, 'shop/reviewer', -110, 60)
    await drag(page, 'bot', 40, 50)
    await pause(600)
    const old = await circles(page), { port } = service
    await service.stop()
    service = await start(port)
    await page.until(`document.getElementById('link').hidden`)
    await rest(page)
    assert.deepEqual(shifted(old, await circles(page)), [])
    const other = await enter(port)
    assert.deepEqual(moved(old, await circles(other)), [])
    await other.close()
  } finally {
    await page?.close()
    await service.stop()
  }
})

check('a session that begins on its own finds a free place, and the crews do not move', async (page, { outside }) => {
  const old = await circles(page)
  for (const id of ['a', 'b']) {
    outside.push({ id, source: 'Claude Code', parent: null, project: 'checkout', title: `Сессия ${id}`, agent: '', model: '', state: 'busy', updated: 1, tool: 'Bash' })
    await page.until(`document.querySelector('[data-id="resource:session:${id}"]')`)
    await rest(page)
    assert.deepEqual(moved(old, await circles(page)), [])
  }
  outside.length = 0
  await page.until(`!document.querySelector('[data-id="resource:session:a"]')`)
  await rest(page)
  assert.deepEqual(moved(old, await circles(page)), [])
})
