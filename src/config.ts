import { copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { isKey } from './git.ts'
import { RANGE, SOURCE_RANGE, USUAL_KEEP_DAYS } from './limits.ts'
import { expandHome, paths } from './paths.ts'
import { agentAllowed, baseAllowed, gatewayModel, missingTarget, modelAllowed, policyOf, SELECTOR } from './policy.ts'
import type { Policy } from './policy.ts'
import type { AgentConfig, Candidate, Config, CrewConfig, ProjectConfig } from './types.ts'

// ---------- JSONC ----------

export function parseJsonc(text: string): unknown {
  let pos = 0

  const fail = (): never => {
    const before = text.slice(0, pos).split('\n')
    // The offending text is not quoted: it may be a key.
    throw new Error(`ошибка в JSON: строка ${before.length}, символ ${before.at(-1)!.length + 1}`)
  }
  const take = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = pos
    const found = pattern.exec(text)?.[0]
    if (found !== undefined) pos += found.length
    return found
  }
  const skip = () => take(/(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y)
  const eat = (char: string): boolean => {
    skip()
    if (text[pos] !== char) return false
    pos++
    return true
  }
  const scalar = (token: string | undefined): any => {
    if (token === undefined) return fail()
    try {
      return JSON.parse(token)
    } catch {
      pos -= token.length
      return fail()
    }
  }
  const string = (): string => scalar(take(/"(?:[^"\\\n]|\\.)*"/y))
  const list = (close: string, item: () => void) => {
    while (!eat(close)) {
      item()
      if (eat(',')) continue
      if (!eat(close)) fail()
      return
    }
  }
  const value = (): unknown => {
    if (eat('{')) {
      const object: Record<string, unknown> = {}
      list('}', () => {
        skip()
        const key = string()
        if (!eat(':')) fail()
        object[key] = value()
      })
      return object
    }
    if (eat('[')) {
      const array: unknown[] = []
      list(']', () => { array.push(value()) })
      return array
    }
    return text[pos] === '"' ? string() : scalar(take(/[\w.+-]+/y))
  }

  const result = value()
  skip()
  return pos < text.length ? fail() : result
}

// ---------- validation ----------

type Raw = Record<string, any>
type Check = (value: any, path: string) => void

const reject = (path: string, need: string): never => { throw new Error(`${path}: ${need}`) }
const rule = (test: (value: any) => boolean, need: string): Check => (value, path) => { if (!test(value)) reject(path, need) }

const isObject = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value)
const object = rule(isObject, 'нужен объект {…}')
const text = rule(value => typeof value === 'string' && value !== '', 'нужна непустая строка')
const flag = rule(value => typeof value === 'boolean', 'нужно true или false')
const positive = rule(value => typeof value === 'number' && value > 0, 'нужно число больше нуля')
const count = rule(value => Number.isInteger(value) && value > 0, 'нужно целое число больше нуля')
const price = rule(value => typeof value === 'number' && value >= 0, 'нужно число не меньше нуля')
const port = rule(value => Number.isInteger(value) && value > 0 && value < 65536, 'нужен номер порта от 1 до 65535')
const url = rule(value => typeof value === 'string' && /^https?:\/\//.test(value) && URL.canParse(value), 'нужен адрес http:// или https://')
const secret = rule(value => typeof value === 'string' && /^(?:(?:env|file|opencode|keychain|vault):.|mcp:.+\/[^/]+$)/.test(value),
  'нужна ссылка на ключ (env:, file:, opencode:, keychain:, vault: или mcp:ИМЯ/ПЕРЕМЕННАЯ), а не сам ключ')
/** The key goes there with every request, so in the open only to this very Mac. */
export function isTrackerUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false
  const { protocol, username, password, search, hash } = new URL(value)
  return !username && !password && !search && !hash && (protocol === 'https:' || (protocol === 'http:' && isLocal(value)))
}
export const isLocal = (address: string): boolean => /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(address).hostname)
const oneOf = (...values: string[]): Check => rule(value => values.includes(value), `допустимо: ${values.join(', ')}`)

const list = (item: Check): Check => (value, path) => {
  if (!Array.isArray(value)) return reject(path, 'нужен список […]')
  value.forEach((entry, index) => item(entry, `${path}[${index}]`))
}
const argv: Check = (value, path) => {
  list(rule(entry => typeof entry === 'string', 'нужна строка'))(value, path)
  if (!value.length) reject(path, 'нужна команда')
}
const map = (item: Check): Check => (value, path) => {
  object(value, path)
  for (const [key, entry] of Object.entries(value)) item(entry, `${path}.${key}`)
}
const shape = (required: Record<string, Check>, optional: Record<string, Check>): Check => (value, path) => {
  object(value, path || 'конфиг')
  const at = (key: string) => path ? `${path}.${key}` : key
  for (const [key, check] of Object.entries(required)) check(value[key], at(key))
  for (const [key, check] of Object.entries(optional)) if (value[key] !== undefined) check(value[key], at(key))
}

const strings = map(rule(value => typeof value === 'string', 'нужна строка'))
const model = shape({ id: text }, {
  name: text, context: positive, output: positive, images: flag, tools: flag, trains: flag, reasoningField: text,
  cost: shape({ input: price, output: price }, {}),
})
const provider = shape({ type: oneOf('openai', 'anthropic'), baseUrl: url, models: map(model) }, {
  name: text, key: secret, headers: strings, enabled: flag, firstByteSeconds: positive, idleSeconds: positive,
})
const agentFields = shape({ type: oneOf('claude', 'codex', 'opencode', 'command') }, {
  name: text, model: text, args: list(rule(value => typeof value === 'string', 'нужна строка')), command: argv,
  env: strings, account: text, byKey: flag, enabled: flag, models: list(text),
})
const agent: Check = (value, path) => {
  agentFields(value, path)
  if (value.type === 'command' && !value.command) reject(`${path}.command`, 'нужна команда')
}
const selectors = list(rule(value => typeof value === 'string' && SELECTOR.test(value),
  'нужен запрет вида agent:…, provider:…, model:…, group:… или type:claude|codex|opencode|command'))
const role = shape({}, { title: text, duty: text, prompt: text, agents: list(text), skills: list(text) })
const roles = shape({}, { lead: role, builder: role, reviewer: role })
const crewRoles = map(shape({}, { title: text, duty: text, prompt: text, agents: list(text), skills: list(text), looks: flag, after: flag }))
const between = ([min, max]: [number, number], whole = true) =>
  rule(value => typeof value === 'number' && value >= min && value <= max && (!whole || Number.isInteger(value)), `нужно ${whole ? 'целое ' : ''}число от ${min} до ${max}`)
const orNone = (range: [number, number]): Check => (value, path) => { if (value !== 0) between(range, false)(value, path) }
const limits = shape({}, {
  review: oneOf('lead', 'always', 'never'), fixes: between(RANGE.fixes), steps: between(RANGE.steps), parallel: between(RANGE.parallel), messages: between(RANGE.messages), redChecks: between(RANGE.redChecks),
  legs: between(RANGE.legs), checkMinutes: between(RANGE.checkMinutes), tokens: orNone(RANGE.tokens), money: orNone(RANGE.money),
  choice: oneOf('off', 'save', 'wise', 'best'), freeFirst: flag, freeTrains: flag, tell: shape({}, { done: flag, waiting: flag }),
})
const advice = shape({ ai: text, why: text }, {})
const MOST_RULES = 20, RULE_LENGTH = 300, MOST_KNOWLEDGE = 20, NAME_LENGTH = 200, WHERE_LENGTH = 2000, WHEN_LENGTH = 500
const knowledgeFields = ['name', 'where', 'when']
const ruleText: Check = (value, path) => {
  if (typeof value !== 'string' || !value.trim()) reject(path, 'нужно непустое правило')
  if (value.trim().length > RULE_LENGTH) reject(path, `правило длиннее ${RULE_LENGTH} знаков`)
}
const rulesCheck: Check = (value, path) => {
  list(ruleText)(value, path)
  if (value.length > MOST_RULES) reject(path, `правил может быть не больше ${MOST_RULES}`)
}
const knowledgeWhere: Check = (value, path) => {
  if (typeof value !== 'string' || !value.trim()) reject(path, 'нужен полный путь, путь от ~/ или ссылка http/https')
  if (value.trim().length > WHERE_LENGTH) reject(path, `адрес места длиннее ${WHERE_LENGTH} знаков`)
  if (!(/^https?:\/\//i.test(value) && URL.canParse(value)) && !value.trim().startsWith('/') && !value.trim().startsWith('~/')) {
    reject(path, 'нужен полный путь, путь от ~/ или ссылка http/https')
  }
}
const knowledgeItem: Check = (value, path) => {
  if (!isObject(value)) reject(path, 'нужен объект {name, where, when}')
  const strange = Object.keys(value).find(key => !knowledgeFields.includes(key))
  if (strange !== undefined) reject(path, `нет поля ${strange}. Есть: ${knowledgeFields.join(', ')}`)
  if (typeof value.name !== 'string' || !value.name.trim()) reject(`${path}.name`, 'нужно непустое название')
  if (value.name.trim().length > NAME_LENGTH) reject(`${path}.name`, `название длиннее ${NAME_LENGTH} знаков`)
  knowledgeWhere(value.where, `${path}.where`)
  const where = value.where.trim()
  if (!/^https?:\/\//i.test(where)) {
    // Only by its name: what a link leads to may change later, and a config that was good must stay good.
    // Where it leads is looked at when it is added and every time it is given; see knowledge.ts.
    if (isKey(expandHome(where))) reject(`${path}.where`, 'файл с ключами добавить нельзя')
  }
  if (value.when !== undefined) {
    if (typeof value.when !== 'string' || !value.when.trim()) reject(`${path}.when`, 'нужна непустая строка')
    if (value.when.trim().length > WHEN_LENGTH) reject(`${path}.when`, `одной фразой до ${WHEN_LENGTH} знаков`)
  }
}
const knowledgeCheck: Check = (value, path) => {
  list(knowledgeItem)(value, path)
  if (value.length > MOST_KNOWLEDGE) reject(path, `материалов может быть не больше ${MOST_KNOWLEDGE}`)
}
const folder = rule(value => typeof value === 'string' && /^(?:\/|~(?:\/|$))/.test(value), 'нужен полный путь к папке')
const clock = rule(value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value), 'нужно время вида 09:00')
const when: Check = (value, path) => {
  shape({}, { every: between(SOURCE_RANGE.every), at: list(clock), from: clock, to: clock, days: list(between([1, 7])) })(value, path)
  if (value.every !== undefined && value.at?.length) reject(path, 'нужно что-то одно: every или at')
  if (value.from !== undefined && value.from === value.to) reject(path, 'начало и конец совпадают')
}
const sourceFields = shape({ type: oneOf('schedule', 'jira', 'watch'), name: text, crew: text, when }, {
  enabled: flag, perDay: between(SOURCE_RANGE.perDay), after: oneOf('folder', 'branch'), task: text, tracker: text, project: text, label: text, filter: text,
  who: oneOf('lead', 'builder', 'reviewer'), start: oneOf('now', 'ask'), accept: oneOf('owner', 'auto'), assignee: text,
})
const source: Check = (value, path) => {
  sourceFields(value, path)
  const field = value.type === 'jira' ? 'tracker' : 'task'
  text(value[field], `${path}.${field}`)
}
const config = shape({}, {
  port, defaultChain: text, defaultTeam: text, maxParallel: count, maxLegs: count, idleMinutes: positive, keepDays: between(RANGE.keepDays),
  providers: map(provider), agents: map(agent), chains: map(list(text)), teams: map(list(text)),
  projects: map(shape({}, { team: text, allow: list(text), check: text, exclude: selectors, autoTakeover: flag, work: flag, tell: flag })),
  crews: map(shape({ name: text, project: folder }, { duty: text, check: text, copy: oneOf('folder', 'branch'), prepare: text, exclude: selectors, tools: list(text), skills: list(text), limits, roles: crewRoles, advice: shape({}, { lead: advice, builder: advice, reviewer: advice }), rules: rulesCheck, knowledge: knowledgeCheck })),
  sources: map(source), sourcesPaused: flag,
  skills: map(shape({ mark: oneOf('plain', 'work', 'own') }, {})),
  roles, limits, ratings: flag, reserve: between(RANGE.reserve), groups: map(selectors), exclude: selectors,
  notify: shape({ command: argv }, {}),
  hub: shape({ url, token: secret }, {}),
  trackers: map(shape({ type: oneOf('jira'), url: rule(isTrackerUrl, 'нужен адрес https:// без имени, пароля и вопросительного знака'), token: secret }, { name: text })),
})

function build(raw: unknown): Config {
  config(raw, '')
  const { projects = {}, crews = {}, ...rest } = raw as Raw
  return {
    port: 4141, providers: {}, chains: {}, agents: {}, teams: {}, roles: {}, groups: {}, exclude: [], sources: {},
    defaultChain: 'best', defaultTeam: 'default', maxParallel: 3, maxLegs: 40, idleMinutes: 15, keepDays: USUAL_KEEP_DAYS,
    ...rest,
    projects: Object.fromEntries(Object.entries<ProjectConfig>(projects).map(([path, settings]) => [resolve(expandHome(path)), settings])),
    crews: Object.fromEntries(Object.entries<CrewConfig>(crews).map(([id, crew]) => [id, {
      ...crew, project: resolve(expandHome(crew.project)),
      ...(crew.rules !== undefined && { rules: crew.rules.map(rule => rule.replace(/\s+/g, ' ').trim()) }),
      ...(crew.knowledge !== undefined && {
        knowledge: crew.knowledge.map(({ name, where, when }) => ({ name: name.trim(), where: where.trim(), ...(when !== undefined && { when: when.trim() }) })),
      }),
    }])),
  }
}

// ---------- file ----------

function readRaw(file: string): { text?: string, raw: any } {
  if (!existsSync(file)) return { raw: {} }
  const text = readFileSync(file, 'utf8')
  return { text, raw: parseJsonc(text) }
}

export function loadConfig(): Config {
  return build(readRaw(paths().config).raw)
}

function writePrivate(file: string, text: string): void {
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  renameSync(temp, file)
}

const goodCopy = (file: string) => `${file}.good`

function loadAndKeep(file: string): Config {
  const { text, raw } = readRaw(file)
  const loaded = build(raw)
  try {
    const good = goodCopy(file)
    if (text !== undefined && !(existsSync(good) && readFileSync(good, 'utf8') === text)) writePrivate(good, text)
  } catch (error) {
    console.error(`cannot keep a copy of the config: ${(error as Error).message}`)
  }
  return loaded
}

// A process that starts with a broken file works by the last version that was fine.
function lastGood(file: string): Config {
  try {
    return build(readRaw(goodCopy(file)).raw)
  } catch {
    return build({})
  }
}

let cache: { stamp: string, config: Config, error?: string } | undefined
let onLoad: ((config: Config) => void) | undefined

// The listener sees every new config before anybody works with it.
export function watchConfig(listener: (config: Config) => void): void {
  listener(getConfig())
  onLoad = listener
}

export function getConfig(): Config {
  const file = paths().config
  const stat = statSync(file, { throwIfNoEntry: false })
  const stamp = `${file}:${stat?.mtimeMs}:${stat?.size}:${stat?.ino}`
  if (cache?.stamp === stamp) return cache.config
  try {
    cache = { stamp, config: loadAndKeep(file) }
  } catch (error) {
    const previous = cache?.stamp.startsWith(`${file}:`) ? cache.config : lastGood(file)
    cache = { stamp, config: previous, error: `${file}: ${(error as Error).message}` }
  }
  onLoad?.(cache.config)
  return cache.config
}

export function configError(): string | undefined {
  getConfig()
  return cache?.error
}

export function updateConfig(fn: (raw: any) => void): Config {
  const link = paths().config
  const file = existsSync(link) ? realpathSync(link) : link
  const { text, raw } = readRaw(file)
  fn(raw)
  const next = build(raw)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const backup = `${link}.bak`
  // Our own plain-JSON output must not overwrite the last version with the owner's comments.
  if (text !== undefined && (!existsSync(backup) || !isPlainJson(text))) {
    copyFileSync(file, backup)
    chmodSync(backup, 0o600)
  }
  writePrivate(file, JSON.stringify(raw, null, 2) + '\n')
  return next
}

function isPlainJson(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

// ---------- lookups ----------

export const own = <T>(record: Record<string, T>, key: string): T | undefined => Object.hasOwn(record, key) ? record[key] : undefined

// Symlinks and letter case must not let a project slip past its `allow` list.
// A Mac shows the same files once more under this folder, and realpath leaves it as it is.
export const TWIN = '/System/Volumes/Data'

export function realPath(path: string): string {
  try {
    path = realpathSync.native(path)
  } catch { /* it is not there */ }
  if (path !== TWIN && !path.startsWith(`${TWIN}/`)) return path
  const usual = path.slice(TWIN.length) || '/'
  return existsSync(`/${usual.split('/')[1]}`) ? usual : path
}

// The settings of the folder and of those around it, the outermost first.
export function projectsAt(config: Config, dir: string): (ProjectConfig & { path: string, real: string })[] {
  const target = realPath(resolve(expandHome(dir))) + sep
  return Object.keys(config.projects)
    .map(path => ({ ...config.projects[path], path, real: realPath(path) }))
    .filter(({ real }) => target.startsWith(real.endsWith(sep) ? real : real + sep))
    .sort((a, b) => a.real.length - b.real.length)
}

// A nested project changes only what it sets itself: the parent's `allow` list keeps working in it until it names its own.
// Bans only add up: no folder can lift the ban of its parent.
export function projectFor(config: Config, dir: string): ProjectConfig & { path?: string } {
  const matching = projectsAt(config, dir).map(({ real, ...settings }) => settings)
  const exclude = [...new Set(matching.flatMap(({ exclude = [] }) => exclude))]
  return Object.assign({}, ...matching, exclude.length && { exclude })
}

function inProvider(config: Config, provider: string, name: string): Candidate | undefined {
  const settings = own(config.providers, provider)
  if (!settings) return undefined
  const key = own(settings.models, name) ? name : Object.keys(settings.models).find(key => settings.models[key].id === name)
  return key === undefined ? undefined : { provider, model: key, config: settings, spec: settings.models[key] }
}

function byReference(config: Config, reference: string): Candidate | undefined {
  const slash = reference.indexOf('/')
  return slash < 0 ? undefined : inProvider(config, reference.slice(0, slash), reference.slice(slash + 1))
}

// Without a policy only the common bans apply. `alone`: only what the name itself means, without the common queue behind it.
export function candidates(config: Config, model: string, policy: Policy = policyOf(config), alone = false): Candidate[] {
  const chain = (name: string) => (own(config.chains, name) ?? []).map(reference => byReference(config, reference))
  let found: (Candidate | undefined)[]
  if (own(config.chains, model)) {
    found = chain(model)
  } else {
    const direct = byReference(config, model)
    found = direct ? [direct] : Object.keys(config.providers).map(provider => inProvider(config, provider, model))
    if (!alone && found.some(Boolean)) found.push(...chain(config.defaultChain))
  }
  const seen = new Set<string>()
  return found.filter((candidate): candidate is Candidate => {
    if (!candidate || candidate.config.enabled === false || !modelAllowed(policy, candidate.provider, candidate.model, candidate.spec)) return false
    const id = `${candidate.provider}/${candidate.model}`
    return !seen.has(id) && !!seen.add(id)
  })
}

// Node's fetch gives up after five silent minutes.
const MAX_WAIT_SECONDS = 300

const usesGateway = (agent?: AgentConfig) => !!agent && gatewayModel(agent) !== undefined

export function configWarnings(config: Config): string[] {
  const warnings: string[] = []
  for (const [id, provider] of Object.entries(config.providers)) {
    for (const field of ['firstByteSeconds', 'idleSeconds'] as const) {
      if (provider[field]! > MAX_WAIT_SECONDS) warnings.push(`providers.${id}.${field}: дольше ${MAX_WAIT_SECONDS} секунд ждать нельзя, запрос оборвётся раньше`)
    }
  }
  for (const [name, items] of Object.entries(config.chains)) {
    for (const item of items) if (!byReference(config, item)) warnings.push(`chains.${name}: нет модели ${item}, пропускаю`)
  }
  for (const [name, members] of Object.entries(config.teams)) {
    for (const member of members) if (!own(config.agents, member)) warnings.push(`teams.${name}: нет агента ${member}, пропускаю`)
  }
  for (const [path, project] of Object.entries(config.projects)) {
    if (project.team && !own(config.teams, project.team)) warnings.push(`projects.${path}.team: нет команды ${project.team}`)
    const allowsProvider = project.allow?.some(name => own(config.providers, name))
    for (const name of project.allow ?? []) {
      if (!own(config.agents, name) && !own(config.providers, name)) warnings.push(`projects.${path}.allow: нет агента или провайдера ${name}`)
      if (!allowsProvider && usesGateway(own(config.agents, name))) {
        warnings.push(`projects.${path}.allow: агент ${name} берёт модели через baton, а в списке нет ни одного провайдера, поэтому работать он не сможет. Добавьте нужных провайдеров`)
      }
    }
  }
  warnings.push(...crewWarnings(config))
  if (Object.keys(config.providers).length && !own(config.chains, config.defaultChain)) warnings.push(`defaultChain: нет цепочки ${config.defaultChain}`)
  if (Object.keys(config.agents).length && !own(config.teams, config.defaultTeam)) warnings.push(`defaultTeam: нет команды ${config.defaultTeam}`)
  return warnings
}

function crewWarnings(config: Config): string[] {
  const banned: [string, string[] | undefined][] = [
    ['exclude', config.exclude],
    ...Object.entries(config.groups).map(([name, items]): [string, string[]] => [`groups.${name}`, items]),
    ...Object.entries(config.projects).map(([path, { exclude }]): [string, string[] | undefined] => [`projects.${path}.exclude`, exclude]),
    ...Object.entries(config.crews).map(([id, { exclude }]): [string, string[] | undefined] => [`crews.${id}.exclude`, exclude]),
  ]
  const queues = [['roles', config.roles] as const, ...Object.entries(config.crews).map(([id, crew]) => [`crews.${id}.roles`, crew.roles ?? {}] as const)]
  const enabled = Object.keys(config.agents).filter(id => config.agents[id].enabled !== false)
  const nobody = (place?: string) => enabled.length > 0 && !enabled.some(id => agentAllowed(config, policyOf(config, { crew: place }), id))
  const why = (place: string) => policyOf(config, { crew: place }).work?.closed ?? 'запрещены все агенты, работать некому'
  return [
    ...banned.flatMap(([path, items = []]) => items.flatMap(item => {
      const missing = missingTarget(config, item)
      return missing ? [`${path}: ${missing}`] : []
    })),
    ...queues.flatMap(([path, roles]) => Object.entries(roles).flatMap(([role, { agents = [] }]) =>
      agents.filter(id => !aiOf(config, id)).map(id => `${path}.${role}.agents: нет агента ${id}, пропускаю`))),
    ...(nobody() ? ['exclude: запрещены все агенты, работать некому']
      : Object.keys(config.crews).filter(nobody).map(id => `crews.${id}: ${why(id)}`)),
  ]
}

const PLANS: Partial<Record<AgentConfig['type'], string>> = { claude: 'Claude', codex: 'Codex' }

/** An AI is an agent, another model of its subscription ("codex/gpt-6-luna"), or a model behind the gateway ("provider/model").
 *  `base` is the agent that runs it: of those that work through the gateway the first that `policy` lets in. */
export function aiOf(config: Config, id: string, policy?: Policy): { base: string, config: AgentConfig } | undefined {
  const agent = own(config.agents, id)
  if (agent) return { base: id, config: agent }
  const slash = id.indexOf('/')
  const [base, model] = [id.slice(0, slash), id.slice(slash + 1)]
  const plan = own(config.agents, base)
  if (plan?.models?.includes(model)) return { base, config: { ...plan, model, name: `${model} (${PLANS[plan.type] ?? plan.name ?? base})`, account: accountOf(base, plan) } }
  const provider = own(config.providers, base), spec = provider && own(provider.models, model)
  const carriers = spec ? Object.keys(config.agents).filter(id => config.agents[id].enabled !== false && gatewayModel(config.agents[id]) !== undefined) : []
  const carrier = (policy && carriers.find(id => baseAllowed(policy, id, config.agents[id]))) ?? carriers[0]
  return carrier === undefined || !spec ? undefined
    : { base: carrier, config: { ...config.agents[carrier], model: `baton/${id}`, name: `${spec.name ?? model} (${provider!.name ?? base})` } }
}

/** The model as opencode is told it, by the settings or by a flag. */
export const toldModel = ({ model, args = [] }: AgentConfig): string | undefined =>
  model ?? args.map((arg, index) => /^(?:-m|--model)$/.test(args[index - 1]) ? arg : /^(?:-m|--model)=(.+)$/.exec(arg)?.[1]).find(Boolean)

/** The service of opencode whose model the agent takes: openai, github-copilot, claude-agent. */
export const serviceOf = (agent: AgentConfig): string | undefined => agent.type === 'opencode' ? toldModel(agent)?.split('/')[0] : undefined

// opencode spends the same plan as the program itself: it starts Claude Code, and signs in to OpenAI with ChatGPT.
const SAME_WALLET: Record<string, string> = { 'claude-agent': 'claude', openai: 'codex' }

// Agents of one account share its limits. Own commands have nothing in common unless the owner says so.
export function accountOf(id: string, agent: AgentConfig): string {
  if (agent.account) return agent.account
  const service = serviceOf(agent) ?? 'default'
  if (agent.type === 'opencode') return own(SAME_WALLET, service) ?? `opencode:${service}`
  return agent.type === 'command' ? `command:${id}` : agent.type
}

// Two programs with one wallet are still signed in separately.
export const loginOf = (id: string, agent: AgentConfig): string => agent.type === 'opencode' ? `opencode:${serviceOf(agent) ?? 'default'}` : accountOf(id, agent)

/** Health keys that keep the agent from work: itself, its wallet, its sign-in. */
export const healthKeys = (id: string, agent: AgentConfig): string[] => [`agent:${id}`, `account:${accountOf(id, agent)}`, `login:${loginOf(id, agent)}`]
