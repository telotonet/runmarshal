import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { aiOf, own, projectFor } from './config.ts'
import { inGit } from './git.ts'
import { knowledgeIn, knowledgeView, rulesIn } from './knowledge.ts'
import { samePlace } from './guard.ts'
import { limitsOf, RANGE, USUAL, USUAL_KEEP_DAYS, USUAL_RESERVE } from './limits.ts'
import { readInside } from './paths.ts'
import { about } from './permit.ts'
import { agentAllowed, policyOf } from './policy.ts'
import type { Policy } from './policy.ts'
import { ownRoles, ROLES, roleOf } from './roles.ts'
import type { Config, CrewConfig, RoleId, Settings } from './types.ts'

// What the owner sets on the page or in words, for one crew or for all. See "Настройки" in docs/FACTORY.md.

const TITLES: Record<keyof typeof RANGE, string> = {
  fixes: 'Сколько раз исправлять', steps: 'Число шагов', parallel: 'Сколько агентов работают одновременно', messages: 'Сообщений связанным командам', redChecks: 'Сколько раз проверка может не пройти', legs: 'Число попыток на задачу',
  checkMinutes: 'Время проверки в минутах', tokens: 'Предел в миллионах токенов', money: 'Предел в долларах', reserve: 'Остаток подписки в процентах',
  maxParallel: 'Сколько агентов работают сразу во всех командах', idleMinutes: 'Ожидание молчащего агента в минутах',
  keepDays: 'Сколько дней хранить прошлые задачи и журналы',
}
const LIMITS = Object.keys(USUAL)
// These texts go into every task given to an agent.
const LONGEST = { name: 60, duty: 2000, prompt: 2000, title: 60 }
const CALLED = { name: 'Имя', duty: '«За что отвечает»', prompt: '«Что ещё учитывать»', title: 'Имя роли' }
const ROLE_FIELDS = ['title', 'duty', 'prompt', 'agents'], OWN_FIELDS = [...ROLE_FIELDS, 'looks', 'after']
const MOST_ROLES = 8 // that the owner makes for one crew: each is a circle and a line in the task of the lead
const USUAL_COMMON = { reserve: USUAL_RESERVE, maxParallel: 3, idleMinutes: 15, keepDays: USUAL_KEEP_DAYS, ratings: true, sourcesPaused: false }
const FREE = ['tokens', 'money'] // zero means no limit, and parts are allowed

// ---------- checks of the project ----------

const SCRIPTS = ['test', 'check', 'lint']

/** Commands that look like a check of this project. */
export function foundChecks(dir: string): string[] {
  const has = (name: string) => existsSync(join(dir, name))
  let scripts: Record<string, unknown> = {}
  try {
    scripts = JSON.parse(readInside(dir, 'package.json')).scripts ?? {}
  } catch {}
  const manager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'bun' : 'npm'
  // What `npm init` writes always fails.
  const useful = SCRIPTS.filter(name => typeof scripts[name] === 'string' && !String(scripts[name]).includes('no test specified'))
  const makefile = readInside(dir, 'Makefile')
  return [
    ...useful.map(name => name === 'test' && manager !== 'bun' ? `${manager} test` : `${manager} run ${name}`),
    ...SCRIPTS.filter(name => new RegExp(`^${name}\\s*:(?!=)`, 'm').test(makefile)).map(name => `make ${name}`),
    ...(has('pytest.ini') || has('conftest.py') || has('tests/conftest.py') || /pytest/.test(readInside(dir, 'pyproject.toml')) ? ['pytest'] : []),
    ...(has('Cargo.toml') ? ['cargo test'] : []),
    ...(has('go.mod') ? ['go test ./...'] : []),
  ]
}

const PREPARES = { 'package-lock.json': 'npm ci', 'uv.lock': 'uv sync', 'poetry.lock': 'poetry install' }
const foundPrepares = (dir: string): string[] => Object.entries(PREPARES).filter(([lock]) => existsSync(join(dir, lock))).map(([, command]) => command)

// ---------- what is set ----------

function whyNot(config: Config, id: string, policy: Policy): string | undefined {
  if (aiOf(config, id)?.config.enabled === false) return 'выключен'
  if (!agentAllowed(config, policyOf(config), id)) return 'запрещён всем командам'
  if (agentAllowed(config, policy, id)) return undefined
  return policy.work?.closed ? 'проект закрыт' : policy.allow && !policy.allow.includes(id) ? 'не разрешён этому проекту' : 'запрещён этой команде'
}

/** Agents read the settings too, and which skills the owner has is for his page alone. */
export const withoutSkills = <T extends { skills?: string[] }>({ skills: _, ...rest }: T): Omit<T, 'skills'> => rest
export const plainCrew = ({ roles, ...crew }: CrewConfig): CrewConfig => ({
  ...withoutSkills(crew), ...(roles && { roles: Object.fromEntries(Object.entries(roles).map(([role, set]) => [role, withoutSkills(set)])) }),
})

export function settingsOf(config: Config, id?: string, linked: string[] = []): Settings {
  const crew = id === undefined ? undefined : config.crews[id]
  const folder = crew && projectFor(config, crew.project)
  const policy = policyOf(config, { crew: id, linked })
  const queues = [config.roles, crew?.roles ?? {}]
  const { reserve, maxParallel, idleMinutes, keepDays, ratings, sourcesPaused } = config
  const set = Object.entries({ reserve, maxParallel, idleMinutes, keepDays, ratings, sourcesPaused }).filter(([key, value]) => value !== undefined && value !== USUAL_COMMON[key as keyof typeof USUAL_COMMON])
  return {
    usual: { ...limitsOf({ ...config, limits: undefined }), ...USUAL_COMMON }, range: RANGE,
    common: { ...config.limits, ...Object.fromEntries(set) }, own: crew?.limits ?? {},
    ...(crew && { crew: {
      id: id!, name: crew.name, duty: crew.duty, check: crew.check, inherited: folder!.check, found: foundChecks(crew.project), tools: crew.tools ?? [],
      copy: crew.copy, prepare: crew.prepare, prepares: foundPrepares(crew.project), git: inGit(crew.project), closed: Boolean(policy.work?.closed),
      rules: crew.rules ?? [], knowledge: knowledgeView(config, id!, crew.knowledge, linked),
    } }),
    roles: Object.fromEntries(Object.entries(ROLES).map(([role, usual]) =>
      [role, { usual, common: config.roles[role as RoleId] ?? {}, own: withoutSkills(crew?.roles?.[role as RoleId] ?? {}) }])) as Settings['roles'],
    made: ownRoles(config, id).map(role => {
      const { prompt, agents } = crew!.roles![role.id]
      return { ...role, ...(prompt && { prompt }), ...(agents && { agents }) }
    }),
    team: own(config.teams, folder?.team ?? config.defaultTeam) ?? [],
    advice: crew?.advice ?? {},
    // Single models are shown only where somebody has put them: there may be hundreds.
    agents: [...new Set([...Object.keys(config.agents), ...queues.flatMap(roles => Object.values(roles)).flatMap(({ agents = [] }) => agents)])].flatMap(ai => {
      const found = aiOf(config, ai)
      return found ? [{ id: ai, name: found.config.name ?? ai, about: about(found.config), why: whyNot(config, ai, policy) }] : []
    }),
  }
}

// ---------- changes ----------

type Raw = Record<string, any>
const isObject = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Lays a change over the settings. Null and an empty text take a value away, and what is left empty goes with it. */
export function lay(into: Raw, change: Raw): void {
  for (const [key, value] of Object.entries(change)) {
    if (value === null || value === '') delete into[key]
    else if (isObject(value)) {
      lay(into[key] = isObject(into[key]) ? into[key] : {}, value)
      if (!Object.keys(into[key]).length) delete into[key]
    } else if (value !== undefined) into[key] = value
  }
}

function known(value: unknown, field: string, keys: string[]): Raw | undefined {
  if (value === undefined || value === null) return undefined
  if (!isObject(value)) throw new Error(`${field}: нужен объект {…}`)
  const strange = Object.keys(value).find(key => !keys.includes(key))
  if (strange !== undefined) throw new Error(`${field}: нет настройки ${strange}. Есть: ${keys.join(', ')}`)
  return value
}

function numbers(values: Raw): Raw {
  for (const [key, [min, max]] of Object.entries(RANGE)) {
    const value = values[key]
    if (value === undefined || value === null || (FREE.includes(key) && value === 0)) continue
    if (typeof value !== 'number' || value < min || value > max) throw new Error(`${TITLES[key as keyof typeof RANGE]}: можно от ${min} до ${max}`.replace('0.1', '0,1'))
    if (!FREE.includes(key) && !Number.isInteger(value)) throw new Error(`${TITLES[key as keyof typeof RANGE]}: нужно целое число`)
  }
  return values
}

export function texts(values: Raw): Raw {
  for (const key of Object.keys(LONGEST) as (keyof typeof LONGEST)[]) {
    if (typeof values[key] === 'string' && values[key].length > LONGEST[key]) throw new Error(`${CALLED[key]}: слишком длинно, можно до ${LONGEST[key]} знаков`)
  }
  return values
}

export function limitsIn(value: unknown): Raw | undefined {
  const limits = known(value, 'limits', LIMITS)
  if (!limits) return undefined
  if (limits.choice && !['off', 'save', 'wise', 'best'].includes(limits.choice)) throw new Error('choice: off (по своей очереди), save (экономно), wise (разумно) или best (лучшее)')
  for (const key of ['freeFirst', 'freeTrains']) if (![undefined, null, true, false].includes(limits[key])) throw new Error(`${key}: нужно true или false`)
  const tell = known(limits.tell, 'limits.tell', Object.keys(USUAL.tell))
  return numbers({ ...limits, ...(tell && { tell }) })
}

// A queue in which nobody may work would stop every task at its first step.
function rolesIn(value: unknown, config: Config, policy: Policy, crew?: string): Raw | undefined {
  const made = ownRoles(config, crew).map(({ id }) => id)
  const roles = known(value, 'roles', [...Object.keys(ROLES), ...made])
  for (const [role, change] of Object.entries(roles ?? {})) {
    const fields = texts(known(change, `roles.${role}`, made.includes(role) ? OWN_FIELDS : ROLE_FIELDS) ?? {})
    if (made.includes(role) && change) ownFields(fields)
    if (fields.title) freeTitle(config, crew, fields.title, role)
    const agents: unknown = fields.agents
    if (agents === undefined || agents === null) continue
    if (!Array.isArray(agents)) throw new Error(`roles.${role}.agents: нужен список агентов`)
    if (!agents.length) throw new Error('Оставьте хотя бы один ИИ, иначе эту работу некому делать')
    const missing = agents.find(id => typeof id !== 'string' || !aiOf(config, id))
    if (missing !== undefined) throw new Error(`Нет агента ${missing}`)
    if (agents.every(id => whyNot(config, id, policy))) throw new Error(policy.work?.closed ?? 'Все в этой очереди запрещены или выключены. Снимите запрет в «Кого не использовать» или добавьте другой ИИ')
    change.agents = [...new Set(agents)]
  }
  return roles
}

// The lead calls a role by its name, so there are no two alike in a crew.
function freeTitle(config: Config, crew: string | undefined, title: string, role?: string): void {
  if (crew === undefined) return
  const others = [...Object.keys(ROLES), ...ownRoles(config, crew).map(({ id }) => id)].filter(id => id !== role)
  if (others.some(id => roleOf(config, id, crew).title.toLowerCase() === title.toLowerCase())) throw new Error(`Роль «${title}» в этой команде уже есть. Назовите иначе`)
}

function ownFields(fields: Raw): void {
  const { title } = fields
  if ('title' in fields && (typeof title !== 'string' || !title.trim())) throw new Error('Роли нужно имя')
  if (title) fields.title = title.trim()
  if (/[\u0000-\u001f\u007f]/.test(title ?? '')) throw new Error('Имя роли: одна строка')
  for (const key of ['looks', 'after']) {
    if (![undefined, null, true, false].includes(fields[key])) throw new Error(`${key}: нужно true или false`)
    if (fields[key] === false) fields[key] = null
  }
}

/** A new role of a crew, `id` of the crew. Returns the key of the role. */
export function addRole(raw: Raw, config: Config, id: string, body: Raw, linked: string[] = []): string {
  const made = ownRoles(config, id), role: Raw = { title: '', ...known(body, 'Роль', OWN_FIELDS) }
  if (made.length >= MOST_ROLES) throw new Error(`Своих ролей может быть не больше ${MOST_ROLES}. Уберите лишнюю`)
  // Never one of a removed role: old steps still carry its key.
  let time = Date.now()
  while (Object.hasOwn(config.crews[id].roles ?? {}, `r${time.toString(36)}`)) time++
  const key = `r${time.toString(36)}`
  const roles = config.crews[id].roles ?? {}, [first, ...others] = Object.keys(ROLES).map(usual => roles[usual]?.agents)
  // "Only these AIs" of a crew holds for whoever comes later.
  const agents = role.agents ?? (first && others.every(other => String(other) === String(first)) ? first : undefined)
  const crew = { ...config.crews[id], roles: { ...roles, [key]: {} } }
  lay(raw.crews[id], { roles: rolesIn({ [key]: { ...role, agents } }, { ...config, crews: { ...config.crews, [id]: crew } }, policyOf(config, { crew: id, linked }), id) })
  return key
}

/** For all crews. */
export function setCommon(raw: Raw, config: Config, body: Raw): void {
  const { limits, roles, models, ...rest } = known(body, 'Настройки', ['limits', 'roles', 'models', ...Object.keys(USUAL_COMMON)])!
  if (rest.ratings !== undefined && rest.ratings !== null && typeof rest.ratings !== 'boolean') throw new Error('ratings: нужно true или false')
  for (const [agent, picked] of Object.entries(known(models, 'models', Object.keys(config.agents)) ?? {})) {
    if (picked !== null && !(Array.isArray(picked) && picked.every(name => typeof name === 'string' && name))) throw new Error('models: нужен список названий')
    lay(raw.agents[agent], { models: picked?.length ? [...new Set(picked)] : null })
  }
  lay(raw, { ...numbers(rest), limits: limitsIn(limits), roles: rolesIn(roles, config, policyOf(config)) })
}

/** For one crew: `fields` are checked by the caller. */
export function setCrew(raw: Raw, config: Config, id: string, { limits, roles, tools, copy, advice, rules, knowledge, keepDays }: Raw, fields: Partial<CrewConfig>, linked: string[] = []): void {
  if (keepDays !== undefined) throw new Error('keepDays: только общая настройка, бывает только для всех команд')
  if (tools !== undefined && tools !== null && !(Array.isArray(tools) && tools.every(name => typeof name === 'string' && name))) throw new Error('tools: нужен список названий')
  if (copy && copy !== 'folder' && copy !== 'branch') throw new Error('copy: folder (после приёмки перенести в папку), branch (сохранить веткой) или null (работать прямо в папке)')
  if (copy && !inGit(config.crews[id].project)) throw new Error('Папка не в git, поэтому копию сделать нельзя. Попросите агента завести git')
  if (advice) throw new Error('advice: здесь его можно только убрать, null')
  const twin = Object.entries(config.crews).find(([other, crew]) => other !== id && samePlace(crew.project, config.crews[id].project) && crew.name.toLowerCase() === fields.name?.toLowerCase())
  if (twin) throw new Error(`В этой папке уже есть команда «${twin[1].name}». Назовите иначе`)
  lay(raw.crews[id], {
    ...texts(fields), copy, advice, limits: limitsIn(limits), roles: rolesIn(roles, config, policyOf(config, { crew: id, linked }), id),
    tools: tools?.length ? [...new Set(tools)] : tools && null,
    rules: rulesIn(rules), knowledge: knowledgeIn(knowledge, config, id, linked),
  })
}
