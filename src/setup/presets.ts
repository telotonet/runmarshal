import type { ProviderConfig } from '../types.ts'

export interface Preset {
  type: ProviderConfig['type']
  baseUrl: string
  keyless?: true
}

const openai = (baseUrl: string): Preset => ({ type: 'openai', baseUrl })

export const PRESETS: Record<string, Preset> = {
  openai: openai('https://api.openai.com/v1'),
  anthropic: { type: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  openrouter: openai('https://openrouter.ai/api/v1'),
  groq: openai('https://api.groq.com/openai/v1'),
  deepseek: openai('https://api.deepseek.com/v1'),
  gemini: openai('https://generativelanguage.googleapis.com/v1beta/openai'),
  mistral: openai('https://api.mistral.ai/v1'),
  xai: openai('https://api.x.ai/v1'),
  cerebras: openai('https://api.cerebras.ai/v1'),
  together: openai('https://api.together.ai/v1'),
  fireworks: openai('https://api.fireworks.ai/inference/v1'),
  moonshot: openai('https://api.moonshot.ai/v1'),
  zai: openai('https://api.z.ai/api/paas/v4'),
  ollama: { ...openai('http://127.0.0.1:11434/v1'), keyless: true },
  lmstudio: { ...openai('http://127.0.0.1:1234/v1'), keyless: true },
}
