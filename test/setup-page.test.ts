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
const ready = (page: Page) => page.until(`document.querySelector('.graph')?.dataset.still && document.querySelector('.crew')`)
const by = (id: string) => `document.getElementById(${JSON.stringify(id)})`
const press = async (page: Page, id: string) => { await page.until(by(id)); await page.run(`${by(id)}.click()`) }
const setup = async (page: Page) => {
  await page.until(`(() => { const found = [...document.querySelectorAll('.crew')].find(node => node.textContent === 'Магазин мерча'); found?.click(); return found })()`)
  await page.until(`(() => { const found = [...document.querySelectorAll('#drawer button')].find(node => node.textContent === 'Настройки команды'); found?.click(); return found })()`)
  await page.until(by('fold-work'))
}
const unfold = async (page: Page, ...names: string[]) => { for (const name of names) { await page.until(by(`fold-${name}`)); await page.run(`{ const node = ${by(`fold-${name}`)}; if (!node.parentElement.open) node.click() }`) } }
const type = async (page: Page, id: string, text: string) => { await page.until(by(id)); await page.run(`{ const field = ${by(id)}; field.focus(); field.value = ${JSON.stringify(text)}; field.dispatchEvent(new Event('input')) }`) }
const panel = (page: Page) => page.run<string>(`document.getElementById('drawer').textContent`)
const title = (page: Page) => page.run<string>(`document.querySelector('#drawer h2').textContent`)
const made = async (count: number) => { const end = Date.now() + 5000; while (calls.length < count && Date.now() < end) await pause(20); return calls }

check('how many messages a task may send is set for a crew and for all, and what a crew has not set comes from there', '', DESK, async page => {
  await setup(page)
  await unfold(page, 'work', 'limits')
  await page.until(by('set-messages'))
  const value = `${by('set-messages')}.value ?? ${by('set-messages')}.textContent`
  assert.equal(await page.run(value), '5')
  await page.run(`location.hash = 'crews'`)
  await unfold(page, 'limits')
  await press(page, 'set-messages-more')
  assert.deepEqual((await made(1))[0], { method: 'PATCH', path: '/api/settings', body: { limits: { messages: 6 } } })
  await setup(page)
  await unfold(page, 'work', 'limits')
  await page.until(`(${value}) === '6'`)
  await press(page, 'set-messages-less')
  assert.deepEqual((await made(2))[1], { method: 'PATCH', path: '/api/crews/shop', body: { limits: { messages: 5 } } })
})

check('how many work at once is set for a crew and for all, and a ceiling lower than that is said with the way to it', 'together=1&attention=0', DESK, async page => {
  await setup(page)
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
  assert.equal(await page.run('location.hash'), '#crews')
  assert.equal(await page.run(`document.querySelector('label[for=set-maxParallel]').textContent`), 'Сколько агентов работают сразу во всех командах')
  await press(page, 'set-maxParallel-more')
  assert.deepEqual((await made(2))[1]!.body, { maxParallel: 4 })
  await unfold(page, 'limits')
  await press(page, 'set-parallel-less')
  assert.deepEqual([(await made(3))[2]!.path, calls[2]!.body], ['/api/settings', { limits: { parallel: 2 } }])
})

check('everything about a role is changed and is there after a reload, one press does not remove it, two do', 'together=1&attention=0', DESK, async (page, { graph }, again) => {
  await setup(page)
  await unfold(page, 'roles', 'lawyer')
  let done = 0
  const save = async (field: string, text: string) => { await type(page, `set-lawyer-${field}`, text); await press(page, `set-lawyer-${field}-save`); return (await made(++done)).at(-1)!.body.roles.lawyer }
  assert.deepEqual(await save('title', 'Адвокат'), { title: 'Адвокат' })
  await page.until(`${by('fold-lawyer')}.textContent === 'Адвокат'`)
  assert.deepEqual(await save('duty', 'Читает договоры'), { duty: 'Читает договоры' })
  assert.deepEqual(await save('prompt', 'Коротко'), { prompt: 'Коротко' })
  await press(page, 'set-lawyer-looks-0')
  assert.deepEqual((await made(++done)).at(-1)!.body, { roles: { lawyer: { looks: null } } })
  await press(page, 'set-lawyer-after-1')
  assert.deepEqual((await made(++done)).at(-1)!.body, { roles: { lawyer: { after: true } } })
  await press(page, 'set-lawyer-codex-выше')
  assert.deepEqual((await made(++done)).at(-1)!.body, { roles: { lawyer: { agents: ['codex', 'opus', 'kimi'] } } })
  await unfold(page, 'skills-lawyer')
  await press(page, 'set-skill-lawyer-voice')
  await press(page, 'set-skill-lawyer-voice-plain')
  await page.until(`${by('set-skill-lawyer-voice')}.checked`)
  assert.deepEqual(calls.at(-1), { method: 'PUT', path: '/api/crews/shop/skills', body: { role: 'lawyer', skills: ['voice'] } })

  await again()
  await setup(page)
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
  await page.until(`!${by('fold-lawyer')}`)
  assert.ok(!graph.crews[0]!.members.some(({ own }) => own === 'lawyer'))
  await unfold(page, 'painter')
  await press(page, 'set-painter-drop')
  assert.match(await page.run(`${by('set-painter-drop')}.textContent`), /Он закончит начатое/, 'he is at work now')
})


const open = async (query: string, width = 1440) => {
  const page = await chrome.open(`http://127.0.0.1:${(demo.server.address() as AddressInfo).port}/ui?live=0&${query}&turn=${++turn}#code`, width, 900)
  await ready(page)
  return page
}

test('one page at both addresses: the map, the marshal and the settings, and nothing leads away from it', { skip: !hasChrome, timeout: 60_000 }, async () => {
  const page = await open('rail')
  const rail = () => page.run<string[]>(`[...document.querySelectorAll('.item span')].map(node => node.textContent)`)
  assert.deepEqual((await rail()).filter(name => !['Ждут вас', 'Тикеты до прода'].includes(name)), ['Карта', 'Маршал', 'Настройки'])
  await page.run(`window.same = true; 0`)
  for (const [view, word] of [['look', 'Тема'], ['crews', 'Как работают команды'], ['flows', 'Тикет'], ['time', 'Расписание'], ['keys', 'Ключи'], ['memory', 'Память'], ['skills', 'Навыки']]) {
    await page.run(`document.querySelector('.sections a[href="#${view}"], .item:last-child').click()`)
    await page.run(`document.querySelector('.sections a[href="#${view}"]')?.click()`)
    await page.until(`location.hash === '#${view}' && document.querySelector('#main').innerText.includes('${word}')`)
  }
  assert.equal(await page.run('window.same'), true, 'the page was never left')
  await page.close()
})

test('a finished work is looked at and accepted on the same page', { skip: !hasChrome, timeout: 60_000 }, async () => {
  for (const query of ['n=8', 'goal=accept']) {
  const page = await open(query)
  await page.run(`location.hash = 'you'`)
  await page.until(`(() => { const found = [...document.querySelectorAll('button')].find(node => node.textContent === 'Посмотреть и принять'); found?.click(); return found })()`)
  await page.until(`document.querySelector('#drawer .acceptance .files-block')`)
  calls = []
  await page.until(`(() => { const found = [...document.querySelectorAll('#drawer .decision button')].find(node => /^Принять/.test(node.textContent)); found?.click(); return found })()`)
  assert.match((await made(1))[0]!.path, /\/accept$/)
  await page.close()
  }
})

test('when there is nobody to answer, the marshal says how to get somebody and looks again', { skip: !hasChrome, timeout: 30_000 }, async () => {
  const page = await chrome.open('about:blank', 1200, 800)
  // The service of somebody who has just begun: no AI, no words, no tickets.
  await page.say('Page.enable')
  await page.say('Page.addScriptToEvaluateOnNewDocument', { source: `window.asked = []; const real = fetch; window.fetch = async (to, options) => {
    if (String(to).endsWith('/api/workers')) { asked.push(options.method); return new Response(JSON.stringify({ agents: asked.length - 1 }), { headers: { 'content-type': 'application/json' } }) }
    const answer = await real(to, options)
    if (!String(to).includes('/api/office')) return answer
    return new Response(JSON.stringify({ ...await answer.json(), words: [], flows: [], runs: [], ai: asked.length > 1 ? { now: 'agent:claude', name: 'Claude', all: [] } : { all: [] } }), { headers: { 'content-type': 'application/json' } })
  }` })
  await page.say('Page.navigate', { url: `http://127.0.0.1:${(demo.server.address() as AddressInfo).port}/ui?live=0#demo` })
  await page.until(`document.querySelector('.item')`)
  await page.run(`location.hash = 'marshal'`)
  await page.until(`document.querySelector('.welcome')?.innerText.includes('claude auth login')`)
  const look = `[...document.querySelectorAll('.welcome button')].find(node => node.textContent === 'Я вошёл, проверить')`
  await page.run(`${look}.click()`)
  await page.until(`document.body.innerText.includes('Пока никто не вошёл.')`)
  await page.run(`${look}.click()`)
  await page.until(`document.querySelector('.welcome') && !document.querySelector('.welcome').innerText.includes('claude auth login')`)
  // A whole question goes at one press, one that has to be finished waits in the box.
  await page.run(`window.said = []; const send = fetch; window.fetch = (to, options) => { if (String(to).endsWith('/api/marshal') && options?.method === 'POST') said.push(JSON.parse(options.body).text); return send(to, options) }; 0`)
  const press = (text: string) => page.run(`[...document.querySelectorAll('.welcome button')].find(node => node.textContent.startsWith('${text}')).click()`)
  await press('Настрой процесс')
  assert.equal(await page.run(`document.querySelector('.composer textarea').value`), 'Настрой процесс: тикет из Jira до прода')
  assert.deepEqual(await page.run('said'), [])
  await press('Кто застрял')
  await page.until('said.length')
  assert.deepEqual(await page.run('said'), ['Кто застрял или ждёт меня?'])
  // What tickets need stands where tickets are, and not beside every talk.
  assert.equal(await page.run(`document.body.innerText.includes('Чтобы тикеты шли сами')`), false)
  await page.run(`location.hash = 'flows'`)
  await page.until(`document.querySelector('.firsts')?.innerText.includes('Путь тикета: от задачи до прода')`)
  await page.close()
})
