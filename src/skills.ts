import { cpSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { dropFolder, openFolders } from './agents/process.ts'
import { getConfig, own, updateConfig } from './config.ts'
import { paths } from './paths.ts'
import { agentAllowed, policyOf } from './policy.ts'
import type { Policy } from './policy.ts'
import { ownRoles, ROLES } from './roles.ts'
import { skillsOnDisk } from './skill-files.ts'
import type { AgentType, Config, CrewConfig, CrewSkills, RunSkills, Skill, SkillMark, Task } from './types.ts'

// Which skills of the owner an agent gets, and which are hidden from it. See "Умения" in docs/LIVE.md.

interface PolicyRule { action: string, resource: string, effect: 'allow' | 'deny' }

/** What a driver adds to a run. `prompt`: for a program that cannot be given a skill itself. */
export interface SkillFlags {
  args?: string[]
  env?: Record<string, string>
  settings?: Record<string, unknown> // of Claude Code
  opencode?: { skills?: string[], policies?: PolicyRule[] }
  prompt?: string
}

// ---------- marks ----------

const FIXED = 'baton' // with it an agent would command the crews, so nobody can open it
// These speak for the owner or look after his Mac. They are for him alone until he says otherwise.
const FOR_HIM = /^(?:telegram-notify$|mac-)/

const markOf = (config: Config, id: string): SkillMark | undefined =>
  id === FIXED ? 'own' : own(config.skills ?? {}, id)?.mark ?? (FOR_HIM.test(id) ? 'own' : undefined)

/** Why a crew of this place, or this very AI, does not get a skill. */
function closedHere(config: Config, policy: Policy, { id, mark }: Pick<Skill, 'id' | 'mark'>, agent?: string): string | undefined {
  switch (mark) {
    case 'plain': return undefined
    case 'own': return id === FIXED ? 'Это умение всегда только для вас' : 'Личное: только для вас'
    case 'work':
      if (!policy.work) return 'Рабочее: в личный проект не даём'
      if (policy.work.closed || !policy.allow?.length) return 'Рабочее: сначала выберите, кому можно отдавать код проекта'
      return agent === undefined || agentAllowed(config, policy, agent) ? undefined : 'Рабочее: этому ИИ его давать нельзя'
    default: return 'сначала отметьте, обычное оно или рабочее'
  }
}

// Names of what lay there the last time anybody looked. The graph is drawn often, and the disk must not be read for each picture.
const seen = new Map<string, Map<string, string>>()
function look(config: Config, project: string): ReturnType<typeof foundSkills> {
  const found = foundSkills(config, project)
  seen.set(project, new Map(found.items.map(({ id, name }) => [id, name])))
  return found
}

/** What a role of a crew has been given, by name, for the graph. `agent`: whoever has the step now. */
export function skillNames(config: Config, id: string, role: string, policy: Policy = policyOf(config, { crew: id }), agent?: string): string[] {
  const crew = config.crews[id], given = [...new Set([...crew.skills ?? [], ...crew.roles?.[role]?.skills ?? []])]
  if (!given.length) return []
  if (!seen.has(crew.project)) look(config, crew.project)
  return given.filter(name => !closedHere(config, policy, { id: name, mark: markOf(config, name) }, agent)).flatMap(name => seen.get(crew.project)?.get(name) ?? [])
}

/** Every skill the programs would take by themselves, with the marks of the owner. One may be there several times, in different places. */
export function foundSkills(config: Config, project: string): { items: Skill[], unread: string[] } {
  const { items, unread } = skillsOnDisk(config, project)
  return { items: items.map(skill => {
    const mark = skill.project ? undefined : markOf(config, skill.id)
    return mark ? { ...skill, mark } : skill
  }), unread }
}

/** For this step and this very AI, `task.agent`: another one may have come in the middle. Throws when a list is unread, and then the leg must not begin. */
export function skillsFor(config: Config, policy: Policy, task: Task): Pick<RunSkills, 'given' | 'hide'> {
  const { items, unread } = foundSkills(config, task.dir)
  if (unread.length) throw new Error(`Не удалось прочитать, какие умения есть у ${unread.join(' и ')}. Агент увидел бы их все, поэтому шаг не начат`)
  const crew = own(config.crews, task.crew ?? '')
  const wanted = new Set([...crew?.skills ?? [], ...(task.role && crew?.roles?.[task.role]?.skills) || []])
  const given = items.filter(({ project }) => project), hide: Skill[] = []
  for (const skill of items.filter(({ project }) => !project)) {
    // One of each name, and the project's own goes first.
    const goes = wanted.has(skill.id) && !given.some(({ id }) => id === skill.id) && closedHere(config, policy, skill, task.agent ?? '') === undefined
    ;(goes ? given : hide).push(skill)
  }
  return { given, hide }
}

// ---------- delivery ----------

/** A command of Claude Code may be called "git:push", and a folder may not. */
const folderOf = ({ id }: Skill): string => id.replace(/[/:\\]/g, '-')
const copiesIn = (dir: string): string => join(dir, 'skills')
const runSkills = (): string => join(paths().data, 'skills')

// The programs hide a skill by its name, and that hides the project's one of the same name too. So it goes with the copies.
const isCopied = ({ given, hide }: Pick<RunSkills, 'given' | 'hide'>) => ({ id, project }: Skill): boolean => !project || hide.some(other => other.id === id)

/** Copies what is given into a folder of its own. Whoever has started the run removes `dir` after it. */
export function packSkills(step: string, skills: ReturnType<typeof skillsFor>): RunSkills {
  const copied = skills.given.filter(isCopied(skills))
  if (!copied.length) return { ...skills }
  const dir = join(runSkills(), step)
  dropFolder(dir)
  mkdirSync(copiesIn(dir), { recursive: true, mode: 0o700 })
  for (const skill of copied) {
    const to = join(copiesIn(dir), folderOf(skill))
    try {
      if (/^skill\.md$/i.test(basename(skill.path))) cpSync(realpathSync(dirname(skill.path)), to, { recursive: true, dereference: true, filter: path => !/^(?:node_modules|\.git)$/.test(basename(path)) && existsSync(path) }) // no dead links
      else {
        mkdirSync(to, { recursive: true })
        cpSync(realpathSync(skill.path), join(to, 'SKILL.md'))
      }
      openFolders(to)
    } catch {
      dropFolder(dir)
      throw new Error(`Не удалось взять умение «${skill.name}», поэтому шаг не начат`)
    }
  }
  // Claude Code takes the folder as a plugin, and this is its name there.
  mkdirSync(join(dir, '.claude-plugin'))
  writeFileSync(join(dir, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'skills', version: '1.0.0', description: 'Умения для этого шага' }))
  return { ...skills, dir }
}

const real = (path: string): string => {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}
const unique = <T>(items: T[]): T[] => [...new Set(items)]

/** `project`: where the agent works. */
export function skillFlags(type: AgentType, skills: RunSkills, project = ''): SkillFlags {
  const { given, hide, dir } = skills, copied = given.filter(isCopied(skills))
  switch (type) {
    case 'claude': return {
      settings: {
        // Also those that are given: the agent gets a copy, and two of the same would confuse it.
        skillOverrides: Object.fromEntries([...hide, ...given.filter(({ project }) => !project)].map(({ id }) => [id, 'off'])),
        // What it brings from the account on claude.ai.
        syncClaudeAiSkills: false, syncClaudeAiPlugins: false,
        enabledPlugins: Object.fromEntries([...hide, ...given].flatMap(({ plugin }) => plugin ? [[plugin, false]] : [])),
      },
      // A skill may lead to files next to it, and outside the project those are closed by default.
      ...(dir !== undefined && { args: ['--add-dir', dir, '--plugin-dir', dir] }),
    }
    case 'codex': {
      const theirs = given.map(({ path }) => real(path))
      const off = unique(hide.flatMap(({ path }) => [path, real(path)])).filter(path => !theirs.includes(real(path)))
      return {
        args: ['-c', `skills.config=[${off.map(path => `{path=${JSON.stringify(path)},enabled=false}`).join(',')}]`, '-c', 'skills.bundled.enabled=false'],
        ...told(copied.filter(({ project, path }) => !project && !takenByCodex(path)), dir),
      }
    }
    case 'opencode': return {
      opencode: {
        ...(dir !== undefined && { skills: [copiesIn(dir)] }),
        policies: [
          { action: 'skill.use', resource: '*', effect: 'deny' },
          ...unique(given.map(skill => copied.includes(skill) ? folderOf(skill) : skill.id)).map((resource): PolicyRule => ({ action: 'skill.use', resource, effect: 'allow' })),
          ...closedFolders(hide, project, dir),
        ],
      },
    }
    case 'command': return told(copied.filter(({ project }) => !project), dir)
  }
}

const takenByCodex = (path: string): boolean => ['.agents/skills', '.codex/skills'].some(root => path.startsWith(join(homedir(), root) + sep))

// Hidden is not locked: a file can still be read. opencode refuses a call that names the place, and there the models are of other companies.
// The agent can see these rules, so they name whole folders and not the skills. A shell gets around any text, so this is a hindrance and no lock.
const HOLDS = /^.*?\/\.(?:agents|claude|codex|opencode|config\/opencode)(?=\/|$)/
function closedFolders(hide: Skill[], project: string, dir?: string): PolicyRule[] {
  const home = homedir(), holds = (folder: string, path: string) => `${real(path)}${sep}`.startsWith(folder.replace(/\/*$/, sep))
  const folders = hide.filter(({ mark }) => mark === 'work').flatMap(({ path }) => [path, real(path)]).map(path => {
    const own = /^skill\.md$/i.test(basename(path)) ? dirname(path) : path, wide = HOLDS.exec(own)?.[0] ?? dirname(own)
    // Not the home folder, and not one where the agent works.
    return holds(wide, home) || (project && holds(wide, project)) ? own : wide
  })
  const written = (path: string): string[] => path.startsWith(home + sep) ? [path, ...['~', '$HOME', '${HOME}'].map(name => name + path.slice(home.length))] : [path]
  const copies = (path: string) => path.startsWith(home + sep) ? path.slice(home.length + 1) : path
  return [
    ...unique([...folders, ...folders.map(real)].flatMap(written).concat(copies(runSkills() + sep))).map((path): PolicyRule => ({ action: 'tool.use', resource: `*:*${path}*`, effect: 'deny' })),
    ...(dir === undefined ? [] : [{ action: 'tool.use', resource: `*:*${copies(dir)}*`, effect: 'allow' } as const]),
  ]
}

function told(skills: Skill[], dir?: string): Pick<SkillFlags, 'prompt'> {
  if (!skills.length || dir === undefined) return {}
  return { prompt: ['Тебе дали умения. Когда дело подходит под одно из них, сначала прочитай его файл целиком и делай, как там сказано:',
    ...skills.map(skill => `- ${skill.name}: ${skill.about} (${join(copiesIn(dir), folderOf(skill), 'SKILL.md')})`)].join('\n') }
}

export const withSkills = (prompt: string, flags?: SkillFlags): string => [prompt, flags?.prompt].filter(Boolean).join('\n\n')

// ---------- the page ----------

const roleIds = (config: Config, crew: string) => [...Object.keys(ROLES), ...ownRoles(config, crew).map(({ id }) => id)]

/** One line for each name. What the project brings itself is always on. */
function crewSkills(config: Config, id: string): CrewSkills {
  const crew = config.crews[id], policy = policyOf(config, { crew: id })
  const { items, unread } = look(config, crew.project)
  const byName = new Map(items.toSorted((a, b) => Number(!a.project) - Number(!b.project)).toReversed().map(skill => [skill.id, skill]))
  const shown = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru')).map(({ path: _path, ...skill }) => {
    const why = skill.project || !skill.mark ? undefined : closedHere(config, policy, skill)
    return {
      ...skill, on: skill.project ?? (crew.skills?.includes(skill.id) ?? false),
      roles: roleIds(config, id).filter(role => crew.roles?.[role]?.skills?.includes(skill.id)), ...(why !== undefined && { why }),
    }
  })
  return { items: shown, unread }
}

function giveSkills(id: string, { role, skills }: { role?: unknown, skills?: unknown }): void {
  if (!Array.isArray(skills) || !skills.every(name => typeof name === 'string' && name)) throw new Error('skills: нужен список названий')
  const config = getConfig(), policy = policyOf(config, { crew: id }), known = roleIds(config, id)
  if (role !== undefined && !known.includes(role as string)) throw new Error(`Нет роли ${role}. Есть: ${known.join(', ')}`)
  const personal = foundSkills(config, config.crews[id].project).items.filter(({ project }) => !project)
  const place = (crew: Partial<CrewConfig>) => role === undefined ? crew : crew.roles?.[role as string]
  const before = place(config.crews[id])?.skills ?? []
  for (const name of skills) {
    // One that has been given before may stay on the list, whatever has become of it: every step looks again.
    if (before.includes(name)) continue
    const skill = personal.find(({ id }) => id === name)
    if (!skill) throw new Error(`Нет умения ${name}`)
    const why = closedHere(config, policy, skill)
    if (why !== undefined) throw new Error(`${skill.name}: ${why}`)
  }
  updateConfig(raw => {
    const crew = raw.crews[id]
    if (role !== undefined) ((crew.roles ??= {})[role as string] ??= {})
    const into = place(crew)!
    if (skills.length) return void (into.skills = [...new Set(skills)])
    delete into.skills
    if (role !== undefined && !Object.keys(into).length) delete crew.roles[role as string]
    if (crew.roles && !Object.keys(crew.roles).length) delete crew.roles
  })
}

function markSkill(id: string, mark: unknown): void {
  if (id === FIXED) throw new Error(`${id}: это умение всегда только для вас`)
  if (mark !== null && !['plain', 'work', 'own'].includes(mark as string)) throw new Error('mark: plain, work, own или null')
  const config = getConfig()
  const known = [homedir(), ...Object.values(config.crews).map(({ project }) => project)].some(folder => skillsOnDisk(config, folder).items.some(skill => !skill.project && skill.id === id))
  if (!known) throw new Error(`Нет умения ${id}`)
  updateConfig(raw => {
    raw.skills ??= {}
    if (mark === null) delete raw.skills[id]
    else raw.skills[id] = { mark }
    if (!Object.keys(raw.skills).length) delete raw.skills
  })
}

/** The routes of the page. What it throws the owner reads as the reason. */
export async function skillsRoute(route: string, id: string, body: any): Promise<object> {
  if (route === 'PUT skills/:id') return markSkill(id, body.mark), { ok: true }
  if (route === 'PUT crews/:id/skills') giveSkills(id, body)
  return crewSkills(getConfig(), id)
}
