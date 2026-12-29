import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { saveChart } from '../src/charts.ts'
import { ensureToken, startServer, type Deps } from '../src/server.ts'
import { Sources } from '../src/sources.ts'
import { canvas, changeCanvas } from '../src/studio.ts'
import { serve } from '../web/demo.ts'
import { hasChrome, openChrome, type Page } from './chrome.ts'
import { DONE, folder, world } from './world.ts'

async function shot(p: Page, name: string) {
  if (!process.env.BATON_SHOTS) return
  const { data } = await p.say('Page.captureScreenshot')
  writeFileSync(join(process.env.BATON_SHOTS, name + '.png'), Buffer.from(data, 'base64'))
}
const desk = 'document.querySelector("#desk:not([hidden]) .d-send")'
const click = (p: Page, selector: string) => p.run('document.querySelector(' + JSON.stringify(selector) + ').click()')
test('the overview and its decision queue fit a desktop and a phone', { skip: !hasChrome }, async () => {
  const { server } = serve(0)
  await once(server, 'listening')
  const chrome = await openChrome()
  try {
    for (const width of [1400, 390]) {
      const p = await chrome.open('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/ui?desk=1&n=10#demo', width, width === 390 ? 844 : 960)
      await p.until(desk)
      await p.until('document.querySelector(".dc-row")')
      await shot(p, 'desk-' + width)
      await click(p, '.dc-list .dc-hush')
      await click(p, '#dc-held')
      await click(p, '.dc-held-list .dc-hush')
      assert.equal(await p.run('document.querySelector(".dc-held").hidden'), true)
      if (width > 800) {
        await click(p, '#desk [aria-label="Холст"]')
        await p.until('document.querySelectorAll(".st-crew").length === 10')
        await shot(p, 'teams')
        await click(p, '.st-back')
      }
      assert.ok(await p.run('document.querySelector("#desk").scrollWidth <= innerWidth'))
      await p.close()
    }
  } finally { await chrome.close(); server.closeAllConnections(); server.close() }
})
test('documents and moved cards survive reload, and the reviewed mission starts from the overview', { skip: !hasChrome }, async () => {
  const crews = { front: { name: 'Сайт', project: folder() }, api: { name: 'Сервер', project: folder() }, report: { name: 'Аналитика', project: folder() } }
  const w = world({ dev: () => DONE }, { crews })
  await w.runner.submit({ crew: 'report', dir: crews.report.project, prompt: 'Сравнить время отклика по дням' })
  changeCanvas(w.store, { crew: 'front', title: 'План релиза', text: 'Обновить витрину и проверить оплату. Согласовать дату запуска с командой сервера.' })
  saveChart({ crew: 'report', title: 'Время отклика, мс', kind: 'bar', rows: [136,97,128,64,80].map((value,i) => ({ label: ['Пн','Вт','Ср','Чт','Пт'][i], value })) })
  const sources = new Sources(w.store, w.runner)
  const server = await startServer({ ...w, sources, protocols: {} } as unknown as Deps, { port: 0 })
  const chrome = await openChrome()
  try {
    const { url } = await (await fetch('http://127.0.0.1:' + server.port + '/api/ui', { method: 'POST', headers: { authorization: 'Bearer ' + ensureToken(), 'content-type': 'application/json' }, body: JSON.stringify({ desk: true }) })).json()
    const p = await chrome.open(url, 1400, 960)
    async function enter() {
      await p.until(desk)
      await click(p, '#desk [aria-label="Холст"]')
      await p.until('document.querySelector(".studio[open] .st-chart svg")')
    }
    await enter()
    await shot(p, 'workspace')
    const grip = '.st-crew .st-grip'
    const { x, y } = await p.box(grip)
    await p.press(x + 24, y + 14)
    await p.moveTo(x + 60, y + 34)
    await p.release(x + 60, y + 34)
    for (let n = 0; n < 100 && !canvas(w.store).some(c => c.id.startsWith('crew:')); n++) await new Promise(done => setTimeout(done, 20))
    assert.ok(canvas(w.store).some(c => c.id.startsWith('crew:')))
    await click(p, '.st-add')
    await p.run('document.querySelector(".st-editor input").value="Сроки";document.querySelector(".st-editor textarea").value="В пятницу"')
    await click(p, '.st-editor .ms-primary')
    await p.until('!document.querySelector(".st-editor").open')
    await p.say('Page.reload')
    await p.until(desk)
    await enter()
    assert.equal(await p.run('document.querySelectorAll(".st-note").length'), 2)
    assert.ok(Math.abs((await p.box(grip)).x - x - 36) < 2)
    await click(p, '.st-back')
    await p.run('document.querySelector("#desk textarea").value="Сайт обновить витрину; Сервер проверить оплату"')
    await click(p, '.d-director')
    await p.run('document.querySelector(".ms-budget input").value="4"')
    await click(p, '.ms-outline')
    await p.until('document.querySelectorAll(".ms-parts article").length === 2')
    await shot(p, 'mission')
    await click(p, '.mission .ms-primary')
    await p.until('!document.querySelector(".mission").open')
    assert.ok(w.store.listTasks().some(t => t.mission?.parts.length === 2))
    await p.close()
  } finally { await chrome.close(); await sources.close(); await server.close() }
})
