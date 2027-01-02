import { clean, redact, resolveSecret } from './secrets.ts'
import { isLocal, isTrackerUrl } from './config.ts'
import type { Store } from './store.ts'
import type { TrackerConfig } from './types.ts'
import { tr } from '../web/language.ts'

// The services around the work of the owner: where the code is reviewed, where people talk, where the logs are.
// Every writing call goes through outbox.ts, so nothing is said in his name before he agrees.

export type ServiceType = 'gitlab' | 'rocketchat' | 'desk' | 'loki' | 'telegram'
export interface Service {
  id: string
  type: ServiceType
  name: string
  url: string
  token: string            // secret reference
  user?: string            // rocketchat: id of the user the token belongs to
  me?: string              // who the service says he is
  desk?: string            // desk: number of the service desk
  request?: string         // desk: number of the type of requests
  chat?: string            // telegram: where to write to the owner
  at: number
  error?: string
}

export const SERVICES: Record<ServiceType, { title: string, url?: string }> = {
  gitlab: { title: 'GitLab' }, rocketchat: { title: 'Rocket.Chat' }, desk: { title: 'Service Desk' }, loki: { title: tr('Логи (Loki)') },
  telegram: { title: 'Telegram', url: 'https://api.telegram.org' },
}

/** `late`: will pass by itself. */
export class ServiceError extends Error {
  late: boolean
  status: number
  constructor(message: string, { late = false, status = 0 } = {}) {
    super(redact(message))
    this.late = late
    this.status = status
  }
}

const WAIT_MS = 20_000
const MOST = 4 * 1024 * 1024

export function keyOf(ref: string, name: string): string {
  const key = resolveSecret(ref)
  if (!key) throw new ServiceError(tr`${name}: ключ не найден в сейфе. Вставьте его заново`, { status: 401 })
  if (!/^[\x21-\x7e]+$/.test(key)) throw new ServiceError(tr`${name}: ключ записан с лишними знаками. Вставьте его заново`)
  return key
}

interface Call { method?: string, headers?: Record<string, string>, query?: Record<string, string | number | undefined>, body?: unknown, text?: boolean }
/** One request. The key never follows a redirect, and the address is never quoted: it may hold one. */
export async function call(name: string, url: string, { method = 'GET', headers = {}, query = {}, body, text = false }: Call = {}): Promise<any> {
  const params = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]))
  let status: number, answer: string
  try {
    const response = await fetch(url + (params.size ? `?${params}` : ''), {
      method, redirect: 'manual', signal: AbortSignal.timeout(WAIT_MS),
      headers: { accept: 'application/json', ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    status = response.status
    const pieces: Uint8Array[] = []
    let size = 0
    for await (const piece of response.body ?? []) {
      if ((size += piece.length) > MOST) throw new ServiceError(tr`${name} прислал слишком длинный ответ`)
      pieces.push(piece)
    }
    answer = Buffer.concat(pieces).toString()
  } catch (error) {
    if (error instanceof ServiceError) throw error
    const code = String((error as any)?.cause?.code ?? '')
    // It was connected and then fell silent: what has been written may be there already.
    if (method !== 'GET' && !/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|ERR_SSL|REFUSED|NOTFOUND|EAI_AGAIN|UNREACH|CONNECT_TIMEOUT/.test(code)) throw new ServiceError(tr`${name} не ответил вовремя. Проверьте, не ушло ли уже, и повторите, если нет`, { late: true })
    throw new ServiceError(/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|ERR_SSL/.test(code) ? tr`Мак не доверяет сертификату ${name}` : tr`${name} не отвечает. Проверьте сеть или VPN`, { late: true })
  }
  if (text && status < 300) return answer
  let json: any
  try { json = JSON.parse(answer) } catch {}
  if (status >= 200 && status < 300) {
    if (json === undefined && answer.trim()) throw new ServiceError(tr`По этому адресу отвечает не ${name}. Проверьте адрес`)
    return json
  }
  if (status >= 300 && status < 400) throw new ServiceError(tr`${name} отправляет на другой адрес, ключ туда не ушёл. Проверьте адрес`, { status })
  if (status === 401) throw new ServiceError(tr`${name} не принял ключ. Он мог кончиться`, { status })
  if (method !== 'GET' && (status === 502 || status === 504)) throw new ServiceError(tr`${name} не ответил вовремя. Проверьте, не ушло ли уже, и повторите, если нет`, { late: true, status })
  if (status === 429 || status >= 500) throw new ServiceError(tr`${name} сейчас не справляется (${status})`, { late: true, status })
  const said = json?.message ?? json?.error ?? json?.errorMessages ?? json?.errorMessage ?? json?.description
  const why = clean(typeof said === 'string' ? said : said ? JSON.stringify(said) : '').replace(/\s+/g, ' ').slice(0, 300)
  throw new ServiceError(tr`${name} отказал (${status})${why ? `: ${why}` : status === 403 ? tr(': у ключа нет на это прав') : ''}`, { status })
}

const rootOf = ({ url }: { url: string }) => url.replace(/\/+$/, '')
const part = encodeURIComponent

// ---------- GitLab ----------

export interface MergeRequest {
  iid: number, url: string, state: 'opened' | 'merged' | 'closed' | 'locked', sha: string, mergedAt?: number, mergedAs?: string
  conflicts: boolean, pipeline?: { id: number, status: string, url: string }, reviewers: string[], approved?: boolean
}
export interface Remark { id: string, who: string, text: string, at: number, where?: string }

export const gitlab = (service: Service, path: string, options: Call = {}) =>
  call(service.name, `${rootOf(service)}/api/v4/${path}`, { ...options, headers: { 'private-token': keyOf(service.token, service.name) } })

/** "group/project" of a repository that lives on this GitLab. */
export function projectOn(service: Service, remote: string): string {
  const [, host, path] = /^[a-z][\w+.-]*:\/\/(?:[^/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(remote) ?? /^(?:[^/:]*@)?([^/:]+):(?!\/\/)(.+)$/.exec(remote) ?? []
  if (!host) throw new ServiceError(tr('У проекта нет удалённого репозитория'))
  const root = new URL(service.url)
  // Git over ssh may live under a name of its own, so only the domain has to be the same.
  const domain = (name: string) => name.toLowerCase().split('.').slice(-2).join('.')
  if (domain(host) !== domain(root.hostname)) throw new ServiceError(tr`Проект лежит на ${host}, а подключён ${root.hostname}`)
  const base = root.pathname.replace(/^\/|\/$/g, ''), name = path.replace(/^\/+/, '').replace(/\.git\/?$/, '').replace(/\/+$/, '')
  return base && name.startsWith(`${base}/`) ? name.slice(base.length + 1) : name
}

const mrOf = (row: any): MergeRequest => ({
  iid: row.iid, url: row.web_url, state: row.state, sha: row.sha ?? '', conflicts: row.has_conflicts === true,
  ...(row.merged_at && { mergedAt: Date.parse(row.merged_at) }), ...((row.merge_commit_sha ?? row.squash_commit_sha) && { mergedAs: row.merge_commit_sha ?? row.squash_commit_sha }),
  ...(row.head_pipeline && { pipeline: { id: row.head_pipeline.id, status: row.head_pipeline.status, url: row.head_pipeline.web_url } }),
  reviewers: [...new Set<string>([...(row.reviewers ?? []), ...(row.assignees ?? [])].map((user: any) => String(user.username)))],
})

export const gitlabMe = async (service: Service): Promise<string> => (await gitlab(service, 'user')).username
export const defaultBranch = async (service: Service, project: string): Promise<string> => (await gitlab(service, `projects/${part(project)}`)).default_branch ?? 'main'
export const mergeRequest = async (service: Service, project: string, iid: number): Promise<MergeRequest> => mrOf(await gitlab(service, `projects/${part(project)}/merge_requests/${iid}`))

/** An attempt that was cut off may have opened it already. */
export async function openMerge(service: Service, project: string, { branch, target, title, text }: { branch: string, target: string, title: string, text: string }): Promise<MergeRequest> {
  const path = `projects/${part(project)}/merge_requests`
  const [there] = await gitlab(service, path, { query: { source_branch: branch, state: 'opened' } })
  return mrOf(there ?? await gitlab(service, path, { method: 'POST', body: { source_branch: branch, target_branch: target, title, description: text, remove_source_branch: true } }))
}

/** What people have written and nobody has closed yet. */
export async function remarks(service: Service, project: string, iid: number): Promise<Remark[]> {
  const found: Remark[] = []
  for (let page = 1; page <= 10; page++) {
    const rows: any[] = await gitlab(service, `projects/${part(project)}/merge_requests/${iid}/discussions`, { query: { per_page: 100, page } })
    for (const { notes } of rows) for (const note of notes ?? []) {
      if (note.system || note.resolved || note.author?.username === service.me) continue
      found.push({ id: `gl${note.id}`, who: String(note.author?.username ?? ''), text: clean(note.body).slice(0, 4000), at: Date.parse(note.created_at) || 0,
        ...(note.position?.new_path && { where: `${note.position.new_path}:${note.position.new_line ?? note.position.old_line ?? ''}` }) })
    }
    if (rows.length < 100) break
  }
  return found.sort((a, b) => a.at - b.at)
}

/** The ends of the logs of the jobs that have failed. */
export async function failedJobs(service: Service, project: string, pipeline: number): Promise<{ name: string, log: string }[]> {
  const jobs: any[] = await gitlab(service, `projects/${part(project)}/pipelines/${pipeline}/jobs`, { query: { 'scope[]': 'failed', per_page: 20 } })
  return Promise.all(jobs.filter(job => !job.allow_failure).slice(0, 3).map(async ({ id, name }) => ({
    name: clean(name), log: clean((await gitlab(service, `projects/${part(project)}/jobs/${id}/trace`, { text: true }).catch(() => '')).slice(-6000)).slice(-3000),
  })))
}

/** Has this merge request reached the environment? `upTo`: where the next look may begin, so that in a busy project none is missed. */
export async function deployedAt(service: Service, project: string, environment: string, iid: number, since: number): Promise<{ here: boolean, upTo?: number }> {
  const path = `projects/${part(project)}/deployments`
  let upTo: number | undefined
  for (let page = 1; page <= 3; page++) {
    const rows: any[] = await gitlab(service, path, { query: { environment, status: 'success', order_by: 'finished_at', sort: 'asc', finished_after: new Date(since).toISOString(), per_page: 50, page } })
    for (const row of rows) {
      const inside: any[] = await gitlab(service, `${path}/${row.id}/merge_requests`, { query: { per_page: 100 } })
      if (inside.some(mr => mr.iid === iid)) return { here: true }
      // A little back: a deployment is touched after it has finished too.
      const at = Date.parse(row.deployable?.finished_at ?? row.created_at)
      if (at) upTo = Math.max(upTo ?? since, at)
    }
    if (rows.length < 50) break
  }
  return { here: false, upTo }
}

/** The last rollout to the environment, if it has failed. Nobody else would tell of it while the run waits for a good one. */
export async function failedRollout(service: Service, project: string, environment: string, since: number): Promise<{ id: number, url?: string, log: string } | undefined> {
  const [row]: any[] = await gitlab(service, `projects/${part(project)}/deployments`, { query: { environment, order_by: 'created_at', sort: 'desc', per_page: 1 } })
  if (row?.status !== 'failed' || !(Date.parse(row.created_at) >= since)) return undefined
  const job = row.deployable, log = job?.id ? await gitlab(service, `projects/${part(project)}/jobs/${job.id}/trace`, { text: true }).catch(() => '') : ''
  return { id: row.id, ...(job?.web_url && { url: String(job.web_url) }), log: clean(log.slice(-6000)).slice(-3000) }
}

// ---------- Rocket.Chat ----------

export const rocket = (service: Service, path: string, options: Call = {}) =>
  call(service.name, `${rootOf(service)}/api/v1/${path}`, { ...options, headers: { 'x-auth-token': keyOf(service.token, service.name), 'x-user-id': service.user ?? '' } })

export const rocketMe = async (service: Service): Promise<string> => (await rocket(service, 'me')).username

export interface Room { id: string, kind: 'd' | 'c' | 'p', name: string, at: number, slug?: string } // slug: by which it may be written to
export async function rooms(service: Service, since: number): Promise<Room[]> {
  const { update = [] } = await rocket(service, 'rooms.get', { query: { updatedSince: new Date(since).toISOString() } })
  return update.filter((room: any) => ['d', 'c', 'p'].includes(room.t)).map((room: any): Room => ({
    id: room._id, kind: room.t, at: Date.parse(room.lm ?? room._updatedAt) || 0, slug: room.t !== 'd' ? room.name : room.usernames?.length === 2 ? room.usernames.find((name: string) => name !== service.me) : undefined,
    name: clean(room.fname ?? room.name ?? (room.usernames ?? []).filter((name: string) => name !== service.me).join(', ')) || tr('личное'),
  }))
}

export interface Message { id: string, at: number, who: string, text: string }
export async function history(service: Service, room: Room, since: number): Promise<Message[]> {
  const kind = { d: 'im', c: 'channels', p: 'groups' }[room.kind]
  const { messages = [] } = await rocket(service, `${kind}.history`, { query: { roomId: room.id, oldest: new Date(since).toISOString(), count: 200 } })
  return messages.filter((row: any) => !row.t && row.msg).map((row: any): Message => ({
    id: String(row._id), at: Date.parse(row.ts) || 0, who: String(row.u?.username ?? ''), text: clean(row.msg).slice(0, 4000),
  })).sort((a: Message, b: Message) => a.at - b.at)
}

// ---------- writing ----------

/** `to`: @login, #room, or the id of a room. */
export const sayInChat = (service: Service, to: string, text: string): Promise<unknown> =>
  rocket(service, 'chat.postMessage', { method: 'POST', body: { ...(/^[@#]/.test(to) ? { channel: to } : { roomId: to }), text } })

export const servicedesk = (service: Service, path: string, options: Call = {}) =>
  call(service.name, `${rootOf(service)}/rest/servicedeskapi/${path}`, { ...options, headers: { authorization: `Bearer ${keyOf(service.token, service.name)}`, 'x-experimentalapi': 'opt-in' } })
export interface Desk { desk: string, request: string, name: string }
/** Every kind of request the owner may open, with the desk that takes it. */
export async function desks(service: Service): Promise<Desk[]> {
  const { values = [] } = await servicedesk(service, 'servicedesk', { query: { limit: 50 } })
  return (await Promise.all(values.slice(0, 20).map(async ({ id, projectName }: any) => {
    const { values: kinds = [] } = await servicedesk(service, `servicedesk/${part(String(id))}/requesttype`, { query: { limit: 100 } })
    return kinds.map((kind: any): Desk => ({ desk: String(id), request: String(kind.id), name: [projectName, kind.name].map(clean).filter(Boolean).join(': ') }))
  }))).flat()
}
export async function openRequest(service: Service, title: string, text: string): Promise<string> {
  if (!service.desk || !service.request) throw new ServiceError(tr('Выберите вид обращения у Service Desk в «Ключах и сервисах»'))
  const made = await servicedesk(service, 'request', {
    method: 'POST', body: { serviceDeskId: service.desk, requestTypeId: service.request, requestFieldValues: { summary: title, description: text } },
  })
  return String(made.issueKey)
}

export const tellOwner = (service: Service, text: string): Promise<unknown> =>
  call(service.name, `${rootOf(service)}/bot${keyOf(service.token, service.name)}/sendMessage`, { method: 'POST', body: { chat_id: service.chat, text: text.slice(0, 4000) } })

export const jira = (tracker: TrackerConfig, path: string, options: Call = {}) =>
  call('Jira', `${rootOf(tracker)}/rest/api/2/${path}`, { ...options, headers: { authorization: `Bearer ${keyOf(tracker.token, 'Jira')}` } })

const KEY = /^[A-Z][A-Z0-9_]*-\d+$/
const issue = (key: string) => KEY.test(key) ? `issue/${key}` : (() => { throw new ServiceError(tr`${key} не похоже на номер тикета`) })()
export const jiraComment = (tracker: TrackerConfig, key: string, text: string): Promise<unknown> => jira(tracker, `${issue(key)}/comment`, { method: 'POST', body: { body: text } })
/** The link stands among the links of the ticket; the same address is never there twice. */
export const jiraLink = (tracker: TrackerConfig, key: string, url: string, title: string): Promise<unknown> =>
  jira(tracker, `${issue(key)}/remotelink`, { method: 'POST', body: { globalId: url, object: { url, title } } })
export async function jiraMove(tracker: TrackerConfig, key: string, status: string): Promise<void> {
  const same = (name: unknown) => String(name ?? '').trim().toLowerCase() === status.trim().toLowerCase()
  const { fields } = await jira(tracker, issue(key), { query: { fields: 'status' } })
  if (same(fields?.status?.name)) return
  const { transitions = [] } = await jira(tracker, `${issue(key)}/transitions`)
  const way = transitions.find(({ name, to }: any) => same(to?.name) || same(name))
  if (!way) throw new ServiceError(tr`Из «${fields?.status?.name}» нельзя перевести в «${status}». Можно: ${transitions.map(({ to, name }: any) => to?.name ?? name).join(', ') || tr('никуда')}`)
  await jira(tracker, `${issue(key)}/transitions`, { method: 'POST', body: { transition: { id: way.id } } })
}
/** The tickets this one is tied to, with how. */
export async function jiraTies(tracker: TrackerConfig, key: string): Promise<{ key: string, title: string, how: string, status: string }[]> {
  const { fields = {} } = await jira(tracker, issue(key), { query: { fields: 'issuelinks,parent,subtasks' } })
  const tie = (row: any, how: unknown) => row?.key && KEY.test(row.key) ? [{ key: row.key, title: clean(row.fields?.summary), how: clean(how), status: clean(row.fields?.status?.name) }] : []
  return [...tie(fields.parent, tr('часть')), ...(fields.subtasks ?? []).flatMap((row: any) => tie(row, tr('подзадача'))),
    ...(fields.issuelinks ?? []).flatMap((link: any) => [...tie(link.outwardIssue, link.type?.outward), ...tie(link.inwardIssue, link.type?.inward)])].slice(0, 20)
}

// ---------- is the service alive ----------

export type Probe = { kind: 'http', url: string, status?: number, match?: string } | { kind: 'loki', service: string, query: string, most: number }

/** What is wrong, or undefined. */
export async function ask(probe: Probe, services: Service[], minutes: number): Promise<string | undefined> {
  if (probe.kind === 'loki') {
    const service = services.find(({ id }) => id === probe.service)
    if (!service) throw new ServiceError(tr('Сервис с логами отключён'))
    const now = Date.now(), key = resolveSecret(service.token)
    const { data } = await call(service.name, `${rootOf(service)}/loki/api/v1/query_range`, {
      ...(key && { headers: { authorization: `Bearer ${key}` } }), query: { query: probe.query, start: `${now - minutes * 60_000}000000`, end: `${now}000000`, limit: 200, direction: 'backward' },
    })
    const lines: string[] = (data?.result ?? []).flatMap((stream: any) => (stream.values ?? []).map(([, line]: [string, string]) => line))
    return lines.length > probe.most ? tr`в логах ${lines.length}${lines.length === 200 ? '+' : ''} строк по запросу: ${clean(lines[0]).slice(0, 300)}` : undefined
  }
  const host = new URL(probe.url).host
  try {
    const response = await fetch(probe.url, { redirect: 'manual', signal: AbortSignal.timeout(WAIT_MS) })
    const body = (await response.text()).slice(0, 200_000)
    if (response.status !== (probe.status ?? 200)) return tr`${host} отвечает ${response.status}, а нужно ${probe.status ?? 200}`
    if (probe.match && !body.includes(probe.match)) return tr`в ответе ${host} нет «${probe.match}»`
  } catch {
    return tr`${host} не отвечает`
  }
}

// ---------- what the owner connects ----------

export const services = (store: Store): Service[] => store.docs<Service>('service')
export const serviceOf = (store: Store, type: ServiceType, id?: string): Service => {
  const all = services(store).filter(service => service.type === type)
  const found = id ? all.find(service => service.id === id) : all[0]
  if (!found) throw new ServiceError(tr`${SERVICES[type].title} не подключён. Подключите его в «Ключах и сервисах»`)
  return found
}

/** Who the service says the owner is. Throws when the key does not fit. */
export async function meet(service: Service): Promise<string> {
  switch (service.type) {
    case 'gitlab': return gitlabMe(service)
    case 'rocketchat': return rocketMe(service)
    case 'telegram': return (await call(service.name, `${rootOf(service)}/bot${keyOf(service.token, service.name)}/getMe`)).result.username
    case 'desk': await servicedesk(service, 'servicedesk'); return ''
    case 'loki': {
      const key = resolveSecret(service.token)
      await call(service.name, `${rootOf(service)}/loki/api/v1/labels`, key ? { headers: { authorization: `Bearer ${key}` } } : {})
      return ''
    }
  }
}

export function checkUrl(url: unknown): string {
  if (!isTrackerUrl(url)) throw new ServiceError(tr('Адрес: нужен https://, без имени, пароля и вопросительного знака'))
  return url.replace(/\/+$/, '')
}
export const isCompany = ({ url, type }: Service): boolean => type !== 'telegram' && !isLocal(url)
