import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getConfig } from '../src/config.ts'
import { keepKey, Passes } from '../src/passes.ts'
import type { Service } from '../src/services.ts'
import type { Secret } from '../src/vault.ts'
import { company } from './company.ts'
import { folder, world } from './world.ts'

test('a key that is not taken any more is seen, and the new one goes to everything that had the old one', async t => {
  const co = await company(), { store } = world({}, { crews: { app: { name: 'П', project: folder() } } })
  t.after(() => co.close())
  const one = keepKey(store, 'jira', 'Jira', 'jira.a', 'first-key-of-jira-01'), two = keepKey(store, 'gitlab', 'GitLab', 'git.a', 'first-key-of-gitlab-01')
  assert.notEqual(one.env, two.env)
  Object.assign(getConfig(), { trackers: { jira: { type: 'jira', url: co.url, token: `vault:${one.id}` } } })
  store.putDoc('service', 'gl', { id: 'gl', type: 'gitlab', name: 'GitLab', url: co.url, token: `vault:${two.id}`, at: 1 })
  store.putDoc('service', 'chat', { id: 'chat', type: 'rocketchat', name: 'Чат', url: co.url, token: `vault:${two.id}`, at: 1 })
  let unlocked = 0
  const passes = new Passes(store, () => unlocked++)
  await passes.visit()
  assert.deepEqual(passes.all(), { gl: { until: Date.parse('2030-03-12') } })

  co.refused = ['first-key-of-gitlab-01']
  await passes.visit()
  assert.match(passes.all().gl.locked!, /GitLab не принял ключ/)
  assert.match(passes.all().chat.locked!, /Чат не принял ключ/)
  co.down = true
  await passes.visit()
  assert.ok(passes.all().gl.locked, 'silence changes nothing')
  co.down = false

  await assert.rejects(passes.renew('gl', 'wrong'), /не принял ключ/)
  assert.deepEqual([store.docs<Secret>('secret').length, unlocked], [2, 0])
  await passes.renew('gl', 'second-key-of-gitlab-02')
  const [gl, chat] = ['gl', 'chat'].map(id => store.doc<Service>('service', id)!)
  assert.equal(gl.token, chat.token)
  assert.notEqual(gl.token, `vault:${two.id}`)
  assert.deepEqual([store.docs<Secret>('secret').length, unlocked, passes.all()], [2, 1, { gl: { until: Date.parse('2030-03-12') } }])
  await passes.visit()
  assert.equal(passes.all().gl.locked, undefined)
  await passes.close()
})
