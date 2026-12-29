import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { classifyError, classifyHttp, classifyText } from '../src/classify.ts'
import { GatewayError } from '../src/types.ts'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const now = new Date(2026, 11, 24, 20, 55).getTime()
const local = (...args: [number, number, number, number, number]) => new Date(...args).getTime()

const http = (status: number, message: string, headers: Record<string, string> = {}) =>
  classifyHttp(status, JSON.stringify({ error: { message } }), headers, now)
const lines = (name: string) => readFileSync(new URL(`fixtures/${name}.jsonl`, import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line))

test('real provider failures', () => {
  const fixtures = JSON.parse(readFileSync(new URL('fixtures/http.json', import.meta.url), 'utf8'))
  for (const { from, status, headers, body, expect } of fixtures) {
    const { kind, scope } = classifyHttp(status, body, headers, now)
    assert.deepEqual({ kind, scope }, expect, from)
  }
})

test('http statuses and texts', () => {
  const cases: [number, string, string, string][] = [
    [400, 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing', 'billing', 'provider'],
    [429, 'You exceeded your current quota, please check your plan and billing details.', 'billing', 'provider'],
    [402, 'whatever', 'billing', 'provider'],
    [403, 'Key limit exceeded (weekly limit)', 'quota', 'provider'],
    [429, 'Usage limit reached for 5 hour. Your limit will reset at 2026-12-25 01:00:00', 'quota', 'provider'],
    [429, 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 requests', 'quota', 'provider'],
    [429, 'Too many requests', 'rate', 'model'],
    [429, 'Too many tokens, please wait before trying again.', 'rate', 'model'],
    [403, 'Forbidden', 'auth', 'provider'],
    [400, 'API key not valid. Please pass a valid API key.', 'auth', 'provider'],
    [403, 'Your plan does not have access to model x', 'model', 'model'],
    [404, 'Not Found', 'model', 'model'],
    [404, 'No endpoints found for nope/model.', 'model', 'model'],
    [401, 'Authentication Error, Invalid proxy server token passed', 'auth', 'provider'],
    [400, "Unsupported parameter: 'max_new_tokens'", 'request', 'none'],
    [400, 'max_tokens exceeds maximum output tokens', 'request', 'none'],
    [400, 'input image exceeds maximum size', 'request', 'none'],
    [400, 'The model `gpt-9.5` does not exist or you do not have access to it.', 'model', 'model'],
    [400, "This model's maximum context length is 128000 tokens", 'context', 'none'],
    [400, 'prompt is too long: 210000 tokens > 200000 maximum', 'context', 'none'],
    [400, 'too many tokens in the request', 'context', 'none'],
    [413, 'Payload Too Large', 'context', 'none'],
    [400, "Unsupported parameter: for this model 'temperature' is not supported", 'request', 'none'],
    [422, 'messages.0: field required', 'request', 'none'],
    [408, '', 'timeout', 'model'],
    [504, 'Gateway timeout', 'timeout', 'model'],
    [529, 'Overloaded', 'overloaded', 'model'],
    [503, 'The authentication service is unavailable', 'overloaded', 'model'],
  ]
  for (const [status, message, kind, scope] of cases) {
    const failure = http(status, message)
    assert.deepEqual([failure.kind, failure.scope, failure.status], [kind, scope, status], message)
  }
})

test('html pages do not leak into the message, plain text does', () => {
  assert.equal(classifyHttp(502, '<html><title>502</title></html>', {}, now).message, 'HTTP 502')
  assert.equal(classifyHttp(500, 'upstream exploded', {}, now).message, 'upstream exploded')
  assert.equal(classifyHttp(500, '', {}, now).message, 'HTTP 500')
})

test('a 404 of a proxy without a route is an outage, not a missing model', () => {
  for (const body of ['', '404 page not found\n', 'default backend - 404', '<html><h1>404 Not Found</h1></html>']) {
    assert.equal(classifyHttp(404, body, {}, now).kind, 'overloaded', body)
  }
})

test('an error inside a 200 stream uses the status from the body', () => {
  const failure = classifyHttp(200, '{"error":{"code":502,"message":"Provider returned error"}}', {}, now)
  assert.equal(failure.kind, 'overloaded')
  assert.equal(failure.status, 502)
})

test('secrets are cut from messages and long texts are shortened', () => {
  const { message } = http(401, `Incorrect API key provided: sk-proj-abcdef1234567890. ${'x'.repeat(500)}`)
  assert.doesNotMatch(message, /abcdef/)
  assert.ok(message.length <= 300)
})

test('reset time from headers', () => {
  const reset = (headers: Record<string, string>) => {
    const { resetAt } = http(429, 'Slow down', headers)
    return resetAt && resetAt - now
  }
  assert.equal(reset({ 'retry-after': '30' }), 30 * SECOND)
  assert.equal(reset({ 'retry-after': new Date(now + 2 * MINUTE).toUTCString() }), 2 * MINUTE)
  assert.equal(reset({ 'retry-after-ms': '1500' }), 1500)
  assert.equal(reset({ 'x-ratelimit-reset': String((now + MINUTE) / 1000) }), MINUTE)
  assert.equal(reset({ 'x-ratelimit-reset': String(now + MINUTE) }), MINUTE)
  assert.equal(reset({ 'x-ratelimit-reset': '45' }), 45 * SECOND)
  assert.equal(reset({ 'x-ratelimit-reset-tokens': '1m30s' }), 90 * SECOND)
  assert.equal(reset({ 'anthropic-ratelimit-tokens-reset': new Date(now + MINUTE).toISOString() }), MINUTE)
  assert.equal(reset({
    'x-ratelimit-reset-requests': '1s', 'x-ratelimit-remaining-requests': '99',
    'x-ratelimit-reset-tokens': '6m0s', 'x-ratelimit-remaining-tokens': '0',
  }), 6 * MINUTE)
  for (const bad of ['0', '-5', 'soon', String(33 * 86400)]) assert.equal(reset({ 'retry-after': bad }), undefined, bad)
})

test('rate window headers of a healthy window do not time other failures', () => {
  assert.equal(http(500, 'boom', { 'x-ratelimit-reset-requests': '1h' }).resetAt, undefined)
  assert.equal(http(401, 'bad key', { 'x-ratelimit-reset-requests': '1h' }).resetAt, undefined)
  assert.equal(http(503, 'busy', { 'retry-after': '20' }).resetAt, now + 20 * SECOND)
})

test('429 with a long wait is a plan quota', () => {
  const failure = http(429, 'Too many requests', { 'retry-after': '86400' })
  assert.deepEqual([failure.kind, failure.scope, failure.resetAt], ['quota', 'provider', now + DAY])
})

test('reset time from the body', () => {
  const body = (extra: object) => classifyHttp(429, JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', ...extra } }), {}, now)
  assert.equal(body({ resets_at: Math.floor((now + 3 * HOUR) / 1000) }).resetAt, now + 3 * HOUR)
  assert.equal(body({ resets_in_seconds: 600 }).resetAt, now + 10 * MINUTE)
  assert.equal(body({ retryAfterMs: 5000 }).resetAt, now + 5000)
  assert.equal(body({ resets_at: 1766600000 }).resetAt, undefined, 'a past date is ignored')
  assert.equal(body({}).kind, 'quota')
})

test('Claude messages', () => {
  const cases: [string, string, string, number?][] = [
    ["You've hit your session limit · resets 11pm", 'quota', 'provider', local(2026, 11, 24, 23, 0)],
    ["You've hit your session limit · resets 3pm", 'quota', 'provider', local(2026, 11, 25, 15, 0)],
    ["You've hit your session limit · resets 12:30am", 'quota', 'provider', local(2026, 11, 25, 0, 30)],
    ["You've hit your limit · resets Dec 27 at 3pm", 'quota', 'provider', local(2026, 11, 27, 15, 0)],
    ["You've hit your weekly limit · resets Jan 2, 9:30am", 'quota', 'provider', local(2027, 0, 2, 9, 30)],
    ["You've hit your weekly limit · resets Mon 9am", 'quota', 'provider', local(2026, 11, 28, 9, 0)],
    ["You've hit your weekly limit · resets 3pm (UTC)", 'quota', 'provider'],
    ["You've hit your weekly limit", 'quota', 'provider'],
    ["You've hit your Opus limit · resets 11pm", 'quota', 'model', local(2026, 11, 24, 23, 0)],
    ['Opus weekly limit reached ∙ resets 11pm', 'quota', 'model', local(2026, 11, 24, 23, 0)],
    [`Claude usage limit reached|${(now + HOUR) / 1000}`, 'quota', 'provider', now + HOUR],
    ['Not logged in · Please run /login', 'auth', 'provider'],
    ['OAuth token has expired. Please obtain a new token', 'auth', 'provider'],
    ['Your organization has disabled Claude subscription access', 'auth', 'provider'],
    ['Credit balance is too low', 'billing', 'provider'],
    ['Overloaded', 'overloaded', 'model'],
    ['API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', 'overloaded', 'model'],
    ['API Error: Request timed out.', 'timeout', 'model'],
    ['Prompt is too long', 'context', 'none'],
    ["There's an issue with the selected model (claude-x). It may not exist or you may not have access to it.", 'model', 'model'],
    ['You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.', 'quota', 'provider', Date.UTC(2027, 0, 1)],
  ]
  for (const [message, kind, scope, resetAt] of cases) {
    const failure = classifyText(message, {}, now)
    assert.deepEqual([failure.kind, failure.scope], [kind, scope], message)
    if (resetAt !== undefined) assert.equal(failure.resetAt, resetAt, message)
  }
})

test('a named time zone wins over the local one, daylight saving included', () => {
  const at = Date.UTC(2026, 11, 24, 14, 0)
  const reset = (text: string, from = at) => classifyText(`You've hit your session limit · ${text}`, {}, from).resetAt
  assert.equal(reset('resets 3pm (UTC)'), Date.UTC(2026, 11, 24, 15, 0))
  assert.equal(reset('resets 1pm (UTC)'), Date.UTC(2026, 11, 25, 13, 0))
  assert.equal(reset('resets 3pm (America/New_York)'), Date.UTC(2026, 11, 24, 20, 0))
  assert.equal(reset('resets 1am (Asia/Ho_Chi_Minh)'), Date.UTC(2026, 11, 24, 18, 0))
  // Clocks in New York move forward on 2026-03-08 at 2am.
  assert.equal(reset('resets 9am (America/New_York)', Date.UTC(2026, 2, 7, 20, 0)), Date.UTC(2026, 2, 8, 13, 0))
})

test('reset times out of range are ignored', () => {
  assert.equal(classifyText('Claude usage limit reached|1766600000', {}, now).resetAt, undefined)
  assert.equal(classifyText('usage limit reached, try again in 40 days', {}, now).resetAt, undefined)
  assert.equal(classifyText('usage limit reached, resets Mar 20', {}, now).resetAt, undefined)
  assert.equal(classifyText('usage limit reached, resets 99:99', {}, now).resetAt, undefined)
})

test('Codex messages', () => {
  const quota = classifyText("You've hit your usage limit. Upgrade to Pro or try again in 2 days 3 hours.", {}, now)
  assert.deepEqual([quota.kind, quota.scope, quota.resetAt], ['quota', 'provider', now + 2 * DAY + 3 * HOUR])
  const clock = classifyText("You've hit your usage limit. Visit settings or try again at 11:30 PM.", {}, now)
  assert.equal(clock.resetAt, local(2026, 11, 24, 23, 30))
  const dated = classifyText("You've hit your usage limit. Try again at Dec 29th, 2026 3:05 PM.", {}, now)
  assert.equal(dated.resetAt, local(2026, 11, 29, 15, 5))
  assert.equal(classifyText("You've hit your usage limit for GPT-5.3-Codex-Spark.", {}, now).scope, 'model')

  const [failed] = lines('codex-model').filter(line => line.type === 'turn.failed')
  assert.equal(classifyText(failed.error.message, {}, now).kind, 'model')
  assert.equal(classifyText('stream disconnected before completion: error sending request', {}, now).kind, 'network')
  assert.equal(classifyText('Selected model is at capacity. Please try a different model.', {}, now).kind, 'overloaded')

  const rate = classifyText('stream disconnected before completion: Rate limit reached for x on tokens per min. Please try again in 1.5s.', {}, now)
  assert.deepEqual([rate.kind, rate.resetAt], ['rate', now + 1500])
  assert.equal(classifyText('exceeded retry limit, last status: 429 Too Many Requests', {}, now).status, 429)
  assert.equal(classifyText('unexpected status 401 Unauthorized: token', {}, now).kind, 'auth')
})

test('opencode errors arrive with a hint', () => {
  const classify = (name: string) => {
    const { error } = lines(name).find(line => line.type === 'error')
    return classifyText(error.message, { status: error.status, type: error.type, retryAfterMs: error.retryAfterMs }, now)
  }
  assert.equal(classify('opencode-billing').kind, 'billing')
  const quota = classify('opencode-quota')
  assert.deepEqual([quota.kind, quota.resetAt], ['quota', now + 641422312])

  assert.equal(classifyText('Something is over', { type: 'provider.quota' }, now).kind, 'quota')
  assert.equal(classifyText('Nope', { type: 'provider.auth' }, now).kind, 'auth')
  const rate = classifyText('Wait', { type: 'provider.rate_limit', status: 429, retryAfterMs: 7000 }, now)
  assert.deepEqual([rate.kind, rate.scope, rate.resetAt], ['rate', 'model', now + 7000])
})

test('unknown text stays unknown', () => {
  const failure = classifyText('segmentation fault', {}, now)
  assert.deepEqual([failure.kind, failure.message], ['unknown', 'segmentation fault'])
  assert.notEqual(classifyText('', {}, now).message, '')
})

test('exceptions', async () => {
  const refused = await fetch('http://127.0.0.1:1/').catch(error => error)
  assert.equal(classifyError(refused).kind, 'network')
  const slow = await new Promise(resolve => {
    const signal = AbortSignal.timeout(1)
    signal.addEventListener('abort', () => resolve(signal.reason))
  })
  assert.equal(classifyError(slow).kind, 'timeout')
  assert.equal(classifyError(new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })).kind, 'timeout')
  assert.equal(classifyError(new TypeError('terminated')).kind, 'network')
  assert.equal(classifyError(AbortSignal.abort().reason).scope, 'none')
  assert.equal(classifyError(new TypeError('x is not a function')).kind, 'unknown')
  assert.equal(classifyError('plain string').message, 'plain string')
  const failure = { kind: 'quota', message: 'm', scope: 'provider' } as const
  assert.equal(classifyError(new GatewayError(failure)), failure)
})

// ---------- free plans ----------

const router = (code: number, raw: unknown, more: object = {}) => classifyHttp(code, JSON.stringify({ error: { message: 'Provider returned error', code, metadata: { raw, provider_name: 'X', ...more } } }), {}, now)

test('the free requests of a day are over: the whole service rests till the moment it has named', () => {
  const at = now + 5 * HOUR
  const failure = classifyHttp(429, JSON.stringify({ error: {
    message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day', code: 429,
    metadata: { headers: { 'X-RateLimit-Limit': '50', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(at) }, provider_name: null },
  } }), {}, now)
  assert.deepEqual([failure.kind, failure.scope, failure.resetAt], ['quota', 'provider', at])
})

test('behind a gateway the true reason is shown, and it is about one model', () => {
  const busy = router(429, 'org/pebble:free is temporarily rate-limited upstream. Please retry shortly, or add your own key to accumulate your rate limits', { retry_after_seconds: 5 })
  assert.deepEqual([busy.kind, busy.scope, busy.resetAt], ['rate', 'model', now + 5 * SECOND])
  assert.match(busy.message, /^org\/pebble:free is temporarily rate-limited upstream/)

  const gone = router(404, '{"status":404,"title":"Not Found","detail":"Function \'1f2e\': Not found for account \'abc\'"}', { provider_name: 'Nvidia' })
  assert.deepEqual([gone.kind, gone.scope, gone.message], ['model', 'model', "Function '1f2e': Not found for account 'abc'"])

  // The money, the key and the limits of the service behind are not those of the owner.
  for (const [code, raw, kind] of [[429, 'Quota exceeded: requests per day', 'quota'], [402, 'Insufficient balance', 'model'], [401, 'Invalid API key', 'model']] as const) {
    assert.deepEqual([router(code, raw).kind, router(code, raw).scope], [kind, 'model'], raw)
  }
})

test('the true reason is redacted, and an empty one leaves what there is', () => {
  const { message } = router(400, 'Bad request of owner@mail.test with sk-or-v1-0123456789abcdef')
  assert.match(message, /^Bad request of/)
  assert.doesNotMatch(message, /mail\.test|0123456789/)
  assert.equal(router(502, { error: { message: 'no capacity' } }).message, 'no capacity')
  for (const raw of ['', '<html>502</html>', undefined]) assert.equal(router(502, raw).message.replace('HTTP 502', 'Provider returned error'), 'Provider returned error')
  assert.equal(classifyHttp(400, JSON.stringify({ error: { message: 'temperature: too high', metadata: { raw: 'x' } } }), {}, now).message, 'temperature: too high', 'a message with a sense stays')
})

test('a request over the allowance of a minute is not a talk that has grown too long', () => {
  const text = 'Request too large for model `org/stone` in organization `org_1` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 18119, please reduce your message size and try again.'
  for (const failure of [classifyHttp(413, JSON.stringify({ error: { message: text, type: 'tokens', code: 'rate_limit_exceeded' } }), {}, now), classifyText(`API Error: 413 ${text}`, {}, now)]) {
    assert.deepEqual([failure.kind, failure.scope], ['request', 'none'])
    assert.match(failure.message, /Limit 8000, Requested 18119/)
  }
})
