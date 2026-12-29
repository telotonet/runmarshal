import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Health, readFailure } from '../src/health.ts'
import { Store } from '../src/store.ts'
import type { Failure, FailKind } from '../src/types.ts'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function setup() {
  const clock = { now: 1_800_000_000_000 }
  const health = new Health(new Store(':memory:'), () => clock.now)
  const fail = (kind: FailKind, after?: number, key = 'k') => {
    const failure: Failure = { kind, message: kind, scope: 'model', ...(after !== undefined && { resetAt: clock.now + after }) }
    return health.fail(key, failure)
  }
  return { clock, health, fail }
}

test('pauses double up to the limit of each kind', () => {
  const expected: [FailKind, number[]][] = [
    ['rate', [20 * SECOND, 40 * SECOND, 80 * SECOND, 160 * SECOND, 5 * MINUTE, 5 * MINUTE]],
    ['network', [15 * SECOND, 30 * SECOND, MINUTE, 2 * MINUTE, 4 * MINUTE, 8 * MINUTE, 10 * MINUTE]],
    ['quota', [15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 3 * HOUR]],
    ['billing', [HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 12 * HOUR]],
    ['auth', [30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, 6 * HOUR]],
    ['model', [12 * HOUR, 12 * HOUR]],
    ['crash', [MINUTE, 2 * MINUTE, 4 * MINUTE, 8 * MINUTE, 16 * MINUTE, 30 * MINUTE]],
  ]
  for (const [kind, pauses] of expected) {
    const { clock, fail } = setup()
    for (const pause of pauses) {
      const row = fail(kind)
      assert.equal(row.until! - clock.now, pause, kind)
      assert.equal(row.exact, false)
      clock.now = row.until!
    }
  }
})

test('a time named by the service is used as is, within 32 days', () => {
  const { clock, fail, health } = setup()
  const row = fail('quota', 5 * DAY)
  assert.deepEqual([row.until! - clock.now, row.exact], [5 * DAY + 2 * SECOND, true])
  assert.equal(fail('quota', 90 * DAY, 'far').until! - clock.now, 32 * DAY)
  assert.equal(fail('quota', -DAY, 'past').until! - clock.now, 15 * MINUTE)
  assert.equal(health.until(['k', 'past', 'unseen']), row.until)
})

test('an expired pause is half-open: available, but down until a success', () => {
  const { clock, health, fail } = setup()
  const { until, since } = fail('rate')
  assert.equal(health.available(['other', 'k']), false)
  clock.now = until!
  assert.equal(health.available(['other', 'k']), true)
  assert.equal(health.until(['k']), undefined)
  assert.equal(health.rows()[0].state, 'down')
  assert.deepEqual([fail('rate').strikes, health.rows()[0].since, health.rows()[0].failedAt], [2, since, until])
  health.ok('k')
  assert.deepEqual([health.rows()[0].state, health.rows()[0].okAt], ['ok', clock.now])
  assert.equal(fail('rate').strikes, 1)
})

test('a burst of parallel failures is one strike', () => {
  const { fail } = setup()
  for (let i = 0; i < 5; i++) fail('rate')
  assert.equal(fail('rate').strikes, 1)
})

test('a late short failure does not shorten a known long pause, a newer exact time replaces it', () => {
  const { clock, health, fail } = setup()
  fail('quota', 5 * DAY)
  fail('network')
  fail('quota')
  assert.equal(health.until(['k']), clock.now + 5 * DAY + 2 * SECOND)
  fail('quota', HOUR)
  assert.equal(health.until(['k']), clock.now + HOUR + 2 * SECOND)
})

test('context, request and cancelled calls cool nothing', () => {
  const { health, fail } = setup()
  assert.equal(fail('context').state, 'ok')
  assert.equal(fail('request').state, 'ok')
  health.fail('k', { kind: 'unknown', message: 'cancelled', scope: 'none' })
  assert.deepEqual(health.rows(), [])
})

test('heal clears one key or all', () => {
  const { health, fail } = setup()
  for (const key of ['a', 'b', 'c']) fail('billing', undefined, key)
  health.heal('a')
  assert.deepEqual([health.available(['a']), health.available(['b'])], [true, false])
  health.heal()
  assert.equal(health.available(['b', 'c']), true)
})

test('a pause ends with time, but money and a key come back only from the owner or on the day that was named', () => {
  const { clock, health, fail } = setup()
  for (const kind of ['quota', 'rate', 'overloaded', 'billing', 'auth'] as const) fail(kind, undefined, kind)
  fail('billing', HOUR, 'budget')
  clock.now += 13 * HOUR
  assert.equal(health.available(['billing', 'auth']), true, 'a run may try')
  assert.deepEqual(['quota', 'rate', 'overloaded', 'budget', 'billing', 'auth'].map(key => health.down([key])?.kind), [undefined, undefined, undefined, undefined, 'billing', 'auth'])
  health.ok('billing')
  assert.equal(health.down(['billing', 'quota']), undefined)
})

test('a check of a service: whose refusal it is', () => {
  const { clock, health } = setup()
  const refusal = (kind: FailKind, scope: Failure['scope'] = 'provider') => ({ kind, message: kind, scope })
  const check = (model: string, failure?: Failure, at = clock.now) => ({ model, at, answered: !failure, failure })
  const down = () => health.rows().filter(({ state }) => state === 'down').map(({ key, kind }) => `${key} ${kind}`)

  health.checked('s', [check('a', refusal('auth')), check('b')])
  assert.deepEqual(down(), ['model:s/a auth'], 'another model works, so the key is good')
  health.checked('s', [check('a', refusal('billing')), check('b', refusal('billing'))])
  assert.deepEqual(down(), ['model:s/a auth', 'provider:s billing'])
  health.checked('s', [check('a', refusal('request', 'none')), check('c', refusal('model', 'model'))])
  assert.deepEqual(down(), ['model:s/a auth', 'model:s/c model', 'provider:s billing'])
  health.checked('s', [check('b', undefined, clock.now - 1)])
  assert.ok(down().includes('provider:s billing'), 'an answer to an older question proves nothing')
  clock.now += 1
  health.checked('s', [check('a')])
  assert.deepEqual(down(), ['model:s/c model'])
  // One accident is forgotten in seconds.
  health.checked('s', [check('d', refusal('overloaded', 'model'))])
  clock.now += 15 * SECOND
  assert.equal(health.down(['provider:s', 'model:s/d']), undefined)
})

test('a failure told by another process is taken only when it is one of ours', () => {
  assert.deepEqual(readFailure({ kind: 'billing', message: 'x', scope: 'provider', resetAt: 5, extra: 1 }), { kind: 'billing', message: 'x', scope: 'provider', resetAt: 5 })
  assert.equal(readFailure({ kind: 'auth', message: 'x', scope: 'all' })?.scope, 'none')
  for (const bad of [undefined, null, {}, { kind: 'toString', message: 'x' }, { kind: 'billing' }]) assert.equal(readFailure(bad), undefined)
})
