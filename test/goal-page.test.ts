import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { GoalView } from '../src/goal.ts'
import type { Graph, GraphCrew } from '../src/types.ts'
import { demo, demoGoal, demoGoals, serve } from '../web/demo.ts'
import { goalAvailability, goalCrewIds, goalFor, goalLinkIds, goalsOf, GOAL_WHY } from '../web/goal.ts'
import { headline } from '../web/app.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// The common thing of several crews in a real browser. The service is web/demo.ts.

let calls: { method: string, path: string, body: any }[] = []
let refuse: (method: string, path: string, body: any) => string | void = () => {}
let demoServer: ReturnType<typeof serve>
let chrome: Awaited<ReturnType<typeof openChrome>>
before(async () => {
  if (!hasChrome) return
  demoServer = serve(0, (method, path, body) => { calls.push({ method, path, body }); return refuse(method, path, body) })
  await once(demoServer.server, 'listening')
  chrome = await openChrome()
})
after(async () => {
  if (!hasChrome) return
  try {
    await chrome.close()
  } finally {
    demoServer.server.closeAllConnections()
    await new Promise<void>(done => demoServer.server.close(() => done()))
  }
})

// ---------- the contract in words ----------

test('a common thing says exactly why it cannot begin', () => {
  const graph = demo(5, Date.now(), false)
  assert.deepEqual(goalAvailability(graph, []), { ok: false, why: GOAL_WHY.few })
  assert.deepEqual(goalAvailability(graph, ['shop']), { ok: false, why: 'Выберите хотя бы две команды' })
  assert.deepEqual(goalAvailability(graph, ['shop', 'bot']), { ok: true })
  assert.deepEqual(goalAvailability(graph, ['shop', 'bot', 'site', 'game', 'reels']), { ok: false, why: 'В одно дело можно объединить не больше четырёх команд' })
  assert.deepEqual(goalAvailability(graph, ['shop', 'bot'], ['resource:agent:opus']), { ok: false, why: 'Для общего дела выберите только команды' })
  assert.deepEqual(goalAvailability(graph, ['shop', 'site']), { ok: false, why: 'Команды «Магазин мерча» и «Сайт студии» не связаны. Сначала свяжите их' })
  // A link in the other direction still joins them.
  const reversed = demo(3, Date.now(), false)
  reversed.links = [{ id: 'l', from: 'bot', to: 'shop' }]
  assert.deepEqual(goalAvailability(reversed, ['shop', 'bot']), { ok: true })
  // A craft project is refused before the link is even looked at.
  const closed = demo(3, Date.now(), false)
  closed.crews.find(({ id }) => id === 'bot')!.locked = 'рабочий проект'
  assert.deepEqual(goalAvailability(closed, ['shop', 'bot']), { ok: false, why: 'Команда «Бот записи» из рабочего проекта. Общее дело для рабочих проектов недоступно' })
  // One folder is the service's word, not the page's: the page lets it through.
  const one = demo(2, Date.now(), false)
  one.crews.find(({ id }) => id === 'shop')!.project = 'shop'
  one.crews.find(({ id }) => id === 'bot')!.project = 'shop'
  assert.deepEqual(goalAvailability(one, ['shop', 'bot']), { ok: true })
})

test('an active common thing joins its crews and their links, and ends when accepted or rejected', () => {
  const graph = demo(3, Date.now(), false)
  assert.deepEqual([...goalCrewIds(graph)], [])
  demoGoals(graph, 'accept')
  assert.deepEqual([...goalCrewIds(graph)], ['shop', 'bot'])
  assert.deepEqual([...goalLinkIds(graph)].sort(), ['l1', 'l1-back'])
  const goal = goalsOf(graph)[0]!
  assert.deepEqual(goal.parts.map(({ state }) => state), ['done', 'done'])
  assert.ok(goal.parts.every(({ stops }) => stops?.every(({ state }) => state === 'done')))

  const route = demoGoal(graph)
  const handed = route('GET', '/api/tasks/goal-1/handover') as any
  assert.ok(handed.goal.parts.every(({ project, files }: any) => project.startsWith('/Users/me/Projects/') && files.length > 0))
  route('POST', '/api/tasks/goal-1/reject', {})
  assert.equal(goal.phase, 'rejected')
  assert.deepEqual([...goalCrewIds(graph)], [])
  assert.deepEqual(goal.parts.map(({ state }) => state), ['done', 'done'])

  const second = demo(2, Date.now(), false)
  demoGoals(second, 'accept')
  const other = goalsOf(second)[0]!
  const secondRoute = demoGoal(second)
  secondRoute('POST', '/api/tasks/goal-1/accept', { agreed: [] })
  assert.equal(other.phase, 'accepted')
  assert.deepEqual([...goalCrewIds(second)], [])

  // One that waits for the owner is over only when he says so, and one that has become a task of one crew marks nobody.
  for (const [mode, crews] of [['ask', 2], ['error', 2], ['findings', 2], ['one', 0]] as const) {
    const world = demo(2, Date.now(), false)
    demoGoals(world, mode)
    assert.equal(goalCrewIds(world).size, crews, mode)
  }

  const third = demo(2, Date.now(), false)
  demoGoals(third, 'accept')
  const kept = goalsOf(third)[0]!
  const before = JSON.stringify(kept.parts)
  demoGoal(third)('POST', '/api/tasks/goal-1/reject', {})
  assert.equal(JSON.stringify(kept.parts), before, 'reject changes no part')
})

test('what waits for the owner goes before what he looked at, and a task of its own shows its own course', () => {
  const graph = demo(3, Date.now(), false)
  demoGoals(graph, 'accept')
  const other = crewIn(graph, 'site'), shop = crewIn(graph, 'shop')
  shop.task!.course = { stops: goalsOf(graph)[0]!.parts[0]!.stops! }
  other.task = { ...shop.task!, id: 'site-task', state: 'done' }
  assert.equal(goalFor(graph, { followed: 'site' })?.id, 'goal-1', 'the followed task is over')
  assert.equal(goalFor(graph, { selected: 'site', followed: 'site' }), undefined, 'he has opened that crew himself')
  other.task!.state = 'running'
  assert.equal(goalFor(graph, { followed: 'site' }), undefined)
  assert.equal(goalFor(graph, { selected: 'shop' })?.id, 'goal-1')
  shop.task = { ...shop.task!, id: 'own', state: 'running' }
  assert.equal(goalFor(graph, { selected: 'shop' }), undefined, 'the crew does something else now')
  shop.task.state = 'done'
  assert.equal(goalFor(graph, { selected: 'shop' })?.id, 'goal-1')
})

test('the heading knows of a common thing: that it waits for the owner and that it goes on', () => {
  const graph = demo(2, Date.now(), false)
  for (const crew of graph.crews) crew.state = 'idle'
  assert.equal(headline(graph).title, 'Всё спокойно')
  demoGoals(graph, '1')
  assert.equal(headline(graph).title, 'Идёт общее дело')
  demoGoals(graph, 'ask')
  assert.equal(headline(graph).title, 'Нужны вы')
})

// ---------- the page ----------

interface World { graph: Graph, streams: Set<ServerResponse> }
const [DESK, PHONE] = [[1440, 900], [390, 844]] as const
const SHOTS = process.env.BATON_SHOTS
const TWIN_A = 'Склад', TWIN_B = 'Доставка'
let turn = 0

function check(name: string, query: string, [width, height]: readonly [number, number], body: (page: Page, world: World) => Promise<void>, theme = 'dark'): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 90_000 }, async () => {
    const key = `live=0&${query}&turn=${++turn}`, world = demoServer.world(key) as World
    refuse = () => {}
    const page = await chrome.open('about:blank', width, height)
    await page.say('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: theme }] })
    await page.say('Page.enable')
    await page.say('Page.addScriptToEvaluateOnNewDocument', { source: `window.wrongs = []
      const said = console.error; console.error = (...all) => { wrongs.push(all.join(' ')); said(...all) }
      addEventListener('error', event => wrongs.push(event.message)); addEventListener('unhandledrejection', event => wrongs.push(String(event.reason)))` })
    try {
      await page.say('Page.navigate', { url: `http://127.0.0.1:${(demoServer.server.address() as AddressInfo).port}/ui?${key}#code` })
      await page.until(`document.getElementById('graph').dataset.still && document.querySelector('[data-id]')?.offsetWidth`)
      await waitFor(() => world.streams.size > 0, 'the page did not connect')
      calls = []
      await body(page, world)
      const wrongs = await page.run<string[]>('wrongs')
      assert.deepEqual(wrongs.filter(one => !one.includes('ResizeObserver loop')), [], 'nothing has gone wrong unseen')
    } finally {
      await page.close()
      await waitFor(() => world.streams.size === 0, 'the page did not disconnect')
    }
  })
}

const pause = (ms: number) => new Promise(done => setTimeout(done, ms))
const waitFor = async (ready: () => boolean, why: string) => {
  const end = Date.now() + 10_000
  while (!ready()) {
    if (Date.now() > end) throw new Error(why)
    await pause(10)
  }
}
const waitForRows = async (ready: () => Promise<boolean>, why: string) => {
  const end = Date.now() + 10_000
  while (!await ready()) {
    if (Date.now() > end) throw new Error(why)
    await pause(10)
  }
}
const text = (page: Page, selector: string) => page.run<string>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)
const crewIn = (graph: Graph, id: string): GraphCrew => graph.crews.find(crew => crew.id === id)!
const crewOf = (world: World, id: string): GraphCrew => crewIn(world.graph, id)
const goalOf = (world: World, id = 'goal-1'): GoalView => goalsOf(world.graph).find(goal => goal.id === id)!
const made = async (count: number) => {
  const end = Date.now() + 10_000
  while (calls.length < count && Date.now() < end) await pause(20)
  assert.ok(calls.length >= count, `only ${JSON.stringify(calls)}`)
  return calls
}
const fresh = async (page: Page, world: World) => {
  world.graph.at++
  for (const stream of world.streams) stream.write('event: graph\ndata: {}\n\n')
  await page.until(`document.getElementById('graph').dataset.at === '${world.graph.at}'`)
}
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return
  const { data } = await page.say('Page.captureScreenshot', { format: 'png' })
  mkdirSync(SHOTS, { recursive: true })
  writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data as string, 'base64'))
}
const middle = async (page: Page, selector: string): Promise<[number, number]> => {
  const { x, y, width, height } = await page.box(selector)
  return [x + width / 2, y + height / 2]
}
const markAt = async (page: Page, id: string): Promise<[number, number]> => middle(page, `.marks [data-id="${id}"]`)
const clickAt = async (page: Page, [x, y]: readonly [number, number], modifiers = 0) => {
  for (const type of ['mousePressed', 'mouseReleased']) await page.say('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, modifiers })
}
const shiftPick = async (page: Page, ...ids: string[]) => {
  for (const id of ids) await clickAt(page, await markAt(page, id), 8)
  await page.until(`!document.getElementById('picked').hidden`)
}
// No Shift on a phone: the synthetic click carries it, as a finger would by tapping each circle.
const tapPick = async (page: Page, ...ids: string[]) => {
  await page.run(`for (const id of ${JSON.stringify(ids)}) document.querySelector('.marks [data-id="' + id + '"]').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))`)
  await page.until(`!document.getElementById('picked').hidden`)
}
async function pressText(page: Page, name: string, inside = 'body'): Promise<void> {
  const find = `[...document.querySelectorAll('${inside} button, ${inside} summary')].find(node => node.offsetParent !== null && !node.disabled && (node.querySelector('.menu-text, b') ?? node).textContent === ${JSON.stringify(name)})`
  await page.until(find)
  const place = () => page.run<[number, number]>(`{ const node = ${find}; node.scrollIntoView({ block: 'center' }); const { x, y, width, height } = node.getBoundingClientRect(); [x + width / 2, y + height / 2] }`)
  let [x, y] = await place()
  for (let still = 0; still < 3; still++) {
    await pause(30)
    const [nx, ny] = await place()
    if (nx !== x || ny !== y) { [x, y] = [nx, ny]; still = 0 }
  }
  await clickAt(page, [x, y])
}
const openManyAt = async (page: Page, id: string) => {
  const [x, y] = await markAt(page, id)
  await page.other(x, y)
  await page.until(`document.querySelector('.menu')`)
}
const menuGoal = (page: Page) => page.run<{ text: string, disabled: boolean, hint: string } | undefined>(`(() => {
  const node = [...document.querySelectorAll('.menu-item')].find(item => item.querySelector('.menu-text')?.textContent === 'Общее дело')
  return node && { text: node.querySelector('.menu-text').textContent, disabled: node.getAttribute('aria-disabled') === 'true', hint: node.querySelector('.menu-hint')?.textContent ?? '' }
})()`)
const pickedGoal = (page: Page) => page.run<{ present: boolean, disabled: boolean, why: string[] }>(`(() => {
  const box = document.getElementById('picked'), node = [...box.querySelectorAll('button')].find(button => button.textContent === 'Общее дело')
  return { present: Boolean(node), disabled: Boolean(node?.disabled), why: [...box.querySelectorAll('.goal-why')].map(node => node.textContent) }
})()`)
const fill = (page: Page, selector: string, value: string) => page.run(`(() => {
  const field = document.querySelector(${JSON.stringify(selector)})
  field.focus(); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input', { bubbles: true }))
})()`)

check('Shift chooses two linked crews, the choice bar has "Общее дело", the form sends crews and goal and opens the new goal', 'n=2&goal=1', DESK, async (page, world) => {
  await shiftPick(page, 'shop', 'bot')
  const picked = await pickedGoal(page)
  assert.deepEqual(picked, { present: true, disabled: false, why: [] })

  await pressText(page, 'Общее дело', '#picked')
  await page.until(`document.getElementById('goal-text') && document.getElementById('panel').querySelector('h2')?.textContent === 'Общее дело'`)
  const form = await page.run<{ label: string, names: string, create: string, disabled: boolean, active: string }>(`(() => {
    const panel = document.getElementById('panel')
    return { label: document.querySelector('label[for="goal-text"]').textContent, names: panel.querySelector('.goal-crews').textContent,
      create: document.getElementById('goal-create').textContent, disabled: document.getElementById('goal-create').disabled, active: document.activeElement.id }
  })()`)
  assert.deepEqual(form, { label: 'Что сделать вместе', names: 'Магазин мерча, Бот записи', create: 'Начать общее дело', disabled: true, active: 'goal-text' })

  await page.write('Общая сумма заказа')
  await page.until(`!document.getElementById('goal-create').disabled`)
  await shot(page, 'goal-form')
  await pressText(page, 'Начать общее дело', '#panel')
  assert.deepEqual((await made(1))[0], { method: 'POST', path: '/api/goals', body: { crews: ['shop', 'bot'], goal: 'Общая сумма заказа' } })
  await page.until(`document.querySelector('#panel .goal-panel .goal-title')?.textContent === 'Общая сумма заказа'`)
  assert.equal(await page.run(`document.getElementById('picked').hidden`), true, 'the selection is let go')
  const created = goalsOf(world.graph).find(goal => goal.text === 'Общая сумма заказа')!
  assert.ok(created, 'the demo service made the goal')
  assert.deepEqual(created.crews, ['shop', 'bot'])
})

check('two linked crews with one project folder begin a common thing: the service decides, not the page', 'n=2&goal=1', DESK, async (page, world) => {
  crewOf(world, 'shop').project = 'shop'
  crewOf(world, 'bot').project = 'shop'
  await fresh(page, world)
  await shiftPick(page, 'shop', 'bot')
  assert.deepEqual(await pickedGoal(page), { present: true, disabled: false, why: [] })
  await pressText(page, 'Общее дело', '#picked')
  await page.until(`document.getElementById('goal-text')`)
  await fill(page, '#goal-text', 'Одна папка у двоих')
  await page.until(`!document.getElementById('goal-create').disabled`)
  assert.equal(await page.run(`document.getElementById('goal-why').hidden`), true)
  await pressText(page, 'Начать общее дело', '#panel')
  assert.deepEqual((await made(1))[0], { method: 'POST', path: '/api/goals', body: { crews: ['shop', 'bot'], goal: 'Одна папка у двоих' } })
  await page.until(`document.querySelector('#panel .goal-panel .goal-title')?.textContent === 'Одна папка у двоих'`)
  const created = goalsOf(world.graph).find(goal => goal.text === 'Одна папка у двоих')!
  assert.deepEqual([created.phase, created.crews, crewOf(world, 'shop').project, crewOf(world, 'bot').project], ['agree', ['shop', 'bot'], 'shop', 'shop'])
})

check('the menu of several crews has "Общее дело" and opens the same form', 'n=3&goal=1', DESK, async (page) => {
  await shiftPick(page, 'shop', 'bot')
  await openManyAt(page, 'shop')
  assert.deepEqual(await menuGoal(page), { text: 'Общее дело', disabled: false, hint: '' })
  await pressText(page, 'Общее дело', '.menu')
  await page.until(`document.getElementById('goal-text') && document.querySelector('#panel h2')?.textContent === 'Общее дело'`)
  assert.equal(await text(page, 'label[for="goal-text"]'), 'Что сделать вместе')
})

check('unlinked crews keep the item visible but off, and its exact reason is in the choice bar and in the menu', 'n=3&goal=1', DESK, async (page) => {
  await shiftPick(page, 'shop', 'site')
  const why = 'Команды «Магазин мерча» и «Сайт студии» не связаны. Сначала свяжите их'
  assert.deepEqual(await pickedGoal(page), { present: true, disabled: true, why: [why] })
  await shot(page, 'goal-why')
  await openManyAt(page, 'shop')
  assert.deepEqual(await menuGoal(page), { text: 'Общее дело', disabled: true, hint: why })
})

check('a crew of a work project keeps the item visible but off with the exact reason', 'n=2&goal=1', DESK, async (page, world) => {
  crewOf(world, 'bot').locked = 'Рабочий проект закрыт'
  await fresh(page, world)
  await shiftPick(page, 'shop', 'bot')
  const why = 'Команда «Бот записи» из рабочего проекта. Общее дело для рабочих проектов недоступно'
  assert.deepEqual(await pickedGoal(page), { present: true, disabled: true, why: [why] })
  await openManyAt(page, 'shop')
  assert.deepEqual(await menuGoal(page), { text: 'Общее дело', disabled: true, hint: why })
})

check('more than four crews keep the item visible but off with the exact reason', 'n=5&goal=1', DESK, async (page) => {
  await shiftPick(page, 'shop', 'bot', 'site', 'game', 'reels')
  const why = 'В одно дело можно объединить не больше четырёх команд'
  assert.deepEqual(await pickedGoal(page), { present: true, disabled: true, why: [why] })
  await openManyAt(page, 'shop')
  assert.deepEqual(await menuGoal(page), { text: 'Общее дело', disabled: true, hint: why })
})

check('a server refusal is shown at the form and keeps what was typed', 'n=2&goal=1', DESK, async (page) => {
  await shiftPick(page, 'shop', 'bot')
  await pressText(page, 'Общее дело', '#picked')
  await page.until(`document.getElementById('goal-text')`)
  refuse = (method, path) => method === 'POST' && path === '/api/goals' ? 'Команды работают в одной папке' : undefined
  await fill(page, '#goal-text', 'Не потеряй этот текст')
  await pressText(page, 'Начать общее дело', '#panel')
  await page.until(`!document.getElementById('goal-error').hidden`)
  assert.deepEqual(await page.run(`[document.getElementById('goal-error').textContent, document.getElementById('goal-text').value]`),
    ['Команды работают в одной папке', 'Не потеряй этот текст'])
  assert.ok(await page.run(`document.getElementById('goal-create').disabled`) === false)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: '/api/goals', body: { crews: ['shop', 'bot'], goal: 'Не потеряй этот текст' } })

  refuse = () => {}
  await pressText(page, 'Начать общее дело', '#panel')
  assert.deepEqual((await made(2))[1], { method: 'POST', path: '/api/goals', body: { crews: ['shop', 'bot'], goal: 'Не потеряй этот текст' } })
  await page.until(`document.querySelector('#panel .goal-panel .goal-title')?.textContent === 'Не потеряй этот текст'`)
})

check('"Договорённость" shows the full agreement and fixes it; an error stays in place and a success clears the field', 'n=2&goal=1', DESK, async (page, world) => {
  const goal = goalOf(world)
  const before = goal.agreement!.text
  await clickAt(page, await markAt(page, 'shop'))
  await page.until(`document.querySelector('#panel .goal-links')`)
  await pressText(page, 'Договорённость', '#panel')
  await page.until(`document.getElementById('goal-agreement-text') && !document.getElementById('goal-fix').closest('.goal-edit').hidden`)
  assert.match(await text(page, '.goal-agreement-more'), /К оплате 1 620 ₽.*Магазин и бот договорились/)
  assert.equal(await page.run('document.activeElement.id'), 'goal-fix')
  assert.equal(await text(page, '#goal-agreement-text'), before)
  assert.equal(await page.run(`getComputedStyle(document.getElementById('goal-agreement-text')).whiteSpace`), 'pre-wrap')
  assert.deepEqual(await page.run(`[document.querySelector('label[for="goal-fix"]').textContent, document.getElementById('goal-send').textContent]`), ['Что поправить в договорённости', 'Отправить'])
  assert.equal(await page.run(`document.getElementById('goal-send').disabled`), true)
  await shot(page, 'goal-agreement')

  assert.match(await text(page, '#goal-hint'), /один раз/)
  refuse = (method, path) => method === 'POST' && path === '/api/tasks/goal-1/say' ? 'Сервер не принял правку' : undefined
  await fill(page, '#goal-fix', 'Не спрашивать подтверждение, если цена не изменилась')
  await pressText(page, 'Отправить', '#panel')
  await page.until(`!document.getElementById('goal-error').hidden`)
  assert.deepEqual(await page.run(`[document.getElementById('goal-error').textContent, document.getElementById('goal-fix').value]`),
    ['Сервер не принял правку', 'Не спрашивать подтверждение, если цена не изменилась'])
  assert.equal(goal.agreement!.text, before, 'the refused fix changed nothing')

  refuse = () => {}
  await pressText(page, 'Отправить', '#panel')
  const sent = await made(2)
  assert.deepEqual(sent[1], { method: 'POST', path: '/api/tasks/goal-1/say', body: { text: 'Не спрашивать подтверждение, если цена не изменилась' } })
  await page.until(`document.getElementById('goal-fix').value === '' && !document.getElementById('goal-done').hidden`)
  assert.match(await text(page, '#goal-done'), /Отправлено/)
  await page.until(`document.getElementById('goal-agreement-text').textContent.includes('Не спрашивать подтверждение, если цена не изменилась')`)
  assert.match(goal.agreement!.text, /Не спрашивать подтверждение, если цена не изменилась/)
  // The next one would only stop the whole thing, so there is no field for it.
  await page.until(`document.getElementById('goal-fix').hidden && document.getElementById('goal-send').hidden`)
  assert.match(await text(page, '#goal-hint'), /больше её менять нельзя/)
})

check('on a 390px phone the form opens through "Ещё", fits without sideways scroll, and the reason is visible', 'n=3&goal=1', PHONE, async (page) => {
  const noOverflow = () => page.run(`document.documentElement.scrollWidth === 390 && document.body.scrollWidth === 390`)
  await tapPick(page, 'shop', 'bot')
  assert.equal(await noOverflow(), true)
  await page.run(`[...document.querySelectorAll('#picked button')].find(node => node.textContent === 'Ещё').click()`)
  await page.until(`document.querySelector('.menu')`)
  await pressText(page, 'Общее дело', '.menu')
  await page.until(`document.getElementById('goal-text')`)
  assert.equal(await noOverflow(), true)
  const field = await page.box('#goal-text'), send = await page.box('#goal-create')
  assert.ok(field.x >= 0 && field.right <= 390 && send.x >= 0 && send.right <= 390 && send.bottom <= 844, `field ${JSON.stringify(field)} send ${JSON.stringify(send)}`)

  await page.run(`document.getElementById('panel').querySelector('.close').click()`)
  await page.run(`document.querySelector('#picked .away').click()`)
  await page.until(`document.getElementById('picked').hidden`)
  await tapPick(page, 'shop', 'site')
  // Nobody has asked for a common thing here, so the reason stands with its button, in the menu.
  assert.equal(await page.run(`document.querySelector('#picked .goal-why').checkVisibility()`), false)
  await page.run(`[...document.querySelectorAll('#picked button')].find(node => node.textContent === 'Ещё').click()`)
  await page.until(`document.querySelector('.menu')`)
  assert.deepEqual(await menuGoal(page), { text: 'Общее дело', disabled: true, hint: 'Команды «Магазин мерча» и «Сайт студии» не связаны. Сначала свяжите их' })
  assert.ok(await page.run(`[...document.querySelectorAll('.menu-text')].some(node => node.textContent === 'Связать между собой')`))
  assert.equal(await noOverflow(), true)
})

check('a word between two crews of the same name opens the pair of their own ids, not the pair of another', 'twins&attention=0', DESK, async page => {
  // One crew «Склад» is linked to two crews both named «Доставка»: the same names, different ids and words.
  await page.run(`document.querySelector('.marks [data-id="twin-a1"]')?.click()`)
  const rowsOf = () => page.run<string[]>(`[...document.querySelectorAll('.said li.crews')].map(node => node.textContent)`)
  await page.until(`document.querySelector('#talk .whose')?.textContent === ${JSON.stringify(TWIN_A)}`)
  let rows: string[] = []
  await waitForRows(async () => { rows = await rowsOf(); return rows.some(row => row.includes('Счёт из склада отправлен')) && rows.some(row => row.includes('Оплата из доставки прошла')) }, 'the talk of the twins never came')
  assert.ok(rows.some(row => row.includes('Счёт из склада отправлен')), rows.join(' | '))
  assert.ok(rows.some(row => row.includes('Оплата из доставки прошла')), rows.join(' | '))

  await page.run(`[...document.querySelectorAll('.said li.crews button')].find(node => node.textContent.includes('Оплата из доставки прошла')).click()`)
  await waitForRows(async () => {
    const panel = await text(page, '#panel .passes')
    return panel.includes('Оплата из доставки прошла') && !panel.includes('Счёт из склада отправлен')
  }, 'the panel of the pair never showed their words')
  assert.equal(await text(page, '#panel h2'), `${TWIN_A} и ${TWIN_B}`, 'the panel is of the pair by ids')
  assert.match(await text(page, '#panel .passes .lit'), /Оплата из доставки прошла/)
  assert.doesNotMatch(await text(page, '#panel .passes'), /Счёт из склада отправлен/, 'the words of the other pair stay on their own link')
})

// ---------- the course, the graph and the common acceptance ----------

check('the course shows one track per crew with its steps, the joint check, one acceptance and the marks of the goal', 'n=2&goal=1', DESK, async (page, world) => {
  const goal = goalOf(world)
  await page.until(`document.getElementById('course').classList.contains('showing-goal') && document.querySelectorAll('#course .goal-track').length === 2`)
  const seen = await page.run<{
    showing: boolean, text: string, agreement: string, crews: string[],
    tracks: { name: string, steps: { state: string, title: string, current: boolean, line: string, mark: string }[] }[],
    joint: string, accepts: number, acceptOpen: string, acceptDisabled: boolean,
  }>(`(() => {
    const route = document.querySelector('#course .goal-route'), tracks = [...route.querySelectorAll('.goal-track')]
    return {
      showing: document.getElementById('course').classList.contains('showing-goal'),
      text: document.getElementById('goal-route-text').textContent,
      agreement: document.getElementById('goal-agreement-open').textContent,
      crews: tracks.map(node => node.dataset.crew),
      tracks: tracks.map(node => ({
        name: node.querySelector('.goal-track-name').textContent,
        steps: [...node.querySelectorAll('.goal-step')].map(step => ({
          state: step.dataset.state, title: step.querySelector('.goal-step-title').textContent,
          current: step.getAttribute('aria-current') === 'step', line: step.querySelector('.goal-step-line')?.textContent ?? '',
          mark: step.querySelector('.mark')?.dataset.state ?? '',
        })),
      })),
      joint: document.querySelector('.goal-joint').textContent,
      accepts: route.querySelectorAll('.goal-accept-row').length,
      acceptOpen: document.getElementById('goal-accept-open').textContent,
      acceptDisabled: document.getElementById('goal-accept-open').disabled,
    }
  })()`)
  assert.equal(seen.showing, true)
  assert.equal(seen.text, goal.text)
  assert.equal(seen.agreement, 'Договорённость')
  assert.deepEqual(seen.crews, ['shop', 'bot'])
  assert.deepEqual(seen.tracks.map(({ name }) => name), ['Магазин мерча Скидка в заказе', 'Бот записи Сумма в сообщении'])
  assert.deepEqual(seen.tracks.map(({ steps }) => steps.length), [4, 3])
  const shop = seen.tracks[0]!.steps, bot = seen.tracks[1]!.steps
  assert.ok(shop.every(({ mark, state }) => mark === state), 'every step has a mark of its own state')
  assert.deepEqual(shop.filter(({ current }) => current).map(({ title, line }) => [title, line]), [['Корзина', 'Правит cart.ts']])
  assert.deepEqual(bot.filter(({ current }) => current).map(({ title, line }) => [title, line]), [['Перенос записи', 'Показывает сумму в сообщении']])
  assert.match(seen.joint, /Общая проверка.*После всех частей/)
  assert.equal(seen.accepts, 1)
  assert.equal(seen.acceptOpen, 'Приёмка')
  assert.equal(seen.acceptDisabled, true, 'acceptance waits for the joint check')

  const layout = await page.run<{ course: any, talk: any, marks: { id: string, goal: string, label: string }[], scroll: number }>(`(() => ({
    course: document.getElementById('course').getBoundingClientRect().toJSON(),
    talk: document.getElementById('talk').getBoundingClientRect().toJSON(),
    marks: ['shop', 'bot'].map(id => { const node = document.querySelector('.marks [data-id="' + id + '"]'); return { id, goal: node?.dataset.goal ?? '', label: node?.getAttribute('aria-label') ?? '' } }),
    scroll: document.documentElement.scrollWidth,
  }))()`)
  assert.equal(layout.scroll, 1440)
  assert.ok(layout.course.bottom <= layout.talk.top, `the course ${JSON.stringify(layout.course)} covers the talk ${JSON.stringify(layout.talk)}`)
  for (const mark of layout.marks) {
    assert.equal(mark.goal, 'true')
    assert.ok(mark.label.includes(`Общее дело: ${goal.text}`), mark.label)
  }
  await shot(page, 'goal-desktop-dark')
})

check('the common thing in the course is readable and compact in the light theme', 'n=2&goal=1', DESK, async (page, world) => {
  const goal = goalOf(world)
  await page.until(`document.getElementById('course').classList.contains('showing-goal') && document.querySelectorAll('#course .goal-track').length === 2`)
  assert.equal(await text(page, '#goal-route-text'), goal.text)
  const layout = await page.run<{ course: any, talk: any, scroll: number, color: string }>(`(() => ({
    course: document.getElementById('course').getBoundingClientRect().toJSON(),
    talk: document.getElementById('talk').getBoundingClientRect().toJSON(),
    scroll: document.documentElement.scrollWidth,
    color: getComputedStyle(document.getElementById('goal-route-text')).color,
  }))()`)
  assert.equal(layout.scroll, 1440)
  assert.ok(layout.course.bottom <= layout.talk.top)
  assert.equal(layout.color, 'rgb(19, 39, 51)')
  await shot(page, 'goal-desktop-light')
}, 'light')

check('on a 390px phone the common thing fits without sideways scroll, stays above the talk, and leaves one 44px line under a panel', 'n=2&goal=1', PHONE, async (page) => {
  await page.until(`document.getElementById('course').classList.contains('showing-goal') && document.querySelectorAll('#course .goal-track').length === 2`)
  const seen = await page.run<{ scroll: number, body: number, course: any, route: any, talk: any, tracks: number, joint: number, accept: number, steps: number }>(`(() => {
    const route = document.querySelector('#course .goal-route')
    return {
      scroll: document.documentElement.scrollWidth, body: document.body.scrollWidth,
      course: document.getElementById('course').getBoundingClientRect().toJSON(), route: route.getBoundingClientRect().toJSON(),
      talk: document.getElementById('talk').getBoundingClientRect().toJSON(),
      tracks: route.querySelectorAll('.goal-track').length, steps: route.querySelectorAll('.goal-step').length,
      joint: document.querySelector('.goal-joint').offsetHeight, accept: document.querySelector('.goal-accept-row').offsetHeight,
    }
  })()`)
  assert.equal(seen.scroll, 390)
  assert.equal(seen.body, 390)
  assert.equal(seen.tracks, 2)
  assert.equal(seen.steps, 7)
  assert.ok(seen.joint > 0 && seen.accept > 0, 'the joint check and acceptance are visible')
  assert.ok(seen.route.left >= 0 && seen.route.right <= 390, `route ${JSON.stringify(seen.route)}`)
  assert.ok(seen.course.bottom <= seen.talk.top, `the course ${JSON.stringify(seen.course)} covers the talk ${JSON.stringify(seen.talk)}`)
  await shot(page, 'goal-phone')

  await clickAt(page, await markAt(page, 'shop'))
  await page.until(`!document.getElementById('panel').hidden`)
  const tight = await page.run<{ route: any, course: any, tracks: number, scroll: number }>(`(() => {
    const route = document.querySelector('#course .goal-route')
    return { route: route.getBoundingClientRect().toJSON(), course: document.getElementById('course').getBoundingClientRect().toJSON(), tracks: document.querySelector('#course .goal-tracks').offsetHeight, scroll: document.documentElement.scrollWidth }
  })()`)
  assert.equal(Math.round(tight.route.height), 44)
  assert.equal(Math.round(tight.course.height), 44)
  assert.equal(tight.tracks, 0)
  assert.equal(tight.scroll, 390)
})

check('"Договорённость" in the course opens the full text and the field, also from the keyboard', 'n=2&goal=1', DESK, async (page, world) => {
  const goal = goalOf(world)
  await page.until(`document.getElementById('goal-agreement-open')`)
  await page.run(`document.getElementById('goal-agreement-open').focus()`)
  await page.key('Enter', 13, '\r')
  await page.until(`document.querySelector('#panel .goal-panel') && document.getElementById('goal-agreement-text')`)
  assert.equal(await text(page, '#goal-agreement-text'), goal.agreement!.text)
  assert.equal(await page.run(`document.getElementById('goal-fix').closest('.goal-edit').hidden`), false)
  assert.equal(await page.run(`document.activeElement.id`), 'goal-fix')
})

check('acceptance shows every project, path, destination and file before any press, and accepts all in one request', 'n=2&goal=accept', DESK, async (page, world) => {
  const goal = goalOf(world)
  await page.until(`document.getElementById('goal-accept-open') && !document.getElementById('goal-accept-open').disabled`)
  assert.match(await text(page, '.goal-joint'), /Общая проверка.*Прошла/)
  await pressText(page, 'Приёмка', '#course')
  await page.until(`document.querySelector('#panel .goal-panel') && document.querySelectorAll('#goal-preview .goal-part').length === 2 && !document.getElementById('goal-accept').disabled && !document.getElementById('goal-reject').disabled`)
  assert.deepEqual(calls, [], 'nothing is sent before the owner decides')
  const preview = await text(page, '#goal-preview')
  for (const words of [
    'Магазин мерча', 'Бот записи',
    'папка /Users/me/Projects/shop', 'папка /Users/me/Projects/bot',
    'src/cart/discount.ts', 'src/cart/total.ts', 'src/booking/message.ts', '+1', '−1',
    'Магазин и бот договорились', '«npm test» прошла', 'Сохранить не получится.env: в папке уже есть свой',
  ]) assert.ok(preview.includes(words), `no "${words}" in ${preview}`)

  // The outcome of the common check is first, and every point is closed: only its own words.
  const check1 = await page.run<{ first: string, summary: string, mark: string, state: string, facts: { open: boolean, item: string, state: string, mark: string, full: number }[] }>(`(() => {
    const preview = document.getElementById('goal-preview')
    const sum = preview.querySelector('.facts-sum')
    return {
      first: preview.firstElementChild?.className ?? '',
      summary: sum.textContent,
      mark: sum.querySelector('.mark')?.dataset.met ?? '',
      state: sum.dataset.state ?? '',
      facts: [...preview.querySelectorAll('.fact')].map(node => ({
        open: node.open,
        item: node.querySelector('.fact-item')?.textContent ?? '',
        state: node.querySelector('.fact-state')?.textContent ?? '',
        mark: node.querySelector('.mark')?.dataset.met ?? '',
        full: node.querySelectorAll('.fact-full').length,
      })),
    }
  })()`)
  assert.equal(check1.first, 'goal-preview-title')
  assert.equal(check1.summary, 'Проверено 4 пункта: не всё сошлось — не выполнено: 1, не проверено: 1')
  assert.deepEqual([check1.mark, check1.state], ['no', 'bad'])
  assert.deepEqual(check1.facts, [
    { open: false, item: 'Магазин и бот договорились о сумме заказа', state: '', mark: 'yes', full: 0 },
    { open: false, item: 'Сервер отдаёт заказ клиента «Мария» со скидкой', state: '', mark: 'yes', full: 0 },
    { open: false, item: 'Заказ без промокода получает скидку', state: 'не выполнено', mark: 'no', full: 0 },
    { open: false, item: 'Письмо о заказе приходит с новой суммой', state: 'не проверено', mark: 'unknown', full: 0 },
  ])
  const closed = await page.run<string[]>(`[...document.querySelectorAll('#goal-preview .fact summary')].map(node => node.textContent)`)
  for (const words of ['Сравнил', 'http', '%D0', '{"', 'Заказ на 1 800', 'Почта']) assert.ok(closed.every(row => !row.includes(words)), `a closed point shows ${words}: ${closed.join(' | ')}`)

  // A press opens the whole check; the raw handover still keeps the percents.
  await page.run(`document.querySelectorAll('#goal-preview .fact summary')[0].click()`)
  await page.until(`document.querySelectorAll('#goal-preview .fact')[0].open && document.querySelectorAll('#goal-preview .fact')[0].querySelector('.fact-full')`)
  assert.match(await page.run<string>(`document.querySelectorAll('#goal-preview .fact')[0].querySelector('.fact-full').textContent`), /Сравнил корзину и сообщение о записи/)
  await page.run(`document.querySelectorAll('#goal-preview .fact summary')[1].click()`)
  await page.until(`document.querySelectorAll('#goal-preview .fact')[1].open && document.querySelectorAll('#goal-preview .fact')[1].querySelector('.fact-full')`)
  const second = await page.run<string>(`document.querySelectorAll('#goal-preview .fact')[1].querySelector('.fact-full').textContent`)
  assert.ok(second.includes('client=Мария&city=Москва'), second)
  assert.ok(second.includes('{"id":42,"client":"Мария","city":"Москва"'), second)
  assert.ok(!second.includes('%D0'), second)
  const handed = (demoGoal(world.graph)('GET', '/api/tasks/goal-1/handover') as any).facts[1].text as string
  assert.ok(handed.includes('client=%D0%9C%D0%B0%D1%80%D0%B8%D1%8F'), 'the handover itself is not changed')
  await page.run(`document.querySelectorAll('#goal-preview .fact summary')[1].click()`)
  await page.until(`!document.querySelectorAll('#goal-preview .fact')[1].open`)

  // Enter opens and closes as well.
  await page.run(`document.querySelectorAll('#goal-preview .fact summary')[2].focus()`)
  await page.key('Enter', 13, '\r')
  await page.until(`document.querySelectorAll('#goal-preview .fact')[2].open && document.querySelectorAll('#goal-preview .fact-full')[2]`)
  assert.match(await page.run<string>(`document.querySelectorAll('#goal-preview .fact')[2].querySelector('.fact-full').textContent`), /скидка должна считаться только по коду/)
  await page.key('Enter', 13, '\r')
  await page.until(`!document.querySelectorAll('#goal-preview .fact')[2].open`)

  // One closed line of files per crew, its list opens on a press, and every file still opens its diff.
  const fileBlocks = await page.run<{ text: string, label: string, open: boolean, files: number }[]>(`[...document.querySelectorAll('#goal-preview .goal-part .files-block')].map(node => ({
    text: node.querySelector('summary').textContent, label: node.querySelector('summary').getAttribute('aria-label') ?? '',
    open: node.open, files: node.querySelectorAll('details.file').length,
  }))`)
  assert.deepEqual(fileBlocks.map(({ text, open, files }) => [text, open, files]), [['Файлов: 2, +2 −2', false, 2], ['Файлов: 1, +1 −1', false, 1]])
  assert.match(fileBlocks[0]!.label, /^Файлов: 2, \+2 −2\. Добавлено строк 2, удалено строк 2/)
  assert.equal(await page.run(`document.querySelectorAll('#goal-preview .code').length`), 0, 'the diffs are closed too')
  await page.run(`document.querySelector('#goal-preview .goal-part .files-block summary').click()`)
  await page.until(`document.querySelector('#goal-preview .goal-part .files-block').open && document.querySelector('#goal-preview .goal-part .files-block').querySelectorAll('details.file').length === 2`)
  assert.ok(await page.run(`[...document.querySelectorAll('#goal-preview .goal-part .files-block .file')].every(node => !node.open)`), 'the files stay closed inside the list')
  await page.run(`document.querySelector('#goal-preview .goal-part .files-block .file summary').click()`)
  await page.until(`document.querySelector('#goal-preview .file[open] .code .plus')?.textContent.includes('return price - discount')`)

  const top = await page.run<number>(`document.getElementById('goal-acceptance').getBoundingClientRect().top - document.getElementById('panel').getBoundingClientRect().top`)
  assert.ok(top < 300, `the changes are in view at once, not ${top} px below`)
  await shot(page, 'goal-accept')

  await page.run(`(() => { const node = document.getElementById('goal-accept'); node.click(); node.click() })()`)
  assert.deepEqual(await made(1), [{ method: 'POST', path: '/api/tasks/goal-1/accept', body: { agreed: ['part-goal-1-bot:.env'] } }])
  await pause(150)
  assert.equal(calls.length, 1, 'a double press sends only one request')
  assert.equal(goal.phase, 'accepted')
  assert.ok(goal.parts.every(({ state }) => state === 'done'))
  await page.until(`!document.getElementById('course').classList.contains('showing-goal')`)
  assert.equal(await page.run(`document.querySelectorAll('.marks [data-goal="true"]').length`), 0)
  await page.until(`document.querySelector('#panel .goal-state')?.textContent.startsWith('Дело принято')`)
  assert.equal(await page.run(`document.getElementById('goal-accept').checkVisibility() || document.getElementById('goal-reject').checkVisibility()`), false, 'nothing is left to decide')
})

for (const theme of ['dark', 'light'] as const) {
  for (const [label, size] of [['1280x640', [1280, 640]], ['390x844', PHONE]] as const) {
    check(`the common acceptance shows the outcome, its points, the files and both decisions at once: ${label}, ${theme}`, 'n=2&goal=accept', size, async page => {
      await page.until(`document.getElementById('goal-accept-open') && !document.getElementById('goal-accept-open').disabled`)
      await pressText(page, 'Приёмка', '#course')
      await page.until(`document.querySelector('#panel .goal-panel') && document.querySelectorAll('#goal-preview .goal-part').length === 2 && !document.getElementById('goal-accept').disabled && !document.getElementById('goal-reject').disabled`)
      const seen = await page.run<Record<string, any>>(`(() => {
        const look = id => {
          const node = document.getElementById(id), box = node.getBoundingClientRect()
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          return { shown: node.checkVisibility(), disabled: node.disabled, box: box.toJSON(), hit: hit === node || node.contains(hit) }
        }
        const panel = document.getElementById('panel'), body = panel
        return {
          accept: look('goal-accept'), reject: look('goal-reject'),
          panel: panel.getBoundingClientRect().toJSON(), vw: innerWidth, vh: innerHeight,
          scroll: document.documentElement.scrollWidth, bodyScroll: document.body.scrollWidth,
          panelFits: panel.scrollWidth <= panel.clientWidth,
          bodyScrolls: body.scrollHeight > body.clientHeight,
          summary: document.querySelector('#goal-preview .facts-sum')?.textContent ?? '',
        }
      })()`)
      assert.equal(seen.summary, 'Проверено 4 пункта: не всё сошлось — не выполнено: 1, не проверено: 1')
      assert.equal(seen.scroll, size[0])
      assert.equal(seen.bodyScroll, size[0])
      assert.equal(seen.panelFits, true)
      for (const name of ['accept', 'reject'] as const) {
        const button = seen[name]
        assert.equal(button.shown, true, `${name} is seen`)
        assert.equal(button.disabled, false, `${name} is active`)
        assert.equal(button.hit, true, `${name} is not covered`)
        assert.ok(button.box.left >= 0 && button.box.right <= size[0] && button.box.top >= 0 && button.box.bottom <= size[1], `${name}: ${JSON.stringify(button.box)}`)
        assert.ok(button.box.top >= seen.panel.top && button.box.bottom <= seen.panel.bottom, `${name} is inside the panel`)
        if (size[0] < 700) assert.ok(button.box.height >= 44, `${name} is big enough for a finger: ${button.box.height}`)
      }
      assert.equal(seen.bodyScrolls, true, 'there is more than the window shows')
      await shot(page, `goal-accept-${label}-${theme}`)

      // A second look with the first point and the first list of files open.
      await page.run(`document.querySelector('#goal-preview .fact summary').click(); document.querySelector('#goal-preview .files-block summary').click()`)
      await page.until(`document.querySelector('#goal-preview .fact').open && document.querySelector('#goal-preview .files-block').open`)
      await page.run(`document.querySelector('#goal-preview .facts-block').scrollIntoView({ block: 'start' })`)
      await shot(page, `goal-accept-open-${label}-${theme}`)
    }, theme)
  }
}

const seenNow = (page: Page, selector: string) => page.run<boolean>(`(() => {
  const node = document.querySelector(${JSON.stringify(selector)}), box = node.getBoundingClientRect()
  return node.contains(document.elementFromPoint(box.left + 12, box.top + box.height / 2))
})()`)

for (const goal of ['1', 'accept']) check(`the panel of a common thing turns with the wheel and keeps its name and its buttons: ${goal}`, `n=2&goal=${goal}`, [1280, 420], async page => {
  await page.until(`document.getElementById('goal-agreement-open')?.offsetWidth`)
  await clickAt(page, await middle(page, '#goal-agreement-open'))
  await page.until(`document.querySelector('#panel .goal-panel')`)
  if (goal === 'accept') await page.until(`document.querySelectorAll('#goal-preview .goal-part').length === 2`)
  await page.run(`document.getElementById('panel').scrollTop = 0`)
  const [x, y] = await middle(page, '#panel')
  await page.say('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: 240 })
  await page.until(`document.getElementById('panel').scrollTop > 60`)
  await page.until(`document.querySelector('#panel .bar.over')?.textContent.startsWith('Общее дело')`)
  if (goal === 'accept') for (const id of ['#goal-accept', '#goal-reject']) assert.equal(await seenNow(page, id), true, id)
  await shot(page, `goal-low-${goal}`)
})

check('a refused acceptance stays in the panel with its error, its preview and its buttons', 'n=2&goal=accept', DESK, async (page) => {
  await page.until(`document.getElementById('goal-accept-open') && !document.getElementById('goal-accept-open').disabled`)
  refuse = (method, path) => method === 'POST' && path === '/api/tasks/goal-1/accept' ? 'Сервер не принял приёмку' : undefined
  await pressText(page, 'Приёмка', '#course')
  await page.until(`!document.getElementById('goal-accept').disabled`)
  await page.run(`document.getElementById('panel').scrollTop = 0`)
  await pressText(page, 'Принять всё', '#panel')
  await page.until(`!document.getElementById('goal-error').hidden`)
  assert.equal(await text(page, '#goal-error'), 'Сервер не принял приёмку')
  assert.equal(await seenNow(page, '#goal-error'), true, 'the reason is next to the button, wherever the panel is')
  assert.equal(await page.run(`document.querySelectorAll('#goal-preview .goal-part').length`), 2)
  assert.deepEqual(await page.run(`[document.getElementById('panel').hidden, document.getElementById('goal-accept').disabled, document.getElementById('goal-reject').disabled]`), [false, false, false])
  await shot(page, 'goal-refused')
})

check('"Отклонить всё" rejects the whole common thing in one request, keeps the parts and clears the highlight', 'n=2&goal=accept', DESK, async (page, world) => {
  const goal = goalOf(world), parts = JSON.stringify(goal.parts)
  await page.until(`document.getElementById('goal-accept-open') && !document.getElementById('goal-accept-open').disabled`)
  await pressText(page, 'Приёмка', '#course')
  await page.until(`!document.getElementById('goal-reject').disabled`)
  await pressText(page, 'Отклонить всё', '#panel')
  await page.until(`document.getElementById('goal-reject').textContent.includes('Точно')`)
  assert.deepEqual(calls, [], 'it is asked once more first')
  await pressText(page, 'Точно удалить работу всех команд?', '#panel')
  assert.deepEqual(await made(1), [{ method: 'POST', path: '/api/tasks/goal-1/reject', body: {} }])
  await pause(150)
  assert.equal(calls.length, 1, 'one press sends one request')
  assert.equal(goal.phase, 'rejected')
  assert.equal(JSON.stringify(goal.parts), parts, 'reject changes no part')
  await page.until(`!document.getElementById('course').classList.contains('showing-goal')`)
  assert.equal(await page.run(`document.querySelectorAll('.marks [data-goal="true"]').length`), 0)
  await page.until(`document.getElementById('panel').querySelector('.goal-state')?.textContent.startsWith('Дело отклонено')`)
  await shot(page, 'goal-rejected')
})

check('a new common thing waits for its agreement and invents no steps', 'n=2&goal=1', DESK, async (page) => {
  await shiftPick(page, 'shop', 'bot')
  await pressText(page, 'Общее дело', '#picked')
  await page.until(`document.getElementById('goal-text')`)
  await fill(page, '#goal-text', 'Новое общее дело без плана')
  await page.until(`!document.getElementById('goal-create').disabled`)
  await pressText(page, 'Начать общее дело', '#panel')
  await page.until(`document.getElementById('goal-route-text')?.textContent === 'Новое общее дело без плана'`)
  await page.until(`document.querySelectorAll('#course .goal-track').length === 2`)
  assert.deepEqual(await page.run<string[]>(`[...document.querySelectorAll('#course .goal-track')].map(node => node.querySelector('.goal-track-empty')?.textContent ?? '')`), ['Ждёт договорённости', 'Ждёт договорённости'])
  assert.equal(await text(page, '.goal-route-line'), 'Общий ведущий пишет договорённость')
  assert.equal(await page.run(`document.querySelectorAll('#course .goal-step').length`), 0)
})

check('a question of the common lead is shown whole and answered in its panel', 'n=2&goal=ask', DESK, async (page) => {
  await page.until(`document.querySelector('.goal-route-line')?.dataset.state === 'you'`)
  assert.match(await text(page, '.goal-route-line'), /Показывать в сообщении старую цену/)
  await pressText(page, 'Ответить', '#course')
  await page.until(`document.activeElement.id === 'goal-fix'`)
  assert.equal(await text(page, 'label[for="goal-fix"]'), 'Ваш ответ')
  assert.match(await text(page, '#panel .goal-state'), /Показывать в сообщении старую цену/)
  await shot(page, 'goal-ask')
  await page.write('Да, рядом')
  await pressText(page, 'Отправить', '#panel')
  assert.deepEqual((await made(1))[0], { method: 'POST', path: '/api/tasks/goal-1/say', body: { text: 'Да, рядом' } })
  await page.until(`!document.getElementById('goal-fix').checkVisibility() && !document.getElementById('goal-done').hidden`)
  await page.until(`document.querySelector('.goal-route-line')?.textContent === 'Общий ведущий пишет договорённость'`)
})

check('the findings of the common check are named with their crews, and one that has stopped says why and may be rejected', 'n=2&goal=error', DESK, async (page) => {
  await page.until(`document.querySelector('.goal-route-line')?.dataset.state === 'failed'`)
  assert.match(await text(page, '.goal-route-line'), /^Остановлено: Общая проверка нашла замечания/)
  assert.match(await text(page, '.goal-joint'), /1 замечание, круг 2, дальше решаете вы/)
  await pressText(page, 'Договорённость', '#course')
  await page.until(`document.querySelector('.goal-findings li')`)
  assert.equal(await text(page, '.goal-findings li'), 'Бот записи. src/booking/message.ts: Сумма в сообщении без скидки')
  assert.equal(await page.run(`document.getElementById('goal-accept').checkVisibility()`), false)
  assert.equal(await page.run(`document.getElementById('goal-reject').checkVisibility()`), true)
  await shot(page, 'goal-error')
})

check('while the crews mend what the common check has found, it is not called passed', 'n=2&goal=findings', DESK, async (page) => {
  await page.until(`document.querySelector('.goal-joint')`)
  assert.match(await text(page, '.goal-joint'), /1 замечание, команды исправляют/)
  assert.equal(await page.run(`document.querySelector('.goal-joint').dataset.state`), 'next')
})

check('when one crew is enough the usual course is back, and the crew says where its task came from', 'n=2&goal=one', DESK, async (page) => {
  await page.until(`document.querySelector('#course .route-head')?.checkVisibility()`)
  assert.equal(await page.run(`document.getElementById('course').classList.contains('showing-goal')`), false)
  await clickAt(page, await markAt(page, 'shop'))
  await page.until(`document.querySelector('#panel .goal-links')?.textContent.includes('Одной команды достаточно')`)
  await pressText(page, 'Открыть', '#panel .goal-links')
  await page.until(`document.querySelector('#panel .goal-panel')`)
  assert.equal(await page.run(`document.getElementById('goal-reject').checkVisibility()`), false, 'the task is decided as any other')
  await shot(page, 'goal-one')
  await pressText(page, 'Открыть задачу команды', '#panel')
  await page.until(`document.querySelector('#panel h2')?.textContent === 'Магазин мерча'`)
})

check('a crew with a task of its own that is not in the common thing still shows its course', 'n=3&goal=1', DESK, async (page, world) => {
  const other = world.graph.crews.find(({ id, task }) => id !== 'shop' && id !== 'bot' && task?.course?.stops.length)!
  await page.until(`document.getElementById('course').classList.contains('showing-goal')`)
  await clickAt(page, await markAt(page, other.id))
  await page.until(`!document.getElementById('course').classList.contains('showing-goal') && document.querySelector('#route-head')?.textContent.includes(${JSON.stringify(other.name)})`)
  await clickAt(page, await markAt(page, 'shop'))
  await page.until(`document.getElementById('course').classList.contains('showing-goal')`)
})

check('a common thing that waits is among the requests to the owner, and its panel opens from there', 'n=2&goal=ask&attention=0', DESK, async page => {
  assert.equal(await page.run('document.title'), 'Demo · Нужны вы')
  assert.match(await text(page, '#attention li'), /^Общее дело.*старую цену.*Ответить$/s)
  await pressText(page, 'Ответить', '#attention')
  await page.until(`document.activeElement.id === 'goal-fix'`)
})

check('a common thing that has stopped may go on, or be accepted with its remarks', 'n=2&goal=error', DESK, async (page, world) => {
  const goal = goalOf(world)
  goal.joint = { round: 2, state: 'done', outcome: 'failed' }
  goal.accept = { ready: true }
  goal.awaits = 'accept'
  await fresh(page, world)
  await page.until(`document.querySelector('.goal-joint-line').textContent === 'Не прошла, круг 2'`)
  assert.equal(await page.run(`document.querySelector('.goal-joint').dataset.state`), 'failed')
  await pressText(page, 'Приёмка', '#course')
  await page.until(`!document.getElementById('goal-accept').disabled`)
  assert.match(await text(page, '#goal-acceptance'), /Работу можно принять и такой/)
  assert.match(await text(page, '#goal-preview .facts-sum'), /: сошлись, но есть замечания$/, 'every point is met, but the check was not content')
  assert.equal(await page.run(`document.querySelector('#goal-preview .facts-sum').dataset.state`), 'bad')
  await pressText(page, 'Продолжить', '#panel')
  assert.deepEqual((await made(1))[0], { method: 'POST', path: '/api/tasks/goal-1/resume', body: {} })
  await page.until(`!document.getElementById('goal-resume').checkVisibility()`)
})

check('what the common check has shown is said as it is', 'n=2&goal=accept', DESK, async (page, world) => {
  const goal = goalOf(world), findings = [{ crew: 'bot', serious: false, text: 'Кнопка серая' }]
  for (const [joint, words] of [
    [{ round: 1, state: 'done', outcome: 'partly' }, 'Прошла, не всё удалось проверить'],
    [{ round: 1, state: 'done', outcome: 'passed', findings }, 'Прошла, 1 замечание'],
  ] as const) {
    goal.joint = structuredClone(joint) as GoalView['joint']
    await fresh(page, world)
    await page.until(`document.querySelector('.goal-joint-line').textContent === ${JSON.stringify(words)}`)
  }
})

// Four crews in a low window with a panel, and a phone: the check and the acceptance are never under the field.
const many = (world: World) => {
  const goal = goalOf(world), [first] = goal.parts
  goal.text = 'Скидка видна и в магазине, и в сообщении бота, и на сайте студии, и в игре, а сумма везде одна и та же, даже если заказ изменили после записи. '.repeat(3)
  goal.crews = ['shop', 'bot', 'site', 'game']
  goal.parts = goal.crews.map(crew => ({ ...structuredClone(first!), crew, crewName: crewOf(world, crew).name, task: crewOf(world, crew).task?.id }))
}
for (const [name, size, panel] of [['a low window with a panel', [1280, 640], true], ['a phone', PHONE, false]] as const) {
  check(`four crews of one common thing leave room for the graph and the field: ${name}`, 'n=5&goal=1', size, async (page, world) => {
    many(world)
    await fresh(page, world)
    if (panel) {
      await page.run(`document.getElementById('goal-agreement-open').click()`)
      await page.until(`!document.getElementById('panel').hidden`)
    }
    await page.until(`document.querySelectorAll('#course .goal-track').length === 4`)
    await pause(200)
    await shot(page, `goal-many-${size[0]}`)
    const seen = await page.run<Record<string, any>>(`(() => {
      const box = selector => { const node = document.querySelector(selector); return node?.checkVisibility() ? node.getBoundingClientRect().toJSON() : undefined }
      const tops = [box('#talk'), box('#say-box')].filter(item => item?.height).map(({ top }) => top)
      return { route: box('.goal-route'), joint: box('.goal-joint'), accept: box('.goal-accept-row'), title: box('.goal-route-text').height, under: Math.min(innerHeight, ...tops) }
    })()`)
    for (const row of ['joint', 'accept']) assert.ok(seen[row].bottom <= seen.route.bottom && seen[row].bottom <= seen.under, `${row}: ${JSON.stringify(seen)}`)
    assert.ok(seen.route.bottom <= seen.under, JSON.stringify(seen))
    if (!panel) assert.ok(seen.under - seen.route.bottom >= 150, `the graph is seen: ${JSON.stringify(seen)}`)
    assert.ok(seen.title <= 46, 'the text of the owner takes two lines at most')
  })
}

check('the others at work are named under the common thing', 'n=3&goal=1', DESK, async (page, world) => {
  await page.until(`document.querySelector('#course > .others')?.checkVisibility()`)
  const words = await text(page, '#course > .others')
  assert.ok(words.includes(crewOf(world, 'site').name) && !words.includes(crewOf(world, 'bot').name), words)
  world.graph.goals!.push({ ...structuredClone(goalOf(world)), id: 'goal-2', text: 'Второе дело', crews: ['site', 'bot'], parts: [] })
  world.graph.attention.push({ text: 'Ждёт приёмки: Второе дело', action: 'accept', goal: 'goal-2' })
  await fresh(page, world)
  await page.until(`document.getElementById('goal-route-text').textContent === 'Второе дело'`)
  assert.match(await text(page, '.goal-others'), /^Ещё общее дело: /)
  await page.run(`document.querySelector('.goal-other').click()`)
  await page.until(`document.querySelector('.goal-others').textContent === 'Ещё ждёт вас: Второе дело'`)
})

check('a crew of a common thing cannot be removed, and its part is not undone apart', 'n=2&goal=accept', DESK, async (page, world) => {
  const shop = crewOf(world, 'shop')
  Object.assign(shop, { inbox: [], state: 'done', task: { ...shop.task!, state: 'done' } })
  await fresh(page, world)
  await openManyAt(page, 'shop')
  const items = await page.run<string[]>(`[...document.querySelectorAll('.menu-item')].map(node => node.textContent)`)
  assert.ok(items.some(item => /Убрать команду с графа.*Участвует в общем деле/.test(item)), items.join(' | '))
  assert.ok(!items.some(item => item.includes('Вернуть как было')), items.join(' | '))
  await page.key('Escape', 27)
  await clickAt(page, await markAt(page, 'shop'))
  await page.until(`document.getElementById('panel').textContent.includes('принять или отклонить можно только всё вместе')`)
  assert.equal(await page.run(`[...document.querySelectorAll('#panel button')].some(node => node.textContent === 'Вернуть как было')`), false)
})
