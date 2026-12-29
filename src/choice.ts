import { chatModels } from './connect.ts'
import { aiOf, own, serviceOf } from './config.ts'
import { SMALLEST_CONTEXT, USUAL_RESERVE } from './limits.ts'
import { agentAllowed, gatewayModel } from './policy.ts'
import type { Policy } from './policy.ts'
import { isVariant, knownAs } from './ratings.ts'
import type { Rating, Ratings } from './ratings.ts'
import type { AgentConfig, AllLimits, Candidate, Config, Leg, Level, LimitWindow, Task, Usage } from './types.ts'

// Which AI suits which work: strong enough and not dearer than it has to be. See "Подбор ИИ" in docs/FACTORY.md.

export type Work = Level | 'plan' | 'review'
export type Knob = Exclude<AllLimits['choice'], 'off'>

/** `need`: the share of the best mark at hand that is enough. `extra`: dollars that may be added to the lowest price for a better mark. */
const RULES: Record<Knob, { need: Record<Work, number>, extra: Record<Work, number> }> = {
  save: { need: { easy: 0.5, normal: 0.7, hard: 0.9, plan: 0.8, review: 0.7 }, extra: { easy: 0, normal: 0.02, hard: 0.1, plan: 0.02, review: 0.02 } },
  wise: { need: { easy: 0.6, normal: 0.8, hard: 0.92, plan: 0.92, review: 0.85 }, extra: { easy: 0, normal: 0.05, hard: 0.5, plan: 0.1, review: 0.1 } },
  best: { need: { easy: 0.8, normal: 0.95, hard: 1, plan: 1, review: 0.95 }, extra: { easy: 0.1, normal: 1, hard: 10, plan: 1, review: 1 } },
}
// Millions of tokens. An assumption that only serves to compare: most of the input comes from the cache.
const SIZE: Record<Work, { input: number, output: number }> = {
  easy: { input: 0.3, output: 0.005 }, normal: { input: 1.5, output: 0.025 }, hard: { input: 5, output: 0.08 }, plan: { input: 0.6, output: 0.008 }, review: { input: 0.8, output: 0.01 },
}
const FROM_CACHE = 0.8
// While half of a subscription is left it is nearly free, and at the end it costs as much as the API.
const PLAN_SHARE = 0.05

export interface Price { in: number, out: number, cached: number, about?: true } // about: not the price of this very service
export interface Offer {
  ai: string
  name: string
  model: string            // knownAs()
  code?: number            // the mark for code, unset: nobody knows
  general?: number
  price?: Price
  plan?: { left: number }  // a subscription and what is left of it, 0..1
  free?: true              // the owner's config says that it costs nothing
  trains?: true            // its service learns from the requests
  context?: number
  images?: boolean
  until?: number           // busy or broken till then
  record?: Record_
}
interface Record_ { n: number, good: number }

// ---------- what is known about an AI ----------

export const rate = (ratings: Ratings | undefined, model: string): Rating | undefined => ratings && own(ratings.models, knownAs(ratings, model))

/** Which model has worked: the gateway writes "service/key", and the key is a word of the owner. */
export function modelNamed(config: Config, ratings: Ratings | undefined, reference: string): string {
  const name = reference.replace(/^baton\//, ''), slash = name.indexOf('/')
  const spec = own(own(config.providers, name.slice(0, slash))?.models ?? {}, name.slice(slash + 1))
  // A chain of the gateway is not a model.
  return slash < 0 && name !== reference ? reference : knownAs(ratings, spec?.id ?? name)
}

export function priceOf(ratings: Ratings | undefined, model: string, cost?: { input: number, output: number }): Price | undefined {
  const known = rate(ratings, model)
  // How much cheaper the cache is, the service of the owner does not say. Unknown: not cheaper.
  if (cost) return { in: cost.input, out: cost.output, cached: known?.cached && known.in ? cost.input * known.cached / known.in : cost.input }
  return known?.in === undefined || known.out === undefined || isVariant(model) ? undefined : { in: known.in, out: known.out, cached: known.cached ?? known.in, about: true }
}

const total = (price: Price, input: number, cached: number, output: number) => (input - cached) * price.in + cached * price.cached + output * price.out

/** What a request behind the gateway has cost. */
export function spent(ratings: Ratings | undefined, { model, spec }: Pick<Candidate, 'model' | 'spec'>, { input, output, cached = 0 }: Usage): NonNullable<Leg['cost']> {
  const price = priceOf(ratings, spec.id ?? model, spec.cost)
  return price ? { usd: total(price, input, cached, output) / 1e6, ...(price.about && { about: true as const }) } : { usd: 0, unknown: true }
}

export const addCost = (a: Leg['cost'], b: Leg['cost']): Leg['cost'] =>
  a && b ? { usd: a.usd + b.usd, ...((a.about || b.about) && { about: true as const }), ...((a.unknown || b.unknown) && { unknown: true as const }) } : a ?? b

const PLAN_SERVICES = ['claude-agent', 'openai', 'github-copilot']
/** Paid by a subscription and not by tokens. */
export function isPlan(agent: AgentConfig): boolean {
  if (agent.byKey) return false
  if (Object.keys(agent.env ?? {}).some(name => /API_KEY|AUTH_TOKEN|BASE_URL/.test(name))) return false
  return agent.type === 'claude' || agent.type === 'codex' || PLAN_SERVICES.includes(serviceOf(agent) ?? '')
}

/** The windows that this model spends: Claude counts Opus and Sonnet apart as well. */
export const windowsOf = (windows: LimitWindow[], model = ''): LimitWindow[] =>
  windows.filter(({ name }) => { const only = /^week (opus|sonnet)$/.exec(name)?.[1]; return !only || !/opus|sonnet|haiku/i.test(model) || model.toLowerCase().includes(only) })

export interface Facts {
  ratings?: Ratings
  policy: Policy
  until(ai: string): number | undefined
  windows(ai: string): LimitWindow[]   // that have not been renewed yet
  records?: Map<string, Record_>       // by knownAs()
}

/** Everybody the crew may choose from: the agents of its team, the ticked models of their subscriptions and, if one of them works through the gateway, all its models. */
export function offersOf(config: Config, team: string[], { ratings, policy, until, windows, records }: Facts): Offer[] {
  const gateway = team.some(id => { const agent = own(config.agents, id); return agent && agent.enabled !== false && gatewayModel(agent) !== undefined })
  const plans = team.flatMap(id => {
    const agent = own(config.agents, id)
    return !agent || agent.enabled === false || agent.type === 'command' || !agent.model || gatewayModel(agent) !== undefined ? []
      : [id, ...(agent.models ?? []).filter(model => model !== agent.model).map(model => `${id}/${model}`)]
  })
  const served = !gateway ? [] : Object.entries(config.providers).flatMap(([provider, { models }]) =>
    Object.keys(models).filter(model => models[model].tools !== false && chatModels([models[model].id]).length).map(model => `${provider}/${model}`))
  // What the owner keeps for himself is gone for the crews from the start.
  const share = 1 - (config.reserve ?? USUAL_RESERVE) / 100
  return [...new Set([...plans, ...served])].filter(ai => agentAllowed(config, policy, ai)).flatMap((ai): Offer[] => {
    const { config: agent } = aiOf(config, ai, policy)!
    const reference = gatewayModel(agent)
    const spec = reference === undefined ? undefined : config.providers[ai.slice(0, ai.indexOf('/'))].models[ai.slice(ai.indexOf('/') + 1)]
    const model = spec?.id ?? agent.model!
    const known = rate(ratings, model)
    const context = spec?.context ?? known?.context
    if (context !== undefined && context < SMALLEST_CONTEXT) return []
    return [{
      ai, name: agent.name ?? ai, model: knownAs(ratings, model), code: known?.code, general: known?.general, price: priceOf(ratings, model, spec?.cost),
      ...(isPlan(agent) && { plan: { left: Math.max(0, 1 - Math.max(0, ...windowsOf(windows(ai), agent.model).map(({ used = 0 }) => used)) / share) } }),
      ...(spec?.cost?.input === 0 && spec.cost.output === 0 && { free: true as const }), ...(spec?.trains && { trains: true as const }),
      context, images: spec?.images ?? known?.images, until: until(ai), record: records?.get(knownAs(ratings, model)),
    }]
  })
}

/** The mark with what the crew has seen itself: a few cases move it only a little. A plan is more thinking than code. */
export const markOf = ({ code, general = code, record }: Offer, work?: Work): number | undefined =>
  code === undefined ? undefined : (work === 'plan' ? (code + general!) / 2 : code) + (record ? 20 * (record.good - 0.75 * record.n) / (record.n + 8) : 0)

/** Dollars for a usual work of this kind; of a subscription only a weight to compare with. */
export function costOf({ price, plan }: Offer, work: Work): number {
  if (!price) return plan ? 0 : Infinity
  const { input, output } = SIZE[work]
  return total(price, input, input * FROM_CACHE, output) * (plan ? PLAN_SHARE + (1 - PLAN_SHARE) * Math.max(0, 0.5 - plan.left) / 0.5 : 1)
}

// ---------- the choice ----------

export interface Need {
  work: Work
  level?: Work             // whose mark is needed, when it is not that of the work itself
  images?: boolean
  failed?: string[]        // models that did not manage: whoever comes instead is not weaker
  authors?: string[]       // models that have written what is to be reviewed
  budget?: number          // dollars that are left
}

/** Whoever is good enough, in the order in which they replace each other, and after them the rest. Nobody without a mark is here. */
export function order(offers: Offer[], knob: Knob, { work, level = work, images, failed = [], authors = [], budget = Infinity }: Need): { good: Offer[], rest: Offer[] } {
  const mark = (offer: Offer) => markOf(offer, work)!
  const known = offers.filter(offer => offer.code !== undefined)
  const able = known.filter(offer => offer.until === undefined && (!images || offer.images))
  const fits = (offer: Offer) => offer.plan !== undefined || costOf(offer, work) <= budget
  const beaten = able.filter(({ model }) => failed.includes(model)).map(mark)
  const { need, extra } = RULES[knob]
  const bar = Math.max(need[level] * Math.max(0, ...able.map(mark)), ...beaten)
  let left = able.filter(offer => mark(offer) >= bar && fits(offer) && !failed.includes(offer.model) && !authors.includes(offer.model))
  const good: Offer[] = []
  while (left.length) {
    const least = Math.min(...left.map(offer => costOf(offer, work)))
    const near = left.filter(offer => costOf(offer, work) <= least + extra[level])
    const next = near.reduce((a, b) => mark(b) > mark(a) || (mark(b) === mark(a) && costOf(b, work) < costOf(a, work)) ? b : a)
    good.push(next)
    left = left.filter(offer => offer !== next)
  }
  // Better a weak one than one that is busy, a stranger than the author, and the cheapest when nobody fits.
  const place = (offer: Offer) => [offer.until === undefined ? 0 : 1, able.includes(offer) ? 0 : 1, authors.includes(offer.model) ? 1 : 0, fits(offer) ? 0 : 1, fits(offer) ? -mark(offer) : costOf(offer, work)]
  const rest = known.filter(offer => !good.includes(offer)).map(offer => ({ offer, at: place(offer) }))
    .sort((a, b) => { const i = a.at.findIndex((value, index) => value !== b.at[index]); return i < 0 ? 0 : a.at[i] - b.at[i] }).map(({ offer }) => offer)
  return { good, rest }
}

/** The free ones that go before all others on easy and normal parts: by the mark, then those without a mark by the context. Nobody when an AI has already failed here: then a stronger one is needed, and not one more free. */
export function freeOf(offers: Offer[], { work, level = work, images, failed = [] }: Need): Offer[] {
  if ((work !== 'easy' && work !== 'normal') || level !== work || failed.length) return []
  const mark = (offer: Offer) => markOf(offer, work) ?? -1
  return offers.filter(offer => offer.free && offer.until === undefined && (!images || offer.images) && !isPoor(offer))
    .sort((a, b) => mark(b) - mark(a) || (b.context ?? 0) - (a.context ?? 0))
}
// One failure may be an accident.
const isPoor = ({ record }: Offer) => record !== undefined && record.n >= 2 && record.good * 2 < record.n

// ---------- the work ----------

const LEVELS: Level[] = ['easy', 'normal', 'hard']
const hardest = (steps: Task[]): Level => LEVELS[Math.max(-1, ...steps.map(({ level }) => LEVELS.indexOf(level ?? 'normal')))] ?? 'normal'
const PICTURE = /\.(?:png|jpe?g|webp|gif|heic)\b/i

/** The last word of an agent that has ended twice without saying that its part is ready. */
export const UNCONFIRMED = 'дважды закончил, но не подтвердил, что часть готова'
const RED_CHECKS = 2

/** The AIs that did not manage this step, by the ids of the legs, with the reason in words. The first red check is often a trifle, so it does not count. */
export function failuresIn(step: Task, root: Pick<Task, 'checks' | 'joined'>, legs: Leg[]): Map<string, string> {
  // Right after the parts were joined any of them may be the reason, and whoever has not worked since is not blamed.
  const blamed = (leg = 0) => !step.copy?.end || leg > (root.joined?.leg ?? 0)
  const failed = new Map<string, string>()
  for (const { agent } of legs) {
    const mine = legs.filter(leg => leg.agent === agent)
    if (mine.some(({ failure }) => failure?.message === UNCONFIRMED)) failed.set(agent, 'не довёл часть до конца')
    if ((root.checks ?? []).filter(check => check.step === step.id && check.ok === false && blamed(check.leg) && mine.some(({ id }) => id === check.leg)).length >= RED_CHECKS) failed.set(agent, 'проверка не прошла дважды')
  }
  return failed
}

const isMending = ({ step, prompt, news }: Task): boolean => step === 'fix' && !prompt && !news

/** Somebody has to read and to answer in a few lines, and that many times a day. */
export const LOOK: Need & { why: string } = { work: 'easy', why: 'Только смотрит, поэтому недорогой' }

/** `legsOf`: of a step. Everything comes from the database, so after a restart the answer is the same. */
export function needOf(step: Task, root: Task, steps: Task[], legsOf: (step: Task) => Leg[], modelOf: (leg: Leg) => string): Need & { why?: string } {
  const images = step.images || steps.some(({ images }) => images) || PICTURE.test(root.prompt)
  const before = steps.slice(0, Math.max(0, steps.findIndex(({ id }) => id === step.id)))
  const builds = steps.filter(({ step }) => step === 'build')
  const wrote = before.filter(({ step, news }) => step === 'build' || (step === 'fix' && news !== 'still'))
  const authors = [...new Set(wrote.flatMap(legsOf).map(modelOf))]
  if (step.step === 'plan') return { work: 'plan', images }
  if (step.step === 'look') return LOOK
  // What was hard to make is not easy to judge.
  if (step.step === 'review') return { work: 'review', level: hardest(builds) === 'hard' ? 'hard' : 'review', images, authors }

  const work = step.step === 'fix' ? hardest(builds) : step.level ?? 'normal'
  const failures = failuresIn(step, root, legsOf(step))
  const failed = legsOf(step).filter(({ agent }) => failures.has(agent)).map(modelOf)
  // A fix without words of the owner: the reviewer has found that the authors did not manage.
  const found = isMending(step)
  const raised = failures.size + (found ? before.filter(isMending).length + 1 : 0)
  const last = [...failures].at(-1)?.[1]
  return {
    work, level: LEVELS[Math.min(2, LEVELS.indexOf(work) + raised)], images, failed: [...new Set([...failed, ...(found ? authors : [])])],
    ...((last || found) && { why: last ? `Сменил прежний ИИ: ${last}` : 'Проверяющий нашёл ошибки, поэтому взял другой ИИ, не слабее' }),
  }
}

/** How often the AIs of the crews have managed their parts. */
export function recordsOf(tasks: { root: Task, steps: Task[] }[], legsOf: (step: Task) => Leg[], modelOf: (leg: Leg) => string, refused: (root: Task) => boolean): Map<string, Record_> {
  const records = new Map<string, Record_>()
  const add = (model: string, good: boolean) => {
    const { n, good: before } = records.get(model) ?? { n: 0, good: 0 }
    records.set(model, { n: n + 1, good: before + Number(good) })
  }
  for (const { root, steps } of tasks) {
    const works = steps.filter(({ step }) => step === 'build' || step === 'fix')
    const one = (kinds: Task['step'][]) => new Set(works.filter(({ step }) => kinds.includes(step)).flatMap(legsOf).map(modelOf)).size === 1
    // Nobody knows whose part was wrong when there were several authors. What the reviewer has found is mended by another AI, but it is not his fault.
    const blamed = one(['build']) && works.some(isMending) || one(['build', 'fix']) && refused(root)
    for (const step of works.filter(({ step }) => step === 'build')) {
      const legs = legsOf(step), failures = failuresIn(step, root, legs)
      for (const model of new Set(legs.filter(({ agent }) => failures.has(agent)).map(modelOf))) add(model, false)
      const last = legs.at(-1)
      if (step.state === 'done' && last && !failures.has(last.agent)) add(modelOf(last), !blamed)
    }
  }
  return records
}

export const whyOf = (work: Work, knob: Knob): string => knob === 'save' && own(THRIFTY, work) || WHY[work]
const THRIFTY: Partial<Record<Work, string>> = {
  plan: 'От плана зависит всё остальное: самый недорогой из сильных',
  hard: 'Часть сложная: самый недорогой из сильных',
}
const WHY: Record<Work, string> = {
  plan: 'От плана зависит всё остальное, поэтому из сильных',
  easy: 'Часть простая: самый дешёвый из тех, кто справится',
  normal: 'Часть обычная: недорогой и достаточно сильный',
  hard: 'Часть сложная: из самых сильных',
  review: 'Смотрит свежим взглядом: код писал другой ИИ',
}

/** Why a free one goes first. */
export const whyFree = ({ code, trains }: Offer): string =>
  `Сначала бесплатные: ${code === undefined ? 'оценки за код у этого нет, выбран по длине контекста' : 'выбран по оценке за код'}${trains ? '. Его сервис учится на запросах, вы это разрешили' : ''}`
/** Why it is somebody else, though the free ones go first. */
export const noFree = (offers: Offer[]): string => offers.some(({ free }) => free) ? 'Бесплатные сейчас заняты или не подходят. ' : 'Бесплатных моделей нет. '
