import { execFile } from 'node:child_process'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { paths } from './paths.ts'
import type { Stats } from 'node:fs'
import type { FileDiff } from './types.ts'

const UNTRACKED_LIMIT = 200 * 1024 * 1024
const DIFF_LIMIT = 200 * 1024
const LIST_LIMIT = 64 * 1024 * 1024
const TIMEOUT_MS = 2 * 60 * 1000
const LONG_DIFF = 1500 // lines
// Snapshots stay in the repository for good, and a mirror push would publish them.
const SECRET_FILE = /^\.env(?!\.(?:example|sample|template)$)(?:\..+)?$|\.(?:pem|key|p12)$|^id_(?:rsa|ed25519|ecdsa)|^credentials(?:\.(?:json|ya?ml|ini|csv))?$/i

export interface GitSummary { status: string, stat: string, diff: string }

const SAFE = [
  'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.splitIndex=false', 'core.quotePath=false',
  'advice.addEmbeddedRepo=false', 'core.safecrlf=false', 'gc.auto=0',
]
// Raw content is good enough for a snapshot, and git-lfs may be missing.
const NO_LFS = ['filter.lfs.clean=', 'filter.lfs.smudge=', 'filter.lfs.process=', 'filter.lfs.required=false']

// `mayDiffer`: the command ends with 1 to say that it has found something, not that it has failed.
function git(cwd: string, args: string[], { index, limit = LIST_LIMIT, lfs = false, mayDiffer = false, input, encoding = 'utf8' }: { index?: string, limit?: number, lfs?: boolean, mayDiffer?: boolean, input?: string, encoding?: BufferEncoding } = {}): Promise<string> {
  const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_PREFIX, ...inherited } = process.env
  const env = { ...inherited, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(index && { GIT_INDEX_FILE: index }) }
  const settings = [...SAFE, ...(lfs ? [] : NO_LFS)].flatMap(setting => ['-c', setting])
  return new Promise((done, fail) => {
    const child = execFile('git', [...settings, ...args], { cwd, env, maxBuffer: limit, timeout: TIMEOUT_MS, encoding }, (error, stdout) => {
      if (error && error.code as unknown !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && !(mayDiffer && error.code === 1)) fail(error)
      else done(stdout)
    })
    if (input === undefined) return
    child.stdin!.on('error', () => {}) // git has gone earlier, and its own error says why
    child.stdin!.end(input)
  })
}

const line = async (output: Promise<string>): Promise<string> => (await output).trim()
const list = (output: string): string[] => output.split('\0').filter(Boolean)
const lastLine = (error: unknown): string => (error as Error).message.trim().split('\n').at(-1)!

export async function resolveRef(dir: string, ref: string): Promise<string | undefined> {
  return line(git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).catch(() => undefined)
}

// Writes the working tree as a git tree object through a private copy of the index.
async function writeTree(root: string): Promise<string> {
  const temp = mkdtempSync(join(tmpdir(), 'baton-index-'))
  try {
    const index = join(temp, 'index')
    const real = resolve(root, await line(git(root, ['rev-parse', '--git-path', 'index'])))
    if (existsSync(real)) {
      const { atime, mtimeMs } = statSync(real)
      copyFileSync(real, index)
      // Git compares file times with the time of the index: a newer copy would hide edits made in the same second.
      utimesSync(index, atime, Math.floor(mtimeMs) / 1000)
    } else {
      await git(root, ['read-tree', await resolveRef(root, 'HEAD') ? 'HEAD' : '--empty'], { index })
    }
    const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { index })).split('\0').filter(Boolean)
    const sizes = untracked.map(path => ({ path, size: lstatSync(join(root, path), { throwIfNoEntry: false })?.size ?? 0 })).sort((a, b) => b.size - a.size)
    if (sizes.reduce((sum, { size }) => sum + size, 0) > UNTRACKED_LIMIT) throw new Error(`файлов, которых нет в git, больше 200 МБ, самый большой ${sizes[0].path}`)
    // A trailing slash marks a nested repository; one without commits makes `git add` fail.
    const skipped = untracked.filter(path => path.endsWith('/') || SECRET_FILE.test(basename(path)))
      .map(path => `:(exclude,literal)${path.replace(/\/$/, '')}`)
    await git(root, ['add', '-A', '--sparse', '--', '.', ...skipped], { index })
    return await line(git(root, ['write-tree'], { index }))
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

const topLevel = (dir: string) => line(git(dir, ['rev-parse', '--show-toplevel']))

/**
 * Writes a name of baton, without `commit` it goes. Nobody else uses these names and git holds one only for a moment, so a lock that stays was left
 * by a git that has been killed, and would stand in the way for ever.
 */
async function keep(root: string, ref: string, commit?: string): Promise<void> {
  const write = () => git(root, commit === undefined ? ['update-ref', '-d', ref] : ['update-ref', ref, commit])
  await write().catch(async error => {
    const lock = resolve(root, await line(git(root, ['rev-parse', '--git-path', `${ref}.lock`]))), held = at(lock)
    if (!held || !/^refs\/(heads\/)?baton\//.test(ref)) throw error
    await new Promise(done => setTimeout(done, 1000))
    if (at(lock)?.ino === held.ino) rmSync(lock, { force: true })
    await write()
  })
}

// Returns `previous` itself when nothing has changed since it, so callers can compare commits instead of trees.
export async function snapshot(dir: string, ref: string, message: string, previous?: string): Promise<string | undefined> {
  try {
    const root = await topLevel(dir)
    const head = await resolveRef(root, 'HEAD')
    const tree = await writeTree(root)
    if (previous && await line(git(root, ['rev-parse', `${previous}^{tree}`])).catch(() => '') === tree) return previous
    const commit = await line(git(root, ['commit-tree', '--no-gpg-sign', tree, ...(head ? ['-p', head] : []), '-m', message]))
    await keep(root, ref, commit)
    return commit
  } catch {
    return undefined
  }
}

/** Why no snapshot of this folder comes out; undefined when it does. */
export async function obstacle(dir: string): Promise<string | undefined> {
  return topLevel(dir).then(writeTree).then(() => undefined, lastLine)
}

/** One name for everything git sees in the folder: the same files, the same name. */
export const filesName = (dir: string): Promise<string | undefined> => topLevel(dir).then(writeTree).catch(() => undefined)

/** What git sees in the folder, without keeping anything of it: two of these tell which files have changed in between. */
export async function filesNow(dir: string): Promise<Map<string, string>> {
  const root = await topLevel(dir)
  const rows = list(await git(root, ['status', '--porcelain', '-z', '-uall', '--no-renames']))
  return new Map([['HEAD', await resolveRef(root, 'HEAD') ?? ''], ...rows.map((row): [string, string] => {
    const path = row.slice(3)
    return [path, `${row.slice(0, 2)} ${lstatSync(join(root, path), { throwIfNoEntry: false })?.ctimeMs}`]
  })])
}

export async function summary(dir: string, since?: string): Promise<GitSummary | undefined> {
  try {
    const root = await topLevel(dir)
    const status = (await git(root, ['status', '--porcelain'], { limit: DIFF_LIMIT })).trimEnd()
    const base = await resolveRef(root, since ?? 'HEAD')
    if (!base) return { status, stat: '', diff: '' }
    const tree = await writeTree(root).catch(() => undefined)
    const diff = (...options: string[]) =>
      git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', ...options, base, ...(tree ? [tree] : []), '--'], { limit: DIFF_LIMIT })
    return { status, stat: (await diff('--stat')).trimEnd(), diff: (await diff()).trimEnd() }
  } catch {
    return undefined
  }
}

const between = (from: string, to: string) =>
  ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules', from, to]

/** `having`: only files where a line like this has come or gone. */
export async function changedFiles(dir: string, from: string, to: string, { added = true, having }: { added?: boolean, having?: string } = {}): Promise<string[]> {
  const [diff, ...options] = between(from, to)
  return list(await git(await topLevel(dir), [diff, '--name-only', '-z', ...(added ? [] : ['--diff-filter=a']), ...(having ? [`-G${having}`] : []), ...options, '--']))
}

/** Files that are not now as they were in `from`, without what git does not see. Nothing is written into the folder. */
export const changedSince = async (dir: string, from: string): Promise<string[]> => changedFiles(dir, from, await writeTree(await topLevel(dir)))

/** `path` is counted from the top of the repository, or from `dir` when it begins with "./". */
export const fileAt = (dir: string, commit: string, path: string): Promise<string> => git(dir, ['show', `${commit}:${path}`])

/** The same difference for a person to read: every file, and the text of as many as fit. */
export async function fileDiffs(dir: string, from: string, to: string): Promise<FileDiff[]> {
  const root = await topLevel(dir)
  const [diff, ...options] = between(from, to)
  const kinds = list(await git(root, [diff, '--name-status', '-z', ...options, '--']))
  const counts = new Map(list(await git(root, [diff, '--numstat', '-z', ...options, '--'])).map(row => {
    const [added, removed, ...path] = row.split('\t')
    return [path.join('\t'), added === '-' ? undefined : { added: Number(added), removed: Number(removed) }]
  }))
  const files = Array.from({ length: kinds.length / 2 }, (_, index): FileDiff => {
    const [kind, path] = [kinds[index * 2], kinds[index * 2 + 1]]
    return { path, kind: kind === 'A' ? 'added' : kind === 'D' ? 'deleted' : 'changed', ...counts.get(path) }
  })
  // One huge file, a lock or a data dump, must not push the others out.
  const short = files.filter(({ added = 0, removed = 0 }) => added + removed <= LONG_DIFF)
  if (!short.length) return files
  const huge = files.filter(file => !short.includes(file)).map(({ path }) => `:(exclude,literal)${path}`)
  const text = await git(root, [diff, '-U3', ...options, '--', '.', ...huge], { limit: DIFF_LIMIT })
  const parts: { head: string, lines: string[], begun: boolean }[] = []
  // Every line of a file begins with a sign, so this can only be the head of the next one.
  for (const row of text.split('\n').slice(0, -1)) {
    const part = parts.at(-1)
    if (row.startsWith('diff --git ')) {
      // A file that has become a link has two heads.
      if (part?.head === row) part.begun = false
      else parts.push({ head: row, lines: [], begun: false })
    } else if (part) {
      part.begun ||= row.startsWith('@@ ')
      if (part.begun) part.lines.push(row)
    }
  }
  parts.forEach(({ lines }, index) => {
    if (short[index].added !== undefined) short[index].lines = lines
    if (index === parts.length - 1 && Buffer.byteLength(text) >= DIFF_LIMIT) short[index].cut = true
  })
  return files
}

/** Where a commit has left the branch it is meant for, as far as is known here without asking the server. */
export async function leftAt(dir: string, commit: string, target: string): Promise<string | undefined> {
  return line(git(await topLevel(dir), ['merge-base', `refs/remotes/origin/${target}`, commit])).catch(() => undefined)
}

const commitTree = (root: string, tree: string, parent: string, message: string): Promise<string> =>
  line(git(root, ['commit-tree', '--no-gpg-sign', tree, '-p', parent, '-m', message]))

// A project may tell git to keep one side of a file and call that a merge. Here nothing may be lost without a word.
async function honestly(root: string): Promise<string[]> {
  const drivers = list(await git(root, ['config', '-z', '--name-only', '--get-regexp', '^merge\\..*\\.driver$'], { mayDiffer: true }))
  return [...new Set(drivers)].flatMap(name => ['-c', `${name}=git merge-file --marker-size=%L %A %O %B`])
}

// What `ours` and `theirs` have each done to `base`, together. `torn`: files where both have changed the same places.
async function merge(root: string, base: string, ours: string, theirs: string): Promise<{ tree: string, torn: string[] }> {
  // Git before 2.40 cannot be told the base, it looks for the common parent.
  const [a, b] = [await commitTree(root, `${ours}^{tree}`, base, 'baton'), await commitTree(root, `${theirs}^{tree}`, base, 'baton')]
  const [tree, ...torn] = list(await git(root, [...await honestly(root), 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', a, b], { mayDiffer: true }))
  return { tree, torn: [...new Set(torn)] }
}

// Every file of a tree with its mode and content, as `update-index` wants them.
const entries = async (root: string, tree: string): Promise<Map<string, string>> =>
  new Map(list(await git(root, ['ls-tree', '-r', '-z', '--format=%(objectmode) %(objectname)%x09%(path)', tree])).map(row => [row.slice(row.indexOf('\t') + 1), row.slice(0, row.indexOf('\t'))]))

// The tree with other entries at these places; an undefined one takes the file away.
async function rewrite(root: string, tree: string, places: Map<string, string | undefined>): Promise<string> {
  if (!places.size) return tree
  const temp = mkdtempSync(join(tmpdir(), 'baton-index-'))
  try {
    const index = join(temp, 'index')
    await git(root, ['read-tree', tree], { index })
    const rows = [...places].sort(([, a], [, b]) => Number(a !== undefined) - Number(b !== undefined)) // a file may take the place of a folder
    await git(root, ['update-index', '--replace', '-z', '--index-info'], { index, input: rows.map(([path, entry]) => `${entry ?? `0 ${'0'.repeat(40)}`}\t${path}\0`).join('') })
    return await line(git(root, ['write-tree'], { index }))
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

async function taking(root: string, tree: string, paths: string[], source: string): Promise<string> {
  if (!paths.length) return tree
  const there = await entries(root, source)
  return rewrite(root, tree, new Map(paths.map(path => [path, there.get(path)])))
}

function at(path: string): Stats | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false })
  } catch {
    return undefined // a file stands where one of its folders should be
  }
}

// The disk of a Mac takes Button.txt and button.txt for one file, and git cannot move the one to the other by a patch.
async function recased(root: string, from: string, to: string): Promise<[old: string, name: string][]> {
  const [diff, ...options] = between(from, to)
  const names = async (kind: string) => list(await git(root, [diff, '--name-only', `--diff-filter=${kind}`, '-z', ...options, '--']))
  const flat = (path: string) => path.normalize('NFC').toLowerCase()
  const gone = new Map((await names('D')).map(path => [flat(path), path]))
  if (!gone.size) return []
  return (await names('A')).flatMap((name): [string, string][] => gone.has(flat(name)) ? [[gone.get(flat(name))!, name]] : [])
    .filter(([old, name]) => at(join(root, old)) && at(join(root, old))!.ino === at(join(root, name))?.ino)
}

function rename(root: string, from: string, to: string): void {
  const [old, now] = [from.split('/'), to.split('/')]
  now.forEach((name, index) => {
    if (old[index] !== name) renameSync(join(root, ...now.slice(0, index), old[index]), join(root, ...now.slice(0, index + 1)))
  })
}

// Files that stand where the patch wants to put a file of its own. What Finder leaves in every folder is nobody's.
function inTheWay(root: string, patched: string[], clean = true): string[] {
  return patched.filter(path => at(join(root, path))?.isDirectory()).flatMap(folder => readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory()).map(entry => relative(root, join(entry.parentPath, entry.name)))
    .filter(path => {
      if (patched.includes(path)) return false
      if (basename(path) === '.DS_Store') {
        if (clean) rmSync(join(root, path))
        return false
      }
      return true
    }))
}

function sameFile(a: string, b: string): boolean {
  const [one, two] = [at(a), at(b)]
  if (!one || !two || one.mode !== two.mode) return false
  return one.isSymbolicLink() ? readlinkSync(a) === readlinkSync(b) : one.isFile() && one.size === two.size && readFileSync(a).equals(readFileSync(b))
}

function copyFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true })
  if (at(from)!.isSymbolicLink()) symlinkSync(readlinkSync(from), to)
  else copyFileSync(from, to, constants.COPYFILE_FICLONE)
}

// Everything at these places becomes what it was: the `old` files as they were saved, and nothing where there was nothing.
function putBack(root: string, paths: string[], old: string[], saved: string): void {
  for (const path of paths) {
    const target = join(root, path)
    if (old.includes(path) || !at(target) || at(target)!.isDirectory()) continue
    rmSync(target)
    try {
      for (let folder = dirname(target); folder !== root; folder = dirname(folder)) rmdirSync(folder)
    } catch { /* not empty: it was there before */ }
  }
  for (const path of old) {
    if (sameFile(join(saved, path), join(root, path))) continue
    rmSync(join(root, path), { force: true })
    copyFile(join(saved, path), join(root, path))
  }
}

/** The folder is neither as it was nor as it had to be: it needs mend(). */
export class HalfWritten extends Error {}

async function carryWork(dir: string, from: string, to: string, now: string, before: ((goal: string) => void) | undefined, dryRun: boolean, only?: string[]): Promise<string[]> {
  const root = await topLevel(dir)
  // Only these paths are taken from `to`, everything else stays as it is in `from`: so the goal told to `before` holds no other changes.
  if (only) to = await commitTree(root, await taking(root, `${from}^{tree}`, only, to), from, 'baton')
  const pairs = await recased(root, from, to)
  const have = pairs.length ? await entries(root, now) : new Map<string, string>()
  const entry = ([old, name]: [string, string]) => have.get(old) ?? have.get(name)
  // Under which of the two names git knows the file in this folder is a matter of chance.
  const named = await rewrite(root, `${now}^{tree}`, new Map(pairs.filter(entry).flatMap(pair => [[pair[0], entry(pair)], [pair[1], undefined]])))
  const { tree, torn } = await merge(root, from, named, to)
  if (torn.length) return torn
  const kept = pairs.length ? await entries(root, tree) : have
  const renames = pairs.filter(pair => entry(pair) && kept.has(pair[1]))
  const start = await rewrite(root, named, new Map(renames.flatMap(pair => [[pair[0], undefined], [pair[1], entry(pair)]])))
  const temp = mkdtempSync(join(tmpdir(), 'baton-carry-'))
  const [patch, saved] = [join(temp, 'patch'), join(temp, 'saved')]
  let lost = false
  try {
    const [diff, ...options] = between(start, tree)
    // Through a file: a patch may be large, and not every text is UTF-8.
    await git(root, [diff, '--binary', '--full-index', '-U3', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patch}`, ...options, '--'])
    const names = async (...how: string[]) => list(await git(root, [diff, '--name-only', '-z', ...how, ...options, '--']))
    const paths = await names(), old = await names('--diff-filter=a')
    const refuse = (strange: string[]) => new Error(`этому мешает то, что уже лежит в папке: ${[...new Set(strange)].slice(0, 3).join(', ') || 'git не назвал что'}. Ничего не тронуто`)
    const strange = inTheWay(root, paths, !dryRun)
    if (strange.length) throw refuse(strange)
    const apply = (...how: string[]) => git(root, ['apply', ...how, '--whitespace=nowarn', patch])
    if (dryRun) {
      if (!paths.length) return []
      // Check the patch against a private index of the planned state: the real index and folder stay untouched.
      const index = join(temp, 'index')
      await git(root, ['read-tree', start], { index })
      await git(root, ['apply', '--cached', '--check', '--whitespace=nowarn', patch], { index }).catch(error => {
        throw refuse([...String(error.message).matchAll(/^error: (.+?): /gm)].map(([, name]) => name).filter(name => name !== 'patch failed'))
      })
      return []
    }
    try {
      if (renames.length) before?.(tree)
      renames.forEach(([old, name]) => rename(root, old, name))
      if (!paths.length) return []
      // An ignored file that stands in the way, or an edit made this very second.
      await apply('--check').catch(error => {
        throw refuse([...String(error.message).matchAll(/^error: (.+?): /gm)].map(([, name]) => name).filter(name => name !== 'patch failed'))
      })
      for (const path of old) copyFile(join(root, path), join(saved, path))
      if (!renames.length) before?.(tree)
      await apply().catch(error => {
        lost = true
        putBack(root, paths, old, saved)
        lost = false
        throw new Error(`папка не дала записать изменения: ${lastLine(error).replace(/^error: /, '')}. Всё в ней осталось как было`)
      })
    } catch (error) {
      renames.toReversed().forEach(([old, name]) => rename(root, name, old))
      throw error
    }
    return []
  } catch (error) {
    if (lost) throw new HalfWritten(`изменения записались не до конца, и вернуть всё как было не вышло: ${(error as Error).message}. Прежние файлы лежат в ${saved}`)
    throw error
  } finally {
    if (!lost) rmSync(temp, { recursive: true, force: true })
  }
}

/**
 * Repeats in the folder what happened between two snapshots; `now` is a snapshot of the folder itself. Later edits of other places stay.
 * When the same places were edited, nothing is touched and those files are returned. What is there already is not done twice.
 * `before` is told what the folder is going to be, right before the first change in it: whoever is cut off after that has to mend() it.
 */
export async function carry(dir: string, from: string, to: string, now: string, before?: (goal: string) => void, only?: string[]): Promise<string[]> {
  return carryWork(dir, from, to, now, before, false, only)
}

/**
 * The same check as carry(), without changing the folder, its index or its files: returns the files that clash,
 * or throws the same refusal when a file stands in the way or git will not apply the patch.
 */
export async function checkCarry(dir: string, from: string, to: string, now?: string): Promise<string[]> {
  if (now) return carryWork(dir, from, to, now, undefined, true)
  const root = await topLevel(dir)
  const head = await resolveRef(root, 'HEAD')
  const tree = await writeTree(root)
  const current = head
    ? await commitTree(root, tree, head, 'baton check')
    : await line(git(root, ['commit-tree', '--no-gpg-sign', tree, '-m', 'baton check']))
  return carryWork(dir, from, to, current, undefined, true)
}

// Mode and content of what lies there, as git would keep it.
async function lying(root: string, paths: string[]): Promise<Map<string, string>> {
  const there = paths.flatMap(path => { const stats = at(join(root, path)); return stats && !stats.isDirectory() ? [{ path, stats }] : [] })
  const found = new Map<string, string>()
  const files = there.filter(({ path, stats }) => stats.isFile() && !path.includes('\n'))
  const hashes = files.length ? (await git(root, ['hash-object', '--stdin-paths'], { input: files.map(({ path }) => `${path}\n`).join('') })).trim().split('\n') : []
  files.forEach(({ path, stats }, index) => found.set(path, `${stats.mode & 0o100 ? '100755' : '100644'} ${hashes[index]}`))
  for (const { path, stats } of there) if (!found.has(path) && stats.isFile()) found.set(path, `${stats.mode & 0o100 ? '100755' : '100644'} ${await line(git(root, ['hash-object', '--', path]))}`)
  else if (stats.isSymbolicLink()) found.set(path, `120000 ${await line(git(root, ['hash-object', '--stdin'], { input: readlinkSync(join(root, path)) }))}`)
  return found
}

/**
 * The writing of carry() was cut off by the death of baton. Git first takes the old files away and only then writes the new ones, so many may be
 * missing. Everything it has touched becomes as it was in `now`; what the owner has done there since stays. May be repeated after it was cut off itself.
 */
export async function mend(dir: string, now: string, goal: string, { pause = 300, patience = 30_000 } = {}): Promise<void> {
  const root = await topLevel(dir)
  // An orphan of the old baton may still be writing.
  const until = Date.now() + patience
  let why = 'файлы в ней всё время меняются'
  const look = () => writeTree(root).catch(error => { why = lastLine(error); return undefined }) // a file has gone while git read it
  for (let last = await look(); ;) {
    await new Promise(done => setTimeout(done, pause))
    const next = await look()
    if (next !== undefined && next === last) break
    if (Date.now() > until) throw new Error(why)
    last = next
  }
  const [was, want] = [await entries(root, now), await entries(root, goal)]
  // Where Button.txt and button.txt are one file, it gets its old name back first.
  const flat = (path: string) => path.normalize('NFC').toLowerCase()
  if (existsSync(join(root, '.GIT'))) {
    const old = new Map([...was.keys()].filter(path => !want.has(path)).map(path => [flat(path), path]))
    for (const name of want.keys()) {
      const before = was.has(name) ? undefined : old.get(flat(name))
      if (before === undefined) continue
      if (at(join(root, name))) rename(root, name, before)
      want.set(before, want.get(name)!)
      want.delete(name)
    }
  }
  const paths = [...new Set([...was.keys(), ...want.keys()])].filter(path => was.get(path) !== want.get(path))
  const there = await lying(root, paths)
  const back: string[] = []
  for (const path of paths) {
    const has = there.get(path)
    if (has === was.get(path)) continue
    // Half of a file: git had only begun it, or this very function had.
    const begun = async (commit: string, entry?: string) => has !== undefined && entry?.slice(0, 6) === has.slice(0, 6) && has.startsWith('100')
      && (await git(root, ['cat-file', '--filters', `${commit}:${path}`], { encoding: 'latin1' })).startsWith(readFileSync(join(root, path), 'latin1'))
    if (has === undefined || has === want.get(path) || await begun(goal, want.get(path)) || await begun(now, was.get(path))) back.push(path)
  }
  for (const path of back) if (!was.has(path)) putBack(root, [path], [], '')
  // Git would clear the place for them, whatever stands there.
  const free = (path: string) => !at(join(root, path))?.isDirectory()
    && path.split('/').slice(0, -1).every((_, index, folders) => at(join(root, ...folders.slice(0, index + 1)))?.isDirectory() !== false)
  const old = back.filter(path => was.has(path) && free(path))
  if (!old.length) return
  const temp = mkdtempSync(join(tmpdir(), 'baton-index-'))
  try {
    const index = join(temp, 'index')
    await git(root, ['read-tree', now], { index })
    await git(root, ['checkout-index', '--force', '-z', '--stdin'], { index, input: old.map(path => `${path}\0`).join('') })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

const MARKS = '^(<<<<<<<|>>>>>>>) '

/** Files in which two edits were put side by side and nobody has made one of them. */
export const unjoined = (dir: string, before: string, after: string): Promise<string[]> => changedFiles(dir, before, after, { having: MARKS })

/**
 * Where to count the work of a copy from, when `before` is the copy after its preparation. In a file that both have changed they cannot be
 * told apart: joined with the folder, which knows nothing of the preparation, it would be a conflict for ever. There it counts as work.
 */
export async function countedFrom(dir: string, before: string, after: string): Promise<string> {
  const root = await topLevel(dir)
  const made = new Set(await changedFiles(root, `${before}^`, before))
  const both = made.size ? (await changedFiles(root, before, after)).filter(path => made.has(path)) : []
  return both.length ? commitTree(root, await taking(root, `${before}^{tree}`, both, `${before}^`), `${before}^`, 'baton') : before
}

// A copy belongs to baton, and nobody works in it now, so a lock that stays there was left by a git that has been killed. One that is still writing is waited for.
async function inCopy(root: string, args: string[], options?: Parameters<typeof git>[2], tries = 5): Promise<void> {
  await git(root, args, options).catch(async error => {
    const name = /Unable to create '(.+\.lock)': File exists/.exec(String(error.message))?.[1], lock = resolve(root, name ?? ''), held = name && at(lock)
    if (!held || !tries) throw error
    const files = await writeTree(root)
    await new Promise(done => setTimeout(done, 1000))
    if (at(lock)?.ino === held.ino && await writeTree(root) === files) rmSync(lock, { force: true })
    await inCopy(root, args, options, tries - 1)
  })
}

/**
 * Moves the work of a copy, which is what happened between two snapshots, onto the folder as it is `now`, and returns the two snapshots of the new place.
 * In the files that are `torn` both sides stand between the marks of a conflict. Those of `whole`, a picture or a deleted file, cannot be joined
 * so, and are as the copy had them. May be repeated after it was cut off.
 */
export async function renew(copy: string, refs: string, from: string, to: string, now: string): Promise<{ before: string, after: string, torn: string[], whole: string[] }> {
  const root = await topLevel(copy)
  // What the preparation has left in the copy is not a part of the work on the new base either. The folder is stronger than it.
  const start = await merge(root, `${from}^`, now, from)
  const before = await commitTree(root, await taking(root, start.tree, start.torn, now), now, 'baton')
  const both = await merge(root, from, before, to)
  const torn = (await unjoined(root, before, both.tree)).filter(path => both.torn.includes(path))
  const [mine, theirs] = [await entries(root, before), await entries(root, to)]
  // Git gives a file another name when a folder stands in its place.
  const aside = both.torn.filter(path => !mine.has(path) && !theirs.has(path))
  const whole = [...new Set(both.torn.filter(path => !torn.includes(path)).map(path => aside.includes(path) ? path.replace(/~[^/]*$/, '') : path))]
  const tree = await rewrite(root, both.tree, new Map([...aside.map((path): [string, undefined] => [path, undefined]), ...whole.map((path): [string, string | undefined] => [path, theirs.get(path)])]))
  const after = await commitTree(root, tree, now, 'baton')
  await keep(root, `${refs}/moved-from`, before)
  await keep(root, `${refs}/moved`, after)
  await inCopy(root, ['read-tree', '--reset', '-u', tree], { lfs: true })
  await inCopy(root, ['reset', '--quiet', '--soft', now])
  return { before, after, torn, whole }
}

/** Of these files those in which only the edit of `mine` is left and that of `theirs` is gone: as `mine` had it, or its side was taken in every torn place. */
export async function onesided(dir: string, from: string, mine: string, theirs: string, result: string, files: string[]): Promise<string[]> {
  const root = await topLevel(dir), temp = mkdtempSync(join(tmpdir(), 'baton-sides-'))
  const read = (commit: string, path: string) => git(root, ['cat-file', 'blob', `${commit}:${path}`], { encoding: 'latin1' }).catch(() => undefined)
  try {
    const found = await Promise.all(files.map(async (path, index) => {
      const [base = '', own, other, now] = await Promise.all([from, mine, theirs, result].map(commit => read(commit, path)))
      if (now === other) return []
      if (now === own) return [path]
      if (own === undefined || other === undefined) return []
      const sides = [own, base, other].map((text, side) => { const file = join(temp, `${index}-${side}`); writeFileSync(file, text, 'latin1'); return file })
      return await git(root, ['merge-file', '-p', '--ours', ...sides], { encoding: 'latin1' }).catch(() => undefined) === now ? [path] : []
    }))
    return found.flat()
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

/** One commit of the owner in a new branch, with what happened between two snapshots. Nothing else in the repository changes. Returns the name that was free. */
export async function commitBranch(dir: string, before: string, after: string, name: string, title: string): Promise<string> {
  const root = await topLevel(dir)
  const base = await line(git(root, ['rev-parse', `${before}^`]))
  const files = await changedFiles(root, before, after)
  const filters = list(await git(root, ['check-attr', '--stdin', '-z', 'filter'], { input: files.map(file => `${file}\0`).join('') }))
  if (filters.some((value, index) => index % 3 === 2 && value === 'lfs')) throw new Error('среди файлов есть большие, из Git LFS, а их сохранить веткой не получится. Ничего не тронуто')
  const { tree, torn } = await merge(root, before, base, after)
  if (torn.length) throw new Error(`ветка не собралась из-за файлов: ${torn.join(', ')}. Ничего не тронуто`)
  for (let number = 1; number <= 50; number++) {
    const branch = number === 1 ? name : `${name}-${number}`
    const there = await resolveRef(root, `refs/heads/${branch}`)
    // Made by an attempt that was cut off before anybody wrote it down.
    if (there && await line(git(root, ['rev-parse', `${there}^{tree}`])) === tree && await resolveRef(root, `${there}^`) === base) return branch
    if (there || await resolveRef(root, `refs/remotes/origin/${branch}`)) continue
    const commit = await commitTree(root, tree, base, title)
    if (await git(root, ['update-ref', `refs/heads/${branch}`, commit, '']).then(() => true, () => false)) return branch
  }
  throw new Error(`не нашлось свободного имени для ветки ${name}`)
}

/** The same for a branch that lives on a server and grows: each state of the work is one commit more. The same work gives the same commit. */
export async function commitNext(dir: string, before: string, after: string, title: string, last?: string): Promise<string> {
  const root = await topLevel(dir)
  const base = await line(git(root, ['rev-parse', `${before}^`]))
  const { tree, torn } = await merge(root, before, base, after)
  if (torn.length) throw new Error(`ветка не собралась из-за файлов: ${torn.join(', ')}. Ничего не тронуто`)
  if (!last) return commitTree(root, tree, base, title)
  if (await line(git(root, ['rev-parse', `${last}^{tree}`])) === tree) return last
  const grown = await git(root, ['merge-base', '--is-ancestor', base, last]).then(() => true, () => false)
  return line(git(root, ['commit-tree', '--no-gpg-sign', tree, '-p', last, ...(grown ? [] : ['-p', base]), '-m', title]))
}

/** Only from the service itself: for agents pushing is closed, see withoutPush(). Never by force. */
export async function pushCommit(dir: string, commit: string, branch: string, remote = 'origin'): Promise<void> {
  const root = await topLevel(dir)
  await git(root, ['check-ref-format', `refs/heads/${branch}`])
  await git(root, ['push', '--quiet', '--no-verify', remote, `${commit}:refs/heads/${branch}`]).catch(plainly)
}
/** Would a branch be let in? Nothing is sent. */
export async function pushWorks(dir: string, remote = 'origin'): Promise<void> {
  await git(await topLevel(dir), ['push', '--dry-run', '--quiet', '--no-verify', remote, 'HEAD:refs/heads/runmarshal-check']).catch(plainly)
}
// What git has said, without the long command before it.
function plainly(error: Error): never { throw new Error(error.message.split('\n').slice(1).map(row => row.trim()).filter(Boolean).slice(-4).join(' ') || error.message) }

export const remoteUrl = async (dir: string, remote = 'origin'): Promise<string> =>
  line(git(await topLevel(dir), ['remote', 'get-url', remote])).catch(() => { throw new Error(`У проекта нет удалённого репозитория ${remote}`) })

/** Removes a branch made by commitBranch, when a common goal is not accepted as a whole. */
export async function removeBranch(dir: string, name: string): Promise<void> {
  const root = await topLevel(dir)
  await git(root, ['update-ref', '-d', `refs/heads/${name}`])
}

/** Where new work begins in this repository, as it was last fetched. */
export async function mainBranch(dir: string): Promise<{ name: string, at: number, commit: string } | undefined> {
  const remote = await line(git(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).catch(() => '')
  for (const [name, ref] of [[remote.replace(/^origin\//, ''), `refs/remotes/${remote}`], ['main', 'refs/heads/main'], ['master', 'refs/heads/master']]) {
    const commit = name && await resolveRef(dir, ref)
    if (commit) return { name, commit, at: Number(await line(git(dir, ['show', '-s', '--format=%ct', commit]))) * 1000 }
  }
}

// What tools put beside the work for themselves: these are nobody's work, neither the owner's nor the crew's.
const OWN_THINGS = /^(?:node_modules|\.DS_Store|\.?venv|__pycache__|frames|\.frames|\..*cache|.*\.pyc)$/
const ownThing = (path: string): boolean => path.replace(/\/+$/, '').split('/').some(name => OWN_THINGS.test(name))

export const isKey = (path: string): boolean => SECRET_FILE.test(basename(path))

/** What lies in the repository but gets into no snapshot: files with keys, repositories inside it, ignored files. A folder ends with a slash. */
export async function unseen(dir: string): Promise<string[]> {
  const root = await topLevel(dir)
  const others = async (...options: string[]) => list(await git(root, ['ls-files', '--others', '--exclude-standard', '-z', ...options]))
  const ignoredRaw = await others('--ignored', '--directory')
  const ignoredKept = ignoredRaw.filter(path => !ownThing(path))
  // Git gives a folder that holds only ignored things together with its children; keeping the folder would bring back the skipped ones.
  const ignored = ignoredKept.filter(path => !path.endsWith('/') || !ignoredRaw.some(other => other !== path && other.startsWith(path)))
  const untracked = (await others()).filter(path => (path.endsWith('/') || isKey(path)) && !ownThing(path))
  return [...new Set([...untracked, ...ignored])]
}

/** What of it the folder has too, but not the same. */
export async function taken(copy: string, project: string, paths: string[]): Promise<string[]> {
  const [from, to] = [await topLevel(copy), await topLevel(project)]
  return paths.filter(path => !ownThing(path) && at(join(to, path)) && !sameFile(join(from, path), join(to, path)))
}

/** Takes such things along to places that are free. */
export async function bring(copy: string, project: string, paths: string[]): Promise<void> {
  const [from, to] = [await topLevel(copy), await topLevel(project)]
  for (const path of paths) {
    if (ownThing(path)) continue
    const target = resolve(to, path)
    if (at(target)) continue
    mkdirSync(dirname(target), { recursive: true })
    // Half of a folder would look like a thing of the owner.
    await rm(`${target}.baton`, { recursive: true, force: true })
    await clone(join(from, path), `${target}.baton`)
    renameSync(`${target}.baton`, target)
  }
}

/** Takes away again what bring() has brought. What somebody has changed there since stays. */
export async function takeBack(copy: string, project: string, paths: string[]): Promise<void> {
  const to = await topLevel(project), stay = await taken(copy, project, paths)
  for (const path of paths) if (!ownThing(path) && !stay.includes(path)) await rm(join(to, path), { recursive: true, force: true })
}

/** Why a copy made from this commit would lack what the folder has. */
export async function lacking(project: string, commit: string): Promise<string | undefined> {
  const root = await topLevel(project)
  const inside = relative(root, project)
  const full = (path: string) => existsSync(path) && readdirSync(path).length > 0
  if (inside && full(project) && !await git(root, ['cat-file', '-e', `${commit}:${inside}`]).then(() => true, () => false)) return 'git не хранит эту папку, и копия вышла бы пустой'
  const modules = [...await entries(root, commit)].filter(([path, entry]) => entry.startsWith('160000') && full(join(root, path))).map(([path]) => path)
  if (modules.length) return `внутри есть другие репозитории (${modules.slice(0, 3).join(', ')}), в копии они были бы пустыми`
}

export function repoRoot(dir: string): string | undefined {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return at
    if (at === dirname(at)) return undefined
  }
}

// Tasks inside one work root see each other's changes: a repository, or the folder itself outside git.
export const workRoot = (dir: string): string => repoRoot(dir) ?? resolve(dir)

export const inGit = (dir: string): boolean => repoRoot(dir) !== undefined

const topOf = (root: string, id: string): string => join(paths().data, 'worktrees', `${basename(root)}-${id}`)
const branchOf = (id: string): string => `baton/${id}`

// Where the worktree of a task lives; undefined outside a git repository.
export function worktreePath(project: string, id: string): string | undefined {
  const root = repoRoot(project)
  return root && join(topOf(root, id), relative(root, resolve(project)))
}

export async function addWorktree(project: string, id: string, from = 'HEAD'): Promise<string> {
  const target = worktreePath(project, id)
  const root = repoRoot(project)
  if (!target || !root) throw new Error(`${project}: не git-репозиторий, отдельная рабочая копия невозможна`)
  if (!await resolveRef(root, from)) throw new Error(`${project}: в репозитории нет коммитов, отдельная рабочая копия невозможна`)
  const top = topOf(root, id)
  mkdirSync(dirname(top), { recursive: true, mode: 0o700 })
  const add = () => git(root, ['worktree', 'add', '--quiet', '-b', branchOf(id), top, from], { lfs: true })
  const why = (error: unknown) => String((error as { stderr?: string }).stderr ?? (error as Error).message).trim().split('\n').at(-1)!
  try {
    await oneCopy(root, () => add().catch(async error => {
      const broken = /worktrees\/([^/]+)\/commondir/.exec(why(error))?.[1]
      if (broken === undefined) throw error
      await forgetHalf(root, broken)
      await remove(root, id)
      await add()
    }))
  } catch (error) {
    throw new Error(`не удалось создать рабочую копию ${top}: ${why(error)}`)
  }
  mkdirSync(target, { recursive: true })
  return target
}

/** A copy whose folder is gone, as the last snapshot remembers it. */
export async function restoreWorktree(project: string, id: string, { before, after }: { before: string, after: string }): Promise<void> {
  await removeWorktree(project, id)
  await git(await addWorktree(project, id, after), ['reset', '--quiet', '--soft', `${before}^`])
}

/** Whatever is left of it goes, one made only halfway too. */
export async function removeWorktree(project: string, id: string): Promise<void> {
  const root = repoRoot(project)
  if (root) await oneCopy(root, () => remove(root, id))
}

async function remove(root: string, id: string): Promise<void> {
  // The folder goes last: while it is there, a daemon that was cut off knows that something is left.
  await keep(root, `refs/heads/${branchOf(id)}`).catch(() => {})
  const forget = () => git(root, ['worktree', 'remove', '--force', '--force', topOf(root, id)])
  const half = await forget().then(() => false, () => true)
  await rm(topOf(root, id), { recursive: true, force: true })
  // Git refuses a copy without its link, but forgets one that is not there.
  if (half) await forget().catch(() => {})
}

// Git reads the notes about all copies when it makes or removes one, and gives up at one that is only half written.
const copying = new Map<string, Promise<unknown>>()
function oneCopy<T>(root: string, work: () => Promise<T>): Promise<T> {
  const turn = (copying.get(root) ?? Promise.resolve()).then(work)
  const over = turn.then(() => {}, () => {})
  copying.set(root, over)
  void over.then(() => { if (copying.get(root) === over) copying.delete(root) })
  return turn
}

// Somebody else may be writing this note right now. One of baton that stays empty was left by a git that has been killed.
async function forgetHalf(root: string, name: string): Promise<void> {
  await new Promise(done => setTimeout(done, 500))
  const note = resolve(root, await line(git(root, ['rev-parse', '--git-common-dir'])), 'worktrees', name)
  const read = (file: string) => existsSync(join(note, file)) ? readFileSync(join(note, file), 'utf8').trim() : ''
  if (!read('commondir') && read('gitdir').startsWith(realpathSync(join(paths().data, 'worktrees')) + '/')) rmSync(note, { recursive: true, force: true })
}

// On this disk a clone takes no room.
function clone(from: string, to: string): Promise<void> {
  return new Promise((done, fail) => {
    const flags = process.platform === 'linux' ? ['--reflink=auto', '-Rp'] : ['-cRp']
    execFile('/bin/cp', [...flags, from.replace(/\/$/, ''), to], { timeout: 5 * TIMEOUT_MS }, error => error ? fail(new Error(`не удалось скопировать ${from}: ${lastLine(error)}`)) : done())
  })
}

/** Installed packages of JavaScript do not depend on their place. */
export async function cloneModules(project: string, id: string, from = project): Promise<void> {
  const root = repoRoot(from)!
  const ignored = list(await git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']))
  for (const path of ignored.filter(path => basename(path) === 'node_modules' && path.endsWith('/'))) {
    const target = join(topOf(repoRoot(project)!, id), path)
    if (!existsSync(dirname(target)) || existsSync(target)) continue
    await clone(join(root, path), target)
  }
}
