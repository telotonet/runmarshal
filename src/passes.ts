import { getConfig, own, updateConfig } from './config.ts'
import { gitlab, jira, meet, ServiceError, SERVICES, services } from './services.ts'
import type { Service } from './services.ts'
import type { Store } from './store.ts'
import { removeSecret, saveSecret } from './vault.ts'
import type { Secret } from './vault.ts'
import { tr } from '../web/language.ts'

// Keys run out. Once an hour every service is asked whether it still takes its own, so the owner hears of it before a flow comes to a stop,
// and a new key takes the place of the old one without touching anything that uses the service.

const HOUR = 3600_000

/** `locked`: the service does not take the key any more, and why. `until`: when the key runs out, if the service tells. */
export interface Pass { locked?: string, until?: number }
type Known = { kind: 'jira', title: string, host: string, token: string } | { kind: Service['type'], title: string, host: string, token: string, service: Service }

/** Into the safe, under a name that nobody else has there. */
export function keepKey(store: Store, type: string, title: string, host: string, value: unknown): Secret {
  const used = new Set(store.docs<Secret>('secret').map(({ env }) => env)), base = `${type}_TOKEN`.toUpperCase()
  const env = [base, ...Array.from({ length: 50 }, (_, index) => `${base}_${index + 2}`)].find(name => !used.has(name))!
  return saveSecret(store, [], { name: `${title} · ${host}`, env, value, note: tr('Для подключения сервиса') })
}

export class Passes {
  private store: Store
  private unlocked: () => void
  private timer?: NodeJS.Timeout
  private work?: Promise<void>

  /** `unlocked`: what stood because of a key may go on. */
  constructor(store: Store, unlocked: () => void) { this.store = store; this.unlocked = unlocked }

  start(): void { this.timer = setInterval(() => void this.visit(), HOUR); this.timer.unref(); void this.visit() }
  async close(): Promise<void> { clearInterval(this.timer); await this.work }

  all(): Record<string, Pass> { return this.store.doc('settings', 'passes') ?? {} }
  private put(id: string, pass?: Pass): void {
    const all = this.all(), { [id]: old, ...rest } = all
    if (JSON.stringify(old ?? {}) !== JSON.stringify(pass ?? {})) this.store.putDoc('settings', 'passes', pass && Object.keys(pass).length ? { ...rest, [id]: pass } : rest)
  }
  forget(id: string): void { this.put(id) }

  known(): Map<string, Known> {
    return new Map<string, Known>([
      ...Object.entries(getConfig().trackers ?? {}).map(([id, { url, token }]): [string, Known] => [id, { kind: 'jira', title: 'Jira', host: new URL(url).host, token }]),
      ...services(this.store).map((service): [string, Known] => [service.id, { kind: service.type, title: SERVICES[service.type].title, host: new URL(service.url).host, token: service.token, service }]),
    ])
  }

  visit(): Promise<void> {
    return this.work ??= Promise.all([...this.known()].map(async ([id, known]) => {
      const same = () => this.known().get(id)?.token === known.token // he may have put a new one in meanwhile
      try { const pass = await this.ask(id, known, known.token); if (same()) this.put(id, pass) } catch (error) {
        // No answer says nothing of the key.
        if (same() && error instanceof ServiceError && (error.status === 401 || error.status === 403)) this.put(id, { locked: error.message })
      }
    })).then(() => {}).finally(() => { this.work = undefined })
  }

  private async ask(id: string, known: Known, token: string): Promise<Pass> {
    if (known.kind === 'jira') { await jira({ ...own(getConfig().trackers ?? {}, id)!, token }, 'myself'); return {} }
    const service = { ...known.service, token }
    await meet(service)
    if (known.kind !== 'gitlab') return {}
    const until = Date.parse((await gitlab(service, 'personal_access_tokens/self').catch(() => undefined))?.expires_at)
    return until ? { until } : {}
  }

  /** The new key is tried first, and the old one goes only when it fits. Whatever had the same key gets the new one too. */
  async renew(id: string, value: unknown): Promise<void> {
    const known = this.known().get(id)
    if (!known) throw new Error(tr('Этот сервис и так не подключён'))
    const { kind, title, host, token: old } = known, secret = keepKey(this.store, kind, title, host, value), token = `vault:${secret.id}`
    let pass: Pass
    try { pass = await this.ask(id, known, token) } catch (error) { removeSecret(this.store, secret.id); throw error }
    const same = [...this.known()].filter(([other, { token }]) => other === id || token === old && old.startsWith('vault:'))
    for (const [id, { kind }] of same) if (kind !== 'jira') this.store.putDoc('service', id, { ...this.store.doc<Service>('service', id)!, token, error: undefined })
    const trackers = same.filter(([, { kind }]) => kind === 'jira').map(([id]) => id)
    if (trackers.length) { updateConfig(raw => { for (const id of trackers) raw.trackers[id].token = token }); getConfig() }
    for (const [other] of same) this.put(other, other === id ? pass : undefined)
    const spent = /^vault:(.+)$/.exec(old)?.[1]
    if (spent && this.store.doc('secret', spent)) removeSecret(this.store, spent)
    this.unlocked()
  }
}
