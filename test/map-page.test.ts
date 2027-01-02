import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { Outside } from '../src/external.ts'
import { working } from '../src/external.ts'
import type { Pair } from '../src/reach.ts'
import { demo, serve } from '../web/demo.ts'
import { hasChrome, openChrome } from './chrome.ts'
import { helpersOf, mapGraph } from '../web/marshal-map.ts'

// The map of the first screen: every agent of this Mac with its helpers, and what the owner does with them there.

const HOUR = 3600_000, now = Date.now()
const row = (id: string, more: Partial<Outside> = {}): Outside => ({ id, source: 'Claude Code', parent: null, project: 'shop', title: id, agent: '', model: 'opus', state: 'busy', updated: now, ...more })

test('a session stands on the map with its helpers, whoever has just finished stays, and the old ones come only when asked for', () => {
  const rows = [
    row('main', { state: 'idle' }), row('one', { parent: 'main', tool: 'Grep' }), row('two', { parent: 'one', state: 'idle' }), row('lost', { parent: 'main', state: 'stale', updated: now - HOUR }),
    row('ended', { state: 'idle', updated: now - HOUR }), row('old', { state: 'idle', updated: now - 9 * HOUR }), row('old-helper', { parent: 'old', state: 'idle', updated: now - 9 * HOUR }), row('tied', { state: 'idle', updated: now - 90 * HOUR }),
  ]
  const graph = demo(1, now), pairs: Pair[] = [{ id: 'p', a: 'tied', b: 'main', note: 'зачем', live: true, seen: {}, sent: [5], at: 1 }]
  const names = (hours: number) => mapGraph(graph, rows, pairs, hours, now).crews.slice(1).map(({ name }) => name)
  assert.deepEqual(names(0), ['main', 'tied'])
  assert.deepEqual(names(3), ['main', 'ended', 'tied'])
  assert.deepEqual(names(24), ['main', 'ended', 'old', 'tied'])
  const shown = mapGraph(graph, rows, pairs, 24, now), main = shown.crews.find(({ name }) => name === 'main')!
  assert.deepEqual(main.members.map(({ id, role, state, doing }) => [id, role, state, doing]), [
    ['lead', 'lead', 'working', 'ждёт субагентов'], ['one', 'builder', 'working', 'Ищет в коде'], ['two', 'builder', 'done', undefined], ['lost', 'builder', 'idle', undefined]])
  assert.deepEqual(shown.crews.find(({ name }) => name === 'old')!.members.map(({ id, result }) => [id, result]), [['lead', 'субагентов: 1']])
  assert.deepEqual(shown.links.filter(({ id }) => id.startsWith('pair:')).map(({ from, to, note, at }) => [from, to, note, at]), [['session:tied', 'session:main', 'зачем', 5], ['session:main', 'session:tied', undefined, 5]])
  assert.equal(graph.crews.length, 1, 'what the server has sent is not changed')
  assert.equal(working(rows), 1, 'a session that waits for its helpers is at work, and it is one')
  assert.deepEqual(helpersOf([row('a', { parent: 'b' }), row('b', { parent: 'a' })], 'a').map(({ id }) => id), ['b'], 'a ring of parents has an end')
})

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof openChrome>>['open']>>
let chrome: Awaited<ReturnType<typeof openChrome>>, service: ReturnType<typeof serve>
before(async () => { if (hasChrome) { service = serve(0); chrome = await openChrome() } })
after(async () => { await chrome?.close(); service?.server.closeAllConnections(); service?.server.close() })
const at = (page: Page, id: string) => page.run<{ x: number, y: number }>(`(() => { const { x, y, width, height } = document.querySelector('[data-id=${JSON.stringify(id)}]').getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 } })()`)
const lead = (id: string) => `session:${id}/lead`

test('on the map the owner looks into a helper, ties two sessions with the mouse and writes to several at once', { skip: !hasChrome, timeout: 60_000 }, async () => {
  const page = await chrome.open(`http://127.0.0.1:${(service.server.address() as AddressInfo).port}/ui/marshal?live=0#demo`, 1440, 900)
  const still = () => page.until(`document.querySelector('.graph')?.dataset.still`)
  const shows = (text: string, within = '#drawer') => page.until(`document.querySelector(${JSON.stringify(within)})?.innerText.includes(${JSON.stringify(text)})`)
  const press = (text: string, within: string) => page.until(`(() => { const found = [...document.querySelectorAll('${within} button')].find(node => node.textContent === ${JSON.stringify(text)}); found?.click(); return found })()`)
  await shows('3 агента работают', '.over')
  await shows('2 субагента', '.over')
  await still()

  const helper = await at(page, 'session:Claude Code:s1/Claude Code:agent-h1')
  await page.press(helper.x, helper.y)
  await page.release(helper.x, helper.y)
  await shows('Найти тесты для промокодов')
  await press('Главный: Новый формат ответа API', '#drawer')
  await shows('Субагенты: 3, работают 2')
  await press('×', '#drawer')
  await page.until(`document.querySelector('#drawer').hidden`)
  await still()

  const from = await at(page, lead('OpenCode:s3')), to = await at(page, lead('Codex:s2'))
  await page.press(from.x, from.y)
  for (const part of [0.2, 0.6, 1]) await page.moveTo(from.x + (to.x - from.x) * part, from.y + (to.y - from.y) * part)
  await page.release(to.x, to.y)
  await shows('Перенос базы на новый сервер ⇄ Витрина на новом API')
  await press('Связать', '#drawer')
  await page.until(`document.querySelector('#drawer').hidden && document.querySelectorAll('.graph [data-link]').length === 3`)
  await still()

  await page.run(`window.sent = []; const real = window.fetch; window.fetch = (url, init) => { if (init?.method === 'POST') sent.push([decodeURIComponent(new URL(url, location).pathname), init.body]); return real(url, init) }; 0`)
  for (const id of ['Codex:s2', 'OpenCode:s3']) {
    const { x, y } = await at(page, lead(id))
    for (const type of ['mousePressed', 'mouseReleased']) await page.say('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, modifiers: 8 })
  }
  await page.until(`document.querySelectorAll('.whom span').length === 2`)
  await page.run(`const box = document.querySelector('#map-say'); box.value = 'Заканчивайте'; box.dispatchEvent(new Event('input')); 0`)
  await press('Отправить', '.under')
  await page.until(`sent.length === 2 && !document.querySelector('.whom')`)
  assert.deepEqual(await page.run('sent'), ['Codex:s2', 'OpenCode:s3'].map(id => [`/api/outside/${id}`, '{"text":"Заканчивайте"}']))
  await page.close()
})
