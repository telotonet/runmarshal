import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { opencode } from './agents/opencode.ts'
import { insideOpencode, isCopied, opencodeAccounts, withoutServers } from './agents/login.ts'
import type { Account } from './agents/login.ts'
import { binary, childEnv } from './agents/process.ts'
import { accountOf, own, serviceOf } from './config.ts'
import { rate } from './choice.ts'
import { chatModels } from './connect.ts'
import { COPIED, serviceName, signIn } from './handoff.ts'
import { agentAllowed, policyOf } from './policy.ts'
import { readRatings } from './ratings.ts'
import type { AgentConfig, AgentDriver, Config, Failure, Login, Through, ThroughItem } from './types.ts'

// AIs that only opencode can reach: plans, and services of its plugins. See "Через opencode" in docs/FACTORY.md.

const REMEMBER_MS = 60_000
const MODELS_MS = 60_000
const PROBE_MS = 90_000

/** What opencode itself says. The list of models proves nothing: it names models of services nobody has signed in to. */
export interface Facts { accounts: Account[], models: Map<string, string[]>, claude?: Login }

const plain = (model = ''): AgentConfig => ({ type: 'opencode', ...(model && { model }) })

async function modelsOf(): Promise<Facts['models']> {
  const asked = promisify(execFile)(binary('opencode', plain()), ['models', '--standalone'],
    { cwd: homedir(), env: withoutServers(childEnv(plain(), { dir: homedir() })), timeout: MODELS_MS, maxBuffer: 16 * 1024 * 1024 })
  asked.child.stdin?.end()
  const lines = (await asked).stdout.split('\n').map(line => line.trim()).filter(line => /^[\w.-]+\/\S+$/.test(line))
  return new Map(Object.entries(Object.groupBy(lines, line => line.slice(0, line.indexOf('/')))).map(([id, all]) => [id, all!.map(line => line.slice(id.length + 1))]))
}

async function ask(): Promise<Facts> {
  const [accounts, models] = await Promise.all([opencodeAccounts(plain(), true), modelsOf()])
  return { accounts, models, ...(accounts.some(({ id }) => id === 'claude-agent') && { claude: await insideOpencode(plain()) }) }
}

let known: { at: number, facts: Promise<Facts> } | undefined
export function factsOf(fresh = false): Promise<Facts> {
  if (!known || fresh || Date.now() - known.at > REMEMBER_MS) {
    const facts = ask()
    known = { at: Date.now(), facts }
    facts.catch(() => { known = undefined })
  }
  return known.facts
}

/** Somebody has signed in or out: what was known is old. */
export const forgetFacts = (): void => { known = undefined }

// ---------- what the owner sees ----------

const TRIAL = 'opencode-trial'
/** The settings as they would be with this agent, to see whether it is forbidden. */
export function mayUse(config: Config, model: string): boolean {
  const next = { ...config, agents: { ...config.agents, [TRIAL]: plain(model) } }
  return agentAllowed(next, policyOf(next), TRIAL)
}

const byKey = ({ ways }: Account): boolean => ways.every(way => way === 'key' || way === 'env')
const nameOf = (id: string, account?: Account): string => account && byKey(account) ? account.name : serviceName(id, account?.name)

const agentOf = (config: Config, service: string): [string, AgentConfig] | undefined => {
  const all = Object.entries(config.agents).filter(([, agent]) => serviceOf(agent) === service)
  return all.find(([, { enabled }]) => enabled !== false) ?? all[0]
}

function obstacle(id: string, account: Account | undefined, claude: Login | undefined): string | undefined {
  if (account && isCopied(account)) return COPIED
  if (account?.broken || (id === 'claude-agent' && account && (claude === 'out' || claude === 'missing'))) {
    return claude === 'missing' ? 'Claude Code не установлен. Скажите своему агенту «поставь Claude Code»' : signIn(plain(`${id}/`))
  }
}

export function throughOf(config: Config, { accounts, models, claude }: Facts, ratings = readRatings()): Through {
  const ids = [...new Set([...accounts.map(({ id }) => id), ...models.keys()])].filter(id => id !== 'baton')
  // Whoever has a key works through the gateway already, and a second way to the same service would be a double.
  const gateway = ids.filter(id => own(config.providers, id))
  const items = ids.filter(id => !gateway.includes(id)).map((id): ThroughItem => {
    const account = accounts.find(item => item.id === id)
    const [agent, settings] = agentOf(config, id) ?? []
    const on = settings !== undefined && settings.enabled !== false
    const model = settings?.model?.slice(id.length + 1)
    const all = chatModels(models.get(id) ?? []).filter(name => name !== 'auto')
    const code = (name: string) => rate(ratings, name)?.code ?? -1
    const free = all.filter(name => mayUse(config, `${id}/${name}`)).sort((a, b) => code(b) - code(a))
    const shown = model && !free.includes(model) ? [model, ...free] : free
    const why = obstacle(id, account, claude)
      ?? (!all.length ? 'opencode не показывает ни одной его модели' : !free.length ? 'Вы запретили все его модели в «Кого не использовать»' : undefined)
    const usual = accountOf('', plain(`${id}/`))
    // Only a plan is shared: a key is paid for separately.
    const wallet = account && !byKey(account)
      ? Object.entries(config.agents).find(([other, item]) => other !== agent && item.type !== 'opencode' && accountOf(other, item) === usual)?.[1] : undefined
    return {
      id, name: nameOf(id, account), state: why ? 'blocked' : account ? 'signed' : 'unseen', ...(why && { why }),
      models: shown, marks: Object.fromEntries(shown.flatMap(name => { const { code, in: input, out } = rate(ratings, name) ?? {}; return code === undefined ? [] : [[name, { code, in: input, out }]] })), on, ...(agent && { agent }), ...(model && { model }),
      ...(wallet && { wallet: wallet.name ?? wallet.type }), ...(wallet && settings?.account && settings.account !== usual && { apart: true as const }),
    }
  })
  const order = { signed: 0, blocked: 1, unseen: 2 }
  return { items: items.sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name)), gateway: gateway.map(id => config.providers[id].name ?? id) }
}

/** How people call the three subscriptions. */
export function calledBy(word: string): string {
  const said = word.toLowerCase().trim()
  return /chat ?gpt|openai|codex|чат ?гпт|кодекс/.test(said) ? 'openai' : /copilot|копайлот|копилот/.test(said) ? 'github-copilot' : /claude|клод/.test(said) ? 'claude-agent' : said
}

/** The owner's word for a service: its id, its name or how people call it. */
export function findService({ items }: Through, word: string): ThroughItem | undefined {
  const said = word.toLowerCase().trim(), called = calledBy(word)
  return items.find(({ id, name }) => [id, name.toLowerCase()].includes(said)) ?? items.find(({ id }) => id === called)
}

// ---------- a change ----------

/** One short request in an empty folder, so that nothing of the owner's leaves. Undefined means that the model has answered. */
export const probe = (model: string): Promise<Failure | undefined> => ready('', plain(model), opencode)

export async function ready(id: string, config: AgentConfig, driver: AgentDriver): Promise<Failure | undefined> {
  const dir = mkdtempSync(join(tmpdir(), 'baton-probe-'))
  try {
    let answered = false
    for await (const event of driver.run(id, config, { dir, prompt: 'Answer with one word: ready', readonly: true, signal: AbortSignal.timeout(PROBE_MS) })) {
      if (event.type === 'text') answered = true
      if (event.type === 'end' && event.failure) return event.failure
    }
    return answered ? undefined : { kind: 'unknown', message: 'модель ничего не ответила', scope: 'model' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The service knows us and only asks to wait or to pay, so the sign-in is proven. */
export const isRecognized = ({ kind }: Failure): boolean => kind === 'quota' || kind === 'billing' || kind === 'rate'

/** Writes the agent of the service into the raw config and puts it at the end of the common queue. Returns its id. */
export function put(raw: any, config: Config, facts: Facts, service: string, model: string): string {
  const [old, before] = agentOf(config, service) ?? []
  let id = old ?? `opencode-${service}`
  while (!old && Object.hasOwn(config.agents, id)) id += '-2'
  const account = facts.accounts.find(item => item.id === service)
  // A key is not the plan that the other program spends.
  const ownKey = account && byKey(account) && accountOf(id, plain(`${service}/`)) !== `opencode:${service}`
  const title = (before?.name ?? nameOf(service, account)).split(' · ')[0]
  const { enabled: _, byKey: __, ...kept } = before ?? {}
  ;(raw.agents ??= {})[id] = {
    ...(ownKey && { account: `opencode:${service}` }), ...(account && byKey(account) && { byKey: true }), ...kept, type: 'opencode', model: `${service}/${model}`,
    name: before?.model === `${service}/${model}` && before.name ? before.name : `${title} · ${model}`,
  }
  const team: string[] = (raw.teams ??= {})[raw.defaultTeam ?? 'default'] ??= []
  if (!team.includes(id)) team.push(id)
  return id
}

export function setApart(raw: any, id: string, service: string, apart: boolean): void {
  if (apart) raw.agents[id].account = `opencode:${service}`
  else delete raw.agents[id].account
}
