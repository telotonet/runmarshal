import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { Graph } from '../src/types.ts'
import { serve } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// Running projects from the graph, with a real mouse, finger and keyboard. The service is the one of web/demo.ts.

let calls: { method: string, path: string, body: any }[] = []
let refuse: (path: string, body: any) => string | void = () => {}
let demo: ReturnType<typeof serve>
let chrome: Awaited<ReturnType<typeof openChrome>>
before(async () => {
  if (!hasChrome) return
  demo = serve(0, (method, path, body) => { calls.push({ method, path, body }); return refuse(path, body) })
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
let turn = 0
function check(name: string, crews: number, [width, height]: readonly [number, number], body: (page: Page, graph: Graph) => Promise<void>): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 40_000 }, async () => {
    const query = `live=0&attention=0&sessions=0&n=${crews}&turn=${++turn}`
    const page = await chrome.open(`http://127.0.0.1:${(demo.server.address() as AddressInfo).port}/ui?${query}#code`, width, height)
    const { graph, streams } = demo.world(query)
    refuse = () => {}
    try {
      await page.until(`document.getElementById('graph').dataset.still && (document.querySelector('[data-id]')?.offsetWidth || document.body.classList.contains('bare'))`)
      while (!streams.size) await new Promise(done => setTimeout(done, 10))
      calls = []
      await body(page, graph)
    } finally {
      await page.close()
      while (streams.size) await new Promise(done => setTimeout(done, 10))
    }
  })
}

const [ENTER, DOWN, UP, ESCAPE, END, RIGHT, LEFT] = [['Enter', 13, '\r'], ['ArrowDown', 40], ['ArrowUp', 38], ['Escape', 27], ['End', 35], ['ArrowRight', 39], ['ArrowLeft', 37]] as [string, number, string?][]
const middle = async (page: Page, selector: string) => {
  const { x, y, width, height } = await page.box(selector)
  return [x + width / 2, y + height / 2] as const
}
const menuAt = async (page: Page, id: string) => { await page.other(...await middle(page, `[data-id="${id}"]`)); await page.until(`document.querySelector('.menu')`) }
const rows = (page: Page) => page.run<string[]>(`[...document.querySelectorAll('.menu .menu-text')].map(node => node.textContent)`)
const focused = (page: Page) => page.run<string>(`document.activeElement.querySelector('.menu-text')?.textContent ?? document.activeElement.id ?? document.activeElement.tagName`)
/** Presses with the real mouse, so what is covered or off the screen fails. */
async function press(page: Page, text: string, inside = 'body'): Promise<void> {
  const find = `[...document.querySelectorAll('${inside} button, ${inside} summary')].find(node => node.offsetParent !== null && !node.disabled && (node.querySelector('.menu-text, b') ?? node).textContent === ${JSON.stringify(text)})`
  await page.until(find)
  // What comes from the service a moment later moves the rest.
  const place = () => page.run<[number, number]>(`{ const node = ${find}; node.scrollIntoView({ block: 'center' }); const { x, y, width, height } = node.getBoundingClientRect(); [x + width / 2, y + height / 2] }`)
  let [x, y] = await place()
  for (let still = 0; still < 3; still++) {
    await new Promise(done => setTimeout(done, 30))
    const [nx, ny] = await place()
    if (nx !== x || ny !== y) { [x, y] = [nx, ny]; still = 0 }
  }
  await page.press(x, y)
  await page.release(x, y)
}
// Asked for in the menu of the empty place, near the right edge.
async function spareOnes(page: Page): Promise<void> {
  await page.other(1425, 60)
  await press(page, 'Свободные ИИ', '.menu')
  await page.until(`document.querySelector('[data-id^="resource:model:"]')?.offsetWidth && document.getElementById('graph').dataset.still`)
}
const panel = (page: Page) => page.run<string>(`document.getElementById('panel').hidden ? '' : document.getElementById('panel').textContent`)
const made = async (_: Page, count: number) => {
  for (const end = Date.now() + 10_000; calls.length < count;) { assert.ok(Date.now() < end, `only ${JSON.stringify(calls)}`); await new Promise(done => setTimeout(done, 20)) }
  return calls
}

check('the menu: arrows, a list inside, Escape gives the focus back, and it stays in the window', 3, DESK, async page => {
  await menuAt(page, 'shop')
  const { x, y, right, bottom } = await page.box('.menu')
  assert.ok(x >= 0 && y >= 0 && right <= 1440 && bottom <= 900)
  await page.key(...DOWN)
  assert.equal(await focused(page), 'Дать задачу')
  await page.key(...UP)
  assert.equal(await focused(page), 'Убрать команду с графа')
  await page.key(...ENTER)
  assert.ok(await page.run(`document.querySelector('.menu')`), 'what cannot be done does nothing')
  while (await focused(page) !== 'Связать с…') await page.key(...DOWN)
  await page.key(...RIGHT)
  await page.until(`document.querySelector('.menu-up')`)
  assert.deepEqual(await rows(page), ['Сайт студии'], 'the one that is linked both ways is not offered')
  await page.key(...LEFT)
  assert.equal(await focused(page), 'Связать с…')
  await page.key(...ESCAPE)
  assert.equal(await page.run(`document.querySelector('.menu')`), null)
  assert.equal(await focused(page), 'graph')
  assert.deepEqual(calls, [])
})

check('what is dangerous asks once in its place, and a press beside the menu closes it', 3, DESK, async (page, graph) => {
  await menuAt(page, 'shop')
  await press(page, 'Остановить работу', '.menu')
  assert.ok((await rows(page)).includes('Остановить работу «Магазин мерча»?'))
  assert.equal(calls.length, 0)
  await page.press(3, 890)
  await page.release(3, 890)
  await page.until(`!document.querySelector('.menu')`)
  await menuAt(page, 'shop')
  await press(page, 'Остановить работу', '.menu')
  await press(page, 'Остановить работу «Магазин мерча»?', '.menu')
  await made(page, 1)
  assert.equal(calls[0]!.path, `/api/tasks/${encodeURIComponent(graph.crews[0]!.task!.id)}/stop`)
})

check('on a phone the menu is a sheet from below with rows for a finger', 3, PHONE, async page => {
  const [clientX, clientY] = await middle(page, '[data-id="shop"]')
  await page.run(`document.querySelector('[data-id="shop"]').dispatchEvent(new MouseEvent('contextmenu', ${JSON.stringify({ bubbles: true, cancelable: true, clientX, clientY })}))`)
  const { x, width, bottom } = await page.box('.menu')
  assert.deepEqual([x, width, bottom], [0, 390, 844])
  assert.ok(await page.run(`[...document.querySelectorAll('.menu-item')].every(node => node.offsetHeight >= 44)`))
  const [at, y] = await middle(page, '.menu-item')
  await page.touch('touchStart', [{ x: at, y }])
  await page.touch('touchEnd', [])
  await page.until(`document.activeElement.id === 'task-text'`)
})

check('a project from a folder that was found: who works, the first task, the links', 3, DESK, async page => {
  await press(page, 'Новый проект', '#controls')
  await page.until(`document.querySelectorAll('.folders button').length > 3`)
  await page.run(`document.getElementById('project-search').focus()`)
  await page.write('mobile desk')
  assert.equal(await page.run(`document.querySelectorAll('.folders button').length`), 1, 'the words may stand in any order')
  await page.key(...ENTER)
  await page.until(`document.getElementById('project-name')?.value === 'shop-mobile'`)
  assert.equal(await focused(page), 'project-task', 'the name is there already')
  await page.until(`document.querySelectorAll('.brief li').length === 5`)
  assert.equal(await page.run(`document.getElementById('project-check').value`), 'npm test')
  await press(page, 'Экономно', '#panel')
  await press(page, 'Связать с другими командами', '#panel')
  await press(page, 'Бот записи', '#panel')
  await page.run(`document.getElementById('project-task').focus()`)
  await page.write('Сделать вход по номеру')
  assert.equal(await page.run(`document.getElementById('project-go').textContent`), 'Создать и начать')
  await page.key('Enter', 13, undefined, process.platform === 'darwin' ? 4 : 2)
  await made(page, 3)
  const [crew, task, link] = calls
  assert.deepEqual(crew, { method: 'POST', path: '/api/crews', body: { project: '/Users/me/Desktop/shop-mobile', name: 'shop-mobile', check: 'npm test', choice: 'save' } })
  assert.deepEqual([task!.path, task!.body.prompt], ['/api/tasks', 'Сделать вход по номеру'])
  assert.deepEqual(link!.body, { from: task!.body.crew, to: 'bot' })
  await page.until(`document.querySelector('#panel h2').textContent === 'shop-mobile' && document.querySelector('[data-id="${task!.body.crew}"]')`)
  await press(page, 'Новый проект', '#controls')
  assert.equal(await page.run(`document.getElementById('project-name')`), null, 'the next one begins from nothing')
})

check('the button of a long form stays in sight while the form scrolls', 3, [390, 560], async page => {
  await press(page, 'Новый проект', '#controls')
  await page.until(`document.querySelectorAll('.folders button').length > 3`)
  await page.run(`document.getElementById('project-search').focus()`)
  await page.write('mobile desk')
  await page.key(...ENTER)
  await page.until(`document.getElementById('project-go') && document.querySelectorAll('.brief li').length === 5`)
  const seen = await page.run<{ long: boolean, held: boolean }>(`(() => {
    const panel = document.getElementById('panel'), go = document.getElementById('project-go')
    panel.scrollTop = 0
    const box = go.getBoundingClientRect(), around = panel.getBoundingClientRect()
    return { long: panel.scrollHeight > panel.clientHeight + 40, held: box.bottom <= around.bottom + 1 && box.top >= around.top }
  })()`)
  assert.deepEqual(seen, { long: true, held: true })
})

check('a new folder shows who would work before anything is chosen', 3, DESK, async page => {
  await press(page, 'Новый проект', '#controls')
  await press(page, 'Новая папка', '#panel')
  await page.until(`document.querySelectorAll('#panel .brief li').length === 5`)
})

check('a project of one AI says that nobody else will be there', 3, DESK, async (page, graph) => {
  await spareOnes(page)
  const id = await page.run<string>(`document.querySelector('[data-id^="resource:model:"]').dataset.id`)
  const ai = graph.spare.ais.find(ai => `resource:${ai.id}` === id)!
  await menuAt(page, id)
  await press(page, 'Новый проект с этим ИИ', '.menu')
  await page.until(`document.querySelectorAll('.folders button').length > 3`)
  await press(page, 'calendar-widget', '#panel')
  await page.until(`document.getElementById('project-name')`)
  assert.ok((await panel(page)).includes(`Только ${ai.name}`))
  await press(page, 'Создать', '#panel')
  await made(page, 1)
  assert.deepEqual(calls[0]!.body.only, [ai.id.replace('model:', '')])
  assert.equal(calls[0]!.body.choice, undefined)
})

check('a work project warns before it is made, starts closed, and the task waits in its panel', 3, DESK, async page => {
  await press(page, 'Новый проект', '#controls')
  await press(page, 'loyalty', '#panel')
  await page.until(`document.querySelector('.wrong')`)
  assert.match(await panel(page), /Это рабочий проект.*никто не начнёт/)
  await page.run(`{ const field = document.getElementById('project-task'); field.value = 'Посчитать баллы'; field.dispatchEvent(new Event('input')) }`)
  await press(page, 'Создать', '#panel')
  await made(page, 1)
  await page.until(`document.querySelector('#panel h2').textContent === 'loyalty'`)
  assert.equal(calls.length, 1, 'the task is not sent')
  assert.match(await page.run(`JSON.stringify(sessionStorage)`), /Посчитать баллы/)
})

check('a folder with a closed work project inside says so before anything is made', 3, DESK, async page => {
  await press(page, 'Новый проект', '#controls')
  await press(page, 'notes', '#panel')
  await page.until(`document.querySelector('.wrong')`)
  assert.match(await page.run(`document.querySelector('.wrong').textContent`), /лежит рабочий проект «loyalty»\. Команда увидит и его код/)
})

check('a repository by a link: the progress, and on to the project', 0, DESK, async page => {
  await press(page, 'Новый проект', '#cover')
  await press(page, 'Ссылка на git', '#panel')
  await page.until(`document.activeElement.id === 'project-url' && document.querySelector('.choice .pick[aria-pressed=true]')`)
  await page.write('https://github.com/me/site-kit')
  assert.equal(await page.run(`document.getElementById('project-gb').value`), '2')
  await page.until(`document.activeElement.value === 'https://github.com/me/site-kit'`)
  await press(page, 'Скачать', '#panel')
  await page.until(`document.querySelector('.project progress')`)
  assert.deepEqual(calls[0]!.body, { url: 'https://github.com/me/site-kit', where: '/Users/me/Desktop', gb: 2 })
  await page.key(...ESCAPE)
  await press(page, 'Новый проект', '#controls')
  await page.until(`document.getElementById('project-name')?.value === 'site-kit'`)
})

check('a task in the queue: the draft outlives Escape and a reload, a refusal loses nothing', 3, DESK, async page => {
  await menuAt(page, 'shop')
  await press(page, 'Дать задачу', '.menu')
  await page.until(`document.activeElement.id === 'task-text'`)
  await page.write('Длинная задача\nв две строки')
  await page.key(...ESCAPE)
  await page.run(`location.assign('/ui?live=0&attention=0&sessions=0&n=3&turn=${turn}&again#code')`)
  await page.until(`document.querySelector('[data-id="shop"]')?.offsetWidth && document.getElementById('graph').dataset.still`)
  await menuAt(page, 'shop')
  await press(page, 'Дать задачу', '.menu')
  const text = () => page.run<string>(`document.getElementById('task-text').value`)
  assert.equal(await text(), 'Длинная задача\nв две строки')
  await press(page, 'Сразу делать', '.composer')
  await press(page, 'В отдельной копии', '.composer')
  refuse = path => path === '/api/tasks' ? 'Папки больше нет' : undefined
  calls = []
  await press(page, 'Отправить', '.composer')
  await page.until(`document.getElementById('toast').textContent.includes('Папки больше нет')`)
  assert.equal(await text(), 'Длинная задача\nв две строки')
  refuse = () => {}
  await press(page, 'Отправить', '.composer')
  await page.until(`document.getElementById('task-text').value === ''`)
  assert.deepEqual(calls.at(-1)!.body, { crew: 'shop', prompt: 'Длинная задача\nв две строки', mode: 'solo', worktree: true })
  await page.until(`document.querySelectorAll('.queued li').length === 3`)
  await press(page, 'Убрать', '.queued')
  await press(page, 'Точно убрать?', '.queued')
  await page.until(`document.querySelectorAll('.queued li').length === 2`)
})

check('an outline is made of the chosen crews and has a name', 3, DESK, async (page, graph) => {
  await menuAt(page, 'shop')
  await press(page, 'Обвести с другими…', '.menu')
  await page.until(`document.getElementById('area-name')`)
  assert.ok(await page.run(`document.getElementById('area-shop').checked && !document.getElementById('area-bot').checked`))
  await page.run(`for (const id of ['bot', 'site']) document.getElementById('area-' + id).click(); document.getElementById('area-name').focus()`)
  await page.write('Всё')
  await page.key(...ENTER)
  await made(page, 1)
  assert.deepEqual(calls[0], { method: 'POST', path: '/api/areas', body: { name: 'Всё', crews: ['shop', 'bot', 'site'] } })
  await page.until(`document.getElementById('panel').hidden`)
  assert.equal(graph.areas!.length, 1)
})

const drag = async (page: Page, points: (readonly [number, number])[], modifiers = 0) => {
  const say = (type: string, [x, y]: readonly [number, number], buttons = 1) => page.say('Input.dispatchMouseEvent', { type: `mouse${type}`, x, y, button: 'left', buttons, clickCount: 1, modifiers })
  await say('Pressed', points[0]!)
  for (const point of points) await say('Moved', point)
  await say('Released', points.at(-1)!, 0)
}
const tool = (page: Page) => page.run<string>(`document.getElementById('outline').getAttribute('aria-pressed')`)

check('one outline with the tool: the bar says what is inside, names it, and the tool is put back', 3, DESK, async page => {
  await press(page, 'Выбрать')
  assert.deepEqual([await tool(page), await page.run(`document.getElementById('toast').textContent`)], ['true', 'Проведите вокруг нужных команд и ИИ'])
  const spots = await page.run<[number, number][]>(`[...document.querySelectorAll('[data-id^="shop/"], [data-id^="bot/"], [data-id^="site/"]')].map(node => { const { x, y, width, height } = node.getBoundingClientRect(); return [x + width / 2, y + height / 2] })`)
  const [xs, ys] = [0, 1].map(axis => spots.map(spot => spot[axis]!)), from = [Math.min(...xs!) - 45, Math.min(...ys!) - 45], to = [Math.max(...xs!) + 45, Math.max(...ys!) + 45]
  await drag(page, Array.from({ length: 12 }, (_, i) => [from[0]! + (to[0]! - from[0]!) * i / 11, from[1]! + (to[1]! - from[1]!) * i / 11] as const))
  await page.until(`!document.getElementById('picked').hidden`)
  assert.match(await page.run(`document.getElementById('picked').textContent`), /^3 командыДать задачу всемОбщее делоКоманды «Магазин мерча» и «Сайт студии» не связаны\. Сначала свяжите ихОбвести и назвать…Ещё×$/)
  assert.deepEqual([await tool(page), await page.run(`document.getElementById('toast').hidden`)], ['false', true])
  await press(page, 'Обвести и назвать…', '#picked')
  await page.until(`document.activeElement.id === 'area-name'`)
  assert.equal(await page.run(`getComputedStyle(document.getElementById('picked')).display`), 'none', 'the panel says it all already')
  // out of the field, out of the panel, and then the set is let go
  for (let i = 0; i < 3; i++) await page.key(...ESCAPE)
  await page.until(`document.getElementById('picked').hidden`)
})

check('a double click on the empty place marks it, and the new crew stands there', 3, DESK, async page => {
  const [x, y] = [120, 580]
  for (const clickCount of [1, 2]) for (const type of ['Pressed', 'Released']) await page.say('Input.dispatchMouseEvent', { type: `mouse${type}`, x, y, button: 'left', buttons: type === 'Pressed' ? 1 : 0, clickCount })
  await page.until(`document.activeElement.id === 'project-search' && document.querySelectorAll('.folders button').length > 3`)
  await page.write('mobile desk')
  await page.key(...ENTER)
  await page.until(`document.getElementById('project-name')?.value === 'shop-mobile'`)
  await page.run(`document.getElementById('project-go').click()`)
  await made(page, 1)
  assert.equal(calls[0]!.path, '/api/crews')
  await page.until(`document.querySelector('#panel h2').textContent === 'shop-mobile'`)
  await page.key(...ESCAPE)
  await page.until(`document.getElementById('graph').dataset.still && document.querySelectorAll('[data-id^="shop-mobile/"], [data-id^="new"]').length`)
  const middle = await page.run<number[]>(`{ const old = ['shop/', 'bot/', 'site/', 'resource:'], all = [...document.querySelectorAll('[data-id*="/"]')].filter(node => !old.some(id => node.dataset.id.startsWith(id))).map(node => node.getBoundingClientRect()); const mean = key => all.reduce((sum, box) => sum + box[key], 0) / all.length; [(mean('left') + mean('right')) / 2, (mean('top') + mean('bottom')) / 2] }`)
  assert.ok(Math.hypot(middle[0]! - x, middle[1]! - y) < 200, `${middle}`)
})

// The graph has changed by itself, as when somebody else works with baton.
const tell = () => { for (const stream of demo.world(`live=0&attention=0&sessions=0&n=3&turn=${turn}`).streams) stream.write('event: graph\ndata: {}\n\n') }

check('a menu closes with a word when its crew leaves the graph', 3, DESK, async (page, graph) => {
  await menuAt(page, 'shop')
  await press(page, 'Связать с…', '.menu')
  graph.crews = graph.crews.filter(({ id }) => id !== 'shop')
  graph.links = []
  tell()
  await page.until(`!document.querySelector('.menu') && document.getElementById('toast').textContent === 'Этой команды больше нет на графе'`)
  await menuAt(page, 'bot/lead')
  graph.crews.find(({ id }) => id === 'bot')!.members = []
  tell()
  await page.until(`!document.querySelector('.menu') && document.getElementById('toast').textContent === 'Этого агента в команде больше нет'`)
})

check('one crew is chosen whole by any of its people, and has a bar of its own', 3, DESK, async page => {
  const [x, y] = await middle(page, '[data-id="shop/lead"]')
  await drag(page, [[x, y]], 8)
  await page.until(`!document.getElementById('picked').hidden`)
  assert.match(await page.run(`document.getElementById('picked').textContent`), /^Магазин мерча.*Дать задачу.*Ещё×$/)
})

check('the buttons come before the graph for the Tab key, and only the keyboard draws a frame around it', 3, DESK, async page => {
  await page.key('Tab', 9)
  assert.equal(await focused(page), 'project')
  await menuAt(page, 'shop')
  await page.key(...ESCAPE)
  assert.equal(await page.run(`getComputedStyle(document.getElementById('graph')).boxShadow`), 'none')
})

check('an AI that was chosen and has left the graph is not dropped in silence', 3, DESK, async (page, graph) => {
  await spareOnes(page)
  const id = await page.run<string>(`document.querySelector('[data-id^="resource:model:"]').dataset.id`), ai = graph.spare.ais.find(ai => `resource:${ai.id}` === id)!
  await menuAt(page, id)
  await press(page, 'Новый проект с этим ИИ', '.menu')
  await page.until(`document.querySelectorAll('.folders button').length > 3`)
  graph.spare.ais = graph.spare.ais.filter(other => other !== ai)
  tell()
  await page.until(`!document.querySelector('[data-id="${id}"]')`)
  await press(page, 'calendar-widget', '#panel')
  await page.until(`document.getElementById('project-name')`)
  assert.ok((await panel(page)).includes(`Только ${ai.name}`))
  refuse = path => path === '/api/crews' ? `${ai.name} выключен` : undefined
  await press(page, 'Создать', '#panel')
  await page.until(`document.getElementById('toast').textContent === '${ai.name} выключен'`)
  assert.deepEqual(calls[0]!.body.only, [ai.id.replace('model:', '')], 'the service decides, and not the page')
})

check('a download is found again after a reload and can be called off', 3, DESK, async page => {
  await press(page, 'Новый проект', '#controls')
  await press(page, 'Ссылка на git', '#panel')
  await page.until(`document.activeElement.id === 'project-url' && document.querySelector('.choice .pick[aria-pressed=true]')`)
  await page.write('https://github.com/me/site-kit')
  await press(page, 'Скачать', '#panel')
  await page.until(`document.querySelector('.project progress')`)
  await page.run(`window.old = true; location.assign('/ui?live=0&attention=0&sessions=0&n=3&turn=${turn}#code')`)
  await page.until(`!window.old && document.querySelector('[data-id="shop"]')?.offsetWidth && document.getElementById('graph').dataset.still`)
  await press(page, 'Новый проект', '#controls')
  await page.until(`document.querySelector('.project progress')`)
  assert.match(await panel(page), /https:\/\/github.com\/me\/site-kit/)
  calls = []
  await press(page, 'Отменить', '#panel')
  await page.until(`!document.querySelector('.project progress') && document.getElementById('project-url')?.value === 'https://github.com/me/site-kit'`)
  assert.equal(calls[0]!.method, 'DELETE')
})

check('a click on a link opens its menu', 3, DESK, async (page, graph) => {
  const { id, from, to } = graph.links[0]!, spot = await middle(page, `[data-link="${id}"]`).catch(async () => middle(page, '[data-link]'))
  await page.press(...spot)
  await page.release(...spot)
  await page.until(`document.querySelector('.menu')`)
  assert.ok((await rows(page)).includes('Убрать связь'), `${from} ${to}`)
})

check('a past task opens with what was asked, what came of it and the files', 3, DESK, async page => {
  await menuAt(page, 'shop')
  await press(page, 'Последний итог', '.menu')
  await page.until(`document.querySelector('.result .paths')`)
  assert.match(await panel(page), /Починить оплату с телефона.*Готово.*Вы просили.*Что вышло.*Изменились файлы: 3.*discount\.ts.*Проверка проекта: прошла/s)
  await press(page, 'Магазин мерча', '.result')
  await press(page, 'Все задачи', '#panel')
  await page.until(`document.querySelectorAll('#panel details[open] .recent li').length > 3`)
  await press(page, 'Обновить фото товаров', '#panel details[open]')
  await page.until(`document.querySelector('.result h2')?.textContent === 'Обновить фото товаров'`)
})

check('another AI: at once for the part that runs, pinned to the role otherwise', 3, DESK, async (page, graph) => {
  const crew = graph.crews.find(({ id }) => id === 'shop')!
  const [busy, next] = ['working', 'next'].map(state => crew.members.find(member => member.state === state && member.role === 'builder')!.id)
  await menuAt(page, `shop/${busy}`)
  await press(page, 'Поставить другой ИИ', '.menu')
  await page.until(`document.querySelector('.menu-up')`)
  const [first] = (await rows(page)).filter(text => text !== 'Снять закрепление')
  await press(page, first!, '.menu')
  await made(page, 1)
  assert.match(calls[0]!.path, /\/switch$/)
  await menuAt(page, `shop/${next}`)
  await press(page, 'Поставить другой ИИ', '.menu')
  await page.until(`document.querySelector('.menu-up')`)
  await press(page, first!, '.menu')
  await made(page, 2)
  assert.deepEqual([calls[1]!.method, calls[1]!.path], ['PATCH', '/api/crews/shop'])
  const { agents } = calls[1]!.body.roles.builder
  assert.equal(agents[0], calls[0]!.body.agent)
  assert.ok(agents.length > 1 && new Set(agents).size === agents.length, 'the others stay behind it')
})

check('a crew leaves the graph, and foreign names in the menu stay text', 3, DESK, async (page, graph) => {
  const crew = graph.crews.find(({ id }) => id === 'site')!
  Object.assign(crew, { name: '<img src=x onerror=window.bad=1>', state: 'idle', inbox: [], queued: 0, task: undefined })
  for (const stream of demo.world(`live=0&attention=0&sessions=0&n=3&turn=${turn}`).streams) stream.write('event: graph\ndata: {}\n\n')
  await new Promise(done => setTimeout(done, 500))
  await menuAt(page, 'site')
  assert.equal(await page.run(`document.querySelector('.menu-title').textContent`), crew.name)
  await press(page, 'Убрать команду с графа', '.menu')
  await press(page, 'Точно убрать?', '.menu')
  await page.until(`!document.querySelector('[data-id="site"]')`)
  assert.deepEqual(calls.map(({ method, path }) => `${method} ${path}`), ['DELETE /api/crews/site'])
  assert.equal(await page.run(`window.bad`), undefined)
})
