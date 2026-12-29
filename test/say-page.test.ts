import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { Graph, GraphCrew } from '../src/types.ts'
import { serve } from '../web/demo.ts'
import { SAY_TEXTS } from '../web/say.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// The field under the talk, in a real browser. The service is web/demo.ts.

let calls: { method: string, path: string, body: any }[] = []
let refuse: (method: string, path: string, body: any) => string | void = () => {}
let demo: ReturnType<typeof serve>
let chrome: Awaited<ReturnType<typeof openChrome>>
before(async () => {
  if (!hasChrome) return
  demo = serve(0, (method, path, body) => { calls.push({ method, path, body }); return refuse(method, path, body) })
  await once(demo.server, 'listening')
  chrome = await openChrome()
})
after(async () => {
  if (!hasChrome) return
  try {
    await chrome.close()
  } finally {
    demo.server.closeAllConnections()
    await new Promise<void>(done => demo.server.close(() => done()))
  }
})

interface World { graph: Graph, streams: Set<ServerResponse> }
type Size = readonly [number, number]
const [DESK, PHONE] = [[1440, 900], [390, 844]] as const
const SHOTS = process.env.BATON_SHOTS
let turn = 0

function check(name: string, query: string, [width, height]: Size, body: (page: Page, world: World) => Promise<void>, theme = 'dark'): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 90_000 }, async () => {
    const key = `live=0&${query}&turn=${++turn}`, world = demo.world(key) as World
    refuse = () => {}
    const page = await chrome.open('about:blank', width, height)
    await page.say('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: theme }] })
    await page.say('Page.enable')
    await page.say('Page.addScriptToEvaluateOnNewDocument', { source: `window.wrongs = []
      window.demoKey = ${JSON.stringify(key)}
      const said = console.error; console.error = (...all) => { wrongs.push(all.join(' ')); said(...all) }
      addEventListener('error', event => wrongs.push(event.message)); addEventListener('unhandledrejection', event => wrongs.push(String(event.reason)))` })
    try {
      await page.say('Page.navigate', { url: `http://127.0.0.1:${(demo.server.address() as AddressInfo).port}/ui?${key}#code` })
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
const text = (page: Page, selector: string) => page.run<string>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)
const crewOf = (world: World, id: string): GraphCrew => world.graph.crews.find(crew => crew.id === id)!
const choose = async (page: Page, id: string) => {
  await page.until(`document.querySelector('.marks [data-id="${id}"]')?.offsetWidth`)
  await page.run(`document.querySelector('.marks [data-id="${id}"]').click()`)
}
const closePanel = async (page: Page) => {
  if (!await page.run(`document.getElementById('panel').hidden`)) await page.run(`document.querySelector('#panel .close').click()`)
}
const fill = (page: Page, value: string) => page.run(`(() => {
  const field = document.getElementById('say')
  field.focus(); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('input', { bubbles: true }))
})()`)
const place = (page: Page) => page.run<{ hidden: boolean, crew: string, action: string, placeholder: string, where: string, toggle: boolean, checked: boolean, value: string, error: string, box: any, talk: any }>(`(() => {
  const form = document.getElementById('say-box'), field = document.getElementById('say'), error = document.getElementById('say-error')
  return { hidden: form.hidden, crew: form.dataset.crew ?? '', action: form.dataset.action ?? '', placeholder: field.placeholder,
    where: document.getElementById('say-where').textContent, toggle: !form.querySelector('.say-new').hidden, checked: document.getElementById('say-new-task').checked,
    value: field.value, error: error.hidden ? '' : error.textContent, box: form.getBoundingClientRect().toJSON(), talk: document.getElementById('talk').getBoundingClientRect().toJSON() }
})()`)
const made = async (count: number) => {
  const end = Date.now() + 5000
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
const ENTER: [string, number, string?] = ['Enter', 13, '\r']
const SHIFT = 8
// A panel changes the room left for the graph, and the graph takes a few frames to move into it.
// On a busy Mac it may stand still for a moment before it begins, so two looks have to agree.
const settleGraph = async (page: Page) => {
  const look = () => page.run<string>(`JSON.stringify([...document.querySelectorAll('.marks [data-id]')].map(node => { const { x, y } = node.getBoundingClientRect(); return [x, y] }))`)
  for (let was = ''; ;) {
    await pause(250)
    await page.until(`document.getElementById('graph').dataset.still`)
    const now = await look()
    if (now === was) return
    was = now
  }
}

// ---------- the five states: the line and what really happens ----------

check('working: the line names the executor and the word goes to the same task', 'n=9&attention=0', DESK, async (page, world) => {
  const crew = crewOf(world, 'shop'), id = crew.task!.id, queued = crew.queued
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  const seen = await place(page)
  assert.deepEqual([seen.placeholder, seen.where, seen.action, seen.toggle], ['Написать команде «Магазин мерча»', SAY_TEXTS.working('Корзина'), 'say', true])
  await page.run(`document.getElementById('say').focus()`)
  await page.write('не трогай чек')
  await shot(page, 'desk-dark-typing')
  await page.key(...ENTER)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${encodeURIComponent(id)}/say`, body: { text: 'не трогай чек' } })
  assert.deepEqual([crew.task!.id, crew.task!.note, crew.queued], [id, 'не трогай чек', queued])
  await page.until(`document.getElementById('say').value === ''`)
})

check('checking or review: the line promises a fix and a new check, and the demo world really does it', 'n=9&attention=0', DESK, async (page, world) => {
  const crew = crewOf(world, 'site'), id = crew.task!.id
  await choose(page, 'site')
  await page.until(`document.getElementById('say-box').dataset.crew === 'site'`)
  const seen = await place(page)
  assert.deepEqual([seen.placeholder, seen.where, seen.action, seen.toggle], ['Написать команде «Сайт студии»', SAY_TEXTS.checking, 'say', true])
  await fill(page, 'добавь подпись')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${encodeURIComponent(id)}/say`, body: { text: 'добавь подпись' } })
  const builder = crew.members.find(member => member.title === 'Верстальщик')!
  assert.deepEqual([crew.task!.id, crew.task!.state, crew.task!.note, crew.state, builder.state], [id, 'running', 'добавь подпись', 'working', 'working'])
  await page.until(`document.getElementById('say').value === ''`)
})

check('waiting for an answer: the line says it is the answer, and the question is cleared', 'n=9&attention=0', DESK, async (page, world) => {
  const crew = crewOf(world, 'bot'), id = crew.task!.id
  assert.equal(crew.inbox[0]!.asks, 'answer')
  await choose(page, 'bot')
  await page.until(`document.getElementById('say-box').dataset.crew === 'bot'`)
  const seen = await place(page)
  assert.deepEqual([seen.placeholder, seen.where, seen.action, seen.toggle], ['Написать команде «Бот записи»', SAY_TEXTS.asking, 'say', true])
  await fill(page, 'Можно')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${encodeURIComponent(id)}/say`, body: { text: 'Можно' } })
  assert.deepEqual([crew.inbox.length, crew.task!.id, crew.task!.state, crew.task!.note, crew.state], [0, id, 'running', 'Можно', 'working'])
  await page.until(`document.getElementById('say').value === ''`)
})

check('waiting for acceptance: the line promises the same copy, and the work stays waiting', 'n=9&attention=0', DESK, async (page, world) => {
  const crew = crewOf(world, 'crm'), id = crew.task!.id, inbox = crew.inbox.map(({ id }) => id)
  await choose(page, 'crm')
  await page.until(`document.getElementById('say-box').dataset.crew === 'crm'`)
  const seen = await place(page)
  assert.deepEqual([seen.placeholder, seen.where, seen.action, seen.toggle], ['Написать команде «Клиенты»', SAY_TEXTS.accepting, 'say', true])
  await fill(page, 'Сделай ещё столбец')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${encodeURIComponent(id)}/say`, body: { text: 'Сделай ещё столбец' } })
  assert.deepEqual([crew.task!.id, crew.task!.state, crew.state, crew.task!.accepted, crew.inbox.map(({ id }) => id)], [id, 'done', 'you', undefined, inbox])
  await page.until(`document.getElementById('say').value === ''`)
})

check('finished crew and a crew without tasks: the line promises a new task, and POST /api/tasks starts one', 'n=9&attention=0', DESK, async (page, world) => {
  const reels = crewOf(world, 'reels'), was = reels.task!.id
  await choose(page, 'reels')
  await page.until(`document.getElementById('say-box').dataset.crew === 'reels'`)
  let seen = await place(page)
  assert.deepEqual([seen.placeholder, seen.where, seen.action, seen.toggle], ['Написать команде «Ролики»', SAY_TEXTS.fresh, 'new-task', false])
  await fill(page, 'Сделай новые ролики')
  await shot(page, 'desk-dark-fresh')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: '/api/tasks', body: { crew: 'reels', prompt: 'Сделай новые ролики' } })
  assert.notEqual(reels.task!.id, was)
  assert.equal(reels.task!.title, 'Сделай новые ролики')
  await page.until(`document.getElementById('say').value === ''`)

  const notes = crewOf(world, 'notes')
  assert.equal(notes.task, undefined)
  await choose(page, 'notes')
  await page.until(`document.getElementById('say-box').dataset.crew === 'notes'`)
  seen = await place(page)
  assert.deepEqual([seen.placeholder, seen.where, seen.action, seen.toggle], ['Написать команде «Заметки»', SAY_TEXTS.fresh, 'new-task', false])
  await fill(page, 'Напомни про отчёт')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(2))[1], { method: 'POST', path: '/api/tasks', body: { crew: 'notes', prompt: 'Напомни про отчёт' } })
  assert.equal(notes.task!.title, 'Напомни про отчёт')
})

check('a task panel chooses its owner crew for the field', 'n=9', DESK, async page => {
  await page.until(`document.querySelectorAll('#attention li').length >= 3`)
  await page.run(`[...document.querySelectorAll('#attention li')].find(li => li.textContent.includes('Ждёт приёмки')).querySelector('.main').click()`)
  await page.until(`document.getElementById('panel').textContent.includes('Ждёт приёмки')`)
  const seen = await place(page)
  assert.deepEqual([seen.crew, seen.placeholder, seen.where], ['crm', 'Написать команде «Клиенты»', SAY_TEXTS.accepting])
})

check('the attention button "Ответить" leads to the field, not to the old ticket field', 'n=9', DESK, async (page, world) => {
  const bot = crewOf(world, 'bot'), item = bot.inbox[0]!
  bot.task = { ...bot.task!, id: item.id }
  world.graph.attention = [{ text: 'Вопрос ведущего', action: 'say', crew: 'bot', task: item.id }]
  await fresh(page, world)
  await page.until(`document.querySelector('#attention .main')?.textContent === 'Ответить'`)
  await page.run(`document.querySelector('#attention .main').click()`)
  await page.until(`document.activeElement.id === 'say'`)
  assert.equal(await page.run(`document.querySelectorAll('#ticket-words').length`), 0)
  assert.equal((await place(page)).crew, 'bot')
})

// ---------- the new-task switch ----------

check('the new-task switch is only on a busy crew, changes both line and action, and puts the task in the queue', 'n=9&attention=0', DESK, async (page, world) => {
  const shop = crewOf(world, 'shop'), id = shop.task!.id, queued = shop.queued
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  await page.run(`document.getElementById('say-new-task').click()`)
  let seen = await place(page)
  assert.deepEqual([seen.toggle, seen.checked, seen.where, seen.action], [true, true, SAY_TEXTS.queued, 'new-task'])
  await page.run(`document.getElementById('say-new-task').click()`)
  seen = await place(page)
  assert.deepEqual([seen.checked, seen.where, seen.action], [false, SAY_TEXTS.working('Корзина'), 'say'])

  await page.run(`document.getElementById('say-new-task').click()`)
  await fill(page, 'Ещё одна задача в очередь')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: '/api/tasks', body: { crew: 'shop', prompt: 'Ещё одна задача в очередь' } })
  assert.deepEqual([shop.task!.id, shop.queued], [id, queued + 1])

  await choose(page, 'reels')
  await page.until(`document.getElementById('say-box').dataset.crew === 'reels'`)
  seen = await place(page)
  assert.deepEqual([seen.toggle, seen.action], [false, 'new-task'])
})

check('an agent working apart gets only its words, the crew gets all who work, and each has its own draft', 'together=1&attention=0', DESK, async (page, world) => {
  const shop = crewOf(world, 'shop')
  const memberOf = (title: string) => shop.members.find(member => member.title === title)!
  const cart = memberOf('Мастер корзины'), painter = memberOf('Художник')
  await choose(page, `shop/${cart.id}`)
  await page.until(`document.getElementById('say-box').dataset.member === ${JSON.stringify(cart.id)}`)
  assert.equal((await place(page)).where, 'Услышит только Мастер корзины')
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Только корзине')

  await choose(page, `shop/${painter.id}`)
  await page.until(`document.getElementById('say-box').dataset.member === ${JSON.stringify(painter.id)}`)
  assert.deepEqual([(await place(page)).where, (await place(page)).value], ['Услышит только Художник', ''])
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Только художнику')

  await choose(page, `shop/${cart.id}`)
  await page.until(`document.getElementById('say-box').dataset.member === ${JSON.stringify(cart.id)}`)
  assert.equal((await place(page)).value, 'Только корзине', 'each agent has its own draft')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${encodeURIComponent(cart.task!)}/say`, body: { text: 'Только корзине' } })
  await page.until(`document.getElementById('say').value === ''`)

  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.member === ''`)
  assert.deepEqual([(await place(page)).where, (await place(page)).value], ['Услышат все, кто работает', ''])
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Всей команде')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(2))[1], { method: 'POST', path: `/api/tasks/${encodeURIComponent(shop.task!.id)}/say`, body: { text: 'Всей команде' } })
  await page.until(`document.getElementById('say').value === ''`)
})

check('a stopped part is answered in its own task, not in the task of the crew', 'together=2&attention=0', DESK, async (page, world) => {
  const shop = crewOf(world, 'shop'), part = shop.members.find(member => member.title === 'Мастер скидок')!
  await choose(page, `shop/${part.id}`)
  await page.until(`document.getElementById('say-box').dataset.member === ${JSON.stringify(part.id)}`)
  assert.equal((await place(page)).where, 'Услышит только Мастер скидок')
  await fill(page, 'Не складывать')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${encodeURIComponent(part.task!)}/say`, body: { text: 'Не складывать' } })
  assert.deepEqual([part.state, shop.task!.note], ['working', 'Не складывать'])
})

// ---------- drafts ----------

check('each crew has its own draft, which survives graph updates, a switch and a redraw, and keeps the focus and cursor', 'n=9&attention=0', DESK, async (page, world) => {
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Черновик магазина')
  await page.run(`document.getElementById('say').setSelectionRange(4, 4)`)
  await fresh(page, world)
  assert.deepEqual(await page.run(`[document.getElementById('say').value, document.activeElement.id, document.getElementById('say').selectionStart]`), ['Черновик магазина', 'say', 4])

  await choose(page, 'site')
  await page.until(`document.getElementById('say-box').dataset.crew === 'site'`)
  assert.equal((await place(page)).value, '', 'another crew has its own empty draft')
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Черновик сайта')
  await fresh(page, world)
  assert.equal((await place(page)).value, 'Черновик сайта')

  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  assert.equal((await place(page)).value, 'Черновик магазина', 'the first draft is back')
  await fresh(page, world)
  assert.equal((await place(page)).value, 'Черновик магазина')
})

check('nobody but the owner turns the words to another crew: neither a finished work nor a new question', 'n=9', DESK, async (page, world) => {
  const first = (await place(page)).crew
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Не удаляй ничего, ')
  const crew = crewOf(world, first)
  Object.assign(crew, { state: 'done', inbox: [] })
  Object.assign(crew.task!, { state: 'done', accepted: 'folder' })
  for (const stop of crew.task!.course!.stops) stop.state = 'done'
  world.graph.attention = []
  await fresh(page, world)
  assert.deepEqual([(await place(page)).crew, (await place(page)).value], [first, 'Не удаляй ничего, '])
  assert.equal(await text(page, '#talk .whose'), crew.name, 'the talk over the field is of the same crew')
  // As soon as there is nothing of his in it, it follows the work again.
  await fill(page, '')
  await page.run(`document.getElementById('say').blur()`)
  await fresh(page, world)
  assert.notEqual((await place(page)).crew, first)
})

check('a click at an agent of the crew keeps the words, and the talk is of the crew that is written to', 'n=9&attention=0', DESK, async (page, world) => {
  await choose(page, 'shop')
  await fill(page, 'Полстраницы')
  await choose(page, `shop/${crewOf(world, 'shop').members.find(({ state }) => state === 'done')!.id}`)
  assert.deepEqual([(await place(page)).value, (await place(page)).placeholder], ['Полстраницы', 'Написать команде «Магазин мерча»'])
  await choose(page, 'notes')
  assert.deepEqual([(await place(page)).placeholder, await text(page, '#talk .whose')], ['Написать команде «Заметки»', 'Заметки'])
})

check('an agent working apart is named in the field', 'together=1&attention=0', DESK, async (page, world) => {
  await choose(page, `shop/${crewOf(world, 'shop').members.find(({ title }) => title === 'Художник')!.id}`)
  assert.equal((await place(page)).placeholder, 'Написать: Художник')
})

check('a finished task may be gone on with instead of a new one', 'n=9&attention=0', DESK, async (page, world) => {
  const id = crewOf(world, 'reels').task!.id
  await choose(page, 'reels')
  await page.run(`document.getElementById('say-go-on').click()`)
  assert.equal((await place(page)).where, SAY_TEXTS.goingOn)
  await fill(page, 'Ещё тише')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${encodeURIComponent(id)}/say`, body: { text: 'Ещё тише' } })
})

check('a question can be given up beside its text, and is answered with the talk off the screen too', 'n=9', DESK, async (page, world) => {
  await page.run(`localStorage.setItem('baton-show', JSON.stringify({ talk: false }))`)
  await page.run(`location.hash = 'code'; location.reload()`)
  await page.until(`document.getElementById('graph')?.dataset.still && document.querySelector('[data-id]')?.offsetWidth && document.querySelector('#attention .main')`)
  try {
    assert.equal(await page.run(`document.getElementById('talk').hidden`), true)
    const button = `[...document.querySelectorAll('#attention .main')].find(node => node.textContent === 'Ответить')`
    await page.run(`${button}.click()`)
    await page.until(`document.activeElement.id === 'say' && document.getElementById('say-box').offsetHeight > 0`)
    await page.until(`document.getElementById('question-drop')`)
    assert.match(await text(page, '#panel'), /Команда спрашивает.*Можно ли переносить запись/s)
    const id = crewOf(world, 'bot').inbox[0]!.id
    calls = []
    await page.run(`document.getElementById('question-drop').click()`)
    await page.run(`document.getElementById('question-drop').click()`)
    assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${encodeURIComponent(id)}/reject`, body: {} })
  } finally { await page.run(`localStorage.removeItem('baton-show')`) }
})

// ---------- errors ----------

check('while one crew is sent to, another can be written to, and the failure waits at its own words', 'n=9&attention=0', DESK, async page => {
  await page.run(`{ const real = fetch; window.fetch = async (url, init) => { if ((init?.method ?? 'GET') === 'GET') return real(url, init); await new Promise(done => { window.answer = done }); throw new TypeError('Failed to fetch') } }`)
  await choose(page, 'shop')
  await fill(page, 'Слова для магазина')
  await page.key(...ENTER)
  await page.until('window.answer')
  assert.equal(await page.run(`document.getElementById('say').readOnly`), true)
  await choose(page, 'site')
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Слова для сайта')
  await page.run('answer()')
  await pause(100)
  assert.deepEqual([(await place(page)).value, (await place(page)).error], ['Слова для сайта', ''])
  await choose(page, 'shop')
  assert.deepEqual([(await place(page)).value, (await place(page)).error], ['Слова для магазина', 'Нет связи, попробуйте чуть позже'])
})

check('a server error keeps the words and the draft and shows the server words; typing or the next try clears it', 'n=9&attention=0', DESK, async (page, world) => {
  refuse = (method, path, body) => method === 'POST' && path.startsWith('/api/tasks') && body?.text === 'Не отправляй'
    ? 'Сервер не принял слова: попробуйте позже' : undefined
  const shop = crewOf(world, 'shop'), before = JSON.stringify(shop.task)
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  await fill(page, 'Не отправляй')
  await page.run(`document.getElementById('say').focus()`)
  await page.key(...ENTER)
  await page.until(`!document.getElementById('say-error').hidden`)
  assert.deepEqual([(await place(page)).value, await text(page, '#say-error'), await page.run(`[document.getElementById('say-send').disabled, document.getElementById('say').readOnly]`)], ['Не отправляй', 'Сервер не принял слова: попробуйте позже', [false, false]])
  assert.equal(JSON.stringify(shop.task), before)
  await shot(page, 'desk-light-error')
  await page.write('!')
  assert.equal((await place(page)).error, '', 'typing clears the error')
  assert.equal((await place(page)).value, 'Не отправляй!')

  refuse = () => {}
  await page.run(`document.getElementById('say').focus()`)
  await page.key(...ENTER)
  assert.deepEqual((await made(2))[1], { method: 'POST', path: `/api/tasks/${encodeURIComponent(shop.task!.id)}/say`, body: { text: 'Не отправляй!' } })
  await page.until(`document.getElementById('say').value === ''`)
}, 'light')

// ---------- drafts in the store ----------

check('a draft survives a reload for each crew and each agent, and the store forgets it after the send', 'together=1&attention=0', DESK, async (page, world) => {
  const member = crewOf(world, 'shop').members.find(({ title }) => title === 'Художник')!.id
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Слово магазину')
  await choose(page, `shop/${member}`)
  await page.until(`document.getElementById('say-box').dataset.member === '${member}'`)
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Слово агенту')
  // The one with nobody opened after the reload, before anything is typed for another.
  await choose(page, 'bot')
  await page.until(`document.getElementById('say-box').dataset.crew === 'bot'`)
  await fill(page, 'Слово боту')
  // The page wipes the query at the login, so the reload goes to the world by its key again.
  await page.run(`location.href = '/ui?' + window.demoKey + '#code'`)
  await page.until(`document.getElementById('graph')?.dataset.still && document.querySelector('[data-id="shop/role:painter"]')?.offsetWidth`)
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  assert.equal((await place(page)).value, 'Слово магазину', 'the draft of the crew came back from the store')
  await choose(page, `shop/${member}`)
  await page.until(`document.getElementById('say-box').dataset.member === '${member}'`)
  assert.equal((await place(page)).value, 'Слово агенту', 'the draft of the agent came back too')
  await choose(page, 'site')
  await page.until(`document.getElementById('say-box').dataset.crew === 'site'`)
  assert.equal((await place(page)).value, '', 'a crew without a draft stays empty')
  await fill(page, 'Слово сайту')
  await fill(page, '')
  assert.deepEqual(await page.run(`Object.entries(JSON.parse(localStorage.getItem('baton-say-drafts'))).filter(([key]) => key === 'bot' || key === 'site')`), [['bot', 'Слово боту']], 'what is typed for one crew keeps the drafts of the others')

  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  await page.run(`document.getElementById('say-send').click()`)
  await made(1)
  await page.until(`document.getElementById('say').value === ''`)
  assert.equal(await page.run(`localStorage.getItem('baton-say-drafts').includes('Слово магазину')`), false, 'the store has dropped the sent draft')
})

check('the page works in a browser that forbids it to remember anything', 'n=2&attention=0', DESK, async page => {
  await page.say('Page.addScriptToEvaluateOnNewDocument', { source: `for (const name of ['localStorage', 'sessionStorage']) Object.defineProperty(window, name, { get() { throw new DOMException('forbidden', 'SecurityError') } })` })
  await page.run(`location.href = '/ui?' + window.demoKey + '#code'`)
  await page.until(`(() => { try { localStorage; return false } catch { return document.getElementById('graph')?.dataset.still && document.querySelector('[data-id="shop"]')?.offsetWidth } })()`)
  await choose(page, 'shop')
  await fill(page, 'Слово магазину')
  await choose(page, 'bot')
  await choose(page, 'shop')
  assert.equal((await place(page)).value, 'Слово магазину')
})

// ---------- keyboard ----------

check('the keyboard sends on Enter, makes a new line on Shift+Enter, waits out IME and walks through by Tab', 'n=9&attention=0', DESK, async (page, world) => {
  const shop = crewOf(world, 'shop'), id = shop.task!.id
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Первая')
  await page.key('Enter', 13, '\r', SHIFT)
  assert.deepEqual([(await place(page)).value, calls.length], ['Первая\n', 0])
  await page.write('Вторая')
  await page.run(`document.getElementById('say').dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))`)
  await page.run(`document.getElementById('say').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
  await pause(50)
  assert.deepEqual([(await place(page)).value, calls.length], ['Первая\nВторая', 0], 'IME Enter does not send')
  await page.run(`document.getElementById('say').dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))`)
  await page.run(`document.getElementById('say').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${encodeURIComponent(id)}/say`, body: { text: 'Первая\nВторая' } })
  await page.until(`document.getElementById('say').value === ''`)

  await page.run(`document.getElementById('say').focus()`)
  await page.key('Tab', 9)
  assert.equal(await page.run('document.activeElement.id'), 'say-send')
  assert.equal(await page.run(`getComputedStyle(document.activeElement).outlineStyle`), 'solid')
  await page.key('Tab', 9)
  assert.equal(await page.run('document.activeElement.id'), 'say-new-task')
})

// ---------- grows up, graph stays still ----------

check('the field grows up over the talk, while the talk box, graph margins and circles stay where they are', 'n=9&attention=0', DESK, async (page) => {
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  await settleGraph(page)
  const before = await page.run<any>(`(() => ({
    box: document.getElementById('say-box').getBoundingClientRect().toJSON(),
    talk: document.getElementById('talk').getBoundingClientRect().toJSON(),
    padding: document.getElementById('graph').style.padding,
    circles: [...document.querySelectorAll('.marks [data-id]')].slice(0, 8).map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return [node.dataset.id, x, y, width, height] }),
  }))()`)
  await fill(page, 'Первая строка\nВторая строка\nТретья строка\nЧетвёртая строка')
  const grown = await page.run<any>(`(() => ({
    box: document.getElementById('say-box').getBoundingClientRect().toJSON(),
    talk: document.getElementById('talk').getBoundingClientRect().toJSON(),
    height: document.getElementById('say').getBoundingClientRect().height,
    padding: document.getElementById('graph').style.padding,
    circles: [...document.querySelectorAll('.marks [data-id]')].slice(0, 8).map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return [node.dataset.id, x, y, width, height] }),
  }))()`)
  assert.ok(grown.height > 40, `height ${grown.height}`)
  assert.ok(grown.box.top < before.box.top && Math.abs(grown.box.bottom - before.box.bottom) < 1, 'grew upward from the same bottom')
  assert.deepEqual(grown.talk, before.talk, 'the talk has not moved')
  assert.deepEqual(grown.padding, before.padding, 'graph margins have not moved')
  assert.deepEqual(grown.circles, before.circles, 'graph circles have not moved')
  await fill(page, Array.from({ length: 30 }, (_, i) => `Строка ${i + 1}`).join('\n'))
  assert.equal(await page.run(`document.getElementById('say').style.overflowY`), 'auto')
  assert.ok(await page.run(`document.getElementById('say').getBoundingClientRect().height <= 221`), 'the field scrolls at the limit')
})

for (const [width, height] of [[1280, 640], [1280, 720], [1440, 760], [1024, 700], [1440, 900]] as const) for (const mode of ['some', 'line']) {
  check(`no circle is under the field in ${width}x${height}, the talk is ${mode}`, 'n=9&attention=0', [width, height], async page => {
    if (await page.run(`document.getElementById('talk').dataset.mode`) !== mode) await page.run(`document.getElementById('talk-less').click()`)
    await page.until(`document.getElementById('talk').dataset.mode === '${mode}'`)
    await settleGraph(page)
    const under = `(() => { const box = document.getElementById('say-box').getBoundingClientRect()
      return [...document.querySelectorAll('.marks [data-id]')].filter(node => { const { x, y, width, height } = node.getBoundingClientRect(); return width && y + height / 2 > box.top }).map(node => node.dataset.id) })()`
    assert.deepEqual(await page.run(under), [])
    await fill(page, Array.from({ length: 30 }, (_, i) => `Строка ${i + 1}`).join('\n'))
    if (height < 760) assert.ok(await page.run(`document.getElementById('say').offsetHeight <= 110`), 'most of the graph is still seen')
  })
}

for (const [height, least] of [[800, 2], [900, 4]] as const) check(`the talk keeps its whole lines over the field in a window ${height} high`, 'n=9&attention=0', [1440, height], async page => {
  await page.until(`document.querySelectorAll('.said li').length > 5`)
  const rows = await page.run<number>(`(() => { const top = document.querySelector('.said').getBoundingClientRect().top, bottom = document.getElementById('say-box').getBoundingClientRect().top
    return [...document.querySelectorAll('.said li')].filter(node => { const box = node.getBoundingClientRect(); return box.top >= top - 1 && box.bottom <= bottom + 1 }).length })()`)
  assert.ok(rows >= least, `${rows} lines`)
})

check('the folded one-line talk stays above the field and clickable', 'n=9&attention=0', DESK, async (page) => {
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  await page.run(`document.getElementById('talk-less').click()`)
  await page.until(`document.getElementById('talk').dataset.mode === 'line'`)
  const seen = await place(page)
  await shot(page, 'desk-line-folded')
  assert.ok(seen.box.bottom <= seen.talk.top, `field ${JSON.stringify(seen.box)} talk ${JSON.stringify(seen.talk)}`)
  const hit = await page.run(`(() => { const b = document.getElementById('talk-less').getBoundingClientRect(); return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest('#talk-less')?.id ?? '' })()`)
  assert.equal(hit, 'talk-less')
  await page.run(`document.getElementById('talk-less').click()`)
  await page.until(`document.getElementById('talk').dataset.mode === 'some'`)
})

// ---------- phone ----------

check('on a 390px phone the field fits in the talk sheet and above an open panel, with no sideways scroll', 'n=9&attention=0', PHONE, async (page) => {
  const noOverflow = () => page.run(`document.documentElement.scrollWidth === 390 && document.body.scrollWidth === 390`)
  await choose(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
  const open = await place(page)
  const panelBox = await page.box('#panel')
  assert.equal(open.hidden, false)
  assert.ok(open.box.left >= 0 && open.box.right <= 390 && open.box.bottom <= panelBox.y, `field ${JSON.stringify(open.box)} panel ${JSON.stringify(panelBox)}`)
  assert.match(open.where, /^Работает «Корзина»/)
  assert.ok(await page.run(`document.getElementById('say').scrollWidth <= document.getElementById('say').clientWidth + 1`))
  assert.equal(await noOverflow(), true)
  await shot(page, 'phone-panel-open')
  await page.run(`document.getElementById('say').focus()`)
  assert.equal(await page.run('document.activeElement.id'), 'say')

  await closePanel(page)
  await page.until(`document.getElementById('talk').dataset.mode === 'line'`)
  await page.run(`document.getElementById('talk-last').click()`)
  await page.until(`document.getElementById('talk').dataset.mode === 'sheet'`)
  const inSheet = await place(page)
  assert.equal(inSheet.hidden, false)
  assert.ok(inSheet.box.left >= 0 && inSheet.box.right <= 390 && inSheet.box.top >= inSheet.talk.top, `field ${JSON.stringify(inSheet.box)} talk ${JSON.stringify(inSheet.talk)}`)
  await page.run(`document.getElementById('say').focus()`)
  await page.write('Слова в листе разговора')
  const typed = await place(page)
  assert.equal(typed.value, 'Слова в листе разговора')
  assert.ok(typed.box.left >= 0 && typed.box.right <= 390)
  assert.equal(await noOverflow(), true)
  await shot(page, 'phone-sheet-typing')
})

check('on a phone the field is only over a panel about a crew, and a long name takes one line', 'n=9&attention=0', PHONE, async (page, world) => {
  const seen = () => page.run<number>(`document.getElementById('say-box').offsetHeight`)
  await choose(page, 'shop')
  const usual = await page.run(`document.getElementById('say').offsetHeight`)
  await choose(page, crewOf(world, 'payments-reconciliation-service').id)
  assert.equal(await page.run(`document.getElementById('say').offsetHeight`), usual)
  assert.ok(await seen() > 0)
  await closePanel(page)
  await page.run(`document.getElementById('settings').click()`)
  await page.until(`!document.getElementById('panel').hidden`)
  assert.equal(await seen(), 0)
})

// ---------- twins and a slow talk ----------

check('twins: the heading and the talk change together, and a slow old answer is ignored', 'twins&attention=0', DESK, async page => {
  await page.run(`(() => {
    const original = window.fetch
    window.talkHeld = []
    window.talkReleased = false
    window.fetch = async (...args) => {
      const url = decodeURIComponent(String(args[0]))
      const held = url.includes('/talk') && url.includes('Отправить счёт')
      if (held) await new Promise(done => { window.talkRelease = done; window.talkHeld.push(url) })
      const answer = await original(...args)
      if (held) {
        const data = answer.json()
        setTimeout(() => { window.talkReleased = true }, 0)
        return { ok: answer.ok, status: answer.status, json: () => data }
      }
      return answer
    }
  })()`)
  const rows = () => page.run<string[]>(`[...document.querySelectorAll('.said li')].map(node => node.textContent)`)
  const waitRows = async (what: string, yes: boolean) => {
    const end = Date.now() + 10_000
    for (;;) {
      const all = await rows()
      if (all.some(row => row.includes(what)) === yes) return all
      if (Date.now() > end) throw new Error(`rows never ${yes ? 'showed' : 'lost'} ${what}: ${all.join(' | ')}`)
      await pause(10)
    }
  }
  await choose(page, 'twin-a1')
  await page.until(`document.querySelector('#talk .whose')?.textContent === 'Склад' && document.querySelectorAll('.said li').length > 0`)
  const first = await waitRows('Пересчитать цены на складе', true)
  assert.ok(first.length > 0)

  // A look at every change of the talk: a new heading never stands over an empty list or the words of another crew.
  await page.run(`(() => {
    window.talkBad = []
    const check = () => {
      const whose = document.querySelector('#talk .whose')?.textContent ?? ''
      const all = [...document.querySelectorAll('.said li')].map(node => node.textContent)
      if (whose === 'Доставка' && (!all.length || all.some(row => row.includes('Пересчитать цены на складе')))) window.talkBad.push([whose, all])
      if (whose === 'Склад' && !all.some(row => row.includes('Пересчитать цены на складе'))) window.talkBad.push([whose, all])
    }
    new MutationObserver(check).observe(document.getElementById('talk'), { subtree: true, childList: true, characterData: true, attributes: true })
  })()`)

  // While the answer for another crew is held, the old heading and its rows stay together: never a new name over old or empty rows.
  await choose(page, 'twin-b1')
  await page.until(`window.talkHeld.length === 1`)
  assert.equal(await text(page, '#talk .whose'), 'Склад')
  assert.equal(await page.run(`document.getElementById('talk').getAttribute('aria-busy')`), 'true')
  const during = await rows()
  assert.ok(during.some(row => row.includes('Пересчитать цены на складе')), during.join(' | '))
  assert.ok(!during.some(row => row.includes('Отправить счёт')), `the answer of the other crew came too early: ${during.join(' | ')}`)

  // A newer choice wins: its heading and rows appear together, while the held old answer is ignored when it finally comes.
  await choose(page, 'twin-b2')
  await page.until(`document.querySelector('#talk .whose')?.textContent === 'Доставка'`)
  const shown = await rows()
  assert.ok(shown.some(row => row.includes('Принять оплату')), shown.join(' | '))
  assert.ok(!shown.some(row => row.includes('Пересчитать цены на складе')), `the rows of the old crew stayed under the new heading: ${shown.join(' | ')}`)
  await page.run(`window.talkRelease()`)
  await page.until(`window.talkReleased`)
  const last = await rows()
  assert.equal(await text(page, '#talk .whose'), 'Доставка')
  assert.ok(last.some(row => row.includes('Принять оплату')), last.join(' | '))
  assert.ok(!last.some(row => row.includes('Отправить счёт')), `the stale answer of the other crew came: ${last.join(' | ')}`)
  assert.deepEqual(await page.run('window.talkBad'), [], 'the talk was never empty or foreign under a new heading')
})

// ---------- both themes ----------

for (const theme of ['light', 'dark']) {
  check(`everything in the field is readable in the ${theme} theme`, 'n=9&attention=0', DESK, async page => {
    refuse = (method, path, body) => method === 'POST' && body?.text === 'Тёмный текст' ? 'Отказ сервера' : undefined
    await choose(page, 'shop')
    await page.until(`document.getElementById('say-box').dataset.crew === 'shop'`)
    await fill(page, 'Тёмный текст')
    const lost = await page.run<string[]>(`(() => {
      const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      const light = color => { paint.fillStyle = '#000'; paint.fillRect(0, 0, 1, 1); paint.fillStyle = color; paint.fillRect(0, 0, 1, 1)
        return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0) }
      const ratio = (a, b) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m); return (x + .05) / (y + .05) }
      const field = document.getElementById('say'), form = document.getElementById('say-box'), send = document.getElementById('say-send')
      const plate = getComputedStyle(form).backgroundColor, well = getComputedStyle(field).backgroundColor
      return [
        ['field', getComputedStyle(field).color, well],
        ['placeholder', getComputedStyle(field, '::placeholder').color, well],
        ['promise', getComputedStyle(document.getElementById('say-where')).color, plate],
        ['toggle', getComputedStyle(document.querySelector('.say-new')).color, plate],
        ['send', getComputedStyle(send).color, getComputedStyle(send).backgroundColor],
      ].filter(([, a, b]) => ratio(a, b) < 4.5).map(([name]) => name)
    })()`)
    assert.deepEqual(lost, [], `unreadable in ${theme}`)
    await page.run(`document.getElementById('say-send').click()`)
    await page.until(`!document.getElementById('say-error').hidden`)
    const errorLost = await page.run<string[]>(`(() => {
      const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      const light = color => { paint.fillStyle = '#000'; paint.fillRect(0, 0, 1, 1); paint.fillStyle = color; paint.fillRect(0, 0, 1, 1)
        return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0) }
      const ratio = (a, b) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m); return (x + .05) / (y + .05) }
      const error = document.getElementById('say-error')
      return ratio(getComputedStyle(error).color, getComputedStyle(document.getElementById('say-box')).backgroundColor) < 4.5 ? ['error'] : []
    })()`)
    assert.deepEqual(errorLost, [], `error unreadable in ${theme}`)
    if (theme === 'light') await shot(page, 'desk-light-error')
  }, theme)
}
