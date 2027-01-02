import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { drivers as realDrivers } from './agents/index.ts'
import { aiOf, getConfig } from './config.ts'
import { paths } from './paths.ts'
import { agentAllowed, policyOf } from './policy.ts'
import type { Policy } from './policy.ts'
import { redactAnswer } from './secrets.ts'
import { packSkills, skillsFor } from './skills.ts'
import type { AgentConfig, AgentDriver, AgentType, RunRequest, Task } from './types.ts'

export type Drivers = Record<AgentType, Pick<AgentDriver, 'run'>>
export interface Thought { text: string, session?: string, read?: number } // `read`: tokens it has taken in, the whole story of the session among them

const LONGEST_MS = 20 * 60_000

/** A folder of its own, so that an agent who only thinks has no project around it. */
export function emptyRoom(): string {
  const dir = join(paths().data, 'marshal')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** One turn of an agent outside of any task. Throws in plain words when nothing came out. */
export async function turn(drivers: Drivers, id: string, config: AgentConfig, request: Omit<RunRequest, 'signal'> & { signal?: AbortSignal }, hear: (text: string) => void = () => {}): Promise<Thought> {
  const signal = request.signal ? AbortSignal.any([request.signal, AbortSignal.timeout(LONGEST_MS)]) : AbortSignal.timeout(LONGEST_MS)
  let text = '', session = request.resume, read: number | undefined
  for await (const event of drivers[config.type].run(id, config, { ...request, signal })) {
    if ('helper' in event && event.helper !== undefined) continue
    if (event.type === 'session') session = event.id
    if (event.type === 'usage') read = event.usage.input
    // What was said before a tool is not the answer.
    if (event.type === 'tool') { text = ''; hear('') }
    if (event.type === 'text') { text += (text ? '\n' : '') + event.text; hear(text) }
    if (event.type === 'end' && event.failure) throw new Error(redactAnswer(event.failure.message) || 'агент остановился без объяснений')
  }
  if (!text.trim()) throw new Error('агент ничего не ответил')
  return { text: redactAnswer(text.trim()), session, ...(read !== undefined && { read }) }
}

/** Asks an AI that has no tools and no project. `policies`: of everybody whose words are in the prompt. */
export async function think(ai: string, prompt: string, { policies = [], resume, signal, hear, drivers = realDrivers }: { policies?: Policy[], resume?: string, signal?: AbortSignal, hear?: (text: string) => void, drivers?: Drivers } = {}): Promise<Thought> {
  const config = getConfig(), found = aiOf(config, ai)
  if (!found || found.config.enabled === false) throw new Error(`ИИ ${ai} не подключён`)
  if (![policyOf(config), ...policies].every(policy => agentAllowed(config, policy, ai))) throw new Error(`ИИ «${found.config.name ?? ai}» нельзя показывать эти данные`)
  const dir = emptyRoom()
  const skills = packSkills('marshal', { given: [], hide: skillsFor(config, policyOf(config), { dir, agent: ai } as Task).hide })
  return turn(drivers, found.base, found.config, { dir, prompt, resume, readonly: true, tools: [], skills, signal }, hear)
}

/** The JSON in an answer; models like to put words around it. */
export function jsonIn(text: string): any {
  const from = text.search(/[[{]/)
  if (from < 0) return undefined
  for (const { index } of [...text.matchAll(/[\]}]/g)].reverse()) {
    if (index < from) return undefined
    try { return JSON.parse(text.slice(from, index + 1)) } catch {}
  }
}
