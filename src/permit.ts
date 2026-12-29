import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { realPath } from './config.ts'
import { siteOf } from './connect.ts'
import { expandHome, paths } from './paths.ts'
import { agentAllowed, modelAllowed, policyOf, viaGateway } from './policy.ts'
import type { AgentConfig, Config, Permit, ProjectConfig } from './types.ts'
import { companyOf } from './trackers.ts'
import { accessOf } from './work.ts'

// The owner opens a work project on the page. See "Рабочие проекты" in docs/FACTORY.md.

const PROGRAMS = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', command: 'своя команда' }
// The program may be sent to another service by a variable, and that is who gets the code.
export const about = ({ type, model, command, env = {} }: AgentConfig): string =>
  [PROGRAMS[type], type === 'command' ? basename(command![0]!) : model, ...Object.values(env).map(value => URL.canParse(value) ? new URL(value).hostname : '')].filter(Boolean).join(', ')

export function permitOf(config: Config, crew: string): Permit {
  const { project } = config.crews[crew]
  const jira = Object.values(config.sources).filter(source => source.crew === crew).map(source => companyOf(config, source)).find(host => host !== undefined)
  const works = accessOf(config, project), access = works ?? accessOf(config, project, jira)
  // Whoever is banned here anyway is not worth asking about.
  const { exclude, rules } = policyOf(config, { crew })
  const site = access?.host && siteOf(access.host)
  const allowed = (id: string) => access?.allow.includes(id) ?? false
  const services: Permit['services'] = [
    // An agent that works through baton follows the services behind it.
    ...Object.entries(config.agents).filter(([id, agent]) => agent.enabled !== false && !viaGateway(config, agent) && agentAllowed(config, { exclude, rules }, id))
      .map(([id, agent]) => ({ id, name: agent.name ?? id, about: about(agent), allowed: allowed(id) })),
    ...Object.entries(config.providers).filter(([id, { enabled, models }]) => enabled !== false && Object.entries(models).some(([model, spec]) => modelAllowed({ exclude, rules }, id, model, spec)))
      .map(([id, { name, baseUrl }]) => {
        const { hostname } = new URL(baseUrl)
        return { id, name: name ?? id, about: hostname, ...(siteOf(hostname) === site && { company: true as const }), allowed: allowed(id) }
      }),
  ]
  return {
    work: works !== undefined, ...(jira !== undefined && { jira }), tell: access?.tell ?? false,
    ...(access?.host && { host: access.host }), ...(access?.refused && { refused: true }),
    // `allow` does not tell an agent from a provider with the same id, so the owner answers about both at once.
    services: [...Map.groupBy(services, ({ id }) => id).values()].map(same => ({
      ...Object.assign({}, ...same), name: [...new Set(same.map(({ name }) => name))].join(' и '), about: same.map(({ about }) => about).join(' и '),
    })),
  }
}

export interface PermitChange { allow?: string[], tell?: boolean, work?: boolean }

/** Writes the answer of the owner into the raw config. */
export function setPermit(raw: any, config: Config, crew: string, { allow, tell, work }: PermitChange): void {
  const { project } = config.crews[crew]
  const projects: Record<string, ProjectConfig> = raw.projects ??= {}
  // Of two names of one folder the last one is stronger.
  const key = Object.keys(projects).findLast(path => realPath(resolve(expandHome(path))) === realPath(project)) ?? project
  const through = (id: string) => viaGateway(config, config.agents[id])
    && agentAllowed(config, { allow: [...allow!, id], exclude: [], rules: [], work: { tell: false } }, id)
  projects[key] = {
    ...projects[key], ...(tell !== undefined && { tell }), ...(work !== undefined && { work }),
    ...(allow && { allow: allow.length ? [...new Set([...allow, ...Object.keys(config.agents).filter(through)])] : [] }),
  }
}

// ---------- what an agent of a crew may not read ----------

// The folder of the service and the copies of other tasks lie next to where the agent works, and a lost agent has read them.
// This is one list for all the programs, so their drivers do not drift apart. `open`: the folder of this task and what it was given to read.
// The service is still the only one who writes there: this closes reading from an agent that follows the rules, not a shell, see docs/FACTORY.md.

// Names the service keeps in its config folder and its data folder, even when a fresh service has not made them yet.
const CONFIG_NAMES = ['config.json', 'config.json.good', 'config.json.bak', 'token', 'keys', 'managed', 'guard', 'guard.sh']
const DATA_NAMES = ['baton.db', 'baton.db-wal', 'baton.db-shm', 'baton.db-journal', 'baton.log', 'files', 'skills', 'app', 'run', 'ratings.json']
const WORKTREES = 'worktrees'

/** Absolute path with links resolved; a path that is not on the disk yet resolves its nearest existing parent. */
export function settledPath(path: string): string {
  const full = resolve(expandHome(path))
  if (existsSync(full)) return realPath(full)
  const parent = dirname(full)
  return parent === full ? full : join(settledPath(parent), full.slice(parent.length))
}

const place = (path: string) => settledPath(path).normalize('NFC').toLowerCase()

/** True when `path` is `root` itself or lies inside it, by whole folder names and after resolving links. */
export function insidePath(root: string, path: string): boolean {
  const [at, target] = [place(root), place(path)]
  return target === at || target.startsWith(at.endsWith(sep) ? at : at + sep)
}

const overlaps = (a: string, b: string) => insidePath(a, b) || insidePath(b, a)

/** The folders of the service: the one of this run and the usual ones, whether BATON_HOME is set or not. */
export function serviceFolders(): { config: string[], data: string[] } {
  const current = paths()
  const home = process.env.BATON_HOME ? [resolve(process.env.BATON_HOME)] : []
  const usualConfig = resolve(expandHome('~/.config/baton'))
  const usualData = resolve(expandHome('~/.local/share/baton'))
  const config = [...new Set([dirname(current.config), ...home, usualConfig].filter(path => path && path !== sep))]
  const data = [...new Set([current.data, ...home, usualData].filter(path => path && path !== sep))]
  return { config, data }
}

/** What the service itself keeps: its keys, settings and records. Nobody can give them to agents, not even as a material. */
export function ofService(path: string): boolean {
  const { config, data } = serviceFolders()
  return [...config, ...data].some(folder => place(folder) === place(path)) || [...config.flatMap(folder => CONFIG_NAMES.map(name => join(folder, name))),
    ...data.flatMap(folder => [...CONFIG_NAMES, ...DATA_NAMES, WORKTREES].map(name => join(folder, name)))].some(own => insidePath(own, path))
}

const readdirSafe = (folder: string): string[] => {
  try {
    return readdirSync(folder)
  } catch {
    return []
  }
}

/** Everything an agent of a crew must not read in this run: the service and every copy of another task.
 *  The working folder, all `reads` and `extra` (the copies of skills of this run) stay open. */
export function closedFolders(work: string, reads: string[] = [], extra: string[] = []): string[] {
  const opened = [work, ...reads, ...extra].filter(Boolean)
  const found: string[] = []
  // Closes a whole folder unless an open path lies inside it; then closes its children one by one, keeping the open branch.
  const close = (path: string): void => {
    const inside = opened.filter(open => insidePath(path, open))
    if (!inside.length) {
      found.push(settledPath(path))
      return
    }
    if (inside.some(open => place(open) === place(path))) return
    for (const name of readdirSafe(path)) close(join(path, name))
  }

  const { config, data } = serviceFolders()
  const dataPlaces = data.map(place)
  for (const folder of config) {
    if (dataPlaces.includes(place(folder))) continue
    // The settings may be links into a folder of the owner's own: the files they lead to are closed as well.
    if (!opened.some(open => insidePath(folder, open))) found.push(settledPath(folder), ...CONFIG_NAMES.map(name => join(folder, name)).filter(path => existsSync(path)).map(settledPath).filter(path => !insidePath(folder, path)))
    else for (const name of new Set([...CONFIG_NAMES, ...readdirSafe(folder)])) {
      if (name !== WORKTREES) close(join(folder, name))
    }
  }
  for (const folder of data) {
    for (const name of new Set([...CONFIG_NAMES, ...DATA_NAMES, ...readdirSafe(folder)])) {
      if (name !== WORKTREES) close(join(folder, name))
    }
  }

  // The folder of copies is never closed whole: each copy is closed for itself, except the one we work in and those given to read.
  const tops = new Set([join(paths().data, WORKTREES), ...data.map(folder => join(folder, WORKTREES))])
  for (const top of tops) {
    for (const name of readdirSafe(top)) {
      const copy = join(top, name)
      if (!opened.some(open => overlaps(copy, open))) found.push(settledPath(copy))
    }
  }

  return [...new Set(found)].filter(path => !opened.some(open => place(path) === place(open)))
}

/** The folders of the service as a whole, for programs that let a nearer rule win: what this run works with is opened by its name.
 *  So a copy made after the run has begun is closed too, and the list does not grow with the number of tasks. */
export function servicePlaces(opened: string[]): string[] {
  const { config, data } = serviceFolders(), here = opened.filter(Boolean).map(place)
  return [...new Set([...config, ...data, ...data.map(folder => join(folder, WORKTREES))].map(settledPath))].filter(top => !here.includes(place(top)))
}

/** The whole copies in which these folders lie: a project may be a folder inside a repository, and git and its neighbours lie above it. */
export function wholeCopies(folders: string[]): string[] {
  const tops = serviceFolders().data.map(folder => settledPath(join(folder, WORKTREES)))
  return [...new Set(folders.map(settledPath).flatMap(path => {
    const top = tops.find(one => path.startsWith(one + sep))
    return top ? [join(top, path.slice(top.length + 1).split(sep)[0]!)] : []
  }))]
}

/** All the names of a place of the service: the real one and the one the owner uses, when a folder on the way is a link. */
export function calledAs(path: string): string[] {
  const { config, data } = serviceFolders()
  return [...new Set([path, ...[...config, ...data].flatMap(folder => {
    const real = settledPath(folder)
    return path === real || path.startsWith(real + sep) ? [resolve(folder) + path.slice(real.length)] : []
  })])]
}

/** closedFolders without what is already closed together with its folder. */
export function closedByName(work: string, reads: string[] = [], extra: string[] = []): string[] {
  const tops = servicePlaces([work, ...reads, ...extra])
  return closedFolders(work, reads, extra).filter(path => !tops.some(top => insidePath(top, path)))
}

// All the settings go into one variable, and Linux takes no more than 128 KB in it.
const PATTERNS_BYTES = 70_000

/** Commands of a shell that name a closed place, for programs that compare the text of a command with a pattern.
 *  It stops one who has lost his way, not one who hides the path: a wall is only the sandbox of Codex. */
export function shellPatterns(work: string, reads: string[] = [], extra: string[] = []): string[] {
  const opened = [work, ...reads, ...extra].filter(Boolean), homes = [settledPath(homedir()), homedir()]
  const { config, data } = serviceFolders()
  const atHome = [...config, ...data].some(folder => homes.includes(dirname(settledPath(folder))))
  // A closed place as a command may call it: through a link too, and from the home folder on, so that ~ and $HOME are caught.
  const names = (path: string) => calledAs(path).flatMap(full => {
    const home = homes.find(one => full.startsWith(one + sep)), short = home && full.slice(home.length)
    if (!short) return [`*${full}`]
    // ~/baton is not every folder called baton.
    return !atHome ? [`*${short}`] : ['~', '$HOME', '${HOME}', '$HOME"', ...homes].map(start => `*${start}${short}`)
  })
  const closed = closedFolders(work, reads, extra), folders = servicePlaces(opened)
  // Where an open path begins with the same letters ("copy-1" and our "copy-10", the folder of the copies and our copy), what follows must end the name.
  const long = (path: string) => folders.includes(path) || opened.some(open => place(open).startsWith(place(path)))
  const isCopy = (path: string) => basename(dirname(path)) === WORKTREES
  const ends = (name: string) => ['', '/'].flatMap(slash => [' *', '"*', "'*", ';*', ')*'].map(next => `${name}${slash}${next}`))
  // A bare star after the folder: opencode reads "?" as any one character, Claude Code reads "\\*" as the star itself. The name of a copy is always longer.
  const star = (name: string) => [`${name}/?`, `${name}/? *`, `${name}/?/*`, `${name}/?.*`, `${name}/\\**`]
  const patterns = new Set([
    // The keys and the settings first: what does not fit is cut from the end.
    ...[...closed.filter(path => !isCopy(path)), ...folders, ...closed.filter(isCopy)].flatMap(path => names(path).flatMap(name => !long(path) ? [`${name}*`] : [...closed.includes(path) ? [`${name}/*`] : [], ...ends(name), ...folders.includes(path) ? star(name) : []])),
    // The copies are neighbours.
    ...closed.filter(isCopy).flatMap(path => long(path) ? [`*../${basename(path)}/*`, ...ends(`*../${basename(path)}`)] : [`*../${basename(path)}*`]),
  ])
  let left = PATTERNS_BYTES
  return [...patterns].filter(pattern => (left -= Buffer.byteLength(pattern) + 60) > 0)
}
