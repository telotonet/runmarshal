import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { Graph, LiveNode, TalkRow } from '../src/types.ts'
import { enliven, serve } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// The course of a task over the graph, the talk under it and the panels they open. The service is the one of web/demo.ts, and the test speaks for it.

let demo: ReturnType<typeof serve>
let chrome: Awaited<ReturnType<typeof openChrome>>
before(async () => {
  if (!hasChrome) return
  demo = serve(0)
  await once(demo.server, 'listening')
  chrome = await openChrome()
})
after(async () => {
  if (!hasChrome) return
  await chrome.close()
  demo.server.closeAllConnections()
  demo.server.close()
})

interface World { graph: Graph, talk: Map<string, TalkRow[]>, speaks(): void, write(text: string): void, send(event: string, data: object): void }
const [DESK, NARROW, PHONE] = [[1440, 900], [1040, 800], [390, 844]] as const
const still = `document.getElementById('graph').dataset.still && document.querySelector('[data-id]')?.offsetWidth`
let turn = 0
function check(name: string, query: string, [width, height]: readonly [number, number], body: (page: Page, world: World) => Promise<void>, prepare: (world: World) => void = () => {}): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 90_000 }, async () => {
    const key = `live=0&sessions=0&${query}&turn=${++turn}`
    const { graph, streams, talk, speaks } = demo.world(key)
    const write = (text: string) => { for (const stream of streams) stream.write(text) }
    const world: World = { graph, talk, speaks, write, send: (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }
    prepare(world)
    const page = await chrome.open(`http://127.0.0.1:${(demo.server.address() as AddressInfo).port}/ui?${key}#code`, width, height)
    try {
      await page.until(still)
      while (!streams.size) await new Promise(done => setTimeout(done, 10))
      await body(page, world)
    } finally {
      await page.close()
      while (streams.size) await new Promise(done => setTimeout(done, 10))
    }
  })
}

const text = (page: Page, selector: string) => page.run<string>(`document.querySelector(${JSON.stringify(selector)})?.textContent`)
const click = async (page: Page, selector: string) => {
  await page.until(`document.querySelector(${JSON.stringify(selector)})?.offsetWidth`)
  const { x, y, width, height } = await page.box(selector)
  await page.press(x + width / 2, y + height / 2)
  await page.release(x + width / 2, y + height / 2)
}
const reads = (page: Page) => page.run<number>(`performance.getEntriesByType('resource').filter(({ name }) => name.endsWith('/api/graph')).length`)
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))
const shopJob = ({ graph }: World) => graph.crews[0]!.task!
const SHOP = 'Добавить промокоды в корзину'

for (const [size, where] of [[DESK, 'a wide window'], [NARROW, 'a narrow window'], [PHONE, 'a phone']] as const) {
  check(`the task and its step are seen at once and cover no circle: ${where}`, 'n=3&attention=0', size, async page => {
    await page.run(`document.getElementById('learnt').click()`)
    await click(page, `.marks [data-id="shop"]`).catch(() => {})
    await page.until(`document.querySelector('.route-head b')?.textContent === '${SHOP}'`)
    await page.run(`document.querySelector('#panel .close').click()`)
    await page.until(`document.getElementById('panel').hidden && ${still}`)
    await page.until(`(() => {
      const box = id => document.getElementById(id).getBoundingClientRect(), blocks = ['course', 'talk', 'controls'].map(box)
      return blocks[0].height && blocks[1].height && [...document.querySelectorAll('.marks [data-id]')].filter(node => node.offsetWidth).every(node => {
        const a = node.getBoundingClientRect(), x = (a.left + a.right) / 2, y = (a.top + a.bottom) / 2
        return blocks.every(b => x < b.left || x > b.right || y < b.top || y > b.bottom)
      })
    })()`)
    assert.match(await text(page, '.route-head .where'), /^Магазин мерча\. Шаг 3 из 7, идёт 26 мин$/)
    assert.equal(await page.run(`document.documentElement.scrollWidth`), size[0], 'nothing sticks out')
    for (const scheme of ['light', 'dark']) {
      await page.say('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }] })
      const lost = await page.run<string[]>(`(() => {
        const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
        const light = (color, under) => { paint.fillStyle = under ?? '#000'; paint.fillRect(0, 0, 1, 1); paint.fillStyle = color; paint.fillRect(0, 0, 1, 1)
          return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0) }
        const plate = getComputedStyle(document.querySelector('.route')).backgroundColor
        return [...document.querySelectorAll('.route :is(b, small, .mark, .where, .now), .row span, .row time')].filter(node => node.offsetWidth && node.textContent.trim() && getComputedStyle(node).fontSize !== '0px').filter(node => {
          const { color, backgroundColor } = getComputedStyle(node), [a, b] = [light(color), light(backgroundColor, plate)].sort((x, y) => y - x)
          return (a + .05) / (b + .05) < 4.5
        }).map(node => node.className + ' ' + node.textContent)
      })()`)
      assert.deepEqual(lost, [], `everything can be read, ${scheme}`)
    }
  })
}

check('a stop is pressed from the keyboard and opens the whole task at that place', 'n=3&attention=0', DESK, async page => {
  await click(page, '#course-shop').catch(() => {})
  await page.until(`document.querySelector('.route-head b')?.textContent === '${SHOP}'`)
  assert.equal(await page.run(`document.querySelectorAll('.stop')[2].ariaLabel`), 'Шаг 3 из 7. Корзина. Идёт 7 мин')
  await page.run(`document.querySelectorAll('.stop')[2].focus()`)
  await page.key('Enter', 13, '\r')
  await page.until(`document.querySelector('#panel .lit')`)
  assert.equal(await text(page, '#panel h2'), SHOP)
  assert.match(await text(page, '#panel .chip'), /^2 из 7 готово, идёт 26 мин$/)
  assert.match(await text(page, '#panel .lit'), /^3КорзинаМастер корзины, GLM 5\.2, потом Kimi K3Думает: /)
  assert.deepEqual(await page.run(`[...document.querySelectorAll('#panel .order b')].map(node => node.textContent)`), ['План', 'Скидки', 'Корзина', 'Письма', 'Проверка', 'Просмотр', 'Приёмка'])
  await click(page, '#panel .lit button')
  await page.until(`document.querySelector('#panel h2').textContent === 'Мастер корзины'`)
})

check('what happens in another crew does not turn the course over, a chosen crew does', 'n=3&attention=0', DESK, async (page, world) => {
  await click(page, '#course-shop').catch(() => {})
  await page.until(`document.querySelector('.route-head b')?.textContent === '${SHOP}'`)
  const site = world.graph.crews[2]!
  Object.assign(site, { state: 'you' })
  world.graph.at++
  world.send('task', {})
  await page.until(`document.querySelector('#course-site')?.dataset.state === 'you'`)
  assert.equal(await text(page, '.route-head b'), SHOP)
  await click(page, '#course-site')
  await page.until(`document.querySelector('.route-head b').textContent === 'Страница с портфолио'`)
  await page.until(`document.querySelector('#talk .whose')?.textContent === 'Сайт студии'`)
  assert.equal(await text(page, '#talk .whose'), 'Сайт студии', 'the talk goes along')
})

check('words are put in place without reading the graph, however the network cuts them', 'n=1&attention=0&helpers=2', DESK, async (page, world) => {
  await page.run(`document.querySelector('.marks [data-id="shop/builder:shop2"]').click()`)
  await page.until(`document.querySelector('#panel .voice')`)
  await pause(600)
  const before = await reads(page), member = world.graph.crews[0]!.members[2]!
  const nodes: LiveNode[] = [{ step: member.task!, voice: { kind: 'says', text: 'Округляю до рубля', at: Date.now() }, spent: { tokens: 1_234_000 } }, { step: member.task!, helper: { ...member.helpers![0]!, state: 'done', ended: Date.now(), result: 'Сумма в total.ts' } }]
  const event = `event: live\ndata: ${JSON.stringify({ at: 1, nodes })}\n\n`
  for (const piece of [event.slice(0, 9), event.slice(9, 40), event.slice(40)]) { world.write(piece); await pause(20) }
  await page.until(`document.querySelector('#panel .voice')?.textContent === 'Округляю до рубля'`)
  assert.match(await text(page, '#panel .tokens'), /^Токены1,2 млн/)
  assert.match(await text(page, '#panel .helpers li'), /Закончил/)
  world.send('journal', { task: member.task, at: Date.now(), kind: 'tool', text: 'read: a.ts' })
  await pause(900)
  assert.equal(await reads(page), before)
})

check('the talk stays where it is read, says how much is new, and reads what was before', 'n=1&attention=0', DESK, async (page, world) => {
  const { id } = shopJob(world), who = { id: 'builder:shop2', name: 'Мастер корзины' }
  await page.until(`document.querySelectorAll('.said li').length > 5`)
  const say = (key: string, at = Date.now()): TalkRow => ({ key, at, who, kind: 'says', text: `Слова ${key}` })
  world.send('talk', { root: id, row: say('new1') })
  await page.until(`document.querySelector('.said li:last-child').textContent.includes('Слова new1')`)
  assert.ok(await page.run(`(() => { const list = document.querySelector('.said'); return list.scrollHeight - list.scrollTop - list.clientHeight < 2 })()`), 'the newest is seen')
  world.send('talk', { root: 'another', row: say('alien') })
  await page.run(`document.querySelector('.said').scrollTop = 30`)
  await pause(100)
  world.send('talk', { root: id, row: say('new2') })
  world.send('talk', { root: id, row: say('new2') })
  await page.until(`document.querySelector('.fresh:not([hidden])')?.textContent === 'Новое: 1'`)
  assert.equal(await page.run(`document.querySelector('.said').scrollTop`), 30)
  assert.ok(!(await text(page, '.said')).includes('alien'))
  await click(page, '.fresh')
  await page.until(`document.querySelector('.fresh').hidden`)

})

// The answers about one talk are held after the service has written them, until the test lets them go or breaks them.
const hold = (page: Page, root: string) => page.run(`(() => {
  const real = window.fetch
  window.held = []
  window.holding = true
  window.fetch = async (...args) => {
    const answer = await real(...args)
    if (window.holding && decodeURIComponent(String(args[0])).includes(${JSON.stringify(`/${root}/talk`)})) await new Promise((done, fail) => held.push({ done, fail }))
    return answer
  }
})()`)
const SAID = `[...document.querySelectorAll('.said li')].map(node => node.textContent).join('|')`

check('what is said while a talk is on its way is not lost, and coming back reads the old one anew', 'n=3&attention=0', DESK, async (page, world) => {
  const [shop, , site] = world.graph.crews, who = { id: 'x', name: 'Мастер' }
  const row = (key: string): TalkRow => ({ key, at: Date.now(), who, kind: 'says', text: `Слова ${key}` })
  await click(page, '#course-shop').catch(() => {})
  await page.until(`document.querySelector('#talk .whose')?.textContent === '${shop!.name}' && document.querySelectorAll('.said li').length`)
  await hold(page, site!.task!.id)
  await click(page, '#course-site')
  await page.until(`held.length === 1`)
  world.send('talk', { root: site!.task!.id, row: row('late') })
  // Nobody tells the page of this one, as of what is handed over.
  world.talk.get(shop!.task!.id)!.push(row('silent'))
  await pause(100)
  assert.ok(!(await page.run<string>(SAID)).includes('late'), 'not under the name of another crew')
  await page.run(`holding = false; held[0].done()`)
  await page.until(`document.querySelector('#talk .whose').textContent === '${site!.name}'`)
  assert.ok((await page.run<string>(SAID)).includes('Слова late'))

  await click(page, '#course-shop')
  await page.until(`${SAID}.includes('Слова silent')`)
  world.talk.get(shop!.task!.id)!.push(row('second'))
  await page.run(`holding = true; held = []`)
  await click(page, '#course-site')
  await page.until(`held.length === 1`)
  await click(page, '#course-shop')
  await page.until(`${SAID}.includes('Слова second')`)
  assert.equal(await text(page, '#talk .whose'), shop!.name)
})

check('a folded talk does not leave the words of one crew under another, and a failed one is asked for again', 'n=3&attention=0', DESK, async (page, world) => {
  const [shop, , site] = world.graph.crews
  await click(page, '#course-shop').catch(() => {})
  await page.until(`document.querySelector('#talk .whose')?.textContent === '${shop!.name}' && document.querySelectorAll('.said li').length`)
  await click(page, '#talk-less')
  await page.until(`document.getElementById('talk').dataset.mode === 'line'`)
  await hold(page, site!.task!.id)
  await click(page, '#course-site')
  await page.until(`document.getElementById('talk-last').textContent === 'Загружаю…'`)
  await page.run(`held[0].fail(new Error('нет связи'))`)
  await page.until(`document.getElementById('talk-last').textContent.startsWith('Не удалось загрузить разговор')`)
  assert.equal(await page.run(`document.getElementById('talk').getAttribute('aria-busy')`), 'false')
  await page.run(`holding = false`)
  world.graph.at++
  world.send('task', {})
  await page.until(`document.querySelector('#talk .whose').textContent === '${site!.name}' && document.querySelector('#talk-last b')`)
})

const older = ({ graph, talk }: World) => { talk.get(graph.crews[0]!.task!.id)!.unshift(...Array.from({ length: 150 }, (_, i): TalkRow => ({ key: `old${i}`, at: 1000 + i, who: { name: 'Ведущий' }, kind: 'says', text: `Слова ${i}` }))) }
check('what was said before is read when he scrolls up to it, and the line he looks at stays', 'n=1&attention=0', DESK, async page => {
  await page.until(`document.querySelectorAll('.said li').length === 60`)
  await page.run(`document.querySelector('.said').scrollTop = 0`)
  await page.until(`document.querySelectorAll('.said li').length === 120`)
  assert.ok(await page.run(`document.querySelector('.said').scrollTop > 300`), 'what was read has not run away')
}, older)

check('a line of the talk opens whom it is about, and what was handed over is read whole', 'n=1&attention=0&helpers=3', DESK, async page => {
  await page.until(`document.querySelector('.said li[data-kind=pass]')`)
  await page.run(`document.querySelector('.said li[data-kind=pass] button').click()`)
  await page.until(`document.querySelector('#panel .passes .lit details[open]')`)
  assert.match(await text(page, '#panel .passes .lit'), /Ведущий → Мастер скидок.*План и правила.*Правила лежат в discounts\.ts/)
  await page.run(`document.querySelector('.said li[data-kind=asks] button').click()`)
  await page.until(`document.querySelector('#panel h2').textContent === 'Мастер корзины'`)
  assert.match(await text(page, '#panel .helper[open]'), /Поиск мест.*Попросили.*Найди, где считается сумма корзины/, 'the helper is open inside its agent')
  await page.run(`document.querySelector('.said li:last-child button').focus()`)
  await page.key('ArrowUp', 38)
  assert.equal(await page.run(`[...document.querySelectorAll('.said li')].indexOf(document.activeElement.parentElement) - document.querySelectorAll('.said li').length`), -2)
  assert.equal(await page.run(`document.querySelectorAll('.said button[tabindex="0"]').length`), 1, 'one stop of the Tab key')
})

// Where the circles of the crews are, and the free place between the blocks of the page.
interface Look { x: number, y: number, right: number, bottom: number, top: number, floor: number, edge: number, lead: number }
const look = (page: Page) => page.run<Look>(`(() => {
  const boxes = [...document.querySelectorAll('.marks [data-id*="/"]')].map(node => node.getBoundingClientRect()), box = id => document.getElementById(id).getBoundingClientRect()
  return { x: Math.min(...boxes.map(({ left }) => left)), y: Math.min(...boxes.map(({ top }) => top)), right: Math.max(...boxes.map(({ right }) => right)), bottom: Math.max(...boxes.map(({ bottom }) => bottom)),
    top: box('course').bottom, floor: box('talk').top, edge: box('course').right, lead: document.querySelector('.marks [data-id="shop/lead"]').offsetWidth }
})()`)
const inside = ({ x, y, right, bottom, top, floor }: Look) => x >= 0 && y >= top && bottom <= floor && right > x

for (const count of [1, 3]) check(`${count === 1 ? 'one crew fills' : 'three crews fill'} the wide place between the course and the talk`, `n=${count}&attention=0`, DESK, async page => {
  const seen = await look(page)
  assert.ok(inside(seen) && seen.right - seen.x > 900, JSON.stringify(seen))
})

for (const [width, height, lead] of [[1440, 900, 60], [800, 700, 36]] as const) check(`a talk opened wide leaves the graph to be seen at ${width}`, 'n=3&attention=0', [width, height], async page => {
  await click(page, '#talk .fold:not(#talk-less)')
  await page.until(`document.getElementById('talk').dataset.mode === 'wide'`)
  await pause(300)
  await page.until(still)
  const seen = await look(page)
  assert.ok(inside(seen) && seen.lead >= lead, JSON.stringify(seen))
})

// Everything that is written on the graph in its last frame, and what lies over what. Around the words of a label is its plate.
const LABELS = ['План и правила', 'Скидка готова', 'Корзина готова', 'Письма готовы']
const WROTE = `(() => {
  const { clearRect, fillText } = CanvasRenderingContext2D.prototype
  window.wrote = []
  CanvasRenderingContext2D.prototype.clearRect = function (...box) { if (box[2] > 1) wrote = []; return clearRect.apply(this, box) }
  CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
    const w = this.measureText(text).width, size = parseFloat(/([\\d.]+)px/.exec(this.font)[1]), plate = ${JSON.stringify(LABELS)}.includes(text)
    if (this.globalAlpha > 0.3) wrote.push({ text, x: x - w / 2 - plate * 8, right: x + w / 2 + plate * 8, y: y - size * 0.75 - plate * 4, bottom: y + plate * 4 })
    return fillText.call(this, text, x, y)
  }
})()`
interface Word { text: string, x: number, right: number, y: number, bottom: number }
const clashes = (all: Word[]) => all.flatMap((a, i) => all.slice(i + 1).filter(b => Math.min(a.right, b.right) - Math.max(a.x, b.x) > 3 && Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 2).map(b => `${a.text} | ${b.text}`))

for (const [count, width, height] of [[1, 1440, 900], [3, 1440, 900], [3, 800, 700], [3, 390, 844]] as const) check(`what is handed over covers no words, and the crew keeps its name in one place: ${count} in ${width}`, `n=${count}&attention=0`, [width, height], async (page, world) => {
  await page.run(WROTE)
  const { members, edges } = world.graph.crews[0]!, names = new Set<string>(), found: string[] = []
  for (const [i, to] of ['builder:shop1', 'builder:shop2', 'builder:shop3', 'reviewer'].entries()) {
    const was = members.find(({ voice }) => voice)!, now = members.find(({ id }) => id === to)!, { voice, helpers } = was, edge = edges.find(edge => edge.to === to && edge.kind !== 'back')!
    Object.assign(was, { state: 'done', voice: undefined, helpers: undefined })
    Object.assign(now, { state: 'working', since: Date.now(), voice, helpers })
    Object.assign(edge, { at: Date.now(), last: { at: Date.now(), text: LABELS[i]! } })
    world.send('graph', {})
    await pause(1500)
    const wrote = await page.run<Word[]>('wrote')
    found.push(...clashes(wrote).map(words => `${to}: ${words}`))
    names.add(wrote.filter(({ text }) => text === 'Магазин мерча').map(({ x, y }) => `${Math.round(x)} ${Math.round(y)}`).join())
  }
  assert.deepEqual(found, [])
  assert.equal(names.size, 1, [...names].join(' | '))
})

check('three crews hand something over at once: all three are read, and nothing lies over anything', 'n=3&attention=0', DESK, async (page, world) => {
  await page.run(WROTE)
  const words = ['Вся задача', 'Скидка', 'Страница']
  for (const [i, to] of ['builder:shop1', 'builder:bot1', 'builder:site1'].entries()) Object.assign(world.graph.crews[i]!.edges.find(edge => edge.to === to && edge.kind !== 'back')!, { at: Date.now() + 1, last: { at: Date.now(), text: words[i]! } })
  world.graph.at = Date.now()
  world.send('graph', {})
  await page.until(`wrote.some(({ text }) => text === '${words[0]}')`)
  await pause(1500)
  const wrote = await page.run<Word[]>('wrote')
  assert.deepEqual(words.filter(label => !wrote.some(({ text }) => text === label)), [])
  assert.deepEqual(clashes(wrote), [])
})

const rewritten = async (page: Page) => {
  await page.run(`window.dispatchEvent(new Event('resize'))`)
  await page.run(`document.getElementById('graph').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 2, clientY: 2 }))`)
  await page.until('wrote.length') // a busy machine takes its time
  await pause(500)
  return page.run<Word[]>('wrote')
}

check('beside an open panel the chosen crew and all its words stay in the free place', 'n=3&attention=0', NARROW, async page => {
  await page.run(WROTE)
  await page.run(`document.querySelector('.marks [data-id="shop/builder:shop2"]').click()`)
  await page.until(`document.querySelector('#panel h2')?.textContent === 'Мастер корзины'`)
  await pause(1000)
  const seen = await look(page), { x: edge } = await page.box('#panel'), words = await page.run<Word[]>('wrote')
  assert.ok(inside(seen) && seen.right < edge, JSON.stringify(seen))
  assert.ok(words.some(({ text }) => text.endsWith('корзины')) && words.some(({ text }) => text.startsWith('Думает: Скидка')))
  assert.deepEqual(words.filter(({ x, right, y, bottom }) => x < 0 || right > edge || y < seen.top || bottom > seen.floor), [])
})

check('whoever leads has a name, however many there are, and a link of two crews goes through no words', 'n=3&attention=0', DESK, async page => {
  await page.run(WROTE)
  const words = await rewritten(page)
  assert.equal(words.filter(({ text }) => text === 'Ведущий').length, 3)
  const [a, b] = await page.run<[[number, number, number], [number, number, number]]>(`['shop/lead', 'bot/lead'].map(id => { const { left, top, width, height } = document.querySelector('.marks [data-id="' + id + '"]').getBoundingClientRect(); return [left + width / 2, top + height / 2, width / 2] })`)
  const along = Array.from({ length: 400 }, (_, i) => [a[0] + (b[0] - a[0]) * i / 400, a[1] + (b[1] - a[1]) * i / 400] as const).filter(([x, y]) => [a, b].every(end => Math.hypot(x - end[0], y - end[1]) > end[2]))
  assert.deepEqual(words.filter(word => along.some(([x, y]) => x > word.x && x < word.right && y > word.y && y < word.bottom)), [])
})

check('of twenty the lead has a name too', 'n=1&attention=0&steps=20&helpers=10', NARROW, async page => {
  await page.run(WROTE)
  const words = await rewritten(page)
  assert.ok(words.some(({ text }) => text === 'Ведущий') && words.some(({ text }) => text === 'Проверяющий'), words.map(({ text }) => text).join('|'))
  assert.deepEqual(clashes(words), [])
})

check('with a panel in a narrow window the buttons are whole, and whoever waits can be answered', 'n=3', [800, 700], async page => {
  await page.run(`document.querySelector('.marks [data-id="shop/builder:shop2"]').click()`)
  await page.until(`document.querySelector('#panel h2')?.textContent === 'Мастер корзины'`)
  await pause(300)
  const { x: edge } = await page.box('#panel')
  for (const id of ['project', 'all', 'settings']) {
    const { height, right } = await page.box(`#${id}`)
    assert.ok(height <= 40 && right <= edge, `${id} ${height} ${right}`)
    assert.equal(await page.run(`(() => { const range = document.createRange(); range.selectNodeContents(document.getElementById('${id}')); return range.getClientRects().length })()`), 1, 'one line')
  }
  assert.ok((await page.box('#attention .main')).right <= edge)
  const marks = await page.run<[number, number][]>(`[...document.querySelectorAll('.stops .mark')].map(node => { const { left, right } = node.getBoundingClientRect(); return [left, right] })`)
  marks.slice(1).forEach(([left], i) => assert.ok(left > marks[i]![1], 'the marks do not touch'))
})

check('the hint does not lie over the talk', 'n=1&attention=0', [800, 700], async page => {
  assert.ok((await page.box('#hint')).bottom <= (await page.box('#talk')).y)
})

check('corrections are said whole, and the check after them is to come once more', 'n=1&attention=0', NARROW, async page => {
  await page.run(`document.querySelector('.marks [data-id="shop/builder:shop2"]').click()`)
  await page.until(`!document.getElementById('panel').hidden`)
  await pause(200)
  assert.equal(await text(page, '.stops [aria-current] small'), 'исправляют, круг 2')
  assert.ok(await page.run(`(node => node.scrollWidth <= node.clientWidth)(document.querySelector('.stops [aria-current] small'))`))
  assert.ok((await text(page, '.stops')).includes('Проверкаещё раз'))
}, ({ graph }) => {
  const { stops } = graph.crews[0]!.task!.course!, check = stops.findIndex(({ kind }) => kind === 'check')
  stops.slice(0, check).forEach(stop => Object.assign(stop, { state: 'done', ms: 60_000 }))
  Object.assign(stops[check - 1]!, { state: 'working', fixing: true, round: 2 })
  graph.crews[0]!.task!.course!.at = check
})

check('on a phone the count of tokens has a place of its own, and the task its name', 'n=1&attention=0', PHONE, async page => {
  const { right } = await page.box('.now span:first-child')
  assert.ok(right <= (await page.box('.now .cost')).x)
  assert.match(await text(page, '.now .cost'), /^не меньше 33 тыс\. токенов$/)
  await page.run(`document.querySelector('#route-head').click()`)
  await page.until(`!document.getElementById('panel').hidden`)
  assert.equal(await page.run(`getComputedStyle(document.querySelector('.route-head > b')).paddingRight`), '0px')
}, world => { shopJob(world).spent = { tokens: 33_000, partial: true } })

check('from the keyboard another task is opened and the way goes on from it', 'n=3&attention=0', DESK, async page => {
  await page.run(`document.querySelector('.other').focus()`)
  await page.key('Enter', 13, '\r')
  await page.until(`document.activeElement.id === 'route-head'`)
})

check('only whole requests are shown, the others are in a list', 'n=10', NARROW, async page => {
  const cards = await page.run<number[]>(`[...document.querySelectorAll('#attention li')].filter(node => node.offsetWidth).map(node => node.getBoundingClientRect().right)`)
  assert.ok(cards.every(right => right <= 1020), cards.join())
  const all = await page.run<number>(`document.querySelectorAll('#attention li:not(.more)').length`)
  assert.equal(await text(page, '#attention-more'), `Ещё ${all - cards.length + 1}`)
  await click(page, '#attention-more')
  await page.until(`document.querySelectorAll('.menu-item').length === ${all - cards.length + 1}`)
})

check('on a phone the talk is one line and opens from below, and a panel leaves one line of the course', 'n=2&attention=0', PHONE, async page => {
  await page.until(`document.querySelector('#talk .last b')`)
  assert.equal((await page.box('#talk')).height, 44)
  await click(page, '#talk-last')
  await page.until(`document.getElementById('talk').dataset.mode === 'sheet'`)
  assert.equal((await page.box('#talk')).bottom, 844)
  await click(page, '#talk-less')
  await page.until(`document.getElementById('talk').dataset.mode === 'line'`)
  await page.run(`document.querySelector('#route-head').click()`)
  await page.until(`!document.getElementById('panel').hidden`)
  const { y, height } = await page.box('#course')
  assert.deepEqual([y, height, await page.run(`document.getElementById('talk').offsetHeight`), await page.run(`document.querySelector('.stops').offsetHeight`)], [8, 44, 0, 0])
})

check('what is not wanted is taken off from the menu, stays off, and gives its place to the graph', 'n=1&attention=0', DESK, async page => {
  const room = () => page.run<number[]>(`(() => { const { paddingTop, paddingBottom } = document.getElementById('graph').style; return [parseFloat(paddingTop), parseFloat(paddingBottom)] })()`)
  const [top, bottom] = await room() as [number, number]
  await page.other(60, 500)
  const press = async (name: string) => {
    await page.until(`[...document.querySelectorAll('.menu-item')].some(node => node.textContent === '${name}')`)
    await page.run(`[...document.querySelectorAll('.menu-item')].find(node => node.textContent === '${name}').click()`)
  }
  await press('Что показывать')
  await press('Ход работ')
  await press('Разговор')
  await page.until(`document.querySelectorAll('.menu-item[aria-checked=false]').length === 2`)
  const [above, below] = await room() as [number, number]
  assert.ok(above < top - 100 && below < bottom - 100, `${above} ${below}`)
  await page.run(`location.reload()`)
  await page.until(still)
  assert.deepEqual(await page.run(`['course', 'talk'].map(id => document.getElementById(id).offsetHeight)`), [0, 0])
})

check('who comes back to the tab is told what was done meanwhile', 'n=1&attention=0', DESK, async (page, world) => {
  const hide = (hidden: boolean) => page.run(`Object.defineProperty(document, 'hidden', { value: ${hidden}, configurable: true }); window.dispatchEvent(new Event('visibilitychange'))`)
  await hide(true)
  const { members } = world.graph.crews[0]!
  Object.assign(members[2]!, { state: 'done' })
  Object.assign(members[3]!, { state: 'done' })
  enliven(world.graph)
  await hide(false)
  await page.until(`document.getElementById('toast').textContent === 'Пока вас не было: готовы 2 шага'`)
})

check('a daemon that knows nothing of the live work leaves the page as it was', 'n=3&attention=0&old=1', DESK, async page => {
  assert.deepEqual(await page.run(`['course', 'talk'].map(id => document.getElementById(id).offsetHeight)`), [0, 0])
  await page.run(`document.querySelector('.marks [data-id="shop/builder:shop2"]').click()`)
  await page.until(`document.querySelector('#panel .speech')`)
  assert.equal(await text(page, '#panel .speech'), 'СейчасПравит cart.ts')
  assert.equal(await page.run(`document.querySelector('#panel .tokens').offsetHeight`), 0)
})

// ---------- crews talk to each other ----------

const tellPage = (world: World) => { world.speaks(); world.graph.at = Date.now(); world.send('graph', {}) }
const LINE = `document.querySelector('.marks [data-link="shop/lead|bot/lead"]')`
const lineMenu = async (page: Page, name: string) => {
  await page.run(`{ const node = ${LINE}, { x, y, width, height } = node.getBoundingClientRect(); node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x + width / 2, clientY: y + height / 2 })) }`)
  const row = `[...document.querySelectorAll('.menu-item')].find(node => node.querySelector('.menu-text').textContent === '${name}')`
  await page.until(row)
  const checked = await page.run<string | null>(`${row}.ariaChecked`)
  await page.run(`${row}.click()`)
  return checked
}

check('what one crew tells another is read on their line, and pressed it is read whole', 'n=3&attention=0', DESK, async (page, world) => {
  await page.run(WROTE)
  await rewritten(page)
  const label = `wrote.find(({ text }) => text.startsWith('Принята'))`
  assert.ok(!await page.run(`Boolean(${label})`), 'what was said before the page has opened is not told again')
  tellPage(world)
  await page.until(label)
  await pause(400)
  const { x, right, y, bottom } = await page.run<Word>(label), box = await page.box('#graph canvas')
  await page.press(box.x + (x + right) / 2, box.y + (y + bottom) / 2)
  await page.release(box.x + (x + right) / 2, box.y + (y + bottom) / 2)
  await page.until(`document.querySelector('#panel .passes .lit')`)
  assert.equal(await text(page, '#panel h2'), 'Магазин мерча и Бот записи')
  assert.match(await text(page, '#panel .passes .lit'), /Магазин мерча → Бот записиПринята работа «Починить оплату с телефона»\. Изменились src\/pay\.ts, src\/order\.ts и ещё 3/)
})

check('the two are silenced and let speak again in the menu of their line', 'n=3&attention=0', DESK, async (page, world) => {
  const mine = () => world.graph.links.filter(({ from, to }) => [from, to].sort().join() === 'bot,shop')
  assert.equal(await lineMenu(page, 'Разговаривают'), 'true')
  await page.until(`document.getElementById('toast').textContent.startsWith('Больше не разговаривают')`)
  assert.deepEqual(mine().map(({ quiet }) => quiet), [true, true])
  const last = JSON.stringify(mine().map(({ last }) => last))
  world.speaks()
  assert.equal(JSON.stringify(mine().map(({ last }) => last)), last)
  assert.equal(await lineMenu(page, 'Разговаривают'), 'false')
  await page.until(`document.getElementById('toast').textContent === 'Снова разговаривают'`)
  assert.deepEqual(mine().map(({ quiet }) => quiet), [undefined, undefined])
})

for (const size of [DESK, PHONE]) check(`the panel of a line keeps what is typed, says who has heard it, and never takes words for a page: ${size[0]}`, 'n=3&attention=0', size, async (page, world) => {
  await lineMenu(page, 'Сообщения…')
  await page.until(`document.querySelectorAll('#panel .passes li').length === 3`)
  assert.equal(await page.run('document.activeElement.id'), 'panel', 'the way from the keyboard goes on in it')
  assert.match(await text(page, '#panel .passes'), /Отвечает: После\..*Спрашивает: Промокод.*Поле total/s)
  const field = `document.getElementById('say-crews')`
  await page.run(`${field}.focus()`)
  await page.write('стоп')
  tellPage(world)
  await page.until(`document.querySelectorAll('#panel .passes li').length === 4`)
  assert.deepEqual(await page.run(`[${field}.value, document.activeElement.id]`), ['стоп', 'say-crews'])

  // Nobody is at work.
  const tasks = world.graph.crews.map(({ task }) => task!), states = tasks.map(({ state }) => state)
  tasks.forEach(task => { task.state = 'done' })
  await page.run(`document.querySelector('#panel .between .main').click()`)
  await page.until(`document.getElementById('toast').textContent.startsWith('Сейчас ни одна')`)
  assert.equal(await page.run(`${field}.value`), 'стоп')
  tasks.forEach((task, i) => { task.state = states[i]! })
  world.graph.crews.find(({ id }) => id === 'bot')!.task!.state = 'stopped'
  await page.run(`document.querySelector('#panel .between .main').click()`)
  await page.until(`document.querySelector('#panel [role=status]').textContent`)
  assert.equal(await text(page, '#panel [role=status]'), 'Услышат: «Магазин мерча». Сейчас ничего не делают и не услышат: «Бот записи».')
  assert.equal(await page.run(`${field}.value`), '')

  // As long as one waits for somebody, the list is read anew, and the mark goes when it has been heard.
  const evil = '<img src=x onerror="window.hurt = 1">', long = `${evil} ${'слово '.repeat(40)}`
  await page.run(`{ const real = fetch; window.mark = 'waits'; window.fetch = (path, ...rest) => path.endsWith('/news') ? Promise.resolve(new Response(JSON.stringify({ rows: [{ key: 'n90', at: 1, who: { name: 'А' }, to: { name: 'Б' }, kind: 'asks', text: ${JSON.stringify(`${long.slice(0, 159)}…`)}, whole: ${JSON.stringify(long)}, ...(window.mark && { mark }) }] }))) : real(path, ...rest) }`)
  tellPage(world)
  await page.until(`document.querySelector('#panel .fate')?.textContent === 'ждёт следующую задачу'`)
  await page.run(`document.querySelector('#panel .passes summary').click()`)
  await page.until(`document.querySelector('#panel .passes details').open`)
  assert.equal(await page.run(`document.querySelector('#panel .passes .short').offsetHeight`), 0, 'the beginning is not read twice')
  assert.ok((await text(page, '#panel .passes .long')).startsWith(`Спрашивает: ${evil}`))
  assert.deepEqual(await page.run(`[window.hurt ?? 0, document.querySelectorAll('#panel img').length]`), [0, 0])
  await page.run('window.mark = undefined')
  world.graph.at++
  world.send('graph', {})
  await page.until(`!document.querySelector('#panel .fate')`)
  assert.equal(await page.run(`document.querySelector('#panel .passes details').open`), true)
})

check('the talk says what a crew has told, asked and answered, and what has come of it', 'n=3&attention=0', DESK, async (page, world) => {
  await page.until(`document.querySelector('.said li.crews')`)
  const root = await page.run<string>(`document.querySelector('#talk .whose').textContent`), crew = world.graph.crews.find(({ name }) => name === root)!
  const row: TalkRow = { key: 'n91', at: Date.now(), who: { name: 'Бот записи' }, to: { name: 'Магазин мерча' }, kind: 'asks', text: '<img src=x onerror="window.hurt = 1"> Когда?', mark: 'waits' }
  const line = `[...document.querySelectorAll('.said li')].find(node => node.textContent.includes('Когда?'))`
  await page.run(`{ const list = document.querySelector('.said'); list.scrollTop = 0; list.dispatchEvent(new Event('scroll')) }`)
  world.send('talk', { root: crew.task!.id, row })
  await page.until(line)
  assert.match(await page.run<string>(`${line}.textContent`), /Бот записи→Магазин мерчаСпрашивает: <img src=x onerror="window\.hurt = 1"> Когда\?ждёт следующую задачу$/)
  const { mark, ...heard } = row
  world.send('talk', { root: crew.task!.id, row: heard })
  await page.until(`!${line}.querySelector('.fate')`)
  assert.equal(await text(page, '#talk .fresh'), 'Новое: 1', 'the same one is not new again')
  assert.equal(await page.run(`[...document.querySelectorAll('.said li')].filter(node => node.textContent.includes('Когда?')).length`), 1)
  assert.deepEqual(await page.run(`[window.hurt ?? 0, document.querySelectorAll('#talk img').length]`), [0, 0])
  await page.run(`document.querySelector('.said li.crews button').click()`)
  await page.until(`document.querySelector('#panel .between .lit')`)
  assert.equal(await text(page, '#panel h2'), 'Магазин мерча и Бот записи')
})

check('several chosen crews are told at once', 'n=3&attention=0', NARROW, async (page, world) => {
  await page.run(`for (const id of ['shop', 'bot']) document.querySelector('.marks [data-id="' + id + '"]').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))`)
  await page.until(`!document.getElementById('picked').hidden`)
  await page.run(`[...document.querySelectorAll('#picked button')].find(node => node.textContent === 'Ещё').click()`)
  const row = `[...document.querySelectorAll('.menu-text')].find(node => node.textContent === 'Сказать всем…')`
  await page.until(row)
  await page.run(`${row}.closest('button').click()`)
  await page.until(`document.activeElement.id === 'say-crews'`)
  assert.match(await text(page, '#panel'), /Сказать всемМагазин мерча, Бот записи/)
  world.graph.crews.find(({ id }) => id === 'bot')!.task!.state = 'running'
  await page.write('Цены не трогать')
  await page.run(`document.querySelector('#panel .main').click()`)
  await page.until(`document.querySelector('#panel [role=status]').textContent === 'Услышат: «Магазин мерча», «Бот записи».'`)
})
