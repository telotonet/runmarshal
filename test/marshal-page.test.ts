import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { start } from '../src/server.ts'
import { hasChrome, openChrome } from './chrome.ts'
import { company } from './company.ts'

// The real daemon and the real page together: what the owner does with the mouse.

test('the owner talks to the marshal, keeps a key, connects Jira and sets up a flow on the page', { skip: !hasChrome }, async t => {
  const home = process.env.HOME = process.env.BATON_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'baton-marshal-page-')))
  process.env.BATON_BIN_OPENCODE = '/usr/bin/false'
  const site = join(home, 'site')
  mkdirSync(site)
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    agents: { sh: { type: 'command', name: 'Эхо', command: ['sh', '-c', 'echo "На связи, **всё тихо**"'] } }, teams: { default: ['sh'] }, crews: { site: { name: 'Сайт', project: site } },
  }))
  const co = await company(), server = await start({ port: 0 }), chrome = await openChrome()
  t.after(async () => { await chrome.close(); await server.close(); await co.close(); rmSync(home, { recursive: true, force: true }) })
  const link = await fetch(`http://127.0.0.1:${server.port}/api/ui`, { method: 'POST', headers: { authorization: `Bearer ${readFileSync(join(home, 'token'), 'utf8')}` }, body: '{"marshal":true}' })
  const page = await chrome.open((await link.json() as { url: string }).url, 1440, 900)
  const say = (text: string) => JSON.stringify(text)
  const press = (text: string, within = 'body') => page.until(`(() => { const found = [...document.querySelectorAll(${say(`${within} button, ${within} summary`)})].find(node => node.textContent.trim() === ${say(text)} && !node.disabled); found?.click(); return !!found })()`)
  const type = (at: string, text: string) => page.until(`(() => { const box = document.querySelector(${say(at)}); if (!box) return false; box.value = ${say(text)}; box.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  const shows = (text: string, within = '#main') => page.until(`document.querySelector(${say(within)})?.innerText.includes(${say(text)})`)

  await shows('Сайт', '#rail')
  assert.equal(await page.run('location.hash.length < 20'), true, 'the one-time code does not stay in the address')
  await type('#main textarea', 'что там?')
  await press('Отправить')
  await shows('На связи, всё тихо')

  // He was away for an hour, and the first move of the mouse tells him what has ended meanwhile.
  await page.run(`(async () => { await fetch('/api/tasks', { method: 'POST', headers: { authorization: 'Bearer ' + localStorage.getItem('baton-page'), 'content-type': 'application/json' }, body: JSON.stringify({ crew: 'site', prompt: 'Проверь сборку' }) }) })()`)
  await page.until(`fetch('/api/office', { headers: { authorization: 'Bearer ' + localStorage.getItem('baton-page') } }).then(answer => answer.json()).then(({ ended }) => ended.length === 1)`)
  await page.run(`localStorage.setItem('baton-marshal-seen', String(Date.now() - 3600_000)); dispatchEvent(new Event('pointermove'))`)
  await press('Пока вас не было: 1', '.over') // the map comes first and leads on
  await shows('Проверь сборку', '.away')
  await press('Понятно')
  await page.until(`!document.querySelector('.away')`)

  await page.run(`location.hash = 'keys'`)
  await press('Добавить ключ или пароль')
  const fields = await page.run<string[]>(`[...document.querySelectorAll('details.add label')].map(node => node.textContent)`)
  assert.ok(fields.length >= 4, fields.join())
  const fill = (label: string, text: string, within: string) => page.until(`(() => { const box = [...document.querySelectorAll(${say(`${within} label`)})].find(node => node.textContent.startsWith(${say(label)}))?.control; if (!box) return false; box.value = ${say(text)}; box.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await fill('Название', 'Стенд', 'details.add')
  await fill('Ключ или пароль', 'very-secret-0123456789', 'details.add')
  await press('Положить в сейф')
  await shows('$')
  assert.doesNotMatch(await page.run<string>('document.documentElement.outerHTML'), /very-secret/, 'the key does not stay on the page')

  await page.run(`[...document.querySelectorAll('.cards .card')].find(node => node.textContent.startsWith('Jira')).querySelector('button').click()`)
  await fill('Адрес', co.url, '.card.open')
  await fill('Токен', 'key-of-jira-0123456789', '.card.open')
  await press('Проверить и подключить')
  await shows('Отключить')

  await page.run(`location.hash = 'flows'`)
  await page.until(`(() => { const row = [...document.querySelectorAll('.firsts button')].find(node => node.textContent.includes('от задачи до прода')); row?.click(); return !!row })()`)
  await press('Создать', '#drawer')
  // What will not work is told right away, with the way to mend it.
  await shows('GitLab не подключён', '#drawer .checks')
  await shows('До конца не дойдёт', '.flow')
  await page.until(`document.querySelectorAll('.node').length === 11`)
  await page.run(`document.querySelectorAll('.node')[3].click()`)
  await shows('шаг 4 из 11', '#drawer')

  // One field leads anywhere, by the keys alone.
  const key = (name: string, more = '') => page.run(`(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: '${name}', code: '${name === 'k' ? 'KeyK' : name}', bubbles: true, cancelable: true, ${more} }))`)
  await key('k', 'metaKey: true')
  await type('#find input', 'навыки')
  await shows('Навыки', '#find [aria-selected=true]')
  await key('Enter')
  await page.until(`location.hash === '#skills' && !document.querySelector('#find').open`)
  await key('k', 'metaKey: true')
  await type('#find input', 'как дела?')
  await key('Enter')
  await shows('как дела?', '.words')

  // He looks at another window while a work begins to wait for him.
  await page.run(`window.Notification = class { static permission = 'granted'; constructor(title, { body }) { this.text = title + ': ' + body; if (this.text.startsWith('Пускать ли в пятницу')) window.note = this } close() {} }; document.hasFocus = () => false`)
  await page.run(`(async () => {
    const post = (path, body) => fetch(path, { method: 'POST', headers: { authorization: 'Bearer ' + localStorage.getItem('baton-page'), 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(answer => answer.json())
    const { id } = await post('/api/flows', { name: 'Решение', crew: 'site', steps: [{ type: 'confirm', title: 'Решить' }] })
    await post('/api/flows/' + id + '/begin', { text: 'Пускать ли в пятницу' })
  })()`)
  await page.until(`window.note`)
  await page.run('window.note.onclick()')
  await shows('Пускать ли в пятницу', '#main.you')
  assert.doesNotMatch(await page.run<string>(`document.querySelector('#main.you').innerText`), /Письма, MR/, 'nothing is being sent, so nothing is said about it')
})

test('a page opens again without a link, and one without a pass has a button that lets the owner in', { skip: !hasChrome }, async t => {
  const home = process.env.HOME = process.env.BATON_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'baton-door-')))
  mkdirSync(join(home, 'code/shop/.git'), { recursive: true })
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents: { sh: { type: 'command', command: ['true'] } }, teams: { default: ['sh'] } }))
  const opened: string[] = []
  const server = await start({ port: 0, showPage: async url => { opened.push(url) } }), chrome = await openChrome()
  t.after(async () => { await chrome.close(); await server.close(); rmSync(home, { recursive: true, force: true }) })
  const at = `http://127.0.0.1:${server.port}`
  const shut = await chrome.open(`${at}/ui/marshal`, 1100, 800)
  await shut.until(`document.querySelector('#main')?.innerText.includes('Нужно войти заново')`)
  assert.doesNotMatch(await shut.run<string>('document.body.innerText'), /baton/i)
  await shut.run(`[...document.querySelectorAll('#main button')].find(node => node.textContent === 'Войти').click()`)
  await shut.until(`document.querySelector('#toast')?.innerText.includes('Открыл')`)
  assert.equal(opened.length, 1)
  assert.match(opened[0], /\/ui#[\w-]{32}$/)
  const page = await chrome.open(opened[0], 1100, 800)
  await page.until(`document.querySelector('.blank:not([hidden])')?.innerText.includes('Сейчас никто не работает')`)
  await page.run(`location.hash = 'marshal'`)
  await page.until(`document.querySelector('.near')?.innerText.includes('shop')`) // a folder with code is offered at once
  // Another tab of the same browser: nothing of the first one, and no code in the address.
  await page.run('sessionStorage.clear()')
  await page.say('Page.navigate', { url: `${at}/ui/marshal?again#marshal` })
  await page.until(`location.search === '?again' && document.querySelector('.near')?.innerText.includes('shop')`)
  await page.run(`[...document.querySelectorAll('.near button, button.near')].find(node => node.textContent.includes('shop')).click()`)
  await page.until(`document.querySelector('#drawer .path')?.textContent.endsWith('/code/shop')`)
})

test('only the page itself may ask for the way in, and it gets no link', async t => {
  const home = process.env.HOME = process.env.BATON_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'baton-door-')))
  const opened: string[] = [], server = await start({ port: 0, showPage: async url => { opened.push(url) } })
  t.after(async () => { await server.close(); rmSync(home, { recursive: true, force: true }) })
  const at = `http://127.0.0.1:${server.port}`, ask = (origin?: string) => fetch(`${at}/ui/open`, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin && { origin }) }, body: '{"marshal":true}' })
  for (const origin of [undefined, 'https://evil.example', 'http://127.0.0.1:1']) assert.equal((await ask(origin)).status, 403)
  assert.equal(opened.length, 0)
  const answer = await ask(at)
  assert.deepEqual([answer.status, await answer.json()], [200, { ok: true }])
  assert.equal((await ask(at)).status, 429, 'one press is one page')
  assert.equal(opened.length, 1)
})

test('a session that the owner has started himself is on the map, and a press leads to its talk', { skip: !hasChrome }, async t => {
  const home = process.env.HOME = process.env.BATON_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'baton-map-')))
  const shop = join(home, 'shop'), log = join(home, '.claude/projects', shop.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(shop); mkdirSync(log, { recursive: true })
  const line = (type: string, content: unknown, more: object = {}) => JSON.stringify({ type, sessionId: 'abc', cwd: shop, message: { role: type, content, ...more } })
  writeFileSync(join(log, 'abc.jsonl'), [JSON.stringify({ type: 'custom-title', customTitle: 'Чиню корзину' }), line('user', 'Почини корзину'), line('assistant', [{ type: 'text', text: 'Смотрю код' }, { type: 'tool_use', id: '1', name: 'Bash', input: {} }], { stop_reason: 'tool_use', model: 'opus' })].join('\n') + '\n')
  const server = await start({ port: 0 }), chrome = await openChrome()
  t.after(async () => { await chrome.close(); await server.close(); rmSync(home, { recursive: true, force: true }) })
  const link = await fetch(`http://127.0.0.1:${server.port}/api/ui`, { method: 'POST', headers: { authorization: `Bearer ${readFileSync(join(home, 'token'), 'utf8')}` }, body: '{}' })
  const page = await chrome.open((await link.json() as { url: string }).url, 1200, 800)
  await page.until(`document.querySelector('.over')?.innerText.includes('1 агент работает')`)
  await page.until(`(() => { const found = document.querySelector('.graph [data-id$="abc/lead"]'); found?.click(); return found })()`)
  await page.until(`document.querySelector('#drawer .script')?.innerText.includes('Смотрю код')`)
  await page.until(`document.querySelector('#drawer h2')?.textContent === 'Чиню корзину'`)

  // Put away on the real service: the files of the session stay as they were.
  const ask = async (path: string, body?: object) => {
    await page.run(`window.got = undefined; fetch('/api/${path}', { method: '${body ? 'POST' : 'GET'}', headers: { authorization: 'Bearer ' + localStorage.getItem('baton-page') }, body: ${body ? `JSON.stringify(${JSON.stringify(body)})` : 'undefined'} }).then(async answer => { window.got = { status: answer.status, data: await answer.json() } }); 0`)
    await page.until(`window.got`)
    return page.run<{ status: number, data: any }>(`window.got`)
  }
  const id = 'Claude Code:abc', hidden = async () => (await ask('office')).data.sessions.find((row: { id: string }) => row.id === id).hidden
  assert.equal((await ask('hidden', { ids: [id] })).status, 200)
  assert.equal(await hidden(), true)
  await ask('hidden', { ids: [id], on: false })
  assert.equal(await hidden(), undefined)
  assert.equal((await ask('hidden', { ids: 'all' })).status >= 400, true)
  assert.ok(readFileSync(join(log, 'abc.jsonl'), 'utf8').includes('Почини корзину'))
})
