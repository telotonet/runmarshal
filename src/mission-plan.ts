import { getConfig, own } from './config.ts'
import { ChartError } from './charts.ts'
import { modelAllowed, policyOf, type Policy } from './policy.ts'
import { clean } from './secrets.ts'
import type { Deps } from './server.ts'
import type { CrewConfig } from './types.ts'

// A common goal of the owner becomes parts for 1..4 fitting crews and a budget in cents. Read-only: nothing is started here,
// the integrator runs the parts. The model check follows src/director.ts: a free Qwen that no policy of the goal forbids.

export interface MissionInput { goal: string, crews: string[], budget?: number }
export interface MissionPart { crew: string, task: string, budget?: number }
export interface MissionPlan { goal: string, parts: MissionPart[], mode: 'model' | 'local', model?: string }

const MOST = 4 // crews in one plan
const GOAL_LIMIT = 6000
const TASK_LIMIT = 500
const PLAN_MS = 20_000
const cents = (usd: number) => Math.round(usd * 100)

const lower = (text: string) => text.toLowerCase().replaceAll('ё', 'е')
const words = (text: string): string[] => lower(text).split(/[^a-z0-9а-я]+/).filter(word => word.length > 2)

// Endings change, stems do not: "сайт" fits "сайта", "документация" fits "документацию".
function fits(a: string, b: string): boolean {
  if (a === b) return true
  let n = 0
  while (n < a.length && n < b.length && a[n] === b[n]) n++
  return n >= 4 && n >= Math.min(a.length, b.length) - 2
}
const match = (mine: string[], aim: string[]): number => mine.filter(word => aim.some(other => fits(word, other))).length
const about = (crew: CrewConfig): string[] => [...words(crew.name), ...words(crew.duty ?? ''), ...(crew.rules ?? []).flatMap(words)]

interface Choice { id: string, score: number }

function choose(goal: string, ids: string[]): Choice[] {
  const config = getConfig(), aim = words(goal)
  const scored = ids.map((id, index) => ({ id, index, score: match(about(config.crews[id]), aim) }))
  const fit = scored.filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.index - b.index)
  return (fit.length ? fit : scored.sort((a, b) => a.index - b.index)).slice(0, MOST).map(({ id, score }) => ({ id, score }))
}

const pieces = (goal: string): string[] => {
  const parts = goal.split(/[\n;]+|[,—]\s+|\.\s+/).map(part => part.trim()).filter(part => part.length > 3)
  return parts.length ? parts.slice(0, 12) : [goal]
}

// Without a model the goal still gets a shape: sentences are dealt to the crews their words name.
function split(goal: string, chosen: Choice[]): MissionPart[] {
  const config = getConfig()
  const chunks = pieces(goal)
  if (chunks.length === 1) return [{ crew: chosen[0].id, task: goal.slice(0, TASK_LIMIT) }]
  const mine = new Map(chosen.map(({ id }) => [id, about(config.crews[id])]))
  const lines = new Map<string, string[]>()
  for (const chunk of chunks) {
    const aim = words(chunk)
    let crew = chosen[0].id, best = 0
    for (const { id } of chosen) {
      const hit = match(mine.get(id)!, aim)
      if (hit > best) { best = hit; crew = id }
    }
    lines.set(crew, [...(lines.get(crew) ?? []), chunk])
  }
  return chosen.filter(({ id }) => lines.has(id)).map(({ id }) => ({ crew: id, task: lines.get(id)!.join('; ').slice(0, TASK_LIMIT) }))
}

// The owner counts in cents: each share goes down to a cent, the rest lands on the first parts, and the total stays under the budget.
function give(parts: MissionPart[], budget?: number): MissionPart[] {
  if (budget === undefined) return parts.map(({ crew, task }) => ({ crew, task }))
  const left = Math.max(cents(budget) - parts.reduce((sum, part) => sum + cents(part.budget ?? 0), 0), 0)
  const free = parts.filter(part => part.budget === undefined).length
  const rest = Array.from({ length: free }, (_, index) => Math.floor(left / free) + (index < left % free ? 1 : 0))
  let next = 0
  return parts.map(part => part.budget === undefined ? { ...part, budget: rest[next++] / 100 } : part)
}

const merge = (policies: Policy[]): Policy => {
  const allows = policies.map(policy => policy.allow).filter((allow): allow is string[] => allow !== undefined)
  return {
    exclude: [...new Set(policies.flatMap(policy => policy.exclude))],
    rules: [...new Set(policies.flatMap(policy => policy.rules))],
    ...(allows.length && { allow: allows.reduce((a, b) => a.filter(name => b.includes(name))) }),
  }
}

// Of what every chosen crew has free right now: a Qwen of the owner's own provider, which no policy of the goal forbids.
function pickModel(deps: Deps, chosen: string[]): { model: string, policies: Policy[] } | undefined {
  if (!chosen.length) return undefined
  const config = getConfig()
  const policies = chosen.map(crew => policyOf(config, { crew, project: config.crews[crew].project, linked: deps.store.linkedTo(crew).map(({ from }) => from) }))
  const offers = chosen.map(crew => {
    try {
      return deps.runner.ais({ crew, project: config.crews[crew].project }).offers
        .filter(({ ai, now, trains }) => !now && !trains && ai.includes('/') && /qwen/i.test(ai)).map(({ ai }) => ai)
    } catch { return [] }
  })
  for (const ai of offers[0]) {
    if (!offers.every(list => list.includes(ai))) continue // the same model must be free in every crew of the goal
    const provider = ai.slice(0, ai.indexOf('/')), model = ai.slice(ai.indexOf('/') + 1)
    const settings = own(config.providers, provider), spec = settings?.enabled !== false ? settings?.models[model] : undefined
    if (!settings || !spec || spec.trains) continue
    if (!policies.every(policy => modelAllowed(policy, provider, model, spec))) continue // one answer for all the projects at once
    return { model: ai, policies }
  }
}

function check(answer: string, known: Set<string>, budget?: number): MissionPart[] | undefined {
  const text = answer.trim()
  if (!text.startsWith('{') || !text.endsWith('}')) return undefined // only the JSON itself, no words around it
  let data: unknown
  try { data = JSON.parse(text) } catch { return undefined }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const parts = (data as { parts?: unknown }).parts
  if (!Array.isArray(parts) || !parts.length || parts.length > known.size) return undefined
  const taken: MissionPart[] = []
  for (const item of parts) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const part = item as Record<string, unknown>
    if (Object.keys(part).some(key => !['crew', 'task', 'budget'].includes(key))) return undefined
    if (typeof part.crew !== 'string' || !known.has(part.crew) || taken.some(({ crew }) => crew === part.crew)) return undefined
    const task = clean(part.task)
    if (!task || task.length > TASK_LIMIT) return undefined
    let exact: number | undefined
    if (part.budget !== undefined) {
      if (typeof part.budget !== 'number' || !Number.isFinite(part.budget) || part.budget <= 0
        || Math.abs(part.budget * 100 - Math.round(part.budget * 100)) > 1e-6) return undefined
      exact = Math.round(part.budget * 100)
    }
    taken.push({ crew: part.crew, task, ...(exact === undefined ? {} : { budget: exact / 100 }) })
  }
  if (budget === undefined) return taken.map(({ crew, task }) => ({ crew, task }))
  return taken.reduce((sum, part) => sum + cents(part.budget ?? 0.01), 0) > cents(budget) ? undefined : taken
}

async function ask(deps: Deps, model: string, policies: Policy[], chosen: string[], goal: string, budget?: number): Promise<MissionPart[] | undefined> {
  const config = getConfig()
  const team = chosen.map(id => `- ${id}: ${config.crews[id].name}${config.crews[id].duty ? ` — ${config.crews[id].duty}` : ''}`).join('\n')
  const rules = `Разложи общую цель на части для этих команд. Верни только JSON без пояснений: {"parts":[{"crew":"...","task":"..."}]}.`
    + ` В "crew" — только id из списка, каждой команды не больше одной, частей от 1 до ${chosen.length}.`
    + ` В "task" — одна конкретная работа для этой команды простыми словами до 300 знаков, без папок, адресов и секретов.`
    + (budget === undefined ? ' Поле "budget" не пиши.' : ` Укажи у каждой части "budget" — сумму в долларах до центов; все суммы вместе не больше ${budget}.`)
  const merged = merge(policies)
  let answer = '', stop = false
  for await (const event of deps.engine.run({ model, messages: [
    { role: 'system', content: `${rules}\nКоманды:\n${team}` },
    { role: 'user', content: `Цель: ${goal}` },
  ], temperature: 0, maxTokens: 1200 },
    { signal: AbortSignal.timeout(PLAN_MS), policy: () => merged, project: config.crews[chosen[0]].project, only: () => [model] })) {
    if (event.type === 'text') answer += event.text
    if (event.type === 'finish') { stop = event.reason === 'stop'; break }
  }
  return stop ? check(clean(answer), new Set(chosen), budget) : undefined
}

export async function planMission(deps: Deps, input: MissionInput): Promise<MissionPlan> {
  const config = getConfig()
  const goal = clean(input?.goal).slice(0, GOAL_LIMIT)
  if (!goal) throw new ChartError('Опишите цель простыми словами')
  const ids = [...new Set(Array.isArray(input.crews) ? input.crews : [])]
  if (!ids.length || ids.some(id => typeof id !== 'string' || !id)) throw new ChartError('Выберите команды для цели')
  const gone = ids.filter(id => !own(config.crews, id))
  if (gone.length) throw new ChartError(`Такой команды нет: ${gone.join(', ')}`, 404)
  const { budget } = input
  if (budget !== undefined && (typeof budget !== 'number' || !Number.isFinite(budget) || budget < 0 || budget > 1e6)) {
    throw new ChartError('Проверьте лимит: нужна сумма в долларах от 0 до 1 000 000')
  }
  const open = ids.filter(id => !policyOf(config, { crew: id }).work?.closed)
  if (!open.length) throw new ChartError('Проект закрыт: сначала откройте к нему доступ', 423)
  const chosen = choose(goal, open)
  const model = pickModel(deps, chosen.map(({ id }) => id))
  const parts = model && await ask(deps, model.model, model.policies, chosen.map(({ id }) => id), goal, budget).catch(() => undefined)
  const order = new Map(chosen.map(({ id }, index) => [id, index]))
  const plan = (parts ?? split(goal, chosen)).slice().sort((a, b) => order.get(a.crew)! - order.get(b.crew)!)
  return { goal, parts: give(plan, budget), mode: parts ? 'model' : 'local', ...(parts ? { model: model!.model } : {}) }
}
