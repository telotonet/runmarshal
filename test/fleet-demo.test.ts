import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { GraphCrew } from '../src/types.ts'
import { serve } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// The window "Все агенты" over the graph: its filters, the search by a helper, its own graph, and the road from a helper to its executor.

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
function check(name: string, query: string, [width, height]: readonly [number, number], body: (page: Page, crews: GraphCrew[]) => Promise<void>): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 90_000 }, async () => {
    const key = `live=0&${query}&turn=${++turn}`
    const { graph, streams } = demo.world(key)
    const page = await chrome.open(`http://127.0.0.1:${(demo.server.address() as AddressInfo).port}/ui?${key}#demo`, width, height)
    try {
      await page.until(still)
      while (!streams.size) await new Promise(done => setTimeout(done, 10))
      await body(page, graph.crews)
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
const openFleet = async (page: Page) => {
  await click(page, '#fleet')
  await page.until(`document.querySelector('.fleet').open && document.querySelector('.fleet-card')`)
}
const shownCards = (page: Page) => page.run<string[]>(`[...document.querySelectorAll('.fleet-card')].filter(node => node.offsetWidth).map(node => node.dataset.crew)`)
const tabCount = (page: Page, key: string) => page.run<number>(`Number(/(\\d+)$/.exec(document.querySelector('.fleet-tools [data-filter="${key}"]').textContent)[1])`)

check('the button opens the window; the filters, the search by a helper and the graph of its own find the same crews, and a helper opens its executor', 'n=6&helpers=3', DESK, async (page, crews) => {
  await openFleet(page)
  assert.equal(await page.run(`document.querySelector('.fleet-head h2').textContent`), 'Все агенты')
  const expected = crews.map(crew => crew.id)
  assert.deepEqual((await shownCards(page)).sort(), [...expected].sort(), 'at first the whole fleet')
  assert.equal(await tabCount(page, 'all'), expected.length)
  const owners = crews.filter(crew => crew.state === 'you' || crew.task?.waitsAnswer === true || crew.inbox.length > 0).map(crew => crew.id)
  assert.ok(owners.length > 0 && owners.length < expected.length, 'the filter shows less than everything')
  await click(page, '.fleet-tools [data-filter="owner"]')
  await page.until(`document.querySelectorAll('.fleet-card').length === ${owners.length}`)
  assert.deepEqual(await shownCards(page), owners)
  assert.equal(await tabCount(page, 'owner'), owners.length)
  assert.equal(await page.run(`document.querySelector('.fleet-tools [data-filter="owner"]').getAttribute('aria-pressed')`), 'true')
  await click(page, '.fleet-tools [data-filter="all"]')
  await page.until(`document.querySelectorAll('.fleet-card').length === ${expected.length}`)
  const shop = crews.find(crew => crew.id === 'shop')!, member = shop.members.find(m => m.helpers?.length)!, helper = member.helpers![0]
  await page.run(`document.querySelector('.fleet-head input[type=search]').focus()`)
  await page.write(helper.name)
  await page.until(`[...document.querySelectorAll('.fleet-card')].length === 1 && document.querySelector('.fleet-card').dataset.crew === 'shop'`)
  assert.ok((await page.run<string[]>(`[...document.querySelectorAll('.fleet-helper b')].map(node => node.textContent)`)).includes(helper.name), 'the helper itself stands in the finding')
  await page.run(`const at = document.querySelector('.fleet-head input[type=search]'); at.value = ''; at.dispatchEvent(new Event('input'))`)
  await page.until(`document.querySelectorAll('.fleet-card').length === ${expected.length}`)
  await click(page, '.fleet-tools .quiet')
  await page.until(`document.querySelector('.fleet-map canvas') && document.querySelector('.fleet-list').hidden`)
  assert.equal(await page.run(`document.querySelector('.fleet-tools .quiet').textContent`), 'Список')
  await click(page, '.fleet-tools .quiet')
  await page.until(`!document.querySelector('.fleet-map canvas') && !document.querySelector('.fleet-list').hidden`)
  assert.equal(await page.run(`document.querySelector('.fleet-tools .quiet').textContent`), 'Граф')
  const target = `${shop.id}/${member.id}#${helper.id}`
  await page.run(`document.querySelector('.fleet-helper[data-target="${target}"]').scrollIntoView({ block: 'center' })`)
  await click(page, `.fleet-helper[data-target="${target}"]`)
  await page.until(`!document.querySelector('.fleet').open && !document.getElementById('panel').hidden`)
  assert.equal(await page.run(`document.querySelector('#panel h2').textContent`), member.title, 'the panel of the helper’s own executor')
  assert.ok((await page.run<string>(`document.getElementById('panel').textContent`)).includes(helper.name))
})

check('on a phone the window fits the screen, the task button is reachable, Escape closes it', 'n=6&helpers=3', PHONE, async page => {
  assert.ok(await page.run(`document.getElementById('fleet').offsetWidth > 0`), 'the button is reachable on a phone')
  await openFleet(page)
  const { x, right } = await page.box('.fleet')
  assert.ok(x >= 0 && right <= 390, 'the window fits the screen')
  assert.equal(await page.run(`document.documentElement.scrollWidth <= window.innerWidth`), true, 'no horizontal scroll')
  const task = await page.run<{ w: number, right: number } | null>(`(() => { const b = [...document.querySelectorAll('.fleet-card .fleet-row button')].find(node => node.textContent.includes('Задача'))
    return b && { w: b.offsetWidth, right: b.getBoundingClientRect().right } })()`)
  assert.ok(task && task.w > 0 && task.right <= 390, 'the button of the task is reachable')
  await page.key('Escape', 27)
  await page.until(`!document.querySelector('.fleet').open`)
})

for (const screen of [DESK, PHONE]) check('outside sessions keep parents on search, width ' + screen[0], 'n=2', screen, async page => {
  await openFleet(page)
  await click(page, '.outside-tab')
  await page.until('document.querySelectorAll(".outside-line").length === 6')
  assert.ok((await page.box('.outside-line strong')).width > 100)
  assert.ok(await page.run('Array.from(document.querySelectorAll(".outside-line")).every(n => n.scrollWidth <= n.clientWidth)'))
  await page.run('document.querySelector(".fleet-head input").focus()')
  await page.write('Qwen')
  await page.until('document.querySelectorAll(".outside-line").length === 3')
  await click(page, '.outside-tab')
  await page.until('!document.querySelector(".outside-line")')
})
