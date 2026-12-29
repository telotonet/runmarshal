import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { rate } from '../choice.ts'
import { nameOf, readRatings } from '../ratings.ts'
import type { AgentConfig, Config, PlanModels } from '../types.ts'
import { binary, childEnv } from './process.ts'

// Which models a subscription offers. Codex is asked itself; Claude Code has no such list, so the newest of each family are taken from the catalogue.

const FAMILIES = ['opus', 'sonnet', 'haiku']

const ofCodex = (config: AgentConfig): Promise<string[]> => new Promise((resolve, reject) => {
  execFile(binary('codex', config), ['debug', 'models'], { cwd: homedir(), env: childEnv(config, { dir: homedir() }), timeout: 30_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
    try {
      resolve(JSON.parse(stdout).models.filter(({ visibility }: any) => visibility === 'list').map(({ slug }: any) => String(slug)))
    } catch {
      reject(new Error((error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'Codex не установлен' : 'Codex не назвал свои модели'))
    }
  }).stdin?.end()
})

const ofClaude = (): string[] => {
  const names = Object.keys(readRatings()?.models ?? {})
  const newest = (family: string) => names.filter(name => name.startsWith(`claude-${family}-`)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1)
  return FAMILIES.map(newest).filter(name => name !== undefined)
}

export async function planModels(config: Config): Promise<PlanModels[]> {
  const agents = Object.entries(config.agents).filter(([, { type, enabled }]) => enabled !== false && (type === 'claude' || type === 'codex'))
  const known = (model: string) => rate(readRatings(), model)
  return Promise.all(agents.map(async ([agent, settings]): Promise<PlanModels> => {
    const { name = agent, model: own, models: on = [], type } = settings
    const base = { agent, name, own, on }
    try {
      const found = type === 'codex' ? await ofCodex(settings) : ofClaude()
      const all = [...new Set([...found, ...on])].filter(id => !own || (nameOf(id) !== nameOf(own) && (!known(id) || known(id) !== known(own)))) // "opus" is the newest one
      return { ...base, models: all.map(id => ({ id, code: known(id)?.code })) }
    } catch (error) {
      return { ...base, models: on.map(id => ({ id })), error: (error as Error).message }
    }
  }))
}
