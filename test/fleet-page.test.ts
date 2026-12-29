import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Health } from '../src/health.ts'
import { ensureToken, startServer, type Deps, type Submit } from '../src/server.ts'
import { openStore } from '../src/store.ts'
import { hasChrome, openChrome } from './chrome.ts'
import { combined } from '../web/fleet.ts'
import { demo } from '../web/demo.ts'

async function machine(t: TestContext) {
  const project = process.env.HOME = process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-fleet-'))
  writeFileSync(join(project, 'config.json'), JSON.stringify({ agents: { worker: { type: 'opencode' } }, crews: { same: { name: 'Клиент', project } } }))
  const store = openStore(':memory:'), sent: { prompt: string, first?: string }[] = []
  const runner = {
    submit({ prompt, first }: Submit) { sent.push({ prompt, first }); return { id: 'one' } },
    ais: () => ({ offers: [
      { ai: 'worker', name: 'OpenCode', now: '' },
      { ai: 'busy', name: 'Busy', now: 'через час' },
      { ai: 'learns', name: 'Learns', now: '', trains: true },
    ] }),
  }
  const server = await startServer({ store, health: new Health(store), protocols: {}, runner } as unknown as Deps, { port: 0 })
  const token = ensureToken(), base = 'http://127.0.0.1:' + server.port
  const { url } = await (await fetch(base + '/api/ui', { method: 'POST', headers: { authorization: 'Bearer ' + token } })).json() as { url: string }
  let closed = false
  const close = async () => { if (!closed) await server.close(); closed = true }
  t.after(close)
  return { url, token, base, close, sent, store }
}

test('the overview never joins namesakes or draws a link to a filtered-out crew', () => {
  const graph = demo(6)
  assert.ok(graph.links.length)
  const machines = ['one', 'two'].map(id => ({ id, name: id, port: 1234 }))
  const readings = new Map(machines.map(m => [m, { graph }]))
  const rows = machines.flatMap(machine => graph.crews.map(crew => ({ machine, crew })))
  const map = combined(rows, readings)
  assert.equal(new Set(map.crews.map(c => c.id)).size, graph.crews.length * 2)
  assert.equal(map.links.length, 2 * graph.links.length)
  assert.ok(map.links.every(l => l.from.split('~')[0] === l.to.split('~')[0]))
  assert.deepEqual(combined([rows[0]!], readings).links, [])
  assert.ok(!graph.crews.some(c => c.id.includes('~')))
})

test('cross-port access requires a page session, a local origin and a page route', async t => {
  const { base, token, url } = await machine(t)
  const origin = 'http://127.0.0.1:4141'
  const headers = { origin, 'x-baton-page': 'pair' }
  const login = () => fetch(base + '/ui/login', { method: 'POST', headers, body: JSON.stringify({ code: new URL(url).hash.slice(1) }) })
  const preflight = await fetch(base + '/api/graph', { method: 'OPTIONS', headers: { origin } })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin)
  assert.doesNotMatch(preflight.headers.get('access-control-allow-headers')!, /authorization/i)
  const summary = await fetch(base + '/api/external', { headers: { authorization: 'Bearer ' + token } })
  assert.equal(summary.status, 200)
  assert.equal('sessions' in (await summary.json() as object), false)
  const session = await login()
  headers['x-baton-page'] = (await session.json() as { token: string }).token
  assert.equal((await login()).status, 401)
  const snapshot = await fetch(base + '/api/external', { headers })
  assert.ok(Array.isArray((await snapshot.json() as any).sessions))
  assert.equal((await fetch(base + '/api/graph', { headers })).status, 200)
  for (const first of ['busy', 'learns', 'unknown']) {
    const body = JSON.stringify({ crew: 'same', prompt: 'Размер', first })
    assert.equal((await fetch(base + '/api/tasks', { method: 'POST', headers, body })).status, 409)
  }
  assert.equal((await fetch(base + '/api/ui', { method: 'POST', headers })).status, 403)
  assert.equal((await fetch(base + '/v1/models', { headers })).status, 403)
  assert.equal((await fetch(base + '/api/graph', { headers: { ...headers, 'x-baton-page': token } })).status, 401)
  for (const bad of ['null', 'http://127.0.0.1.evil.example', 'https://other.example']) {
    const response = await fetch(base + '/api/graph', { headers: { ...headers, origin: bad } })
    assert.equal(response.status, 403)
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  }
})

test('one tab, two servers, identical crew ids: separate drafts, remote submit, local return and disconnect', { skip: !hasChrome, timeout: 80000 }, async t => {
  const one = await machine(t), two = await machine(t)
  const chrome = await openChrome()
  t.after(() => chrome.close())
  const page = await chrome.open(one.url, 1300, 900)
  const click = async (selector: string) => {
    const node = 'document.querySelector(' + JSON.stringify(selector) + ')'
    await page.until(node + '?.offsetWidth')
    await page.run(node + '.click()')
  }
  const launch = async () => {
    await page.until('document.querySelector("#graph").dataset.at')
    await click('#fleet')
  }
  await launch()
  await click('.fleet-row .quiet')
  await page.until('document.activeElement.id === "task-text"')
  await page.write('только здесь')
  await page.until('document.querySelector("#task-first")?.offsetWidth')
  await page.run('document.querySelector("#task-first").value = "worker"; document.querySelector("#task-first").dispatchEvent(new Event("change"))')
  await launch()
  await click('.fleet-head .quiet')
  await page.run(`document.querySelector('.fleet-pair input').value = 'Вторая'
    document.querySelector('.fleet-pair input[type=password]').value = ${JSON.stringify(two.url)}
    document.querySelector('.fleet-pair').requestSubmit()`)
  await page.until('document.querySelectorAll(".fleet-card").length === 2')
  await click('.fleet-close')
  await click('#to-desk')
  await click('#desk [aria-label="Холст"]')
  await page.until('document.querySelectorAll(".st-crew").length === 2')
  await click('.st-add')
  await page.run('document.querySelector(".st-editor select").selectedIndex=1; document.querySelector(".st-editor textarea").value="Только там"')
  await click('.st-editor .ms-primary')
  await page.until('document.querySelector(".st-note")')
  assert.equal(two.store.canvas()[0].text, 'Только там')
  assert.equal(one.store.canvas().length, 0)
  await click('.st-back')
  await click('#desk [aria-label="Машины"]')
  await click('article:not([data-machine=local]) .fleet-row .quiet')
  await page.until('document.title.includes("Вторая") && document.activeElement.id === "task-text"')
  assert.equal(await page.run('document.activeElement.value'), '')
  assert.equal(await page.run('document.querySelector("#task-first").value'), '')
  await page.write('только там')
  await page.until('document.querySelector("#task-first")?.offsetWidth')
  assert.equal(await page.run('document.querySelector("#task-first option[value=busy]").disabled'), true)
  assert.equal(await page.run('document.querySelector("#task-first option[value=learns]")'), null)
  await page.run('document.querySelector("#task-first").value = "worker"; document.querySelector("#task-first").dispatchEvent(new Event("change"))')
  await click('#task-send')
  await page.until('document.querySelector("#toast").textContent.includes("отправлена")')
  assert.deepEqual(two.sent, [{ prompt: 'только там', first: 'worker' }])
  assert.equal(await page.run('document.querySelector("#task-first").value'), '')
  assert.deepEqual(one.sent, [])
  await launch()
  await click('article[data-machine=local] .fleet-row .quiet')
  await page.until('document.querySelector("#task-text")?.value === "только здесь"')
  await page.until('document.querySelector("#task-first")?.selectedOptions[0].textContent === "OpenCode"')
  await launch()
  await page.until('document.querySelectorAll(".fleet-card").length === 2')
  await two.close()
  await page.until('document.querySelector(".fleet-hosts").textContent.includes("Нет связи")')
  await click('.fleet-close')
  await click('#to-desk')
  await page.until('document.querySelector(".dc-row[data-kind=offline]")?.textContent.includes("Вторая")')
  await click('.dc-open')
  assert.equal(await page.run('document.querySelectorAll(".fleet-card").length'), 1)
  await click('.fleet-hosts .quiet')
  await click('.fleet-hosts .quiet')
  assert.equal(await page.run('sessionStorage.getItem("baton-machines")'), '[]')
  await page.close()
})
