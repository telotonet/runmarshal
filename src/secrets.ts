import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { getConfig, isTrackerUrl, parseJsonc } from './config.ts'
import { expandHome } from './paths.ts'
import type { Config, TrackerConfig } from './types.ts'
import { credential } from './vault.ts'

const KEYCHAIN_CACHE_MS = 30_000
const HIDDEN = '[скрыто]'

const issued = new Set<string>()
const keychainCache = new Map<string, { at: number, value: string }>()

export function resolveSecret(ref: string): string | undefined {
  const value = lookup(ref)?.trim() || undefined
  if (value && value.length >= 6) issued.add(value)
  return value
}

// An agent may quote a key that nobody has asked for yet, so redact() has to know all of them in advance.
export function rememberSecrets(config: Config): void {
  for (const ref of [...Object.values(config.providers).map(provider => provider.key), config.hub?.token, ...Object.values(config.trackers ?? {}).map(tracker => tracker.token)]) {
    if (ref) resolveSecret(ref)
  }
}

function lookup(ref: string): string | undefined {
  const [, scheme, name] = /^(env|file|opencode|keychain|mcp|vault):(.+)$/s.exec(ref) ?? []
  switch (scheme) {
    case 'env': return process.env[name]
    case 'file': return readOptional(expandHome(name))
    case 'opencode': return fromOpencode(name)
    case 'keychain': return fromKeychain(name)
    case 'mcp': return fromMcp(name)
    case 'vault': return fromVault(name)
    default: throw new Error('unknown secret reference')
  }
}

function readOptional(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function fromVault(name: string): string | undefined {
  try {
    return credential('key', name)
  } catch {
    return undefined
  }
}

let opencodeConfig: any
const keyIn = (entry: any): unknown => entry?.settings?.apiKey ?? entry?.options?.apiKey

function readOpencode(): any {
  try {
    opencodeConfig = parseJsonc(readFileSync(join(homedir(), '.config/opencode/opencode.json'), 'utf8'))
    for (const entry of [...Object.values(opencodeConfig?.providers ?? {}), ...Object.values(opencodeConfig?.provider ?? {})]) {
      const key = keyIn(entry)
      // Local servers get stub keys such as "ollama": hiding those would garble ordinary text.
      if (typeof key === 'string' && key.length >= 6 && /\d/.test(key) && !key.startsWith('{')) issued.add(key)
    }
  } catch {
    // Somebody is editing the file right now: the last version that was read still works.
  }
  return opencodeConfig
}

function fromOpencode(provider: string): string | undefined {
  const config = readOpencode()
  return substituted(keyIn(config?.providers?.[provider]) ?? keyIn(config?.provider?.[provider]))
}

function substituted(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const substitution = /^\{((?:env|file):.+)\}$/.exec(value)
  return substitution ? lookup(substitution[1]) : value
}

// Newer versions of opencode keep the servers in `mcp.servers`, older ones right in `mcp`.
const mcpServers = (): Record<string, any> => { const { servers, ...old } = readOpencode()?.mcp ?? {}; return { ...old, ...servers } }

// mcp:NAME/VARIABLE, what the settings of opencode give to that server.
function fromMcp(name: string): string | undefined {
  const slash = name.lastIndexOf('/')
  return substituted(mcpServers()[name.slice(0, slash)]?.environment?.[name.slice(slash + 1)])
}

/** Each Jira that opencode knows, with a reference to its key and never the key. */
export function foundTrackers(): (TrackerConfig & { name: string })[] {
  return Object.entries(mcpServers()).flatMap(([name, server]) => {
    const url = substituted(server?.environment?.JIRA_URL)?.trim()
    return isTrackerUrl(url) && server.environment.JIRA_PERSONAL_TOKEN ? [{ type: 'jira' as const, name, url, token: `mcp:${name}/JIRA_PERSONAL_TOKEN` }] : []
  })
}

/** An agent or a check has no need of the key of a tracker, whatever the variable is called. */
export function withoutTrackerKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keys = Object.values(getConfig().trackers ?? {}).flatMap(({ token }) => resolveSecret(token) ?? [])
  return Object.fromEntries(Object.entries(env).filter(([, value]) => !keys.some(key => value?.includes(key))))
}

function fromKeychain(service: string): string | undefined {
  const cached = keychainCache.get(service)
  if (cached && Date.now() - cached.at < KEYCHAIN_CACHE_MS) return cached.value
  try {
    const value = execFileSync('security', ['find-generic-password', '-s', service, '-w'], {
      encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    keychainCache.set(service, { at: Date.now(), value })
    return value
  } catch {
    return undefined
  }
}

const KEY_LIKE = [
  /\bsk-[\w*-]{8,}/g,
  /\b(?:gh[pousr]_|github_pat_|gsk_|xai-|AIza)[\w-]{10,}/g,
  /\beyJ[\w-]{8,}(?:\.[\w-]+)*/g,
  /\b\d{8,}:[\w-]{30,}/g,
]
// A digit is required so that prose like "missing bearer authentication" stays readable.
const BEARER = /\b(bearer\s+)(?=\S*\d)[\w.~+/=-]{12,}/gi

// The address of a repository, "git@github.com:…", looks like a mail but is nobody's.
const MAIL = /(?<![\w.+-])(?!git@)[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi
/** For the answers of services: some of them name the account. */
export const redactAnswer = (text: string): string => redact(text).replace(MAIL, HIDDEN)

// Whoever reads a ticket or a finding has to see all that an AI will: marks that show nothing on the screen can carry hidden words.
export const clean = (text: unknown): string => typeof text !== 'string' ? ''
  : redact(text.replace(/\r\n?/g, '\n').replace(/[^\P{C}\n\t]|[\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u{115F}\u{1160}\u{3164}\u{FFA0}]/gu, '')).trim()

export function redact(text: string): string {
  for (const secret of [...issued].sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, HIDDEN)
  for (const pattern of KEY_LIKE) text = text.replace(pattern, HIDDEN)
  return text.replace(BEARER, `$1${HIDDEN}`)
}
