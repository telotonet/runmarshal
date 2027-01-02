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
  await page.run(`(async () => { await fetch('/api/tasks', { method: 'POST', headers: { authorization: 'Bearer ' + sessionStorage.getItem('baton-page'), 'content-type': 'application/json' }, body: JSON.stringify({ crew: 'site', prompt: 'Проверь сборку' }) }) })()`)
  await page.until(`fetch('/api/office', { headers: { authorization: 'Bearer ' + sessionStorage.getItem('baton-page') } }).then(answer => answer.json()).then(({ ended }) => ended.length === 1)`)
  await page.run(`localStorage.setItem('baton-marshal-seen', String(Date.now() - 3600_000)); dispatchEvent(new Event('pointermove'))`)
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
  await press('Новый процесс')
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
  await page.run(`window.Notification = class { static permission = 'granted'; constructor(title, { body }) { window.note = this; this.text = title + ': ' + body } close() {} }; document.hasFocus = () => false`)
  await page.run(`(async () => {
    const post = (path, body) => fetch(path, { method: 'POST', headers: { authorization: 'Bearer ' + sessionStorage.getItem('baton-page'), 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(answer => answer.json())
    const { id } = await post('/api/flows', { name: 'Решение', crew: 'site', steps: [{ type: 'confirm', title: 'Решить' }] })
    await post('/api/flows/' + id + '/begin', { text: 'Пускать ли в пятницу' })
  })()`)
  await page.until(`window.note?.text.startsWith('Пускать ли в пятницу')`)
  await page.run('window.note.onclick()')
  await shows('Пускать ли в пятницу', '#main.you')
})
