import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfig, own } from './config.ts'
import { limitsOf } from './limits.ts'
import { paths } from './paths.ts'

// Marks and prices of models from an open catalogue, kept beside the database. Without network the old ones stay.

export interface Rating { code?: number, general?: number, in?: number, out?: number, cached?: number, context?: number, images?: boolean } // USD per 1M tokens
export interface Ratings { at: number, models: Record<string, Rating> } // by nameOf()

export const SOURCE = 'Artificial Analysis, через OpenRouter'
const CATALOGUE = 'https://openrouter.ai/api/v1/models'
const DAY = 24 * 60 * 60_000
const HOUR = 60 * 60_000
const LONGEST = 20 * 1024 * 1024
const FEWEST = 100 // a catalogue with less is not the one we know, and so is one that has lost half of its marks

/** One model under the names of different services: "zai-org/GLM-5.3" and "gpuai/glm-5.3". The effort after "#" is not a part of it. */
export const nameOf = (model: string): string => model.slice(model.lastIndexOf('/') + 1).replace(/#.*$/, '').toLowerCase().replace(/[._\s]+/g, '-')

// Other prices of the same model at the same service.
const VARIANT = /:(?:batch|free|tee|nitro|floor)$/
export const isVariant = (model: string): boolean => VARIANT.test(nameOf(model))
// What Claude Code calls the newest of a family. The plan of "opusplan" is made by Opus, but the work is done by Sonnet.
const NEWEST: Record<string, string> = { opus: 'opus', sonnet: 'sonnet', haiku: 'haiku', fable: 'fable', opusplan: 'sonnet' }
const CLAUDE = /^(?:(?:\w+-)?anthropic-)?(claude-.+?)(?:[-@]20\d{6})?(?:-v\d+(?::\d+)?)?$/

/** The name of the catalogue for a model that is written in another way: "opus[1m]", "us.anthropic.claude-…-v1:0", "glm-5.3:free". */
export function knownAs(ratings: Ratings | undefined, model: string): string {
  const models = ratings?.models ?? {}
  const said = nameOf(model)
  if (own(models, said)) return said
  const name = said.replace(/\[1m\]$/, '').replace(VARIANT, '').replace(CLAUDE, '$1')
  const family = own(NEWEST, name)
  return family && Object.keys(models).filter(id => id.startsWith(`claude-${family}-`)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1) || name
}

const file = () => join(paths().data, 'ratings.json')
let cache: { stamp: string, ratings: Ratings } | undefined

export function readRatings(): Ratings | undefined {
  const stat = statSync(file(), { throwIfNoEntry: false })
  if (!stat) return undefined
  const stamp = `${file()}:${stat.mtimeMs}:${stat.size}`
  if (cache?.stamp !== stamp) {
    try {
      const ratings = JSON.parse(readFileSync(file(), 'utf8'))
      if (!isObject(ratings?.models)) return undefined
      cache = { stamp, ratings }
    } catch {
      return undefined
    }
  }
  return cache!.ratings
}

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null && !Array.isArray(value)

const number = (value: unknown, scale = 1): number | undefined => {
  const found = typeof value === 'number' ? value : typeof value === 'string' && value ? Number(value) : NaN
  return Number.isFinite(found) && found >= 0 ? Math.round(found * scale * 1e6) / 1e6 : undefined
}

const mark = (value: unknown): number | undefined => { const found = number(value); return found !== undefined && found <= 100 ? found : undefined }
const marked = (models: Ratings['models'] = {}): number => Object.values(models).filter(({ code }) => code !== undefined).length

export function parseCatalogue(body: any): Ratings['models'] {
  const models: Ratings['models'] = {}
  for (const { id, pricing, context_length, architecture, benchmarks } of Array.isArray(body?.data) ? body.data.filter(isObject) : []) {
    // "model:batch" and "model:free" are other prices of the same model.
    if (typeof id !== 'string' || id.includes(':') || id.startsWith('~')) continue
    const { coding_agent_index, intelligence_index } = benchmarks?.artificial_analysis ?? {}
    models[nameOf(id)] = {
      code: mark(coding_agent_index), general: mark(intelligence_index),
      in: number(pricing?.prompt, 1e6), out: number(pricing?.completion, 1e6),
      // Zero here is a gap in the catalogue.
      cached: number(pricing?.input_cache_read, 1e6) || undefined,
      context: number(context_length), images: architecture?.input_modalities?.includes('image') === true,
    }
  }
  return models
}

async function textOf(response: Response): Promise<string> {
  const pieces: Uint8Array[] = []
  let size = 0
  for await (const piece of response.body ?? []) {
    if ((size += piece.length) > LONGEST) throw new Error('too long')
    pieces.push(piece)
  }
  return Buffer.concat(pieces).toString()
}

/** Says nothing about the owner: no key, no names. False when the old marks stay. */
export async function refresh(get: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await get(CATALOGUE, { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) return false
    const models = parseCatalogue(JSON.parse(await textOf(response)))
    if (Object.keys(models).length < FEWEST || marked(models) < marked(readRatings()?.models) / 2) return false
    const temp = `${file()}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ at: Date.now(), models } satisfies Ratings), { mode: 0o600 })
    renameSync(temp, file())
    return true
  } catch {
    return false
  }
}

/** Asks once a day, and only while some crew chooses its AIs by itself. */
export function keepRatings(get?: typeof fetch) {
  let asking: Promise<unknown> | undefined
  let tried = 0
  const look = (): Promise<unknown> | undefined => {
    const age = Date.now() - (readRatings()?.at ?? 0)
    // A date in the future comes from a clock that was wrong.
    if (getConfig().ratings === false || (age >= 0 && age < DAY) || Date.now() - tried < HOUR) return asking
    tried = Date.now()
    return asking = refresh(get).finally(() => { asking = undefined })
  }
  const timer = setInterval(() => {
    const config = getConfig()
    if (Object.keys(config.crews).some(id => { const { choice, freeFirst } = limitsOf(config, id); return choice !== 'off' || freeFirst })) void look()
  }, HOUR)
  timer.unref()
  return {
    /** Waits only for the very first marks: old ones are better than a pause. */
    async ready(): Promise<void> {
      const asked = look()
      if (!readRatings()) await asked
    },
    close: () => clearInterval(timer),
  }
}
