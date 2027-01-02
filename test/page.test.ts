import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { Graph, Handover } from '../src/types.ts'
import { pageFile } from '../src/ui.ts'
import { CONNECTIONS, decided, demo, demoAis, demoHandover, demoPlaces, demoResult, demoSettings, demoSources, demoThrough, demoTicket, demoTrackers, PLANS } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// What only a real page can show. The daemon is replaced with a graph that the test changes by hand.
let graph: Graph
let settings: ReturnType<typeof demoSettings>
let through: ReturnType<typeof demoThrough>
let sources: ReturnType<typeof demoSources> | undefined
let handover: Partial<Handover> = {}
let trackers = demoTrackers()
let ticket: ReturnType<typeof demoTicket> | undefined
let calls: { method: string, path: string, body: any }[] = []
const streams = new Set<ServerResponse>()
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url!, 'http://localhost')
  const file = pageFile(pathname)
  if (file) return void res.writeHead(200, file.headers).end(file.body)
  let text = ''
  for await (const piece of req) text += piece
  if (req.method !== 'GET') calls.push({ method: req.method!, path: pathname, body: text ? JSON.parse(text) : undefined })
  if (pathname === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': ok\n\n')
    streams.add(res)
    return void res.on('close', () => streams.delete(res))
  }
  let status = 200, answer: object = pathname === '/ui/login' ? { token: 'page' } : pathname === '/api/graph' ? graph : { ok: true }
  try {
    if (pathname === '/api/settings' && req.method === 'GET') answer = settings(searchParams.get('crew') ?? undefined)
    if (pathname.endsWith('/result')) answer = demoResult(graph, decodeURIComponent(pathname.split('/')[3]!))
    if (pathname.endsWith('/connections')) answer = CONNECTIONS
    if (pathname === '/api/ais') answer = demoAis(settings(searchParams.get('crew') ?? undefined))
    if (pathname === '/api/plans') answer = PLANS
    if (pathname === '/api/through') answer = through(text ? JSON.parse(text) : undefined)
    if (pathname.endsWith('/handover')) answer = { ...demoHandover(graph, decodeURIComponent(pathname.split('/')[3]!)), ...handover }
    const [, , kind, id, action] = pathname.split('/')
    if (kind === 'places') answer = demoPlaces(graph, req.method!, id ?? '', text ? JSON.parse(text) : {})
    if (kind === 'trackers') answer = trackers(req.method!, id, action)
    if (ticket && id === ticket.id && !action && req.method === 'GET') answer = { task: ticket }
    if (kind === 'sources') answer = sources!(req.method!, id, action, text ? JSON.parse(text) : undefined)
    else if (req.method === 'PATCH') answer = { settings: settings(pathname.match(/crews\/(.+)/)?.[1], JSON.parse(text)) }
  } catch (error) {
    [status, answer] = [400, { error: { message: (error as Error).message } }]
  }
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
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

const [DESK, PHONE] = [[1440, 900], [375, 812]] as const
function check(name: string, crews: number, [width, height]: readonly [number, number], body: (page: Page) => Promise<void>): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 60_000 }, async () => {
    graph = demo(crews, Date.now(), false)
    settings = demoSettings(graph)
    through = demoThrough()
    handover = {}
    sources = undefined
    ticket = undefined
    trackers = demoTrackers()
    const page = await chrome.open(`http://127.0.0.1:${(server.address() as AddressInfo).port}/ui#code`, width, height)
    try {
      await rest(page)
      // the stream opens after the first picture, and an event before it would be lost
      while (!streams.size) await new Promise(done => setTimeout(done, 10))
      calls = [] // but the login
      await body(page)
    } finally {
      await page.close()
      while (streams.size) await new Promise(done => setTimeout(done, 10))
    }
  })
}

// The buttons get their places with the first frame that has a graph.
const rest = (page: Page) => page.until(`document.getElementById('graph').dataset.still && (document.querySelector('[data-id]')?.offsetWidth || document.body.classList.contains('bare'))`)

// The page says which graph it has drawn.
async function change(page: Page, edit: (graph: Graph) => void): Promise<void> {
  edit(graph)
  graph.at++
  for (const stream of streams) stream.write('event: task\ndata: {}\n\n')
  await page.until(`document.getElementById('graph').dataset.at === '${graph.at}'`)
}

interface Circle { id: string, x: number, y: number, left: number, right: number, top: number, bottom: number }
const isSpare = ({ id }: Circle) => id.startsWith('resource:')
// Everything that can be pressed on the graph: circles of agents, spare ones and names of crews.
const all = (page: Page) => page.run<Circle[]>(`[...document.querySelectorAll('#graph [data-id]')].map(node => {
  const { left, right, top, bottom } = node.getBoundingClientRect()
  return { id: node.dataset.id, left, right, top, bottom, x: (left + right) / 2, y: (top + bottom) / 2 }
})`)
// Asked for in the menu of the empty place. The page reads the wish when it opens.
async function spareOnes(page: Page): Promise<void> {
  await page.run(`localStorage.setItem('baton-spare', 'yes'); delete document.getElementById('graph').dataset.still; location.reload()`)
  await page.until(`document.querySelector('[data-id^="resource:"]')`)
  await rest(page)
}
async function openAside(page: Page): Promise<void> {
  await page.run(`document.getElementById('settings').click()`)
  await page.until(`[...document.querySelectorAll('#panel button')].some(node => node.textContent === 'Почему')`)
  await page.run(`[...document.querySelectorAll('#panel button')].find(node => node.textContent === 'Почему').click()`)
}
const people = async (page: Page) => (await all(page)).filter(circle => !isSpare(circle) && circle.id.includes('/'))
async function at(page: Page, id: string): Promise<Circle> {
  return (await all(page)).find(circle => circle.id === id) ?? assert.fail(`no ${id} on the graph`)
}
const far = (a: Circle, b: Circle) => Math.hypot(a.x - b.x, a.y - b.y)

async function click(page: Page, id: string): Promise<void> {
  const { x, y } = await at(page, id)
  await page.press(x, y)
  await page.release(x, y)
}
const title = (page: Page) => page.run<string>(`document.querySelector('#panel:not([hidden]) h2')?.textContent`)

// The other circle may move away from the one that comes, so the hand follows it.
async function drag(page: Page, from: string, to: string): Promise<void> {
  const start = await at(page, from)
  await page.press(start.x, start.y)
  for (const part of [0.1, 0.4, 0.7, 1, 1, 1]) {
    const end = await at(page, to)
    await page.moveTo(start.x + (end.x - start.x) * part, start.y + (end.y - start.y) * part)
  }
  const { x, y } = await at(page, to)
  await page.release(x, y)
}
const panelText = (page: Page) => page.run<string>(`document.getElementById('panel').textContent`)
const linkCalls = () => calls.filter(call => call.path.startsWith('/api/links'))
const settle = () => new Promise(done => setTimeout(done, 300))

check('one circle is one agent, and the check of a project is not an agent', 6, DESK, async page => {
  const expected = graph.crews.flatMap(crew => crew.members.filter(member => member.role !== 'check').map(member => `${crew.id}/${member.id}`))
  assert.deepEqual((await people(page)).map(circle => circle.id).sort(), expected.sort())
  assert.deepEqual((await all(page)).filter(isSpare), [], 'nobody without a work')
  const idle = graph.spare.ais.find(({ id, state }) => state === 'ok' && !graph.crews.some(({ members }) => members.some(({ by }) => by === id)))!
  await change(page, () => { idle.busy = true })
  assert.deepEqual((await all(page)).filter(isSpare).map(circle => circle.id), [`resource:${idle.id}`], 'who works for no crew is at work too')
})

check('a click opens what was clicked', 3, DESK, async page => {
  await spareOnes(page)
  await click(page, 'shop/lead')
  await page.until(`!document.getElementById('panel').hidden`)
  assert.deepEqual([await title(page), await page.run(`document.querySelector('#panel button.up').textContent`)], ['Ведущий', 'Магазин мерча'])
  await rest(page)
  await click(page, 'site')
  await page.until(`document.querySelector('#panel h2')?.textContent === 'Сайт студии'`)
  assert.match(await page.run(`document.getElementById('panel').textContent`), /Проверка проекта: все 48 тестов прошли/)
  assert.equal(await page.run(`document.querySelectorAll('#panel .person').length`), 3)
  await rest(page)
  await click(page, 'resource:model:subq/savant')
  await page.until(`document.querySelector('#panel h2')?.textContent === 'Savant'`)
  assert.match(await page.run(`document.getElementById('panel').textContent`), /Сервис SubQ/)
})

check('an agent dragged to another team links the two', 3, DESK, async page => {
  await drag(page, 'shop/lead', 'site/lead')
  await page.until(`!document.getElementById('toast').hidden`)
  assert.deepEqual(linkCalls().map(({ method, body }) => [method, body]), [['POST', { from: 'shop', to: 'site' }]])
})

check('a team waits for the hand, also when it is linked already', 3, DESK, async page => {
  await page.motion()
  const start = await at(page, 'bot/lead'), known = await at(page, 'shop/lead'), other = await at(page, 'site/lead')
  const hint = () => page.run<string>(`document.querySelector('.hint:not([hidden])')?.textContent`)
  await page.press(start.x, start.y)
  for (const end of [known, other, known]) {
    for (const part of [0.2, 0.4, 0.6, 0.8, 1]) await page.moveTo(start.x + (end.x - start.x) * part, start.y + (end.y - start.y) * part)
    await settle()
    assert.equal(await hint(), end === known ? 'Эти команды уже связаны' : 'Отпустите, чтобы связать с «Сайт студии»')
  }
  await page.release(known.x, known.y)
  await settle()
  assert.deepEqual(linkCalls(), [])
})

check('an agent dragged inside its own team links nothing', 3, DESK, async page => {
  await drag(page, 'shop/lead', 'shop/reviewer')
  await settle()
  assert.deepEqual(linkCalls(), [])
  assert.equal(await title(page), undefined)
})

check('teams are linked and parted from the panel', 3, DESK, async page => {
  await click(page, 'shop')
  await page.until(`document.querySelector('#panel .rows')`)
  assert.match(await page.run(`document.querySelector('#panel .rows').textContent`), /В курсе друг друга: «Бот записи»/)
  await page.run(`document.querySelector('#panel .rows button').click()`)
  await page.until(`document.getElementById('toast').textContent === 'Команды больше не связаны'`)
  assert.deepEqual(linkCalls().map(({ method, path }) => [method, path]), [['DELETE', '/api/links/l1'], ['DELETE', '/api/links/l1-back']])
  await page.run(`[...document.querySelectorAll('#panel .pick')].find(node => node.textContent === 'Сайт студии').click()`)
  await page.until(`document.getElementById('toast').textContent.includes('в курсе друг друга')`)
  assert.deepEqual(linkCalls().at(-1)!.body, { from: 'shop', to: 'site' })
})

check('the wheel and the buttons bring the graph closer', 3, DESK, async page => {
  const size = async () => far(await at(page, 'shop/lead'), await at(page, 'site/lead'))
  const before = await size()
  await page.wheel(720, 450, -400)
  await settle()
  const near = await size()
  assert.ok(near > before * 1.1, `${before} ${near}`)
  await page.run(`document.getElementById('farther').click()`)
  await settle()
  assert.ok(await size() < near)
  await page.run(`document.getElementById('all').click()`)
  await settle()
  assert.ok(Math.abs(await size() - before) < before * 0.1)
})

check('two fingers bring the graph closer on a phone, one moves it', 3, PHONE, async page => {
  const [a, b] = [await at(page, 'shop/lead'), await at(page, 'site/lead')]
  // an empty place, so that the finger takes the graph and not a circle
  const circles = await all(page)
  const free = [...Array(600).keys()].map(i => ({ x: 40 + i % 20 * 15, y: 200 + Math.floor(i / 20) * 15 }))
    .toSorted((p, q) => Math.min(...circles.map(c => Math.hypot(c.x - q.x, c.y - q.y))) - Math.min(...circles.map(c => Math.hypot(c.x - p.x, c.y - p.y))))[0]!
  await page.touch('touchStart', [free])
  for (const step of [1, 2, 3, 4]) await page.touch('touchMove', [{ x: free.x + step * 10, y: free.y + step * 10 }])
  await page.touch('touchEnd', [])
  const moved = await at(page, 'shop/lead')
  assert.ok(moved.x - a.x > 15 && moved.y - a.y > 15, `moved by ${moved.x - a.x}, ${moved.y - a.y}`)
  await page.touch('touchStart', [{ x: 160, y: 400 }, { x: 210, y: 400 }])
  for (const step of [1, 2, 3, 4]) await page.touch('touchMove', [{ x: 160 - step * 20, y: 400 }, { x: 210 + step * 20, y: 400 }])
  await page.touch('touchEnd', [])
  assert.ok(far(await at(page, 'shop/lead'), await at(page, 'site/lead')) > far(a, b) * 1.5)
  assert.deepEqual([calls, await title(page)], [[], undefined])
})

for (const [name, size] of [['a desktop', DESK], ['a phone', PHONE]] as const) {
  check(`words and buttons at the edges cover no circle on ${name}`, 10, size, async page => {
    await change(page, graph => { graph.attention = demo(10).attention })
    await settle()
    await rest(page)
    const [top, bottom] = [(await page.box('#attention')).bottom, (await page.box('#controls')).y]
    for (const circle of await all(page)) assert.ok(circle.y > top && circle.y < bottom, `${circle.id} at ${circle.y}, free from ${top} to ${bottom}`)
  })

  check(`the panel does not hide the chosen circle on ${name}`, 6, size, async page => {
    const [phone, circles] = [size === PHONE, await people(page)]
    const { id } = circles.toSorted((a, b) => phone ? b.y - a.y : b.x - a.x)[0]!
    await click(page, id)
    await page.until(`!document.getElementById('panel').hidden`)
    await settle()
    await rest(page)
    const [circle, panel] = [await at(page, id), await page.box('#panel')]
    assert.ok(phone ? circle.bottom <= panel.y : circle.right <= panel.x, `${JSON.stringify(circle)} ${JSON.stringify(panel)}`)
  })

  check(`without teams there is only the invitation on ${name}`, 0, size, async page => {
    assert.deepEqual(await all(page), [])
    const card = await page.box('#cover')
    assert.ok(card.x >= 0 && card.right <= size[0] && card.y >= 0 && card.bottom <= size[1], JSON.stringify(card))
    assert.match(await page.run(`document.getElementById('cover').textContent`), /«Запусти батон на этом проекте»/)
  })
}

check('a team that is gone while its agent is being dragged leaves no ghost', 3, DESK, async page => {
  const { x, y } = await at(page, 'bot/lead')
  await page.press(x, y)
  await page.moveTo(x + 20, y + 20)
  await page.moveTo(x + 40, y + 60)
  await change(page, graph => { graph.crews.splice(1, 1); graph.links = [] })
  await page.release(x + 40, y + 60)
  await rest(page)
  assert.equal((await all(page)).some(circle => circle.id.startsWith('bot')), false)
  assert.deepEqual(calls, [])
})

check('the spare ones are shown when asked for, but not those who cannot work, and the page remembers it', 3, DESK, async page => {
  await spareOnes(page)
  await page.run(`delete document.getElementById('graph').dataset.still; location.reload()`)
  await page.until(`document.querySelector('[data-id="shop/lead"]')`)
  const taken = new Set(graph.crews.flatMap(crew => crew.members.map(member => member.by))), can = graph.spare.ais.filter(({ id, state }) => !taken.has(id) && state !== 'down' && state !== 'off')
  assert.ok(can.length && can.length < graph.spare.ais.length)
  assert.deepEqual((await all(page)).filter(isSpare).map(circle => circle.id).sort(), can.map(({ id }) => `resource:${id}`).sort())
})

check('a message being typed survives the end of the task', 1, DESK, async page => {
  await click(page, 'shop')
  await page.until(`document.getElementById('say')`)
  await page.run(`document.getElementById('say').focus()`)
  await page.write('не трогай цены')
  await change(page, graph => { Object.assign(graph.crews[0]!, { state: 'done' }); graph.crews[0]!.task!.state = 'done' })
  assert.deepEqual(await page.run(`[document.getElementById('say-where').textContent, document.getElementById('say').value, document.activeElement.id]`), ['Станет новой задачей, прошлое команда помнит', 'не трогай цены', 'say'])
  await page.run(`document.getElementById('say-send').click()`)
  await page.until(`document.getElementById('say').value === ''`)
  assert.deepEqual(calls.find(call => call.path === '/api/tasks')?.body, { crew: 'shop', prompt: 'не трогай цены' })
})

check('from the keyboard the panel takes the focus and gives it back', 3, DESK, async page => {
  await page.key('Tab', 9)
  await page.run(`document.querySelector('[data-id="bot/lead"]').focus()`)
  await page.key('Enter', 13, '\r')
  assert.equal(await page.run('document.activeElement.id'), 'panel')
  await page.key('Escape', 27)
  assert.deepEqual(await page.run(`[document.getElementById('panel').hidden, document.activeElement.dataset.id]`), [true, 'bot/lead'])
})

check('who cannot work is told only in the settings, with the reasons', 3, DESK, async page => {
  assert.doesNotMatch(await page.run(`document.getElementById('top').textContent`), /Copilot|Hoonify/)
  await openAside(page)
  await page.run(`document.querySelectorAll('#panel .rows button')[1].click()`)
  await page.until(`!document.getElementById('toast').hidden`)
  assert.deepEqual(calls, [{ method: 'POST', path: '/api/heal', body: { key: 'provider:hoonify' } }])
})

check('an agent is banned everywhere only after a second click, and allowed again from the same page', 3, DESK, async page => {
  await spareOnes(page)
  await click(page, 'resource:model:subq/savant')
  const ban = `[...document.querySelectorAll('#panel .actions button')].at(-1)`
  await page.until(`${ban}?.textContent === 'Не использовать нигде'`)
  await page.run(`${ban}.click()`)
  assert.deepEqual(calls, [])
  await page.run(`${ban}.click()`)
  while (!calls.length) await settle()
  assert.deepEqual(calls, [{ method: 'PUT', path: '/api/exclude', body: { add: ['model:subq/savant'] } }])
  calls = []
  await change(page, graph => { graph.exclude = ['SubQ · Savant'] })
  await openAside(page)
  await page.until(`document.getElementById('panel').textContent.includes('Вы запретили всем')`)
  await page.run(`[...document.querySelectorAll('#panel .rows button')].at(-1).click()`)
  while (!calls.length) await settle()
  assert.deepEqual(calls, [{ method: 'PUT', path: '/api/exclude', body: { remove: ['SubQ · Savant'] } }])
})

for (const [name, size] of [['a desktop', DESK], ['a phone', PHONE]] as const) {
  check(`foreign texts stay texts and push nothing out of ${name}`, 6, size, async page => {
    const long = 'Ш'.repeat(120), evil = '<img src=x onerror="document.title=1"><script>document.title=2</script>'
    await change(page, graph => {
      const [shop, bot] = graph.crews
      Object.assign(shop!, { name: long, duty: evil, exclude: [long, evil] })
      Object.assign(shop!.task!, { title: long, note: evil })
      for (const member of shop!.members) Object.assign(member, { title: evil, duty: long, doing: long, result: evil, agent: long, model: evil })
      Object.assign(bot!, { name: evil })
      graph.links[0]!.note = evil
      Object.assign(graph.spare.ais[3]!, { name: long, service: evil })
      Object.assign(graph.resources[1]!, { name: long, detail: evil })
      graph.attention = [{ text: evil, crew: 'shop' }, { text: long, action: 'say', crew: 'bot' }]
    })
    for (const id of ['shop', 'shop/lead']) {
      await page.run(`document.querySelector('[data-id="${id}"]').click()`)
      await page.until(`document.querySelector('#panel h2')`)
      assert.deepEqual(await page.run(`[document.images.length, document.scripts.length, document.title]`), [0, 1, 'Нужны вы'])
      assert.equal(await page.run('document.documentElement.scrollWidth'), size[0])
      assert.equal(await page.run(`document.getElementById('panel').scrollWidth > document.getElementById('panel').clientWidth`), false)
    }
  })
}

check('the page asks nobody but baton for anything', 3, DESK, async page => {
  assert.deepEqual(await page.run(`performance.getEntriesByType('resource').map(entry => entry.name).filter(name => !name.startsWith(location.origin))`), [])
})

// ---------- criteria ----------

for (const [name, size] of [['a desktop', DESK], ['a phone', PHONE]] as const) {
  check(`every criterion has its mark, and how it was checked opens on ${name}`, 1, size, async page => {
    await page.run(`document.querySelector('[data-id="shop"]').click()`)
    await page.until(`document.querySelectorAll('.criteria li').length === 3`)
    const marks = () => page.run<string[]>(`[...document.querySelectorAll('.criteria .mark')].map(node => node.dataset.met)`)
    const seen = (id: number) => page.run<string>(`(node => node.offsetHeight ? node.textContent : '')(document.getElementById('criterion-${id}-how'))`)
    assert.deepEqual(await marks(), ['unknown', 'unknown', 'unknown'])

    await page.run(`document.getElementById('criterion-1').focus(); document.getElementById('criterion-1').click()`)
    assert.equal(await seen(1), 'Не проверено. Проверяющий ещё не смотрел')
    await change(page, graph => { Object.assign(graph.crews[0]!, { state: 'done' }); Object.assign(graph.crews[0]!.task!, { state: 'done', unproven: true }) })
    await page.until(`document.querySelector('.criteria .over')`)
    assert.equal(await page.run(`document.querySelector('#panel .chip').textContent`), 'Проверьте результат')
    assert.deepEqual(await marks(), ['yes', 'no', 'unknown'])
    assert.match(await seen(1), /^Не выполнено\. Ввёл код АБВ/, 'what was open stays open')
    assert.equal(await page.run('document.activeElement.id'), 'criterion-1')
    assert.equal(await seen(0), '')
    await page.run(`document.getElementById('criterion-1').click()`)
    if (size === DESK) {
      const { x, y } = await page.box('#criterion-0')
      await page.moveTo(x + 30, y + 10)
      await page.until(`document.getElementById('criterion-0-how').offsetHeight`)
      assert.match(await seen(0), /^Выполнено\. Положил две кружки/)
    }
    assert.equal(await page.run(`document.getElementById('panel').scrollWidth > document.getElementById('panel').clientWidth`), false)

    await change(page, graph => { Object.assign(graph.crews[0]!.task!, { state: 'stopped', undone: true }) })
    await page.until(`document.querySelector('.criteria').hidden`)
  })
}

// ---------- settings ----------

const open = (page: Page, title: string) => page.run(`[...document.querySelectorAll('#panel summary')].find(node => node.textContent === '${title}').click()`)
const type = (page: Page, id: string, value: string) => page.run(`(() => {
  const field = document.getElementById('set-${id}')
  field.focus(); field.value = '${value}'; field.dispatchEvent(new Event('input')); field.setSelectionRange(2, 2)
})()`)
const value = (page: Page, id: string) => page.run<string>(`document.getElementById('set-${id}').value`)
const saved = async (count = 1) => { while (calls.length < count) await settle(); return calls }

async function crewForm(page: Page): Promise<void> {
  await page.run(`document.querySelector('[data-id="shop"]').click()`)
  await page.until(`document.querySelector('#panel .settings summary')`)
  await open(page, 'Настроить')
}

check('a crew gets its own value and gives it back', 3, DESK, async page => {
  await crewForm(page)
  assert.match(await page.run(`document.querySelector('.settings').textContent`), /Замечания исправляют до 3 раз\. Проверка: npm test\./)
  for (let i = 0; i < 3; i++) await page.run(`document.getElementById('set-fixes-less').click()`)
  assert.deepEqual(await saved(), [{ method: 'PATCH', path: '/api/crews/shop', body: { limits: { fixes: 0 } } }], 'quick presses are one change')
  await page.until(`document.querySelector('.settings').textContent.includes('С замечаниями сразу спрашивают вас')`)
  assert.match(await page.run(`document.getElementById('set-fixes').closest('.field').textContent`), /СвоёКак у всех: 3$/)
  await page.run(`document.getElementById('set-fixes').closest('.field').querySelector('.back').click()`)
  assert.deepEqual((await saved(2))[1]!.body, { limits: { fixes: null } })
  await page.until(`document.getElementById('set-fixes').value === '3'`)
  await type(page, 'fixes', '9')
  await page.run(`document.getElementById('set-fixes').dispatchEvent(new Event('change'))`)
  assert.deepEqual((await saved(3))[2]!.body, { limits: { fixes: 5 } }, 'the bounds hold')
})

check('a text being typed survives new settings, and a list is saved clean', 3, DESK, async page => {
  await crewForm(page)
  await type(page, 'check', 'npm run all')
  settings('shop', { limits: { review: 'always' } })
  await new Promise(done => setTimeout(done, 3100)) // the page reads the settings no more often
  await change(page, () => {})
  await page.until(`document.getElementById('set-review-always').getAttribute('aria-pressed') === 'true'`)
  assert.deepEqual(await page.run(`[document.activeElement.id, document.activeElement.value, document.activeElement.selectionStart]`), ['set-check', 'npm run all', 2])
  await page.run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))`)
  assert.deepEqual((await saved())[0]!.body, { check: 'npm run all' })
  await page.until(`document.querySelector('.settings > p').textContent.includes('Проверка: npm run all')`)

})

check('a cleared text gives the common one back, shows it and says so', 3, DESK, async page => {
  settings(undefined, { roles: { reviewer: { prompt: 'Смотри на деньги' } } })
  settings('shop', { roles: { reviewer: { prompt: 'Смотри на телефон' } } })
  await page.run(`document.querySelector('[data-id="shop/reviewer"]').click()`)
  await page.until(`document.querySelector('#panel .settings summary')`)
  await open(page, 'Настроить')
  await type(page, 'reviewer-prompt', '')
  await page.run(`document.getElementById('set-reviewer-prompt-save').click()`)
  assert.deepEqual((await saved())[0]!.body, { roles: { reviewer: { prompt: null } } })
  await page.until(`document.getElementById('toast').textContent === 'Вернул как у всех'`)
  assert.equal(await value(page, 'reviewer-prompt'), 'Смотри на деньги')
})

check('the connections are picked from those that the agents have', 3, DESK, async page => {
  settings('shop', { tools: ['jira', 'Почта'] })
  await crewForm(page)
  await open(page, 'Какие ваши подключения можно брать')
  await page.until(`document.querySelectorAll('.settings input[type=checkbox][value]').length === 3`)
  const boxes = () => page.run(`[...document.querySelectorAll('.settings input[id^=set-tool]')].map(node => [node.value, node.checked])`)
  assert.deepEqual(await boxes(), [['jira', true], ['mail', false], ['Почта', true]])
  assert.match(await page.run(`document.getElementById('set-tool-Почта').closest('label').textContent`), /такого нет/)
  await page.run(`document.getElementById('set-tool-mail').click()`)
  assert.deepEqual((await saved())[0]!.body, { tools: ['jira', 'mail', 'Почта'] })
})

check('a number says what was made of it, and its buttons keep the focus at the end of the range', 3, DESK, async page => {
  await crewForm(page)
  const enter = async (text: string, said: string) => {
    await type(page, 'fixes', text)
    await page.run(`document.getElementById('set-fixes').dispatchEvent(new Event('change'))`)
    await page.until(`document.getElementById('toast').textContent === '${said}'`)
  }
  await enter('много', 'Нужно число, оставил 3')
  assert.equal(await value(page, 'fixes'), '3')
  await enter('9', 'Можно от 0 до 5, поставил 5')
  await page.until(`document.getElementById('set-fixes-more').ariaDisabled === 'true'`)
  await page.run(`document.getElementById('set-fixes-more').focus(); document.getElementById('set-fixes-more').click()`)
  await new Promise(done => setTimeout(done, 600))
  assert.equal(await page.run('document.activeElement.id'), 'set-fixes-more')
  assert.equal(calls.length, 1)
})

check('what is typed outlives a new plan, Escape and another circle', 3, DESK, async page => {
  await page.run(`document.querySelector('[data-id^="shop/builder"]').click()`)
  await page.until(`document.querySelector('#panel .settings summary')`)
  await open(page, 'Настроить')
  await type(page, 'builder-prompt', 'Пиши коротко')
  // The lead has made its plan: these builders are no more.
  await change(page, graph => {
    const crew = graph.crews[0]!
    const { id } = crew.members.find(member => member.role === 'builder')!
    crew.members = crew.members.filter(member => member.role !== 'builder' || member.id === id).map(member => member.id === id ? { ...member, id: 'builder:new' } : member)
    crew.edges = []
  })
  assert.deepEqual(await page.run(`[document.activeElement.id, document.activeElement.value, document.activeElement.selectionStart]`), ['set-builder-prompt', 'Пиши коротко', 2])

  const escape = () => page.run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await escape()
  assert.equal(await page.run(`document.getElementById('panel').hidden`), false, 'the first one only leaves the field')
  await escape()
  assert.equal(await page.run(`document.getElementById('panel').hidden`), true)
  await page.run(`document.querySelector('[data-id="shop/reviewer"]').click()`)
  await page.run(`document.querySelector('[data-id="shop/builder:new"]').click()`)
  await page.until(`document.querySelector('#panel .settings summary')`)
  await open(page, 'Настроить')
  assert.equal(await value(page, 'builder-prompt'), 'Пиши коротко')
  assert.deepEqual(calls, [])
})

check('a long panel keeps its name and the way out in sight', 3, PHONE, async page => {
  await crewForm(page)
  await page.run(`document.getElementById('panel').scrollTop = 600`)
  await page.until(`document.querySelector('.bar.over')`)
  assert.equal(await page.run(`document.querySelector('.bar span').textContent`), await page.run(`document.querySelector('#panel h2').textContent`))
  const { top, right } = await page.run<DOMRect>(`document.querySelector('#panel .close').getBoundingClientRect().toJSON()`)
  assert.ok(top >= await page.run<number>(`document.getElementById('panel').getBoundingClientRect().top`) && right <= PHONE[0])
  await page.run(`document.getElementById('set-fixes-less').click()`)
  await page.until(`!document.getElementById('toast').hidden`)
  assert.ok(await page.run(`document.getElementById('toast').getBoundingClientRect().bottom < document.getElementById('panel').getBoundingClientRect().top + 60`), 'what is said does not lie on the fields')
})

check('the circle of a closed project leads to the permission', 3, DESK, async page => {
  const all = settings
  settings = (crew, change) => { const now = all(crew, change); return { ...now, ...(now.crew && { crew: { ...now.crew, closed: true } }) } }
  await page.run(`document.querySelector('[data-id="shop/reviewer"]').click()`)
  await page.until(`document.querySelector('#panel .settings h3')`)
  assert.match(await page.run(`document.querySelector('#panel .settings').textContent`), /Проект закрыт/)
  assert.equal(await page.run(`document.querySelectorAll('#panel .queue').length`), 0)
  await page.run(`document.querySelector('#panel .settings button').click()`)
  assert.equal(await page.run(`document.querySelector('#panel h2').textContent`), 'Магазин мерча')
})

check('nobody may work: it is said, with the way to lift the ban', 3, DESK, async page => {
  await change(page, graph => { graph.attention = []; graph.crews[0]!.nobody = true })
  assert.equal(await page.run('document.title'), 'Работать некому')
  await page.run(`document.querySelector('[data-id="shop"]').click()`)
  await page.until(`document.querySelector('#panel h2')`)
  assert.match(await page.run(`document.getElementById('panel').textContent`), /Работать некому: все ИИ запрещены или выключены\.Снять запрет/)
})

check('the queue of a role is changed on its circle, and nobody can empty it', 3, DESK, async page => {
  await page.run(`document.querySelector('[data-id="shop/reviewer"]').click()`)
  await page.until(`document.querySelector('#panel .settings summary')`)
  await open(page, 'Настроить')
  const queue = () => page.run<string[]>(`[...document.querySelectorAll('.queue b')].map(node => node.textContent)`)
  assert.deepEqual(await queue(), ['Codex', 'Opus'])
  await page.run(`document.getElementById('set-reviewer-opus-выше').click()`)
  assert.deepEqual(await saved(), [{ method: 'PATCH', path: '/api/crews/shop', body: { roles: { reviewer: { agents: ['opus', 'codex'] } } } }])
  await page.until(`document.querySelector('.queue b').textContent === 'Opus'`)
  await open(page, 'Добавить в очередь')
  assert.match(await page.run(`document.querySelector('.settings .pick:disabled').textContent`), /Sonnetзапрещён всем командам/)
  await page.run(`document.getElementById('set-reviewer-codex-убрать из очереди').click()`)
  await saved(2)
  await page.until(`document.querySelectorAll('.queue b').length === 1`)
  await page.run(`document.getElementById('set-reviewer-opus-убрать из очереди').click()`)
  await page.until(`document.getElementById('toast').textContent.includes('Оставьте хотя бы один ИИ')`)
  assert.deepEqual(await queue(), ['Opus'])
})

check('common settings open from the graph and fit a phone', 3, PHONE, async page => {
  assert.ok(await page.run(`document.getElementById('settings').getBoundingClientRect().right <= innerWidth`))
  await page.run(`document.getElementById('settings').click()`)
  await page.until(`document.querySelector('#panel .settings summary')`)
  for (const name of ['Пределы', 'Ведущий', 'Исполнители', 'Проверяющий']) await open(page, name)
  assert.equal(await page.run(`document.getElementById('panel').scrollWidth > document.getElementById('panel').clientWidth`), false)
  await page.run(`document.getElementById('set-reserve-more').click()`)
  assert.deepEqual(await saved(), [{ method: 'PATCH', path: '/api/settings', body: { reserve: 5 } }])
  await page.until(`document.getElementById('set-reserve').closest('.field').textContent.endsWith('Изменено вамиКак обычно: 2')`)
  await page.run(`document.getElementById('set-tell-done').click()`)
  assert.deepEqual((await saved(2))[1]!.body, { limits: { tell: { done: false } } })
})

check('common settings show how many days past tasks and journals are kept, and save a new number', 3, DESK, async page => {
  await page.run(`document.getElementById('settings').click()`)
  await page.until(`document.querySelector('#panel .settings summary')`)
  await page.until(`document.getElementById('set-keepDays')`)
  const field = await page.run<string>(`document.getElementById('set-keepDays').closest('.field').textContent`)
  assert.match(field, /Сколько дней хранить прошлые задачи и журналы/)
  assert.match(field, /Память команды, незаконченные задачи и те, что ждут владельца, не удаляются никогда/)
  assert.equal(await value(page, 'keepDays'), '30')
  await page.run(`document.getElementById('set-keepDays-more').click()`)
  assert.deepEqual(await saved(), [{ method: 'PATCH', path: '/api/settings', body: { keepDays: 31 } }])
  await page.until(`document.getElementById('set-keepDays').value === '31'`)
})

check('through opencode: what is there, what is in the way, and a tick that waits for a model', 3, PHONE, async page => {
  await page.run(`document.getElementById('settings').click()`)
  await page.until(`document.querySelector('#panel .settings summary')`)
  await open(page, 'Через opencode')
  await page.until(`document.querySelector('.through select')`)
  const box = (id: string) => page.run(`(({ checked, disabled }) => [checked, disabled])(document.getElementById('set-through-${id}'))`)
  const said = (id: string) => page.run(`document.getElementById('set-through-${id}').closest('label').querySelector('.small').textContent`)
  assert.deepEqual([await box('openai'), await box('github-copilot'), await box('claude-agent')], [[false, false], [true, false], [false, true]])
  assert.match(await said('claude-agent') as string, /«войди в Claude»/)
  assert.equal(await said('github-copilot'), 'Подключён, но отдыхает: вернётся 1 января в 03:00')
  assert.deepEqual(await page.run(`[...document.getElementById('set-through-openai-model').options].filter(({ value }) => value).map(({ value, text }) => [value, text])`),
    [['gpt-6.1-sol', 'gpt-6.1-sol · 52 · $2/$10'], ['gpt-6-luna', 'gpt-6-luna · 26 · $0,1/$0,5']])
  assert.match(await page.run(`document.querySelector('.through').textContent`) as string, /Лимит общий с «Codex»/)

  // Nothing is tried until a model is chosen, and then at once.
  await page.run(`document.getElementById('set-through-openai').click()`)
  assert.equal(await said('openai'), 'Выберите модель, и я подключу')
  assert.equal(await page.run(`document.activeElement.id`), 'set-through-openai-model')
  assert.deepEqual(calls, [])
  await page.run(`(node => { node.value = 'gpt-6-luna'; node.dispatchEvent(new Event('change')) })(document.getElementById('set-through-openai-model'))`)
  assert.deepEqual(await saved(), [{ method: 'POST', path: '/api/through', body: { service: 'openai', model: 'gpt-6-luna' } }])
  await page.until(`document.getElementById('set-through-openai-own')`)
  assert.deepEqual([await box('openai'), await said('openai')], [[true, false], 'Подключён, стоит на графе и в общей очереди'])

  await page.run(`document.getElementById('set-through-openai-own').click()`)
  assert.deepEqual((await saved(2))[1]!.body, { service: 'openai', apart: true })
  await page.until(`document.getElementById('set-through-github-copilot').disabled === false`)
  await page.run(`document.getElementById('set-through-github-copilot').click()`)
  assert.deepEqual((await saved(3))[2]!.body, { service: 'github-copilot', on: false })

  // A refusal stays where it can be read.
  await page.until(`document.getElementById('set-through-github-copilot').checked === false && !document.getElementById('set-through-github-copilot').disabled`)
  await open(page, 'Ещё 1 без видимого входа')
  await page.run(`(node => { node.value = 'glm-6'; node.dispatchEvent(new Event('change')) })(document.getElementById('set-through-inferray-model'))`)
  await page.run(`document.getElementById('set-through-inferray').click()`)
  await saved(4)
  await page.until(`document.getElementById('set-through-inferray')?.closest('label').textContent.includes('«войди в inferray через opencode»')`)
  assert.deepEqual(await box('inferray'), [false, false])
  assert.equal(await page.run(`document.getElementById('panel').scrollWidth > document.getElementById('panel').clientWidth`), false)
})

const WORK = 'Выгрузка клиентов в таблицу'
const press = (page: Page, text: string) => page.run(`[...document.querySelectorAll('#panel button')].find(node => node.textContent.startsWith('${text}')).click()`)
const openWork = async (page: Page) => {
  await page.run(`document.querySelector('[data-id="crm"]').click()`)
  await page.until(`document.querySelector('#panel .person')`)
  await press(page, WORK)
  await page.until(`document.querySelector('.decision button')`)
}

check('a work that waits: it is in the panel of the crew, its lines are read, and it is accepted', 8, DESK, async page => {
  await openWork(page)
  assert.deepEqual(await page.run(`[...document.querySelectorAll('#panel h3')].filter(node => node.offsetWidth).map(node => node.textContent)`), ['Вы просили', 'Что вышло', 'Готово, когда', 'Что стоит знать', 'Что изменилось'])
  assert.deepEqual(await page.run(`[...document.querySelectorAll('.file .path')].map(node => node.textContent)`), ['src/clients/export.ts', 'src/clients/page.ts', 'src/clients/old-export.ts', 'public/table.png'])
  assert.equal(await page.run(`document.querySelectorAll('.code').length`), 0, 'files are folded')
  const summary = await page.run<{ text: string, label: string, open: boolean }>(`(() => {
    const node = document.querySelector('#panel .files-block')
    if (!node) return { text: '', label: '', open: false }
    const head = node.querySelector('summary')
    return { text: head.textContent, label: head.getAttribute('aria-label') ?? '', open: node.open }
  })()`)
  assert.deepEqual([summary.text, summary.open], ['Файлов: 4, +15 −3', false])
  assert.match(summary.label, /^Файлов: 4, \+15 −3\. Добавлено строк 15, удалено строк 3/)
  await page.run(`document.querySelector('#panel .files-block summary').click()`)
  await page.until(`document.querySelector('#panel .files-block').open`)
  await page.run(`document.querySelectorAll('#panel .file summary')[1].click()`)
  await page.until(`document.querySelector('.code')`)
  assert.deepEqual(await page.run(`[...document.querySelectorAll('.code .minus, .code .plus')].map(node => node.textContent.slice(0, 12))`), ['+import { ta', "−  button('О", "+  button('О", "+  button('С"])
  // An event redraws nothing that the owner is reading.
  await change(page, () => {})
  assert.equal(await page.run(`document.querySelectorAll('.file')[1].open`), true)
  assert.equal(await page.run(`document.querySelector('#panel .files-block').open`), true, 'the list stays open too')
  await press(page, 'Принять')
  await saved()
  assert.equal(calls[0]!.path, `/api/tasks/${encodeURIComponent(`job-${WORK}`)}/accept`)
  await change(page, graph => decided(graph, `job-${WORK}`))
  await page.until(`document.querySelector('#panel h2').textContent === 'Клиенты'`)
  assert.equal(await page.run(`document.body.classList.contains('reviewing')`), false)
  assert.equal(await page.run(`document.querySelectorAll('#panel .say').length`), 0, 'the field is not in the panel')
  assert.deepEqual(await page.run(`[document.getElementById('say-box').dataset.crew, document.getElementById('say-where').textContent.length > 0]`), ['crm', true], 'the crew field stays under the talk')
})

for (const theme of ['dark', 'light'] as const) {
  for (const [label, size] of [['1280x640', [1280, 640]], ['390x844', [390, 844]]] as const) {
    check(`the decision of a work is in sight at once with its files folded: ${label}, ${theme}`, 8, size, async page => {
      await page.say('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: theme }] })
      await openWork(page)
      const seen = await page.run<Record<string, any>>(`(() => {
        const look = text => {
          const node = [...document.querySelectorAll('#panel .decision button')].find(one => one.textContent === text)
          if (!node) return { found: false }
          const box = node.getBoundingClientRect(), hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          return { found: true, shown: node.checkVisibility(), box: box.toJSON(), hit: hit === node || node.contains(hit) }
        }
        const panel = document.getElementById('panel'), body = panel, block = document.querySelector('#panel .files-block')
        return {
          accept: look('Принять'), reject: look('Отклонить'), panel: panel.getBoundingClientRect().toJSON(),
          scroll: document.documentElement.scrollWidth, bodyScroll: document.body.scrollWidth, panelFits: panel.scrollWidth <= panel.clientWidth,
          bodyScrolls: body.scrollHeight > body.clientHeight, files: { text: block?.querySelector('summary')?.textContent ?? '', open: block?.open ?? true },
        }
      })()`)
      assert.equal(seen.scroll, size[0])
      assert.equal(seen.bodyScroll, size[0])
      assert.equal(seen.panelFits, true)
      assert.equal(seen.bodyScrolls, true, 'there is more than the window shows')
      assert.deepEqual(seen.files, { text: 'Файлов: 4, +15 −3', open: false })
      for (const name of ['accept', 'reject'] as const) {
        const button = seen[name]
        assert.equal(button.found, true, `${name} is there`)
        assert.equal(button.shown, true, `${name} is seen`)
        assert.equal(button.hit, true, `${name} is not covered`)
        assert.ok(button.box.left >= 0 && button.box.right <= size[0] && button.box.top >= 0 && button.box.bottom <= size[1], `${name}: ${JSON.stringify(button.box)}`)
        assert.ok(button.box.top >= seen.panel.top && button.box.bottom <= seen.panel.bottom, `${name} is inside the panel`)
        if (size[0] < 700) assert.ok(button.box.height >= 44, `${name} is big enough for a finger: ${button.box.height}`)
      }
      if (process.env.BATON_SHOTS) {
        const { data } = await page.say('Page.captureScreenshot', { format: 'png' })
        mkdirSync(process.env.BATON_SHOTS, { recursive: true })
        writeFileSync(join(process.env.BATON_SHOTS, `work-accept-${label}-${theme}.png`), Buffer.from(data as string, 'base64'))
      }
    })
  }
}

check('a work goes back with a note that survives an event, or is given up after a second question', 8, PHONE, async page => {
  await openWork(page)
  assert.equal(await page.run(`document.getElementById('panel').scrollWidth > document.getElementById('panel').clientWidth`), false)
  await press(page, 'Отклонить')
  await press(page, 'Точно удалить')
  assert.match((await saved())[0]!.path, /\/reject$/)
  await press(page, 'Вернуть с замечанием')
  await page.run(`(() => { const field = document.getElementById('note'); field.value = 'Кнопку ниже'; field.dispatchEvent(new Event('input')) })()`)
  handover = { facts: [], cost: undefined }
  await change(page, graph => { graph.crews[7]!.inbox[0]!.at++ })
  await page.until(`document.querySelector('.notes').hidden`)
  assert.equal(await page.run(`document.getElementById('note').value`), 'Кнопку ниже')
  await press(page, 'Отправить команде')
  assert.deepEqual((await saved(2))[1]!.body, { text: 'Кнопку ниже' })
})

check('the folder has changed in the same places: the crew is asked to put both together', 8, DESK, async page => {
  handover = { behind: true }
  await openWork(page)
  assert.deepEqual(await page.run(`[...document.querySelectorAll('.decision button')].map(node => node.textContent)`), ['Соединить правки', 'Отклонить'])
  await press(page, 'Соединить')
  const { path, body } = (await saved())[0]!
  assert.match(path + body.text, /say.*Соедини/)
})

check('what cannot be kept is named before the work is accepted', 8, DESK, async page => {
  handover = { along: ['.env'], lost: [{ path: 'data', why: 'внутри свой git' }] }
  await openWork(page)
  assert.match(await page.run(`document.querySelector('.files').textContent`), /хотя git этого не хранит: \.env\. «Вернуть как было» это не уберётСохранить не получитсяdata: внутри свой git/)
  await press(page, 'Принять')
  assert.deepEqual((await saved())[0]!.body, { agreed: ['data'] })
})

check('a work that baton could not read is not offered to be accepted', 8, DESK, async page => {
  handover = { files: undefined, unknown: 'файлов, которых нет в git, больше 200 МБ' }
  await openWork(page)
  assert.match(await page.run(`document.querySelector('.files').textContent`), /принять эту работу нельзя.*больше 200 МБ/s)
  assert.deepEqual(await page.run(`[...document.querySelectorAll('.decision button')].map(node => node.textContent)`), ['Вернуть с замечанием', 'Отклонить'])
})

check('an accepted work can be taken back even when it is not the last one', 8, DESK, async page => {
  await change(page, graph => { graph.crews[7]!.recent[0]!.accepted = 'folder' })
  await page.run(`document.querySelector('[data-id="crm"]').click()`)
  await page.until(`document.querySelector('.recent button')`)
  await press(page, 'Вернуть как было')
  await press(page, 'Точно вернуть')
  assert.equal((await saved())[0]!.path, '/api/tasks/r3/undo')
})

check('a separate copy is a switch in the settings of the crew, with what comes after it', 3, DESK, async page => {
  await page.run(`document.querySelector('[data-id="shop"]').click()`)
  await page.until(`document.querySelector('#panel .settings summary')`)
  await open(page, 'Настроить')
  assert.equal(await page.run(`document.getElementById('set-copy-branch')`), null)
  await page.run(`document.getElementById('set-copy').click()`)
  assert.deepEqual((await saved())[0]!.body, { copy: 'folder' })
  await page.until(`document.getElementById('set-copy-folder')?.getAttribute('aria-pressed') === 'true'`)
  await page.run(`document.getElementById('set-copy-branch').click()`)
  assert.deepEqual((await saved(2))[1]!.body, { copy: 'branch' })
  await page.run(`document.getElementById('set-prepare-npm ci').click()`)
  assert.deepEqual((await saved(3))[2]!.body, { prepare: 'npm ci' })
})

check('the owner sees who works and why, turns the knob and pins an AI', 3, DESK, async page => {
  await click(page, 'shop')
  await page.until(`document.getElementById('fold-choice')`)
  assert.match(await panelText(page), /ИИ подбирает сам\./)
  await page.run(`document.getElementById('fold-choice').click()`)
  await page.until(`document.getElementById('set-pin-builder')`)
  assert.match(await panelText(page), /ПростоеFlash \(Cloptima\)оценка 48, \$0,03Часть простая/)
  assert.match(await panelText(page), /Artificial Analysis, через OpenRouter/)
  await page.run(`document.getElementById('set-choice-best').click()`)
  await page.until(`document.querySelector('.lineup')?.textContent.includes('ПростоеGLM 5.2')`)
  await page.run(`document.getElementById('set-pin-lead').click()`)
  await page.until(`document.getElementById('set-pin-lead')?.textContent === 'Снова подбирать'`)
  await page.run(`document.getElementById('set-pin-lead').click()`)
  await page.until(`document.getElementById('set-pin-lead')?.textContent === 'Закрепить'`)
  assert.deepEqual(calls.map(({ body }) => body), [
    { limits: { choice: 'best' } }, { roles: { lead: { agents: ['codex', 'opus', 'kimi'] } } }, { roles: { lead: { agents: null } } },
  ])
})

check('the free ones go first by a tick, and those who learn from the requests by one more', 3, DESK, async page => {
  await click(page, 'shop')
  await page.until(`document.getElementById('fold-choice')`)
  await page.run(`document.getElementById('fold-choice').click()`)
  await page.until(`document.getElementById('fold-offers')`)
  assert.equal(await page.run(`document.getElementById('set-freeTrains')`), null, 'nothing to allow yet')
  await page.run(`document.getElementById('fold-offers').click()`)
  await page.until(`document.querySelector('.offers')`)
  assert.match(await panelText(page), /Brook \(Open\)бесплатно, учится на запросах, оценки за код нет/)
  await page.run(`document.getElementById('set-freeFirst').click()`)
  await page.until(`document.querySelector('.lineup')?.textContent.includes('ПростоеPebble (Open)')`)
  assert.match(await panelText(page), /Простое и обычное сначала отдаёт бесплатным\./)
  assert.match(await panelText(page), /Pebble \(Open\)оценка 40, бесплатноСначала бесплатные: выбран по оценке за код/)
  await page.run(`document.getElementById('set-freeTrains').click()`)
  assert.deepEqual((await saved(2)).map(({ body }) => body), [{ limits: { freeFirst: true } }, { limits: { freeTrains: true } }])
  await page.until(`document.getElementById('set-freeTrains')?.checked`)
  await page.run(`[...document.querySelectorAll('.back')].find(node => node.textContent === 'Как у всех: нет').click()`)
  await page.until(`!document.getElementById('set-freeFirst').checked`)
  assert.deepEqual((await saved(3))[2]!.body, { limits: { freeFirst: null, freeTrains: null } })
  // The leave to learn does not outlive the first tick.
  await page.run(`document.getElementById('set-freeFirst').click()`)
  await page.until(`document.getElementById('set-freeTrains')`)
  await page.run(`document.getElementById('set-freeTrains').click()`)
  await saved(5)
  await page.until(`document.getElementById('set-freeTrains')?.checked`)
  await page.run(`document.getElementById('set-freeFirst').click()`)
  assert.deepEqual((await saved(6))[5]!.body, { limits: { freeFirst: false, freeTrains: null } })
})

check('a worker says why he was chosen and what he has cost', 3, DESK, async page => {
  await click(page, `shop/${graph.crews[0]!.members.find(({ title }) => title === 'Мастер корзины')!.id}`)
  await page.until(`document.getElementById('panel').textContent.includes('Почему он')`)
  assert.match(await panelText(page), /Почему онСменил прежний ИИ: проверка не прошла дваждыОценка за код 66, потрачено \$0,42Оценки за код/)
  const cost = (cost: object) => change(page, ({ crews }) => { Object.assign(crews[0]!.members.find(({ title }) => title === 'Мастер корзины')!, { cost }) })
  await cost({ usd: 0, unknown: true })
  assert.match(await panelText(page), /сколько потрачено, неизвестно: у модели нет цены/, 'and not that it was free')
  await cost({ usd: 0.3, unknown: true })
  assert.match(await panelText(page), /потрачено \$0,3\d* и ещё неизвестно сколько/)
})

check('a role pinned to an AI that is gone says so, and one button gives the choice back', 3, DESK, async page => {
  const plain = settings
  let pinned = true
  settings = (crew, change) => {
    if (change) pinned = false
    const answer = plain(crew, change)
    return crew && pinned ? { ...answer, roles: { ...answer.roles, builder: { ...answer.roles.builder, own: { agents: ['shisa/gone'] } } } } : answer
  }
  await click(page, `shop/${graph.crews[0]!.members.find(({ title }) => title === 'Мастер корзины')!.id}`)
  await page.until(`document.getElementById('panel').textContent.includes('Закреплён ИИ, которого больше нет: shisa/gone')`)
  await page.run(`[...document.querySelectorAll('#panel button')].find(node => node.textContent === 'Снять закрепление').click()`)
  assert.deepEqual((await saved())[0]!.body, { roles: { builder: { agents: null } } })
  await page.until(`!document.getElementById('panel').textContent.includes('больше нет')`)
})

check('more models of a subscription are ticked for all crews', 3, DESK, async page => {
  await page.run(`document.getElementById('settings').click()`)
  await page.until(`document.getElementById('fold-sources')`)
  await page.run(`document.getElementById('fold-sources').click()`)
  await page.until(`document.getElementById('set-plan-opus-claude-sonnet-5')`)
  await page.run(`document.getElementById('set-plan-opus-claude-sonnet-5').click()`)
  while (!calls.length) await settle()
  assert.deepEqual(calls[0]!.body, { models: { opus: ['claude-sonnet-5'] } })
  await page.run(`document.getElementById('set-ratings').click()`)
  while (calls.length < 2) await settle()
  assert.deepEqual(calls[1]!.body, { ratings: false })
})

// ---------- sources ----------

const pressId = (page: Page, id: string) => page.run(`document.getElementById('${id}').click()`)
const typeIn = (page: Page, id: string, value: string) => page.run(`(() => {
  const field = document.getElementById('${id}')
  field.focus(); field.value = '${value}'; field.dispatchEvent(new Event('input', { bubbles: true }))
})()`)
const withSources = (page: Page) => change(page, graph => { sources = demoSources(graph) })
const openSource = async (page: Page, id: string) => {
  await page.run(`document.querySelector('[data-id="${id}"]').click()`)
  await page.until(`document.getElementById('source-check')`)
}
const pressed = (page: Page, id: string) => page.run<string[]>(`[...document.querySelectorAll('[id^="${id}-"][aria-pressed=true]')].map(node => node.textContent)`)

check('a source is added with the mouse: what to do, how often, and its panel opens', 3, DESK, async page => {
  await withSources(page)
  await page.run(`document.querySelector('[data-id="bot"]').click()`)
  await page.until(`document.getElementById('add-source')`)
  await pressId(page, 'add-source')
  await page.until(`document.getElementById('source-new')`)
  await pressId(page, 'source-add')
  assert.deepEqual(calls, [], 'nothing is made out of nothing')
  await typeIn(page, 'source-new', 'Проверь зависимости')
  await change(page, () => {})
  await pressId(page, 'source-first-1')
  assert.equal(await page.run(`document.getElementById('source-new').value`), 'Проверь зависимости')
  await pressId(page, 'source-add')
  assert.deepEqual(await saved(), [{ method: 'POST', path: '/api/sources', body: { crew: 'bot', task: 'Проверь зависимости', who: 'lead', when: { at: ['09:00'], days: [1, 2, 3, 4, 5] } } }])
  await change(page, () => {})
  await page.until(`document.getElementById('source-check')`)
  assert.deepEqual([await title(page), await pressed(page, 'source-mode'), await pressed(page, 'source-day')], ['Проверь зависимости', ['В часы'], ['пн', 'вт', 'ср', 'чт', 'пт']])
})

check('how often, the hours, the days and the number in a day are changed with the mouse', 3, DESK, async page => {
  await withSources(page)
  await openSource(page, 'shop/source:deps')
  const steps: [id: string, body: object, till: string][] = [
    ['source-day-5', { when: { at: ['09:00'], days: [1, 2, 3, 4, 5, 6] } }, `document.getElementById('source-day-5').ariaPressed === 'true'`],
    ['source-mode-0', { when: { every: 60, days: [1, 2, 3, 4, 5, 6] } }, `document.getElementById('source-every-4')?.ariaPressed === 'true'`],
    ['source-every-2', { when: { every: 15, days: [1, 2, 3, 4, 5, 6] } }, `document.getElementById('source-every-2').ariaPressed === 'true'`],
    ['set-perDay-more', { perDay: 4 }, `document.getElementById('set-perDay').value === '4'`],
    ['source-after-1', { after: 'branch' }, `document.getElementById('source-after-1').ariaPressed === 'true'`],
    ['source-paused', { enabled: false }, `document.getElementById('source-paused').checked && document.getElementById('source-check').disabled`],
    ['source-mode-2', { when: {} }, `document.getElementById('source-mode-2').ariaPressed === 'true'`],
  ]
  for (const [i, [id, body, till]] of steps.entries()) {
    await pressId(page, id)
    assert.deepEqual((await saved(i + 1))[i], { method: 'PATCH', path: '/api/sources/deps', body })
    await change(page, () => {})
    await page.until(till)
  }
  assert.equal(await page.run(`!!document.getElementById('source-day-0')`), false, 'by the button there are no days')
})

check('what is typed into a source stays, whatever comes from outside, and the hours are saved together', 3, DESK, async page => {
  await withSources(page)
  await openSource(page, 'shop/source:links')
  await typeIn(page, 'set-task', 'Найди пустые страницы')
  await typeIn(page, 'source-from', '10:30')
  await typeIn(page, 'source-to', '17:00')
  assert.deepEqual(calls, [], 'a time is not saved by half')
  sources!('PATCH', 'links', undefined, { perDay: 7 })
  await change(page, () => {})
  await page.run(`document.activeElement.blur()`)
  await page.until(`document.getElementById('set-perDay').value === '7'`)
  assert.deepEqual(await page.run(`['set-task', 'source-from', 'source-to'].map(id => document.getElementById(id).value)`), ['Найди пустые страницы', '10:30', '17:00'])
  // Even another panel does not lose it.
  await page.run(`document.querySelector('[data-id="shop"]').click()`)
  await openSource(page, 'shop/source:links')
  assert.deepEqual(await page.run(`['set-task', 'source-from'].map(id => document.getElementById(id).value)`), ['Найди пустые страницы', '10:30'])
  await pressId(page, 'source-clock-save')
  assert.deepEqual((await saved())[0]!.body, { when: { every: 180, from: '10:30', to: '17:00' } })
  await page.until(`document.getElementById('source-clock-save').hidden`)
  assert.equal(await page.run(`document.getElementById('set-task').value`), 'Найди пустые страницы')
  await pressId(page, 'set-task-save')
  assert.deepEqual((await saved(2))[1]!.body, { task: 'Найди пустые страницы' })
})

check('hours are added, corrected and taken away, and a time being typed is not touched', 3, DESK, async page => {
  await withSources(page)
  await openSource(page, 'shop/source:deps')
  const days = [1, 2, 3, 4, 5]
  await typeIn(page, 'source-at0', '08:15')
  await page.run(`(() => { window.probe = document.getElementById('source-at0') })()`)
  sources!('PATCH', 'deps', undefined, { perDay: 9 })
  await change(page, () => {})
  await settle()
  assert.equal(await page.run(`probe.isConnected && document.activeElement === probe`), true, 'half of a time would be lost')
  await page.run(`probe.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))`)
  assert.deepEqual((await saved())[0]!.body, { when: { at: ['08:15'], days } })
  await page.run(`document.activeElement.blur()`)
  await page.until(`document.getElementById('set-perDay').value === '9'`)
  await pressId(page, 'source-at-more')
  assert.deepEqual((await saved(2))[1]!.body, { when: { at: ['08:15', '09:00'], days } })
  await page.until(`document.getElementById('source-at0-less')`)
  await pressId(page, 'source-at0-less')
  assert.deepEqual((await saved(3))[2]!.body, { when: { at: ['09:00'], days } })
})

check('"look now" says what came of it, and a source is removed only after the second question', 3, PHONE, async page => {
  await withSources(page)
  await openSource(page, 'shop/source:deps')
  assert.match(await panelText(page), /Последний запуск: [^]*Сделать сейчас/)
  assert.doesNotMatch(await panelText(page), /Последняя проверка|Проверить сейчас/, 'a schedule does not look, it begins')
  assert.equal(await page.run(`document.getElementById('source-name')?.closest('details')?.open ?? document.getElementById('source-more').open`), false, 'what is rarely changed is folded')
  assert.match(await panelText(page), /Последние запуски[^]*Взял: Проверь, не устарели ли зависимости[^]*Прошлая ждёт вас, подряд 3 раза[^]*Берегу лимит подписки/)
  await pressId(page, 'source-check')
  await page.until(`document.querySelector('#panel .checks li').textContent.includes('Команда занята')`)
  assert.deepEqual(calls.map(({ method, path }) => `${method} ${path}`), ['POST /api/sources/deps/check'])
  await page.until(`JSON.parse(sessionStorage.getItem('baton-places-now') ?? '{}').spots?.['shop/source:deps']`) // stands where it stood after a reload
  assert.equal(await page.run(`document.getElementById('panel').scrollWidth > document.getElementById('panel').clientWidth`), false)
  await press(page, 'Убрать дело')
  await settle()
  assert.equal(calls.length, 1, 'one press is not enough')
  await press(page, 'Точно убрать?')
  assert.equal((await saved(2))[1]!.method, 'DELETE')
  await change(page, () => {})
  await page.until(`document.querySelector('#panel h2').textContent === 'Магазин мерча' && !document.querySelector('[data-id="shop/source:deps"]')`)
})

check('a work that waits is opened from its source, and shows what it has cost', 8, DESK, async page => {
  await withSources(page)
  await openSource(page, 'crm/source:backup')
  await press(page, 'Посмотреть работу')
  await page.until(`document.querySelector('.decision button')`)
  assert.match(await panelText(page), /Деньги: потрачено [^.]*0,42/)
})

check('a task that came by itself says from where, and all sources stop with one tick', 3, DESK, async page => {
  await withSources(page)
  await change(page, graph => { Object.assign(graph.crews.find(({ id }) => id === 'shop')!.task!, { source: 'Зависимости', cost: { usd: 0.42 } }) })
  await page.run(`document.querySelector('[data-id="shop"]').click()`)
  await page.until(`document.getElementById('panel').textContent.includes('Пришла сама: «Зависимости». ')`)
  assert.match(await panelText(page), /Пришла сама: «Зависимости»\. [^.]*0,42/)
  await page.run(`[...document.querySelectorAll('button')].find(node => node.textContent === 'Настройки').click()`)
  await page.until(`document.getElementById('set-sourcesPaused')`)
  await pressId(page, 'set-sourcesPaused')
  assert.deepEqual((await saved())[0], { method: 'PATCH', path: '/api/settings', body: { sourcesPaused: true } })
})

// ---------- tickets ----------

const shownTicket = async (page: Page, more: Parameters<typeof demoTicket>[1] = {}) => {
  await change(page, graph => { ticket = demoTicket(graph, more); sources = demoSources(graph, true) })
  await page.run(`document.querySelector('#attention .main').click()`)
  await page.until(`document.getElementById('ticket-take')`)
}
const inPanel = (page: Page) => page.run<string>(`document.getElementById('panel').innerText`)

check('a ticket is read whole before it is taken, and whatever is written in it stays a text', 3, DESK, async page => {
  await shownTicket(page, { title: '<img src=x onerror=alert(1)>', text: '<script>window.hacked = 1</script>\n<b>Жирно</b>\n\n[нажми](javascript:alert(1))\n   отступ', url: 'javascript:alert(1)' })
  const text = await inPanel(page)
  for (const piece of ['<script>window.hacked = 1</script>', '<b>Жирно</b>', '[нажми](javascript:alert(1))', '<img src=x onerror=alert(1)>', 'не читает ни один ИИ', 'В Jira ничего не пишу']) assert.ok(text.includes(piece), piece)
  assert.deepEqual(await page.run(`[document.querySelectorAll('#panel a, #panel img, #panel b, #panel script').length, window.hacked ?? null]`), [0, null], 'a link only to http and https')
  await pressId(page, 'ticket-take')
  assert.deepEqual(await saved(), [{ method: 'POST', path: '/api/tasks/t12/resume', body: {} }])
  await change(page, graph => decided(graph, 't12'))
  assert.equal(await title(page), 'Магазин мерча', 'the crew shows what goes on')
})

check('words of the owner go along, and "no" is one press', 3, PHONE, async page => {
  await shownTicket(page)
  assert.deepEqual(await page.run(`(() => { const a = document.querySelector('#panel a'); return [a.href, a.target, a.rel] })()`), ['https://jira.example.com/browse/DEMO-12', '_blank', 'noopener noreferrer'])
  await typeIn(page, 'ticket-words', 'Только на телефоне')
  await change(page, () => { ticket = { ...ticket!, ticket: { ...ticket!.ticket!, changed: true } }; graph.crews[0]!.inbox[0]!.at++ })
  await page.until(`document.getElementById('ticket-again')`)
  assert.equal(await page.run(`document.getElementById('ticket-words').value`), 'Только на телефоне')
  assert.match(await inPanel(page), /с тех пор изменили/)
  await pressId(page, 'ticket-again')
  assert.deepEqual(await saved(), [{ method: 'POST', path: '/api/sources/jira/check', body: { ticket: 'DEMO-12' } }])
  await pressId(page, 'ticket-take')
  assert.deepEqual((await saved(2))[1], { method: 'POST', path: '/api/tasks/t12/say', body: { text: 'Только на телефоне' } })
  await pressId(page, 'ticket-drop')
  assert.deepEqual((await saved(3))[2], { method: 'POST', path: '/api/tasks/t12/reject', body: {} })
})

check('without a description it is taken only with words, and questions are answered in the same place', 3, DESK, async page => {
  await shownTicket(page, { text: '', bare: true })
  const off = () => page.run<boolean>(`document.getElementById('ticket-take').disabled`)
  assert.equal(await off(), true)
  await typeIn(page, 'ticket-words', 'Добавь кнопку')
  assert.equal(await off(), false)
  await change(page, graph => {
    ticket = { ...ticket!, asks: 'answer', note: 'Вопросы:\n1. Где?\n2. Когда?' }
    Object.assign(graph.crews[0]!.inbox[0]!, { asks: 'answer', key: undefined, at: 5 })
    graph.attention = [{ text: 'Вопросы по DEMO-12', action: 'say', crew: 'shop', task: 't12' }]
  })
  await page.until(`document.querySelector('label[for=ticket-words]')?.textContent === 'Ваш ответ'`)
  assert.match(await inPanel(page), /Команда спрашивает\s+1\. Где\?\n2\. Когда\?/, 'that these are questions is said once')
  await typeIn(page, 'ticket-words', 'Везде')
  await pressId(page, 'ticket-take')
  assert.deepEqual(await saved(), [{ method: 'POST', path: '/api/tasks/t12/say', body: { text: 'Везде' } }])
})

check('Jira is connected with one button, the key is not typed, and a source is added with the mouse', 3, DESK, async page => {
  await withSources(page)
  await page.run(`document.querySelector('[data-id="bot"]').click()`)
  await page.until(`document.getElementById('add-source')`)
  await pressId(page, 'add-source')
  await page.until(`document.getElementById('source-kind-1')`)
  await pressId(page, 'source-kind-1')
  await page.until(`document.getElementById('jira-found-0')`)
  assert.match(await inPanel(page), /jira\.example\.com в настройках opencode[^]*Это ваш полный ключ\. RunMarshal умеет им только читать/)
  await pressId(page, 'jira-found-0')
  await page.until(`document.querySelector('#jira-project option[value=DEMO]')`)
  assert.deepEqual(await saved(), [{ method: 'POST', path: '/api/trackers', body: { found: 'jira' } }])
  assert.match(await inPanel(page), /Чьи задачи[^]*Пусто значит мои[^]*Это бесплатно[^]*В Jira ничего не пишу/)
  await typeIn(page, 'jira-who', 'i.petrov')
  await page.run(`(() => { const list = document.getElementById('jira-project'); list.value = 'DEMO'; list.dispatchEvent(new Event('change')) })()`)
  await pressId(page, 'jira-first-0')
  await page.until(`document.getElementById('jira-first-0').ariaPressed === 'true'`)
  await pressId(page, 'new-start-0')
  await page.until(`document.getElementById('new-start-0').ariaPressed === 'true'`)
  assert.match(await inPanel(page), /по одной и не больше, чем разрешено в день/)
  assert.deepEqual(await page.run(`['jira-who', 'jira-project'].map(id => document.getElementById(id).value)`), ['i.petrov', 'DEMO'], 'nothing is lost on the way')
  await pressId(page, 'source-add')
  assert.deepEqual((await saved(2))[1], { method: 'POST', path: '/api/sources', body: { type: 'jira', crew: 'bot', tracker: 'jira', assignee: 'i.petrov', project: 'DEMO', when: { every: 5 }, who: 'lead', start: 'now' } })
})

check('the fields of Jira are changed on the panel of the source', 3, DESK, async page => {
  trackers('POST')
  await change(page, graph => { ticket = demoTicket(graph); sources = demoSources(graph, true) })
  await openSource(page, 'shop/source:jira')
  await page.until(`document.querySelector('#source-project option[value=BOT]')`)
  await pressId(page, 'source-every-1')
  assert.deepEqual((await saved())[0]!.body, { when: { every: 5, from: '09:00', to: '19:00', days: [1, 2, 3, 4, 5] } })
  await typeIn(page, 'set-label', '')
  await pressId(page, 'set-label-save')
  assert.deepEqual((await saved(2))[1]!.body, { label: null })
  await typeIn(page, 'set-filter', 'priority = High')
  await pressId(page, 'set-filter-save')
  assert.deepEqual((await saved(3))[2]!.body, { filter: 'priority = High' })
  await page.until(`document.querySelector('#source-project option[value=BOT]')`)
  await page.run(`(() => { const list = document.getElementById('source-project'); list.value = 'BOT'; list.dispatchEvent(new Event('change')) })()`)
  assert.deepEqual((await saved(4))[3]!.body, { project: 'BOT' })
  const presses: [string, object][] = [['source-start-0', { start: 'now' }], ['source-accept-1', { accept: 'auto' }], ['source-who-2', { who: 'reviewer' }]]
  for (const [i, [id, body]] of presses.entries()) {
    await pressId(page, id)
    assert.deepEqual((await saved(i + 5))[i + 4]!.body, body)
    await page.until(`document.getElementById('${id}').ariaPressed === 'true'`)
  }
  await typeIn(page, 'set-assignee', '')
  await pressId(page, 'set-assignee-save')
  assert.deepEqual((await saved(8))[7]!.body, { assignee: null }, 'mine')
  await page.until(`document.querySelector('#panel .duty').textContent.includes('Проверяющий')`)
})

check('the circle shows its standing work, and gets a new one there', 3, DESK, async page => {
  await change(page, graph => { ticket = demoTicket(graph); sources = demoSources(graph, true) })
  await page.run(`document.querySelector('[data-id="shop/reviewer"]').click()`)
  await page.until(`document.getElementById('duty-check-mail')`)
  assert.match(await inPanel(page), /Постоянное дело\s+Почта поддержки\s+Смотри почту поддержки[^]*Каждый час с 09:00 до 19:00\. Дальше: [^]*Последняя проверка: [^]*нового нет/)
  await pressId(page, 'duty-pause-mail')
  assert.deepEqual((await saved())[0], { method: 'PATCH', path: '/api/sources/mail', body: { enabled: false } })
  await page.until(`document.getElementById('duty-pause-mail').textContent === 'Снять паузу'`)
  assert.equal(await page.run(`!!document.getElementById('duty-check-mail')`), false, 'it would only refuse')
  await change(page, graph => { graph.sources!.find(({ id }) => id === 'mail')!.pausedAll = true })
  await page.until(`!document.getElementById('duty-pause-mail') && document.getElementById('panel').innerText.includes('Все на паузе в настройках')`)

  await pressId(page, 'duty-add')
  await page.until(`document.getElementById('source-kind-2')`)
  await pressId(page, 'source-kind-2')
  await page.until(`document.getElementById('panel').innerText.includes('Flash')`)
  assert.match(await inPanel(page), /Агент только смотрит[^]*в день 24 запуска\. Сейчас смотреть будет Flash \(Cloptima\)\. Примерно \$0,14 в день/)
  await typeIn(page, 'source-new', 'Ошибки в логах')
  await pressId(page, 'source-first-1')
  await page.until(`document.getElementById('panel').innerText.includes('в день 11 запусков')`)
  await pressId(page, 'source-add')
  assert.deepEqual((await saved(2))[1]!.body, { type: 'watch', crew: 'shop', task: 'Ошибки в логах', who: 'reviewer', when: { every: 60, from: '09:00', to: '19:00', days: [1, 2, 3, 4, 5] } })
  await page.until(`document.querySelector('#panel h2').textContent === 'Ошибки в логах'`)
})

check('a work that came by itself is shown with its short report', 8, DESK, async page => {
  await withSources(page)
  handover = { report: ['DEMO-9 Выгрузка', 'Сделано: есть кнопка', 'Проверено: «npm test» прошла', 'От вас: принять или отклонить', 'Где: в отдельной копии'] }
  await openSource(page, 'crm/source:backup')
  await page.run(`[...document.querySelectorAll('#panel button')].find(node => node.textContent === 'Посмотреть работу').click()`)
  await page.until(`document.getElementById('panel').innerText.includes('Коротко')`)
  const text = await inPanel(page)
  assert.match(text, /Коротко\s+Сделано: есть кнопка\s+Проверено: «npm test» прошла\s+От вас: принять или отклонить/)
  assert.doesNotMatch(text, /Что вышло/, 'it is said once')
  await change(page, graph => { graph.crews.find(({ id }) => id === 'shop')!.recent[0]!.report = ['DEMO-9 Выгрузка', 'Сделано: есть кнопка', 'От вас: ничего'] })
  await page.run(`document.querySelector('[data-id="shop"]').click()`)
  await page.until(`document.getElementById('panel').innerText.includes('Недавно')`)
  assert.match(await inPanel(page), /Недавно[^]*Сделано: есть кнопка\s+От вас: ничего/)
})

check('the result of a ticket shows what was written there, not the request made up for the AI', 3, DESK, async page => {
  await change(page, graph => {
    const { ticket: written } = demoTicket(structuredClone(graph))
    ticket = { id: 'r1', title: 'DEMO-12 Кнопка', prompt: 'Сделай то, что описано в тикете DEMO-12. Его текст ниже', state: 'done', note: 'Готово', crew: 'shop', source: 'jira', createdAt: 0, updatedAt: 1, ticket: written } as unknown as typeof ticket
  })
  await page.run(`document.querySelector('[data-id="shop"]').click()`)
  await press(page, 'Починить оплату с телефона')
  await page.until(`document.querySelector('.result .paths')`)
  const text = await inPanel(page)
  assert.match(text, /Что было в DEMO-12\s+Кнопка «Повторить заказ»[^]*Открыть в Jira\s+Что вышло/)
  assert.doesNotMatch(text, /Вы просили|Его текст ниже/)
})

check('what an agent has found is not called a ticket', 3, PHONE, async page => {
  await shownTicket(page, { key: 'Находка 3', url: '', title: 'Не открывается корзина' })
  const text = await inPanel(page)
  assert.match(text, /Что нашлось[^]*Нашёл ИИ по вашей просьбе/)
  assert.doesNotMatch(text, /Jira|не читает ни один ИИ/)
})

check('a look that has not worked out is not "nothing new", and a name is not said twice', 3, DESK, async page => {
  await change(page, graph => { ticket = demoTicket(graph); sources = demoSources(graph, true); const mail = graph.sources!.find(({ id }) => id === 'mail')!; Object.assign(mail, { found: undefined, state: 'error', note: 'Нет связи', name: mail.seeks }) })
  await page.run(`document.querySelector('[data-id="shop/reviewer"]').click()`)
  await page.until(`document.getElementById('duty-check-mail')`)
  const text = await page.run<string>(`document.querySelector('#panel .duty-item').innerText`)
  assert.match(text, /Последняя проверка: [^\n]*, не вышло/)
  assert.doesNotMatch(text, /нового нет/)
  assert.equal(text.split('Смотри почту поддержки').length, 2)
})

check('a ticket that was not wanted is taken after all with one button', 3, DESK, async page => {
  await change(page, graph => {
    sources = demoSources(graph, true)
    graph.crews[0]!.recent.unshift({ id: 't9', title: 'DEMO-12 Кнопка', state: 'stopped', note: 'Не берём', at: Date.now(), retake: { source: 'jira', ticket: 'DEMO-12' } })
  })
  await page.run(`document.querySelector('[data-id="shop"]').click()`)
  await page.until(`document.getElementById('panel').innerText.includes('Всё-таки взять')`)
  await press(page, 'Всё-таки взять')
  assert.deepEqual(await saved(2), [{ method: 'POST', path: '/api/sources/jira/check', body: { ticket: 'DEMO-12' } }, { method: 'POST', path: '/api/tasks/t12/resume', body: {} }])
})

check('a ticket that is closed by now says so on its card', 3, PHONE, async page => {
  await shownTicket(page, { gone: 'Тикет DEMO-12 уже закрыт' })
  assert.match(await inPanel(page), /Тикет DEMO-12 уже закрыт\. Скорее всего, брать его уже не нужно\. Решать вам/)
  await pressId(page, 'ticket-take')
  assert.equal((await saved())[0]!.path, '/api/tasks/t12/resume', 'he still may')
})

check('what is typed about Jira outlives a look at the other kinds of sources', 3, DESK, async page => {
  trackers('POST')
  await withSources(page)
  await page.run(`document.querySelector('[data-id="bot"]').click()`)
  await page.until(`document.getElementById('add-source')`)
  await pressId(page, 'add-source')
  await page.until(`document.getElementById('source-kind-1')`)
  await pressId(page, 'source-kind-1')
  await page.until(`document.querySelector('#jira-project option[value=DEMO]')`)
  await typeIn(page, 'jira-who', 'i.petrov')
  await typeIn(page, 'jira-label', 'срочно')
  await page.run(`(() => { const list = document.getElementById('jira-project'); list.value = 'DEMO'; list.dispatchEvent(new Event('change')) })()`)
  await pressId(page, 'source-kind-2')
  await page.until(`document.getElementById('source-new')`)
  await pressId(page, 'source-kind-1')
  await page.until(`document.querySelector('#jira-project option[value=DEMO]')`)
  assert.deepEqual(await page.run(`['jira-who', 'jira-label', 'jira-project'].map(id => document.getElementById(id).value)`), ['i.petrov', 'срочно', 'DEMO'])
  await pressId(page, 'source-add')
  const { body } = (await saved())[0]! as { body: Record<string, unknown> }
  assert.deepEqual([body.assignee, body.label, body.project], ['i.petrov', 'срочно', 'DEMO'])
})
