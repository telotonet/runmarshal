import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { describeAis } from '../src/ais.ts'
import { addCost, costOf, freeOf, isPlan, markOf, modelNamed, offersOf, order, priceOf, rate, recordsOf, spent, UNCONFIRMED, whyOf, windowsOf } from '../src/choice.ts'
import type { Knob, Need, Offer } from '../src/choice.ts'
import { planModels } from '../src/agents/plans.ts'
import { aiOf, getConfig, updateConfig } from '../src/config.ts'
import { readPlan } from '../src/crew.ts'
import { buildGraph } from '../src/graph.ts'
import { agentAllowed, policyOf } from '../src/policy.ts'
import { keepRatings, nameOf, parseCatalogue, readRatings, refresh } from '../src/ratings.ts'
import type { Ratings } from '../src/ratings.ts'
import type { AgentEvent, Config, Failure, Leg, Limits, Task } from '../src/types.ts'
import { DONE, end, failed, folder, hang, MINUTE, say, temp, world } from './world.ts'
import type { Script } from './world.ts'

// ---------- marks and prices ----------

const row = (id: string, code: number | null, input: string, output: string, more: object = {}) => ({
  id, context_length: 200_000, pricing: { prompt: input, completion: output, input_cache_read: '0' }, architecture: { input_modalities: ['text'] },
  benchmarks: { artificial_analysis: { coding_agent_index: code, intelligence_index: code } }, ...more,
})
const file = join(temp, 'ratings.json')
const many = Array.from({ length: 120 }, (_, i) => row(`x/filler-${i}`, null, '0.000001', '0.000002'))
const answers = (body: unknown, init?: ResponseInit) => (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), init)) as typeof fetch
const forget = () => rmSync(file, { force: true })

test('one model has one name under every service', () => {
  assert.deepEqual(['zai-org/GLM-5.3', 'gpuai/glm-5.3', 'GLM 5.3', 'openai/glm-5.3#high'].map(nameOf), Array(4).fill('glm-5-3'))
})

test('a catalogue: prices per million, gaps stay gaps, other prices of the same model are skipped', () => {
  const models = parseCatalogue({ data: [
    row('a/one', 61.5, '0.000001', '0.000004'), row('a/one:free', 1, '0', '0'), row('~a/one', 1, '0', '0'),
    row('a/two', null, '-1', 'x', { architecture: { input_modalities: ['text', 'image'] } }), { id: 5 }, { id: 'a/bare' },
  ] })
  assert.deepEqual(models.one, { code: 61.5, general: 61.5, in: 1, out: 4, cached: undefined, context: 200_000, images: false })
  assert.deepEqual([models.two.code, models.two.in, models.two.out, models.two.images], [undefined, undefined, undefined, true])
  assert.deepEqual(Object.keys(models), ['one', 'two', 'bare'])
  assert.deepEqual(parseCatalogue('garbage'), {})
})

test('marks are kept in a private file, and a bad answer does not spoil them', async () => {
  forget()
  let asked: [string, RequestInit | undefined] | undefined
  const get = (async (url: string, init?: RequestInit) => { asked = [url, init]; return new Response(JSON.stringify({ data: [...many, row('a/one', 60, '0', '0')] })) }) as typeof fetch
  assert.equal(await refresh(get), true)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(readRatings()?.models.one.code, 60)
  assert.deepEqual([asked![0], Object.keys(asked![1]!)], ['https://openrouter.ai/api/v1/models', ['signal']], 'nothing about the owner is sent')
  const offline = (async () => { throw new Error('no network') }) as typeof fetch
  for (const bad of [offline, answers('<html>'), answers({ data: many.slice(0, 5) }), answers({}, { status: 500 }), answers({ data: many }, { headers: { 'content-length': '99999999' } })]) {
    assert.equal(await refresh(bad), false)
    assert.equal(readRatings()?.models.one.code, 60, 'the old marks stay')
  }
})

test('a catalogue that has lost its marks, is endless or has nonsense in it does not get in', async () => {
  forget()
  assert.equal(await refresh(answers({ data: [...many, row('a/one', 60, '0', '0'), row('a/two', 50, '0', '0')] })), true)
  assert.equal(await refresh(answers({ data: many })), false, 'the prices are here, the marks are gone')
  let read = 0
  const endless = new ReadableStream({ pull(controller) { read++; controller.enqueue(new Uint8Array(1_000_000).fill(32)) } })
  assert.equal(await refresh((async () => new Response(endless)) as typeof fetch), false)
  assert.ok(read < 30, `${read} MB`)
  assert.equal(readRatings()?.models.one.code, 60)
  assert.equal(await refresh(answers({ data: [...many, null, 5, row('a/one', 60, '0', '0'), row('a/mad', 99_999, '0', '0')] })), true, 'one bad row does not spoil the rest')
  assert.deepEqual([readRatings()?.models.mad.code, readRatings()?.models.one.code], [undefined, 60])
  for (const bad of ['null', '[]', '{}', '{"at":1,"models":[]}', '{"at":1,"models":null}']) {
    writeFileSync(file, bad)
    assert.equal(readRatings(), undefined, bad)
  }
})

test('marks from the future are asked for anew', async () => {
  world({})
  writeFileSync(file, JSON.stringify({ at: Date.now() + 400 * 24 * 60 * MINUTE, models: { old: { code: 1 } } }))
  let count = 0
  const keeper = keepRatings((async () => { count++; return new Response(JSON.stringify({ data: many })) }) as typeof fetch)
  await keeper.ready()
  keeper.close()
  assert.equal(count, 1)
})

test('the first marks are waited for, the old ones are not, and the owner may forbid asking', { timeout: 10_000 }, async () => {
  world({})
  forget()
  let count = 0
  const get = (async () => { count++; return new Response(JSON.stringify({ data: many })) }) as typeof fetch
  const keeper = keepRatings(get)
  await keeper.ready()
  assert.ok(readRatings(), 'the first ones are here')
  await keeper.ready()
  assert.equal(count, 1, 'not asked twice a day')
  keeper.close()

  writeFileSync(file, JSON.stringify({ at: Date.now() - 3 * 24 * 60 * MINUTE, models: { old: { code: 1 } } }))
  const slow = keepRatings((() => new Promise(() => {})) as typeof fetch)
  await slow.ready()
  assert.equal(readRatings()?.models.old.code, 1, 'does not wait when there is something')
  slow.close()

  const down = keepRatings((async () => { count++; throw new Error('no network') }) as typeof fetch)
  await down.ready()
  await down.ready()
  assert.equal(count, 2, 'after a failure it does not ask at once again')
  down.close()

  world({}, { ratings: false })
  forget()
  const off = keepRatings(get)
  await off.ready()
  assert.deepEqual([count, existsSync(file)], [2, false])
  off.close()
})

const RATINGS: Ratings = { at: Date.now(), models: {
  'claude-opus-4-9': { code: 70, in: 5, out: 25 }, 'claude-opus-4-10': { code: 80, in: 5, out: 25 },
  top: { code: 80, in: 10, out: 50, cached: 1 }, middle: { code: 65, in: 1, out: 4, cached: 0.1 }, small: { code: 50, in: 0.1, out: 0.4, cached: 0.01 }, eyes: { code: 60, in: 2, out: 8, cached: 0.2, images: true },
} }

test('prices: the own one is exact, a foreign one is about, and the cache is not free by a gap', () => {
  assert.equal(rate(RATINGS, 'opus')?.code, 80, 'opus is the newest, by number and not by letter')
  assert.equal(rate(RATINGS, 'constructor'), undefined)
  assert.deepEqual(priceOf(RATINGS, 'x/middle'), { in: 1, out: 4, cached: 0.1, about: true })
  assert.deepEqual(priceOf(RATINGS, 'middle', { input: 2, output: 6 }), { in: 2, out: 6, cached: 0.2 })
  assert.equal(priceOf(RATINGS, 'opus')?.cached, 5)
  const usage = { input: 1_000_000, output: 100_000, cached: 500_000 }
  assert.deepEqual(spent(RATINGS, { model: 'middle', spec: { cost: { input: 2, output: 6 } } as any }, usage), { usd: 1.7 })
  assert.deepEqual(spent(RATINGS, { model: 'nobody', spec: {} as any }, usage), { usd: 0, unknown: true })
  assert.deepEqual(spent(RATINGS, { model: 'middle:free', spec: {} as any }, usage), { usd: 0, unknown: true }, 'the catalogue has the price of another one')
  assert.deepEqual(addCost({ usd: 1 }, { usd: 0, unknown: true }), { usd: 1, unknown: true })
  assert.deepEqual(addCost({ usd: 1 }, { usd: 2, about: true }), { usd: 3, about: true })
  assert.deepEqual([addCost(undefined, { usd: 1 }), addCost(undefined, undefined)], [{ usd: 1 }, undefined])
})

test('a model is known by any of its names, and never by the name of another', () => {
  const marks: Ratings = { at: 1, models: { 'claude-opus-5-6': { code: 60, in: 4, out: 20 }, 'claude-sonnet-5': { code: 50 }, 'claude-fable-1': { code: 55 }, 'glm-5-3': { code: 40, in: 1, out: 2 }, 'glm-5-3-air': { code: 20 } } }
  const code = (model: string) => rate(marks, model)?.code
  for (const name of ['opus', 'opus[1m]', 'claude-opus-5-6[1m]', 'claude-opus-5-6-20261221', 'claude-opus-5-6@20261221', 'us.anthropic.claude-opus-5-6-v1:0', 'github-copilot/claude-opus-5.6', 'claude-opus-5.6:batch']) assert.equal(code(name), 60, name)
  assert.deepEqual(['opusplan', 'fable', 'z-ai/glm-5.3:free', 'glm-5.3-air'].map(code), [50, 55, 40, 20])
  for (const name of ['glm-5.3-flash', 'claude-opus-5-7', 'gpt-5-20261221', 'best']) assert.equal(code(name), undefined, name)
  assert.equal(priceOf(marks, 'glm-5.3:free'), undefined, 'another price')

  world({}, { providers: { shop: { type: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models: { mine: { id: 'z-ai/glm-5.3' } } } } })
  const named = (reference: string) => modelNamed(getConfig(), marks, reference)
  assert.deepEqual(['shop/mine', 'baton/shop/mine', 'opus[1m]', 'baton/best'].map(named), ['glm-5-3', 'glm-5-3', 'claude-opus-5-6', 'baton/best'])
})

test('a subscription is what is not paid by tokens', () => {
  assert.ok(isPlan({ type: 'claude' }))
  assert.ok(isPlan({ type: 'opencode', model: 'github-copilot/x' }))
  assert.ok(!isPlan({ type: 'claude', env: { ANTHROPIC_API_KEY: 'x' } }))
  assert.ok(!isPlan({ type: 'opencode', model: 'baton/best' }))
  assert.ok(!isPlan({ type: 'opencode', model: 'openai/x', byKey: true }))
  const windows = [{ name: '5h', used: 0.1 }, { name: 'week', used: 0.2 }, { name: 'week opus', used: 0.9 }]
  assert.deepEqual(windowsOf(windows, 'claude-sonnet-5').map(({ name }) => name), ['5h', 'week'])
  assert.equal(windowsOf(windows, 'opus').length, 3)
  assert.equal(windowsOf(windows).length, 3, 'nobody knows the model, so all of them')
})

// ---------- the order ----------

const offer = (ai: string, code?: number, usd = 1, more: Partial<Offer> = {}): Offer =>
  ({ ai, name: ai, model: ai, code, price: { in: usd, out: usd * 4, cached: usd / 10 }, ...more })
const OFFERS = [offer('top', 80, 10), offer('good', 76, 2), offer('middle', 65, 1), offer('small', 50, 0.1)]
const good = (offers: Offer[], knob: Knob, need: Need) => order(offers, knob, need).good.map(({ ai }) => ai)
const rest = (offers: Offer[], knob: Knob, need: Need) => order(offers, knob, need).rest.map(({ ai }) => ai)

test('easy work goes to the cheapest that is good enough, hard work to the strong, and the knob moves the bar', () => {
  assert.equal(good(OFFERS, 'wise', { work: 'easy' })[0], 'small')
  assert.equal(good(OFFERS, 'best', { work: 'easy' })[0], 'middle')
  assert.equal(good(OFFERS, 'wise', { work: 'normal' })[0], 'middle')
  assert.deepEqual(good(OFFERS, 'wise', { work: 'hard' }), ['good', 'top'], 'two dozen dollars for four points are too much')
  assert.equal(good(OFFERS, 'best', { work: 'hard' })[0], 'top')
  assert.equal(good(OFFERS, 'save', { work: 'plan' })[0], 'middle')
  assert.equal(good(OFFERS, 'wise', { work: 'plan' })[0], 'good')
})

test('for a few cents more the stronger one is taken', () => {
  const close = [offer('a', 65, 1), offer('b', 78, 1.02)]
  assert.equal(good(close, 'wise', { work: 'normal' })[0], 'b')
  assert.equal(good(close, 'save', { work: 'easy' })[0], 'a', 'but not when saving on an easy part')
})

test('nobody without a mark is chosen, whoever is busy or cannot see comes after the rest', () => {
  const offers = [...OFFERS, offer('secret', undefined, 0.01)]
  assert.ok(!order(offers, 'wise', { work: 'easy' }).good.concat(order(offers, 'wise', { work: 'easy' }).rest).some(({ ai }) => ai === 'secret'))
  const busy = [offer('small', 50, 0.1, { until: 5 }), ...OFFERS.slice(0, 3)]
  assert.equal(good(busy, 'wise', { work: 'easy' })[0], 'middle')
  assert.equal(rest(busy, 'wise', { work: 'easy' }).at(-1), 'small')
  const seeing = [...OFFERS, offer('eyes', 60, 3, { images: true })]
  assert.deepEqual(good(seeing, 'wise', { work: 'normal', images: true }), ['eyes'])
})

test('whoever comes instead of a failed one is not weaker', () => {
  assert.deepEqual(good(OFFERS, 'wise', { work: 'easy', level: 'normal', failed: ['middle'] }), ['good', 'top'])
  assert.deepEqual(good(OFFERS, 'wise', { work: 'normal', failed: ['top'] }), [], 'nobody is stronger')
  assert.equal(rest(OFFERS, 'wise', { work: 'normal', failed: ['top'] })[0], 'top', 'so he goes on')
})

test('the author reviews himself only when there is nobody else', () => {
  assert.deepEqual(good(OFFERS, 'wise', { work: 'review', authors: ['good'] }), ['top'])
  assert.equal(rest(OFFERS.slice(1), 'best', { work: 'review', authors: ['good'] })[0], 'middle', 'a weaker stranger is better')
  assert.equal(rest([OFFERS[1]], 'wise', { work: 'review', authors: ['good'] })[0], 'good')
})

test('a subscription is nearly free until half of it is gone, and it always fits the money', () => {
  const plan = (left: number) => offer('plan', 80, 10, { plan: { left } })
  const full = costOf(offer('api', 80, 10), 'hard')
  assert.ok(Math.abs(costOf(plan(0.9), 'hard') / full - 0.05) < 1e-9)
  assert.ok(Math.abs(costOf(plan(0), 'hard') / full - 1) < 1e-9)
  assert.equal(good([...OFFERS, plan(0.9)], 'wise', { work: 'hard' })[0], 'plan')
  assert.deepEqual(good([...OFFERS, plan(0.9)], 'wise', { work: 'hard', budget: 0.01 }), ['plan'])
  assert.equal(rest(OFFERS, 'wise', { work: 'hard', budget: 0.01 })[0], 'small', 'nobody fits: the cheapest')
})

test('what the owner keeps for himself is gone from a plan from the start', () => {
  world({}, { agents: { cx: { type: 'codex', model: 'top' } }, teams: { default: ['cx'] }, reserve: 50 })
  const left = (used: number) => offersOf(getConfig(), ['cx'], { ...facts(getConfig()), windows: () => [{ name: 'week', used }] })[0].plan!.left
  assert.deepEqual([left(0), left(0.25), left(0.5), left(0.9)], [1, 0.5, 0, 0])
})

test('a plan is more than code: the general mark counts too, and the knob of saving asks for the strong where it matters', () => {
  const [coder, thinker] = [offer('coder', 70, 1, { general: 40 }), offer('thinker', 66, 1, { general: 70 })]
  assert.equal(good([coder, thinker], 'best', { work: 'plan' })[0], 'thinker')
  assert.equal(good([coder, thinker], 'best', { work: 'hard' })[0], 'coder')
  const cheap = offer('cheap', 68, 0.05)
  assert.deepEqual([good([...OFFERS, cheap], 'save', { work: 'hard' })[0], good([...OFFERS, cheap], 'save', { work: 'normal' })[0]], ['good', 'cheap'])
  assert.match(whyOf('hard', 'save'), /недорогой из сильных/)
  assert.notEqual(whyOf('hard', 'best'), whyOf('hard', 'save'))
})

test('own cases move a mark only a little', () => {
  const seen = (n: number, good: number) => markOf(offer('a', 60, 1, { record: { n, good } }))!
  assert.ok(seen(1, 0) > 58 && seen(1, 0) < 60)
  assert.ok(seen(20, 20) > 63 && seen(20, 20) < 65)
  assert.ok(seen(20, 5) < 55)
})

test('a record: a fix with one author is his failure, with several it is nobody\'s', () => {
  const step = (id: string, kind: Task['step'], more: Partial<Task> = {}) => ({ id, step: kind, state: 'done', prompt: '', ...more }) as Task
  const legs = (by: Record<string, string[]>) => ({ id }: Task) => (by[id] ?? []).map((agent, i) => ({ id: i, agent, outcome: 'done' }) as Leg)
  const root = { id: 'r', checks: [] } as unknown as Task
  const steps = [step('1', 'build'), step('2', 'build'), step('3', 'fix')]
  const records = (by: Record<string, string[]>, refused = false) => Object.fromEntries(recordsOf([{ root, steps }], legs(by), leg => leg.agent, () => refused))
  assert.deepEqual(records({ 1: ['a'], 2: ['a'], 3: ['a'] }), { a: { n: 2, good: 0 } })
  assert.deepEqual(records({ 1: ['a'], 2: ['b'], 3: ['b'] }), { a: { n: 1, good: 1 }, b: { n: 1, good: 1 } })
  assert.deepEqual(records({ 1: ['a'], 2: ['a'], 3: ['b'] }), { a: { n: 2, good: 0 } }, 'mended by another, as it is with the choice')
  steps.pop()
  assert.deepEqual([records({ 1: ['a'], 2: ['a'] }, true), records({ 1: ['a'], 2: ['b'] }, true)], [{ a: { n: 2, good: 0 } }, { a: { n: 1, good: 1 }, b: { n: 1, good: 1 } }])
})

// ---------- which AIs there are ----------

const providers = { shop: { name: 'Лавка', type: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models: { top: { id: 'top' }, middle: { id: 'middle', cost: { input: 1, output: 4 } }, small: { id: 'small' }, 'org/eyes': { id: 'org/eyes' }, tiny: { id: 'tiny', context: 8000 }, blind: { id: 'blind', tools: false }, embed: { id: 'text-embedding-3' }, secret: { id: 'secret' } } } }
const chains = { best: ['shop/middle', 'shop/small'] }
const facts = (config: Config, exclude: string[] = []) => ({ ratings: RATINGS, policy: policyOf(config, { task: { project: temp, exclude } }), until: () => undefined, windows: () => [] })

test('an AI is an agent, a ticked model of its subscription or a model of a service', () => {
  world({}, { providers, chains, agents: { pool: { type: 'opencode', model: 'baton/best' }, cx: { type: 'codex', model: 'top', account: 'me', models: ['middle'] } }, teams: { default: ['cx', 'pool'] } })
  const config = getConfig()
  assert.deepEqual(aiOf(config, 'cx/middle'), { base: 'cx', config: { ...config.agents.cx, model: 'middle', name: 'middle (Codex)', account: 'me' } })
  assert.equal(aiOf(config, 'cx/small'), undefined, 'the owner has not ticked it')
  assert.deepEqual([aiOf(config, 'shop/org/eyes')?.base, aiOf(config, 'shop/org/eyes')?.config.model, aiOf(config, 'shop/org/eyes')?.config.name], ['pool', 'baton/shop/org/eyes', 'org/eyes (Лавка)'])
  assert.deepEqual([aiOf(config, 'shop/none'), aiOf(config, 'none'), aiOf(config, 'constructor')], [undefined, undefined, undefined])
  assert.deepEqual(offersOf(config, ['cx', 'pool'], facts(config)).map(({ ai }) => ai), ['cx', 'cx/middle', 'shop/top', 'shop/middle', 'shop/small', 'shop/org/eyes', 'shop/secret'])
  assert.deepEqual(offersOf(config, ['cx'], facts(config)).map(({ ai }) => ai), ['cx', 'cx/middle'], 'no gateway in the team, no services')
  assert.equal(offersOf(config, ['pool'], facts(config)).find(({ ai }) => ai === 'shop/middle')?.price?.about, undefined)
})

test('a ban on a model, a service or an agent holds for a chosen AI too', () => {
  world({}, { providers, chains, agents: { pool: { type: 'opencode', model: 'baton/best' }, cx: { type: 'codex', models: ['middle'] } }, teams: { default: ['cx', 'pool'] } })
  const config = getConfig()
  const allowed = (ai: string, ...exclude: string[]) => agentAllowed(config, policyOf(config, { task: { project: temp, exclude } }), ai)
  assert.ok(allowed('shop/top') && allowed('cx/middle'))
  assert.ok(!allowed('shop/top', 'model:shop/top'), 'and not the default queue instead of it')
  assert.ok(!allowed('shop/top', 'provider:shop'))
  assert.ok(!allowed('shop/top', 'agent:pool'))
  assert.ok(!allowed('cx/middle', 'agent:cx'))
  assert.ok(!allowed('cx/middle', 'model:middle'))
})

// ---------- the crew ----------

const json = (value: unknown) => [say(`\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`), end]
const plan = (...steps: object[]): AgentEvent[] => json({ steps, done: ['Работает'] })
const REVIEW = json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })
const SERIOUS = json({ criteria: [{ n: 1, met: 'no', how: 'смотрел' }], findings: [{ serious: true, file: 'a.txt', text: 'теряются данные' }] })

/** A crew whose AIs are models behind the gateway. `made` answers for all of them by the kind of the step. */
function chosen(made: (ai: string, prompt: string, call: number) => AgentEvent[], limits: Limits = { choice: 'wise' }, more: Record<string, any> = {}, marks: Ratings['models'] = RATINGS.models, own?: Script, shop: object = providers) {
  writeFileSync(file, JSON.stringify({ at: Date.now(), models: marks }))
  const dir = folder()
  let call = 0
  const script = (ai: string): Script => own ?? (request => made(ai, request.prompt, ++call))
  const ais = ['pool', 'shop/top', 'shop/middle', 'shop/small', 'shop/org/eyes', 'shop/secret']
  const w = world(Object.fromEntries(ais.map(ai => [ai, script(ai)])), {
    providers: shop, chains, agents: { pool: { type: 'opencode', model: 'baton/best' } }, teams: { default: ['pool'] },
    crews: { site: { name: 'Сайт', project: dir, limits, ...more } },
  })
  w.runner.start()
  const steps = (id: string) => w.store.steps(id)
  const who = (id: string) => steps(id).flatMap(step => w.store.legs(step.id).map(leg => `${step.step} ${leg.agent}`))
  const why = (id: string) => steps(id).flatMap(step => w.store.legs(step.id).map(leg => leg.pick?.why))
  return { ...w, dir, steps, who, why }
}
const kind = (prompt: string) => /"steps"/.test(prompt) ? 'plan' : /"findings"/.test(prompt) ? 'review' : 'work'
const usual = (level?: string, more: object = {}) => (_ai: string, prompt: string) =>
  ({ plan: plan({ title: 'Часть', text: 'Сделай', level, ...more }), review: REVIEW, work: DONE })[kind(prompt)]!

test('a model of a service is carried by the first agent of the gateway that the owner lets in', () => {
  world({}, { providers, chains, agents: { pool: { type: 'opencode', model: 'baton/best' }, spare: { type: 'opencode', model: 'baton/best' } }, teams: { default: ['spare', 'pool'] } })
  const config = getConfig()
  const policy = policyOf(config, { task: { project: temp, exclude: ['agent:pool'] } })
  assert.deepEqual([aiOf(config, 'shop/top')?.base, aiOf(config, 'shop/top', policy)?.base], ['pool', 'spare'])
  assert.ok(agentAllowed(config, policy, 'shop/top'))
  assert.ok(offersOf(config, ['spare', 'pool'], facts(config, ['agent:pool'])).some(({ ai }) => ai === 'shop/top'))
})

test('the lead says how hard a part is, and garbage is an ordinary part', () => {
  const read = (step: object) => readPlan(`\`\`\`json\n${JSON.stringify({ steps: [{ text: 'x', ...step }], done: ['y'] })}\n\`\`\``).steps[0]
  assert.deepEqual([read({ level: 'hard', images: true }).level, read({ images: true }).images], ['hard', true])
  assert.deepEqual([read({ level: 'адская' }).level, read({}).level, read({ images: 'да' }).images], [undefined, undefined, undefined])
})

test('each part gets its own AI, and the reviewer is somebody else', async () => {
  for (const [level, builder] of [['easy', 'shop/small'], ['normal', 'shop/middle'], ['hard', 'shop/top']]) {
    const w = chosen(usual(level))
    const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
    await w.until(id, 'done')
    const [lead, build, review] = w.who(id)
    assert.deepEqual([lead, build], ['plan shop/top', `build ${builder}`])
    assert.notEqual(review.replace('review', 'build'), build)
    assert.match(w.why(id)[1]!, { easy: /простая/, normal: /обычная/, hard: /сложная/ }[level]!)
    assert.match(w.why(id)[2]!, /свежим взглядом/)
  }
})

test('without the choice, with a queue by hand and by the word of the owner nothing is chosen', async () => {
  const off = chosen(usual('hard'), {})
  const first = await off.runner.submit({ dir: off.dir, crew: 'site', prompt: 'сделай' })
  await off.until(first.id, 'done')
  assert.deepEqual(new Set(off.calls.map(({ agent }) => agent)), new Set(['pool']), 'as it was before')
  assert.ok(off.why(first.id).every(why => why === undefined))

  const pinned = chosen(usual('hard'), { choice: 'wise' }, { roles: { builder: { agents: ['shop/small'] } } })
  const second = await pinned.runner.submit({ dir: pinned.dir, crew: 'site', prompt: 'сделай' })
  await pinned.until(second.id, 'done')
  assert.equal(pinned.who(second.id)[1], 'build shop/small')
  assert.match(pinned.why(second.id)[1]!, /очереди/)

  const asked = chosen(usual('easy'))
  const third = await asked.runner.submit({ dir: asked.dir, crew: 'site', prompt: 'сделай', first: 'shop/org/eyes' })
  await asked.until(third.id, 'done')
  assert.equal(asked.who(third.id)[1], 'build shop/org/eyes')
})

test('a trifle has no plan and goes to the cheapest', async () => {
  const w = chosen(usual())
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'опечатка', mode: 'solo' })
  await w.until(id, 'done')
  assert.deepEqual(w.who(id), ['build shop/small'])
})

test('a picture is given to whoever sees', async () => {
  const w = chosen(usual('normal', { images: true }))
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  await w.until(id, 'done')
  assert.equal(w.who(id)[1], 'build shop/org/eyes')
  const named = chosen(usual('easy'))
  const task = await named.runner.submit({ dir: named.dir, crew: 'site', prompt: 'сделай как на макете.png' })
  await named.until(task.id, 'done')
  assert.equal(named.who(task.id)[0], 'plan shop/org/eyes')
})

test('the advice of the agent is heard, except for what is easy or too hard for his choice', async () => {
  const advice = { builder: { ai: 'shop/org/eyes', why: 'знает вёрстку' }, lead: { ai: 'shop/middle', why: 'читает по-русски' } }
  for (const [level, builder] of [['easy', 'shop/small'], ['normal', 'shop/org/eyes'], ['hard', 'shop/top']]) {
    const w = chosen(usual(level), { choice: 'wise' }, { advice })
    const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
    await w.until(id, 'done')
    assert.deepEqual(w.who(id).slice(0, 2), ['plan shop/middle', `build ${builder}`])
    if (level === 'normal') assert.equal(w.why(id)[1], 'Совет вашего агента: знает вёрстку')
  }
  const banned = chosen(usual('normal'), { choice: 'wise' }, { advice, exclude: ['model:shop/org/eyes'] })
  const { id } = await banned.runner.submit({ dir: banned.dir, crew: 'site', prompt: 'сделай' })
  await banned.until(id, 'done')
  assert.equal(banned.who(id)[1], 'build shop/middle', 'a ban is stronger')
})

test('after two red checks a stronger one goes on, and he does not begin with somebody else\'s session', async () => {
  let red = 0
  const w = chosen((ai, prompt) => {
    if (kind(prompt) !== 'work') return usual('easy')(ai, prompt)
    if (ai === 'shop/middle') writeFileSync(join(w.dir, 'fine'), '')
    else red++
    return DONE
  }, { choice: 'wise', redChecks: 5 }, { check: 'test -e fine' })
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  await w.until(id, 'done')
  assert.equal(red, 2)
  assert.deepEqual(w.who(id).filter(name => name.startsWith('build')), ['build shop/small', 'build shop/small', 'build shop/middle'])
  assert.match(w.why(id)[3]!, /Сменил прежний ИИ: проверка не прошла дважды/)
  const changed = w.calls.find(({ agent, prompt }) => agent === 'shop/middle' && kind(prompt) === 'work')!
  assert.equal(changed.resume, undefined)
})

test('whoever ends twice without a word that it is ready is replaced', async () => {
  const w = chosen((ai, prompt) => kind(prompt) === 'work' && ai === 'shop/small' ? [say('ну вот'), end] : usual('easy')(ai, prompt))
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  await w.until(id, 'done')
  assert.deepEqual(w.who(id).filter(name => name.startsWith('build')), ['build shop/small', 'build shop/small', 'build shop/middle'])
  assert.ok(w.store.legs(w.steps(id)[1].id).some(({ failure }) => (failure as Failure | undefined)?.message === UNCONFIRMED))
  const pause = w.health.until(['model:shop/small', 'provider:shop'])
  assert.equal(pause, undefined, 'the service is not to blame')

  const alone = chosen((ai, prompt) => kind(prompt) === 'work' ? [say('ну вот'), end] : usual('hard')(ai, prompt), { choice: 'wise' }, { exclude: ['model:shop/middle', 'model:shop/small', 'model:shop/org/eyes', 'model:shop/secret', 'agent:none'] })
  const last = await alone.runner.submit({ dir: alone.dir, crew: 'site', prompt: 'сделай' })
  assert.match((await alone.until(last.id, 'stopped')).note!, /не подтвердил/, 'nobody to replace him: the owner is asked')
})

test('what the reviewer has found is fixed by another AI, not a weaker one', async () => {
  let reviews = 0
  const w = chosen((ai, prompt) => kind(prompt) === 'review' && !reviews++ ? SERIOUS : usual('easy')(ai, prompt))
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  await w.until(id, 'done')
  const fix = w.steps(id).find(({ step }) => step === 'fix')!
  assert.deepEqual(w.store.legs(fix.id).map(({ agent }) => agent), ['shop/middle'])
  assert.match(w.store.legs(fix.id)[0].pick!.why, /Проверяющий нашёл ошибки/)
})

// The key of a model is a word of the owner, and the gateway asks for its id.
const RENAMED = { shop: { ...providers.shop, models: { top: { id: 'vendor/top-1' }, middle: { id: 'vendor/middle-1' }, small: { id: 'vendor/small-1' } } } }
const RENAMED_MARKS = { 'top-1': RATINGS.models.top, 'middle-1': RATINGS.models.middle, 'small-1': RATINGS.models.small }
test('a model with a name of its own is still the same model: for the review, for the replacement and for its record', async () => {
  let reviews = 0
  const w = chosen((ai, prompt) => kind(prompt) === 'review' && !reviews++ ? SERIOUS : usual('easy')(ai, prompt), undefined, {}, RENAMED_MARKS, undefined, RENAMED)
  const first = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  await w.until(first.id, 'done')
  const by = (id: string, kind: string) => w.steps(id).filter(({ step }) => step === kind).flatMap(({ id }) => w.store.legs(id).map(({ agent }) => agent))
  assert.deepEqual(by(first.id, 'build'), ['shop/small'])
  assert.deepEqual(by(first.id, 'fix'), ['shop/middle'], 'not the author')
  assert.ok(!by(first.id, 'review').slice(0, 1).includes('shop/small'), 'not the author')
  const small = w.runner.ais({ project: w.dir, crew: 'site' }).offers.find(({ ai }) => ai === 'shop/small')!
  assert.deepEqual(small.record, { n: 1, good: 0 })

  const red = chosen(usual('easy'), { choice: 'wise', redChecks: 3 }, { check: 'false' }, RENAMED_MARKS, undefined, RENAMED)
  const second = await red.runner.submit({ dir: red.dir, crew: 'site', prompt: 'сделай' })
  await red.until(second.id, 'stopped')
  assert.deepEqual(red.who(second.id).filter(name => name.startsWith('build')), ['build shop/small', 'build shop/small', 'build shop/middle'])
})

test('a role is pinned to an AI that is gone: the owner hears which one and where to change it', async () => {
  const w = chosen(usual('easy'))
  updateConfig(raw => { raw.crews.site.roles = { builder: { agents: ['shop/small'] } } })
  updateConfig(raw => { delete raw.providers.shop.models.small; raw.chains.best = ['shop/middle'] })
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  assert.match((await w.until(id, 'stopped')).note!, /закреплён ИИ, которого больше нет: shop\/small\. Откройте эту роль на графе/)
})

test('a mail in the answer of a service is not kept', async () => {
  const dir = folder()
  const w = world({ one: () => [failed('model', 'account owner@mail.test is closed', { scope: 'model' })] })
  w.runner.start()
  const { id } = await w.runner.submit({ dir, prompt: 'x' })
  for (let i = 0; i < 200 && !w.store.legs(id)[0]?.failure; i++) await new Promise(done => setTimeout(done, 5))
  assert.match(w.store.legs(id)[0].failure!.message, /account .* is closed/)
  assert.doesNotMatch(JSON.stringify([w.store.legs(id), w.health.rows(), w.store.events(50)]), /mail\.test/)
})

test('money: the limit is counted by API keys, stops the task, and an answer of the owner starts it anew', async () => {
  const w = chosen((ai, prompt) => usual('normal')(ai, prompt), { choice: 'wise', money: 1 })
  const { store } = w
  const start = store.startLeg.bind(store)
  store.startLeg = leg => { const made = start(leg); store.updateLeg(made, { cost: { usd: 0.6 } }); return made }
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  assert.match((await w.until(id, 'stopped')).note!, /предел денег: потрачено \$1\.20, а можно \$1\.00/)
  assert.equal(w.calls.length, 2)
  store.startLeg = start
  w.runner.resume(id)
  await w.until(id, 'done')
})

test('money: the limit stops an attempt between two requests to the gateway, not only after its end', async () => {
  const allowed: boolean[] = []
  let w: ReturnType<typeof chosen>
  const asking: Script = async function* (request) {
    if (kind(request.prompt) !== 'work') return yield* usual('normal')('', request.prompt)
    const step = w.store.listTasks({}).find(({ step }) => step === 'build')!, leg = w.store.legs(step.id).at(-1)!
    for (const usd of [0.4, 1.2]) {
      w.store.updateLeg(leg.id, { cost: { usd } })
      allowed.push(w.runner.mayPay(step.id), request.signal.aborted)
    }
    yield* hang(request)
  }
  w = chosen(usual('normal'), { choice: 'wise', money: 1 }, {}, RATINGS.models, asking)
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  assert.match((await w.until(id, 'stopped')).note!, /предел денег: потрачено \$1\.20/)
  assert.deepEqual(allowed, [true, false, false, true], 'and the attempt itself is stopped at once')
  assert.equal(w.runner.mayPay('nobody'), true)
})

test('without marks the crew works by its team as before', async () => {
  const w = chosen(usual('hard'), { choice: 'wise' }, {}, {})
  forget()
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  await w.until(id, 'done')
  assert.deepEqual(new Set(w.calls.map(({ agent }) => agent)), new Set(['pool']))
  assert.match(w.why(id)[0]!, /Оценок моделей пока нет/)
})

test('a service that is down is left for others at once', async () => {
  const w = chosen(usual('normal'))
  w.health.fail('model:shop/middle', { kind: 'quota', message: 'лимит', scope: 'model' })
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  await w.until(id, 'done')
  assert.notEqual(w.who(id)[1], 'build shop/middle')
  assert.match(describeAis(w.runner.ais({ project: w.dir, crew: 'site' })), /shop\/middle \| middle \(Лавка\) \| 65 \|[^\n]*\| в \d/)
})

test('who would work now is told before the crew is there, and after it', () => {
  const w = chosen(usual())
  const before = w.runner.ais({ project: join(w.dir, 'other') })
  assert.equal(before.choice, 'wise')
  assert.deepEqual(before.who.map(({ role, level, ai }) => [role, level, ai]), [
    ['lead', undefined, 'shop/top'], ['builder', 'easy', 'shop/small'], ['builder', 'normal', 'shop/middle'], ['builder', 'hard', 'shop/top'], ['reviewer', undefined, 'shop/top'],
  ])
  updateConfig(raw => { raw.crews.site.limits = {} })
  const off = w.runner.ais({ project: w.dir, crew: 'site' })
  assert.deepEqual([off.choice, new Set(off.who.map(({ ai }) => ai))], ['off', new Set(['pool'])])
  const words = describeAis(before)
  assert.ok(words.split('\n').length < 25 && words.length < 4000, words)
  assert.match(words, /Artificial Analysis, через OpenRouter/)
})

// ---------- the free ones first ----------

const costless = (ai: string, code?: number, more: Partial<Offer> = {}) => offer(ai, code, 0, { free: true, ...more })
const FREE = [costless('pebble', 30), costless('stone', 40), costless('short', undefined, { context: 100_000 }), costless('long', undefined, { context: 900_000 })]
const freely = (offers: Offer[], need: Need) => freeOf(offers, need).map(({ ai }) => ai)

test('the free ones go by the mark, then by the context, and only on easy and normal parts', () => {
  for (const work of ['easy', 'normal'] as const) assert.deepEqual(freely([...OFFERS, ...FREE], { work }), ['stone', 'pebble', 'long', 'short'])
  for (const work of ['hard', 'plan', 'review'] as const) assert.deepEqual(freely([...OFFERS, ...FREE], { work }), [])
})

test('a free one gives way: busy, blind, with a bad record, or after somebody has failed here', () => {
  assert.deepEqual(freely([costless('a', 40, { until: 5 }), costless('b')], { work: 'easy' }), ['b'])
  assert.deepEqual(freely([costless('a', 40), costless('b', undefined, { images: true })], { work: 'easy', images: true }), ['b'])
  const record = (n: number, good: number) => freely([costless('a', 40, { record: { n, good } })], { work: 'easy' }).length
  assert.deepEqual([record(1, 0), record(2, 0), record(2, 1), record(5, 2)], [1, 0, 1, 0])
  assert.deepEqual(freely(FREE, { work: 'easy', failed: ['stone'] }), [], 'a stronger one is needed, not one more free')
  assert.deepEqual(freely(FREE, { work: 'easy', level: 'normal' }), [])
})

test('free is a price of zero in the config of the owner, and never a guess', () => {
  world({}, { providers: { shop: { ...providers.shop, models: { zero: { id: 'x/zero', cost: { input: 0, output: 0 }, trains: true }, half: { id: 'x/half', cost: { input: 0, output: 1 } }, named: { id: 'x/named:free' }, listed: { id: 'x/listed' } } } }, chains: {}, agents: { pool: { type: 'opencode', model: 'baton/shop/zero' }, cx: { type: 'codex', model: 'top' } }, teams: { default: ['pool', 'cx'] } })
  const ratings: Ratings = { at: 1, models: { ...RATINGS.models, listed: { code: 50, in: 0, out: 0 } } }
  const offers = offersOf(getConfig(), ['pool', 'cx'], { ...facts(getConfig()), ratings })
  assert.deepEqual(offers.filter(({ free }) => free).map(({ ai, trains }) => [ai, trains]), [['shop/zero', true]])
})

const ZERO = { input: 0, output: 0 }
/** The usual shop, where "small" with a low mark, "secret" without one and, if asked, "org/eyes" that learns cost nothing. */
const gifts = (...learns: string[]) => ({ shop: { ...providers.shop, models: {
  ...providers.shop.models, small: { id: 'tiny-mark', cost: ZERO }, secret: { id: 'secret', cost: ZERO, context: 500_000 }, ...Object.fromEntries(learns.map(id => [id, { id, cost: ZERO, trains: true }])),
} } })
const GIFT_MARKS = { ...RATINGS.models, 'tiny-mark': { code: 12 } }
const generous = (made: Parameters<typeof chosen>[0], limits: Limits = {}, more = {}, shop = gifts()) => chosen(made, { choice: 'wise', freeFirst: true, ...limits }, more, GIFT_MARKS, undefined, shop)
const run = async (w: ReturnType<typeof chosen>, prompt = 'сделай') => {
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt })
  await w.until(id, 'done', 'stopped')
  return id
}

test('with the switch easy and normal parts go to a free one, the rest stays with the strong', async () => {
  for (const level of ['easy', 'normal']) {
    const w = generous(usual(level))
    const id = await run(w)
    assert.deepEqual(w.who(id), ['plan shop/top', 'build shop/small', 'review shop/top'])
    assert.equal(w.why(id)[1], 'Сначала бесплатные: выбран по оценке за код')
    assert.equal(w.store.legs(w.steps(id)[1].id)[0].pick!.usd, 0)
  }
  const hard = generous(usual('hard'))
  assert.deepEqual(hard.who(await run(hard))[1], 'build shop/top')
  const without = generous(usual('normal'), { freeFirst: false })
  assert.equal(without.who(await run(without))[1], 'build shop/middle')
})

test('a free one at its limit gives way to the next free one, and then to the paid with the reason', async () => {
  const w = generous(usual('normal'))
  const rest = (key: string) => w.health.fail(key, { kind: 'quota', message: 'лимит', scope: 'model' })
  rest('model:shop/small')
  const first = await run(w)
  assert.deepEqual([w.who(first)[1], w.why(first)[1]], ['build shop/secret', 'Сначала бесплатные: оценки за код у этого нет, выбран по длине контекста'])
  rest('model:shop/secret')
  const second = await run(w)
  assert.equal(w.who(second)[1], 'build shop/middle')
  assert.match(w.why(second)[1]!, /^Бесплатные сейчас заняты или не подходят\. Часть обычная/)
})

test('while a free one works the paid ones stand behind it, so its limit does not break the talk', async () => {
  let during: string[] = []
  const w = generous((ai, prompt) => { if (kind(prompt) === 'work') during = w.runner.instead(w.steps(w.store.listTasks({ top: true })[0].id).at(-1)!.id); return usual('normal')(ai, prompt) })
  await run(w)
  assert.deepEqual(during, ['shop/small', 'shop/secret', 'shop/middle', 'shop/top', 'shop/org/eyes'])
})

test('after two red checks of a free one comes a stronger one and not the next free one', async () => {
  const w = generous((ai, prompt) => {
    if (kind(prompt) === 'work' && ai === 'shop/middle') writeFileSync(join(w.dir, 'fine'), '')
    return usual('easy')(ai, prompt)
  }, { redChecks: 5 }, { check: 'test -e fine' })
  const id = await run(w)
  assert.deepEqual(w.who(id).filter(name => name.startsWith('build')), ['build shop/small', 'build shop/small', 'build shop/middle'])
  assert.match(w.why(id)[3]!, /^Сменил прежний ИИ: проверка не прошла дважды/)
})

test('whoever learns from the requests is taken only by the word of the owner', async () => {
  const learner = gifts('org/eyes')
  learner.shop.models = { ...learner.shop.models, small: { id: 'small' } as any, secret: { id: 'secret' } as any }
  const quiet = generous(usual('normal'), {}, { advice: { builder: { ai: 'shop/org/eyes', why: 'хорош' } } }, learner)
  const first = await run(quiet)
  assert.equal(quiet.who(first)[1], 'build shop/middle', 'not even by the advice of an agent')
  assert.match(quiet.why(first)[1]!, /^Бесплатные сейчас заняты или не подходят\./)
  assert.match(describeAis(quiet.runner.ais({ project: quiet.dir, crew: 'site' })), /shop\/org\/eyes \|[^\n]*бесплатно[^\n]*\| да\n/)
  for (const limits of [{ choice: 'best', freeFirst: false }, { choice: 'save', freeFirst: false, freeTrains: true }] as Limits[]) {
    const w = generous(usual('normal'), limits, {}, learner)
    assert.ok(!w.who(await run(w)).some(name => name.includes('eyes')), 'and the usual choice does not take it either')
  }

  const asked = generous(usual('normal'), {}, {}, learner)
  const named = await asked.runner.submit({ dir: asked.dir, crew: 'site', prompt: 'сделай', first: 'shop/org/eyes' })
  await asked.until(named.id, 'done')
  assert.equal(asked.who(named.id)[1], 'build shop/org/eyes')

  const ticked = generous(usual('normal'), { freeTrains: true }, {}, learner)
  const second = await run(ticked)
  assert.equal(ticked.who(second)[1], 'build shop/org/eyes')
  assert.match(ticked.why(second)[1]!, /учится на запросах, вы это разрешили/)
})

test('the free ones go first even when nothing else is chosen: after them comes the team', async () => {
  const w = generous(usual('normal'), { choice: 'off' })
  const id = await run(w)
  assert.deepEqual(w.who(id).slice(0, 2), ['plan pool', 'build shop/small'])
  const ais = () => w.runner.ais({ project: w.dir, crew: 'site' }).who.map(({ level, ai }) => [level, ai])
  assert.deepEqual(ais(), [[undefined, 'pool'], ['easy', 'shop/small'], ['normal', 'shop/small'], ['hard', 'pool'], [undefined, 'pool']])
  for (const key of ['model:shop/small', 'model:shop/secret']) w.health.fail(key, { kind: 'quota', message: 'лимит', scope: 'model' })
  const next = await run(w)
  assert.deepEqual([w.who(next)[1], w.why(next)[1]], ['build pool', 'Бесплатные сейчас заняты или не подходят. Первый свободный в общей очереди'])
  const pinned = generous(usual('normal'), {}, { roles: { builder: { agents: ['shop/middle'] } } })
  assert.equal(pinned.who(await run(pinned))[1], 'build shop/middle', 'a queue by hand is stronger')
})

test('the page is told why this AI and what it has cost', async () => {
  const w = chosen(usual('normal'))
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  await w.until(id, 'done')
  const [, build] = w.steps(id)
  w.store.updateLeg(w.store.legs(build.id)[0].id, { cost: { usd: 0.25, about: true } })
  const member = buildGraph(getConfig(), w.store, w.health).crews[0].members.find(({ role }) => role === 'builder')!
  assert.deepEqual([member.agent, member.cost, member.pick?.code], ['pool', { usd: 0.25, about: true }, 65])
  assert.match(member.pick!.why, /обычная/)
  w.store.updateLeg(w.store.legs(build.id)[0].id, { model: 'shop/top' })
  const swapped = buildGraph(getConfig(), w.store, w.health).crews[0].members.find(({ role }) => role === 'builder')!
  assert.deepEqual([swapped.model, swapped.pick], ['top', { why: 'middle (Лавка) не ответил, поэтому работу взял следующий', code: 80 }])
})

test('a chosen model that does not answer is replaced by the next that suits the work', async () => {
  let during: string[] = []
  const w = chosen((ai, prompt) => { if (kind(prompt) === 'work') during = w.runner.instead(w.steps(w.store.listTasks({ top: true })[0].id).at(-1)!.id); return usual('normal')(ai, prompt) })
  const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
  await w.until(id, 'done')
  assert.deepEqual(during, ['shop/middle', 'shop/top', 'shop/org/eyes'])
  assert.deepEqual(w.runner.instead(id), [])
})

test('a queue set by hand is all who may be called inside the gateway', async () => {
  const queue = (...agents: string[]) => ({ roles: { builder: { agents } } })
  for (const [agents, expected] of [
    [['shop/middle'], ['shop/middle']], [['shop/small', 'shop/middle'], ['shop/small', 'shop/middle']],
    [['shop/middle', 'pool'], ['shop/middle', ...chains.best.filter(model => model !== 'shop/middle')]],
  ]) {
    let during: string[] | undefined
    const w = chosen((ai, prompt) => { if (kind(prompt) === 'work') during = w.runner.only(w.steps(w.store.listTasks({ top: true })[0].id).at(-1)!.id); return usual('normal')(ai, prompt) }, { choice: 'wise' }, queue(...agents))
    const { id } = await w.runner.submit({ dir: w.dir, crew: 'site', prompt: 'сделай' })
    await w.until(id, 'done')
    assert.deepEqual(during, expected)
    assert.equal(w.runner.only(w.steps(id)[0]!.id), undefined, 'the lead has no queue of his own')
  }
})

test('what opencode pays by a key of its own is counted too, a subscription is not', async () => {
  const usage: AgentEvent = { type: 'usage', usage: { input: 10, output: 1 }, cost: 0.3 }
  const dir = folder()
  const w = world({ keyed: () => [usage, ...DONE], copilot: () => [usage, ...DONE] }, {
    agents: { keyed: { type: 'opencode', model: 'inferray/kimi' }, copilot: { type: 'opencode', model: 'github-copilot/opus' } }, teams: { default: ['keyed', 'copilot'] },
  })
  w.runner.start()
  for (const [first, cost] of [['keyed', { usd: 0.3 }], ['copilot', undefined]] as const) {
    const { id } = await w.runner.submit({ dir, prompt: 'x', first })
    await w.until(id, 'done')
    assert.deepEqual(w.store.legs(id)[0].cost, cost)
  }
})

test('Codex names its models itself, those of Claude are the newest in the catalogue', async () => {
  writeFileSync(file, JSON.stringify({ at: Date.now(), models: { 'claude-sonnet-4-9': { code: 50 }, 'claude-sonnet-4-10': { code: 60 }, 'claude-opus-5': { code: 70 }, 'claude-haiku-4': {}, 'gpt-big': { code: 66 } } }))
  const fake = join(temp, 'codex-models')
  writeFileSync(fake, `#!/bin/sh\necho '${JSON.stringify({ models: [{ slug: 'gpt-big', visibility: 'list' }, { slug: 'gpt-own', visibility: 'list' }, { slug: 'secret', visibility: 'hide' }] })}'\n`, { mode: 0o755 })
  world({}, { agents: { opus: { type: 'claude', model: 'opus' }, cx: { type: 'codex', name: 'Codex', model: 'gpt-own', models: ['gone'], env: { BATON_BIN_CODEX: fake } }, off: { type: 'codex', enabled: false } } })
  assert.deepEqual(await planModels(getConfig()), [
    { agent: 'opus', name: 'opus', own: 'opus', on: [], models: [{ id: 'claude-sonnet-4-10', code: 60 }, { id: 'claude-haiku-4', code: undefined }] },
    { agent: 'cx', name: 'Codex', own: 'gpt-own', on: ['gone'], models: [{ id: 'gpt-big', code: 66 }, { id: 'gone', code: undefined }] },
  ])
  updateConfig(raw => { raw.agents.cx.env.BATON_BIN_CODEX = join(temp, 'nowhere') })
  assert.match((await planModels(getConfig()))[1].error!, /Codex не/)
})

test('without the choice too a red check raises to a stronger one, though the queue of the team begins with the same free one', async () => {
  const shop = { ...providers.shop, models: { ...providers.shop.models, small: { id: 'tiny-mark', cost: ZERO }, secret: { id: 'secret', cost: ZERO, context: 500_000 } } }
  const agents = { pool: { type: 'opencode', model: 'baton/best' }, freebie: { type: 'opencode', model: 'baton/shop/small' }, weak: { type: 'codex', model: 'weak' }, strong: { type: 'codex' } }
  const cases: [team: string[], best: string[], limits: Limits, who: string[]][] = [
    [['pool'], ['shop/small', 'shop/secret', 'shop/middle'], {}, ['shop/small', 'shop/small', 'shop/middle']],
    // The common queue behind a single model comes only after the team.
    [['freebie', 'weak', 'strong'], ['shop/middle'], {}, ['shop/small', 'shop/small', 'strong']],
    [['freebie', 'weak'], ['shop/middle'], {}, ['shop/small', 'shop/small', 'shop/middle']],
    // Nobody is stronger: another one is still better than the same.
    [['pool'], ['shop/small', 'shop/secret'], { redChecks: 3 }, ['shop/small', 'shop/small', 'shop/secret']],
    [['freebie', 'strong'], ['shop/small'], { freeFirst: false }, ['freebie', 'freebie', 'freebie', 'freebie']],
  ]
  for (const [team, best, limits, expected] of cases) {
    writeFileSync(file, JSON.stringify({ at: Date.now(), models: { ...GIFT_MARKS, weak: { code: 5 } } }))
    const dir = folder()
    const script = (ai: string): Script => ({ prompt }) => {
      if (kind(prompt) === 'work' && ['shop/middle', 'strong'].includes(ai)) writeFileSync(join(dir, 'fine'), '')
      return usual('easy')(ai, prompt)
    }
    const names = [...Object.keys(agents), ...Object.keys(shop.models).map(model => `shop/${model}`)]
    const w = world(Object.fromEntries(names.map(name => [name, script(name)])), {
      providers: { shop }, chains: { best }, agents, teams: { default: team }, crews: { site: { name: 'Сайт', project: dir, check: 'test -e fine', limits: { choice: 'off', freeFirst: true, ...limits } } },
    })
    w.runner.start()
    const { id } = await w.runner.submit({ dir, crew: 'site', prompt: 'сделай' })
    await w.until(id, 'done', 'stopped')
    const legs = w.store.steps(id).filter(({ step }) => step === 'build').flatMap(step => w.store.legs(step.id))
    assert.deepEqual(legs.map(({ agent }) => agent), expected)
    if (expected.length === 3) assert.match(legs[2].pick!.why, /Сменил прежний ИИ: проверка не прошла дважды/)
  }
})

test('a look goes to a free one with the choice off too, and it is shown who it really would be', async () => {
  const w = generous(() => json({ found: [] }), { choice: 'off' }), place = { project: w.dir, crew: 'site' }
  const look = async () => {
    const { id } = w.runner.create({ dir: w.dir, crew: 'site', prompt: 'Смотри почту', mode: 'look', source: 'duty', role: 'lead', known: [] })
    w.runner.tick()
    await w.until(id, 'done')
    return w.who(id)
  }
  w.health.fail('agent:pool', { kind: 'quota', message: 'лимит', scope: 'model' })
  assert.equal(w.runner.idle(place), 'все ИИ заняты или недоступны', 'the plan waits for the team')
  assert.equal(w.runner.idle(place, 'lead'), undefined)
  assert.equal(w.runner.looker(place, 'lead')!.name, 'small (Лавка)')
  assert.deepEqual(await look(), ['look shop/small'])

  // The first of the team is a subscription that the owner keeps for himself.
  w.health.heal()
  updateConfig(raw => { raw.agents.sub = { type: 'codex', model: 'top', account: 'sub' }; raw.teams.default = ['sub', 'pool']; raw.crews.site.limits = { choice: 'off' } })
  w.store.putLimits('sub', [{ name: 'week', used: 0.99, resetAt: Date.now() + 60 * MINUTE }])
  assert.deepEqual([w.runner.looker(place, 'lead')!.name, w.runner.looker(place, 'lead')!.plan], ['pool', undefined])
  assert.deepEqual(await look(), ['look pool'])
})
