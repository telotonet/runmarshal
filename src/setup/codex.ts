import { rmSync } from 'node:fs'
import type { Config } from '../types.ts'
import { readText, writeWithBackup } from './files.ts'
import { chainLimit } from './opencode.ts'

const MARK = '# Создано командой "baton setup codex". Запуск: codex -p baton'

export function setupCodex(file: string, options: { config: Config, port: number, tokenFile: string, remove?: boolean }): { backup?: string } {
  const { config, port, tokenFile, remove } = options
  if (remove) {
    const text = readText(file)
    if (text === undefined) return {}
    if (!text.startsWith(MARK)) throw new Error(`${file} создан не baton, не удаляю`)
    rmSync(file)
    return {}
  }
  const quote = (value: string) => JSON.stringify(value)
  const content = `${MARK}
model = ${quote(config.defaultChain)}
model_provider = "baton"
model_context_window = ${chainLimit(config, config.defaultChain).context}

[model_providers.baton]
name = "baton"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"

[model_providers.baton.auth]
command = "/bin/cat"
args = [${quote(tokenFile)}]
`
  return { backup: writeWithBackup(file, content) }
}
