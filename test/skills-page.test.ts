import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { serve } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'

// The skills in the settings, in a real browser, with the made-up daemon of the demo.

let server: ReturnType<typeof serve>['server'], chrome: Awaited<ReturnType<typeof openChrome>>
before(async () => {
  if (!hasChrome) return
  server = serve(0).server
  if (!server.listening) await new Promise(done => server.once('listening', done))
  chrome = await openChrome()
})
after(() => {
  chrome?.close()
  server?.closeAllConnections()
  server?.close()
})

const TICK = 'set-skill-crew-'
const press = (page: Page, id: string) => page.run(`document.getElementById(${JSON.stringify(id)}).click()`)
const textOf = (page: Page, id: string) => page.run<string>(`document.getElementById(${JSON.stringify(id)}).closest('.skill').innerText`)

test('a skill is asked about once, given by a tick, and what is closed says why', { skip: !hasChrome && 'no Chrome' }, async () => {
  const page = await chrome.open(`http://127.0.0.1:${(server.address() as AddressInfo).port}/ui?live=0#demo`, 1300, 1000)
  const crew = async () => {
    await page.until(`(() => { const found = [...document.querySelectorAll('.crew')].find(node => node.textContent === 'Магазин мерча'); found?.click(); return found })()`)
    await page.until(`(() => { const found = [...document.querySelectorAll('#drawer button')].find(node => node.textContent === 'Настройки команды'); found?.click(); return found })()`)
    await page.until(`document.getElementById('fold-work')`)
  }
  await crew()
  assert.equal(await page.run(`document.querySelector('.skill-news')`), null, 'a new owner has nothing to be told')
  await page.run(`localStorage.setItem('baton-learnt', 'yes'); localStorage.removeItem('baton-skills-told'); window.old = true; location.reload()`)
  await page.until('!window.old')
  await crew()
  await page.run(`document.querySelector('.skill-news button').click()`)
  assert.deepEqual(await page.run(`[document.querySelector('.skill-news'), localStorage.getItem('baton-skills-told')]`), [null, 'yes'])

  await press(page, 'fold-work')
  await page.until(`document.getElementById('fold-skills')`)
  await press(page, 'fold-skills')
  await page.until(`document.getElementById('${TICK}voice')`)
  const box = (id: string) => page.run(`(({ checked, disabled }) => [checked, disabled])(document.getElementById('${TICK}${id}'))`)
  assert.deepEqual([await box('tables'), await box('voice'), await box('release'), await box('cart-rules')], [[true, false], [false, false], [false, true], [true, true]])
  assert.match(await textOf(page, `${TICK}release`), /Рабочее: в личный проект не даём/)
  assert.match(await textOf(page, `${TICK}pages`), /тяжёлое/)

  await press(page, `${TICK}voice`)
  assert.deepEqual(await box('voice'), [false, false], 'nothing is given before the answer')
  await press(page, `${TICK}voice-plain`)
  await page.until(`document.getElementById('${TICK}voice').checked`)
  assert.match(await textOf(page, `${TICK}voice`), /Обычное/)
  await press(page, `${TICK}voice`)
  await page.until(`!document.getElementById('${TICK}voice').checked`)

  await press(page, `${TICK}pages`)
  await press(page, `${TICK}pages-work`)
  await page.until(`document.getElementById('${TICK}pages').disabled`)
  assert.deepEqual(await box('pages'), [false, true], 'for work, so not for this project')

  // A role shows what the whole crew has, and gets its own on top.
  await press(page, 'fold-roles')
  await page.until(`document.getElementById('fold-lead')`)
  await press(page, 'fold-lead')
  await page.until(`document.getElementById('fold-skills-lead')`)
  await press(page, 'fold-skills-lead')
  await page.until(`document.getElementById('set-skill-lead-tables')`)
  assert.match(await textOf(page, 'set-skill-lead-tables'), /Есть у всей команды/)
  await press(page, 'set-skill-lead-voice')
  await page.until(`document.getElementById('set-skill-lead-voice').checked`)
  assert.equal(await page.run(`document.getElementById('set-skill-lead-tables').disabled`), true)
})
