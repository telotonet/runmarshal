import { getConfig } from './config.ts'
import { isOver } from './flow.ts'
import type { Run } from './flow.ts'
import type { Outbox } from './outbox.ts'
import type { Passes } from './passes.ts'
import { policyOf } from './policy.ts'
import { services, tellOwner } from './services.ts'
import type { Store } from './store.ts'
import { companyOf } from './trackers.ts'
import { tr } from '../web/language.ts'

// Calls the owner in Telegram when something waits for them. What is decided on the page within a few minutes is not called about.

const MINUTE = 60_000, GRACE = 3 * MINUTE

interface Waiting { key: string, text: string, crew?: string, tracker?: string }

export class Caller {
  private store: Store
  private outbox: Outbox
  private passes?: Passes
  private now: () => number
  private seen = new Map<string, number>() // since when it waits
  private timer?: NodeJS.Timeout
  private work?: Promise<void>

  constructor(store: Store, outbox: Outbox, passes?: Passes, now = Date.now) {
    this.store = store
    this.outbox = outbox
    this.passes = passes
    this.now = now
  }

  start(): void { this.timer = setInterval(() => void this.tick(), MINUTE); this.timer.unref() }
  async close(): Promise<void> { clearInterval(this.timer); await this.work }

  private waiting(): Waiting[] {
    const config = getConfig(), from = (run?: Run) => run && companyOf(config, run.ticket)
    const out = this.outbox.waiting(), byLetter = new Set(out.map(({ run }) => run))
    const runs = this.store.docs<Run>('run').filter(run => !isOver(run) && (run.state === 'you' || run.state === 'asks') && !byLetter.has(run.id))
    const named = (run: Run) => [run.ticket.key, run.ticket.title].filter(Boolean).join(' ')
    const inRuns = new Set(runs.map(({ task }) => task))
    const known = this.passes?.known()
    return [
      ...Object.entries(this.passes?.all() ?? {}).flatMap(([id, { locked }]) => locked && known!.has(id) ? [{ key: `pass:${id}`, text: tr`${known!.get(id)!.title}: нужен новый ключ` }] : []),
      ...out.map(({ id, title, crew, run }) => ({ key: `out:${id}`, text: title, crew, tracker: from(run === undefined ? undefined : this.store.doc<Run>('run', run)) })),
      ...runs.map(run => ({ key: `run:${run.id}:${run.at}:${run.state}`, text: run.state === 'asks' ? tr`${named(run)}: взять в работу?` : [named(run), run.steps[run.at]?.title, run.by[run.steps[run.at]?.id]?.note ?? tr('нужно решение')].filter(Boolean).join(': '), crew: run.crew, tracker: from(run) })),
      ...this.store.listTasks({ top: true }).filter(task => task.asks && !inRuns.has(task.id)).map(({ id, title, crew, tracker }) => ({ key: `task:${id}`, text: tr`${title}: команда ждёт ответа`, crew, tracker })),
    ]
  }

  tick(): Promise<void> { return this.work ??= this.call().finally(() => { this.work = undefined }) }

  private async call(): Promise<void> {
    const service = services(this.store).find(({ type }) => type === 'telegram')
    if (!service) return this.seen.clear()
    const waits = this.waiting(), keys = new Set(waits.map(({ key }) => key)), now = this.now()
    for (const key of this.seen.keys()) if (!keys.has(key)) this.seen.delete(key)
    for (const { key } of waits) if (!this.seen.has(key)) this.seen.set(key, now)
    const told = new Set((this.store.doc<{ keys: string[] }>('settings', 'told')?.keys ?? []).filter(key => keys.has(key)))
    const fresh = waits.filter(({ key }) => !told.has(key) && now - this.seen.get(key)! >= GRACE)
    if (!fresh.length) return
    const config = getConfig()
    // Telegram is outside the company, so of a work project only its team is named.
    const lines = [...new Set(fresh.map(({ text, crew, tracker }) => crew && policyOf(config, { crew, tracker }).work ? tr`${config.crews[crew]?.name ?? crew}: нужно ваше решение` : text))]
    try {
      await tellOwner(service, [tr('Ждут вас:'), ...lines.slice(0, 10).map(line => `• ${line.slice(0, 300)}`), ...(lines.length > 10 ? [tr`И ещё ${lines.length - 10}`] : [])].join('\n'))
      this.store.putDoc('settings', 'told', { keys: [...told, ...fresh.map(({ key }) => key)] })
      if (service.error) this.store.putDoc('service', service.id, { ...service, error: undefined })
    } catch (error) { if (this.store.doc('service', service.id)) this.store.putDoc('service', service.id, { ...service, error: (error as Error).message }) }
  }
}
