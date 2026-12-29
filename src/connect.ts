import { isIP } from 'node:net'
import { SMALLEST_CONTEXT } from './limits.ts'
import { PRESETS } from './setup/presets.ts'
import type { ModelConfig, ProviderConfig } from './types.ts'

type Api = Pick<ProviderConfig, 'type' | 'baseUrl'>

export interface Found extends Api {
  id: string
  // no_list: the key works, but the service does not name its models.
  state: 'ok' | 'bad_key' | 'no_list' | 'not_found'
  detail: string
  tried: string[]
}

const DOCS_WAIT = 10_000
const PROBE_WAIT = 15_000
// Every customer has a name of their own here, so a neighbour must not get the key.
const SHARED = /(?:^|\.)(?:vercel\.app|github\.io|workers\.dev|pages\.dev|run\.app|herokuapp\.com|azurewebsites\.net|azure\.com|fly\.dev|onrender\.com|netlify\.app|railway\.app|hf\.space|amazonaws\.com|cloudfront\.net|trycloudflare\.com|ngrok(?:-free)?\.(?:app|dev|io))$/
const API_PATH = /\/(?:v\d+(?:beta\d*)?(?:\/(?:ai|openai))?|openai(?:\/v\d+)?)$/

const isLocal = (host: string) => host === 'localhost' || host.endsWith('.localhost') || isIP(host.replace(/^\[|\]$/g, '')) > 0

// The part of the address that belongs to one owner: app.example.ai and api.example.ai give example.ai.
export function siteOf(host: string): string {
  if (isLocal(host) || SHARED.test(host)) return host
  const labels = host.split('.')
  return labels.slice(/\.(?:co|com|net|org|gov|edu|ac)\.[a-z]{2}$/.test(host) ? -3 : -2).join('.')
}

function onSite(address: string, site: string): boolean {
  if (!URL.canParse(address)) return false
  const { hostname, protocol } = new URL(address)
  if (isLocal(site)) return hostname === site
  return protocol === 'https:' && (hostname === site || (!SHARED.test(site) && hostname.endsWith(`.${site}`)))
}

const trimEnd = (address: string) => address.replace(/[/.,;:]+$/, '')

function fromSpec(spec: any, source: string): Api[] {
  const server = spec.servers?.[0]?.url ?? '/'
  if (!URL.canParse(server, source)) return []
  const root = trimEnd(new URL(server, source).href)
  const found: Api[] = []
  for (const path of Object.keys(spec.paths ?? {})) {
    const [, openai] = /^([^{]*)\/chat\/completions$/.exec(path) ?? []
    const [, anthropic] = /^([^{]*)\/v1\/messages$/.exec(path) ?? []
    if (openai !== undefined) found.push({ type: 'openai', baseUrl: root + openai })
    if (anthropic !== undefined) found.push({ type: 'anthropic', baseUrl: root + anthropic })
  }
  return found
}

function fromText(text: string): Api[] {
  const found: Api[] = []
  for (const [raw] of text.matchAll(/https?:\/\/[^\s"'<>`()[\]{}\\|,]+/g)) {
    const address = trimEnd(raw)
    if (address.endsWith('/chat/completions')) found.unshift({ type: 'openai', baseUrl: address.slice(0, -'/chat/completions'.length) })
    else if (address.endsWith('/v1/messages')) found.push({ type: 'anthropic', baseUrl: address.slice(0, -'/v1/messages'.length) })
    else if (API_PATH.test(address)) found.push({ type: 'openai', baseUrl: address })
  }
  return found
}

async function fromDocs(start: URL, site: string): Promise<Api[]> {
  const root = (host: string) => `${start.protocol}//${host}`
  const hosts = isLocal(site) ? [start.host] : [...new Set([start.host, site, `docs.${site}`, `api.${site}`])]
  const pages = [...hosts.flatMap(host => [`${root(host)}/openapi.json`, `${root(host)}/llms.txt`]), start.href, `${root(hosts.at(1) ?? start.host)}/docs`]
  const found = await Promise.all([...new Set(pages)].map(async page => {
    try {
      const response = await fetch(page, { signal: AbortSignal.timeout(DOCS_WAIT) })
      const text = await response.text()
      if (!response.ok || !onSite(response.url, site)) return []
      return page.endsWith('.json') ? fromSpec(JSON.parse(text), response.url) : fromText(text)
    } catch {
      return []
    }
  }))
  return found.flat()
}

function guesses(start: URL, site: string): Api[] {
  const hosts = isLocal(site) ? [start.host] : [`api.${site}`, start.host, `llm.${site}`, `gateway.${site}`, `inference.${site}`, site]
  return [...new Set(hosts)].flatMap(host => ['/v1', '/api/v1', '/openai/v1'].map(path => ({ type: 'openai' as const, baseUrl: `${start.protocol}//${host}${path}` })))
}

const headersOf = (type: Api['type'], key: string): Record<string, string> => type === 'anthropic'
  ? { 'anthropic-version': '2023-06-01', ...(key && { 'x-api-key': key }) }
  : key ? { authorization: `Bearer ${key}` } : {}

interface Answer { status: number, body: any }

async function ask({ type, baseUrl }: Api, what: 'models' | 'chat', key: string): Promise<Answer | undefined> {
  const root = type === 'anthropic' ? `${baseUrl}/v1` : baseUrl
  const chat = type === 'anthropic' ? 'messages' : 'chat/completions'
  try {
    const response = await fetch(`${root}/${what === 'models' ? 'models' : chat}`, {
      headers: { ...headersOf(type, key), 'content-type': 'application/json' },
      ...(what === 'chat' && { method: 'POST', body: JSON.stringify({ model: 'baton-probe', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }) }),
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_WAIT),
    })
    return { status: response.status, body: JSON.parse(await response.text()) }
  } catch {
    return undefined // no such host, a web page instead of an API, a redirect
  }
}

const refused = (answer: Answer | undefined) => answer?.status === 401 || answer?.status === 403
const isApi = (answer: Answer | undefined) => !!answer && ![404, 405].includes(answer.status) && answer.status < 500

// "The model does not exist" is a 404 as well, but it comes with an error about the model.
const knowsModels = ({ status, body }: Answer) => status < 500 && /model/i.test(JSON.stringify(body))

async function check(api: Api, key: string): Promise<Pick<Found, 'state' | 'detail'> | undefined> {
  const list = await ask(api, 'models', key)
  if (list?.status === 200 && [list.body, list.body?.data].some(items => Array.isArray(items) && items.length)) return { state: 'ok', detail: '' }
  const chat = await ask(api, 'chat', key)
  if (refused(chat)) return { state: 'bad_key', detail: `HTTP ${chat!.status}` }
  if (chat && (chat.status === 402 || chat.status === 429 || knowsModels(chat))) return { state: 'no_list', detail: `HTTP ${list?.status ?? 'нет ответа'}` }
  return undefined
}

const PLAIN = /[^a-z0-9._-]/g

// Finds the API of a service from any of its addresses. The key goes only to the site the owner named, and only to an address that answers like an API.
export async function findApi(input: { url: string, key?: string, type?: Api['type'] }): Promise<Found> {
  const start = new URL(/^https?:\/\//i.test(input.url) ? input.url : `https://${input.url}`)
  const key = input.key ?? ''
  const site = siteOf(start.hostname)
  if (start.protocol !== 'https:' && !isLocal(site)) start.protocol = 'https:'
  const known = Object.entries(PRESETS).find(([, preset]) => {
    const host = new URL(preset.baseUrl)
    return isLocal(site) ? host.host === start.host : siteOf(host.hostname) === site
  })
  const id = known?.[0] ?? (isLocal(site) ? `local-${start.port || 80}` : site.split('.')[0]).toLowerCase().replace(PLAIN, '-')

  const given = trimEnd(start.origin + start.pathname).replace(/\/(?:chat\/completions|models)$/, '')
  const sure: Api[] = [
    ...(API_PATH.test(given) ? [{ type: input.type ?? 'openai' as const, baseUrl: given }] : []),
    ...(known ? [{ type: known[1].type, baseUrl: known[1].baseUrl }] : []),
  ]
  const tried: string[] = []
  let best: Found | undefined
  // The guesses are the last resort: a gateway that asks for a key before it looks at the path says yes to all of them.
  for (const stage of [async () => sure, () => fromDocs(start, site), async () => guesses(start, site)]) {
    const seen = new Set(tried)
    const fresh = (await stage()).filter(api => {
      const name = `${api.type} ${api.baseUrl}`
      if (seen.has(name) || (input.type && api.type !== input.type) || !onSite(api.baseUrl, site)) return false
      return seen.add(name)
    }).sort((a, b) => Number(a.type === 'anthropic') - Number(b.type === 'anthropic')).slice(0, 24)
    tried.push(...fresh.map(api => `${api.type} ${api.baseUrl}`))
    const answers = await Promise.all(fresh.map(api => ask(api, 'chat', '')))
    for (const [index, api] of fresh.entries()) {
      if (!isApi(answers[index]) && !(answers[index] && knowsModels(answers[index]))) continue
      const result = await check(api, key)
      if (!result) continue
      const found = { id, ...api, ...result, tried }
      if (result.state === 'ok') return found
      if (!best || (best.state === 'bad_key' && result.state === 'no_list')) best = found
    }
    if (best) return best
  }
  return { id, type: 'openai', baseUrl: '', state: 'not_found', detail: '', tried }
}

const NOT_CHAT = /embed|rerank|whisper|tts|speech|audio|transcri|moderation|dall-?e|image|imagen|video|sora|veo|ocr|guard|realtime/i

export const chatModels = (names: string[]) => names.filter(name => !NOT_CHAT.test(name))

/** What a service says of one model in its list. */
export function modelIn(item: any): ModelConfig {
  const context = item.context_length ?? item.context_window ?? item.max_context_length ?? item.max_input_tokens
  const input = item.architecture?.input_modalities ?? item.modalities?.input
  return {
    id: item.id,
    ...(Number.isFinite(context) && context > 0 && { context }),
    ...(Array.isArray(input) && { images: input.includes('image') }),
  }
}

// ---------- only the free ones ----------

const priced = (price: unknown): boolean => (typeof price === 'number' || (typeof price === 'string' && price.trim() !== '')) && Number.isFinite(Number(price))
// Whatever is not plainly a zero may cost money. A search of the web is paid only by those who ask for it, and baton never does.
const isZero = (price: any): boolean => typeof price === 'object' && price !== null ? Object.values(price).every(isZero) : price === null || (priced(price) && Number(price) === 0)
function costsNothing({ web_search: _, ...pricing }: any): boolean {
  return priced(pricing.prompt) && priced(pricing.completion) && isZero(pricing)
}

const smallest = (...sizes: unknown[]): number | undefined => {
  const known = sizes.filter((size): size is number => Number.isFinite(size) && size as number > 0)
  return known.length ? Math.min(...known) : undefined
}

/** The models that cost nothing by the list of the service itself and can do the work of an agent. Undefined: there are no prices in the list. */
export function freeModels(list: any[]): Record<string, ModelConfig> | undefined {
  const items = list.filter(({ pricing }) => priced(pricing?.prompt) && priced(pricing?.completion))
  if (!items.length) return undefined
  const found: Record<string, ModelConfig> = {}
  for (const item of items) {
    const { id, pricing, supported_parameters: can, top_provider: top } = item
    const context = smallest(item.context_length, top?.context_length) ?? modelIn(item).context
    const tools = Array.isArray(can) ? can.includes('tools') : undefined
    // "~" is another name of a model that is in the list anyway.
    if (id.startsWith('~') || !costsNothing(pricing) || tools === false || (context !== undefined && context < SMALLEST_CONTEXT) || !chatModels([id]).length) continue
    const output = smallest(top?.max_completion_tokens)
    found[id] = { ...modelIn(item), ...(context !== undefined && { context }), ...(output !== undefined && { output }), ...(tools && { tools }), cost: { input: 0, output: 0 } }
  }
  return found
}
