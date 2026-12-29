import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { projectsAt, realPath } from './config.ts'
import { isOurs } from './handoff.ts'
import { expandHome, readInside } from './paths.ts'
import type { Config, Failure, ProjectConfig } from './types.ts'

// Which folders hold the code of a company, and who may see it. See "Рабочие проекты" in docs/FACTORY.md.

const PUBLIC = /(?:^|\.)(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)$/i
const NO_AGENTS = /fleet:noagent/i
const UNKNOWN = 'адрес не прочитался'

export interface Access {
  host?: string            // where the repository lives, when that is not a public service
  refused?: true           // the company wants no agents here, and the owner cannot change it
  closed?: string          // why nobody may work here, for the owner
  allow: string[]
  tell: boolean            // may names and results leave this Mac
}

// It is asked before every step and every answer of the gateway, so a file is read again only when it has changed.
const known = new Map<string, { stamp: string, value: unknown }>()

function fresh<T>(path: string, read: () => T, failed: T): T {
  try {
    const { mtimeMs, size, ino } = statSync(path)
    const stamp = `${mtimeMs}:${size}:${ino}`
    const last = known.get(path)
    if (last?.stamp === stamp) return last.value as T
    const value = read()
    known.set(path, { stamp, value })
    return value
  } catch {
    return failed
  }
}

// ---------- git ----------

interface Repo { root: string, config: string }

function repoOf(folder: string): Repo | undefined {
  for (let at = folder; ; at = dirname(at)) {
    try {
      const git = join(at, '.git')
      if (statSync(join(git, 'HEAD'), { throwIfNoEntry: false })) return { root: at, config: join(git, 'config') }
      // A repository without a working folder, which others are copied from.
      if (['HEAD', 'objects', 'config'].every(name => existsSync(join(at, name)))) return { root: at, config: join(at, 'config') }
      if (statSync(git, { throwIfNoEntry: false })?.isFile()) return { root: at, config: join(linkedTo(git), 'config') }
    } catch {
      return { root: at, config: '' } // something is here, but it may not be read
    }
    if (at === dirname(at)) return undefined
  }
}

// A submodule and a worktree have a file instead of the folder, and a worktree shares the settings of its repository.
function linkedTo(file: string): string {
  const git = resolve(dirname(file), readFileSync(file, 'utf8').replace(/^gitdir:/, '').trim())
  const common = join(git, 'commondir')
  return existsSync(common) ? resolve(git, readFileSync(common, 'utf8').trim()) : git
}

function addressesOf({ root, config }: Repo): string[] {
  if (!existsSync(config)) return config.startsWith(join(root, '.git/')) ? [] : [UNKNOWN]
  return fresh(config, () => {
    try {
      const args = ['config', '--file', config, '--includes', '--null', '--get-regexp', String.raw`^(remote\..*\.(push)?url|submodule\..*\.url)$`]
      return execFileSync('git', args, { cwd: dirname(config), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
        .split('\0').filter(Boolean).map(item => item.slice(item.indexOf('\n') + 1))
    } catch (error) {
      const { status, stderr } = error as { status?: number, stderr?: string }
      // There are none. Without its developer tools a Mac ends git with the same code, but says why.
      if (status === 1 && !stderr) return []
      throw error
    }
  }, [UNKNOWN])
}

/** Undefined for a folder on this Mac. */
export function hostOf(address: string): string | undefined {
  if (address === UNKNOWN) return address
  const [, host] = /^[a-z][\w+.-]*:\/\/(?:[^/]*@)?(\[[^\]]+\]|[^/:]+)/i.exec(address) ?? /^(?:[^/:]*@)?([^/:]+):(?!\/\/)/.exec(address) ?? []
  return host?.toLowerCase()
}

// A copy of a folder on this Mac belongs to whom that folder does, and a repository without addresses to whom the one around it does.
function foreignHost(repo: Repo, seen: string[] = []): string | undefined {
  if (seen.includes(repo.root)) return undefined
  const addresses = addressesOf(repo)
  const host = addresses.map(hostOf).find(host => host !== undefined && !PUBLIC.test(host))
  if (host) return host
  const near = addresses.length ? addresses.filter(address => hostOf(address) === undefined).map(address => address.replace(/^file:\/\//i, '')) : ['..']
  return near.map(path => repoOf(realPath(resolve(repo.root, path)))).map(other => other && foreignHost(other, [...seen, repo.root])).find(Boolean)
}

const noAgents = (folder: string, root: string): boolean =>
  fresh(folder, () => readdirSync(folder).filter(name => /^readme(?:\.|$)/i.test(name)), []).map(name => join(folder, name))
    .some(file => fresh(file, () => NO_AGENTS.test(readInside(root, relative(root, file))), false))

// ---------- access ----------

/** Who may see the project of this folder; undefined for a personal one. With `tracker`, the Jira of a company, a personal one is no exception: the ticket is not his. */
export function accessOf(config: Config, dir: string, tracker?: string): Access | undefined {
  const folder = realPath(resolve(expandHome(dir)))
  const repo = repoOf(folder)
  const settings = projectsAt(config, dir)
  // Outside git the folder that the owner has marked is the whole project.
  const root = repo?.root ?? settings.findLast(({ work }) => work)?.real ?? folder
  // An answer about a folder around the repository is not an answer about the repository.
  const own: ProjectConfig = Object.assign({}, ...settings.filter(({ real }) => !relative(root, real).startsWith('..')))
  const refused = noAgents(folder, root) || noAgents(root, root)
  const host = repo && foreignHost(repo)
  const works = own.work ?? (host !== undefined || settings.some(({ work }) => work))
  if (!refused && !works && !tracker) return undefined

  const allow = refused ? [] : own.allow ?? []
  const why = refused ? 'компания просит не давать этот репозиторий агентам. Открыть его здесь нельзя'
    : !works ? `задачи приходят из рабочей Jira (${tracker}). На графе отметьте, каким сервисам можно их отдавать`
    : `${host ? `похоже на рабочий репозиторий (${host})` : 'это рабочий проект'}. На графе отметьте, каким сервисам можно отдавать его код`
  return {
    ...(host && { host }), ...(refused && { refused }), ...(!allow.length && { closed: `Проект «${basename(root)}» закрыт: ${why}` }),
    allow, tell: own.tell === true,
  }
}

/** The owner has not opened this project yet, but may do it. */
export class ProjectClosed extends Error {}

/** The words of a program about its failure may quote the project, and the state of an agent is seen everywhere. */
export const plainFailure = (failure: Failure): Failure => isOurs(failure.message) ? failure : { ...failure, message: '' }

/** What leaves this Mac instead of the title. */
export const workTask = (id: string): string => `Рабочая задача ${id}`
