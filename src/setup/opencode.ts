import { candidates, parseJsonc } from '../config.ts'
import type { Policy } from '../policy.ts'
import type { Config } from '../types.ts'
import { readText, writeWithBackup } from './files.ts'

const DEFAULT_CONTEXT = 128_000
const DEFAULT_OUTPUT = 16_384
const MAX_OUTPUT = 32_000

export function chainLimit(config: Config, chain: string, policy?: Policy): { context: number, output: number } {
  const first = candidates(config, chain, policy).slice(0, 3)
  const smallest = (values: (number | undefined)[], fallback: number) => {
    const known = values.filter(value => value !== undefined)
    return known.length ? Math.min(...known) : fallback
  }
  // One model was chosen, and those behind it only replace it.
  if (chain.includes('/')) first.splice(1)
  const context = smallest(first.map(({ spec }) => spec.context), DEFAULT_CONTEXT)
  // Clients reserve room for the whole answer, so a huge output limit makes them compact the conversation all the time.
  return { context, output: Math.floor(Math.min(context / 4, MAX_OUTPUT, smallest(first.map(({ spec }) => spec.output), DEFAULT_OUTPUT))) }
}

/** How opencode has to know a chain or a model of the gateway. */
export const modelEntry = (config: Config, name: string) =>
  ({ name, capabilities: { tools: true, input: ['text', 'image'], output: ['text'] }, limit: chainLimit(config, name) })

export function setupOpencode(file: string, options: { config: Config, port: number, tokenFile: string, remove?: boolean }): { backup?: string } {
  const { config, port, tokenFile, remove } = options
  const text = readText(file)
  if (text === undefined && remove) return {}
  const raw = text === undefined ? { $schema: 'https://opencode.ai/config.json' } : parseJsonc(text) as any
  if (remove) {
    if (!raw.providers?.baton) return {}
    delete raw.providers.baton
    if (!Object.keys(raw.providers).length) delete raw.providers
  } else {
    const chains = Object.keys(config.chains).filter(chain => candidates(config, chain).length)
    if (!chains.length) throw new Error('Нет ни одной цепочки с моделями: сначала baton chain best провайдер/модель')
    const models = chains.map(chain => [chain, modelEntry(config, chain)])
    ;(raw.providers ??= {}).baton = {
      name: 'baton',
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: `{file:${tokenFile}}`,
        // Set only when baton itself runs opencode: the gateway then applies the allow list of the task's project.
        headers: { 'x-baton-task': '{env:BATON_TASK}' },
      },
      models: Object.fromEntries(models),
    }
  }
  const indent = /^[ \t]+(?=")/m.exec(text ?? '')?.[0] ?? '  '
  return { backup: writeWithBackup(file, JSON.stringify(raw, null, indent) + '\n') }
}
