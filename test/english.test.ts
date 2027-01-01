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

test('English demo graph, dashboard and external sessions', { skip: !hasChrome }, async t => {
  const { server } = serve(0)
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const chrome = await openChrome()
  t.after(() => chrome.close())
  const url = 'http://127.0.0.1:' + address.port + '/ui?live=0&'
  const graph = await chrome.open(url + 'n=1&together=2&attention=0&helpers=4#demo', 1330, 800)
  await graph.until('document.getElementById("graph").dataset.still')
  const text = await graph.run<string>('document.body.innerText')
  assert.match(text, /Team chat/)
  assert.doesNotMatch(text, /[а-яё]/i)
  await graph.close()
  const desk = await chrome.open(url + 'desk=1&n=4#demo', 1220, 806)
  await desk.until('document.querySelector("#desk article")?.offsetWidth')
  assert.doesNotMatch(await desk.run<string>('document.body.innerText'), /[а-яё]/i)
  await desk.run('document.querySelector(".d-outside").click()')
  await desk.until('document.querySelector(".outside-line")')
  const sessions = await desk.run<string>('document.body.innerText')
  assert.match(sessions, /External sessions/)
  assert.doesNotMatch(sessions, /[а-яё]/i)
  await desk.run('document.querySelector(".outside-line").closest("dialog").close()')
  await desk.run('document.querySelector(".d-registry").click()')
  await desk.until('document.querySelector(".rg-row")')
  assert.match(await desk.run<string>('document.querySelector(".rg").innerText'), /English network/)
  await desk.run('document.querySelector(".rg-main .rg-primary").click()')
  await desk.run(`const inputs=document.querySelectorAll(".rg-form input"); inputs[0].value="Example"; inputs[1].value="new-example"; document.querySelector(".rg-form .rg-primary").click()`)
  await desk.until('document.querySelector(".rg-side code")?.textContent==="new-example"')
  assert.equal(await desk.run('document.querySelector(".rg-side h3").textContent'),'Example')
  await desk.close()
})

test("The marshal's page is English everywhere", { skip: !hasChrome }, async t => {
  const { server } = serve(0)
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const { port } = server.address() as { port: number }, chrome = await openChrome()
  t.after(() => chrome.close())
  const page = await chrome.open(`http://127.0.0.1:${port}/ui/marshal?live=0&n=4&together=2&helpers=2#demo`, 1440, 900)
  await page.until('document.querySelector("#rail .item")')
  for (const view of ['marshal', 'you', 'flows', 'agents', 'time', 'memory', 'keys', 'skills']) {
    await page.run(`location.hash = '${view}'`)
    await page.until(`document.querySelector('#main.${view}')`)
    assert.doesNotMatch(await page.run<string>('document.body.innerText'), /[а-яё]/i, view)
  }
  await page.run(`location.hash = 'flows'`)
  await page.until('document.querySelectorAll(".node").length > 5')
  for (const press of ['document.querySelectorAll(".node")[5]', 'document.querySelectorAll(".lane")[1]']) {
    await page.run(`${press}.click()`)
    await page.until('!document.getElementById("drawer").hidden')
    assert.doesNotMatch(await page.run<string>('document.getElementById("drawer").innerText'), /[а-яё]/i, press)
  }
})
