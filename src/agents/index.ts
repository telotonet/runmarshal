import type { AgentConfig, AgentDriver, AgentType, Connections, Session } from '../types.ts'
import { claude } from './claude.ts'
import { codex } from './codex.ts'
import { command } from './command.ts'
import { opencode } from './opencode.ts'

export const drivers: Record<AgentType, AgentDriver> = { claude, codex, opencode, command }

/** Who of a program asks the gateway. Empty when the program does not say. */
export const sessionOf = (headers: Parameters<NonNullable<AgentDriver['session']>>[0]): Session =>
  Object.values(drivers).map(driver => driver.session?.(headers)).find(session => session !== undefined) ?? {}

/** Which of his own connections the owner may lend to a crew that works in this folder. */
export async function connections(agents: Record<string, AgentConfig>, dir: string): Promise<Connections> {
  const asked = Object.entries(agents).filter(([, { enabled, type }]) => enabled !== false && drivers[type].servers).map(([id, config]) => ({ name: config.name ?? id, config }))
  const answers = await Promise.allSettled(asked.map(({ config }) => drivers[config.type].servers!(config, { dir, prompt: '', signal: AbortSignal.timeout(30_000) })))
  const found = new Map<string, string[]>()
  answers.forEach((answer, index) => {
    if (answer.status === 'fulfilled') for (const name of new Set(answer.value)) found.set(name, [...found.get(name) ?? [], asked[index].name])
  })
  return {
    found: [...found].map(([name, at]) => ({ name, at })).sort((a, b) => a.name.localeCompare(b.name)),
    unread: asked.filter((_, index) => answers[index].status === 'rejected').map(({ name }) => name),
  }
}
