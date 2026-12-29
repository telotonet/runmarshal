import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listCharts } from '../src/charts.ts'
import { getConfig } from '../src/config.ts'
import { dispatch } from '../src/director.ts'
import { ensureToken, startServer, type Deps } from '../src/server.ts'
import { Sources } from '../src/sources.ts'
import { decisions } from '../web/desk.ts'
import { demo } from '../web/demo.ts'
import { hasChrome, openChrome } from './chrome.ts'
import { DONE, folder, world } from './world.ts'

test('one question appears only once even when both the crew and attention mention it', () => {
  const graph = demo(3)
  graph.crews[0].inbox = [{ id: 'a', asks: 'answer', note: 'Где?', title: 'Документы', at: 1, state: 'stopped' }]
  graph.attention = [{ task: 'a', crew: graph.crews[0].id, text: 'Где?', action: 'say' }]
  assert.equal(decisions(graph).filter(r => r.text === 'Где?').length, 1)
})

test('explicit directions only affect the active task of the selected crew', async () => {
  const project = folder()
  const w = world({ dev: () => DONE }, { crews: { site: { name: 'Сайт', project } } })
  const deps = { ...w, sources: new Sources(w.store, w.runner) } as unknown as Deps
  const send = (text: string) => dispatch(deps, { crew: 'site', text })
  assert.ok((await send('Передай команде, работаем до вечера')).clarify)
  const { task } = await send('Проверь тесты')
  assert.ok(task)
  w.store.updateTask(task, { state: 'running' })
  assert.ok((await send('Передай исполнителю, начинай')).clarify)
  assert.equal((await send('Передай команде, проверь ещё отчёт')).task, task)
  assert.equal(w.store.journal(task).at(-1)?.text, 'проверь ещё отчёт')
  assert.equal((await send('Останови работу')).task, task)
  assert.equal(w.store.getTask(task)?.state, 'stopped')
  assert.equal((await send('Продолжи работу')).task, task)
  assert.notEqual(w.store.getTask(task)?.state, 'stopped')
  assert.equal(w.store.listTasks({ top: true }).length, 1)
})

test('the desk opens with a single-use link, schedules work, edits it and shows real charts', { skip: !hasChrome }, async () => {
  const w = world({ dev: () => DONE }, { crews: { site: { name: 'Сайт', project: folder() } } })
  const sources = new Sources(w.store, w.runner)
  const server = await startServer({ ...w, sources, protocols: {} } as unknown as Deps, { port: 0 })
  const chrome = await openChrome()
  const endpoint = 'http://127.0.0.1:' + server.port + '/api/'
  const call = (path: string, method: string, body?: unknown) => fetch(endpoint + path, { method,
    headers: { authorization: 'Bearer ' + ensureToken(), 'content-type': 'application/json' }, body: JSON.stringify(body) })
  try {
    const { url } = await (await call('ui', 'POST', { desk: true })).json()
    const page = await chrome.open(url, 1280, 900)
    const click = (selector: string) => page.run('document.querySelector(' + JSON.stringify(selector) + ').click()')
    await page.until('document.querySelector("#desk:not([hidden]) .d-send")')
    assert.equal(await page.run('location.hash'), '')
    await page.run('document.querySelector("#desk textarea").focus()')
    await page.write('Ведущий, поставь себе постоянную задачу по будням в 9 проверяй тесты')
    await click('.d-send')
    await page.until('document.querySelector(".command-reply button")')
    const only = () => {
      const sources = Object.values(getConfig().sources)
      assert.equal(sources.length, 1)
      return sources[0]
    }
    assert.equal(only().who, 'lead')
    assert.deepEqual(only().when, { days: [1, 2, 3, 4, 5], at: ['09:00'] })
    let count = 1
    async function send(text: string) {
      const { x, y } = await page.box('.command textarea')
      await page.press(x + 12, y + 12)
      await page.release(x + 12, y + 12)
      await page.write(text)
      assert.equal(await page.run('document.querySelector(".command textarea").value'), text)
      await page.key('Enter', 13)
      await page.until('document.querySelectorAll(".command-reply").length === ' + ++count)
    }
    await send('Перенеси на 10:30')
    assert.deepEqual(only().when.at, ['10:30'])
    await send('Поставь на паузу')
    assert.equal(only().enabled, false)
    await send('Возобнови')
    assert.equal(only().enabled, true)
    await send('Вынеси на холст план релиза: Запуск в пятницу')
    assert.equal(w.store.canvas()[0].text, 'Запуск в пятницу')
    await send('Построй график задач по статусам')
    assert.equal(listCharts()[0].rows[0].value, 0)
    await send('Нарисуй схему: Приём → Проверка → Готово')
    assert.deepEqual(listCharts()[0].rows[0].to, ['Проверка'])
    await click('.command-reply:last-child button')
    await page.until('document.querySelector(".charts[open] .chart-cards svg")')
    assert.equal(w.store.listTasks({ top: true }).length, 0)
    const charts = (await (await call('charts?crew=site', 'GET')).json()).charts
    assert.equal(charts.length, 2)
    assert.equal(charts[0].rows, undefined)
    assert.equal((await call('charts/' + charts[0].id, 'DELETE')).status, 403)
    await click('.chart-close')
    await click('#desk nav button[aria-label="Граф"]')
    await page.until('document.querySelector("#desk").hidden')
    await page.run('document.querySelector(\'[data-id="site"]\').click()')
    await page.until('document.querySelector("#say-box:not([hidden])")')
    await page.run('document.querySelector("#say").focus()')
    await page.write('Покажи расписание')
    await page.key('Enter', 13)
    await page.until('document.querySelector(".command[open] .command-reply:last-child")?.innerText.includes("10:30")')
    assert.equal(w.store.listTasks({ top: true }).length, 0)
    await click('.command-close')
    await click('#to-desk')
    assert.equal(await page.run('document.querySelector("#desk").hidden'), false)
    await page.close()
  } finally {
    await chrome.close()
    await sources.close()
    await server.close()
  }
})
