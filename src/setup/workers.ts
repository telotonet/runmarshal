import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { childEnv } from '../agents/process.ts'
import { getConfig, updateConfig } from '../config.ts'

export const TITLES = { claude: 'Claude Code', codex: 'Codex', opencode: 'opencode' }

// What a program says, or undefined when it is not here or has failed.
export const answer = (command: string, ...args: string[]) => new Promise<string | undefined>(done =>
  execFile(command, args, { encoding: 'utf8', timeout: 20_000, env: childEnv({ type: 'command' }, { dir: homedir() }) }, (error, stdout) => done(error ? undefined : stdout)))

/** Whoever is signed in may work at once. A list of models proves nothing, so the programs themselves are asked. */
export async function signedIn(): Promise<Record<string, object>> {
  const [claude, codex] = await Promise.all([answer('claude', 'auth', 'status'), answer('codex', 'login', 'status')])
  let known = false
  try { known = JSON.parse(claude ?? '').loggedIn === true } catch {}
  return {
    ...(known && { claude: { type: 'claude', name: TITLES.claude } }),
    ...(codex !== undefined && { codex: { type: 'codex', name: TITLES.codex } }),
  }
}

/** The same, and when nobody is signed in, opencode with a model of its own choice: on the page that is better than nobody. */
export async function anyone(): Promise<Record<string, object>> {
  const found = await signedIn()
  return Object.keys(found).length || !(await answer('opencode', 'models'))?.trim() ? found : { opencode: { type: 'opencode', name: 'OpenCode' } }
}

/** Gives work to those found. The agents the owner has already chosen are left as they are. */
export function enlist(found: Record<string, object>): string[] {
  if (Object.keys(getConfig().agents).length || !Object.keys(found).length) return []
  updateConfig(raw => {
    raw.agents = found
    ;(raw.teams ??= {})[raw.defaultTeam ?? 'default'] ??= Object.keys(found)
  })
  return Object.keys(found)
}
