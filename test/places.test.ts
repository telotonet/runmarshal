import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
import { getConfig } from '../src/config.ts'
import { Health } from '../src/health.ts'
import { livingLinks, policyOf } from '../src/policy.ts'
import { ensureToken, start, startServer } from '../src/server.ts'
import type { Server } from '../src/server.ts'
import { openStore } from '../src/store.ts'
import type { Store } from '../src/store.ts'

// Where the owner has put the circles, and the crews of one project that know each other by themselves.

delete process.env.BATON_TASK
const home = process.env.BATON_HOME = realpathSync(mkdtempSync(join(tmpdir(), 'baton-keep-')))
process.env.HOME = join(home, 'home')
const [shop, inner, other] = ['shop', 'shop/site', 'other'].map(name => join(home, 'home', name)) as [string, string, string]
for (const path of [shop, inner, other]) mkdirSync(path, { recursive: true })
const agents = { opus: { type: 'claude', name: 'Opus' }, cx: { type: 'codex', name: 'Codex' } }
const write = (value: object) => writeFileSync(join(home, 'config.json'), JSON.stringify({ agents, ...value }))

const file = join(home, 'test.db')
let store: Store, server: Server, token: string, page: string
const runner = { tick() {}, ais: () => ({ choice: 'off', money: 0, source: '', who: [], looks: {}, offers: [] }) }
const open = async () => { store = openStore(file); server = await startServer({ store, health: new Health(store), engine: {}, protocols: {}, runner } as any, { port: 0 }) }
const close = async () => { await server.close(); store.close() }
async function call(method: string, path: string, body?: unknown, by = page): Promise<{ status: number, body: any }> {
  const answer = await fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { authorization: `Bearer ${by}`, 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }) })
  return { status: answer.status, body: await answer.json() }
}
const enter = async () => {
  const { url } = (await call('POST', '/api/ui', undefined, token)).body
  page = (await call('POST', '/ui/login', { code: new URL(url).hash.slice(1) })).body.token
}
before(async () => {
  write({})
  token = ensureToken()
  await open()
  await enter()
})
after(close)
beforeEach(() => {
  write({})
  store.dropPlaces()
  for (const id of ['shop', 'site', 'other', 'a', 'b', 'c']) store.forgetCrew(id)
})

const places = async () => (await call('GET', '/api/graph')).body.places

test('the service keeps the places over a restart, only for the page, and what is untouched never moves the placed', async () => {
  write({ crews: { a: { name: 'A', project: shop }, b: { name: 'B', project: other } } })
  assert.equal((await call('PUT', '/api/places', { placed: { a: [10, -20], 'a/reviewer': [5, 6], 'resource:agent:opus': [1, 2] }, stood: { 'a/lead': [0, 0], b: [300, 0] } })).status, 200)
  await close()
  await open()
  await enter()
  assert.deepEqual(await places(), { a: [10, -20, 1], 'a/reviewer': [5, 6, 1], 'a/lead': [0, 0], b: [300, 0], 'resource:agent:opus': [1, 2, 1] })
  await call('PUT', '/api/places', { placed: { b: [400, 0] }, stood: { a: [0, 0], 'b/lead': [7, 7] } })
  assert.deepEqual(await places(), { a: [10, -20, 1], 'a/reviewer': [5, 6, 1], b: [400, 0, 1], 'b/lead': [7, 7], 'resource:agent:opus': [1, 2, 1] })
  assert.equal((await call('GET', '/api/graph', undefined, token)).body.places, undefined, 'an agent does not see them')
  for (const [method, path] of [['PUT', '/api/places'], ['DELETE', '/api/places'], ['DELETE', '/api/places/a']]) assert.equal((await call(method!, path!, method === 'PUT' ? {} : undefined, token)).status, 403)

  assert.equal((await call('DELETE', '/api/places/a')).status, 200)
  assert.deepEqual(Object.keys(await places()).sort(), ['b', 'b/lead', 'resource:agent:opus'])
  assert.equal((await call('DELETE', '/api/places')).status, 200)
  assert.deepEqual(await places(), {})
})

test('places: only numbers, not too many, and of nobody who is not there', async () => {
  write({ crews: { a: { name: 'A', project: shop }, ab: { name: 'AB', project: other } } })
  for (const placed of [{ a: [1] }, { a: [1, 'x'] }, { a: [1, null] }, { a: [1, 1e9] }, { a: 5 }, [], 'x', null, { ['a/'.padEnd(400, 'x')]: [1, 1] },
    Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`a/${i}`, [i, i]]))]) assert.equal((await call('PUT', '/api/places', { placed })).status, 400, JSON.stringify(placed).slice(0, 60))
  await call('PUT', '/api/places', { placed: { ghost: [1, 1], 'ghost/lead': [1, 1], 'resource:agent:ghost': [1, 1], a: [1, 1], ab: [2, 2], 'a/reviewer': [3, 3], 'a/builder:gone': [4, 4] } })
  assert.deepEqual(Object.keys(store.places()).sort(), ['a', 'a/builder:gone', 'a/reviewer', 'ab'])
  assert.deepEqual(Object.keys(await places()).sort(), ['a', 'a/reviewer', 'ab'], 'only of those who are on the graph')

  assert.equal((await call('DELETE', '/api/crews/a')).status, 200)
  assert.deepEqual(store.places(), { ab: [2, 2, 1] }, 'a crew that is gone leaves no places')

  for (let i = 0; i < 3; i++) await call('PUT', '/api/places', { placed: Object.fromEntries(Array.from({ length: 300 }, (_, nth) => [`ab/${i}-${nth}`, [i, nth]])) })
  assert.equal(Object.keys(store.places()).length, 500)
  assert.ok('ab/2-299' in store.places() && !('ab/0-0' in store.places()), 'the oldest are forgotten')
})

const linked = () => livingLinks(getConfig(), store).map(({ from, to }) => `${from}>${to}`).sort()
const make = (body: object) => call('POST', '/api/crews', body, token)

test('crews of one project are linked when they are made, and what the owner has parted stays parted', async () => {
  const alias = join(home, 'home', 'alias')
  symlinkSync(shop, alias)
  assert.equal((await make({ project: shop, name: 'a' })).body.mates, undefined)
  assert.equal((await make({ project: other, name: 'other' })).body.mates, undefined)
  assert.equal((await make({ project: alias, name: 'b' })).body.mates, 'Это один проект с «a»: команды в курсе дел друг друга.')
  assert.equal((await make({ project: inner, name: 'c' })).body.mates, 'Это один проект с «a», «b»: команды в курсе дел друг друга.')
  assert.deepEqual(linked(), ['a>b', 'a>c', 'b>a', 'b>c', 'c>a', 'c>b'])
  const { links } = (await call('GET', '/api/graph')).body
  assert.ok(links.length === 6 && links.every(({ note }: any) => note === 'Один проект'))

  for (const { id, from, to } of links) if ([from, to].sort().join() === 'a,b') assert.equal((await call('DELETE', `/api/links/${id}`)).status, 200)
  const again = await make({ project: shop, name: 'b', duty: 'сайт' })
  assert.deepEqual([again.body.created, again.body.mates], [false, undefined])
  assert.deepEqual(linked(), ['a>c', 'b>c', 'c>a', 'c>b'])
})

test('a link that nobody asked for never brings a ban and never shows anything to a banned AI', async () => {
  await make({ project: shop, name: 'a', exclude: ['agent:opus'] })
  const { mates } = (await make({ project: shop, name: 'b' })).body
  assert.equal(mates, 'В том же проекте «a», но запреты разные, поэтому команды не связаны полностью. Свяжите сами, если запреты могут стать общими.')
  assert.deepEqual(linked(), ['b>a'], 'the stricter one knows of the other')
  const bans = (crew: string) => policyOf(getConfig(), { crew, linked: store.linkedTo(crew).map(({ from }) => from) }).exclude
  assert.deepEqual([bans('a'), bans('b')], [['agent:opus'], []])
  assert.deepEqual((await call('GET', '/api/graph')).body.links.map(({ from, to }: any) => `${from}>${to}`), ['b>a'])

  // The bans become the same, and then differ again.
  await call('PUT', '/api/crews/b/exclude', { add: ['agent:opus'] }, token)
  assert.deepEqual(linked(), ['a>b', 'b>a'])
  await call('PUT', '/api/crews/a/exclude', { add: ['agent:cx'] }, token)
  assert.deepEqual(linked(), ['b>a'])
  assert.deepEqual(bans('b'), ['agent:opus'], 'and b has somebody to work with')

  // The owner links them himself: now it is a link like any other.
  await call('POST', '/api/links', { from: 'a', to: 'b' })
  assert.deepEqual([linked(), bans('b').sort()], [['a>b', 'b>a'], ['agent:cx', 'agent:opus']])
})

test('one half of a link sleeps: with the other one the owner takes away both', async () => {
  await make({ project: shop, name: 'a', exclude: ['agent:opus'] })
  await make({ project: shop, name: 'b' })
  const [link] = (await call('GET', '/api/graph')).body.links
  await call('DELETE', `/api/links/${link.id}`)
  await call('PUT', '/api/crews/a/exclude', { remove: ['agent:opus'] }, token)
  assert.deepEqual([linked(), store.links()], [[], []])
})

test('a personal folder around a work project hears nothing of it', async () => {
  write({ projects: { [inner]: { work: true, allow: ['opus'] } } })
  await make({ project: shop, name: 'a' })
  await make({ project: inner, name: 'c' })
  assert.deepEqual(linked(), ['a>c'])
})

test('crews from before are linked once when the service starts', async () => {
  await close()
  const crews = { a: { name: 'A', project: shop }, b: { name: 'B', project: shop }, c: { name: 'C', project: inner }, other: { name: 'O', project: other } }
  write({ agents: {}, crews }) // nobody whose sign-in the service would look at
  const db = () => openStore(join(home, 'baton.db'))
  let own = db()
  own.addLink({ id: 'mine', from: 'a', to: 'c', createdAt: 1 }) // the owner wanted it in one direction
  own.close()
  await (await start({ port: 0 })).close()
  own = db()
  assert.deepEqual(own.links().map(({ from, to, note }) => `${from}>${to} ${note}`).sort(), ['a>b Один проект', 'a>c undefined', 'b>a Один проект', 'b>c Один проект', 'c>b Один проект'])
  for (const { id, from, to } of own.links()) if ([from, to].sort().join() === 'a,b') own.removeLink(id)
  own.close()
  await (await start({ port: 0 })).close()
  own = db()
  assert.equal(own.links().length, 3, 'not made again')
  own.close()
  await open()
})

test('a database from before gets what the links and places need', () => {
  const old = join(home, 'old.db'), sqlite = process.getBuiltinModule('node:sqlite'), db = new sqlite.DatabaseSync(old)
  db.exec(`create table links (id text primary key, "from" text not null, "to" text not null, note text, createdAt integer not null, at integer, unique ("from", "to")); insert into links values ('l', 'a', 'b', null, 1, null)`)
  db.close()
  const own = openStore(old)
  assert.deepEqual(own.links(), [{ id: 'l', from: 'a', to: 'b', createdAt: 1 }])
  own.addLink({ id: 'k', from: 'b', to: 'a', createdAt: 2, auto: true })
  assert.deepEqual([own.linkedTo('b').length, own.linkedTo('a').length, own.links().length], [1, 0, 2])
  own.close()
})
