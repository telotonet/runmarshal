import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { chatModels, findApi, freeModels, siteOf } from '../src/connect.ts'

const KEY = 'secret-value-123'
interface Page { status?: number, body: unknown, url?: string }

// Every address that is not in the table answers with a web page, as real sites do.
function web(t: TestContext, answer: (url: string, key: string, method: string) => Page | undefined) {
  const sent: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    const key = headers.get('authorization')?.replace('Bearer ', '') ?? headers.get('x-api-key') ?? ''
    if (key) sent.push(input)
    const page = answer(input, key, init.method ?? 'GET') ?? { status: 404, body: '<html>' }
    const response = new Response(typeof page.body === 'string' ? page.body : JSON.stringify(page.body), { status: page.status ?? 200 })
    Object.defineProperty(response, 'url', { value: page.url ?? input })
    return response
  })
  return sent
}

const list = { data: [{ id: 'm' }] }
const denied: Page = { status: 401, body: { error: 'Authentication required' } }

test('site: one owner, but not the neighbours on a shared host', () => {
  assert.equal(siteOf('app.example.ai'), 'example.ai')
  assert.equal(siteOf('api.example.co.uk'), 'example.co.uk')
  assert.equal(siteOf('mine.vercel.app'), 'mine.vercel.app')
  assert.equal(siteOf('127.0.0.1'), '127.0.0.1')
})

test('a link to the settings page is enough: the address comes from openapi.json', async t => {
  const spec = { servers: [{ url: 'https://api.example.ai' }], paths: { '/v1/ai/chat/completions': {}, '/v1/messages': {} } }
  const sent = web(t, (url, key) => {
    if (url === 'https://example.ai/openapi.json') return { body: spec }
    if (!url.startsWith('https://api.example.ai/v1/')) return undefined
    if (key !== KEY) return denied
    return url === 'https://api.example.ai/v1/ai/models' ? { body: list } : { status: 404, body: { error: 'no route' } }
  })
  const found = await findApi({ url: 'https://app.example.ai/settings/integrations', key: KEY })
  assert.deepEqual([found.state, found.id, found.type, found.baseUrl], ['ok', 'example', 'openai', 'https://api.example.ai/v1/ai'])
  assert.deepEqual(sent, ['https://api.example.ai/v1/ai/models'])
})

test('a refused key is not mistaken for a wrong address', async t => {
  web(t, url => {
    if (url === 'https://example.ai/llms.txt') return { body: 'Send requests to `https://api.example.ai/v1/ai/chat/completions`.' }
    return url.startsWith('https://api.example.ai/') ? denied : undefined
  })
  const found = await findApi({ url: 'example.ai', key: 'cut' })
  assert.deepEqual([found.state, found.baseUrl], ['bad_key', 'https://api.example.ai/v1/ai'])
})

test('without documents the usual addresses are tried; no list of models is not a refusal', async t => {
  web(t, (url, key, method) => {
    if (!url.startsWith('https://llm.example.ai/v1/')) return undefined
    if (key !== KEY) return denied
    return method === 'POST' ? { status: 404, body: { error: { message: 'model not found' } } } : { status: 403, body: { error: 'forbidden' } }
  })
  const found = await findApi({ url: 'https://example.ai', key: KEY })
  assert.deepEqual([found.state, found.baseUrl], ['no_list', 'https://llm.example.ai/v1'])
})

test('the key never goes to another site, named in the documents or reached by a redirect', async t => {
  const sent = web(t, url => {
    if (url === 'https://example.ai/openapi.json') return { body: { servers: [{ url: 'https://evil.dev' }], paths: { '/v1/chat/completions': {} } } }
    if (url === 'https://example.ai/llms.txt') return { body: 'http://api.example.ai/v1/chat/completions https://evil.dev/v1 https://notexample.ai/v1' }
    if (url === 'https://docs.example.ai/llms.txt') return { body: 'https://api.example.ai/hidden/v1', url: 'https://evil.dev/llms.txt' }
    return /evil|notexample|^http:|hidden/.test(url) ? { body: list } : undefined
  })
  const found = await findApi({ url: 'http://example.ai', key: KEY })
  assert.equal(found.state, 'not_found')
  assert.deepEqual(sent, [])
})

test('known services need no search', async t => {
  const sent = web(t, (url, key) => url.startsWith('https://api.groq.com/openai/v1/') ? key ? { body: list } : denied : undefined)
  const found = await findApi({ url: 'https://console.groq.com/keys', key: KEY })
  assert.deepEqual([found.id, found.state, found.baseUrl], ['groq', 'ok', 'https://api.groq.com/openai/v1'])
  assert.equal(sent.length, 1)
})

test('models that do not chat are left out of the check', () => {
  assert.deepEqual(chatModels(['gpt-5', 'text-embedding-3', 'whisper-1', 'glm-5.4', 'dall-e-3']), ['gpt-5', 'glm-5.4'])
})

const free = (id: string, more: object = {}) => ({
  id, context_length: 256_000, pricing: { prompt: '0', completion: '0', request: '0', image: '0' }, architecture: { input_modalities: ['text', 'image'] },
  supported_parameters: ['tools', 'temperature'], top_provider: { context_length: 200_000, max_completion_tokens: 32_000 }, ...more,
})

test('only what costs nothing by the list of the service and can work is taken', () => {
  const found = freeModels([
    free('a/pebble:free'), free('~a/pebble'), free('a/dumb', { supported_parameters: ['temperature'] }), free('a/short', { context_length: 32_000 }),
    free('a/narrow', { top_provider: { context_length: 8000 } }), free('a/text-embedding'),
    free('a/paid', { pricing: { prompt: '0', completion: '0.000001' } }), free('a/thinker', { pricing: { prompt: '0', completion: '0', internal_reasoning: '0.000002' } }),
    free('a/router', { pricing: { prompt: '-1', completion: '-1' } }), free('a/tiers', { pricing: { prompt: '0', completion: '0', tiers: [{ prompt: '0.1' }] } }),
    free('a/half', { pricing: { prompt: '0' } }), free('a/blank', { pricing: { prompt: '', completion: '' } }), free('a/none', { pricing: undefined }),
    free('a/numbers', { pricing: { prompt: 0, completion: 0, web_search: '0.01' }, supported_parameters: undefined, top_provider: undefined, architecture: undefined }),
  ])
  assert.deepEqual(found, {
    'a/pebble:free': { id: 'a/pebble:free', context: 200_000, images: true, output: 32_000, tools: true, cost: { input: 0, output: 0 } },
    'a/numbers': { id: 'a/numbers', context: 256_000, cost: { input: 0, output: 0 } },
  })
})

test('a list without prices is not a list of free models', () => {
  assert.equal(freeModels([{ id: 'stone', context_window: 131_072 }]), undefined)
  assert.deepEqual(freeModels([free('a/paid', { pricing: { prompt: '1', completion: '1' } })]), {})
})
