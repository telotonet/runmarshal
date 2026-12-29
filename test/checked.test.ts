import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { Health } from '../src/health.ts'
import { start } from '../src/server.ts'
import type { Server } from '../src/server.ts'
import { openStore } from '../src/store.ts'

// What a check has shown is the same on the graph, in the table of AIs and in the choice. The whole daemon with a made-up service.

const home = process.env.HOME = process.env.BATON_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'baton-checked-')))
process.env.BATON_BIN_OPENCODE = '/usr/bin/false'
const real = Date.now
let skew = 0
Date.now = () => real() + skew
const dir = join(home, 'site')
mkdirSync(dir)

type Answer = [status: number, body: object, headers?: Record<string, string>]
const WORKS: Answer = [200, { choices: [{ message: { tool_calls: [{ id: '1', type: 'function', function: { name: 'ping', arguments: '{"ok":true}' } }] }, finish_reason: 'tool_calls' }] }]
const TALKS: Answer = [200, { choices: [{ message: { content: 'привет' }, finish_reason: 'stop' }] }]
const POOR: Answer = [402, { error: { message: 'Insufficient balance' } }]
const refuse = (status: number, message: string, headers?: Record<string, string>): Answer => [status, { error: { message } }, headers]

let answers: Record<string, Answer> = {}
let asked: string[] = []
const service = createServer(async (req, res) => {
  let text = ''
  for await (const chunk of req) text += chunk
  const { model } = JSON.parse(text)
  asked.push(model)
  const [status, body, headers = {}] = answers[model] ?? WORKS
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
})

let server: Server
const run = async () => { server = await start({ port: 0 }) }
before(async () => {
  await new Promise<void>(done => service.listen(0, '127.0.0.1', done))
  const baseUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`
  const provider = (name: string, ...models: string[]) => ({ type: 'openai', name, baseUrl, models: Object.fromEntries(models.map(id => [id, { id }])) })
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    providers: { shop: provider('Лавка', 'picture-image', 'top', 'low'), other: provider('Другая', 'middle') },
    chains: { best: ['shop/top', 'other/middle'] }, limits: { choice: 'best' },
    agents: { pool: { type: 'opencode', model: 'baton/best' }, sh: { type: 'command', command: ['true'] } }, teams: { default: ['pool'] },
  }))
  writeFileSync(join(home, 'ratings.json'), JSON.stringify({ at: Date.now(), models: { top: { code: 80, in: 1, out: 1 }, middle: { code: 60, in: 1, out: 1 }, low: { code: 20, in: 1, out: 1 } } }))
  await run()
})
beforeEach(async () => {
  answers = {}
  asked = []
  skew = 0
  await call('POST', 'heal', {})
})
after(async () => {
  await server.close()
  service.close()
  rmSync(home, { recursive: true, force: true })
})

async function call(method: string, path: string, body?: object): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/${path}`, {
    method, headers: { authorization: `Bearer ${readFileSync(join(home, 'token'), 'utf8')}` }, body: body && JSON.stringify(body),
  })
  return response.json()
}
const doctor = (id: string) => call('POST', `providers/${id}/test`, { one: true })

/** The same model in the four places where the owner and baton look. */
async function seen(ai: string) {
  const [graph, ais, state] = [await call('GET', 'graph'), await call('GET', `ais?project=${encodeURIComponent(dir)}`), await call('GET', 'state')]
  return {
    graph: graph.spare.ais.find(({ id }: any) => id === `model:${ai}`)?.short,
    table: ais.offers.find((offer: any) => offer.ai === ai).now,
    status: state.chains[0].models.find(({ id }: any) => id === ai)?.state,
    chosen: ais.who.some((who: any) => who.ai === ai),
  }
}
const FREE = { graph: '', table: '', status: 'ok', chosen: true }

test('no money is seen everywhere, also after a restart and when the pause is over, until a check succeeds', async () => {
  assert.deepEqual(await seen('shop/top'), FREE)
  answers = { top: POOR, low: POOR }
  const { results } = await doctor('shop')
  assert.deepEqual(results.map(({ model, ok, error }: any) => [model, ok, error.kind]), [['top', false, 'billing']], 'a model for pictures is not asked to talk')
  const POORER = { graph: 'нет денег', table: 'кончились деньги', status: 'down', chosen: false }
  assert.deepEqual(await seen('shop/top'), POORER)
  assert.equal((await seen('shop/low')).table, 'кончились деньги')

  await server.close()
  await run()
  assert.deepEqual(await seen('shop/top'), POORER)
  skew = 13 * 3_600_000
  assert.deepEqual(await seen('shop/top'), POORER)

  answers = {}
  await doctor('shop')
  assert.deepEqual(await seen('shop/top'), FREE)
})

test('a refused key and a limit till a day', async () => {
  answers = { middle: refuse(401, 'Invalid API key') }
  await doctor('other')
  assert.deepEqual(await seen('other/middle'), { graph: 'нужен ключ', table: 'ключ не подошёл', status: 'down', chosen: false })
  answers = { top: refuse(429, 'Monthly limit reached', { 'retry-after': String(5 * 86_400) }), low: refuse(429, 'Monthly limit reached', { 'retry-after': String(5 * 86_400) }) }
  await doctor('shop')
  const { graph, table, chosen } = await seen('shop/top')
  assert.match(graph, /^до \d+ /)
  assert.match(table, /\d/)
  assert.equal(chosen, false)
})

test('one unfit model does not switch off its service, and one accident does not last', async () => {
  answers = { top: refuse(403, 'Forbidden') }
  await doctor('shop')
  assert.deepEqual(asked, ['top', 'low'], 'the second one is asked whether the key is really bad')
  assert.equal((await seen('shop/top')).graph, 'нужен ключ')
  assert.deepEqual([(await seen('shop/low')).table, (await call('GET', 'graph')).resources.find(({ key }: any) => key === 'provider:shop').state], ['', 'ok'])

  await call('POST', 'heal', {})
  answers = { 'picture-image': refuse(400, 'This model does not support chat'), low: TALKS, top: refuse(503, 'Service unavailable') }
  await call('POST', 'providers/shop/test', {})
  assert.deepEqual([(await seen('shop/low')).table, (await seen('shop/top')).status], ['', 'down'])
  skew = 16_000
  assert.deepEqual(await seen('shop/top'), FREE)
})

test('a service without money does not switch off the others that work through the same agent', async () => {
  const poor = { failure: { kind: 'billing', message: 'Все модели недоступны: закончились деньги', scope: 'provider' } }
  await call('POST', 'agents/pool/failed', poor)
  assert.deepEqual(await seen('other/middle'), FREE, 'the row of the service tells it')
  // A step has got the same answer.
  const store = openStore()
  new Health(store).fail('account:opencode:baton', { ...poor.failure, kind: 'billing', scope: 'provider' })
  store.close()
  assert.match((await seen('other/middle')).table, /\d/)
  skew = 2 * 3_600_000
  assert.deepEqual(await seen('shop/top'), FREE)
})

test('an agent that was refused in its own check is not free either', async () => {
  const tile = async () => { const { state, short } = (await call('GET', 'graph')).resources.find(({ key }: any) => key === 'agent:sh'); return [state, short] }
  assert.deepEqual(await tile(), ['ok', ''])
  await call('POST', 'agents/sh/failed', { failure: { kind: 'billing', message: 'out of credits', scope: 'provider' } })
  assert.deepEqual(await tile(), ['down', 'нет денег'])
  await call('POST', 'heal', { key: 'agent:sh' })
  await call('POST', 'agents/sh/failed', { failure: { kind: 'unknown', message: 'Остановлено', scope: 'none' } })
  assert.deepEqual(await tile(), ['ok', ''])
  assert.match((await call('POST', 'agents/sh/failed', { failure: { kind: 'valueOf', message: '' } })).error.message, /kind/)
  assert.match((await call('POST', 'agents/nobody/failed', {})).error.message, /nobody/)
})
