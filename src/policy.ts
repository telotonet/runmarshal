import { aiOf, candidates, own, projectFor, serviceOf } from './config.ts'
import type { AgentConfig, AgentType, Config, Link, ModelConfig, ProviderConfig, Task } from './types.ts'
import { accessOf } from './work.ts'
import type { Access } from './work.ts'

// What may not be used and where. See "Исключения" in docs/FACTORY.md.

export interface Policy {
  allow?: string[]    // only these agents and providers
  exclude: string[]   // selectors as they were written
  rules: string[]     // the same with the groups opened
  work?: Pick<Access, 'closed' | 'refused' | 'tell'> // a work project takes part
}

export const SELECTOR = /^(?:agent|provider|model|group):\S.*$|^type:(?:claude|codex|opencode|command)$/

const FREE: Policy = { exclude: [], rules: [] }

const split = (selector: string): [kind: string, value: string] => {
  const colon = selector.indexOf(':')
  return colon < 0 ? ['', selector] : [selector.slice(0, colon), selector.slice(colon + 1)]
}
const unique = (items: string[]): string[] => [...new Set(items)]
const lower = (text: string): string => text.toLowerCase().replaceAll('ё', 'е').trim().replace(/\s+/g, ' ')

// ---------- groups ----------

interface Group {
  title: string
  words: RegExp                        // how the owner may call it
  open(config: Config): string[]
}

const agentsWhere = (config: Config, test: (agent: AgentConfig) => boolean): string[] =>
  Object.keys(config.agents).filter(id => test(config.agents[id])).map(id => `agent:${id}`)
const runs = (agent: AgentConfig, program: RegExp): boolean => agent.type === 'command' && words(agent, () => false).some(word => program.test(word))

const GROUPS: Record<string, Group> = {
  subscriptions: {
    title: 'подписки',
    words: /^(?:подписк[а-я]*|подписоч[а-я]*|subscriptions?)$/,
    open: config => ['type:claude', 'type:codex',
      ...agentsWhere(config, agent => (agent.type === 'opencode' && gatewayModel(agent) === undefined) || runs(agent, /(?:^|\/)(?:claude|codex)\b/))],
  },
  claude: {
    title: 'Claude',
    words: /^(?:anthropic|(?:клод|клауд|антропик)[а-я]{0,3})$/,
    open: config => ['type:claude', 'model:*claude*', 'model:*anthropic*',
      ...Object.entries(config.providers)
        .filter(([id, { name, baseUrl }]) => /claude|anthropic/i.test(`${id} ${name} ${new URL(baseUrl).hostname}`))
        .map(([id]) => `provider:${id}`)],
  },
  codex: {
    title: 'Codex',
    words: /^(?:chatgpt|чатгпт|кодекс[а-я]{0,3})$/,
    // opencode signs in to "openai" with the same ChatGPT subscription.
    open: config => ['type:codex', 'model:*codex*', ...agentsWhere(config, agent => serviceOf(agent) === 'openai')],
  },
  uncensored: {
    title: 'модели без цензуры',
    words: /^(?:(?:расценз|нецензур|безценз|бесценз|аблит)[а-я]*|без ценз[а-я]*|abliterated|derestricted)$/,
    open: () => ['*abliterated*', '*uncensored*', '*derestricted*', '*heretic*', '*dolphin*'].map(pattern => `model:${pattern}`),
  },
}

const ownGroup = (config: Config, name: string): string | undefined => Object.keys(config.groups).find(key => lower(key) === lower(name))
const knownGroup = (config: Config, name: string): boolean => !!own(GROUPS, lower(name)) || ownGroup(config, name) !== undefined

function openGroups(config: Config, selectors: string[], seen = new Set<string>()): string[] {
  return selectors.flatMap(selector => {
    const [kind, value] = split(selector)
    if (kind !== 'group' || !knownGroup(config, value)) return [selector]
    const name = lower(value)
    if (seen.has(name)) return []
    seen.add(name)
    const key = ownGroup(config, name)
    return [...own(GROUPS, name)?.open(config) ?? [], ...openGroups(config, key === undefined ? [] : config.groups[key], seen)]
  })
}

// ---------- the policy ----------

export interface Place {
  project?: string
  crew?: string                                       // id
  task?: Pick<Task, 'project' | 'crew' | 'exclude' | 'tracker'>
  tracker?: string                                    // the Jira of a company, see `Task.tracker`
  linked?: string[]                                   // ids of the crews whose results are passed here
}

// Without a place it is the common ban, which works everywhere.
export function policyOf(config: Config, { project, crew, task, tracker = task?.tracker, linked = [] }: Place = {}): Policy {
  const crews = unique([crew, task?.crew, ...linked].filter(id => id !== undefined)).flatMap(id => own(config.crews, id) ?? [])
  const folders = unique([project, task?.project, ...crews.map(item => item.project)].filter(path => path !== undefined))
  const projects = folders.map(path => projectFor(config, path))
  // The projects linked with it give their results to the ticket, and not the other way round.
  const here = [project, task?.project, ...[crew, task?.crew].map(id => id === undefined ? undefined : own(config.crews, id)?.project)]
  const works = folders.map(path => accessOf(config, path, here.includes(path) ? tracker : undefined))
  const work = works.filter(access => access !== undefined)
  const { closed, refused } = work.find(access => access.refused) ?? work.find(access => access.closed) ?? {}
  // Until the owner names the services himself, nobody may see a work project.
  const allows = projects.map((settings, index) => (works[index] ?? settings).allow).filter(allow => allow !== undefined)
  const exclude = unique([config.exclude, ...projects.map(item => item.exclude ?? []), ...crews.map(item => item.exclude ?? []), task?.exclude ?? []].flat())
  return {
    ...(allows.length && { allow: allows.reduce((a, b) => a.filter(name => b.includes(name))) }),
    exclude,
    rules: unique(openGroups(config, exclude)),
    ...(work.length && { work: { ...(closed && { closed }), ...(refused && { refused }), tell: work.every(({ tell }) => tell) } }),
  }
}

/** Whose bans work for a task besides those of its own crew: of the linked crews. The common lead reads the projects of the whole goal, so for him those of all its crews. */
export function alsoOf(store: { linkedTo(crew: string): Link[], getTask(id: string): Task | undefined }, { crew, crews, parent, step }: Pick<Partial<Task>, 'crew' | 'crews' | 'parent' | 'step'>): string[] {
  const all = crews ?? (parent !== undefined && (step === 'agree' || step === 'joint') ? store.getTask(parent)?.crews : undefined)
  return all?.flatMap(id => [id, ...store.linkedTo(id).map(link => link.from)]) ?? (crew === undefined ? [] : store.linkedTo(crew).map(link => link.from))
}

/** Of such a task only its number, state and time may leave this Mac. */
export const untold = (policy: Policy, task?: Pick<Task, 'work'>): boolean => policy.work ? !policy.work.tell : task?.work === true

// ---------- checks ----------

interface Target { agent?: string, type?: AgentType, provider?: string, models: string[] }

function matches(pattern: string, names: string[]): boolean {
  const glob = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`, 'is')
  return names.some(name => glob.test(name))
}

function hits(rule: string, target: Target): boolean {
  const [kind, value] = split(rule)
  const same = (name: string | undefined) => name?.toLowerCase() === value.toLowerCase()
  switch (kind) {
    case 'agent': return same(target.agent)
    case 'type': return same(target.type)
    case 'provider': return same(target.provider)
    case 'model': return matches(value, target.models)
    default: return true // the group is gone, and nobody knows whom it forbade
  }
}

const modelNames = (model: string, spec: ModelConfig): string[] => [model, spec.id, spec.name ?? model]

export function modelAllowed(policy: Policy, provider: string, model: string, spec: ModelConfig): boolean {
  if (policy.allow && !policy.allow.includes(provider)) return false
  const names = modelNames(model, spec)
  // "provider/model" is compared only with a pattern of the same form: *ai* must not forbid everything from "xai".
  return !policy.rules.some(rule => hits(rule, { provider, models: rule.includes('/') ? [...names, `${provider}/${model}`] : names }))
}

export const gatewayModel = (agent: AgentConfig): string | undefined =>
  agent.type === 'opencode' && agent.model?.startsWith('baton/') ? agent.model.slice('baton/'.length) : undefined

// Of a path only the last part counts: a script in a folder named "claude" does not run Claude.
const words = (agent: AgentConfig, env: (name: string) => boolean): string[] =>
  [...agent.args ?? [], ...agent.command ?? [], ...Object.entries(agent.env ?? {}).filter(([name]) => env(name)).map(([, value]) => value)]
    .flatMap(part => part.split(/[\s="']+/)).filter(Boolean).map(word => /^[/~.]/.test(word) ? word.slice(word.lastIndexOf('/') + 1) : word)

// The model may also come from a flag, a variable or the command itself.
function agentModels(agent: AgentConfig): string[] {
  const { type, model } = agent
  const named = model && gatewayModel(agent) === undefined ? [model, model.slice(model.indexOf('/') + 1)] : []
  // "claude-agent/opus" and the models of OpenAI do not always say whose they are.
  const service = serviceOf(agent)
  const family = type === 'claude' || service === 'claude-agent' ? 'claude' : service === 'openai' ? 'gpt' : undefined
  return [...named, ...(family ? [`${family}-${model?.slice(model.indexOf('/') + 1) ?? ''}`] : []), ...words(agent, name => name.includes('MODEL'))]
}

// An agent without a model takes the default of its program, and baton does not know it.
// With "auto" the service picks one itself, which is no better.
const unnamed = ({ model }: AgentConfig): boolean => !model || model.endsWith('/auto')
const DEFAULTS: Record<AgentType, RegExp> = { claude: /claude|opus|sonnet|haiku|fable/i, codex: /gpt|codex/i, opencode: /./, command: /$^/ }

function agentHit(rule: string, id: string, agent: AgentConfig): boolean {
  // A flag of opencode may name the model as well, and the provider with it.
  const providers = agent.type === 'opencode' ? [agent.model, ...agent.args ?? []].map(text => text?.replace(/^.*=/, '').split('/')[0]) : [undefined]
  return providers.some(provider => hits(rule, { agent: id, type: agent.type, provider, models: agentModels(agent) }))
    || (unnamed(agent) && rule.startsWith('model:') && DEFAULTS[agent.type].test(split(rule)[1]))
}

// Only opencode tells the gateway which task it works on. The others get everything the common ban lets through,
// so in a work project all of it has to be allowed.
const unnamedInGateway = (config: Config, agent: AgentConfig): boolean => agent.type !== 'opencode'
  && words(agent, () => true).some(word => word === 'baton' || word.endsWith('/baton') || word.includes(`:${config.port}`))

export const viaGateway = (config: Config, agent: AgentConfig): boolean => gatewayModel(agent) !== undefined || unnamedInGateway(config, agent)

const modelsOf = (config: Config): { provider: string, model: string, config: ProviderConfig, spec: ModelConfig }[] =>
  Object.entries(config.providers).filter(([, { enabled }]) => enabled !== false)
    .flatMap(([provider, settings]) => Object.entries(settings.models).map(([model, spec]) => ({ provider, model, config: settings, spec })))

export const baseAllowed = (policy: Policy, id: string, agent: AgentConfig): boolean =>
  (!policy.allow || policy.allow.includes(id)) && !policy.rules.some(rule => agentHit(rule, id, agent))

export function agentAllowed(config: Config, policy: Policy, id: string): boolean {
  const ai = aiOf(config, id, policy)
  if (!ai || !baseAllowed(policy, ai.base, ai.config)) return false
  const { base, config: agent } = ai
  const model = gatewayModel(agent)
  // Chosen by its name, and not the ones that would replace it.
  if (model !== undefined && base !== id) return candidates(config, model, policy).some(({ provider, model }) => `${provider}/${model}` === id)
  if (model !== undefined) return !modelForbidden(config, policy, model)
  if (!unnamedInGateway(config, agent)) return true
  const common = policyOf(config)
  const here = policy.work ? policy : { ...policy, allow: undefined }
  return modelsOf(config).every(({ provider, model, spec }) => !modelAllowed(common, provider, model, spec) || modelAllowed(here, provider, model, spec))
}

// True when the model or chain exists, but the policy leaves nobody of it.
export function modelForbidden(config: Config, policy: Policy, model: string): boolean {
  return !candidates(config, model, policy).length && candidates(config, model, FREE).length > 0
}

// What is wrong with a selector somebody wrote by hand.
export function missingTarget(config: Config, selector: string): string | undefined {
  const [kind, value] = split(selector)
  if (kind === 'agent' && !find(config.agents, value)) return `нет агента ${value}`
  if (kind === 'provider' && !find(config.providers, value)) return `нет провайдера ${value}`
  if (kind === 'group' && !knownGroup(config, value)) return `нет группы ${value}, поэтому запрещено всё`
}

// ---------- plain words ----------

const TYPES: Record<AgentType, string> = { claude: 'агенты Claude', codex: 'агенты Codex', opencode: 'агенты OpenCode', command: 'свои команды' }

const modelTitle = ({ provider, model, config, spec }: ReturnType<typeof modelsOf>[number]): string => `${config.name ?? provider} · ${spec.name ?? model}`

export function plainName(config: Config, selector: string): string {
  const [kind, value] = split(selector)
  switch (kind) {
    case 'agent': return own(config.agents, value)?.name ?? value
    case 'provider': return own(config.providers, value)?.name ?? value
    case 'type': return TYPES[value as AgentType]
    case 'model': {
      const one = modelsOf(config).find(({ provider, model }) => `${provider}/${model}` === value)
      return one ? modelTitle(one) : `модели ${value.replaceAll('*', ' ').trim() || 'все'}`
    }
    default: return own(GROUPS, lower(value))?.title ?? value
  }
}

const SHOWN = 8
const listed = (names: string[], shown = SHOWN): string => names.length > shown ? `${names.slice(0, shown).join(', ')} и ещё ${names.length - shown}` : names.join(', ')

export function describe(config: Config, policy: Policy): string {
  const bans = policy.exclude.length ? `Запрещено: ${policy.exclude.map(selector => plainName(config, selector)).join(', ')}.` : 'Запретов нет.'
  if (policy.work?.closed) return `${policy.work.closed}.\n${bans}`
  const agents = Object.keys(config.agents).filter(id => config.agents[id].enabled !== false)
  const models = modelsOf(config)
  const canWork = (id: string) => agentAllowed(config, policy, id)
  const canAnswer = ({ provider, model, spec }: typeof models[number]) => modelAllowed(policy, provider, model, spec)
  const people = (ids: string[]) => listed(ids.map(id => config.agents[id].name ?? id))
  const titles = (items: typeof models) => listed(items.map(modelTitle))
  const line = (title: string, agents: string, models: string) => agents || models
    ? [`${title}: ${[agents && `агенты ${agents}`, models && `модели ${models}`].filter(Boolean).join('; ')}.`] : []

  const left = agents.filter(canWork)
  const idle = policy.exclude.filter(selector => {
    const rules = openGroups(config, [selector])
    return !agents.some(id => rules.some(rule => agentHit(rule, id, config.agents[id])))
      && models.every(({ provider, model, spec }) => modelAllowed({ exclude: [], rules }, provider, model, spec))
  })
  return [
    bans,
    ...(policy.allow ? [`Разрешены только: ${policy.allow.map(name => plainName(config, own(config.agents, name) ? `agent:${name}` : `provider:${name}`)).join(', ') || 'никто'}.`] : []),
    ...line('Не участвуют', people(agents.filter(id => !canWork(id))), titles(models.filter(item => !canAnswer(item)))),
    ...line('Остались', people(left), titles(models.filter(canAnswer))),
    ...(left.length ? [] : ['Работать некому: не осталось ни одного агента.']),
    ...(idle.length ? [`Сейчас таких нет, но запрет запомнен: ${idle.map(selector => plainName(config, selector)).join(', ')}.`] : []),
  ].join('\n')
}

/** What a link forbids `to` because of `from`, in one sentence; empty when nothing. */
export function linkedBans(config: Config, from: string, to: string): string {
  const [alone, linked] = [policyOf(config, { crew: to }), policyOf(config, { crew: to, linked: [from] })]
  const added = linked.exclude.filter(selector => !alone.exclude.includes(selector)).map(selector => plainName(config, selector))
  const [source, target] = [config.crews[from].name, config.crews[to].name]
  return [
    added.length && `Теперь и в «${target}» нельзя: ${listed(added, 3)}.`,
    // The same length means the same list: a link can only shorten it.
    linked.allow && linked.allow.length !== alone.allow?.length && `Теперь в «${target}» могут работать только те, кому можно в «${source}».`,
  ].filter(Boolean).join(' ')
}

type Teller = Pick<Task, 'tracker' | 'work'>
/** May whoever is under `ours` know what is said under `theirs`. `from`, `to`: of a task, and then a ticket and a closed project say nothing. */
export const covers = (theirs: Policy, ours: Policy, from?: Teller, to?: Teller): boolean =>
  !(from && (from.tracker || theirs.work?.closed || ours.work?.closed)) && theirs.exclude.every(selector => ours.exclude.includes(selector)) && (!untold(theirs, from) || untold(ours, to))
  && (!theirs.allow || (ours.allow !== undefined && ours.allow.every(name => theirs.allow!.includes(name))))

/** The links that work now. One that baton has made itself sleeps while `from` has a ban or a secret that `to` has not: nobody asked for it, so it may neither show anything to a banned AI nor take an AI away from a crew. */
export function livingLinks(config: Config, store: { links(): Link[], linkedTo(crew: string): Link[] }): Link[] {
  const known = new Map<string, Policy>()
  const of = (crew: string) => {
    if (!known.has(crew)) known.set(crew, policyOf(config, { crew, linked: store.linkedTo(crew).map(({ from }) => from) }))
    return known.get(crew)!
  }
  return store.links().filter(({ from, to, auto }) => {
    if (!own(config.crews, from) || !own(config.crews, to)) return false
    if (!auto) return true
    return covers(of(from), of(to))
  })
}

// ---------- from words to selectors ----------

const FILLER = /(?<=^| )(?:все|всех|модел[а-я]*|агент[а-я]*|провайдер[а-я]*|сервис[а-я]*|models?|agents?|providers?|исключ[а-я]*|убери|убрать|кроме|без(?! ценз))(?= |$)/g

// `current` is the list being edited: a ban on something that is already gone can still be named to lift it.
export function resolveSelectors(config: Config, words: string | string[], current: string[] = []): string[] {
  return unique([words].flat().flatMap(text => current.includes(text.trim()) ? [text.trim()]
    : text.split(/[,;\n]|\s(?:и|and)\s/i).map(part => part.trim()).filter(Boolean).flatMap(part => resolveOne(config, part))))
}

function resolveOne(config: Config, text: string): string[] {
  const [kind, value] = split(text)
  if (/^(?:agent|type|provider|model|group)$/i.test(kind) && value.trim()) {
    const found = byKind(config, kind.toLowerCase(), value.trim())
    return found ? [found] : unknown(config, value.trim())
  }
  const phrase = lower(text)
  const short = lower(phrase.replace(FILLER, ''))
  // "codex подписочные" is Codex: the second word only says what the owner thinks of it.
  const parts = short.split(' ')
  const main = parts.filter(part => !GROUPS.subscriptions.words.test(part)).join(' ')
  for (const name of unique([phrase, short, main]).filter(Boolean)) {
    const found = byName(config, name)
    if (found.length) return found
  }
  const pattern = `*${(main || short).split(' ').join('*')}*`
  const exists = main && (modelsOf(config).some(({ model, spec }) => matches(pattern, modelNames(model, spec)))
    || Object.values(config.agents).some(agent => gatewayModel(agent) === undefined && (matches(pattern, agentModels(agent))
      || (!agent.model && agent.type !== 'opencode' && DEFAULTS[agent.type].test(main)))))
  return exists ? [`model:${pattern}`] : unknown(config, text)
}

const find = (record: Record<string, { name?: string }>, name: string): string | undefined =>
  Object.keys(record).find(id => id === name) ?? Object.keys(record).find(id => lower(id) === lower(name))
  ?? Object.keys(record).find(id => lower(record[id].name ?? '') === lower(name))

function byKind(config: Config, kind: string, value: string): string | undefined {
  if (kind === 'model') return `model:${value}`
  if (kind === 'type') return Object.hasOwn(TYPES, value.toLowerCase()) ? `type:${value.toLowerCase()}` : undefined
  if (kind === 'group') return knownGroup(config, value) ? `group:${ownGroup(config, value) ?? lower(value)}` : undefined
  const id = find(kind === 'agent' ? config.agents : config.providers, value)
  return id && `${kind}:${id}`
}

function byName(config: Config, name: string): string[] {
  const group = byKind(config, 'group', name)
  if (group) return [group]
  // An agent and a provider with one name are both meant.
  const same = [byKind(config, 'agent', name), byKind(config, 'provider', name)].filter(found => found !== undefined)
  if (same.length) return same
  const type = byKind(config, 'type', name) ?? (name === 'свои команды' ? 'type:command' : undefined)
  if (type) return [type]
  return Object.keys(GROUPS).filter(id => GROUPS[id].words.test(name)).map(id => `group:${id}`)
}

function unknown(config: Config, text: string): never {
  const named = (record: Record<string, { name?: string }>) => Object.entries(record).map(([id, { name }]) => ({ title: name ?? id, names: [id, name ?? id] }))
  const everything = [
    ...Object.entries(GROUPS).map(([id, { title }]) => ({ title, names: [id, title] })),
    ...Object.keys(config.groups).map(id => ({ title: id, names: [id] })),
    ...named(config.agents), ...named(config.providers),
    ...modelsOf(config).map(({ model, spec }) => ({ title: spec.name ?? model, names: [model, spec.name ?? model] })),
  ]
  const target = lower(text)
  const far = ({ names }: { names: string[] }) => Math.min(...names.map(lower).map(name => name.includes(target) || (name.length > 2 && target.includes(name)) ? 0 : distance(name, target)))
  const close = everything.map(item => ({ ...item, far: far(item) })).filter(item => item.far <= Math.min(target.length - 2, Math.max(2, target.length / 3))).sort((a, b) => a.far - b.far)
  const options = unique((close.length ? close : everything).map(({ title }) => title))
  throw new Error(`Не нахожу «${text}». ${close.length ? 'Похожее' : 'Можно исключить'}: ${listed(options)}`)
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (const [i, char] of [...a].entries()) {
    const next = [i + 1]
    for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (char === b[j] ? 0 : 1)))
    row = next
  }
  return row[b.length]
}
