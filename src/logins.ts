import { drivers as realDrivers } from './agents/index.ts'
import { getConfig, healthKeys, loginOf } from './config.ts'
import { COPIED, NOT_INSTALLED, signIn } from './handoff.ts'
import type { Health } from './health.ts'
import { agentAllowed, policyOf } from './policy.ts'
import type { AgentConfig, AgentDriver, AgentType, Login } from './types.ts'

// Knows who is not signed in before a task finds it out. See "Вход" in docs/FACTORY.md.

const MINUTE = 60_000
const LOOK = 20_000
// opencode takes seconds of the processor to answer, the others a tenth of one.
const TIMES = { quick: { in: 15 * MINUTE, out: 2 * MINUTE }, slow: { in: 30 * MINUTE, out: 10 * MINUTE } }
const timesOf = ({ type }: AgentConfig) => type === 'opencode' ? TIMES.slow : TIMES.quick
const BAD: Login[] = ['out', 'missing', 'copied']

interface Options {
  drivers?: Record<AgentType, AgentDriver>
  now?: () => number
  changed?: (key: string, agent: AgentConfig, message?: string) => void // somebody dropped out, or came back when there is no message
}

export class Logins {
  private health: Health
  private drivers: Record<AgentType, AgentDriver>
  private now: () => number
  private changed: NonNullable<Options['changed']>
  private seen = new Map<string, { at: number, state: Login }>()
  private asking = new Map<string, Promise<void>>()
  private timer?: NodeJS.Timeout

  constructor(health: Health, { drivers = realDrivers, now = Date.now, changed = () => {} }: Options = {}) {
    this.health = health
    this.drivers = drivers
    this.now = now
    this.changed = changed
  }

  start(): void {
    void this.look()
    this.timer = setInterval(() => void this.look(), LOOK)
    this.timer.unref()
  }

  close(): void {
    clearInterval(this.timer)
  }

  /** Asks those whose time has come. With `only`, a health key, at once and just whoever it belongs to; empty means everybody. */
  async look(only?: string): Promise<void> {
    const config = getConfig()
    const policy = policyOf(config)
    const rows = new Map(this.health.rows().map(row => [row.key, row]))
    const due = new Map<string, AgentConfig>()
    for (const [id, agent] of Object.entries(config.agents)) {
      const key = `login:${loginOf(id, agent)}`
      if (due.has(key) || agent.enabled === false || !this.drivers[agent.type].login || !agentAllowed(config, policy, id)) continue
      const last = this.seen.get(key)
      const age = last ? this.now() - last.at : Infinity
      const wait = timesOf(agent)[last && BAD.includes(last.state) ? 'out' : 'in']
      const asked = only !== undefined && (!only || only === id || healthKeys(id, agent).includes(only))
      if (asked || (only === undefined && (age >= wait || (rows.get(key)?.failedAt ?? 0) > last!.at))) due.set(key, agent)
    }
    await Promise.all([...due].map(([key, agent]) => this.ask(key, agent)))
  }

  private ask(key: string, agent: AgentConfig): Promise<void> {
    const running = this.asking.get(key)
    if (running) return running
    const at = this.now()
    const work = this.drivers[agent.type].login!(agent).catch((): Login => 'unknown')
      .then(state => this.take(key, agent, state, at)).finally(() => this.asking.delete(key))
    this.asking.set(key, work)
    return work
  }

  private take(key: string, agent: AgentConfig, state: Login, at: number): void {
    const before = this.seen.get(key)?.state
    this.seen.set(key, { at, state })
    const row = this.health.rows().find(row => row.key === key)
    const ours = row?.state === 'down' && row.kind === 'auth' && row.failedAt === undefined
    if (BAD.includes(state)) {
      // Whoever has just worked is signed in, whatever the check says.
      if (row?.state === 'ok' && at - (row.okAt ?? 0) < timesOf(agent).in) return
      const message = state === 'missing' ? `${NOT_INSTALLED}: ${agent.type}` : state === 'copied' ? COPIED : signIn(agent)
      this.health.mark(key, message, 2 * timesOf(agent).out)
      if (!ours || row.message !== message) this.changed(key, agent, message)
    } else if (ours || (state === 'in' && row?.kind === 'auth' && before !== undefined && BAD.includes(before))) {
      // A failure of a real run is not lifted by a "yes" that was there before it: a token may be stale.
      this.health.heal(key)
      this.changed(key, agent)
    }
  }
}
