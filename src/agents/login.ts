import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseJsonc, serviceOf } from '../config.ts'
import type { AgentConfig, Login } from '../types.ts'
import { binary, childEnv } from './process.ts'

// Whether an agent is signed in, asked from its own program and without a request to a model.
// Only a clear "no" counts: a check that went wrong must not stop an agent that works.

const ASK_MS = 30_000
const REMEMBER_MS = 10 * 60_000

interface Answer { stdout: string, stderr: string, missing: boolean }

// opencode starts the owner's servers of tools for any question and leaves some of them running for good. A question needs none of them.
export function withoutServers(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const own: any = parseJsonc(env.OPENCODE_CONFIG_CONTENT || '{}')
  return { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...own, policies: [...own.policies ?? [], { action: 'mcp.use', resource: '*', effect: 'deny' }] }) }
}

function ask(argv: string[], config: AgentConfig): Promise<Answer> {
  return new Promise(resolve => {
    const env = childEnv(config, { dir: homedir() })
    const child = execFile(argv[0], argv.slice(1), { cwd: homedir(), env: config.type === 'opencode' && argv[1] !== 'debug' ? withoutServers(env) : env, timeout: ASK_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ stdout, stderr, missing: error?.code === 'ENOENT' }))
    child.stdin?.on('error', () => {})
    child.stdin?.end()
  })
}

const parsed = (text: string): any => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
const has = (args: string[] = [], pattern: RegExp) => args.some(arg => pattern.test(arg))

export async function claudeLogin(config: AgentConfig, program = binary('claude', config)): Promise<Login> {
  // A settings file among the flags may bring a key of its own.
  if (has(config.args, /^--settings(?:=|$)/)) return 'unknown'
  const { stdout, missing } = await ask([program, 'auth', 'status'], config)
  const signed = parsed(stdout)?.loggedIn
  return missing ? 'missing' : signed === true ? 'in' : signed === false ? 'out' : 'unknown'
}

export async function codexLogin(config: AgentConfig): Promise<Login> {
  const { CODEX_HOME, CODEX_API_KEY } = childEnv(config, { dir: homedir() })
  const file = join(CODEX_HOME || join(homedir(), '.codex'), 'config.toml')
  // `login status` speaks only of OpenAI, and these work without it.
  if (CODEX_API_KEY || has(config.args, /model_provider|^--oss$|^-p|^--profile/) || (existsSync(file) && /^\s*model_provider\s*=/m.test(readFileSync(file, 'utf8')))) return 'unknown'
  const { stdout, stderr, missing } = await ask([binary('codex', config), 'login', 'status'], config)
  const said = `${stdout}\n${stderr}`
  return missing ? 'missing' : /^Not logged in/m.test(said) ? 'out' : /^Logged in/m.test(said) ? 'in' : 'unknown'
}

// ---------- opencode ----------

/** What opencode is signed in to. `ways` are key, env, oauth or external; labels and ids are dropped at once, there may be a mail in them. */
export interface Account { id: string, name: string, ways: string[], broken?: true }

const remembered = new Map<string, { at: number, accounts: Account[] }>()

/** Throws when opencode does not answer. */
export async function opencodeAccounts(config: AgentConfig, fresh = false): Promise<Account[]> {
  const argv = [binary('opencode', config), 'auth', 'list', '--standalone', '--format', 'json']
  const key = JSON.stringify([argv, config.env])
  const known = remembered.get(key)
  if (known && !fresh && Date.now() - known.at < REMEMBER_MS) return known.accounts
  const { stdout, missing } = await ask(argv, config)
  const list = parsed(stdout)
  if (missing) throw Object.assign(new Error('opencode не установлен'), { code: 'ENOENT' })
  if (!Array.isArray(list)) throw new Error('opencode не сказал, куда он вошёл')
  const accounts = list.filter(item => typeof item?.id === 'string' && item.connections?.length).map(({ id, name, connections }): Account => ({
    id, name: String(name ?? id), ways: connections.map(({ type, method }: any) => String(type === 'env' ? 'env' : method)),
    ...(connections.every(({ status }: any) => status?.status === 'needs_auth') && { broken: true as const }),
  }))
  remembered.set(key, { at: Date.now(), accounts })
  return accounts
}

// Anthropic does not let other programs use a plan, so only its keys are good. One stored sign-in is enough to refuse:
// opencode does not say which of them it takes.
export const isCopied = ({ id, ways }: Account): boolean => id === 'anthropic' && ways.some(way => way !== 'key' && way !== 'env')

// These two come only from a sign-in. Any other service may have its key in the settings of opencode or from a plugin.
export const ONLY_SIGNED = ['github-copilot', 'claude-agent']

export async function opencodeLogin(config: AgentConfig, fresh = true): Promise<Login> {
  const service = serviceOf(config)
  if (service === undefined || service === 'baton') return 'unknown'
  let accounts: Account[]
  try {
    accounts = await opencodeAccounts(config, fresh)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown'
  }
  const account = accounts.find(({ id }) => id === service)
  if (!account) return ONLY_SIGNED.includes(service) ? 'out' : 'unknown'
  if (isCopied(account)) return 'copied'
  if (account.broken) return 'out'
  return service === 'claude-agent' ? insideOpencode(config) : 'in'
}

/** opencode calls Claude Agent connected without asking Claude Code itself. */
export async function insideOpencode(config: AgentConfig): Promise<Login> {
  const own = await ask([binary('opencode', config), 'debug', 'config', '--standalone'], config)
  const sources = parsed(own.stdout)
  // Another folder, address or key: `claude auth status` would speak of the wrong one.
  const settings = Array.isArray(sources) ? sources.map(({ info }: any) => info?.providers?.['claude-agent']?.settings) : []
  if (settings.some(item => item && ['configDir', 'baseURL', 'apiKey', 'authToken'].some(name => name in item))) return 'unknown'
  return claudeLogin({ ...config, args: [] }, childEnv(config, { dir: homedir() }).OPENCODE_CLAUDE_PATH || 'claude')
}
