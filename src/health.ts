import type { Store } from './store.ts'
import type { Failure, FailKind, HealthRow } from './types.ts'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const LONGEST = 32 * 24 * HOUR

interface Backoff { first: number, max: number }

const TRANSIENT: Backoff = { first: 15 * SECOND, max: 10 * MINUTE }
const BROKEN: Backoff = { first: MINUTE, max: 30 * MINUTE }
const BACKOFF: Record<Exclude<FailKind, 'context' | 'request'>, Backoff> = {
  rate: { first: 20 * SECOND, max: 5 * MINUTE },
  overloaded: TRANSIENT,
  network: TRANSIENT,
  timeout: TRANSIENT,
  quota: { first: 15 * MINUTE, max: 3 * HOUR },
  billing: { first: HOUR, max: 12 * HOUR },
  auth: { first: 30 * MINUTE, max: 6 * HOUR },
  model: { first: 12 * HOUR, max: 12 * HOUR },
  crash: BROKEN,
  unknown: BROKEN,
}

// Only the owner ends these two, so they do not pass with time, unless the service itself has named the day.
export const OWNER_FIXES = new Set<HealthRow['kind']>(['auth', 'billing'])

// Whoever works through the gateway has neither money nor a key of its own: the row of the service says whose they are.
export const needsOwner = (row: HealthRow): boolean =>
  (row.kind === 'auth' || (row.kind === 'billing' && !row.exact)) && !row.key.endsWith(':opencode:baton')

/** What the graph, the table of AIs and the choice call "does not work". A run may still try somebody whose pause is over. */
export const isDown = (row: HealthRow, now: number): boolean =>
  row.state === 'down' && ((row.until ?? 0) > now || needsOwner(row))

/** A failure told by another process: only what we know how to treat. */
export function readFailure(value: any): Failure | undefined {
  if (typeof value?.message !== 'string' || !(value.kind === 'context' || value.kind === 'request' || Object.hasOwn(BACKOFF, value.kind))) return undefined
  const scope = ['provider', 'model'].includes(value.scope) ? value.scope : 'none'
  return { kind: value.kind, message: value.message, scope, ...(Number.isFinite(value.resetAt) && { resetAt: value.resetAt }) }
}

export interface Check { model: string, at: number, answered: boolean, failure?: Failure } // at: when it began

export class Health {
  private store: Store
  private now: () => number

  constructor(store: Store, now: () => number = Date.now) {
    this.store = store
    this.now = now
  }

  available(keys: string[]): boolean {
    return this.until(keys) === undefined
  }

  until(keys: string[]): number | undefined {
    const blocked = keys.map(key => this.blockedUntil(this.store.getHealth(key))).filter(until => until !== undefined)
    return blocked.length ? Math.max(...blocked) : undefined
  }

  /** Whatever keeps them from work, the longest first. */
  down(keys: string[]): HealthRow | undefined {
    const rows = keys.map(key => this.store.getHealth(key)).filter(row => row !== undefined).filter(row => isDown(row, this.now()))
    return rows.sort((a, b) => Number(needsOwner(b)) - Number(needsOwner(a)) || (b.until ?? 0) - (a.until ?? 0))[0]
  }

  /** What a check of a service has shown. A refusal that another of its models did not get is about that one model. */
  checked(provider: string, checks: Check[]): void {
    const alive = checks.filter(({ answered }) => answered)
    for (const { model, failure } of checks) {
      if (failure) this.fail(failure.scope === 'provider' && !alive.length ? `provider:${provider}` : `model:${provider}/${model}`, failure)
    }
    for (const { model, at } of alive) {
      for (const key of [`provider:${provider}`, `model:${provider}/${model}`]) {
        const row = this.store.getHealth(key)
        // A failure that has come after the check began is newer than its answer.
        if (!(row?.state === 'down' && (row.failedAt ?? row.since) > at)) this.ok(key)
      }
    }
  }

  fail(key: string, failure: Failure): HealthRow {
    const now = this.now()
    const previous = this.store.getHealth(key)
    if (failure.scope === 'none' || failure.kind === 'context' || failure.kind === 'request') {
      return previous ?? { key, state: 'ok', exact: false, strikes: 0, since: now }
    }
    const backoff = BACKOFF[failure.kind]
    const repeated = previous?.state === 'down' && previous.kind !== undefined && (BACKOFF as Record<string, Backoff>)[previous.kind] === backoff
    const blocked = this.blockedUntil(previous)
    // Parallel requests failing together are one strike, otherwise a burst jumps straight to the longest pause.
    const strikes = repeated ? previous.strikes + (blocked ? 0 : 1) : 1
    const exact = failure.resetAt !== undefined && failure.resetAt > now
    const until = exact
      ? Math.min(failure.resetAt! + 2 * SECOND, now + LONGEST)
      : now + Math.min(backoff.first * 2 ** (strikes - 1), backoff.max)
    // A late answer of a parallel request must not shorten a longer known pause.
    if (previous && blocked && blocked > until && !(repeated && exact)) return previous

    const row: HealthRow = {
      key, state: 'down', kind: failure.kind, message: failure.message, until, exact, strikes,
      since: previous?.state === 'down' ? previous.since : now,
      failedAt: now,
      okAt: previous?.okAt,
    }
    this.store.putHealth(row)
    return row
  }

  /** Known without a run, so nothing adds up. Holds until the next look at it, or for as long as is said here. */
  mark(key: string, message: string, forMs: number): void {
    const now = this.now()
    const previous = this.store.getHealth(key)
    this.store.putHealth({ key, state: 'down', kind: 'auth', message, until: now + forMs, exact: false, strikes: 0, since: previous?.state === 'down' ? previous.since : now, okAt: previous?.okAt })
  }

  ok(key: string): void {
    const now = this.now()
    const previous = this.store.getHealth(key)
    if (previous?.state === 'ok' && now - (previous.okAt ?? 0) < MINUTE) return
    this.store.putHealth({ key, state: 'ok', exact: false, strikes: 0, since: previous?.state === 'ok' ? previous.since : now, okAt: now })
  }

  heal(key?: string): void {
    for (const name of key === undefined ? this.rows().map(row => row.key) : [key]) this.store.clearHealth(name)
  }

  rows(): HealthRow[] {
    return this.store.health()
  }

  private blockedUntil(row: HealthRow | undefined): number | undefined {
    return row?.state === 'down' && row.until !== undefined && row.until > this.now() ? row.until : undefined
  }
}
