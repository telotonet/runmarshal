import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { parseJsonc, realPath } from './config.ts'
import { clipLine } from './handoff.ts'
import { expandHome } from './paths.ts'
import { redact } from './secrets.ts'
import type { Config, Skill } from './types.ts'

// Which skills lie on this Mac. It looks wider than any single program does, on purpose: what is missed here stays open to every agent.

const DEPTH = 6
const FILE = /^skill\.md$/i
// The folders the programs look for, next to the code or at home.
const SKILLS = ['.agents/skills', '.codex/skills', '.claude/skills', '.opencode/skills', '.opencode/skill']
const COMMANDS = '.claude/commands'
const TITLES = { claude: 'Claude Code', codex: 'Codex', opencode: 'opencode' }

type Program = keyof typeof TITLES
type Place = { of: Program, path: string, commands?: true, plugin?: string }

/** Files below that `wanted` takes, links followed. Throws only when the folder itself is there and cannot be read. */
export function below(root: string, wanted: (name: string, depth: number) => boolean): string[] {
  const visit = (folder: string, above: string[]): string[] => {
    const real = realpathSync.native(folder)
    if (above.includes(real)) return []
    return readdirSync(folder).filter(name => !name.startsWith('.') && name !== 'node_modules').flatMap(name => {
      const path = join(folder, name)
      try {
        const stat = statSync(path)
        if (stat.isFile()) return wanted(name, above.length) ? [path] : []
        return stat.isDirectory() && above.length < DEPTH ? visit(path, [...above, real]) : []
      } catch {
        return [] // a dead link, or a folder that is closed to the agents too
      }
    })
  }
  try {
    return visit(root, [])
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) return []
    throw error
  }
}

const textOf = (path: string): string => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/** A field of the header, also when its text takes several lines. */
function field(head: string, name: string): string | undefined {
  const [, first, more] = new RegExp(`^${name}:[ \\t]*(.*)((?:\\r?\\n[ \\t]+.*)*)`, 'm').exec(head) ?? []
  if (first === undefined) return undefined
  const text = [/^[>|][+-]?\s*$/.test(first) ? '' : first, ...more.split('\n')].map(line => line.trim()).filter(Boolean).join(' ')
  return text.replace(/^(["'])(.*)\1$/, '$2') || undefined
}

const headOf = (text: string): string[] => /^---\r?\n([\s\S]*?)\r?\n---/.exec(text) ?? ['', '']

function skillAt(path: string, id: string): Skill {
  const text = textOf(path), [all, head] = headOf(text)
  const about = field(head, 'description') ?? text.slice(all.length).split('\n').map(line => line.replace(/^#+/, '').trim()).find(Boolean) ?? ''
  return { id, name: clipLine(redact(field(head, 'name') ?? id), 60), about: clipLine(redact(about), 200), path, tokens: Math.ceil(Buffer.byteLength(text) / 4) }
}

function skillsAt({ path: root, commands, plugin }: Place): Skill[] {
  const files = below(root, (name, depth) => commands ? name.endsWith('.md') : FILE.test(name) || (!plugin && depth === 0 && name.endsWith('.md')))
  return files.filter(path => commands || FILE.test(basename(path)) || field(headOf(textOf(path))[1], 'description')).map(path => {
    // Claude Code calls a command by its folders too: "git:push".
    const id = commands ? relative(root, path).replace(/\.md$/, '').split(sep).join(':') : FILE.test(basename(path)) ? basename(dirname(path)) : basename(path, '.md')
    return { ...skillAt(path, plugin ? `${plugin.split('@')[0]}:${id}` : id), ...(plugin && { plugin }) }
  })
}

/** Names of the skills in a folder that the settings of opencode name. */
export const skillIds = (folder: string): string[] => skillsAt({ of: 'opencode', path: folder }).map(({ id }) => id)

// Any agent may have a home of its own in its settings.
function homes(config: Config): { home: string, claude: string, codex: string, opencode: string[] }[] {
  const all = [{}, ...Object.values(config.agents).map(({ env }) => env ?? {})].map((own: Record<string, string>) => {
    const env = { ...process.env, ...own }, home = env.HOME || homedir()
    return {
      home, claude: own.CLAUDE_CONFIG_DIR || join(home, '.claude'), codex: env.CODEX_HOME || join(home, '.codex'),
      opencode: [join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode'), env.OPENCODE_CONFIG_DIR ?? ''].filter(Boolean),
    }
  })
  return [...new Map(all.map(item => [JSON.stringify(item), item])).values()]
}

// Claude Code takes several folders after one flag: "--add-dir a b --add-dir=c".
function valuesOf(args: string[], flag: string): string[] {
  let on = false
  return args.flatMap(arg => {
    if (!arg.startsWith('-')) return on ? [arg] : []
    on = arg === flag
    return arg.startsWith(`${flag}=`) ? [arg.slice(flag.length + 1)] : []
  })
}

/** What the owner has given to Claude Code by its flags. */
function byFlags(config: Config, project: string, root?: string): Place[] {
  return Object.values(config.agents).filter(({ type }) => type === 'claude').flatMap(({ args = [] }) => {
    const folders = (flag: string) => valuesOf(args, flag).map(path => resolve(project, expandHome(path))).filter(path => root === undefined || !`${realPath(path)}${sep}`.startsWith(root + sep))
    return [
      ...folders('--add-dir').flatMap((path): Place[] => [{ of: 'claude', path: join(path, '.claude/skills') }, { of: 'claude', path: join(path, COMMANDS), commands: true }]),
      ...folders('--plugin-dir').flatMap(path => {
        const about = textOf(join(path, '.claude-plugin/plugin.json')), { name = basename(path) } = about ? parseJsonc(about) as { name?: string } : {}
        return pluginAt(`${name}@inline`, path)
      }),
    ]
  })
}

const programOf = (path: string): Program => path.startsWith('.claude') ? 'claude' : path.startsWith('.opencode') ? 'opencode' : 'codex'
const inFolder = (folder: string): Place[] => [
  ...SKILLS.map(path => ({ of: programOf(path), path: join(folder, path) })),
  { of: 'claude', path: join(folder, COMMANDS), commands: true },
]

/** The folders of the project from its own one up, and those above it. The home folder is never a project: what lies there is personal. */
function around(project: string, home: string[]): { inside: string[], above: string[] } {
  const start = realPath(project)
  const all = [start]
  while (dirname(all.at(-1)!) !== all.at(-1)) all.push(dirname(all.at(-1)!))
  const personal = all.findIndex(folder => home.some(path => path === folder || path.startsWith(folder === sep ? sep : folder + sep)))
  const root = all.findIndex(folder => existsSync(join(folder, '.git')))
  const end = personal === 0 ? 0 : root < 0 || (personal > 0 && root >= personal) ? 1 : root + 1
  return { inside: all.slice(0, end), above: all.slice(end) }
}

/** The folder of the project that holds this one. Undefined: it is the home folder, and nothing in it is a project's. */
export const projectRoot = (config: Config, project: string): string | undefined => around(project, homes(config).map(({ home }) => realPath(home))).inside.at(-1)

const pluginAt = (plugin: string, path: string): Place[] => [{ of: 'claude', path, plugin }, { of: 'claude', path: join(path, 'commands'), plugin, commands: true }]

// Skills of a plugin cannot be switched off one by one.
function plugins(claude: string): Place[] {
  const list = join(claude, 'plugins/installed_plugins.json')
  if (!existsSync(list)) return []
  const { plugins = {} } = parseJsonc(readFileSync(list, 'utf8')) as { plugins?: Record<string, { installPath: string }[]> }
  return Object.entries(plugins).flatMap(([plugin, copies]) => copies.flatMap(({ installPath }) => pluginAt(plugin, installPath)))
}

/** Every skill the programs on this Mac would take by themselves; one may be there several times, in different places. `unread`: the programs whose list could not be read. */
export function skillsOnDisk(config: Config, project: string): { items: Skill[], unread: string[] } {
  const unread = new Set<string>()
  const careful = <T>(program: Program, read: () => T[]): T[] => {
    try {
      return read()
    } catch {
      unread.add(TITLES[program])
      return []
    }
  }
  const known = homes(config)
  const { inside, above } = around(project, known.map(({ home }) => realPath(home)))
  const personal: Place[] = [
    ...known.flatMap(({ home, claude, codex, opencode }): Place[] => [
      ...inFolder(home), { of: 'claude', path: join(claude, 'skills') }, { of: 'claude', path: join(claude, 'commands'), commands: true },
      { of: 'codex', path: join(codex, 'skills') }, ...opencode.flatMap((folder): Place[] => ['skills', 'skill'].map(name => ({ of: 'opencode', path: join(folder, name) }))),
      ...careful('claude', () => plugins(claude)),
    ]),
    { of: 'codex', path: '/etc/codex/skills' },
    ...careful('claude', () => byFlags(config, project, inside.at(-1))),
    ...above.flatMap(inFolder),
  ]
  const seen = new Set<string>()
  const take = (places: Place[]) => places.flatMap(place => careful(place.of, () => skillsAt(place))).filter(({ path }) => !seen.has(path) && seen.add(path))
  const own = take(personal)
  // Commands of a project are not asked for: they stay where they are, and nobody has to be told about them.
  const theirs = take(inside.flatMap(inFolder).filter(({ commands }) => !commands)).map(skill => ({ ...skill, project: true as const }))
  return { items: [...own, ...theirs], unread: [...unread] }
}
