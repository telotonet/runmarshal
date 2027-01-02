import { Problem } from './registry.ts'
import { syncOne, monitor } from './monitor.ts'
import { observed } from './observers.ts'
import { counts, folderKey } from './external.ts'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { awaits, unbegun } from './accept.ts'
import { connections, drivers, sessionOf } from './agents/index.ts'
import { ONLY_SIGNED } from './agents/login.ts'
import { planModels } from './agents/plans.ts'
import { reapOrphans, sweepRuns } from './agents/process.ts'
import { addCost, spent } from './choice.ts'
import { classifyError } from './classify.ts'
import { accountOf, aiOf, candidates, configError, configWarnings, getConfig, healthKeys, loginOf, own, realPath, updateConfig, watchConfig } from './config.ts'
import { chatModels, findApi, freeModels, modelIn, siteOf } from './connect.ts'
import { spentWith, takenBack } from './course.ts'
import { criteriaOf, openSteps, resultOf, Several } from './crew.ts'
import { closedInside, forgetProjects, foundProjects } from './found.ts'
import type { ServedEvent } from './gateway/engine.ts'
import { boardOf } from './board.ts'
import { goalResult, goalView, inGoal } from './goal.ts'
import { aiName, buildGraph, waitsAnswer, wayOf } from './graph.ts'
import { managedFile, oneProject, samePlace } from './guard.ts'
import { capital, reasonText, remedy, serviceName, signIn, when } from './handoff.ts'
import { Health, readFailure } from './health.ts'
import type { Check } from './health.ts'
import { agentViews, chainViews, crewHidden, startHub, usageToday } from './hub.ts'
import { isKnowledgeUrl, projectInside } from './knowledge.ts'
import { keepDaysOf, limitsOf, SMALLEST_CONTEXT } from './limits.ts'
import { Live } from './live.ts'
import { Logins } from './logins.ts'
import { pastDeeds } from './memory.ts'
import { expandHome, paths } from './paths.ts'
import { permitOf, setPermit } from './permit.ts'
import { askFolder, Clones, newFolder, ownFolder, placeOf, shortPath, openPage, showFolder } from './places.ts'
import { agentAllowed, alsoOf, describe, linkedBans, livingLinks, modelAllowed, plainName, policyOf, resolveSelectors } from './policy.ts'
import type { Policy } from './policy.ts'
import { keepRatings, readRatings } from './ratings.ts'
import { ownRoles, ROLES } from './roles.ts'
import { redact, rememberSecrets, resolveSecret } from './secrets.ts'
import { addRole, lay, limitsIn, plainCrew, setCommon, setCrew, settingsOf, texts } from './settings.ts'
import { readText } from './setup/files.ts'
import { PRESETS } from './setup/presets.ts'
import { skillsRoute } from './skills.ts'
import { Office, OFFICE_ROUTES } from './office.ts'
import { Sources } from './sources.ts'
import { openStore } from './store.ts'
import type { Said, Store, TraceRow } from './store.ts'
import { helperRows, newsRow, rowOf, talkOf } from './talk.ts'
import { NAMELESS } from './words.ts'
import { calledBy, factsOf, findService, forgetFacts, isRecognized, mayUse, probe, put, ready, setApart, throughOf } from './through.ts'
import { GatewayError } from './types.ts'
import type { Ais, Area, Candidate, ChatEvent, ChatRequest, Config, CrewConfig, CrewNews, FailKind, Failure, FileDiff, Graph, Handover, Helper, JournalEntry, KnowledgeItem, Leg, LiveNode, ModelConfig, Place, ProviderConfig, RoleId, Session, TalkRow, Task, TaskState, Through } from './types.ts'
import { projects } from './jira.ts'
import { connectTracker, removeTracker, trackerOf, trackerViews } from './trackers.ts'
import { PageAccess, pageFile, pageMay, pageOnly, sameToken } from './ui.ts'
import { ChartError, listCharts, saveChart, removeChart } from './charts.ts'
import { dispatch } from './director.ts'
import { canvas, changeCanvas, direct } from './studio.ts'
import { accessOf, ProjectClosed } from './work.ts'

const BODY_LIMIT = 64 * 1024 * 1024
const LOGIN_LIMIT = 1024
const PAGE_LIMIT = 256 * 1024 // texts of the owner
const MAX_WAIT = 45
const TEST_MODELS = 20
const SECOND_OPINION_MS = 30_000
const CONNECT_TESTS = 5
const FREE_TESTS = 2 // a free plan counts the requests of a day, and a test is one of them
const CLOSED = 423 // a client knows by it that the owner has to be asked

export interface Protocol {
  parse(body: any): { request: ChatRequest, stream: boolean, meta?: unknown }
  respond(res: ServerResponse, events: AsyncGenerator<ChatEvent>, options: { model: string, stream: boolean, meta?: any }): unknown
}

export interface Submit {
  mission?: Task['mission']
  dir: string
  prompt: string
  team?: string
  first?: string
  check?: string
  worktree?: boolean
  seed?: any
  crew?: string
  mode?: 'auto' | 'solo'
  exclude?: string[]
}

export interface Deps {
  store: Store
  office?: Office
  addCrew?: (body: { project: string, name?: string, duty?: string }) => Promise<{ id: string, message: string }>
  health: Health
  live?: Live
  engine: { run(request: ChatRequest, options: { signal: AbortSignal, policy?: () => Policy, project?: string, instead?: () => string[], only?: () => string[] | undefined }): AsyncGenerator<ServedEvent> }
  protocols: { chat: Protocol, responses: Protocol, messages: Protocol }
  runner: {
    submit(input: Submit): Task | Promise<Task>
    submitGoal?(input: { crews: string[], goal: string, mission?: Task['mission'] }): Task | Promise<Task>
    ais(place: { project: string, crew?: string, knob?: Ais['choice'] }): Ais
    instead(step: string): string[]
    only(step: string): string[] | undefined
    mayPay(step: string): boolean
    stop(id: string): unknown
    resume(id: string): unknown
    switch(id: string, agent?: string): unknown
    say(id: string, text: string): unknown
    heal(key?: string): unknown
    failed(agent: string, failure: Failure): unknown
    undo(id: string): unknown
    accept(id: string, agreed: string[]): unknown
    reject(id: string): unknown
    handover(id: string): Promise<Handover>
    changes(id: string): Promise<string[] | undefined>
    diffs(id: string): Promise<FileDiff[] | undefined>
    tick(): unknown
  }
  callUpstream(candidate: Candidate, request: ChatRequest, signal: AbortSignal): AsyncGenerator<ChatEvent>
  logins?: Pick<Logins, 'look'>
  sources?: Pick<Sources, 'add' | 'change' | 'remove' | 'skip' | 'check' | 'view' | 'tick'>
  ratings?: Pick<ReturnType<typeof keepRatings>, 'ready'>
  mac?: { ask: typeof askFolder, show: typeof showFolder } // its own dialog and Finder
}

export interface Server { port: number, close(): Promise<void> }

export function ensureToken(): string {
  const file = paths().token
  try {
    const token = readFileSync(file, 'utf8').trim()
    if (token) return token
  } catch {}
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const token = randomBytes(32).toString('hex')
  writeFileSync(file, token, { mode: 0o600 })
  chmodSync(file, 0o600)
  return token
}

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// A rejected edit is the caller's mistake, and the config layer already explains it to the owner.
function change(fn: (raw: any) => void): Config {
  try {
    updateConfig(fn)
    // Read back at once: whoever watches the config knows the change before the caller does.
    return getConfig()
  } catch (error) {
    throw new HttpError(400, (error as Error).message)
  }
}

const STATUS: Partial<Record<FailKind, number>> = {
  rate: 429, quota: 429, billing: 402, auth: 401, overloaded: 529, timeout: 504, model: 404, context: 400, request: 400,
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage, max = BODY_LIMIT): Promise<any> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    // The rest is still drained so that the client gets the answer instead of a reset.
    if (size <= max) chunks.push(chunk)
  }
  if (size > max) throw new HttpError(413, 'Запрос слишком большой')
  if (!size) return {}
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (body && typeof body === 'object') return body
  } catch {}
  throw new HttpError(400, 'Тело запроса должно быть JSON-объектом')
}

const givenToken = (req: IncomingMessage): string =>
  (/^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? String(req.headers['x-api-key'] ?? '')).trim()

const LOCAL_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/i
const SHOW_MS = 3000
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i

const linkedTo = (store: Store, crew?: string): string[] => crew === undefined ? [] : store.linkedTo(crew).map(link => link.from)

// The policy is read anew at every use: it may change while a request waits for a model.
function scopeOf(store: Store, req: IncomingMessage): { project?: string, policy?: () => Policy } {
  const id = req.headers['x-baton-task']
  if (id) {
    const task = store.getTask(String(id))
    if (!task) throw new HttpError(403, 'Заголовок x-baton-task: нет такой задачи')
    return { project: task.project, policy: () => policyOf(getConfig(), { task, linked: alsoOf(store, task) }) }
  }
  const header = req.headers['x-baton-project']
  if (typeof header !== 'string' || !header) return {}
  // Node reads header bytes as latin1, while clients send paths in UTF-8.
  const project = Buffer.from(header, 'latin1').toString()
  return { project, policy: () => policyOf(getConfig(), { project }) }
}

function modelList(config: Config, policy = policyOf(config)) {
  const chains = Object.keys(config.chains).filter(name => candidates(config, name, policy).length)
  const direct = Object.entries(config.providers).filter(([, provider]) => provider.enabled !== false)
    .flatMap(([id, { models }]) => Object.keys(models).filter(model => modelAllowed(policy, id, model, models[model])).map(model => `${id}/${model}`))
  const data = [...chains, ...direct].map(id => ({
    id, object: 'model', created: 0, owned_by: 'baton', type: 'model', display_name: id, created_at: '1970-01-01T00:00:00Z',
  }))
  return { object: 'list', data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null }
}

function estimateTokens({ messages, tools }: ChatRequest): number {
  let chars = tools ? JSON.stringify(tools).length : 0
  for (const message of messages) {
    if (typeof message.content === 'string') chars += message.content.length
    else for (const part of message.content) chars += part.type === 'text' ? part.text.length : 6000
    chars += message.reasoning?.length ?? 0
    for (const call of message.toolCalls ?? []) chars += call.name.length + call.args.length
  }
  return Math.ceil(chars / 4)
}

// ---------- providers ----------

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i

function checkId(id: unknown): string {
  if (typeof id === 'string' && ID.test(id) && id !== 'baton') return id
  throw new HttpError(400, 'Имя: латинские буквы, цифры, точка, дефис, подчёркивание (имя baton занято)')
}

function authHeaders(provider: Pick<ProviderConfig, 'type' | 'headers'>, key?: string): Record<string, string> {
  if (provider.type === 'anthropic') return { ...(key && { 'x-api-key': key }), 'anthropic-version': '2023-06-01', ...provider.headers }
  return { ...(key && { authorization: `Bearer ${key}` }), ...provider.headers }
}

async function listModels(provider: Pick<ProviderConfig, 'type' | 'baseUrl' | 'headers'>, key?: string): Promise<{ id: string }[]> {
  const url = `${provider.baseUrl}${provider.type === 'anthropic' ? '/v1/models?limit=1000' : '/models'}`
  const fail = (reason: string) => {
    const safe = redact(key ? reason.replaceAll(key, '[скрыто]') : reason)
    return new HttpError(502, `Не удалось получить список моделей (${safe}). Проверьте адрес и ключ или перечислите модели сами`)
  }
  let body: any
  try {
    const response = await fetch(url, { headers: authHeaders(provider, key), redirect: 'error', signal: AbortSignal.timeout(15_000) })
    const text = await response.text()
    if (!response.ok) throw fail(`HTTP ${response.status}: ${text.slice(0, 200)}`)
    body = JSON.parse(text)
  } catch (error) {
    // The reason, such as a refused redirect, is in the cause; the message is only "fetch failed".
    const { message, cause } = error as Error & { cause?: Error }
    throw error instanceof HttpError ? error : fail(cause?.message || message)
  }
  const list = ([body, body?.data].find(Array.isArray) ?? []).filter((item: any) => typeof item?.id === 'string' && item.id)
  if (!list.length) throw fail('в ответе нет моделей')
  return list
}

function givenModels(models: unknown): Record<string, ModelConfig> | undefined {
  if (models === undefined) return undefined
  if (typeof models !== 'object' || !models) throw new HttpError(400, 'models: нужен список или объект моделей')
  const entries = Array.isArray(models)
    ? models.map(model => typeof model === 'string' ? [model, { id: model }] : [model?.id, model])
    : Object.entries(models).map(([key, model]) => [key, { id: key, ...model }])
  if (!entries.length) return undefined
  return Object.fromEntries(entries)
}

/** `sure`: what holds for a model even when the config says otherwise. */
async function addProvider(body: any, sure: (model: ModelConfig, name: string) => Partial<ModelConfig> = () => ({})): Promise<{ id: string, models: string[] }> {
  const id = checkId(body.id)
  const { providers } = getConfig()
  const current = own(providers, id)
  // The key of every provider lies in keys/<id>: the disk ignores letter case, and keys/hub belongs to the hub.
  const twin = Object.keys(providers).find(other => other !== id && other.toLowerCase() === id.toLowerCase())
  if (twin) throw new HttpError(400, `Уже есть провайдер ${twin}: имена не должны отличаться только регистром букв`)
  if (id.toLowerCase() === 'hub') throw new HttpError(400, 'Имя hub занято: под ним хранится ключ хаба')
  const preset = Object.hasOwn(PRESETS, id) ? PRESETS[id] : undefined
  const type = body.type ?? current?.type ?? preset?.type ?? 'openai'
  const baseUrl = String(body.baseUrl ?? current?.baseUrl ?? preset?.baseUrl ?? '').replace(/\/+$/, '')
  if (!baseUrl) throw new HttpError(400, `Для ${id} нет готового адреса: укажите baseUrl`)
  const key = typeof body.key === 'string' ? body.key.trim() : ''
  // A stored key must never follow the provider to a new address.
  if (!key && current?.key && baseUrl !== current.baseUrl) throw new HttpError(400, 'Адрес меняется: передайте ключ заново')
  const stored = !key && current?.key ? resolveSecret(current.key) : undefined
  const models = givenModels(body.models) ?? Object.fromEntries((await listModels({ type, baseUrl, headers: current?.headers }, key || stored)).map(item => [item.id, modelIn(item)]))

  const file = join(paths().keys, id)
  const fresh = join(paths().keys, `.${id}.new`)
  const ref = key ? `file:${file}` : current?.key
  try {
    if (key) {
      mkdirSync(paths().keys, { recursive: true, mode: 0o700 })
      writeFileSync(fresh, key, { mode: 0o600 })
    }
    change(raw => {
      const previous = (raw.providers ??= {})[id]
      const merged = Object.fromEntries(Object.entries(models).map(([name, model]) => [name, { ...model, ...previous?.models?.[name], ...sure(model, name) }]))
      raw.providers[id] = { ...previous, type, baseUrl, ...(ref && { key: ref }), models: { ...previous?.models, ...merged } }
    })
    // Only an accepted config may replace the key that works now.
    if (key) renameSync(fresh, file)
  } finally {
    rmSync(fresh, { force: true })
  }
  return { id, models: Object.keys(models) }
}

function removeProvider(id: string, runner: Deps['runner']): void {
  const provider = own(getConfig().providers, id)
  if (!provider) throw new HttpError(404, `Нет провайдера ${id}`)
  runner.heal(`provider:${id}`)
  change(raw => {
    delete raw.providers[id]
    for (const [name, items] of Object.entries<string[]>(raw.chains ?? {})) raw.chains[name] = items.filter(item => !item.startsWith(`${id}/`))
  })
  if (provider.key === `file:${join(paths().keys, id)}`) rmSync(join(paths().keys, id), { force: true })
}

async function testModel(deps: Deps, provider: string, model: string, checks: Check[], waitMs = 120_000) {
  const config = getConfig().providers[provider]
  const request: ChatRequest = {
    model: `${provider}/${model}`,
    messages: [{ role: 'user', content: 'Call the ping tool with ok set to true.' }],
    tools: [{ name: 'ping', description: 'Connectivity check', parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } }],
    maxTokens: 1024,
  }
  const started = Date.now()
  let called = false
  let error: { kind: string, message: string } | undefined
  let failed: Failure | undefined
  try {
    const events = deps.callUpstream({ provider, model, config, spec: config.models[model] }, request, AbortSignal.timeout(waitMs))
    for await (const event of events) called ||= event.type === 'tool'
    if (!called) error = { kind: 'unknown', message: 'модель ответила без вызова инструмента' }
  } catch (thrown) {
    failed = classifyError(thrown)
    error = { kind: failed.kind, message: redact(failed.message) }
  }
  checks.push({ model, at: started, answered: !failed, failure: failed && { ...failed, message: redact(failed.message) } })
  return { model, ok: !error, ms: Date.now() - started, error }
}

// A forbidden model is not called even for a test.
function allowedModels(provider: string): (model: string) => boolean {
  const config = getConfig()
  const policy = policyOf(config)
  return model => modelAllowed(policy, provider, model, config.providers[provider].models[model])
}

async function testProvider(deps: Deps, id: string, { model: only, one }: { model?: string, one?: boolean }) {
  const config = own(getConfig().providers, id)
  if (!config) throw new HttpError(404, `Нет провайдера ${id}`)
  if (only && !own(config.models, only)) throw new HttpError(404, `Нет модели ${only}`)
  const names = (only ? [only] : Object.keys(config.models)).filter(allowedModels(id))
  if (only && !names.length) throw new HttpError(400, `Модель ${only} запрещена`)
  const results: Awaited<ReturnType<typeof testModel>>[] = []
  const checks: Check[] = []
  const talking = names.filter(name => chatModels([config.models[name].id]).length)
  const picked = one ? [...talking, ...names].slice(0, 1) : names.slice(0, TEST_MODELS)
  for (const model of picked) results.push(await testModel(deps, id, model, checks))
  await judge(deps, id, checks)
  return { results, skipped: one ? 0 : Math.max(0, names.length - TEST_MODELS) }
}

// Before the whole service is called unfit, one more of its models is asked: the refusal may be about the first alone. A refusal costs nothing.
async function judge(deps: Deps, id: string, checks: Check[]): Promise<void> {
  if (checks.some(({ failure }) => failure?.scope === 'provider') && !checks.some(({ answered }) => answered)) {
    const { models } = getConfig().providers[id] ?? { models: {} }
    const other = Object.keys(models).filter(allowedModels(id)).find(name => chatModels([models[name].id]).length && !checks.some(({ model }) => model === name))
    if (other !== undefined) await testModel(deps, id, other, checks, SECOND_OPINION_MS)
  }
  deps.health.checked(id, checks)
  deps.runner.tick() // somebody may be waiting for this very service
}

const names = (value: unknown, field: string): string[] | undefined => {
  if (value === undefined) return undefined
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value
  throw new HttpError(400, `${field}: нужен список строк`)
}

// A second key of a service that works is a second account, and both stay. Only a refused key is replaced.
function freeId({ health }: Deps, id: string, key: string): string {
  const { providers } = getConfig()
  for (let number = 2, name = id; ; name = `${id}-${number++}`) {
    const current = own(providers, name)
    if (!current?.key || !key || resolveSecret(current.key) === key) return name
    if (health.rows().some(row => row.key === `provider:${name}` && row.state === 'down' && row.kind === 'auth')) return name
  }
}

// Two keys of one service sent at once must not take one name: the second would replace the first.
let adding: Promise<unknown> = Promise.resolve()
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const turn = adding.then(work)
  adding = turn.catch(() => {})
  return turn
}

// "Here is a link and a key, do the rest": the answer tells an agent in `status` and `message` what to do next.
async function connect(deps: Deps, body: any) {
  if (typeof body.url !== 'string' || !URL.canParse(/^https?:\/\//i.test(body.url) ? body.url : `https://${body.url}`)) throw new HttpError(400, 'url: нужна любая ссылка на сервис')
  if (body.type !== undefined && !['openai', 'anthropic'].includes(body.type)) throw new HttpError(400, 'type: openai или anthropic')
  const key = typeof body.key === 'string' ? body.key.trim() : ''
  const wanted = names(body.models, 'models')
  const chain = body.chain === undefined ? undefined : checkId(body.chain)
  const { free, trains, tokensPerMinute } = body
  for (const field of ['free', 'trains'] as const) if (body[field] !== undefined && typeof body[field] !== 'boolean') throw new HttpError(400, `${field}: нужно true или false`)
  if (tokensPerMinute !== undefined && !(Number.isInteger(tokensPerMinute) && tokensPerMinute > 0)) throw new HttpError(400, 'tokensPerMinute: нужно целое число токенов')

  const { state: status, detail, tried, ...found } = await findApi({ url: body.url, key, type: body.type })
  const { providers } = getConfig()
  const host = found.baseUrl && siteOf(new URL(found.baseUrl).hostname)
  const same = Object.keys(providers).find(id => providers[id].baseUrl === found.baseUrl)
    ?? Object.keys(providers).find(id => siteOf(new URL(providers[id].baseUrl).hostname) === host && providers[id].type === found.type && !/^local-/.test(found.id))
  const name = () => body.id === undefined ? freeId(deps, same ?? found.id, key) : checkId(body.id)
  const answer = { status, id: name(), type: found.type, baseUrl: found.baseUrl, tried }
  if (status === 'not_found') return { ...answer, message: 'Адрес API не найден. Найдите его в документации сервиса и передайте в url' }
  if (status === 'bad_key') return { ...answer, message: `Адрес API найден, но сервис не принял ключ (${detail}). Нужен полный ключ: часто сервис показывает его целиком только при создании, а в списке видно лишь начало` }
  if (status === 'no_list' && !wanted?.length) return { ...answer, message: `Ключ принят, но списка моделей сервис не даёт (${detail}). Найдите имена моделей в документации и передайте в models` }

  let models: string[] | Record<string, ModelConfig> | undefined = status === 'no_list' ? wanted : undefined
  if (free && status === 'ok') {
    const current = own(providers, answer.id)
    const list = await listModels({ type: found.type, baseUrl: found.baseUrl, headers: current?.headers }, key || (current?.baseUrl === found.baseUrl && current.key ? resolveSecret(current.key) : undefined))
    const costless = freeModels(list)
    // Whose prices nobody knows is free only by the word of the agent, who has read about the plan.
    if (!costless && !wanted?.length) {
      return { ...answer, status: 'no_prices', models: list.map(({ id }) => id), message: 'Ключ принят, но цен в списке моделей этот сервис не даёт, поэтому ничего не добавлено. Узнайте в его документации, бесплатен ли тариф и сколько токенов в минуту он даёт. Потом подключите ещё раз: назовите модели и этот предел' }
    }
    const from = costless ?? Object.fromEntries(list.map(item => [item.id, modelIn(item)]))
    models = wanted?.length ? Object.fromEntries(wanted.filter(name => own(from, name)).map(name => [name, from[name]])) : from
    if (!Object.keys(models).length) {
      return { ...answer, status: 'no_free', message: `Ничего не добавлено. ${!costless ? `Таких моделей у сервиса нет: ${wanted!.join(', ')}` : `${wanted?.length ? 'Среди названных нет' : 'У сервиса нет'} бесплатных моделей, которые умеют инструменты и держат от ${SMALLEST_CONTEXT / 1000} тысяч токенов`}` }
    }
  }

  // What is said here is newer than what the config remembers.
  const sure = ({ context }: ModelConfig, name: string): Partial<ModelConfig> => wanted?.length && !wanted.includes(name) ? {} : {
    ...(free && { cost: { input: 0, output: 0 } }), ...(trains !== undefined && { trains }), ...(tokensPerMinute && { context: Math.min(tokensPerMinute, context ?? Infinity) }),
  }
  const marks = (id: string) => { const models = own(getConfig().providers, id)?.models ?? {}; return new Set(Object.keys(models).filter(name => models[name].trains).map(name => `${id}/${name}`)) }
  const queued = (chain: string, item: string) => !!own(getConfig().chains, chain)?.includes(item)
  const common = getConfig().defaultChain
  let gone: string[] = []
  const added = await inTurn(async () => {
    const id = name(), before = marks(id)
    const added = await addProvider({ id, type: found.type, baseUrl: found.baseUrl, key, models }, sure)
    // The common queue works without the word of the owner, so whoever is found to learn from the requests leaves it before the next request.
    gone = chain === common ? [] : [...marks(id)].filter(item => !before.has(item) && queued(common, item))
    if (gone.length) change(raw => { raw.chains[common] = raw.chains[common].filter((item: string) => !gone.includes(item)) })
    return added
  })
  const { id } = added
  deps.runner.heal(`provider:${id}`)
  const missing = wanted?.filter(name => !added.models.includes(name)) ?? []
  const picked = (wanted?.filter(name => added.models.includes(name)) ?? chatModels(added.models)).filter(allowedModels(id)).slice(0, free ? FREE_TESTS : CONNECT_TESTS)
  const checks: Check[] = []
  const tests = await Promise.all(picked.map(model => testModel(deps, id, model, checks)))
  await judge(deps, id, checks)
  const working = tests.filter(result => result.ok).map(result => `${id}/${result.model}`)
  // The mark may be older than this call. Only `trains` and a chain said together are the word of the owner.
  const learners = working.filter(item => marks(id).has(item))
  const placed = chain ? working.filter(item => trains || !learners.includes(item)) : []
  if (chain && placed.length) {
    change(raw => {
      const items: string[] = (raw.chains ??= {})[chain] ??= []
      items.push(...placed.filter(item => !items.includes(item)))
    })
  }
  const apart = chain ? learners.filter(item => !queued(chain, item)) : []
  const stays = learners.filter(item => !placed.includes(item) && Object.keys(getConfig().chains).some(chain => queued(chain, item)))
  const message = [
    `${id}: ${free ? 'бесплатных моделей' : 'моделей'} ${added.models.length}, проверено ${tests.length}, работает ${working.length}`,
    missing.length && `${free ? 'нет у сервиса или не бесплатны' : 'нет у сервиса'}: ${missing.join(', ')}`,
    tokensPerMinute < SMALLEST_CONTEXT && `в минуту сервис даёт ${tokensPerMinute} токенов, а агенту нужно от ${SMALLEST_CONTEXT}, поэтому команды такие модели не возьмут, они годятся только для коротких запросов`,
    placed.length ? `в цепочке ${chain}: ${placed.join(', ')}` : working.length && !apart.length && !stays.length && 'в цепочки ничего не добавлено',
    apart.length && `не поставлены в цепочку ${chain}, их сервис учится на запросах: ${apart.join(', ')}`,
    gone.length && `убраны из общей цепочки ${common}, их сервис учится на запросах: ${gone.join(', ')}`,
    ...Object.keys(getConfig().chains).map(chain => { const here = stays.filter(item => queued(chain, item)); return here.length && `учатся на запросах, но стоят в цепочке ${chain}: ${here.join(', ')}` }),
  ].filter(Boolean).join('; ')
  return { ...answer, id, models: added.models, tests, chain: placed.length ? chain : undefined, ...(apart.length && { apart }), ...(stays.length && { stays }), message }
}

// ---------- through opencode ----------

async function through({ health, ratings }: Deps, fresh?: boolean): Promise<Through> {
  try {
    const [facts] = await Promise.all([factsOf(fresh), ratings?.ready()])
    const config = getConfig(), all = throughOf(config, facts)
    const rests = (agent: string) => health.until(healthKeys(agent, config.agents[agent]))
    return { ...all, items: all.items.map(item => { const until = item.on && item.agent ? rests(item.agent) : undefined; return until === undefined ? item : { ...item, rests: when(until) } }) }
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException
    return { items: [], gateway: [], error: code === 'ENOENT' ? 'opencode не установлен. Скажите своему агенту «поставь opencode»' : `opencode не ответил: ${redact(message.split('\n')[0]).slice(0, 200)}` }
  }
}

// The caller only picks from what opencode has shown, so the page may do it too: no command and no address comes from outside.
async function setThrough(deps: Deps, { service, on, model, apart }: any) {
  if (typeof service !== 'string' || !service.trim()) throw new HttpError(400, 'service: какой сервис opencode')
  let all = await through(deps)
  let item = findService(all, service)
  // The owner may have signed in a minute ago.
  if (on !== false && item?.state !== 'signed') item = findService(all = await through(deps, true), service)
  if (all.error) throw new HttpError(409, all.error)
  // Nobody has signed in there yet, so opencode does not name it.
  if (!item && ONLY_SIGNED.includes(calledBy(service))) throw new HttpError(409, `${serviceName(calledBy(service))}: ${signIn({ type: 'opencode', model: `${calledBy(service)}/` })}`)
  if (!item) throw new HttpError(404, `opencode не знает «${service}». Есть: ${all.items.filter(({ state }) => state === 'signed').map(({ name }) => name).join(', ') || 'ничего не подключено'}`)
  const { id, name } = item
  const answer = async (status: string, message: string, more = {}) => ({ status, service: id, message, ...more, through: await through(deps) })

  if (on === false || typeof apart === 'boolean') {
    if (!item.agent) throw new HttpError(409, `${name} не подключён`)
    change(raw => { if (on === false) raw.agents[item.agent!].enabled = false; else setApart(raw, item.agent!, id, apart) })
    deps.runner.tick()
    return answer('ok', on === false ? `${name} отключён` : apart ? `${name}: считаю лимит отдельно` : `${name}: лимит общий с «${item.wallet}»`)
  }
  if (item.state === 'blocked') throw new HttpError(409, `${name}: ${item.why}`)
  const picked = model ?? item.model
  if (picked === undefined) return answer('choose', `Нужно выбрать модель для ${name}`, { models: item.models, marks: item.marks })
  if (!item.models.includes(picked)) throw new HttpError(400, `У ${name} нет модели ${picked}. Есть: ${item.models.join(', ')}`)
  if (!mayUse(getConfig(), `${id}/${picked}`)) throw new HttpError(400, `Модель ${picked} вы запретили в «Кого не использовать»`)
  const failure = await inTurn(() => probe(`${id}/${picked}`))
  if (failure && !isRecognized(failure)) {
    // It has worked before, so everybody has to know that it does not now.
    if (item.agent && failure.kind === 'auth') deps.runner.failed(item.agent, failure)
    // A service without a sign-in answers with a refusal of its own, and the owner needs only the way out.
    return answer('failed', `Не подключено. ${name}: ${failure.kind === 'auth' ? remedy(failure.message, { type: 'opencode', model: `${id}/` }) : reasonText(failure)}`)
  }
  let agent = ''
  const facts = await factsOf()
  const config = change(raw => { agent = put(raw, getConfig(), facts, id, picked) })
  deps.runner.heal(`agent:${agent}`)
  if (failure) deps.health.fail(`account:${accountOf(agent, config.agents[agent])}`, failure)
  deps.runner.tick()
  return answer('ok', failure ? `${name} подключён, но сейчас ${reasonText(failure)}. Включится сам` : `${name} подключён, ${picked} ответила`, { agent, model: picked })
}

function providerViews(config: Config, health: Health) {
  const rows = health.rows()
  return Object.entries(config.providers).map(([id, provider]) => ({
    id, name: provider.name ?? id, type: provider.type, baseUrl: provider.baseUrl, enabled: provider.enabled !== false,
    hasKey: !!provider.key, models: Object.keys(provider.models),
    health: rows.filter(row => row.key === `provider:${id}` || row.key.startsWith(`model:${id}/`)),
  }))
}

function state({ store, health }: Deps) {
  const config = getConfig()
  const active = (['queued', 'running', 'waiting'] as const).flatMap(name => store.listTasks({ state: name, top: true }))
  const recent = store.listTasks({ limit: 30, top: true }).filter(task => !active.some(other => other.id === task.id))
  const broken = configError()
  return {
    tasks: [...active, ...recent].map(sealed),
    agents: agentViews(config, store, health),
    teams: config.teams,
    defaultTeam: config.defaultTeam,
    chains: chainViews(config, health),
    providers: providerViews(config, health),
    health: health.rows(),
    limits: store.limits(),
    usage: usageToday(store),
    events: store.events(50),
    warnings: [...broken ? [broken] : [], ...configWarnings(config)],
  }
}

// ---------- crews ----------

const optionalText = (value: unknown, field: string): string | undefined => {
  if (value === null) return ''
  if (value === undefined || typeof value === 'string') return value?.trim()
  throw new HttpError(400, `${field}: нужна строка`)
}

function selectors(value: unknown, field: string, current?: string[]): string[] {
  try {
    return resolveSelectors(getConfig(), names(value, field) ?? [], current)
  } catch (error) {
    throw error instanceof HttpError ? error : new HttpError(400, (error as Error).message)
  }
}

function crewOf(id: unknown): CrewConfig {
  const crew = typeof id === 'string' ? own(getConfig().crews, id) : undefined
  if (!crew) throw new HttpError(404, 'Этой команды больше нет на графе')
  return crew
}

function crewFolder(value: unknown): string {
  const path = typeof value === 'string' ? expandHome(value) : ''
  if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new HttpError(400, 'project: нужен полный путь к существующей папке')
  const project = realpathSync.native(path)
  // The guard keeps other agents from editing the folder of a crew, and here it would be everything the owner has.
  if (`${realpathSync.native(homedir())}/`.startsWith(project === '/' ? '/' : `${project}/`)) throw new HttpError(400, 'Это не папка проекта, а вся домашняя папка. Назовите папку проекта')
  return project
}

const crewsAt = (project: string) => Object.entries(getConfig().crews).filter(([, crew]) => samePlace(crew.project, project))

// The tasks of a deleted crew keep its id, so a new one never takes it.
function newCrewId(store: Store, ...names: string[]): string {
  const base = names.map(name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)).find(Boolean) ?? 'crew'
  for (let number = 1; ; number++) {
    const id = number === 1 ? base : `${base}-${number}`
    if (!(id in getConfig().crews) && !store.listTasks({ crew: id, limit: 1 }).length) return id
  }
}

function crewAnswer(store: Store, id: string) {
  const config = getConfig()
  const policy = policyOf(config, { crew: id, linked: linkedTo(store, id) })
  return { id, crew: plainCrew(config.crews[id]), ...(policy.work?.closed && { locked: true }), message: describe(config, policy) }
}

const crewFields = (body: any) => ({ name: optionalText(body.name, 'name'), duty: optionalText(body.duty, 'duty'), check: optionalText(body.check, 'check'), prepare: optionalText(body.prepare, 'prepare') })

// An empty text clears the field, a missing one leaves it alone.
function patchCrew(id: string, fields: Partial<Record<keyof CrewConfig, unknown>>): void {
  change(raw => lay((raw.crews ??= {})[id] ??= {}, texts(fields)))
}

// A project of a company that the settings do not know yet is found only by a look at the disk.
async function noClosedInside(items: unknown, saved: KnowledgeItem[] = []): Promise<void> {
  for (const { name, where } of Array.isArray(items) ? items.filter(item => typeof item?.where === 'string') : []) {
    if (isKnowledgeUrl(where) || saved.some(item => item.where === where.trim())) continue
    const [closed] = await closedInside(getConfig(), realPath(expandHome(where.trim())))
    if (closed) throw new HttpError(400, `Материал «${name}»: ${projectInside(closed)}`)
  }
}

function checkLimits(limits: object): object | undefined {
  try {
    return limitsIn(limits)
  } catch (error) {
    throw new HttpError(400, (error as Error).message)
  }
}

// An adviser may call an AI by its name or by its id in the table.
function adviceIn({ runner }: Deps, project: string, value: unknown): { advice?: CrewConfig['advice'], lost: string[] } {
  if (value === undefined || value === null) return { lost: [] }
  if (typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'advice: нужен объект вида {"builder": {"ai": "сервис/модель", "why": "причина"}}')
  const { offers } = runner.ais({ project })
  const advice: NonNullable<CrewConfig['advice']> = {}, lost: string[] = []
  for (const [role, said] of Object.entries(value as Record<string, any>)) {
    if (!Object.hasOwn(ROLES, role)) throw new HttpError(400, `advice: нет роли ${role}. Есть: ${Object.keys(ROLES).join(', ')}`)
    const { ai: word, why } = typeof said === 'string' ? { ai: said, why: undefined } : said ?? {}
    const same = (name: string) => typeof word === 'string' && name.toLowerCase() === word.trim().toLowerCase()
    const offer = offers.find(({ ai, name }) => same(ai) || same(name))
    if (offer) advice[role as RoleId] = { ai: offer.ai, why: typeof why === 'string' && why.trim() ? why.trim().slice(0, 300) : 'подходит этому проекту' }
    else lost.push(String(word))
  }
  return { ...(Object.keys(advice).length && { advice }), lost }
}

// What is wrong with a request of the owner is said in his words.
function asked<T>(work: () => T): T {
  try {
    return work()
  } catch (error) {
    throw error instanceof HttpError ? error : new HttpError(400, (error as Error).message)
  }
}

const PAGE_CREW = ['project', 'name', 'duty', 'check', 'choice', 'only'], PAGE_TASK = ['crew', 'prompt', 'mode', 'worktree', 'first']
const KNOBS: Ais['choice'][] = ['off', 'save', 'wise', 'best']

// The page gives only what its own forms have.
function fromPage(body: any, fields: string[]): any {
  if (Object.keys(body).some(key => !fields.includes(key))) throw new HttpError(403, 'Со страницы этого сделать нельзя')
  return body
}

/** Only these AIs do all the work: a queue of every role, stronger than any choice. */
function onlyThese(value: unknown, exclude: string[], crew?: string): CrewConfig['roles'] {
  const only = names(value, 'only')
  if (!only) return undefined
  if (!only.length) throw new HttpError(400, 'only: нужен хотя бы один ИИ')
  const config = getConfig(), policy = policyOf({ ...config, exclude: [...config.exclude, ...exclude] })
  for (const id of only) {
    const ai = aiOf(config, id)
    if (!ai) throw new HttpError(400, `Нет ИИ ${id}`)
    if (ai.config.enabled === false || !agentAllowed(config, policy, id)) throw new HttpError(400, `${ai.config.name ?? id} выключен или запрещён`)
  }
  return Object.fromEntries([...Object.keys(ROLES), ...ownRoles(config, crew).map(({ id }) => id)].map(role => [role, { agents: [...new Set(only)] }]))
}

// `fresh`: the page makes a new crew and never changes another one by its name.
async function saveCrew(deps: Deps, body: any, fresh = false) {
  const { store, runner } = deps
  // Everything after this goes without a pause, or two requests would take one id.
  await deps.ratings?.ready()
  const project = fresh ? asked(() => ownFolder(body.project)) : crewFolder(body.project)
  const { name, ...fields } = crewFields(body)
  const here = crewsAt(project)
  const [same] = name ? here.find(([, crew]) => crew.name.toLowerCase() === name.toLowerCase()) ?? [] : here[0] ?? []
  const access = accessOf(getConfig(), project)
  if (access?.refused) throw new HttpError(400, access.closed!)
  const twin = here.find(([, crew]) => crew.name.toLowerCase() === (name || basename(project)).toLowerCase())
  if (fresh && /[\u0000-\u001f\u007f]/.test(name ?? '')) throw new HttpError(400, 'Имя команды: одна строка')
  if (fresh && twin) throw new HttpError(409, `В этой папке уже есть команда «${twin[1].name}». Назовите иначе`)
  const known = fresh ? undefined : same
  const id = known ?? newCrewId(store, name ?? '', basename(project))
  const { advice, lost } = adviceIn(deps, project, body.advice)
  const current = known ? getConfig().crews[known].exclude ?? [] : []
  // Naming the crew once more must not lift a ban.
  const exclude = [...new Set([...current, ...selectors(body.exclude, 'exclude')])]
  // A new crew chooses its AIs by itself. One that has worked before goes on as it did, until somebody asks for the choice.
  const said = (known === undefined ? undefined : getConfig().crews[known].limits?.choice) ?? getConfig().limits?.choice
  const choice = body.choice ?? (said === undefined && (advice || !known) ? 'wise' : undefined)
  const roles = onlyThese(body.only, exclude, known)
  patchCrew(id, { ...fields, advice, roles, limits: checkLimits({ choice, money: body.money }), ...(!known && { name: name || basename(project), project }), ...(exclude.length && { exclude }) })
  // Whoever is forbidden now must stop at once.
  runner.tick()
  const mates = known ? undefined : introduce(store, id)
  const ais = runner.ais({ project, crew: id })
  // Advised and forbidden by the same words.
  lost.push(...Object.values(advice ?? {}).map(({ ai }) => ai).filter(ai => !ais.offers.some(offer => offer.ai === ai)))
  return { ...crewAnswer(store, id), created: !known, ais, ...(lost.length && { lost }), ...(mates && { mates }) }
}

/** Links a crew with the others of its project, once in its life: what the owner parts later stays parted. Says it in one phrase. */
function introduce(store: Store, id: string): string | undefined {
  const { crews } = getConfig()
  if (store.introduced().includes(id)) return undefined
  const mates = Object.keys(crews).filter(other => other !== id && oneProject(crews[other].project, crews[id].project))
  store.atomic(() => {
    const links = store.links()
    for (const other of mates) {
      // The owner has already said how these two know each other.
      if (links.some(({ from, to }) => (from === id && to === other) || (from === other && to === id))) continue
      for (const [from, to] of [[id, other], [other, id]]) store.addLink({ id: randomBytes(6).toString('hex'), from, to, note: 'Один проект', createdAt: Date.now(), auto: true })
    }
    store.introduce(id)
  })
  const living = livingLinks(getConfig(), store)
  const whole = (other: string) => living.filter(({ from, to }) => (from === id && to === other) || (from === other && to === id)).length > 1
  const list = (ids: string[]) => ids.map(other => `«${crews[other].name}»`).join(', ')
  const [near, far] = [mates.filter(whole), mates.filter(other => !whole(other))]
  return [near.length && `Это один проект с ${list(near)}: команды в курсе дел друг друга.`,
    far.length && `В том же проекте ${list(far)}, но запреты разные, поэтому команды не связаны полностью. Свяжите сами, если запреты могут стать общими.`].filter(Boolean).join(' ') || undefined
}

// ---------- places on the graph ----------

type Spots = Record<string, [number, number]>
const FAR = 1e6, SPOTS = 2000

// Whoever is gone by now is left out: another page may have removed the crew a moment ago.
function spotsIn(value: unknown, field: string): Spots {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, `${field}: нужен объект вида {"команда": [x, y]}`)
  const all = Object.entries(value), config = getConfig()
  if (all.length > SPOTS) throw new HttpError(400, `${field}: не больше ${SPOTS} мест`)
  for (const [id, at] of all) {
    if (id.length > 300 || !Array.isArray(at) || at.length !== 2 || !at.every(part => Number.isFinite(part) && Math.abs(part) <= FAR)) throw new HttpError(400, `${field}: место это два числа до ${FAR}`)
  }
  return Object.fromEntries(all.filter(([id]) => id.startsWith('resource:') ? aiOf(config, id.replace(/^resource:(?:agent:|model:)?/, '')) : Object.hasOwn(config.crews, id.split('/')[0]))) as Spots
}

// Only of those who are on the graph now.
function placesFor(store: Store, { crews, sources = [], spare }: Graph): NonNullable<Graph['places']> {
  const here = new Set([...crews.flatMap(({ id, members }) => [id, ...members.map(member => `${id}/${member.id}`)]), ...sources.map(({ id, crew }) => `${crew}/source:${id}`), ...spare.ais.map(({ id }) => `resource:${id}`)])
  return Object.fromEntries(Object.entries(store.places()).filter(([id]) => here.has(id)))
}

// The answer of the owner about a work project: whom it may be shown to.
function permitCrew({ store, runner }: Deps, id: string, body: any) {
  const { refused, services } = permitOf(getConfig(), id)
  if (refused) throw new HttpError(400, accessOf(getConfig(), crewOf(id).project)!.closed!)
  const allow = names(body.allow, 'allow')
  const unknown = allow?.find(name => !services.some(service => service.id === name))
  if (unknown !== undefined) throw new HttpError(400, `Нет сервиса ${unknown}`)
  for (const field of ['tell', 'work'] as const) if (body[field] !== undefined && typeof body[field] !== 'boolean') throw new HttpError(400, `${field}: нужно true или false`)
  const answer = { allow, tell: body.tell, work: body.work }
  change(raw => setPermit(raw, getConfig(), id, answer))
  store.addEvent({ at: Date.now(), kind: 'permit', text: `Владелец ответил о рабочем проекте «${crewOf(id).name}»`, data: { crew: id, ...answer } })
  // Whoever may not see it any more must stop at once.
  runner.tick()
  return crewAnswer(store, id)
}

// The answer names the standing works that are gone with it: they cannot be brought back.
function removeCrew({ store, sources }: Deps, id: string): { ok: true, duties?: string[] } {
  crewOf(id)
  // An agent that only looks for new work holds nobody: it is stopped together with its source.
  const busy = (['running', 'waiting', 'queued'] as const).some(state => store.listTasks({ state, crew: id, top: true, limit: 1 }).length)
  if (busy) throw new HttpError(409, 'У команды есть незаконченная задача. Сначала остановите её')
  const tasks = store.listTasks({ crew: id, top: true })
  if (tasks.some(({ asks }) => asks === 'answer')) throw new HttpError(409, 'Команда ждёт вашего ответа. Сначала ответьте или нажмите «Не продолжать»')
  if (tasks.some(awaits)) throw new HttpError(409, 'Работа этой команды ещё ждёт приёмки. Сначала примите её или отклоните')
  const goal = store.listTasks({ top: true, looks: true }).find(task => inGoal(task, id))
  if (goal) throw new HttpError(409, `Команда участвует в общем деле «${goal.title}». Сначала закончите его или отклоните`)
  // A ticket may be the only thing that hides the crew, so it is asked before the tickets are forgotten.
  const work = crewHidden(getConfig(), store, id)
  // Shown and not begun: another crew has to find these anew.
  for (const { id: task, asks } of tasks) if (asks === 'start') store.forgetTicket(task)
  const duties = Object.entries(getConfig().sources).filter(([, { crew }]) => crew === id)
  for (const [source] of duties) sources?.remove(source)
  change(raw => { delete raw.crews[id] })
  store.forgetCrew(id)
  for (const area of store.areas()) if (area.crews.includes(id)) store.putArea({ ...area, crews: area.crews.filter(crew => crew !== id), ...(work && { work }) })
  return { ok: true, ...(duties.length && { duties: duties.map(([, { name }]) => name) }) }
}

/** The words of the owner to several crews at once. They are a part of a task, so whoever has none does not get them. */
function sayTo({ store, runner }: Deps, ids: string[], text: string) {
  ids.forEach(crewOf)
  const at = ids.map(crew => ({ crew, task: (['running', 'waiting', 'queued'] as const).flatMap(state => store.listTasks({ state, crew, top: true }).at(-1) ?? [])[0]?.id }))
  const heard = at.filter((one): one is { crew: string, task: string } => one.task !== undefined), idle = at.filter(({ task }) => task === undefined).map(({ crew }) => crew)
  const list = (ids: string[]) => ids.map(id => `«${crewOf(id).name}»`).join(', ')
  if (!heard.length) throw new HttpError(409, 'Сейчас ни одна из этих команд не работает. Дайте им задачу')
  for (const { task } of heard) runner.say(task, text)
  return { heard, idle, message: `Услышат: ${list(heard.map(({ crew }) => crew))}.${idle.length ? ` Сейчас ничего не делают и не услышат: ${list(idle)}.` : ''}` }
}

// ---------- outlines ----------

function saveArea({ store }: Deps, body: any, id?: string) {
  const old = id === undefined ? undefined : store.areas().find(area => area.id === id)
  if (id !== undefined && !old) throw new HttpError(404, 'Такой обводки уже нет')
  const name = body.name === undefined ? old?.name : optionalText(body.name, 'name')
  if (!name) throw new HttpError(400, 'Назовите обводку')
  if (name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) throw new HttpError(400, 'Имя обводки: одна строка до 60 знаков')
  const crews = names(body.crews, 'crews') ?? old?.crews
  if (!crews?.length) throw new HttpError(400, 'В обводке нужна хотя бы одна команда')
  // One that has gone since then only leaves it.
  if (body.crews) crews.forEach(crewOf)
  // The name was given to those who were there, so it goes on hiding one that has left, until the owner gives another.
  const work = name === old?.name && (old.work || old.crews.some(crew => !crews.includes(crew) && Object.hasOwn(getConfig().crews, crew) && crewHidden(getConfig(), store, crew)))
  const area: Area = { id: old?.id ?? randomBytes(6).toString('hex'), name, crews: [...new Set(crews)], ...(work && { work }) }
  store.putArea(area)
  return area
}

// ---------- one AI ----------

/** One short request to this very AI, whatever is known of it. */
async function askAi(deps: Deps, value: unknown): Promise<{ ok: boolean, message: string }> {
  const word = typeof value === 'string' ? value : '', config = getConfig()
  const id = word.replace(/^(?:agent|model):/, ''), ai = aiOf(config, id)
  if (!ai) throw new HttpError(404, `Нет ИИ ${id}`)
  const name = ai.config.name ?? id, slash = id.indexOf('/')
  if (ai.config.enabled === false || !agentAllowed(config, policyOf(config), id)) throw new HttpError(400, `${name} выключен или запрещён`)
  const provider = own(config.agents, id) ? undefined : own(config.providers, id.slice(0, slash))
  const started = Date.now()
  let failure: Pick<Failure, 'kind' | 'message'> | undefined
  if (provider) {
    const checks: Check[] = []
    failure = (await testModel(deps, id.slice(0, slash), id.slice(slash + 1), checks)).error as Failure | undefined
    deps.health.checked(id.slice(0, slash), checks)
  }
  else failure = await ready(ai.base, ai.config, drivers[ai.config.type])
  if (failure) return { ok: false, message: `${name} не ответил: ${reasonText(failure as Failure)}` }
  // It has just worked, so nothing it was resting for is true any more.
  deps.runner.heal(provider ? `model:${id}` : `agent:${ai.base}`)
  return { ok: true, message: `${name} ответил за ${Math.max(1, Math.round((Date.now() - started) / 1000))} с` }
}

// `wider` are the bans that come from outside of this list. The page names a ban by the words it was shown with.
function editExclude(current: string[], body: any, wider: string[] = []): string[] {
  const add = selectors(body.add, 'add')
  const remove = (names(body.remove, 'remove') ?? []).flatMap(word => {
    const shown = [...current, ...wider].filter(selector => plainName(getConfig(), selector).toLowerCase() === word.trim().toLowerCase())
    return shown.length ? shown : selectors([word], 'remove', [...current, ...wider])
  })
  if (!add.length && !remove.length) throw new HttpError(400, 'Нужно назвать, кого исключить (add) или вернуть (remove)')
  const missing = remove.filter(selector => !current.includes(selector))
  if (missing.length && missing.length === remove.length) {
    const said = [...new Set(missing.map(selector => plainName(getConfig(), selector)))].join(', ')
    throw new HttpError(400, missing.some(selector => wider.includes(selector))
      ? `Запрет «${said}» задан не для этой команды, а шире: для всех, для папки или для связанной команды. Снимите его там`
      : `Такого запрета здесь нет: ${said}`)
  }
  return [...new Set([...current, ...add])].filter(selector => !remove.includes(selector))
}

// ---------- tasks ----------

const isEntry = (entry: any) => typeof entry?.text === 'string' && typeof entry.kind === 'string' && typeof entry.agent === 'string' && Number.isFinite(entry.at)

async function submitTask(deps: Deps, body: any): Promise<Task> {
  const config = getConfig()
  const { prompt, team, first, check, worktree, seed, mode } = body
  const dir = body.dir ?? (body.crew === undefined ? undefined : crewOf(body.crew).project)
  if (typeof dir !== 'string' || !isAbsolute(dir) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new HttpError(400, 'dir: нужен абсолютный путь к существующей папке')
  }
  if (typeof prompt !== 'string' || !prompt.trim()) throw new HttpError(400, 'prompt: задача пустая')
  if (check !== undefined && typeof check !== 'string') throw new HttpError(400, 'check: нужна строка с командой')
  if (worktree !== undefined && typeof worktree !== 'boolean') throw new HttpError(400, 'worktree: нужно true или false')
  if (seed !== undefined && !(Array.isArray(seed) && seed.every(isEntry))) throw new HttpError(400, 'seed: нужен список записей { at, agent, kind, text }')
  if (mode !== undefined && mode !== 'auto' && mode !== 'solo') throw new HttpError(400, 'mode: auto или solo')
  if (first && !aiOf(config, first)) throw new HttpError(400, `Нет агента ${first}`)
  if (team && !Object.hasOwn(config.teams, team)) throw new HttpError(400, `Нет команды ${team}`)
  try {
    return await deps.runner.submit({ dir, prompt, team, first, check, worktree, seed, crew: body.crew, mode, exclude: selectors(body.exclude, 'exclude') })
  } catch (error) {
    throw new HttpError(error instanceof ProjectClosed ? CLOSED : 400, redact((error as Error).message))
  }
}

// Every open stream and the only task it wants to hear about.
type Streams = Map<ServerResponse, string | null>

// Until the owner takes a ticket no model reads it, and an agent has the main token.
const sealed = (task: Task): Task => task.ticket && unbegun(task) ? { ...task, ticket: { ...task.ticket, title: '', text: '' } } : task

function events(res: ServerResponse, { store, live }: Deps, only: string | null, open: Streams, page: boolean): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
  res.write(': ok\n\n')
  const send = (name: string, data: unknown, task?: string) => {
    if (!only || only === task) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const onEvent = (event: { task?: string }) => send('event', event, event.task)
  const onJournal = (task: string, entry: object) => send('journal', { task, ...entry }, task)
  const onTask = (task: Task) => send('task', sealed(task), task.id)
  const onLeg = (leg: Leg) => send('leg', leg, leg.task)
  const onSource = () => send('graph', {})
  // `Live` knows the run that goes on, and the page shows all that the member has spent on the task.
  const whole = (node: LiveNode): LiveNode => {
    if (!node.spent || node.helper) return node
    const steps = store.steps(store.getTask(node.step)?.parent ?? node.step)
    return { ...node, spent: spentWith(steps, node.step, step => store.legs(step), step => step === node.step ? node.spent : live?.of(step)?.spent) }
  }
  const onLive = (nodes: LiveNode[]) => send('live', { at: Date.now(), nodes: nodes.map(whole) })
  const tell = (task: string, row: TalkRow | undefined) => { if (row) send('talk', { root: store.getTask(task)?.parent ?? task, row }) }
  const talk = (said: Said) => tell(said.task, rowOf(store, said))
  // A helper is saved again and again while it works, but was asked once and answers once. Its name and what it is asked for
  // may come a moment later: a nameless one is not told about yet, and the same row is told anew when it says more.
  const told = new Map<string, string>()
  const onHelper = (task: string, helper: Helper) => {
    for (const row of helperRows(store, task, helper)) {
      if (row.kind === 'does' && helper.name === NAMELESS && helper.ended === undefined) continue
      const said = JSON.stringify([row.who.name, row.to?.name, row.kind, row.whole ?? row.text])
      if (told.get(row.key) !== said) tell(task, row)
      told.set(row.key, said)
    }
  }
  const onSaid = (task: string, { id, kind, ...entry }: JournalEntry) => { if (kind !== 'tool_end') talk({ from: 'journal', task, id: id!, kind, ...entry }) }
  // Of the pulse on the line, and of the talk of both. It is said once more when somebody hears it.
  const onNews = (news: CrewNews) => {
    send('graph', {})
    for (const task of [news.task, news.root]) if (task !== undefined) tell(task, newsRow(news))
  }
  const onTrace = (row: TraceRow) => talk({ from: 'trace', ...row })
  store.on('event', onEvent).on('journal', onJournal).on('task', onTask).on('leg', onLeg).on('source', onSource)
  // What agents say among themselves is for the owner, and an agent holds the main token.
  const onDoc = (kind: string, id: string) => send('doc', { kind, id, ...(kind === 'word' && { word: store.doc('word', id) }) })
  if (page && !only) {
    store.on('doc', onDoc)
    live?.on('live', onLive)
    store.on('journal', onSaid).on('trace', onTrace).on('helper', onHelper).on('news', onNews)
  }
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000)
  open.set(res, only)
  res.on('close', () => {
    clearInterval(ping)
    open.delete(res)
    store.off('event', onEvent).off('journal', onJournal).off('task', onTask).off('leg', onLeg).off('source', onSource)
      .off('journal', onSaid).off('trace', onTrace).off('helper', onHelper).off('news', onNews)
    store.off('doc', onDoc)
    live?.off('live', onLive)
  })
}

const goesOn = (task?: Task) => task?.state === 'queued' || task?.state === 'running' || task?.state === 'waiting'

function finished(store: Store, id: string, seconds: number, res: ServerResponse): Promise<void> {
  if (!(seconds > 0) || !goesOn(store.getTask(id))) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer)
      store.off('task', onTask)
      res.off('close', done)
      resolve()
    }
    const onTask = (task: Task) => { if (task.id === id && !goesOn(task)) done() }
    const timer = setTimeout(done, seconds * 1000)
    store.on('task', onTask)
    res.on('close', done)
  })
}

// For an outer agent: what it has to retell to the owner.
async function taskResult({ store, runner }: Deps, id: string) {
  const task = store.getTask(id)!
  const { title, state, note, answer, check, checks, wakeAt, confirmed } = task
  const steps = store.steps(id)
  const last = checks?.findLast(({ before, ok }) => !before && ok !== undefined)
  const several = openSteps(steps).length > 1
  const names = task.mode === 'goal' ? Object.fromEntries(Object.entries(getConfig().crews).map(([crewId, crew]) => [crewId, crew.name])) : undefined
  const one = task.mode === 'goal' && task.goalState?.one?.task ? store.getTask(task.goalState.one.task) : undefined
  const related = names ? [...steps, ...store.goalParts(id), ...(one ? [one] : [])] : []
  const view = names ? goalView(task, related, names, {
    stepsOf: stepId => store.steps(stepId),
    limitsOf: crewId => limitsOf(getConfig(), crewId),
    ownOf: crewId => ownRoles(getConfig(), crewId),
    legsOf: stepId => store.legs(stepId),
    ai: leg => leg.agent,
    asks: part => waitsAnswer(store, part),
  }) : undefined
  const words = names ? goalResult(task, related, names) : undefined
  return {
    id, title, state, note: words ?? note, wakeAt, answer: words ?? answer,
    ...(state === 'done' && { confirmed: confirmed !== false }), ...(awaits(task) && { awaits: 'accept' }), ...(task.asks && { asks: task.asks }),
    ...(view && { goal: view }),
    criteria: criteriaOf(steps).map(item => ({ ...item, ...(item.how && { how: redact(item.how) }) })),
    check: !check ? 'проверки нет' : last ? (last.ok ? 'прошла' : 'не прошла') : state === 'done' ? 'прошла' : 'ещё не было',
    files: await runner.changes(id).catch(() => undefined),
    // A goal shows its parts; with several at work a word to one of them needs the id of his part.
    steps: task.mode === 'goal'
      ? [...store.goalParts(id), ...(one && !store.goalParts(id).some(part => part.id === one.id) ? [one] : [])].map(part => {
        const crew = getConfig().crews[part.crew ?? '']
        return {
          id: part.id, who: crew?.name ?? part.crew, crew: part.crew, title: part.title, state: part.state,
          ...(part.state === 'done' ? { result: resultOf(part) } : { note: part.note }),
        }
      })
      : steps.map(step => ({ ...(several && step.state !== 'done' && { id: step.id }), who: step.who, title: step.title, state: step.state, ...(step.state === 'done' ? { result: resultOf(step) } : { note: step.note }) })),
  }
}

// ---------- routes ----------

// Which model really works on a step is known only here. A helper has a model of its own, but the step pays for it too.
async function* noteModel(events: AsyncGenerator<ServedEvent>, { store, live }: Deps, task: string, session: Session): AsyncGenerator<ServedEvent> {
  live?.tap(task, session, { type: 'open' })
  try {
    for await (const event of events) {
      live?.tap(task, session, event)
      const leg = event.via && store.legs(task).at(-1)
      const model = session.parent !== undefined ? leg?.model : event.via && `${event.via.provider}/${event.via.model}`
      const cost = event.type === 'usage' && event.via ? addCost(leg?.cost, spent(readRatings(), event.via, event.usage)) : leg?.cost
      if (leg && leg.endedAt === undefined && (leg.model !== model || cost !== leg.cost)) store.updateLeg(leg.id, { model, cost })
      yield event
    }
  } finally {
    live?.tap(task, session, { type: 'close' })
  }
}

async function gateway(deps: Deps, req: IncomingMessage, res: ServerResponse, protocol: Protocol): Promise<void> {
  const body = await readJson(req)
  let parsed: ReturnType<Protocol['parse']>
  try {
    parsed = protocol.parse(body)
  } catch (error) {
    throw new HttpError(400, redact((error as Error).message))
  }
  const abort = new AbortController()
  res.on('close', () => { if (!res.writableFinished) abort.abort() })
  const task = req.headers['x-baton-task']
  if (task && !deps.runner.mayPay(String(task))) throw new HttpError(402, 'Достигнут предел денег на задачу')
  const events = deps.engine.run(parsed.request, { signal: abort.signal, ...scopeOf(deps.store, req), ...(task && { instead: () => deps.runner.instead(String(task)), only: () => deps.runner.only(String(task)) }) })
  const run = task ? noteModel(events, deps, String(task), sessionOf(req.headers)) : events
  await protocol.respond(res, run, { model: parsed.request.model, stream: parsed.stream, meta: parsed.meta })
}

function limitOf(url: URL, usual: number): number {
  const limit = Math.floor(Number(url.searchParams.get('limit')))
  return limit > 0 && Number.isSafeInteger(limit) ? limit : usual
}

async function trackerRoute(route: string, id = '', req: IncomingMessage): Promise<object> {
  try {
    switch (route) {
      case 'GET trackers': return trackerViews(getConfig())
      case 'POST trackers': return { ...await connectTracker(await readJson(req)), ...trackerViews(getConfig()) }
      case 'DELETE trackers/:id': return removeTracker(id), trackerViews(getConfig())
      case 'GET trackers/:id/projects': return { projects: await projects(trackerOf(getConfig(), { tracker: id })) }
    }
  } catch (error) {
    throw new HttpError(400, redact((error as Error).message))
  }
  throw new HttpError(404, 'Нет такого адреса')
}

async function sourceRoute(sources: NonNullable<Deps['sources']>, route: string, id = '', req: IncomingMessage): Promise<object> {
  if (id && !Object.hasOwn(getConfig().sources, id)) throw new HttpError(404, 'Этого постоянного дела больше нет')
  const body = req.method === 'POST' || req.method === 'PATCH' ? await readJson(req) : {}
  const answer = (id: string, more = {}) => ({ source: sources.view(id), ...more })
  try {
    switch (route) {
      case 'POST sources': {
        const { id, message } = await sources.add(body)
        return answer(id, { message })
      }
      case 'GET sources/:id': return answer(id)
      case 'PATCH sources/:id': {
        const message = await sources.change(id, body)
        return answer(id, { ...(message && { message }) })
      }
      case 'DELETE sources/:id': return sources.remove(id), { ok: true }
      case 'POST sources/:id/skip': return sources.skip(id), answer(id)
      case 'POST sources/:id/check': {
        if (body.ticket !== undefined && typeof body.ticket !== 'string') throw new HttpError(400, 'ticket: нужен номер вида DEMO-12')
        const check = await sources.check(id, body.ticket)
        return answer(id, { check, message: check.why || !check.task ? capital(check.why ?? 'нового нет') : check.task.asks ? `Нашёл ${check.task.title}. Решите, брать ли` : `Взял: «${check.task.title}»` })
      }
    }
  } catch (error) {
    throw new HttpError(400, redact((error as Error).message))
  }
  throw new HttpError(404, 'Нет такого адреса')
}

const MAC = { ask: askFolder, show: showFolder }
const refuse = (error: Error): never => { throw new HttpError(400, error.message) }

// A crew sees everything in its folder, also a repository of somebody else that lies there.
async function placeWith(path: string): Promise<Place> {
  const place = placeOf(getConfig(), path), inside = await closedInside(getConfig(), path)
  return { ...place, ...(inside.length && { inside }) }
}

let asking = false
/** The dialog of macOS stands on the screen until the owner answers or the page goes away. */
async function pickFolder({ mac = MAC }: Deps, res: ServerResponse, around: boolean): Promise<{ place?: Place, path?: string, name?: string }> {
  if (asking) throw new HttpError(409, 'Окно выбора папки уже открыто. Оно может быть под другими окнами')
  asking = true
  const gone = new AbortController()
  const leave = () => gone.abort()
  res.on('close', leave)
  try {
    const picked = await mac.ask(around ? 'Где создать папку проекта' : 'Выберите папку проекта', gone.signal).catch(refuse)
    if (picked === undefined) return {}
    const path = asked(() => ownFolder(picked, around))
    return around ? { path, name: shortPath(path) } : { path, place: await placeWith(path) }
  } finally {
    asking = false
    res.off('close', leave)
  }
}

async function api(deps: Deps, req: IncomingMessage, res: ServerResponse, url: URL, { open, pages, page, clones }: { open: Streams, pages: PageAccess, page: boolean, clones: Clones }): Promise<void> {
  const [, , resource, rawId, action, extra] = url.pathname.split('/')
  const id = rawId === undefined ? undefined : decodeURIComponent(rawId)
  const { store, health, runner } = deps
  const given = () => readJson(req, page ? PAGE_LIMIT : BODY_LIMIT)
  const route = `${req.method} ${resource}${id === undefined ? '' : '/:id'}${action === undefined ? '' : `/${action}`}`
  const ok = (body: unknown = { ok: true }) => {
    // Crews, links and bans are not in the store events, but the page has to draw them again too.
    if (req.method !== 'GET') for (const [stream, only] of open) if (!only) stream.write('event: graph\ndata: {}\n\n')
    sendJson(res, 200, body)
  }
  if (page && !pageMay(route)) throw new HttpError(403, 'Со страницы этого сделать нельзя')
  if (!page && pageOnly(route)) throw new HttpError(403, 'Это решает только владелец сам, на странице графа')
  if (extra !== undefined) throw new HttpError(404, 'Нет такого адреса')

  if (deps.office && OFFICE_ROUTES.includes(route)) {
    try {
      return ok(await deps.office.route(route, id, given, runner))
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError(400, redact((error as Error).message))
    }
  }

  switch (route) {
    case 'GET state': return ok(state(deps))
    case 'GET registry': return ok({ ...store.registry.dashboard(), crews: Object.keys(getConfig().crews) })
    case 'POST registry': {
      const data = await given()
      try {
        if (page && data?.op === 'sync') return ok(await syncOne(store, data.id))
        return ok(store.atomic(() => store.registry.request(data, Boolean(page))))
      } catch (e) {
        if (e instanceof Problem) throw new HttpError(e.message.startsWith('Version conflict') ? 409 : 400, e.message)
        throw e
      }
    }
    case 'GET external': {
      const snapshot = observed(store.knownSessions())
      if (!page) return ok(counts(snapshot))
      const crews = new Map(Object.entries(getConfig().crews).map(([id, { project }]) => [folderKey(project), id]))
      return ok({ ...snapshot, sessions: snapshot.sessions.map(row => { const crew = row.folderId && crews.get(row.folderId); return { ...row, ...(crew && { crew }) } }) })
    }
    case 'GET board': return ok({ rows: boardOf(getConfig(), store, health, undefined, deps.live) })
    case 'POST missions':
    case 'GET canvas':
    case 'POST canvas':
    case 'DELETE canvas/:id': {
      try {
        if (resource === 'missions') return ok(await direct(deps, await given()))
        if (req.method === 'GET') {
          const crew = url.searchParams.get('crew') ?? undefined
          if (!page && !crew) throw new Error('Укажите команду')
          const cards = canvas(store, crew)
          return ok({ cards: page ? cards : cards.map(({ id, updatedAt }) => ({ id, updatedAt })) })
        }
        const saved = changeCanvas(store, id ? {} : await given(), id)
        return ok(page || !('id' in saved) ? saved : { id: saved.id, updatedAt: saved.updatedAt })
      } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(400, redact((error as Error).message))
      }
    }
    case 'POST orders': {
      const body = await given()
      crewOf(body.crew)
      try {
        return ok(await dispatch(deps, body))
      } catch (error) {
        throw new HttpError(error instanceof ChartError ? error.status : 400, redact((error as Error).message))
      }
    }
    case 'GET charts':
    case 'POST charts':
    case 'DELETE charts/:id': {
      try {
        if (req.method === 'POST') return ok({ chart: saveChart(await given()) })
        if (req.method === 'DELETE') { removeChart(id!); return ok() }
        const crew = url.searchParams.get('crew') ?? undefined
        if (!page && !crew) throw new HttpError(400, 'Укажите команду')
        const charts = listCharts(crew)
        return ok({ charts: page ? charts : charts.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })) })
      } catch (error) {
        if (error instanceof ChartError) throw new HttpError(error.status, error.message)
        throw error
      }
    }
    case 'POST goals': {
      const body = await given()
      if (!runner.submitGoal) throw new HttpError(400, 'Общие дела сейчас недоступны')
      try {
        return ok(await runner.submitGoal({ crews: body.crews, goal: body.goal }))
      } catch (error) {
        throw new HttpError(400, redact((error as Error).message))
      }
    }
    case 'GET graph': {
      const graph = buildGraph(getConfig(), store, health, undefined, page ? deps.live : undefined)
      const bare = <T extends { title: string, key?: string }>(items: T[]): T[] => items.map(item => item.key ? { ...item, title: item.key } : item)
      return ok(page ? { ...graph, places: placesFor(store, graph) } : { ...graph, crews: graph.crews.map(crew => ({ ...crew, recent: bare(crew.recent), inbox: bare(crew.inbox) })) })
    }
    case 'POST ui': return ok({ url: `http://127.0.0.1:${req.socket.localPort}/ui#${pages.issue()}` })
    case 'GET events': return events(res, deps, url.searchParams.get('task'), open, page)
    case 'GET providers': return ok(providerViews(getConfig(), health))
    case 'POST providers': {
      const added = await addProvider(await given())
      runner.heal(`provider:${added.id}`)
      return ok(added)
    }
    case 'POST connect': return ok(await connect(deps, await given()))
    case 'GET through': return ok(await through(deps, url.searchParams.has('fresh')))
    case 'POST through': return ok(await setThrough(deps, await given()))
    case 'DELETE providers/:id': return removeProvider(id!, runner), ok()
    case 'POST providers/:id/test': return ok(await testProvider(deps, id!, await given()))
    case 'PUT chains/:id': {
      checkId(id)
      const { items } = await given()
      if (!Array.isArray(items)) throw new HttpError(400, 'items: нужен список провайдер/модель')
      const config = getConfig()
      for (const item of items) {
        const slash = String(item).indexOf('/')
        const provider = own(config.providers, String(item).slice(0, slash))
        if (slash < 0 || !provider || !Object.hasOwn(provider.models, String(item).slice(slash + 1))) throw new HttpError(400, `Нет модели ${item}`)
      }
      change(raw => {
        if (items.length) (raw.chains ??= {})[id!] = items
        else delete raw.chains?.[id!]
      })
      return ok()
    }
    case 'GET projects': return ok(await foundProjects(getConfig(), url.searchParams.has('fresh')))
    case 'GET place': return ok(await placeWith(asked(() => ownFolder(url.searchParams.get('path')))))
    case 'POST pick': {
      const { around } = await given()
      return ok(await pickFolder(deps, res, around === true))
    }
    case 'POST folders': {
      const { where, name } = await given()
      const path = await newFolder(where, name).catch(refuse)
      forgetProjects()
      return ok(placeOf(getConfig(), path))
    }
    case 'POST clones': {
      const body = await given()
      if (clones.busy()) throw new HttpError(409, 'Уже скачивается другой проект. Дождитесь его или отмените')
      return ok(asked(() => clones.start(body, path => { forgetProjects(); return placeOf(getConfig(), path) })))
    }
    case 'GET clones': return ok(clones.now() ?? {})
    case 'GET clones/:id':
    case 'DELETE clones/:id': {
      const clone = clones.get(id!)
      if (!clone) throw new HttpError(404, 'Скачивание прервалось: служба запускалась заново. Попробуйте ещё раз')
      if (req.method === 'DELETE') void clones.stop()
      return ok(clone)
    }
    case 'POST crews': {
      const body = await given()
      return ok(await saveCrew(deps, page ? fromPage(body, PAGE_CREW) : body, page))
    }
    case 'POST crews/:id/show': {
      await (deps.mac ?? MAC).show(crewOf(id).project).catch(refuse)
      return ok()
    }
    case 'POST areas': return ok(saveArea(deps, await given()))
    case 'PATCH areas/:id': return ok(saveArea(deps, await given(), id))
    case 'DELETE areas/:id': return store.removeArea(id!), ok()
    case 'PUT places': {
      const { placed, stood } = await given()
      return store.putPlaces(spotsIn(placed, 'placed'), spotsIn(stood, 'stood')), ok()
    }
    case 'DELETE places': return store.dropPlaces(), ok()
    case 'DELETE places/:id': return store.dropPlaces(id!), ok()
    case 'POST probe': return ok(await askAi(deps, (await given()).ai))
    case 'PATCH crews/:id': {
      crewOf(id)
      const body = await given()
      if (page && ('project' in body || 'exclude' in body)) throw new HttpError(403, 'Со страницы этого сделать нельзя')
      const { name, ...fields } = crewFields(body)
      if (name === '') throw new HttpError(400, 'Команде нужно имя')
      const exclude = body.exclude === undefined ? undefined : selectors(body.exclude, 'exclude')
      const linked = linkedTo(store, id)
      await noClosedInside(body.knowledge, getConfig().crews[id!].knowledge)
      change(raw => setCrew(raw, getConfig(), id!, body, { ...fields, name, exclude }, linked))
      runner.tick()
      const twin = Object.entries(getConfig().crews).find(([other, crew]) => name && other !== id && crew.name.toLowerCase() === name.toLowerCase())?.[1]
      const note = twin && `Сохранено, но команда «${twin.name}» уже есть в папке ${basename(twin.project)}. На графе их не отличить`
      return ok({ ...crewAnswer(store, id!), settings: settingsOf(getConfig(), id, linked), note })
    }
    case 'POST crews/:id/roles': {
      crewOf(id)
      const body = await given(), linked = linkedTo(store, id)
      let role = ''
      change(raw => { role = addRole(raw, getConfig(), id!, body, linked) })
      runner.tick()
      return ok({ ...crewAnswer(store, id!), settings: settingsOf(getConfig(), id, linked), role })
    }
    case 'GET settings': {
      const crew = url.searchParams.get('crew') ?? undefined
      if (crew !== undefined) crewOf(crew)
      return ok(settingsOf(getConfig(), crew, linkedTo(store, crew)))
    }
    case 'PATCH settings': {
      const body = await given()
      const config = change(raw => setCommon(raw, getConfig(), body))
      store.prune(keepDaysOf(config))
      runner.tick()
      void deps.sources?.tick()
      return ok({ settings: settingsOf(config) })
    }
    case 'DELETE crews/:id': return ok(removeCrew(deps, id!))
    case 'PUT crews/:id/exclude': {
      const body = await given()
      const own = crewOf(id).exclude ?? []
      const all = policyOf(getConfig(), { crew: id, linked: linkedTo(store, id) }).exclude
      const exclude = editExclude(own, body, all.filter(selector => !own.includes(selector)))
      patchCrew(id!, { exclude })
      runner.tick()
      return ok({ exclude, message: crewAnswer(store, id!).message })
    }
    case 'GET ais': {
      const crew = url.searchParams.get('crew') ?? undefined
      const path = url.searchParams.get('project'), knob = url.searchParams.get('choice') as Ais['choice'] | null
      if (knob !== null && !KNOBS.includes(knob)) throw new HttpError(400, `choice: одно из ${KNOBS.join(', ')}`)
      await deps.ratings?.ready()
      // Without a folder: as it would be in a new one.
      const project = crew !== undefined ? crewOf(crew).project : page ? path === null ? homedir() : asked(() => ownFolder(path)) : crewFolder(path)
      return ok(runner.ais({ crew, project, ...(knob && { knob }) }))
    }
    case 'GET plans': return ok(await planModels(getConfig()))
    case 'GET crews/:id/connections': return ok(await connections(getConfig().agents, crewOf(id).project))
    case 'GET crews/:id/memory': {
      crewOf(id)
      const deeds = pastDeeds(store, id!).map(({ deed, hidden }) => ({
        id: deed.id, title: deed.title, outcome: deed.outcome, at: deed.at, ...(hidden && { hidden: true }),
      }))
      return ok({ deeds })
    }
    case 'GET crews/:id/permit': return crewOf(id), ok(permitOf(getConfig(), id!))
    case 'POST crews/:id/permit': return crewOf(id), ok(permitCrew(deps, id!, await given()))
    case 'GET crews/:id/skills':
    case 'PUT crews/:id/skills':
    case 'PUT skills/:id': {
      if (resource === 'crews') crewOf(id)
      const body = req.method === 'PUT' ? await given() : {}
      return ok(await skillsRoute(route, id!, body).catch(refuse))
    }
    case 'PUT exclude': {
      const body = await given()
      // Read after the body: another ban may have come while it was on its way.
      const exclude = editExclude(getConfig().exclude, body)
      const config = change(raw => { raw.exclude = exclude })
      runner.tick()
      return ok({ exclude, message: describe(config, policyOf(config)) })
    }
    case 'POST links': {
      const { from, to, note, both = true } = await given()
      const names = [from, to].map(id => `«${crewOf(id).name}»`)
      if (typeof both !== 'boolean') throw new HttpError(400, 'both: нужно true или false')
      if (from === to) throw new HttpError(400, 'Команду нельзя связать с самой собой')
      const about = optionalText(note, 'note') || undefined
      const add = (from: string, to: string) => {
        const link = store.addLink({ id: randomBytes(6).toString('hex'), from, to, note: about, createdAt: Date.now() })
        // The owner has silenced the two, not one of the ways.
        if (store.links().some(other => other.quiet && other.from === to && other.to === from)) store.quietLink(link.id, true)
        return link
      }
      const link = store.atomic(() => {
        if (both) add(to, from)
        return add(from, to)
      })
      // The bans of the other crew work here from now on.
      runner.tick()
      const config = getConfig()
      const known = both ? `Команды ${names.join(' и ')} теперь знают друг о друге.` : `Команда ${names[1]} теперь знает, что делает ${names[0]}.`
      const bans = [linkedBans(config, from, to), both && linkedBans(config, to, from)].filter(Boolean)
      return ok({ ...link, bans, message: [known, ...bans].join(' ') })
    }
    case 'DELETE links/:id': {
      const link = store.links().find(link => link.id === id)
      if (!link) throw new HttpError(404, 'Нет такой связи')
      store.removeLink(id!)
      // The other half of one that baton has made may sleep, and must not come up later as a new link.
      const half = link.auto && store.links().find(({ from, to, auto }) => auto && from === link.to && to === link.from)
      if (half && !livingLinks(getConfig(), store).some(({ id }) => id === half.id)) store.removeLink(half.id)
      return ok()
    }
    case 'PATCH links/:id': {
      const { note, talk } = await given()
      if (talk !== undefined && typeof talk !== 'boolean') throw new HttpError(400, 'talk: нужно true или false')
      const known = talk === undefined || store.quietLink(id!, !talk)
      if (!known || ((note !== undefined || talk === undefined) && !store.noteLink(id!, optionalText(note, 'note')?.slice(0, 500) ?? ''))) throw new HttpError(404, 'Нет такой связи')
      return ok()
    }
    case 'GET links/:id/news': {
      const link = store.links().find(link => link.id === id)
      if (!link) throw new HttpError(404, 'Нет такой связи')
      return ok({ rows: store.newsBetween(link.from, link.to, limitOf(url, 50)).map(news => newsRow(news)) })
    }
    case 'POST say': {
      const { crews: ids, text } = await given(), crews = names(ids, 'crews')
      if (!crews?.length) throw new HttpError(400, 'crews: нужны номера команд')
      if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'text: пустое сообщение')
      return ok(sayTo(deps, [...new Set(crews)], text))
    }
    case 'POST agents': {
      const { id: name, type, model, account, args, command, env } = await given()
      checkId(name)
      const config = change(raw => {
        (raw.agents ??= {})[name] = { ...raw.agents[name], type, ...(model && { model }), ...(account && { account }), ...(args && { args }), ...(command && { command }), ...(env && { env }) }
        const team = (raw.teams ??= {})[raw.defaultTeam ?? 'default'] ??= []
        if (!team.includes(name)) team.push(name)
      })
      runner.heal(`agent:${name}`)
      return ok({ id: name, agent: config.agents[name] })
    }
    case 'POST agents/:id/failed': {
      if (!Object.hasOwn(getConfig().agents, id!)) throw new HttpError(404, `Нет агента ${id}`)
      const failure = readFailure((await readJson(req)).failure)
      if (!failure) throw new HttpError(400, 'failure: нужны kind и message')
      runner.failed(id!, failure)
      return ok()
    }
    case 'DELETE agents/:id': {
      if (!Object.hasOwn(getConfig().agents, id!)) throw new HttpError(404, `Нет агента ${id}`)
      change(raw => {
        delete raw.agents[id!]
        for (const [name, members] of Object.entries<string[]>(raw.teams ?? {})) raw.teams[name] = members.filter(member => member !== id)
      })
      health.heal(`agent:${id}`)
      return ok()
    }
    case 'PUT teams/:id': {
      checkId(id)
      const { agents } = await given()
      if (!Array.isArray(agents)) throw new HttpError(400, 'agents: нужен список имён')
      const unknown = agents.find(name => !Object.hasOwn(getConfig().agents, name))
      if (unknown !== undefined) throw new HttpError(400, `Нет агента ${unknown}`)
      change(raw => {
        if (agents.length) (raw.teams ??= {})[id!] = agents
        else delete raw.teams?.[id!]
      })
      return ok()
    }
    case 'POST heal': {
      const key = (await given()).key || undefined
      if (key !== undefined && typeof key !== 'string') throw new HttpError(400, 'key: нужна строка')
      try {
        runner.heal(key)
      } catch (error) {
        throw new HttpError(404, (error as Error).message)
      }
      forgetFacts()
      await deps.logins?.look(key ?? '')
      const name = key?.replace(/^agent:/, '') ?? ''
      const agent = own(getConfig().agents, name)
      const row = agent && health.rows().find(row => row.key === `login:${loginOf(name, agent)}` && row.state === 'down')
      return ok({ ok: true, ...(row && { message: row.message }) })
    }
    case 'GET tasks': {
      return ok(store.listTasks({ state: url.searchParams.get('state') as TaskState || undefined, crew: url.searchParams.get('crew') ?? undefined, limit: limitOf(url, 50), top: true }).map(task => page ? task : sealed(task)))
    }
    case 'POST tasks': {
      const body = await given()
      // From the page a task goes to a crew, and the crew knows its folder.
      if (page) {
        const { project } = crewOf(fromPage(body, PAGE_TASK).crew)
        if (body.first !== undefined) {
          const offer = runner.ais({ crew: body.crew, project }).offers.find(o => o.ai === body.first)
          if (!offer || offer.now || offer.trains) throw new HttpError(409, 'Исполнитель недоступен. Выберите другого или включите автоподбор.')
        }
      }
      return ok(await submitTask(deps, body))
    }
  }

  if (resource === 'sources' && deps.sources) return ok(await sourceRoute(deps.sources, route, id, req))

  if (resource === 'trackers') return ok(await trackerRoute(route, id, req))

  const task = resource === 'tasks' && id !== undefined ? store.getTask(id) : undefined
  // A task that has only its crew memory left can still be hidden and returned from the memory page.
  const remembered = resource === 'tasks' && id !== undefined && !task && route === 'POST tasks/:id/forget' ? store.keptTask(id!) : undefined
  if (resource === 'tasks' && id !== undefined && !task && !remembered) throw new HttpError(404, `Нет задачи ${id}`)
  const body = req.method === 'POST' && (task || remembered) ? await given() : {}
  try {
    switch (route) {
      case 'GET tasks/:id':
        return ok({ task: page ? task : sealed(task!), legs: store.legs(id!), journal: store.journal(id!, limitOf(url, 500)) })
      case 'GET tasks/:id/result': {
        await finished(store, id!, Math.min(Number(url.searchParams.get('wait')) || 0, MAX_WAIT), res)
        return ok(await taskResult(deps, id!))
      }
      case 'GET tasks/:id/work': {
        const config = getConfig(), known = task!.crew !== undefined && Object.hasOwn(config.crews, task!.crew)
        return ok({ ...await taskResult(deps, id!), at: task!.updatedAt, ...(known && { crew: task!.crew }), ...(takenBack(task!) ? { undone: true } : task!.mode !== 'goal' && (!task!.copy || (task!.copy.end === 'accepted' && !task!.copy.branch)) && { undoable: true }), files: await runner.diffs(id!).catch(() => undefined), stops: known && task!.mode !== 'goal' ? wayOf(config, store, health, task!).stops : [] })
      }
      case 'GET tasks/:id/handover': return ok(await runner.handover(id!))
      case 'GET tasks/:id/talk': return ok(talkOf(store, task!, limitOf(url, 60), Number(url.searchParams.get('before')) || undefined,
        leg => aiName(getConfig(), health, leg, policyOf(getConfig(), { task: task! }))))
      case 'POST tasks/:id/undo': await runner.undo(id!); break
      case 'POST tasks/:id/accept': await runner.accept(id!, Array.isArray(body.agreed) ? body.agreed.map(String) : []); break
      case 'POST tasks/:id/reject': await runner.reject(id!); break
      case 'POST tasks/:id/stop': await runner.stop(id!); break
      case 'POST tasks/:id/resume': await runner.resume(id!); break
      case 'POST tasks/:id/forget': {
        if (typeof body.on !== 'boolean') throw new HttpError(400, 'on: нужно true или false')
        // Nothing has happened to the task itself: an old failure must not look like a new one.
        if (!store.setForget(id!, body.on)) throw new HttpError(404, `Нет задачи ${id}`)
        break
      }
      case 'POST tasks/:id/switch': {
        if (body.agent && !aiOf(getConfig(), body.agent)) throw new HttpError(400, `Нет агента ${body.agent}`)
        await runner.switch(id!, body.agent)
        break
      }
      case 'POST tasks/:id/say': {
        if (typeof body.text !== 'string' || !body.text.trim()) throw new HttpError(400, 'text: пустое сообщение')
        await runner.say(id!, body.text)
        break
      }
      default: throw new HttpError(404, 'Нет такого адреса')
    }
  } catch (error) {
    throw error instanceof HttpError ? error : new HttpError(error instanceof Several ? 400 : 409, redact((error as Error).message))
  }
  ok({ ok: true, task: page ? (store.getTask(id!) ?? store.keptTask(id!)) : sealed(store.getTask(id!)!) })
}

export async function startServer(deps: Deps, { port = getConfig().port, showPage = openPage }: { port?: number, showPage?: (url: string) => Promise<void> } = {}): Promise<Server> {
  const token = ensureToken()
  const open: Streams = new Map()
  const pages = new PageAccess(token)
  let shownAt = 0
  const clones = new Clones()
  const routes: Record<string, Protocol> = {
    '/v1/chat/completions': deps.protocols.chat,
    '/v1/responses': deps.protocols.responses,
    '/v1/messages': deps.protocols.messages,
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (!LOCAL_HOST.test(req.headers.host ?? '')) throw new HttpError(403, 'Чужой заголовок Host')
    const { origin } = req.headers
    if (origin !== undefined && !LOCAL_ORIGIN.test(origin)) throw new HttpError(403, 'Запросы с чужих сайтов запрещены')
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const { pathname } = url
    // A second Baton via a loopback tunnel. Only a page can pair, never the main API or the gateway.
    const peer = req.headers['x-baton-page']
    if (peer !== undefined || req.method === 'OPTIONS') {
      if (!origin || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)
        || !(pathname === '/ui/login' || pathname.startsWith('/api/')) || givenToken(req)) {
        throw new HttpError(403, 'Подключение доступно только со страницы baton')
      }
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Cache-Control', 'no-store')
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Headers', 'x-baton-page, content-type')
        res.setHeader('Access-Control-Max-Age', '300')
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE')
        return void res.writeHead(204).end()
      }
    }
    if (req.method === 'GET' && pathname === '/healthz') return sendJson(res, 200, { ok: true })
    if (req.method === 'GET' && (pathname === '/ui' || pathname.startsWith('/ui/'))) {
      const file = pageFile(pathname)
      if (!file) throw new HttpError(404, 'Нет такого адреса')
      return void res.writeHead(200, file.headers).end(file.body)
    }
    if (req.method === 'POST' && pathname === '/ui/login') {
      const given = pages.login((await readJson(req, LOGIN_LIMIT)).code)
      if (!given) throw new HttpError(401, 'Ссылка уже не действует. Попросите агента открыть страницу ещё раз')
      return sendJson(res, 200, { token: given })
    }
    // The way back in for a page without a pass. Whoever asks gets nothing: the link goes only to the browser of the owner.
    if (req.method === 'POST' && pathname === '/ui/open') {
      if (origin !== `http://${req.headers.host}`) throw new HttpError(403, 'Войти можно только со страницы RunMarshal')
      if (Date.now() - shownAt < SHOW_MS) throw new HttpError(429, 'Уже открываю, посмотрите в браузере')
      shownAt = Date.now()
      await showPage(`http://127.0.0.1:${req.socket.localPort}/ui#${pages.issue()}`).catch(() => { throw new HttpError(500, 'Браузер не открылся') })
      return sendJson(res, 200, { ok: true })
    }
    const given = typeof peer === 'string' ? peer : givenToken(req)
    const page = pages.knows(given)
    if (!page && (peer !== undefined || !sameToken(given, token))) throw new HttpError(401, 'Нужен токен baton (Authorization: Bearer или x-api-key)')
    if (page && !pathname.startsWith('/api/')) throw new HttpError(403, 'Со страницы этого сделать нельзя')
    if (req.method === 'POST' && Object.hasOwn(routes, pathname)) return gateway(deps, req, res, routes[pathname])
    if (req.method === 'POST' && pathname === '/v1/messages/count_tokens') {
      const body = await readJson(req)
      try {
        return sendJson(res, 200, { input_tokens: estimateTokens(deps.protocols.messages.parse(body).request) })
      } catch (error) {
        throw new HttpError(400, redact((error as Error).message))
      }
    }
    if (req.method === 'GET' && pathname === '/v1/models') {
      return sendJson(res, 200, modelList(getConfig(), scopeOf(deps.store, req).policy?.()))
    }
    if (pathname.startsWith('/api/')) return api(deps, req, res, url, { open, pages, page, clones })
    throw new HttpError(404, 'Нет такого адреса')
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      const gatewayFailure = error instanceof GatewayError ? error.failure : undefined
      const status = error instanceof HttpError ? error.status : gatewayFailure ? STATUS[gatewayFailure.kind] ?? 502 : error instanceof URIError ? 400 : 500
      const message = redact(String(error?.message ?? error))
      if (status === 500) console.error(`${req.method} ${req.url?.split('?')[0]} failed: ${message}`)
      if (res.headersSent) return void res.end()
      const body = { error: { type: status < 500 ? 'invalid_request_error' : 'api_error', message } }
      sendJson(res, status, req.url?.startsWith('/v1/messages') ? { type: 'error', ...body } : body)
    })
  })
  server.requestTimeout = 0

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      await Promise.all([clones.stop(), new Promise<void>(resolve => {
        for (const res of open.keys()) res.end()
        server.close(() => resolve())
        server.closeAllConnections()
      })])
    },
  }
}

// The guard of other agents reads it before every action, so it has nothing but the folders.
function writeManaged({ crews }: Config): void {
  const folders = [...new Set(Object.values(crews).map(({ project }) => project))].filter(path => !path.includes('\n'))
  const text = folders.map(path => `${path}\n`).join('')
  const file = managedFile()
  if ((readText(file) ?? '') === text) return
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(`${file}.new`, text, { mode: 0o600 })
  renameSync(`${file}.new`, file)
}

export async function start({ port, showPage }: { port?: number, showPage?: (url: string) => Promise<void> } = {}): Promise<Server> {
  const [{ Engine }, chat, responses, messages, { callUpstream }, { Runner }] = await Promise.all([
    import('./gateway/engine.ts'), import('./gateway/chat.ts'), import('./gateway/responses.ts'),
    import('./gateway/messages.ts'), import('./gateway/upstream.ts'), import('./runner.ts'),
  ])
  const store = openStore(paths().db, keepDaysOf(getConfig()))
  let keptDays = keepDaysOf(getConfig())
  watchConfig(config => {
    rememberSecrets(config)
    writeManaged(config)
    const days = keepDaysOf(config)
    if (days !== keptDays) {
      keptDays = days
      store.prune(days)
    }
  })
  const health = new Health(store)
  const live = new Live(store)
  const runner = new Runner(store, health, { live })
  const ratings = keepRatings()
  const logins = new Logins(health, { changed(key, { name, type }, message) {
    forgetFacts()
    store.addEvent({ at: Date.now(), kind: message ? 'down' : 'up', text: `${name ?? type}: ${message ? reasonText({ kind: 'auth', message }) : 'вход есть, снова работает'}`, data: { key } })
    runner.tick()
  } })
  const sources = new Sources(store, runner)
  const deps: Deps = { store, health, live, runner, logins, ratings, sources, callUpstream, engine: new Engine(store, health), protocols: { chat, responses, messages } }
  deps.addCrew = body => saveCrew(deps, body, true)
  const office = deps.office = new Office(store, runner, () => deps)
  const server = await startServer(deps, { port, showPage })
  for (const { id } of store.docs<{ id: string }>('secret')) resolveSecret(`vault:${id}`)
  resolveSecret(`file:${paths().token}`)
  const orphans = reapOrphans()
  if (orphans) console.log(`killed ${orphans} agents left by the previous daemon`)
  sweepRuns()
  // Crews of one project made before baton linked them by itself.
  for (const id of Object.keys(getConfig().crews)) introduce(store, id)
  // The runner starts only after the port is ours: a second daemon must not take over the tasks.
  await runner.start()
  sources.start()
  logins.start()
  office.start()
  const stopMonitor = monitor(store,runner)
  const hub = startHub({ store, health, runner, office })
  return {
    port: server.port,
    async close() {
      await stopMonitor()
      await office.close()
      hub.close()
      logins.close()
      ratings.close()
      await sources.close()
      await runner.close()
      await server.close()
      store.close()
    },
  }
}
