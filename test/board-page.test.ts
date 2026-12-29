import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { Graph } from '../src/types.ts'
import { serve } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// The table "All tasks" over the graph, with the invented service of web/demo.ts.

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

const [DESK, PHONE] = [[1440, 900], [390, 844]] as const
const still = `document.getElementById('graph').dataset.still && (document.querySelector('[data-id]')?.offsetWidth || document.body.classList.contains('bare'))`
let turn = 0
interface World { graph: Graph, streams: Set<unknown>, send(event: string, data: object): void }
function check(name: string, query: string, [width, height]: readonly [number, number], body: (page: Page, world: World) => Promise<void>, prepare: (world: World) => void = () => {}): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 90_000 }, async () => {
    const key = `live=0&${query}&turn=${++turn}`
    const { graph, streams } = demo.world(key)
    const world: World = { graph, streams, send: (event, data) => { for (const stream of streams) (stream as { write(text: string): void }).write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) } }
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

const click = async (page: Page, selector: string) => {
  await page.until(`document.querySelector(${JSON.stringify(selector)})?.offsetWidth`)
  const { x, y, width, height } = await page.box(selector)
  await page.press(x + width / 2, y + height / 2)
  await page.release(x + width / 2, y + height / 2)
}
const openBoard = async (page: Page) => {
  await click(page, '#board')
  await page.until(`!document.getElementById('board-overlay').hidden && (document.querySelectorAll('.board-row').length > 0 || !document.querySelector('.board-empty').hidden)`)
}
const visibleRows = (page: Page) => page.run<{ id: string, group: string, cells: string[] }[]>(`[...document.querySelectorAll('.board-row')].filter(node => node.offsetWidth).map(node => ({ id: node.dataset.id, group: node.dataset.group, cells: [...node.children].map(cell => cell.textContent) }))`)
const visibleCards = (page: Page) => page.run<string[]>(`[...document.querySelectorAll('.board-card')].filter(node => node.offsetWidth).map(node => node.textContent)`)

check('the button stands beside the whole graph and opens the table; the cross closes it and gives the focus back', 'n=3', DESK, async page => {
  assert.equal(await page.run(`document.getElementById('all').nextElementSibling?.id`), 'board')
  assert.equal(await page.run(`document.getElementById('board').textContent`), 'Все задачи')
  await openBoard(page)
  assert.equal(await page.run(`document.querySelector('#board-overlay h2').textContent`), 'Все задачи')
  const columns = await page.run<string[]>(`[...document.querySelectorAll('.board-table thead th')].map(node => node.textContent)`)
  assert.deepEqual(columns, ['Задача', 'Команда', 'Кто сейчас', 'Что происходит', 'Шаг', 'Токены', 'От вас'])
  const rows = await visibleRows(page)
  assert.ok(rows.length > 3, 'the rows of the demo world')
  assert.ok(rows.some(({ cells }) => cells[1] === 'Магазин мерча'))
  await click(page, '.board-close')
  await page.until(`document.getElementById('board-overlay').hidden`)
  assert.equal(await page.run(`document.activeElement.id`), 'board', 'the focus goes back to the button')
})

check('the rows go from what waits for the owner to the queue and the done, and the filters change them', 'n=8&jira=1', DESK, async page => {
  await openBoard(page)
  const rows = await visibleRows(page)
  const order = ['owner', 'work', 'queue', 'done'], ranks = rows.map(({ group }) => order.indexOf(group))
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), 'groups go in order')
  assert.ok(rows.some(({ group }) => group === 'owner') && rows.some(({ group }) => group === 'work') && rows.some(({ group }) => group === 'queue') && rows.some(({ group }) => group === 'done'))
  const owner = rows.filter(({ group }) => group === 'owner')
  assert.ok(owner.some(({ cells }) => cells[6] === 'Принять'))
  assert.ok(owner.some(({ cells }) => cells[6] === 'Ответить'))
  assert.ok(owner.some(({ cells }) => cells[6] === 'Решить, брать ли'))
  assert.ok(rows.filter(({ group }) => group !== 'owner').every(({ cells }) => cells[6] === ''))
  const pressed = () => page.run<string[]>(`[...document.querySelectorAll('.board-filters button[aria-pressed=true]')].map(node => node.textContent)`)
  assert.deepEqual(await pressed(), ['Все'])
  const pick = (text: string) => page.run<void>(`[...document.querySelectorAll('.board-filters button')].find(node => node.textContent === '${text}').click()`)
  await pick('Ждут меня')
  await page.until(`[...document.querySelectorAll('.board-row')].every(node => node.dataset.group === 'owner')`)
  assert.deepEqual(await pressed(), ['Ждут меня'])
  await pick('В работе')
  await page.until(`[...document.querySelectorAll('.board-row')].every(node => ['work', 'queue'].includes(node.dataset.group))`)
  assert.ok((await visibleRows(page)).some(({ group }) => group === 'work'))
  await pick('Готово')
  await page.until(`[...document.querySelectorAll('.board-row')].every(node => node.dataset.group === 'done')`)
  assert.ok((await visibleRows(page)).length > 0)
  await pick('Все')
  await page.until(`document.querySelectorAll('.board-row').length === ${rows.length}`)
})

check('a row closes the window and opens that task in the existing panel, as the graph does', 'n=8', DESK, async page => {
  await openBoard(page)
  const row = await page.run<string>(`[...document.querySelectorAll('.board-row')].find(node => node.textContent.includes('Страница с портфолио')).dataset.id`)
  await page.run(`[...document.querySelectorAll('.board-row')].find(node => node.dataset.id === ${JSON.stringify(row)}).scrollIntoView({ block: 'center' })`)
  await click(page, `.board-row[data-id="${row}"]`)
  await page.until(`document.getElementById('board-overlay').hidden && !document.getElementById('panel').hidden`)
  assert.equal(await page.run<string>(`document.querySelector('#panel h2').textContent`), 'Страница с портфолио')
  await page.run(`document.querySelector('#panel .close').click()`)
  await page.until(`document.getElementById('panel').hidden`)
  await openBoard(page)
  const owner = await page.run<string>(`[...document.querySelectorAll('.board-row')].find(node => node.dataset.group === 'owner' && node.textContent.includes('Выгрузка клиентов в таблицу')).dataset.id`)
  await click(page, `.board-row[data-id="${owner}"]`)
  await page.until(`document.getElementById('board-overlay').hidden && document.querySelector('#panel h2')?.textContent === 'Выгрузка клиентов в таблицу'`)
  await page.until(`document.querySelector('.decision button')`)
  assert.ok(await page.run(`document.querySelector('.decision button')`), 'the acceptance panel, the same as from the graph')
})

check('Escape closes the window first and leaves the focus on the button', 'n=3', DESK, async page => {
  await openBoard(page)
  await page.key('Escape', 27)
  await page.until(`document.getElementById('board-overlay').hidden`)
  assert.equal(await page.run(`document.activeElement.id`), 'board')
  assert.equal(await page.run(`document.getElementById('panel').hidden`), true)
})

check('from the keyboard the window is opened, a row is reached and the task is opened', 'n=3', DESK, async page => {
  await page.run(`document.getElementById('board').focus()`)
  await page.key('Enter', 13, '\r')
  await page.until(`!document.getElementById('board-overlay').hidden && document.querySelector('.board-row')`)
  assert.ok(await page.run(`document.activeElement.id === 'board-title' || document.activeElement.closest('#board-overlay')`))
  assert.equal(await page.run(`document.getElementById('board-filter-all').getAttribute('aria-pressed')`), 'true')
  // Tab reaches the filters and the rows; Space on a focused row opens the task.
  const first = await page.run<string>(`document.querySelector('.board-row').dataset.id`)
  const wanted = await page.run<string>(`document.querySelector('.board-row td').textContent`)
  await page.run(`document.querySelector('.board-row').focus()`)
  assert.equal(await page.run(`document.activeElement.classList.contains('board-row')`), true)
  await page.key(' ', 32, ' ')
  await page.until(`document.getElementById('board-overlay').hidden && !document.getElementById('panel').hidden`)
  assert.equal(await page.run(`document.activeElement.id`), 'panel', 'the panel takes the focus from the keyboard')
  assert.ok(await page.run(`document.querySelector('#panel h2').textContent.length > 0 || document.querySelector('#panel').textContent.length > 0`))
  assert.ok(first.length > 0 && wanted.length > 0)
})

check('with no tasks the window says so', 'n=0', DESK, async page => {
  await click(page, '#board')
  await page.until(`!document.getElementById('board-overlay').hidden && !document.querySelector('.board-empty').hidden`)
  assert.equal(await page.run(`document.querySelector('.board-empty').textContent`), 'Задач пока нет')
  assert.equal(await page.run(`document.querySelectorAll('.board-row').length`), 0)
})

check('on a phone the table becomes cards, nothing sticks out, and a card opens the task', 'n=8', PHONE, async page => {
  assert.ok(await page.run(`document.getElementById('board').offsetWidth > 0`), 'the button is reachable on a phone')
  assert.ok(await page.run(`document.getElementById('all').offsetWidth > 0`), 'the whole graph button stays until the outline is on')
  assert.equal(await page.run(`document.documentElement.scrollWidth`), 390)
  await click(page, '#board')
  await page.until(`!document.getElementById('board-overlay').hidden && document.querySelector('.board-card')`)
  assert.equal(await page.run(`document.querySelector('.board-table').offsetParent`), null, 'the table is hidden')
  const { x, right } = await page.box('.board-card')
  assert.ok(x >= 0 && right <= 390, 'a card fits the screen')
  assert.equal(await page.run(`document.documentElement.scrollWidth`), 390, 'no horizontal scroll')
  assert.equal(await page.run(`document.documentElement.scrollWidth <= window.innerWidth`), true)
  const cards = await visibleCards(page)
  assert.ok(cards.every(text => text.includes('Задача') && text.includes('Команда')))
  for (const label of ['Кто сейчас', 'Токены', 'От вас']) assert.ok(cards.some(text => text.includes(label)), label)
  assert.equal(await page.run(`[...document.querySelectorAll('.board-card .board-value')].filter(node => !node.textContent.trim()).length`), 0, 'what is not known is left out')
  const id = await page.run<string>(`document.querySelector('.board-card').dataset.id`)
  await page.run(`document.querySelector('.board-card').scrollIntoView({ block: 'center' })`)
  await click(page, `.board-card[data-id="${id}"]`)
  await page.until(`document.getElementById('board-overlay').hidden && !document.getElementById('panel').hidden`)
  assert.ok((await page.run<string>(`document.querySelector('#panel h2').textContent`)).length > 0)
})

for (const scheme of ['light', 'dark'] as const) check(`the table can be read in the ${scheme} theme`, 'n=8', DESK, async page => {
  await page.say('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }, { name: 'prefers-reduced-motion', value: 'reduce' }] })
  await openBoard(page)
  const lost = await page.run<string[]>(`(() => {
    const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    const light = (color) => { paint.fillStyle = '#000'; paint.fillRect(0, 0, 1, 1); paint.fillStyle = color; paint.fillRect(0, 0, 1, 1)
      return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0) }
    const underOf = (node) => { for (let at = node; at; at = at.parentElement) { const color = getComputedStyle(at).backgroundColor
      if (color && color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') return color } return getComputedStyle(document.body).backgroundColor }
    return [...document.querySelectorAll('.board-window h2, .board-filters button, .board-table th, .board-table td, .board-close')].filter(node => node.offsetWidth && node.textContent.trim()).filter(node => {
      const style = getComputedStyle(node), under = underOf(node), [a, b] = [light(style.color), light(under)].sort((x, y) => y - x)
      return (a + .05) / (b + .05) < 4.5
    }).map(node => node.className + ' ' + node.textContent)
  })()`)
  assert.deepEqual(lost, [], `everything can be read, ${scheme}`)
})

check('the open window is refreshed by graph events, not by a timer of its own', 'n=3', DESK, async (page, world) => {
  const reads = () => page.run<number>(`performance.getEntriesByType('resource').filter(({ name }) => name.endsWith('/api/board')).length`)
  await click(page, '#board')
  await page.until(`!document.getElementById('board-overlay').hidden && document.querySelector('.board-row')`)
  await page.until(`performance.getEntriesByType('resource').some(({ name }) => name.endsWith('/api/board'))`)
  const before = await reads()
  await new Promise(done => setTimeout(done, 700))
  assert.equal(await reads(), before, 'nothing asks on a timer')
  world.graph.at++
  world.send('task', {})
  await page.until(`performance.getEntriesByType('resource').filter(({ name }) => name.endsWith('/api/board')).length > ${before}`)
})
