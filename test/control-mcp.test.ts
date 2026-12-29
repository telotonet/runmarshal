import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { call } from '../src/mcp.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-control-')))
after(() => rmSync(root, { recursive: true, force: true }))

type Answer = (body: any) => unknown

// The tools of the control agent called straight through call, against a fake daemon.
async function sandbox(routes: Record<string, Answer> = {}, { env = {} } = {}) {
  const home = mkdtempSync(join(root, 'home-'))
  const app = join(home, 'app')
  const back = join(home, 'back')
  for (const dir of [app, back]) mkdirSync(dir)
  const calls: [string, any][] = []
  const daemon = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const name = `${req.method} ${req.url!.replace('/api/', '')}`
    const body = text ? JSON.parse(text) : undefined
    calls.push([name, body])
    const answer = routes[name]?.(body)
    if (answer instanceof Error) res.writeHead(409).end(JSON.stringify({ error: { message: answer.message } }))
    else res.writeHead(answer ? 200 : 404).end(JSON.stringify(answer ?? { error: { message: 'нет такого' } }))
  })
  await new Promise<void>(done => daemon.listen(0, '127.0.0.1', done))
  const { port } = daemon.address() as AddressInfo
  const crews = { c1: { name: 'Фронт', project: app }, c2: { name: 'Бэк', project: back }, c3: { name: 'Тесты', project: back } }
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, crews }))
  writeFileSync(join(home, 'token'), 'secret-token')
  const saved: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries({ HOME: home, BATON_HOME: home, ...env })) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
  const use = async (name: string, args: object = {}) => {
    const result = await call(name, args)
    return { text: result.content[0].text as string, failed: !!result.isError }
  }
  const close = () => {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value)
    daemon.close()
    daemon.closeAllConnections()
  }
  return { home, app, back, calls, use, close }
}

test('baton_order passes the words of the owner to the crew of the folder and says what came of it', async () => {
  const box = await sandbox({
    'POST orders': (body: any) => body.text === 'уточни' ? { message: 'Сказано коротко. Какую работу и кому?', clarify: true }
      : body.text === 'сама' ? { message: 'Постоянное дело ведущего заведено.', source: 's3' }
        : { message: 'Команда Фронт взяла работу.', task: 't9' },
  })
  try {
    const order = await box.use('baton_order', { project: box.app, text: 'пусть фронт починит шапку' })
    assert.equal(order.failed, false)
    assert.deepEqual(box.calls, [['POST orders', { crew: 'c1', text: 'пусть фронт починит шапку' }]])
    assert.match(order.text, /Команда Фронт взяла работу/)
    assert.match(order.text, /t9/)
    await box.use('baton_order', { project: box.app, text: 'обновить README', who: 'lead' })
    assert.deepEqual(box.calls.at(-1), ['POST orders', { crew: 'c1', text: 'обновить README', who: 'lead' }])
    const standing = await box.use('baton_order', { project: box.app, text: 'сама' })
    assert.equal(standing.failed, false)
    assert.match(standing.text, /Постоянное дело ведущего заведено/)
    const unclear = await box.use('baton_order', { project: box.app, text: 'уточни' })
    assert.match(unclear.text, /Сказано коротко\. Какую работу и кому\?/)
    assert.equal(box.calls.length, 4, 'every word reached the daemon once')
    mkdirSync(join(box.home, 'none'))
    assert.match((await box.use('baton_order', { project: join(box.home, 'none'), text: 'x' })).text, /нет команды/)
    assert.match((await box.use('baton_order', { project: box.app, text: '   ' })).text, /Не хватает: text/)
    assert.match((await box.use('baton_order', { text: 'x' })).text, /Не хватает: project/)
  } finally {
    box.close()
  }
})

test('baton_chart sends the rows to the crew of the folder, and a strange crew inside the chart changes nothing', async () => {
  const box = await sandbox({
    'POST charts': (body: any) => ({ chart: { id: 'ch1', title: body.title, crew: body.crew, kind: body.kind, rows: body.rows } }),
  })
  const chart = { title: 'Ошибки за неделю', kind: 'bar', rows: [{ label: 'пн', value: 3 }, { label: 'вт', value: 7 }] }
  try {
    const answer = await box.use('baton_chart', { project: box.app, chart })
    assert.equal(answer.failed, false)
    assert.deepEqual(box.calls, [['POST charts', { crew: 'c1', title: chart.title, kind: chart.kind, rows: chart.rows }]])
    assert.match(answer.text, /ch1/)
    // The addressee is the folder, not whatever crew a weak agent slipped into the chart.
    for (const crew of ['c2', 'Бэк', 'Тесты']) {
      assert.equal((await box.use('baton_chart', { project: box.app, chart: { ...chart, crew } })).failed, false)
      assert.deepEqual(box.calls.at(-1), ['POST charts', { crew: 'c1', title: chart.title, kind: chart.kind, rows: chart.rows }])
    }
    assert.match((await box.use('baton_chart', { project: box.app })).text, /Не хватает: chart/)
    assert.match((await box.use('baton_chart', { chart })).text, /Не хватает: project/)
  } finally {
    box.close()
  }
})

test('a step of a crew can neither order work nor draw a chart', async () => {
  const box = await sandbox({
    'POST orders': () => ({ message: 'зачем-то взял' }),
    'POST charts': () => ({ chart: { id: 'ch1', title: '', crew: 'c1', kind: 'bar', rows: [] } }),
  }, { env: { BATON_TASK: 't1' } })
  const chart = { title: 'Ошибки', kind: 'bar', rows: [{ label: 'пн', value: 1 }] }
  try {
    for (const [name, args] of [
      ['baton_order', { project: box.app, text: 'почини шапку' }],
      ['baton_chart', { project: box.app, chart }],
    ] as const) {
      const answer = await box.use(name, args)
      assert.equal(answer.failed, true, name)
      assert.match(answer.text, /шаг команды baton/, name)
    }
    assert.deepEqual(box.calls, [], 'nothing reaches the daemon from a step')
  } finally {
    box.close()
  }
})
