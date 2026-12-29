import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { own, realPath, TWIN } from './config.ts'
import { isKey } from './git.ts'
import { ofService } from './permit.ts'
import { policyOf } from './policy.ts'
import type { Config, KnowledgeItem } from './types.ts'
import { accessOf } from './work.ts'

// Rules and materials that a crew always knows. See "Правила и материалы команды" in docs/FACTORY.md.

const MOST_RULES = 20
const RULE_LENGTH = 300
const MOST_KNOWLEDGE = 20
const NAME_LENGTH = 200
const WHERE_LENGTH = 2000
const WHEN_LENGTH = 500
const FIELDS = ['name', 'where', 'when']

export type ShownKnowledge = KnowledgeItem & { folder?: true, missing?: true, forbidden?: string }

export const isKnowledgeUrl = (where: string): boolean => /^https?:\/\//i.test(where) && URL.canParse(where)

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function whereOk(where: string): boolean {
  return isKnowledgeUrl(where) || where.startsWith('/') || where.startsWith('~/')
}

/** Null clears the list; undefined leaves it as it was. */
export function rulesIn(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!Array.isArray(value)) throw new Error('rules: нужен список правил, до 20 строк')
  if (value.length > MOST_RULES) throw new Error(`Правил может быть не больше ${MOST_RULES}`)
  const rules = value.map((rule, index) => {
    if (typeof rule !== 'string' || !rule.trim()) throw new Error(`Правило ${index + 1}: нужна непустая строка`)
    const line = rule.replace(/\s+/g, ' ').trim()
    if (line.length > RULE_LENGTH) throw new Error(`Правило ${index + 1}: слишком длинное, можно до ${RULE_LENGTH} знаков`)
    return line
  })
  return rules.length ? rules : null
}

/** `~` and `~/...` without folding `..` away before symlinks are resolved. */
function plainPath(where: string): string {
  if (where === '~') return homedir()
  if (where.startsWith('~/')) return `${homedir()}/${where.slice(2)}`
  return where
}

/** What a local path really points at, if it exists at all. */
function realOf(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

/** Basename of the written path and, when it exists, of the real path it links to. */
function keyFile(where: string): boolean {
  const path = plainPath(where)
  if (isKey(path)) return true
  const real = realOf(path)
  return real !== undefined && isKey(real)
}

function missingOf(where: string): boolean {
  return !isKnowledgeUrl(where) && !existsSync(plainPath(where))
}

/**
 * What a local material really is, and the folder whose project decides who may see it.
 * Resolves the raw path piece by piece, following symlinks as the system does, so `..` after a symlink
 * is taken from the folder the symlink leads to. A missing tail stays under the last real folder.
 */
function placeOf(where: string): { folder: string, whole: boolean } {
  const path = plainPath(where)
  let at = path.startsWith('/') ? '/' : process.cwd()
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      at = dirname(at)
      continue
    }
    const next = join(at, part)
    at = realOf(next) ?? next
  }
  at = realPath(at)
  let whole = false
  try {
    whole = statSync(at).isDirectory()
  } catch {}
  return { folder: whole ? at : dirname(at), whole }
}

const inside = (folder: string, path: string): boolean => path.startsWith(folder === '/' ? folder : `${folder}/`)

/** Said of a folder with somebody else's project somewhere in it. */
export const projectInside = (name: string): string => `в этой папке есть проект «${name}», который команде давать нельзя. Назовите папку точнее`

/**
 * Why a crew may not see a local material, under the same rule as mayHear in memory.ts.
 * Personal material is open; work and closed material only when the crew works in a work project,
 * not closed or refused, and everybody the crew may use is allowed in the project of the material.
 */
function secrecyReason(config: Config, crewId: string, linked: string[], folder: string): string | undefined {
  const there = accessOf(config, folder)
  if (!there) return undefined
  const crew = config.crews[crewId]
  const here = crew ? accessOf(config, crew.project) : undefined
  if (!here) return 'лежит в рабочем или закрытом проекте, а команда работает в личном'
  if (here.refused || here.closed) return here.closed ?? 'проект команды закрыт'
  if (there.refused || there.closed) return there.closed ?? 'компания просит не давать этот репозиторий агентам'
  if (!here.allow.length) return 'проект команды закрыт'
  const allowedNow = policyOf(config, { crew: crewId, linked }).allow ?? here.allow
  if (!allowedNow.length) return 'команде не разрешён ни один ИИ'
  if (!allowedNow.every(id => there.allow.includes(id))) return 'в проекте материала разрешены не все ИИ, которые разрешены команде'
  return undefined
}

/** Why one material cannot be given, in plain words for the owner; undefined when it may. */
export function forbiddenOf(config: Config, crewId: string, item: Pick<KnowledgeItem, 'where'>, linked: string[] = []): string | undefined {
  if (isKnowledgeUrl(item.where)) return undefined
  if (keyFile(item.where)) return 'файл с ключами добавить нельзя'
  const { folder, whole } = placeOf(item.where)
  const reason = secrecyReason(config, crewId, linked, folder)
  const home = realPath(homedir())
  if (!reason && whole && (folder === home || inside(folder, home) || inside(folder, TWIN + home))) return 'это вся домашняя папка. Назовите папку точнее'
  if (ofService(item.where)) return 'это файлы самого baton, агентам они закрыты'
  if (reason || !whole) return reason
  const closed = [...Object.keys(config.projects), ...Object.values(config.crews).map(({ project }) => project)].map(realPath)
    .find(project => inside(folder, project) && secrecyReason(config, crewId, linked, project))
  return closed && projectInside(basename(closed))
}

/** The materials as they are shown to the owner and given to agents, with missing and forbidden marks. */
export function knowledgeView(config: Config, crewId: string, items: KnowledgeItem[] | undefined, linked: string[] = []): ShownKnowledge[] {
  return (items ?? []).map(item => {
    const missing = missingOf(item.where), forbidden = forbiddenOf(config, crewId, item, linked)
    return { ...item, ...(!isKnowledgeUrl(item.where) && placeOf(item.where).whole && { folder: true as const }), ...(missing && { missing: true as const }), ...(forbidden && { forbidden }) }
  })
}

/** Null clears the list; undefined leaves it as it was. */
export function knowledgeIn(value: unknown, config: Config, crewId: string, linked: string[] = []): KnowledgeItem[] | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!Array.isArray(value)) throw new Error('knowledge: нужен список материалов, до 20 штук')
  if (value.length > MOST_KNOWLEDGE) throw new Error(`Материалов может быть не больше ${MOST_KNOWLEDGE}`)
  const items = value.map((raw, index): KnowledgeItem => {
    const at = `Материал ${index + 1}`
    if (!isObject(raw)) throw new Error(`${at}: нужен объект {name, where, when}`)
    const strange = Object.keys(raw).find(key => !FIELDS.includes(key))
    if (strange !== undefined) throw new Error(`${at}: нет поля ${strange}. Есть: ${FIELDS.join(', ')}`)
    if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error(`${at}: нужно название (name)`)
    const name = raw.name.trim()
    if (name.length > NAME_LENGTH) throw new Error(`Материал «${name.slice(0, 30)}…»: название длиннее ${NAME_LENGTH} знаков`)
    if (typeof raw.where !== 'string' || !raw.where.trim()) throw new Error(`Материал «${name}»: не сказано, где лежит (where)`)
    const where = raw.where.trim()
    if (where.length > WHERE_LENGTH) throw new Error(`Материал «${name}»: где лежит, длиннее ${WHERE_LENGTH} знаков`)
    if (!whereOk(where)) throw new Error(`Материал «${name}»: где лежит должно быть полным путём, путём от ~/ или ссылкой http/https`)
    let when: string | undefined
    if (raw.when !== undefined) {
      if (typeof raw.when !== 'string' || !raw.when.trim()) throw new Error(`Материал «${name}»: когда смотреть (when) должно быть непустой строкой`)
      when = raw.when.trim()
      if (when.length > WHEN_LENGTH) throw new Error(`Материал «${name}»: когда смотреть, одной фразой до ${WHEN_LENGTH} знаков`)
    }
    // One that is already here may stay: it is marked and not given, and the others can still be changed.
    const kept = own(config.crews, crewId)?.knowledge?.some(item => item.where === where)
    const forbidden = !kept && forbiddenOf(config, crewId, { where }, linked)
    if (forbidden) throw new Error(`Материал «${name}»: ${forbidden}`)
    return { name, where, ...(when !== undefined && { when }) }
  })
  return items.length ? items : null
}
