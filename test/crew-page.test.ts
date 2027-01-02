import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { Graph } from '../src/types.ts'
import { serve } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// Several agents at once and the roles that the owner makes, in a real browser. The service is the one of web/demo.ts.

let calls: { method: string, path: string, body: any }[] = []
let demo: ReturnType<typeof serve>
let chrome: Awaited<ReturnType<typeof openChrome>>
before(async () => {
  if (!hasChrome) return
  demo = serve(0, (method, path, body) => { calls.push({ method, path, body }) })
  await once(demo.server, 'listening')
  chrome = await openChrome()
})
after(async () => {
  if (!hasChrome) return
  await chrome.close()
  demo.server.closeAllConnections()
  demo.server.close()
})

type World = ReturnType<ReturnType<typeof serve>['world']>
const [DESK, PHONE] = [[1440, 900], [375, 812]] as const
let turn = 0
function check(name: string, query: string, [width, height]: readonly [number, number], body: (page: Page, world: World, again: () => Promise<void>) => Promise<void>, theme = 'dark'): void {
  test(name, { skip: !hasChrome && 'needs Google Chrome', timeout: 90_000 }, async () => {
    const key = `live=0&n=1&${query}&turn=${++turn}`, world = demo.world(key)
    const page = await chrome.open('about:blank', width, height)
    await page.say('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: theme }] })
    await page.say('Page.enable')
    await page.say('Page.addScriptToEvaluateOnNewDocument', { source: `window.wrongs = []
      const said = console.error; console.error = (...all) => { wrongs.push(all.join(' ')); said(...all) }
      addEventListener('error', event => wrongs.push(event.message)); addEventListener('unhandledrejection', event => wrongs.push(String(event.reason)))` })
    // The page forgets what stood in its address, so a reload has to say it again.
    const open = async () => {
      await page.run('window.old = true')
      await page.say('Page.navigate', { url: `http://127.0.0.1:${(demo.server.address() as AddressInfo).port}/ui?${key}#code` })
      await page.until('!window.old')
      await ready(page)
    }
    try {
      await open()
      while (!world.streams.size) await pause(10)
      calls = []
      await body(page, world, open)
      assert.deepEqual(await page.run('wrongs'), [], 'nothing has gone wrong unseen')
    } finally {
      await page.close()
      while (world.streams.size) await pause(10)
    }
  })
}
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))
const ready = (page: Page) => page.until(`document.getElementById('graph').dataset.still && document.querySelector('[data-id]')?.offsetWidth`)
const by = (id: string) => `document.getElementById(${JSON.stringify(id)})`
const press = async (page: Page, id: string) => { await page.until(by(id)); await page.run(`${by(id)}.click()`) }
const circle = (page: Page, id: string) => page.run(`document.querySelector('[data-id="${id}"]').click()`)
const unfold = async (page: Page, ...names: string[]) => { for (const name of names) { await page.until(by(`fold-${name}`)); await page.run(`{ const node = ${by(`fold-${name}`)}; if (!node.parentElement.open) node.click() }`) } }
const type = async (page: Page, id: string, text: string) => { await page.until(by(id)); await page.run(`{ const field = ${by(id)}; field.focus(); field.value = ${JSON.stringify(text)}; field.dispatchEvent(new Event('input')) }`) }
const panel = (page: Page) => page.run<string>(`document.getElementById('panel').textContent`)
const title = (page: Page) => page.run<string>(`document.querySelector('#panel h2').textContent`)
const made = async (count: number) => { const end = Date.now() + 5000; while (calls.length < count && Date.now() < end) await pause(20); return calls }
const fresh = ({ streams, graph }: World) => { graph.at++; for (const stream of streams) stream.write('event: task\ndata: {}\n\n'); return graph.at }
const seen = (page: Page, at: number) => page.until(`document.getElementById('graph').dataset.at === '${at}'`)
const menu = async (page: Page, id: string) => {
  await page.run(`{ const node = document.querySelector('[data-id="${id}"]'), { x, y, width, height } = node.getBoundingClientRect(); node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x + width / 2, clientY: y + height / 2 })) }`)
  await page.until(`document.querySelector('.menu')`)
}
const row = (text: string) => `[...document.querySelectorAll('.menu-item')].find(node => node.querySelector('.menu-text').textContent === ${JSON.stringify(text)})`
const pick = async (page: Page, text: string) => { await page.until(row(text)); await page.run(`${row(text)}.click()`) }
const stepOf = (graph: Graph, name: string) => graph.crews[0]!.members.find(({ title }) => title === name)!.task!
const [ENTER, TAB] = [['Enter', 13, '\r'], ['Tab', 9]] as [string, number, string?][]

check('how many messages a task may send is set for a crew and for all, and what a crew has not set comes from there', '', DESK, async page => {
  await circle(page, 'shop')
  await unfold(page, 'work', 'limits')
  await page.until(by('set-messages'))
  const value = `${by('set-messages')}.value ?? ${by('set-messages')}.textContent`
  assert.equal(await page.run(value), '5')
  await page.run(`document.getElementById('settings').click()`)
  await unfold(page, 'limits')
  await press(page, 'set-messages-more')
  assert.deepEqual((await made(1))[0], { method: 'PATCH', path: '/api/settings', body: { limits: { messages: 6 } } })
  await circle(page, 'shop')
  await unfold(page, 'work', 'limits')
  await page.until(`(${value}) === '6'`)
  await press(page, 'set-messages-less')
  assert.deepEqual((await made(2))[1], { method: 'PATCH', path: '/api/crews/shop', body: { limits: { messages: 5 } } })
})

// ---------- how many at once ----------

check('how many work at once is set for a crew and for all, and a ceiling lower than that is said with the way to it', 'together=1&attention=0', DESK, async page => {
  await circle(page, 'shop')
  await unfold(page, 'work', 'limits')
  await page.until(by('set-parallel'))
  assert.equal(await page.run(`document.querySelector('.settings details details .count label').textContent`), 'Сколько агентов работают одновременно', 'the first of the limits')
  assert.ok(!await page.run(by('set-parallel-all')), 'three of three: nothing to say')
  for (let i = 0; i < 2; i++) await press(page, 'set-parallel-more')
  assert.deepEqual((await made(1))[0], { method: 'PATCH', path: '/api/crews/shop', body: { limits: { parallel: 5 } } })
  await page.until(by('set-parallel-all'))
  assert.match(await panel(page), /Всего у RunMarshal сейчас не больше 3Изменить/)
  assert.match(await page.run(`document.querySelector('.settings > p').textContent`), /Одновременно работают до 5\./)
  await press(page, 'set-parallel-all')
  await page.until(`document.activeElement.id === 'set-maxParallel'`)
  assert.equal(await title(page), 'Настройки')
  assert.equal(await page.run(`document.querySelector('label[for=set-maxParallel]').textContent`), 'Сколько агентов работают сразу во всех командах')
  await press(page, 'set-maxParallel-more')
  assert.deepEqual((await made(2))[1]!.body, { maxParallel: 4 })
  await unfold(page, 'limits')
  await press(page, 'set-parallel-less')
  assert.deepEqual([(await made(3))[2]!.path, calls[2]!.body], ['/api/settings', { limits: { parallel: 2 } }])
})

// ---------- a new role ----------

check('a name and one sentence are enough: the circle is there at once, and his settings are open', 'together=1&attention=0', DESK, async (page, { graph }) => {
  await circle(page, 'shop')
  await press(page, 'add-role')
  await page.until(`document.activeElement.id === 'new-role-title'`)
  await page.write('Переводчик')
  await page.key(...ENTER)
  assert.equal(await page.run('document.activeElement.id'), 'new-role-duty', 'the next field, not a role without a word about it')
  await page.write('Переводит страницы на английский')
  await press(page, 'new-role-add')
  assert.deepEqual((await made(1))[0], { method: 'POST', path: '/api/crews/shop/roles', body: { title: 'Переводчик', duty: 'Переводит страницы на английский' } })
  const own = () => graph.crews[0]!.members.find(({ title }) => title === 'Переводчик')?.own
  await page.until(`[...document.querySelectorAll('#graph [data-id]')].some(node => node.dataset.id === 'shop/role:${own()}')`)
  assert.equal(await page.run('document.activeElement.id'), `fold-${own()}`)
  assert.equal(await page.run(`${by(`set-${own()}-title`)}.value`), 'Переводчик')
  assert.deepEqual(await page.run(`['looks', 'after'].map(what => document.querySelector('#set-${own()}-' + what + '-0').ariaPressed)`), ['true', 'true'], 'changes files, when the lead calls')
  await unfold(page, 'role-new')
  assert.equal(await page.run(`${by('new-role-title')}.value`), '', 'ready for the next one')
})

check('from the menu of the crew, by an example; a refusal stands at the fields and loses nothing', 'together=1&attention=0', PHONE, async (page, { graph }) => {
  await menu(page, 'shop')
  await pick(page, 'Добавить роль…')
  await press(page, 'new-role-as-Безопасность')
  await press(page, 'new-role-as-Тестировщик')
  assert.deepEqual(await page.run(`[${by('new-role-title')}.value, /обычный пользователь/.test(${by('new-role-duty')}.value), ${by('new-role-looks-1')}.ariaPressed, ${by('new-role-after-1')}.ariaPressed]`), ['Тестировщик', true, 'true', 'true'])
  await type(page, 'new-role-duty', 'Мои слова')
  await press(page, 'new-role-as-Тестировщик')
  assert.equal(await page.run(`${by('new-role-duty')}.value`), 'Мои слова', 'an example does not take his words away')
  await press(page, 'new-role-add')
  await page.until(`!document.querySelector('.wrong').hidden`)
  assert.match(await page.run(`document.querySelector('.wrong').textContent`), /Роль «Тестировщик» в этой команде уже есть/)
  assert.deepEqual(await page.run(`[${by('new-role-title')}.value, ${by('new-role-duty')}.value]`), ['Тестировщик', 'Мои слова'])
  assert.equal(await page.run(`document.getElementById('panel').scrollWidth > document.getElementById('panel').clientWidth`), false)
  await type(page, 'new-role-title', 'Второй тестировщик')
  await press(page, 'new-role-add')
  await page.until(`document.querySelectorAll('#graph [data-id^="shop/role:"]').length === 4`)
  assert.deepEqual(calls.at(-1)!.body, { title: 'Второй тестировщик', duty: 'Мои слова', looks: true, after: true })
  assert.equal(graph.crews[0]!.members.at(-2)!.title, 'Второй тестировщик', 'beside the reviewer')
})

// ---------- his settings ----------

check('everything about a role is changed and is there after a reload, one press does not remove it, two do', 'together=1&attention=0', DESK, async (page, { graph }, again) => {
  await circle(page, 'shop/role:lawyer')
  await page.until(by('fold-role'))
  assert.match(await panel(page), /Только смотрит\. Ждёт, когда его позовёт ведущий\./)
  assert.doesNotMatch(await panel(page), /Постоянное дело/)
  await unfold(page, 'role')
  let done = 0
  const save = async (field: string, text: string) => { await type(page, `set-lawyer-${field}`, text); await press(page, `set-lawyer-${field}-save`); return (await made(++done)).at(-1)!.body.roles.lawyer }
  assert.deepEqual(await save('title', 'Адвокат'), { title: 'Адвокат' })
  await page.until(`document.querySelector('#panel h2').textContent === 'Адвокат'`)
  assert.deepEqual(await save('duty', 'Читает договоры'), { duty: 'Читает договоры' })
  assert.deepEqual(await save('prompt', 'Коротко'), { prompt: 'Коротко' })
  await press(page, 'set-lawyer-looks-0')
  assert.deepEqual((await made(++done)).at(-1)!.body, { roles: { lawyer: { looks: null } } })
  await press(page, 'set-lawyer-after-1')
  assert.deepEqual((await made(++done)).at(-1)!.body, { roles: { lawyer: { after: true } } })
  await page.until(`document.getElementById('panel').textContent.includes('Меняет файлы. Придёт, когда работа будет готова.')`)
  await press(page, 'set-lawyer-codex-выше')
  assert.deepEqual((await made(++done)).at(-1)!.body, { roles: { lawyer: { agents: ['codex', 'opus', 'kimi'] } } })
  await unfold(page, 'skills-lawyer')
  await press(page, 'set-skill-lawyer-voice')
  await press(page, 'set-skill-lawyer-voice-plain')
  await page.until(`${by('set-skill-lawyer-voice')}.checked`)
  assert.deepEqual(calls.at(-1), { method: 'PUT', path: '/api/crews/shop/skills', body: { role: 'lawyer', skills: ['voice'] } })

  await again()
  await circle(page, 'shop')
  await unfold(page, 'work', 'skills')
  await page.until(by('set-skill-crew-voice'))
  assert.match(await page.run(`${by('set-skill-crew-voice')}.closest('.skill').textContent`), /Есть у роли: Адвокат/, 'by his name, not by a key')
  await unfold(page, 'roles', 'lawyer')
  await page.until(by('set-lawyer-prompt'))
  assert.deepEqual(await page.run(`['title', 'duty', 'prompt'].map(field => document.getElementById('set-lawyer-' + field).value)`), ['Адвокат', 'Читает договоры', 'Коротко'])
  assert.deepEqual(await page.run(`['looks-0', 'after-1'].map(field => document.getElementById('set-lawyer-' + field).ariaPressed)`), ['true', 'true'])
  assert.match(await page.run(`document.querySelector('.settings .queue b').textContent`), /Codex/)

  calls = []
  await press(page, 'set-lawyer-drop')
  await pause(200)
  assert.deepEqual([calls, await page.run(`${by('set-lawyer-drop')}.textContent`)], [[], 'Точно убрать?'])
  await press(page, 'set-lawyer-drop')
  assert.deepEqual((await made(1))[0]!.body, { roles: { lawyer: null } })
  await page.until(`!document.querySelector('[data-id="shop/role:lawyer"]') && !${by('fold-lawyer')}`)
  assert.ok(!graph.crews[0]!.members.some(({ own }) => own === 'lawyer'))
  await unfold(page, 'painter')
  await press(page, 'set-painter-drop')
  assert.match(await page.run(`${by('set-painter-drop')}.textContent`), /Он закончит начатое/, 'he is at work now')
})

check('a role removed from its own circle leaves the panel of the crew, not of another agent', 'together=1&attention=0', DESK, async page => {
  await circle(page, 'shop/role:lawyer')
  await page.until(by('fold-role'))
  await menu(page, 'shop/role:lawyer')
  await pick(page, 'Убрать роль')
  assert.deepEqual(calls, [])
  await page.run(`document.querySelector('.menu-item.sure').click()`)
  assert.deepEqual((await made(1))[0], { method: 'PATCH', path: '/api/crews/shop', body: { roles: { lawyer: null } } })
  await page.until(`document.querySelector('#panel h2').textContent === 'Магазин мерча'`)
})

// ---------- his AIs ----------

check('an AI chosen for the circle of a role goes to that role, and the crew of a chosen few lets everybody go at once', 'together=1&attention=0', DESK, async (page, { settings }) => {
  await menu(page, 'shop/role:lawyer')
  await pick(page, 'Поставить другой ИИ')
  await pick(page, 'Codex')
  assert.deepEqual((await made(1))[0]!.body, { roles: { lawyer: { agents: ['codex', 'opus', 'kimi'] } } })
  assert.equal(settings('shop').roles.builder.own.agents, undefined, 'nothing changes at the builder')

  const few = { agents: ['codex', 'kimi'] }
  settings('shop', { roles: { lead: few, builder: few, reviewer: few, painter: few, lawyer: few, tester: few } })
  await circle(page, 'shop/role:painter')
  await page.until(by('fold-role'))
  assert.match(await panel(page), /Codex, потом Kimi.*Других ИИ в этот проект не берут/)
  await circle(page, 'shop')
  await unfold(page, 'choice')
  await page.until(by('set-few-free'))
  assert.match(await panel(page), /Здесь работают только: Codex, Kimi/)
  await press(page, 'set-few-free')
  const nobody = { agents: null }
  assert.deepEqual((await made(2))[1]!.body, { roles: { lead: nobody, builder: nobody, reviewer: nobody, painter: nobody, lawyer: nobody, tester: nobody } })
  await page.until(`!${by('set-few-free')}`)
})

check('an AI dropped on the circle of a role is his, dropped on the crew it is asked whose', 'together=1&attention=0', DESK, async (page, { settings }, again) => {
  await page.run(`localStorage.setItem('baton-spare', 'yes')`)
  await again()
  await page.until(`document.querySelector('[data-id="resource:model:cloptima/glm-5.2"]')?.offsetWidth`)
  const place = (id: string) => page.run<[number, number]>(`(({ x, y, width, height }) => [x + width / 2, y + height / 2])(document.querySelector('[data-id="${id}"]').getBoundingClientRect())`)
  const drag = async (ai: string, to: string) => {
    await page.until(`document.querySelector('[data-id="${ai}"]')?.offsetWidth`)
    const [x, y] = await place(ai)
    await page.press(x, y)
    // The circle may move away from the hand.
    for (const part of [0.1, 0.4, 0.7, 1, 1, 1]) { const [a, b] = await place(to); await page.moveTo(x + (a - x) * part, y + (b - y) * part) }
    await page.release(...await place(to))
  }
  await drag('resource:model:cloptima/glm-5.2', 'shop/role:lawyer')
  assert.deepEqual(Object.keys((await made(1))[0]!.body.roles), ['lawyer'])
  await page.until(`document.getElementById('toast').textContent.startsWith('Юрист в команде «Магазин мерча» теперь GLM 5.2')`)
  assert.equal(settings('shop').roles.builder.own.agents, undefined, 'nothing changes at the builder')
  await drag('resource:agent:opus', 'shop')
  await page.until(`document.querySelector('.menu')`)
  assert.ok(await page.run(`['Роль «Художник»', 'Роль «Юрист»', 'Роль «Тестировщик»'].every(text => [...document.querySelectorAll('.menu-text')].some(node => node.textContent === text))`))
  await pick(page, 'Роль «Тестировщик»')
  assert.deepEqual(Object.keys((await made(2))[1]!.body.roles), ['tester'])
})

// ---------- several at work ----------

check('what is said to one of three and another AI for him name his step, what is said to the crew names the task', 'together=1&attention=0', DESK, async (page, { graph }) => {
  const step = stepOf(graph, 'Мастер корзины'), id = graph.crews[0]!.members.find(({ task }) => task === step)!.id
  await circle(page, `shop/${id}`)
  await page.until(`document.getElementById('say-box').dataset.crew === 'shop' && document.getElementById('say-box').dataset.member === ${JSON.stringify(id)}`)
  assert.equal(await page.run(`document.querySelectorAll('#panel #say, #panel .say').length`), 0, 'the old field is not in the panel')
  assert.equal(await page.run(`document.getElementById('say-where').textContent`), 'Услышит только Мастер корзины')
  await type(page, 'say', 'Не трогай чек')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${step}/say`, body: { text: 'Не трогай чек' } })
  await page.until(`document.getElementById('say').value === ''`)
  await page.run(`[...document.querySelectorAll('#panel summary')].find(node => node.textContent === 'Передать другому агенту').click(); document.querySelector('#panel .choice .pick').click()`)
  assert.equal((await made(2))[1]!.path, `/api/tasks/${step}/switch`)
  await menu(page, `shop/${id}`)
  await pick(page, 'Поставить другой ИИ')
  await pick(page, 'Codex')
  assert.deepEqual((await made(3))[2], { method: 'POST', path: `/api/tasks/${step}/switch`, body: { agent: 'codex' } })
  await circle(page, 'shop')
  await page.until(`document.getElementById('say-box').dataset.member === '' && document.getElementById('say-where').textContent === 'Услышат все, кто работает'`)
  await menu(page, 'shop/role:painter')
  await pick(page, 'Написать ему')
  await page.until(`document.activeElement.id === 'say'`)
  assert.equal(await title(page), 'Художник')
  assert.deepEqual(await page.run(`[document.getElementById('say-box').dataset.crew, document.getElementById('say-box').dataset.member, document.getElementById('say-where').textContent, document.getElementById('say').placeholder]`),
    ['shop', 'role:painter', 'Услышит только Художник', 'Написать: Художник'])
})

check('whoever waits names whom he waits for, and the names lead to them', 'together=2&attention=0', DESK, async (page, { graph }) => {
  const of = (name: string) => graph.crews[0]!.members.find(({ title }) => title === name)!.id
  await circle(page, `shop/${of('Мастер писем')}`)
  await page.until(`document.querySelector('.held')`)
  assert.equal(await page.run(`document.querySelector('.held').textContent`), 'Ждёт: Мастер скидок, Мастер корзины')
  await page.run(`document.querySelectorAll('.held button')[1].click()`)
  assert.equal(await title(page), 'Мастер корзины')
  await circle(page, `shop/${of('Мастер чеков')}`)
  assert.match(await panel(page), /Ждёт свободного места/)
  await circle(page, 'shop')
  assert.match(await panel(page), /Мастер писемЖдёт: Мастер скидок, Мастер корзины/)
})

check('a part that has stopped is opened from the request, answered alone, and the others go on', 'together=2', PHONE, async (page, { graph }) => {
  const step = stepOf(graph, 'Мастер скидок')
  await page.run(`document.querySelector('#attention .about').click()`)
  assert.equal(await title(page), 'Мастер скидок')
  await page.run(`document.querySelector('#panel .close').click(); document.querySelector('#attention .main').click()`)
  await page.until(`document.activeElement.id === 'say'`)
  assert.equal(await page.run(`document.querySelectorAll('#panel #say, #panel .say').length`), 0, 'the old field is gone')
  assert.equal(await page.run(`document.getElementById('say-where').textContent`), 'Услышит только Мастер скидок')
  await page.write('Не складывать')
  await page.run(`document.getElementById('say-send').click()`)
  assert.deepEqual((await made(1))[0], { method: 'POST', path: `/api/tasks/${step}/say`, body: { text: 'Не складывать' } })
  await page.until(`document.getElementById('attention').hidden && document.querySelector('#panel .chip').dataset.state === 'working'`)
  await page.until(`document.getElementById('say').value === ''`)
  await circle(page, 'shop')
  assert.doesNotMatch(await panel(page), /Ваш ответ/, 'the crew itself was not asked')
})

// ---------- the course ----------

for (const [size, where] of [[DESK, 'a wide window'], [PHONE, 'a phone']] as const) for (const query of ['', '&steps=20']) {
  check(`parts that go together stand under one bracket, and all that go on now are seen: ${where}${query}`, `together=1&attention=0${query}`, size, async (page, { graph }) => {
    const now = graph.crews[0]!.task!.course!.now!
    assert.match(await page.run(`document.querySelector('.route-head .where').textContent`), /Работают трое, идёт/)
    assert.deepEqual(await page.run(`[...document.querySelectorAll('.stop[aria-current]')].map(node => Number(node.ariaLabel.match(/\\d+/)[0]))`), now)
    assert.ok(await page.run(`[...document.querySelectorAll('.stop[aria-current]')].every(node => { const { left, right } = node.getBoundingClientRect(), route = document.querySelector('.route').getBoundingClientRect(); return node.offsetWidth && left >= route.left && right <= route.right })`))
    assert.ok(await page.run(`[...document.querySelectorAll('.stop[aria-current]')].every(node => node.closest('.beside'))`))
    assert.ok(await page.run(`document.querySelectorAll('.beside.first').length === document.querySelectorAll('.beside.last').length`))
    if (!query) assert.equal(await page.run(`document.querySelector('.stop[aria-current]').ariaLabel`), 'Шаг 2 из 8. Скидки. Идёт 7 мин. Одновременно с шагами 3, 4')
    if (size === PHONE) assert.match(await page.run(`document.querySelector('.route .now').textContent`), /^Работают трое: Мастер скидок, Мастер корзины, Художник/)
    assert.equal(await page.run('document.documentElement.scrollWidth'), size[0], 'nothing sticks out')
    await press(page, 'route-head')
    assert.match(await panel(page), /готово, работают трое, идёт/)
    assert.equal(await page.run(`[...document.querySelectorAll('.order .beside')].length >= 3 && document.querySelector('.order .at-once').textContent`), 'Одновременно')
  }, query ? 'light' : 'dark')
}

check('the bracket is there after the work too, and a task in a row has none', 'together=1&attention=0', DESK, async (page, world) => {
  const { course } = world.graph.crews[0]!.task!
  for (const stop of course!.stops) if (stop.kind === 'build') stop.state = 'done'
  delete course!.now
  await seen(page, fresh(world))
  await page.until(`!document.querySelector('.stop[aria-current] ~ *') && document.querySelectorAll('.beside').length === 3`)
  for (const stop of course!.stops) delete stop.after
  await seen(page, fresh(world))
  await page.until(`!document.querySelector('.fan, .beside, .at-once')`)
})

// ---------- without a mouse, and beside an older service ----------

check('from the keyboard: the form is filled in and sent, and the focus stays while the graph is drawn anew', 'together=1&attention=0', DESK, async (page, world) => {
  await circle(page, 'shop')
  await page.until(by('add-role'))
  await page.run(`${by('add-role')}.focus()`)
  await seen(page, fresh(world))
  assert.equal(await page.run('document.activeElement.id'), 'add-role')
  await page.key(...ENTER)
  await page.until(`document.activeElement.id === 'new-role-title'`)
  await page.write('Повар')
  await seen(page, fresh(world))
  assert.deepEqual(await page.run('[document.activeElement.id, document.activeElement.value]'), ['new-role-title', 'Повар'])
  const until = async (id: string) => { for (let i = 0; i < 12 && await page.run('document.activeElement.id') !== id; i++) await page.key(...TAB); assert.equal(await page.run('document.activeElement.id'), id) }
  await until('new-role-duty')
  await page.write('Готовит')
  await until('new-role-looks-1')
  await page.key(...ENTER)
  await page.until(`${by('new-role-looks-1')}.ariaPressed === 'true' && document.activeElement.id === 'new-role-looks-1'`)
  await until('new-role-add')
  await page.key(...ENTER)
  assert.deepEqual((await made(1))[0]!.body, { title: 'Повар', duty: 'Готовит', looks: true })
  await page.until(`/^fold-r/.test(document.activeElement.id)`)
  assert.deepEqual(await page.run(`[...document.querySelectorAll('#panel :is(input, textarea)')].filter(node => node.offsetWidth && !node.labels.length && !node.ariaLabel).map(node => node.id)`), [], 'every field has a name')
})

for (const theme of ['light', 'dark']) {
  check(`a service that knows nothing of it leaves the page whole, ${theme}`, 'old=1&attention=0', DESK, async page => {
    await circle(page, 'shop')
    await unfold(page, 'roles', 'work', 'limits')
    await page.until(by('set-steps'))
    assert.ok(!await page.run(by('set-parallel')))
    await circle(page, 'shop/lead')
    await page.until(by('fold-role'))
    await press(page, 'settings')
    await page.until(by('set-maxParallel'))
  }, theme)

  check(`with several at once nothing moves for who does not want it, and everything can be read, ${theme}`, 'together=2', DESK, async page => {
    await circle(page, 'shop')
    await press(page, 'add-role')
    await page.until(by('new-role-add'))
    assert.deepEqual(await page.run(`document.getAnimations().filter(({ playState }) => playState === 'running').length`), 0)
    assert.deepEqual(await page.run(`(() => {
      const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      const light = color => { paint.fillStyle = '#000'; paint.fillRect(0, 0, 1, 1); paint.fillStyle = color; paint.fillRect(0, 0, 1, 1)
        return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0) }
      const plate = getComputedStyle(document.querySelector('.route')).backgroundColor
      return [...document.querySelectorAll('.at-once, .route small, #panel .settings :is(.label, label, .small)')].filter(node => node.offsetWidth && node.textContent.trim()).filter(node => {
        const [a, b] = [light(getComputedStyle(node).color), light(plate)].sort((x, y) => y - x)
        return (a + .05) / (b + .05) < 4.5
      }).map(node => node.textContent)
    })()`), [])
  }, theme)
}
