import { existsSync, realpathSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { rolloutFiles } from './agents/sessions.ts'
import { samePlace } from './guard.ts'
import { ownFolder, shortPath } from './places.ts'
import type { Config, FoundProjects } from './types.ts'
import { accessOf } from './work.ts'

// Projects the owner may want a crew for: repositories in his home, and folders where his agents have already worked.
// Everything here waits for the disk without holding the service: the first look at a folder may even wait for a question of macOS.

const DEPTH = 4
const WORKERS = 12
const WAIT_MS = 5000
const FRESH_MS = 60_000
const MOST = 400
const SESSIONS = 300
const HEAD = 64 * 1024
// Of the system, of other programs, or too big to have projects of the owner in it.
const NOT_HERE = new Set(['Library', 'Applications', 'Downloads', 'Movies', 'Music', 'Pictures', 'Public'])
const NOT_INSIDE = new Set(['node_modules', 'target', 'dist', 'build', 'out', 'vendor', 'venv', 'Pods', '__pycache__'])

const quiet = <T>(work: Promise<T>, other: T): Promise<T> => work.catch(() => other)

async function each<T>(items: T[], work: (item: T) => Promise<unknown>): Promise<void> {
  const left = [...items]
  await Promise.all(Array.from({ length: Math.min(WORKERS, left.length) }, async () => { for (let item; (item = left.shift()) !== undefined;) await work(item) }))
}

/** When something was last done there: git touches these at every commit, switch and stage. */
async function signOf(path: string): Promise<number> {
  const times = await Promise.all(['.git/index', '.git/HEAD', '.git/logs/HEAD', ''].map(name => quiet(stat(join(path, name)).then(({ mtimeMs }) => mtimeMs), 0)))
  return Math.max(...times.slice(0, 3)) || times[3]!
}

// Level by level, so that what is near the home is found first when the time is short.
async function repositories(home: string, found: Map<string, number>): Promise<void> {
  let level = (await quiet(readdir(home, { withFileTypes: true }), [])).filter(item => item.isDirectory() && !item.name.startsWith('.') && !NOT_HERE.has(item.name)).map(({ name }) => join(home, name))
  for (let depth = 1; depth <= DEPTH && level.length; depth++) {
    const next: string[] = []
    await each(level, async folder => {
      const inside = await quiet(readdir(folder, { withFileTypes: true }), [])
      if (inside.some(({ name }) => name === '.git')) return void found.set(folder, await signOf(folder))
      for (const item of inside) if (item.isDirectory() && !item.name.startsWith('.') && !NOT_INSIDE.has(item.name)) next.push(join(folder, item.name))
    })
    level = next
  }
}

// ---------- where the agents have worked ----------

/** The folder stands in the first lines of a session, and the rest may be hundreds of megabytes. */
async function folderIn(file: string): Promise<[path: string, at: number] | undefined> {
  const handle = await open(file, 'r')
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(HEAD), 0, HEAD, 0)
    const [, cwd] = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(buffer.subarray(0, bytesRead).toString('utf8')) ?? []
    return cwd ? [JSON.parse(cwd), (await handle.stat()).mtimeMs] : undefined
  } finally {
    await handle.close()
  }
}

async function claudeFolders(home: string, note: (path: string, at: number) => void): Promise<void> {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects')
  await each(await quiet(readdir(projects), []), async name => {
    const files = (await quiet(readdir(join(projects, name)), [])).filter(file => file.endsWith('.jsonl')).map(file => join(projects, name, file))
    const times = await Promise.all(files.map(async file => ({ file, at: await quiet(stat(file).then(({ mtimeMs }) => mtimeMs), 0) })))
    for (const { file } of times.sort((a, b) => b.at - a.at).slice(0, 2)) {
      const seen = await quiet(folderIn(file), undefined)
      if (seen) return note(...seen)
    }
  })
}

async function codexFolders(home: string, note: (path: string, at: number) => void): Promise<void> {
  // Their names begin with the date.
  const files = rolloutFiles(process.env.CODEX_HOME || join(home, '.codex')).sort((a, b) => basename(b).localeCompare(basename(a))).slice(0, SESSIONS)
  await each(files, async file => {
    const seen = await quiet(folderIn(file), undefined)
    if (seen) note(...seen)
  })
}

function opencodeFolders(home: string, note: (path: string, at: number) => void): void {
  try {
    const file = join(process.env.XDG_DATA_HOME || join(home, '.local/share'), 'opencode/opencode.db')
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file, { readOnly: true, timeout: 500 })
    try {
      for (const { directory, at } of db.prepare('select directory, max(time_updated) at from session group by directory').all()) note(String(directory), Number(at))
    } finally {
      db.close()
    }
  } catch { /* it is not installed, or keeps its sessions in another way now */ }
}

/** A session may have been in a part of the project. */
async function projectAround(path: string, home: string): Promise<string> {
  for (let at = path; at !== home && at !== dirname(at); at = dirname(at)) if (await quiet(stat(join(at, '.git')).then(() => true), false)) return at
  return path
}

async function look(): Promise<Map<string, number>> {
  const home = realpathSync.native(homedir())
  const found = new Map<string, number>(), worked = new Map<string, number>()
  const note = (path: string, at: number) => { worked.set(path, Math.max(worked.get(path) ?? 0, at)) }
  const agents = async () => {
    opencodeFolders(home, note)
    await Promise.all([claudeFolders(home, note), codexFolders(home, note)])
    await each([...worked], async ([path, at]) => {
      try {
        const project = await projectAround(ownFolder(path), home)
        worked.delete(path)
        found.set(project, Math.max(found.get(project) ?? 0, at))
      } catch { /* gone, or not a place for a project */ }
    })
  }
  // What has been found by then is enough: the rest is found by the next look.
  let timer: NodeJS.Timeout
  await Promise.race([Promise.allSettled([repositories(home, found), agents()]), new Promise(done => { timer = setTimeout(done, WAIT_MS) })])
  clearTimeout(timer!)
  // An agent was once started in a folder full of projects.
  const all = [...found.keys()]
  return new Map([...found].filter(([path]) => existsSync(join(path, '.git')) || !all.some(other => other.startsWith(`${path}/`))))
}

let last: { home: string, at: number, found: Promise<Map<string, number>> } | undefined

/** A new one is there: the next question looks anew. */
export const forgetProjects = (): void => { last = undefined }

function known(fresh = false): Promise<Map<string, number>> {
  if (!last || last.home !== homedir() || fresh || Date.now() - last.at > FRESH_MS) last = { home: homedir(), at: Date.now(), found: look() }
  return last.found
}

/** Names of the work projects somewhere in this folder that the owner has not opened. */
export const closedInside = async (config: Config, path: string): Promise<string[]> =>
  [...(await known()).keys()].filter(other => other.startsWith(`${path}/`) && accessOf(config, other)?.closed).map(other => basename(other))

export async function foundProjects(config: Config, fresh = false): Promise<FoundProjects> {
  const all = [...await known(fresh)].sort(([, a], [, b]) => b - a)
  const taken = Object.values(config.crews).map(({ project }) => project)
  const around = new Map<string, number>()
  for (const path of [...all.map(([path]) => path), ...taken]) around.set(dirname(path), (around.get(dirname(path)) ?? 0) + 1)
  const places = [...around].sort(([, a], [, b]) => b - a).map(([path]) => path).filter(path => {
    try { return ownFolder(path, true) === path } catch { return false }
  }).slice(0, 4)
  return {
    items: all.filter(([path]) => !taken.some(project => samePlace(project, path))).slice(0, MOST).map(([path, at]) => ({ path, name: basename(path), where: shortPath(dirname(path)), at })),
    places: (places.length ? places : [realpathSync.native(homedir())]).map(path => ({ path, name: shortPath(path) })),
  }
}
