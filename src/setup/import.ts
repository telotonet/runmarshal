import { homedir } from 'node:os'
import { join } from 'node:path'
import { getConfig, own, parseJsonc, updateConfig } from '../config.ts'
import { resolveSecret } from '../secrets.ts'
import type { ModelConfig, ProviderConfig } from '../types.ts'
import { readText } from './files.ts'
import { PRESETS } from './presets.ts'

export const opencodeConfigPath = () => join(homedir(), '.config/opencode/opencode.json')

interface Imported { id: string, provider: ProviderConfig }

export interface ImportResult {
  providers: { id: string, models: number, hasKey: boolean }[]
  skipped: { id: string, reason: string }[]
  warnings: string[]
  chain?: string[] // set only when the default chain did not exist and was created
}

const positive = (value: unknown) => typeof value === 'number' && value > 0 ? value : undefined

function model(key: string, source: any): ModelConfig {
  const cost = Array.isArray(source.cost) ? source.cost[0] : source.cost
  const input: string[] | undefined = source.capabilities?.input ?? source.modalities?.input
  const found: ModelConfig = {
    id: source.modelID ?? source.id ?? key,
    name: source.name,
    context: positive(source.limit?.context),
    output: positive(source.limit?.output),
    images: input ? input.includes('image') : source.attachment,
    tools: source.capabilities?.tools ?? source.tool_call,
    reasoningField: source.compatibility?.reasoningField ?? source.interleaved?.field,
    cost: cost?.input >= 0 && cost?.output >= 0 ? { input: cost.input, output: cost.output } : undefined,
  }
  return Object.fromEntries(Object.entries(found).filter(([, value]) => value !== undefined)) as unknown as ModelConfig
}

async function isModelList(base: string, headers: Record<string, string>): Promise<boolean> {
  try {
    const response = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(5000) })
    return response.ok && Array.isArray((await response.json() as any)?.data)
  } catch {
    return false
  }
}

async function withVersion(url: string, key: string | undefined, warn: (text: string) => void): Promise<string> {
  const base = url.replace(/\/+$/, '')
  if (/\/v\d+[a-z]*(\/|$)/.test(new URL(base).pathname)) return base
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {}
  if (await isModelList(base, headers)) return base
  if (await isModelList(`${base}/v1`, headers)) return `${base}/v1`
  const guess = new URL(base).pathname === '/' ? `${base}/v1` : base
  warn(`адрес не проверен, записан как ${guess}`)
  return guess
}

export async function importOpencode(file: string = opencodeConfigPath()): Promise<ImportResult> {
  const text = readText(file)
  if (text === undefined) throw new Error(`Нет файла ${file}`)
  const raw = parseJsonc(text) as any
  const result: ImportResult = { providers: [], skipped: [], warnings: [] }
  const imported: Imported[] = []
  const config = getConfig()

  for (const [id, source] of Object.entries<any>({ ...raw.provider, ...raw.providers })) {
    if (id === 'baton') continue
    const settings = source.settings ?? source.options ?? {}
    const preset = own(PRESETS, id)
    const given = settings.baseURL ?? source.api
    const url = given ?? preset?.baseUrl
    if (typeof url !== 'string' || !URL.canParse(url)) {
      result.skipped.push({ id, reason: `не задан baseURL: baton provider add ${id} --url АДРЕС` })
      continue
    }
    const current = own(config.providers, id)
    if (given === undefined && current && current.baseUrl !== url) {
      result.skipped.push({ id, reason: `в baton у него свой адрес ${current.baseUrl}` })
      continue
    }
    // opencode knows the models of these providers itself, so its config may not name any.
    if (given === undefined && !Object.keys(source.models ?? {}).length) {
      result.skipped.push({ id, reason: `модели не перечислены: baton provider add ${id}` })
      continue
    }
    const anthropic = String(source.package ?? source.npm ?? '').includes('anthropic') || (given === undefined && preset?.type === 'anthropic')
    const apiKey = typeof settings.apiKey === 'string' && settings.apiKey ? settings.apiKey : undefined
    // Signed in through the browser, not with a key: only opencode itself can use that.
    if (given === undefined && !apiKey && !preset?.keyless) {
      result.skipped.push({ id, reason: `в opencode нет ключа: baton provider add ${id}` })
      continue
    }
    const reference = /^\{((?:env|file):.+)\}$/.exec(apiKey ?? '')?.[1]
    const key = reference ? resolveSecret(reference) : apiKey
    const baseUrl = anthropic
      ? url.replace(/\/+$/, '').replace(/\/v1$/, '')
      : await withVersion(url, key, text => result.warnings.push(`${id}: ${text}`))
    const models = Object.fromEntries(Object.entries<any>(source.models ?? {}).map(([name, value]) => [name, model(name, value)]))
    const headers = settings.headers ?? source.headers
    imported.push({
      id,
      provider: {
        type: anthropic ? 'anthropic' : 'openai',
        ...(source.name && { name: source.name }),
        baseUrl,
        ...(apiKey && { key: `opencode:${id}` }),
        ...(headers && { headers }),
        models,
      },
    })
    result.providers.push({ id, models: Object.keys(models).length, hasKey: !!apiKey })
  }

  const order = imported.flatMap(({ id, provider }) => Object.keys(provider.models).map(name => `${id}/${name}`))
  if (order.length && !config.chains[config.defaultChain]) {
    // The model opencode already uses goes first.
    result.chain = order.includes(raw.model) ? [raw.model, ...order.filter(item => item !== raw.model)] : order
  }
  updateConfig(target => {
    for (const { id, provider } of imported) {
      const previous = (target.providers ??= {})[id]
      const models = { ...previous?.models }
      for (const [name, value] of Object.entries(provider.models)) models[name] = { ...models[name], ...value }
      const merged = target.providers[id] = { ...previous, ...provider, models }
      // A stored key must never follow the provider to a new address.
      if (previous?.key && !provider.key && new URL(previous.baseUrl).origin !== new URL(provider.baseUrl).origin) {
        delete merged.key
        result.warnings.push(`${id}: адрес сменился, прежний ключ не перенесён: baton provider add ${id}`)
      }
    }
    if (result.chain) (target.chains ??= {})[config.defaultChain] = result.chain
  })
  return result
}
