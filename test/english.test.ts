import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { hasChrome, openChrome } from './chrome.ts'

// Exercise the public default even when running the Russian compatibility suite.
delete process.env.RUNMARSHAL_LANG
const { tr } = await import('../web/language.ts')
const { serve } = await import('../web/demo.ts')

test('English labels preserve project and session content', () => {
  assert.equal(tr('Работает'), 'Working')
  const name = 'Работает'
  assert.equal(tr`Работает ${name}`, 'Working Работает')
})

test('agents are asked to write to the owner in the language of his page', async () => {
  const { voices } = await import('../src/crew.ts'), told = voices({ steps: 5, parallel: 2 })
  assert.match(told.review!.rules, /простым английским/)
  assert.doesNotMatch(JSON.stringify(told), /русск/)
})

test("The marshal's page is English everywhere", { skip: !hasChrome }, async t => {
  const { server } = serve(0)
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const { port } = server.address() as { port: number }, chrome = await openChrome()
  t.after(() => chrome.close())
  const page = await chrome.open(`http://127.0.0.1:${port}/ui/marshal?live=0&n=4&together=2&helpers=2#demo`, 1440, 900)
  await page.until('document.querySelector("#rail .item")')
  for (const view of ['map', 'marshal', 'you', 'flows', 'agents', 'time', 'memory', 'keys', 'skills', 'look', 'crews']) {
    await page.run(`location.hash = '${view}'`)
    await page.until(`document.querySelector('#main.${view}')`)
    assert.doesNotMatch(await page.run<string>('document.body.innerText'), /[а-яё]/i, view)
  }
  await page.run(`location.hash = 'marshal'`)
  await page.until(`document.querySelector('.word .acts button')`)
  await page.run(`document.querySelector('.word .acts button').click()`)
  await page.until(`document.querySelector('#drawer .signs')`)
  await page.run(`for (const fold of document.querySelectorAll('#drawer details')) fold.open = true`)
  assert.doesNotMatch(await page.run<string>('document.getElementById("drawer").innerText'), /[а-яё]/i, 'finished work')
  await page.run(`location.hash = 'flows'`)
  await page.until('document.querySelectorAll(".node").length > 5')
  for (const press of ['document.querySelectorAll(".node")[5]', 'document.querySelectorAll(".lane")[1]']) {
    await page.run(`${press}.click()`)
    await page.until('!document.getElementById("drawer").hidden')
    assert.doesNotMatch(await page.run<string>('document.getElementById("drawer").innerText'), /[а-яё]/i, press)
  }
})
