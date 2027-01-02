import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseJsonc } from '../config.ts'
import { paths } from '../paths.ts'
import { setRide } from '../ride.ts'
import { readText, writeWithBackup } from './files.ts'
import { opencodeConfigPath } from './import.ts'
import { stableNode } from './launchd.ts'

// Teaches Claude Code, Codex and opencode to hand work over to baton: MCP tools, the skill and the guard.
// Everything lives in the owner's settings, nothing is written into projects.

const ROOT = join(import.meta.dirname, '../..')
const LAUNCHER = join(ROOT, 'bin/baton')

type Client = 'claude' | 'codex' | 'opencode'

export interface Done { file: string, backup?: string }

export const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
const guardFile = () => join(dirname(paths().config), 'guard.sh')

// Codex asks the owner to approve every new text of a hook, so it names only the copy and never changes.
// A missing copy lets everything through: a deleted baton must not lock every folder on this Mac.
const hookCommand = (client: Client) => `[ ! -f ${shellQuote(guardFile())} ] || /bin/sh ${shellQuote(guardFile())} ${client}`

// ---------- files ----------

export function editJson(file: string, remove: boolean, change: (raw: any) => void): Done | undefined {
  const text = readText(file)
  if (text === undefined && remove) return undefined
  const raw = text?.trim() ? parseJsonc(text) as any : {}
  const before = structuredClone(raw)
  change(raw)
  if (isDeepStrictEqual(raw, before)) return undefined
  if (remove && !Object.keys(raw).length) return putFile(file, undefined) // there was nothing but ours
  const indent = /^[ \t]+(?=")/m.exec(text ?? '')?.[0] ?? '  '
  return { file, backup: writeWithBackup(file, JSON.stringify(raw, null, indent) + '\n') }
}

function setHooks(raw: any, client: Client, remove: boolean): void {
  const hooks = raw.hooks ??= {}
  const command = { type: 'command', command: hookCommand(client), timeout: 20 }
  // Only the check before an action may block on a failure: a broken guard must not stop the conversation itself.
  const strict = client === 'claude' ? { ...command, onFailure: 'block' } : command
  const ours: Record<string, object> = {
    SessionStart: { hooks: [command] },
    UserPromptSubmit: { hooks: [command] },
    PreToolUse: { matcher: '*', hooks: [strict] },
    ...(client === 'claude' && { PreSkillShellCommand: { matcher: 'Bash|PowerShell', hooks: [strict] } }),
  }
  for (const [event, group] of Object.entries(ours)) {
    const others = (hooks[event] ?? [])
      .map((item: any) => ({ ...item, hooks: (item.hooks ?? []).filter((hook: any) => !String(hook.command).includes(shellQuote(guardFile()))) }))
      .filter((item: any) => item.hooks.length)
    hooks[event] = remove ? others : [...others, group]
    if (!hooks[event].length) delete hooks[event]
  }
  if (!Object.keys(hooks).length) delete raw.hooks
}

// ---------- clients ----------

export const claudeHome = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')

function claudeMcp(remove: boolean): Done | undefined {
  const file = process.env.CLAUDE_CONFIG_DIR ? join(claudeHome(), '.claude.json') : join(homedir(), '.claude.json')
  const text = readText(file)
  const current = text?.trim() ? (parseJsonc(text) as any).mcpServers?.baton : undefined
  const wanted = remove ? undefined : { type: 'stdio', command: LAUNCHER, args: ['mcp'], alwaysLoad: true }
  if (isDeepStrictEqual(current, wanted)) return undefined
  let backup: string | undefined
  if (text !== undefined) {
    copyFileSync(file, backup = `${file}.bak-baton-${Date.now()}`)
    chmodSync(backup, 0o600)
  }
  // Every running Claude Code writes to this file, so it is changed by claude itself, under its lock.
  const claude = (...args: string[]) => {
    const { status, stderr, error } = spawnSync('claude', ['mcp', ...args], { encoding: 'utf8' })
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error('команда claude не найдена')
    if (status !== 0) throw new Error(`claude mcp ${args[0]}: ${error?.message ?? stderr.trim()}`)
  }
  if (current) claude('remove', '--scope', 'user', 'baton')
  if (wanted) claude('add-json', '--scope', 'user', 'baton', JSON.stringify(wanted))
  return { file, backup }
}

// Our table is cut out line by line: Codex rewrites this file too and may put its own tables next to ours.
export function codexToml(text: string, table: string | undefined): string {
  const rest: string[] = []
  let cut: string[] | undefined
  // The comments right above the next table belong to it.
  const giveBack = () => {
    const tail = cut?.slice(cut.findLastIndex(line => line.trim() && !line.trim().startsWith('#')) + 1) ?? []
    const first = tail.findIndex(line => line.trim())
    if (first >= 0) rest.push(...tail.slice(first))
  }
  for (const line of text.split('\n')) {
    if (/^\s*\[/.test(line)) {
      const ours = /^\s*\[mcp_servers\.baton[.\]]/.test(line)
      if (!ours) giveBack()
      cut = ours ? [] : undefined
    }
    (cut ?? rest).push(line)
  }
  giveBack()
  return [rest.join('\n').trimEnd(), table].filter(Boolean).join('\n\n') + '\n'
}

const codexTable = () => `[mcp_servers.baton]
command = ${JSON.stringify(LAUNCHER)}
args = ["mcp"]
env_vars = ["BATON_TASK", "BATON_HOME"]
tool_timeout_sec = 120`

function codexMcp(file: string, remove: boolean): Done | undefined {
  const text = readText(file)
  if (remove && !text?.includes('[mcp_servers.baton]')) return undefined
  if (!remove && text?.includes(codexTable())) return undefined
  // One more table next to this form is an error, and Codex would not start at all.
  if (/^\s*mcp_servers\s*=/m.test(text?.split(/^\s*\[/m)[0] ?? '')) throw new Error(`в ${file} серверы записаны в одну строку: mcp_servers = { … }. Перепишите их таблицами [mcp_servers.ИМЯ] и повторите`)
  return { file, backup: writeWithBackup(file, codexToml(text ?? '', remove ? undefined : codexTable())) }
}

const PLUGIN_MARK = '// Создано командой "baton setup agents"'

// These files are ours as a whole, so there is nothing of the owner's to keep a copy of.
export function putFile(file: string, content: string | undefined): Done | undefined {
  if (readText(file) === content) return undefined
  if (content === undefined) rmSync(file)
  else {
    const backup = writeWithBackup(file, content)
    if (backup) rmSync(backup)
  }
  return { file }
}

function skill(folder: string, remove: boolean): Done | undefined {
  const done = putFile(join(folder, 'SKILL.md'), remove ? undefined : readFileSync(join(ROOT, 'skills/baton/SKILL.md'), 'utf8'))
  if (remove && existsSync(folder)) try { rmdirSync(folder) } catch {} // the owner's own files stay
  return done
}

function skillLink(link: string, target: string, remove: boolean): Done | undefined {
  const found = lstatSync(link, { throwIfNoEntry: false })
  if (remove) {
    if (!found?.isSymbolicLink() || readlinkSync(link) !== target) return undefined
    unlinkSync(link) // rmSync leaves a link whose target is already gone
    return { file: link }
  }
  if (found) return undefined
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link)
  return { file: link }
}

// The guard comes after the tools and leaves before them: without the tools it would only stand in the way.
function setupClient(client: Client, remove: boolean): (Done | undefined)[] {
  if (client !== 'opencode') {
    const tools = () => client === 'claude' ? claudeMcp(remove) : codexMcp(join(HOMES.codex(), 'config.toml'), remove)
    const guard = () => editJson(join(HOMES[client](), client === 'claude' ? 'settings.json' : 'hooks.json'), remove, raw => setHooks(raw, client, remove))
    return (remove ? [guard, tools] : [tools, guard]).map(step => step())
  }
  const file = opencodeConfigPath()
  const plugin = readFileSync(join(import.meta.dirname, 'opencode-plugin.js'), 'utf8').replace("'@GUARD@'", JSON.stringify(guardFile()))
  return [
    editJson(file, remove, raw => {
      const servers = (raw.mcp ??= {}).servers ??= {}
      if (remove) delete servers.baton
      else servers.baton = { type: 'local', command: [LAUNCHER, 'mcp'], codemode: false, protocol: 'legacy' }
      if (!Object.keys(servers).length) delete raw.mcp.servers
      if (!Object.keys(raw.mcp).length) delete raw.mcp
    }),
    putFile(join(dirname(file), 'plugins/baton-guard.js'), remove ? undefined : `${PLUGIN_MARK}\n${plugin}`),
  ]
}

const HOMES: Record<Client, () => string> = {
  claude: claudeHome,
  codex: () => process.env.CODEX_HOME ?? join(homedir(), '.codex'),
  opencode: () => dirname(opencodeConfigPath()),
}

export function setupAgents({ remove = false }: { remove?: boolean } = {}): { done: Done[], problems: string[], clients: Client[] } {
  const done: (Done | undefined)[] = []
  const problems: string[] = []
  const clients = (Object.keys(HOMES) as Client[]).filter(client => existsSync(HOMES[client]()))
  // The guard goes first when it is added and last when it is taken away, so no hook ever points at nothing.
  const script = readFileSync(join(ROOT, 'bin/guard'), 'utf8')
    .replace("'@NODE@'", shellQuote(stableNode(process.execPath))).replace("'@GUARD@'", shellQuote(join(ROOT, 'src/guard.ts')))
  if (!remove) done.push(putFile(guardFile(), script))
  else try {
    done.push(...setRide(false))
    rmSync(join(dirname(guardFile()), 'news'), { recursive: true, force: true })
  } catch (error) {
    problems.push(`claude: ${(error as Error).message}`)
  }
  const shared = join(homedir(), '.agents/skills/baton')
  done.push(skill(shared, remove))
  if (clients.includes('claude')) done.push(skillLink(join(claudeHome(), 'skills/baton'), shared, remove))
  for (const client of clients) {
    try {
      done.push(...setupClient(client, remove))
    } catch (error) {
      problems.push(`${client}: ${(error as Error).message}`)
    }
  }
  if (remove && !problems.length) {
    done.push(putFile(guardFile(), undefined))
    rmSync(join(dirname(guardFile()), 'guard'), { recursive: true, force: true })
  }
  return { done: done.filter(item => item !== undefined), problems, clients }
}
