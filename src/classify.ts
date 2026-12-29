import { redactAnswer } from './secrets.ts'
import { GatewayError } from './types.ts'
import type { Failure, FailKind } from './types.ts'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const LONGEST_RESET = 32 * DAY

const CONTEXT = new RegExp([
  'context[ _]length|maximum context|context window|context size|prompt is too long|input is too long|request_too_large',
  String.raw`exceeded model token limit|maximum (?:prompt|model) length|range of input length|input token count[^\n]{0,40}exceeds`,
  String.raw`prompt[^\n]{0,20} exceeds? (?:the )?max|\binputs\W* tokens \+ \W*max_new_tokens\W* must be`,
].join('|'), 'i')
// About this very prompt or its features: the same model serves other requests.
const REFUSED = /requires moderation|input was flagged|no endpoints found that support/i
const QUOTA = new RegExp([
  String.raw`\b(?:monthly|weekly|daily|hourly|\d+[- ]?h(?:ou)?rs?|five[- ]hour|session|usage)\b[\w\s-]{0,24}\b(?:limits?|quotas?)\b`,
  String.raw`(?:hit|reached) your (?:(?!rate\b)[\w.-]+ ){0,3}limit\b`,
  'quota_exceeded|usage_limit|out of (?:extra )?usage',
].join('|'), 'i')
const LONG_WINDOW = /\bper[- ](?:day|week|month)\b|\b[RT]PD\b/i
const BILLING = new RegExp([
  String.raw`insufficient[ _](?:balance|credits?|funds|tokens|quota)`,
  String.raw`\badd \$|check your (?:plan and )?billing|exceeded your current quota`,
  'billing_(?:error|hard_limit|not_active)|billing hard limit|payment[ _]required',
  'balance is too low|(?:out of|no|not enough|more) (?:remaining )?(?:credits|balance)|budget has been exceeded|budget_exceeded',
].join('|'), 'i')
const RATE = /rate.?limit|too many (?:requests|tokens)|(?:requests|tokens) per (?:minute|second)|throttl/i
const MODEL = new RegExp([
  String.raw`\bmodel\b[^\n]{0,120}(?:not found|(?:does|may) not exist|not supported|does not support completions|decommissioned)`,
  String.raw`(?:no|not have) access to (?:the |this )?model|(?:unknown|invalid) model|not a valid model|model_not_(?:found|supported)`,
].join('|'), 'i')
// The key works, only not for this model.
const CLOSED_MODEL = /not allowed to access model|key_model_access_denied|model_permission_blocked|blocked at the project level/i
// A proxy without a route, usually while the service behind it restarts. An HTML page arrives here as empty text.
const NO_ROUTE = /^(?:404 page not found|default backend - 404)?\s*$/i
const PARAMETER = /unsupported_(?:parameter|value)|\bparameter\b/i
const AUTH = new RegExp([
  String.raw`not logged in|run \/login|(?:sign|log) ?in again|unauthori[sz]ed|unauthenticated|authenticat|provider\.auth`,
  'invalid.{0,12}api.?key|api.?key.{0,20}(?:invalid|not valid|missing|expired|required)|incorrect api key|organization has (?:been )?disabled',
  '(?:access|refresh|oauth|auth|bearer) token.{0,40}(?:expired|refreshed|revoked|invalid)',
].join('|'), 'i')
const TIMEOUT = /timed? ?out/i
const OVERLOADED = /overloaded|no healthy|service unavailable|internal server error|server_error|api_error|bad gateway|at capacity|high demand/i
const NETWORK = /stream disconnected|connection (?:error|refused|reset|closed)|unable to connect|error sending request|socket hang up|fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN|EPIPE/i

const NAMES_MODEL = new RegExp([
  String.raw`\b(?:opus|sonnet|haiku|fable)\b[\w\s-]{0,24}\blimit`,
  String.raw`\b(?:limit|quota)\b[\w\s]{0,20} for (?:the )?(?:model\b|["'\x60]?(?:gpt|claude|gemini|grok|glm|kimi|qwen|deepseek)-)`,
].join('|'), 'i')

// One request over the allowance of a minute never fits this model, however short the talk is for the others.
const OVER_MINUTE = /request too large[^\n]*(?:tokens per min|\bTPM\b)/i
// What a gateway says when the true reason is in `raw`, the answer of the service behind it.
const HOLLOW = /^\s*provider returned error\.?\s*$/i

// Order matters: providers report an exhausted plan with 402, 403, 429 and even 400.
function kindOf(text: string, status: number | undefined, wait: number | undefined): FailKind {
  const rejected = status === undefined || status < 500
  if (rejected && OVER_MINUTE.test(text)) return 'request'
  if (status === 413 || (status !== 429 && CONTEXT.test(text)) || (status === 400 && /too many tokens/i.test(text))) return 'context'
  if (rejected && REFUSED.test(text)) return 'request'
  if (rejected && CLOSED_MODEL.test(text)) return 'model'
  const rate = status === 429 || RATE.test(text)
  if (QUOTA.test(text) || (rate && LONG_WINDOW.test(text))) return 'quota'
  if (status === 402 || BILLING.test(text)) return 'billing'
  if (/provider\.quota/.test(text)) return 'quota'
  if (rate) return wait !== undefined && wait > HOUR ? 'quota' : 'rate'
  if (rejected && status !== 401 && MODEL.test(text) && !PARAMETER.test(text)) return 'model'
  if (rejected && /\bquota\b/i.test(text)) return 'quota'
  // A gateway let us in, and the service behind this one model did not.
  if ((status === 401 || status === 403) && /upstream_error/i.test(text)) return 'model'
  if (status === 401 || status === 403 || (rejected && AUTH.test(text))) return 'auth'
  if (status === 404 && NO_ROUTE.test(text)) return 'overloaded'
  if (status === 404 || status === 410) return 'model'
  if (status === 408 || status === 504 || status === 524) return 'timeout'
  if (status !== undefined) return status >= 500 ? 'overloaded' : 'request'
  if (NETWORK.test(text)) return 'network'
  if (TIMEOUT.test(text)) return 'timeout'
  if (OVERLOADED.test(text)) return 'overloaded'
  if (/invalid_request/.test(text)) return 'request'
  return 'unknown'
}

function scopeOf(kind: FailKind, text: string): Failure['scope'] {
  if (kind === 'context' || kind === 'request') return 'none'
  if (kind === 'quota') return NAMES_MODEL.test(text) ? 'model' : 'provider'
  return kind === 'billing' || kind === 'auth' ? 'provider' : 'model'
}

// `behind`: said by the service behind one model of a gateway, which itself has let us in. So its other models work.
function build(text: string, message: string, status: number | undefined, resetAt: number | undefined, now: number, behind = false): Failure {
  const said = kindOf(text, status, resetAt && resetAt - now)
  const kind = behind && (said === 'auth' || said === 'billing') ? 'model' : said
  const scope = scopeOf(kind, text)
  const hasReset = resetAt !== undefined && ['quota', 'billing', 'rate', 'overloaded', 'unknown'].includes(kind)
  return {
    kind,
    message: shorten(message) || (status ? `HTTP ${status}` : 'Причина не указана'),
    scope: behind && scope === 'provider' ? 'model' : scope,
    ...(status !== undefined && { status }),
    ...(hasReset && { resetAt }),
  }
}

function shorten(message: string): string {
  const line = redactAnswer(message).replace(/\s+/g, ' ').trim()
  return line.length > 300 ? `${line.slice(0, 299)}…` : line
}

// ---------- entry points ----------

export function classifyHttp(status: number, body: string, headers: Headers | Record<string, string>, now: number = Date.now()): Failure {
  const parsed = parseObject(body)
  const facts = parsed ? readBody(parsed, now) : undefined
  const isHtml = /^\s*</.test(body)
  const text = facts?.text || (isHtml ? '' : body)
  // Errors inside a 200 stream carry the real status in the body.
  const effective = status >= 400 ? status : facts?.code
  const known = new Headers(headers)
  const resetAt = facts?.resetAt ?? retryAfter(known, now) ?? textReset(text, now)
    ?? (effective !== undefined && effective < 500 ? windowReset(known, now) : undefined)
  return build(text, facts?.message ?? text, effective, resetAt, now, facts?.behind)
}

export function classifyText(message: string, hint: { status?: number, type?: string, retryAfterMs?: number } = {}, now: number = Date.now()): Failure {
  const start = message.indexOf('{')
  const parsed = start < 0 ? undefined : parseObject(message.slice(start))
  const facts = parsed && readBody(parsed, now)
  const written = /\b(?:status(?: code)?|api error|error code|http|code)\b[^\d\n]{0,12}([45]\d\d)\b/i.exec(message)?.[1]
  const resetAt = (hint.retryAfterMs === undefined ? undefined : plausible(now + hint.retryAfterMs, now))
    ?? facts?.resetAt ?? textReset(message, now)
  return build(`${message}\n${hint.type ?? ''}`, facts?.message ?? message, hint.status ?? (written ? Number(written) : facts?.code), resetAt, now, facts?.behind)
}

export function classifyError(error: unknown): Failure {
  if (error instanceof GatewayError) return error.failure
  const chain = causes(error)
  const codes = chain.map(item => String(item.code ?? ''))
  const timeout = chain.some(item => item.name === 'TimeoutError') || codes.some(code => /TIMEDOUT|_TIMEOUT$/.test(code))
  if (timeout) return { kind: 'timeout', message: 'Сервис не ответил вовремя', scope: 'model' }
  if (chain.some(item => item.name === 'AbortError')) return { kind: 'unknown', message: 'Запрос отменён', scope: 'none' }
  const code = codes.find(code => /^(?:E[A-Z_]+|UND_ERR_SOCKET|(?:ERR_(?:TLS|SSL)|CERT|DEPTH|SELF_SIGNED|UNABLE_TO)_\w+)$/.test(code) && !code.startsWith('ERR_INVALID'))
  if (code) return { kind: 'network', message: `Нет связи с сервисом: ${code}`, scope: 'model' }
  const text = chain.map(item => item.message).filter(Boolean).join(': ')
  if (/^(?:terminated|fetch failed)/.test(text)) return { kind: 'network', message: 'Связь с сервисом оборвалась', scope: 'model' }
  return classifyText(text)
}

function causes(error: unknown): { name?: string, code?: unknown, message?: string }[] {
  const found: any[] = []
  const visit = (item: any) => {
    if (item === undefined || item === null || found.includes(item) || found.length > 10) return
    found.push(typeof item === 'object' ? item : { message: String(item) })
    if (typeof item !== 'object') return
    visit(item.cause)
    if (Array.isArray(item.errors)) item.errors.forEach(visit)
  }
  visit(error)
  return found
}

// ---------- error bodies ----------

function parseObject(text: string): object | undefined {
  try {
    const value = JSON.parse(text)
    return typeof value === 'object' && value !== null ? value : undefined
  } catch {
    return undefined
  }
}

const TEXT_KEYS = new Set(['message', 'type', 'code', 'reason', 'status', 'detail', 'error', 'msg', 'title', 'raw'])
const RESET_KEYS = new Set(['resetsat', 'resetat', 'resetsinseconds', 'retryafter', 'retryafterseconds', 'xratelimitreset'])

function readBody(body: object, now: number): { text: string, message?: string, code?: number, resetAt?: number, behind?: boolean } {
  const texts: string[] = []
  let message: string | undefined
  let raw: string | undefined
  let code: number | undefined
  let resetAt: number | undefined
  const visit = (node: object, depth: number) => {
    for (const [key, value] of Object.entries(node)) {
      const name = key.toLowerCase().replace(/[^a-z]/g, '')
      if (RESET_KEYS.has(name)) resetAt ??= moment(value, now)
      if (name === 'retryafterms') resetAt ??= plausible(now + Number(value), now)
      if (name === 'code' || name === 'status') code ??= Number(value) >= 400 && Number(value) < 600 ? Number(value) : undefined
      if (typeof value === 'string' && TEXT_KEYS.has(key)) texts.push(value)
      if (typeof value === 'string' && (key === 'message' || key === 'detail')) message ??= value
      if (key === 'raw' && value) raw ??= typeof value === 'string' ? reasonIn(value, now) : readBody(value, now).message
      if (typeof value === 'object' && value !== null && depth < 5) visit(value, depth + 1)
    }
  }
  visit(body, 0)
  const error = (body as { error?: unknown }).error
  const hollow = raw !== undefined && message !== undefined && HOLLOW.test(message)
  return { text: texts.join('\n'), message: hollow ? raw : message ?? (typeof error === 'string' ? error : texts[0]), code, resetAt, behind: hollow }
}

// The raw answer is a text, a JSON written as a text, or a web page that says nothing.
function reasonIn(raw: string, now: number): string | undefined {
  const parsed = parseObject(raw)
  return parsed ? readBody(parsed, now).message ?? raw : /^\s*</.test(raw) ? undefined : raw
}

// ---------- reset time ----------

function plausible(at: number, now: number): number | undefined {
  return at > now && at <= now + LONGEST_RESET ? Math.round(at) : undefined
}

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: HOUR, d: DAY, w: 7 * DAY }
const DURATION = String.raw`\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)(?![a-z])`
const DURATIONS = String.raw`${DURATION}(?:(?:\s*,)?(?:\s*and)?\s*${DURATION})*`

function duration(text: string): number {
  let total = 0
  for (const [, amount, unit] of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const name = unit.toLowerCase()
    total += Number(amount) * UNIT_MS[name === 'ms' || name.startsWith('milli') ? 'ms' : name[0]]
  }
  return total
}

// Epoch seconds or milliseconds, seconds from now, "1m30s", HTTP and ISO dates.
function moment(value: unknown, now: number): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const number = Number(value)
  if (!Number.isNaN(number)) return plausible(number > 1e12 ? number : number > 1e9 ? number * 1000 : now + number * 1000, now)
  const text = String(value).trim()
  if (new RegExp(`^${DURATIONS}$`, 'i').test(text)) return plausible(now + duration(text), now)
  return plausible(Date.parse(text), now)
}

function retryAfter(headers: Headers, now: number): number | undefined {
  const ms = headers.get('retry-after-ms')
  return (ms === null ? undefined : plausible(now + Number(ms), now)) ?? moment(headers.get('retry-after'), now)
}

// These headers accompany healthy windows too, so exhausted ones win and otherwise the nearest reset is taken.
function windowReset(headers: Headers, now: number): number | undefined {
  const resets: { at: number, exhausted: boolean }[] = []
  headers.forEach((value, name) => {
    if (!/^(?:x-ratelimit-reset|anthropic-ratelimit-.+-reset$)/.test(name)) return
    const at = moment(value, now)
    if (at !== undefined) resets.push({ at, exhausted: Number(headers.get(name.replace('reset', 'remaining')) ?? 1) === 0 })
  })
  const exhausted = resets.filter(reset => reset.exhausted)
  if (exhausted.length) return Math.max(...exhausted.map(reset => reset.at))
  return resets.length ? Math.min(...resets.map(reset => reset.at)) : undefined
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const DATE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4})\b)?/i
const WEEKDAY = /\b(sun|mon|tue|wed|thu|fri|sat)(?:s|nes|rs|ur)?(?:day)?\b/i
const CLOCK = /\b(\d{1,2})(?::(\d\d))?(?::\d\d)?\s*([ap])\.?m\b|\b(\d{1,2}):(\d\d)\b/i
const ISO = /\b(\d{4})-(\d\d)-(\d\d)(?:(?:T|\s+(?:at\s+)?)(\d\d):(\d\d)(?::\d\d(?:\.\d+)?)?\s*(Z|[+-]\d\d:?\d\d)?)?/
const ZONE = /\b([A-Z][A-Za-z]+\/[A-Za-z_/+-]+|UTC|GMT)\b/

function textReset(text: string, now: number): number | undefined {
  const epoch = /(?:\||\bresets?(?: at)?:?\s+)(\d{13}|\d{10})\b/i.exec(text)
  if (epoch) return moment(epoch[1], now)
  const delay = new RegExp(String.raw`\b(?:(?:again|resets?|retry|available|access|refresh(?:es)?)\b[^\d\n]{0,20}\b(?:in|after)|wait)\s+(?:about\s+|~)?(${DURATIONS})`, 'i').exec(text)
  if (delay) return plausible(now + duration(delay[1]), now)
  for (const anchor of text.matchAll(/\b(?:resets?|again|until|available|access|refresh(?:es)?)\b/gi)) {
    const tail = text.slice(anchor.index + anchor[0].length).split(/[\n;]|\.\s/)[0].slice(0, 70)
    const at = calendar(tail, now)
    if (at !== undefined) return at
  }
  return undefined
}

function calendar(tail: string, now: number): number | undefined {
  const zone = knownZone(ZONE.exec(tail)?.[1])
  const iso = ISO.exec(tail)
  if (iso) {
    const [, year, month, day, hour = '0', minute = '0', offset] = iso
    if (offset) return plausible(Date.parse(`${year}-${month}-${day}T${hour}:${minute}:00${offset}`), now)
    return plausible(wallTime(zone, +year, +month - 1, +day, +hour, +minute), now)
  }

  const date = DATE.exec(tail)
  const rest = date ? tail.replace(date[0], ' ') : tail
  const weekday = WEEKDAY.exec(rest)
  const clock = CLOCK.exec(rest)
  if (!date && !weekday && !clock) return undefined
  const hour = clock ? clock[3] ? Number(clock[1]) % 12 + (clock[3].toLowerCase() === 'p' ? 12 : 0) : Number(clock[4]) : 0
  const minute = Number(clock?.[2] ?? clock?.[5] ?? 0)
  if (hour > 23 || minute > 59) return undefined

  const today = new Date(now + zoneOffset(zone, now))
  const year = today.getUTCFullYear()
  if (date) {
    const at = (year: number) => wallTime(zone, year, MONTHS.indexOf(date[1].toLowerCase()), Number(date[2]), hour, minute)
    if (date[3]) return plausible(at(Number(date[3])), now)
    return plausible(at(year), now) ?? plausible(at(year + 1), now)
  }
  const ahead = weekday ? (WEEKDAYS.indexOf(weekday[1].toLowerCase()) - today.getUTCDay() + 7) % 7 : 0
  const at = (days: number) => wallTime(zone, year, today.getUTCMonth(), today.getUTCDate() + days, hour, minute)
  return plausible(at(ahead), now) ?? plausible(at(ahead + (weekday ? 7 : 1)), now)
}

function knownZone(name: string | undefined): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  }
}

function zoneOffset(timeZone: string, at: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(at)
  const part = (type: string) => Number(parts.find(item => item.type === type)!.value)
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) - Math.floor(at / 1000) * 1000
}

function wallTime(zone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const wall = Date.UTC(year, month, day, hour, minute)
  const guess = wall - zoneOffset(zone, wall)
  return wall - zoneOffset(zone, guess)
}
