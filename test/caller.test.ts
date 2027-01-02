import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = process.env.HOME = process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-caller-'))
const { Caller } = await import('../src/caller.ts')
const { loadConfig } = await import('../src/config.ts')
const { Outbox } = await import('../src/outbox.ts')
const { Store } = await import('../src/store.ts')
const { saveSecret } = await import('../src/vault.ts')
after(() => rmSync(home, { recursive: true, force: true }))

test('the owner is called once about what has waited for a few minutes, and a work project keeps its words to itself', async () => {
  const said: string[] = []
  const server = createServer(async (req, res) => { let text = ''; for await (const piece of req) text += piece; said.push(JSON.parse(text).text); res.end('{"ok":true}') }).listen(0, '127.0.0.1')
  await new Promise(done => server.once('listening', done))
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    agents: { sh: { type: 'command', command: ['true'] } }, teams: { default: ['sh'] }, crews: { own: { name: 'Свой', project: join(home, 'own') }, corp: { name: 'Платежи', project: join(home, 'corp') } }, trackers: { jira: { type: 'jira', url: 'https://jira.corp.example', token: 'env:X' } }, projects: { [join(home, 'corp')]: { work: true } },
  }))
  loadConfig()
  const store = new Store(join(home, 'db')), outbox = new Outbox(store)
  let now = 1_000_000
  const caller = new Caller(store, outbox, undefined, () => now), put = (id: string, title: string, crew: string) => store.putDoc('out', id, { id, title, text: '', crew, post: { kind: 'chat', to: '@a' }, state: 'asks', at: now })
  try {
    put('a', 'Сообщение @a', 'own')
    await caller.tick()
    now += 10 * 60_000
    await caller.tick()
    assert.deepEqual(said, [], 'Telegram is not connected')

    const { id } = saveSecret(store, [], { name: 'bot', env: 'BOT', value: '123:abcdefghijklmnop' })
    store.putDoc('service', 'tg', { id: 'tg', type: 'telegram', name: 'Telegram', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: `vault:${id}`, chat: '1', at: now })
    await caller.tick()
    now += 60_000
    put('b', 'Комментарий в PAY-1', 'corp')
    await caller.tick()
    assert.deepEqual(said, [], 'the owner may be at the page')
    now += 4 * 60_000
    await caller.tick()
    await caller.tick()
    assert.deepEqual(said.splice(0), ['Ждут вас:\n• Сообщение @a\n• Платежи: нужно ваше решение'])
    store.putDoc('run', 'r', { id: 'r', crew: 'own', state: 'asks', at: 0, steps: [], by: {}, ticket: { key: 'PAY-1', title: 'CORP-TITLE', tracker: 'jira' } })
    await caller.tick()
    now += 4 * 60_000
    await caller.tick()
    assert.deepEqual(said, ['Ждут вас:\n• Свой: нужно ваше решение'], 'a ticket of a company is not told either')
  } finally { await caller.close(); await outbox.close(); store.close(); server.close() }
})
