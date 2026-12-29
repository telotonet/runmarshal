import { setTimeout as sleep } from 'node:timers/promises'
import { classifyError } from '../classify.ts'
import { candidates, getConfig } from '../config.ts'
import type { Health } from '../health.ts'
import { modelAllowed, modelForbidden, plainName, policyOf, untold } from '../policy.ts'
import type { Policy } from '../policy.ts'
import type { Store } from '../store.ts'
import { GatewayError } from '../types.ts'
import type { Candidate, ChatEvent, ChatRequest, Failure, FailKind, HealthRow, ModelConfig, Usage } from '../types.ts'
import { plainFailure } from '../work.ts'
import { callUpstream } from './upstream.ts'

const LONGEST_WAIT_MS = 45_000
const MAX_ATTEMPTS = 4          // per candidate within one request
const MAX_RESUMES = 2           // immediate continuations on the model that has just broken off
const OVERLAP_CHARS = 200
const SHORTEST_OVERLAP = 8      // shorter coincidences are normal text, not a repetition
const SAME_SWITCH_MS = 10 * 60_000
const IMAGE_TOKENS = 1500

const REASONS: Record<FailKind, string> = {
  quota: 'кончился лимит', billing: 'закончились деньги', rate: 'слишком частые запросы', auth: 'ключ не принят',
  overloaded: 'сервис перегружен', network: 'обрыв связи', timeout: 'не отвечает', model: 'модель недоступна',
  context: 'разговор не помещается', request: 'запрос не принят', crash: 'сбой', unknown: 'непонятная ошибка',
}
const EMPTY: Failure = { kind: 'unknown', message: 'пустой ответ', scope: 'none' }
const CONTINUE = 'Your previous message was cut off by a connection failure. Continue it from exactly the character where it stops: '
  + 'do not repeat anything already written, do not comment on the interruption, do not start over.'

export interface RunOptions {
  signal: AbortSignal
  policy?: () => Policy
  project?: string
  instead?: () => string[]           // who comes right after the model that was named
  only?: () => string[] | undefined  // nobody but these may see the request, whatever it asks for
}
export type ServedEvent = ChatEvent & { via?: Candidate }

export class Engine {
  private store: Store
  private health: Health
  private announced = new Map<string, number>()

  constructor(store: Store, health: Health) {
    this.store = store
    this.health = health
  }

  async *run(request: ChatRequest, { signal, project, policy = () => policyOf(getConfig(), { project }), instead = () => [], only = () => undefined }: RunOptions): AsyncGenerator<ServedEvent> {
    const order = rank(request, policy(), instead(), only())
    const attempts = new Map<Candidate, number>()
    const rejected = new Map<Candidate, Failure>()
    let total: Usage = { input: 0, output: 0 } // of the last answer: clients read it as the size of the conversation
    let text = ''                       // what the client has already received
    let called = false
    let last: { candidate: Candidate, failure: Failure, told: Failure } | undefined
    let broken: Candidate | undefined   // stopped in the middle of the text and may be asked again at once
    let resumes = 0
    let empty: ServedEvent | undefined
    let again = false

    while (!signal.aborted) {
      // The owner may forbid somebody while the request is looking for a model.
      const rules = policy()
      const few = only()
      const allowed = order.filter(candidate => modelAllowed(rules, candidate.provider, candidate.model, candidate.spec) && (!few || few.includes(idOf(candidate))))
      if (!allowed.length) throw forbidden(request.model, rules)
      const alive = allowed.filter(candidate => !rejected.has(candidate) && (attempts.get(candidate) ?? 0) < MAX_ATTEMPTS)
      let candidate = alive.find(candidate => this.health.available(keysOf(candidate)))
      if (!candidate && broken && allowed.includes(broken) && resumes < MAX_RESUMES) {
        candidate = broken
        resumes++
      }
      if (!candidate && empty && !text) {
        if (again || !allowed.includes(empty.via!)) {
          yield* finish(empty, total)
          return
        }
        candidate = empty.via!
        rejected.delete(candidate)
        again = true
      }
      if (!candidate) {
        const wait = this.nextWait(alive)
        if (wait === undefined || wait > LONGEST_WAIT_MS) throw this.exhausted(alive, rejected, last?.failure)
        // Short steps notice a manual heal and a recovery seen by a parallel request.
        await sleep(Math.min(wait, 1000), undefined, { signal }).catch(() => {})
        continue
      }

      if (last && last.candidate !== candidate) this.announce(last.candidate, candidate, last.told, project)
      attempts.set(candidate, (attempts.get(candidate) ?? 0) + 1)
      const via = candidate
      const startedAt = Date.now()
      const already = text.length
      const resumed = already > 0
      let checked = !resumed
      let pending = ''
      let usage: Usage | undefined
      let ok = true
      const release = function* (): Generator<ServedEvent> {
        const fresh = checked ? pending : withoutOverlap(text, pending)
        checked = true
        pending = ''
        text += fresh
        if (fresh) yield { type: 'text', text: fresh, via }
      }

      try {
        for await (const event of callUpstream(candidate, resumed ? continuation(request, text) : request, signal)) {
          if (event.type === 'reasoning') yield { ...event, via }
          if (event.type === 'text') {
            pending += event.text
            // Half of a JSON document cannot be continued by another model, so it is sent only as a whole.
            // A continuation that still repeats the sent text is held until the repetition ends.
            const hold = request.jsonSchema || (checked ? !text && !pending.trim()
              : pending.length < OVERLAP_CHARS || (pending.length < text.length && text.includes(pending)))
            if (!hold) yield* release()
          }
          if (event.type === 'tool') {
            yield* release()
            called = true
            yield { ...event, via }
          }
          if (event.type === 'usage') {
            usage = total = event.usage
          }
          if (event.type === 'finish') {
            if (!text && !called && !pending.trim() && !empty) {
              empty = { ...event, via }
              throw new GatewayError(EMPTY)
            }
            this.recover(candidate, startedAt)
            yield* release()
            yield* finish({ ...event, via }, total)
            return
          }
        }
      } catch (error) {
        if (signal.aborted) return
        ok = false
        const failure = classifyError(error)
        const told = untold(rules) ? plainFailure(failure) : failure
        this.cool(candidate, told)
        if (called) {
          yield* finish({ type: 'finish', reason: 'tool_calls', via }, total)
          return
        }
        if (failure.scope === 'none') rejected.set(candidate, failure)
        if (text.length > already && ['network', 'timeout', 'overloaded'].includes(failure.kind)) broken = candidate
        else if (broken === candidate) broken = undefined
        last = { candidate, failure, told }
      } finally {
        this.count(candidate, usage, ok)
      }
    }
  }

  private nextWait(alive: Candidate[]): number | undefined {
    const waits = alive.map(candidate => (this.health.until(keysOf(candidate)) ?? Date.now()) - Date.now())
    return waits.length ? Math.max(0, Math.min(...waits)) : undefined
  }

  private exhausted(alive: Candidate[], rejected: Map<Candidate, Failure>, last: Failure | undefined): GatewayError {
    // The only failure the client can cure itself: it compacts the conversation and goes on at once.
    const tooLong = [...rejected.values()].find(({ kind }) => kind === 'context')
    if (tooLong) return new GatewayError(tooLong)
    const blocked = alive.map(candidate => ({ candidate, row: this.blocker(candidate) }))
      .filter((item): item is { candidate: Candidate, row: HealthRow } => item.row !== undefined)
      .sort((a, b) => a.row.until! - b.row.until!)[0]
    if (!blocked) return new GatewayError(rejected.values().next().value ?? last!)
    const { candidate, row } = blocked
    const at = new Date(row.until!).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
    const kind = row.kind ?? 'unknown'
    return new GatewayError({
      kind,
      message: `Все модели недоступны. Раньше всех вернётся ${label(candidate)}, ${at}: ${REASONS[kind]}${row.message ? ` (${row.message})` : ''}`,
      resetAt: row.until,
      scope: 'none',
    })
  }

  // The row that keeps the candidate unavailable the longest.
  private blocker(candidate: Candidate): HealthRow | undefined {
    const until = this.health.until(keysOf(candidate))
    return until === undefined ? undefined : keysOf(candidate).map(key => this.store.getHealth(key)).find(row => row?.state === 'down' && row.until === until)
  }

  private cool(candidate: Candidate, failure: Failure): void {
    if (failure.scope === 'none') return
    const [provider, model] = keysOf(candidate)
    const key = failure.scope === 'provider' ? provider : model
    const before = this.store.getHealth(key)
    const row = this.health.fail(key, failure)
    if (key === provider && row.state === 'down' && before?.state !== 'down') {
      this.store.addEvent({ at: Date.now(), kind: 'down', text: `${providerName(candidate)} недоступен: ${reasonOf(failure)}`, data: { key, kind: failure.kind, until: row.until } })
    }
  }

  private recover(candidate: Candidate, startedAt: number): void {
    const [provider, model] = keysOf(candidate)
    for (const key of [provider, model]) {
      const row = this.store.getHealth(key)
      // A parallel request met a fresh failure after this one had started: the old success proves nothing.
      if (row?.state === 'down' && (row.failedAt ?? row.since) > startedAt) continue
      this.health.ok(key)
      if (key === provider && row?.state === 'down') {
        this.store.addEvent({ at: Date.now(), kind: 'up', text: `${providerName(candidate)} снова работает`, data: { key } })
      }
    }
  }

  private count({ provider, model, spec }: Candidate, usage: Usage | undefined, ok: boolean): void {
    const { input, output, cached } = usage ?? { input: 0, output: 0 }
    const cost = spec.cost && (input * spec.cost.input + output * spec.cost.output) / 1_000_000
    this.store.addUsage({ at: Date.now(), source: 'gateway', provider, model, input, output, cached, cost, ok })
  }

  private announce(from: Candidate, to: Candidate, failure: Failure, project: string | undefined): void {
    const text = `${from.provider === to.provider ? label(from) : providerName(from)} → ${label(to)}: ${reasonOf(failure)}`
    const now = Date.now()
    // An agent repeats a request the first model always rejects dozens of times; one line about it is enough.
    if (now - (this.announced.get(text) ?? 0) < SAME_SWITCH_MS) return
    this.announced.set(text, now)
    this.store.addEvent({
      at: now, kind: 'switch', text,
      data: { from: `${from.provider}/${from.model}`, to: `${to.provider}/${to.model}`, kind: failure.kind, message: failure.message, project },
    })
  }
}

function* finish(event: ServedEvent, total: Usage): Generator<ServedEvent> {
  if (total.input || total.output) yield { type: 'usage', usage: total, via: event.via }
  yield event
}

// ---------- candidates ----------

const idOf = ({ provider, model }: Candidate): string => `${provider}/${model}`
const keysOf = ({ provider, model }: Candidate): [string, string] => [`provider:${provider}`, `model:${provider}/${model}`]
const providerName = ({ provider, config }: Candidate): string => config.name ?? provider
const label = (candidate: Candidate): string => `${providerName(candidate)} · ${candidate.spec.name ?? candidate.model}`
const reasonOf = ({ kind, message }: Failure): string => kind === 'unknown' && message ? message : REASONS[kind]

function forbidden(model: string, policy: Policy): GatewayError {
  if (policy.work?.closed) return new GatewayError({ kind: 'request', message: policy.work.closed, scope: 'none' })
  const bans = policy.exclude.map(selector => plainName(getConfig(), selector)).join(', ')
  return new GatewayError({ kind: 'request', message: `Здесь не разрешена ни одна модель из «${model}»${bans && `. Запрещено: ${bans}`}`, scope: 'none' })
}

// The order of the chain stays, but models that cannot do the job go to the end.
function rank(request: ChatRequest, policy: Policy, instead: string[], only: string[] | undefined): Candidate[] {
  const config = getConfig()
  const named = candidates(config, request.model, policy)
  const exact = (ids: string[]) => ids.flatMap(id => candidates(config, id, policy).filter(candidate => idOf(candidate) === id))
  const found = [...named.slice(0, 1), ...exact(instead), ...named.slice(1), ...exact(only ?? [])]
    .filter((candidate, at, all) => (!only || only.includes(idOf(candidate))) && all.findIndex(other => idOf(other) === idOf(candidate)) === at)
  if (!found.length) {
    throw only || modelForbidden(config, policy, request.model) ? forbidden(request.model, policy)
      : new GatewayError({ kind: 'model', message: `Нет модели или цепочки «${request.model}»`, scope: 'none' })
  }
  const withImages = request.messages.some(({ content }) => typeof content !== 'string' && content.some(part => part.type === 'image_url'))
  const penalty = ({ spec }: Candidate) => (fits(request, spec) ? 0 : 4)
    + (request.tools?.length && spec.tools === false ? 2 : 0)
    + (withImages && !spec.images ? 1 : 0)
  return found.map(candidate => ({ candidate, penalty: penalty(candidate) }))
    .sort((a, b) => a.penalty - b.penalty)
    .map(({ candidate }) => candidate)
}

function fits(request: ChatRequest, spec: ModelConfig): boolean {
  if (spec.context === undefined) return true
  let bytes = request.tools?.length ? Buffer.byteLength(JSON.stringify(request.tools)) : 0
  let images = 0
  for (const { content, reasoning, toolCalls } of request.messages) {
    for (const part of typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content) {
      if (part.type === 'text') bytes += Buffer.byteLength(part.text)
      else images++
    }
    if (spec.reasoningField && reasoning) bytes += Buffer.byteLength(reasoning)
    for (const call of toolCalls ?? []) bytes += Buffer.byteLength(call.name + call.args)
  }
  const answer = Math.min(request.maxTokens ?? 0, spec.output ?? Infinity)
  return bytes / 4 + (spec.images === false ? 0 : images * IMAGE_TOKENS) + answer <= spec.context * 0.9
}

// ---------- continuation ----------

function continuation(request: ChatRequest, text: string): ChatRequest {
  return { ...request, messages: [...request.messages, { role: 'assistant', content: text }, { role: 'user', content: CONTINUE }] }
}

function withoutOverlap(before: string, next: string): string {
  const shortest = Math.min(SHORTEST_OVERLAP, before.length)
  for (let size = Math.min(before.length, next.length); size >= shortest; size--) {
    if (before.endsWith(next.slice(0, size))) return next.slice(size)
  }
  return next
}
