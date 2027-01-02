import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { paths } from '../paths.ts'
import { readText } from './files.ts'

// launchd knows services by name only, for the whole login: a baton with another home must never stop the owner's one.
const foreignHome = () => homedir() !== userInfo().homedir
export const label = () => 'com.baton.daemon' + (process.env.BATON_HOME || foreignHome() ? `.${createHash('sha1').update(paths().config).digest('hex').slice(0, 8)}` : '')
export const plistPath = () => join(homedir(), 'Library/LaunchAgents', `${label()}.plist`)

export type Exec = (command: string, args: string[]) => { status: number | null, stderr: string }

const launchctl: Exec = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  return { status: result.status, stderr: result.stderr ?? String(result.error) }
}

// Homebrew deletes the versioned Cellar folder on upgrade, while <prefix>/opt/<formula> always points at the installed one.
export function stableNode(node: string): string {
  const stable = node.replace(/\/Cellar\/([^/]+)\/[^/]+\//, '/opt/$1/')
  return existsSync(stable) && realpathSync(stable) === realpathSync(node) ? stable : node
}

export function plist(options: { node: string, cli: string, log: string, home?: string, batonHome?: string, language?: string }): string {
  const { node, cli, log, home = homedir(), batonHome, language } = options
  const xml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const string = (value: string) => `<string>${xml(value)}</string>`
  const path = [...new Set([dirname(node), '/opt/homebrew/bin', '/opt/homebrew/sbin', join(home, '.local/bin'), join(home, '.opencode/bin'), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])]
  const env = { PATH: path.join(':'), ...(foreignHome() && { HOME: home }), ...(batonHome && { BATON_HOME: batonHome }), ...(language && { RUNMARSHAL_LANG: language }) }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(label())}
  <key>ProgramArguments</key>
  <array>${[node, '--disable-warning=ExperimentalWarning', cli, 'serve'].map(string).join('')}</array>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(env).map(([key, value]) => `<key>${key}</key>${string(value)}`).join('')}</dict>
  <key>KeepAlive</key><true/>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key>${string(log)}
  <key>StandardErrorPath</key>${string(log)}
</dict>
</plist>
`
}

interface Options { file?: string, exec?: Exec, uid?: number, cli?: string }

const domain = (uid = process.getuid!()) => `gui/${uid}`

export async function down({ exec = launchctl, uid }: Options = {}): Promise<boolean> {
  const service = `${domain(uid)}/${label()}`
  if (exec('launchctl', ['bootout', service]).status !== 0) return false
  // bootout returns before the process is gone, and bootstrap fails until it is.
  for (let i = 0; i < 100 && exec('launchctl', ['print', service]).status === 0; i++) await sleep(100)
  return true
}

export async function up(options: Options = {}): Promise<void> {
  const { file = plistPath(), exec = launchctl, uid, cli = join(import.meta.dirname, '../cli.ts') } = options
  const { log } = paths()
  mkdirSync(dirname(log), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(file), { recursive: true })
  // Once chosen, the language stays when somebody restarts the service without it.
  const language = process.env.RUNMARSHAL_LANG || /<key>RUNMARSHAL_LANG<\/key><string>(\w+)</.exec(readText(file) ?? '')?.[1]
  const content = plist({ node: stableNode(process.execPath), cli, log, batonHome: process.env.BATON_HOME, language })
  const changed = readText(file) !== content
  const loaded = exec('launchctl', ['print', `${domain(uid)}/${label()}`]).status === 0
  if (loaded && !changed) return
  if (loaded) await down({ exec, uid })
  writeFileSync(file, content, { mode: 0o644 })
  const result = exec('launchctl', ['bootstrap', domain(uid), file])
  if (result.status !== 0) throw new Error(`launchctl не запустил службу: ${result.stderr.trim()}`)
}

export async function restart(options: Options = {}): Promise<void> {
  await down(options)
  await up(options)
}

