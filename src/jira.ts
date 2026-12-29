import { createHash } from 'node:crypto'
import { clean, resolveSecret } from './secrets.ts'
import type { TrackerConfig } from './types.ts'

// Reads the Jira of the owner, a Server or a Data Center. It only asks with GET: there is no way to write anything from here.
// See https://developer.atlassian.com/server/jira/platform/rest/

const WAIT_MS = 20_000
export const MOST = 50             // on one page
const FARTHEST = 1000
const COMMENTS = 5
const LONGEST_TEXT = 30_000
const LONGEST_FILTER = 2000       // it goes in the address
const LONGEST_REST = 24 * 60 * 60_000
const FIELDS = 'summary,description,status,assignee,project,labels,attachment,comment'
const KEY = /^[A-Z][A-Z0-9_]*-\d+$/

export interface Ticket {
  key: string
  url: string
  title: string
  text: string             // the description, the last comments without names, the number of attachments
  version: string          // changes together with the title or the text
  project: string
  described: boolean       // false: there is no description, so the owner has to say what to do
}

/** What of a source matters for the search. Only the tasks of one person are ever found. */
export interface Where {
  assignee?: string        // login; unset: the owner of the key
  project?: string         // key; unset: all
  label?: string           // empty: any
  filter?: string          // JQL of the owner, it can only narrow; its ORDER BY is taken too
}

export type Trouble =
  | 'key'                  // not accepted or not found: only the owner can help
  | 'network'              // no answer, will pass
  | 'busy'                 // asked too often, see `retryAt`
  | 'filter'               // Jira did not understand the query
  | 'address'              // somebody else answers there
  | 'ticket'               // no such ticket, or it must not be taken
  | 'person'               // nobody has this login, or several people suit the name
  | 'many'                 // so many known ones are open that a new one was not found among the first

export class JiraError extends Error {
  kind: Trouble
  retryAt?: number
  constructor(kind: Trouble, message: string, retryAt?: number) {
    super(message)
    this.kind = kind
    this.retryAt = retryAt
  }
}

/** The tasks of the person that suit the source, the first ones first: page after page until there is one that is not `known`. */
export async function find(tracker: TrackerConfig, where: Where, known: (key: string) => boolean = () => false): Promise<Ticket[]> {
  const jql = queryOf(where)
  const he = await assigneeOf(tracker, where.assignee)
  const found: Ticket[] = []
  for (let startAt = 0; startAt < FARTHEST;) {
    const { issues, total } = await get(tracker, 'search', { jql, startAt: String(startAt), maxResults: String(MOST), fields: FIELDS }, where.filter)
    if (!Array.isArray(issues)) throw foreign()
    // The words of the query are not trusted: whatever Jira answers, only what is his gets in.
    found.push(...issues.filter(issue => isOpen(issue) && isHis(issue, he) && (!where.project?.trim() || same(issue.fields.project?.key, where.project))
      && (!where.label?.trim() || (issue.fields.labels ?? []).some((label: unknown) => same(label, where.label)))).map(issue => ticketOf(tracker, issue)))
    startAt += issues.length
    // Jira may leave the total out.
    if (!issues.length || startAt >= (total ?? Infinity) || found.some(({ key }) => !known(key))) return found
  }
  throw new JiraError('many', `Среди первых ${FARTHEST} открытых задач новых нет, дальше не смотрю. Сузьте поиск: проект, метка или свой фильтр`)
}

/** A ticket the owner has named himself: without a label, but still of the same person and not closed. */
export async function one(tracker: TrackerConfig, key: string, assignee?: string): Promise<Ticket> {
  const name = key.trim().toUpperCase()
  if (!KEY.test(name)) throw new JiraError('ticket', 'Номер тикета выглядит так: DEMO-12')
  const he = await assigneeOf(tracker, assignee)
  const issue = await get(tracker, `issue/${name}`, { fields: FIELDS })
  if (!issue.fields || !KEY.test(issue.key)) throw foreign()
  if (!isHis(issue, he)) throw new JiraError('ticket', `Тикет ${issue.key} назначен не на ${assignee ? `@${assignee}` : 'вас'}`)
  if (!isOpen(issue)) throw new JiraError('ticket', `Тикет ${issue.key} уже закрыт`)
  return ticketOf(tracker, issue)
}

/** Whom the owner has named: by the login, by the whole name, or by a part of it that nobody else has. */
export async function person(tracker: TrackerConfig, who: string): Promise<{ login: string, name: string }> {
  const wanted = who.trim().replace(/^@/, '')
  if (!wanted) throw new JiraError('person', 'Напишите имя или логин в Jira')
  const all = await people(tracker, wanted)
  const found = [all.filter(({ name }) => same(name, wanted)), all.filter(({ displayName }) => same(displayName, wanted)), all].find(some => some.length)
  if (!found) throw new JiraError('person', `Не нашёл в Jira человека «${wanted}». Проверьте имя или напишите логин`)
  if (found.length > 1) throw new JiraError('person', `Под «${wanted}» подходят несколько: ${found.slice(0, 5).map(({ name, displayName }) => `${clean(displayName)} (${name})`).join(', ')}${found.length > 5 ? ' и другие' : ''}. Напишите логин`)
  return { login: found[0].name, name: clean(found[0].displayName) || found[0].name }
}

/** The key of the project the owner has named by its key or by its whole name. */
export async function project(tracker: TrackerConfig, named: string): Promise<string> {
  const all = await projects(tracker)
  const found = [all.filter(({ key }) => same(key, named)), all.filter(({ name }) => same(name, named))].find(some => some.length)
  if (!found) throw new JiraError('ticket', `Не нашёл в Jira проект «${named.trim()}». Напишите его ключ, это начало номера задачи, например DEMO`)
  if (found.length > 1) throw new JiraError('ticket', `Проектов с именем «${named.trim()}» несколько: ${found.map(({ key }) => key).join(', ')}. Напишите ключ`)
  return found[0].key
}

export async function projects(tracker: TrackerConfig): Promise<{ key: string, name: string }[]> {
  await myself(tracker) // a public Jira shows some projects to a stranger too
  const found = await get(tracker, 'project')
  if (!Array.isArray(found)) throw foreign()
  return found.filter(({ key, archived }) => typeof key === 'string' && !archived).map(({ key, name }) => ({ key, name: clean(name) || key }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ru'))
}

// ---------- the query ----------

const quoted = (value: string) => `"${value.trim().replace(/[\\"]/g, '\\$&')}"`

/** Throws when the filter could get out of its brackets, so it also serves to check what the owner has typed. */
export function queryOf({ assignee, project, label, filter = '' }: Where): string {
  const { condition, order } = splitFilter(filter)
  return [
    ...(project?.trim() ? [`project = ${quoted(project)}`] : []), `assignee = ${assignee?.trim() ? quoted(assignee) : 'currentUser()'}`, ...(label?.trim() ? [`labels = ${quoted(label)}`] : []), 'statusCategory != Done',
    ...(condition ? [`(${condition})`] : []),
  ].join(' AND ') + ` ORDER BY ${order || 'priority DESC, created ASC'}`
}

function splitFilter(filter: string): { condition: string, order: string } {
  const wrong = (why: string) => new JiraError('filter', `Свой фильтр: ${why}`)
  if (filter.length > LONGEST_FILTER) throw wrong(`не длиннее ${LONGEST_FILTER} знаков`)
  let depth = 0
  // Strings, escaped characters, brackets, words. A quote inside a string is written as \".
  for (const { 0: part, index } of filter.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\\.|["'()\\]|\border\s+by\b/gis)) {
    if (part === '"' || part === "'") throw wrong('кавычка не закрыта')
    if (part === '\\') throw wrong('лишняя черта в конце')
    if (part === '(') depth++
    if (part === ')' && --depth < 0) throw wrong('лишняя закрывающая скобка')
    if (depth === 0 && /^order/i.test(part)) return { condition: filled(filter.slice(0, index)), order: filter.slice(index + part.length).trim() }
  }
  if (depth) throw wrong('скобка не закрыта')
  return { condition: filled(filter), order: '' }
}
// The end is not cut off: after a backslash a blank means something.
const filled = (condition: string) => condition.trim() && condition.trimStart()

// ---------- what has been found ----------

const same = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase()

interface Me { key?: string, name?: string }
async function myself(tracker: TrackerConfig): Promise<Me> {
  const { key, name } = await get(tracker, 'myself')
  if (!key && !name) throw foreign()
  return { key, name }
}

async function people(tracker: TrackerConfig, who: string): Promise<{ key?: string, name: string, displayName?: string }[]> {
  const found = await get(tracker, 'user/search', { username: who, maxResults: '50' })
  if (!Array.isArray(found)) throw foreign()
  return found.filter(({ name }) => typeof name === 'string' && name)
}

// The login in the settings is a whole one: a part of it may belong to somebody else.
async function assigneeOf(tracker: TrackerConfig, login?: string): Promise<Me> {
  if (!login?.trim()) return myself(tracker)
  const he = (await people(tracker, login)).find(({ name }) => same(name, login))
  if (!he) throw new JiraError('person', `В Jira больше нет человека @${login}, или ключ его не видит`)
  return he
}

const isHis = ({ fields }: any, he: Me): boolean => {
  const { key, name } = fields?.assignee ?? {}
  return he.key && key ? he.key === key : !!he.name && he.name === name
}
const isOpen = ({ key, fields }: any): boolean => KEY.test(key) && fields?.status?.statusCategory?.key !== 'done'

function ticketOf(tracker: TrackerConfig, { key, fields }: any): Ticket {
  const { summary, description, comment, attachment, project } = fields
  // The pages of Atlassian show both a page of comments and a plain list.
  const said: any[] = [...(Array.isArray(comment) ? comment : comment?.comments ?? [])].sort((a, b) => Date.parse(a.created) - Date.parse(b.created))
  const comments = said.slice(-COMMENTS).map(({ body }) => clean(body)).filter(Boolean)
  const files = attachment?.length ?? 0
  const what = clean(description)
  const text = [
    what,
    comments.length && `Последние комментарии${said.length > COMMENTS ? ` (${COMMENTS} из ${said.length})` : ''}:\n\n${comments.map(body => `- ${body}`).join('\n\n')}`,
    files && `Вложений: ${files}`,
  ].filter(Boolean).join('\n\n').replace(/\[~[^\]\n]+\]/g, '@кто-то')
  const title = clean(summary).replace(/\s+/g, ' ') || key
  const short = text.length > LONGEST_TEXT ? `${text.slice(0, LONGEST_TEXT)}\n\n(дальше не поместилось, остальное в Jira)` : text
  return {
    key, url: `${rootOf(tracker)}/browse/${key}`, title, text: short, project: project?.key ?? key.slice(0, key.lastIndexOf('-')), described: what !== '',
    version: createHash('sha256').update(JSON.stringify([title, text])).digest('hex').slice(0, 16),
  }
}

// ---------- one request ----------

const rootOf = ({ url }: TrackerConfig) => url.replace(/\/+$/, '')
const foreign = () => new JiraError('address', 'По этому адресу отвечает не Jira. Проверьте адрес')

function keyOf({ token }: TrackerConfig): string {
  let key: string | undefined
  try {
    key = resolveSecret(token)
  } catch {}
  if (!key) throw new JiraError('key', 'Не найден ключ Jira. Укажите его заново')
  // Node would quote the whole header in its error.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new JiraError('key', 'Ключ Jira записан с лишними знаками. Укажите его заново')
  return key
}

async function get(tracker: TrackerConfig, path: string, params: Record<string, string> = {}, filter?: string): Promise<any> {
  const root = rootOf(tracker)
  if (/\.atlassian\.net$/i.test(new URL(root).hostname)) throw new JiraError('address', 'Это облачная Jira, baton умеет читать только свою, на сервере компании')
  const authorization = `Bearer ${keyOf(tracker)}`
  let response: Response
  let text: string
  try {
    response = await fetch(`${root}/rest/api/2/${path}?${new URLSearchParams(params)}`, {
      headers: { authorization, accept: 'application/json' },
      redirect: 'manual', // the key must not go to another address
      signal: AbortSignal.timeout(WAIT_MS),
    })
    text = await response.text()
  } catch (error) {
    throw unreachable(error)
  }
  const { status, headers } = response
  if (status === 403 && path === 'user/search') {
    await myself(tracker) // refused here too, it is the key that does not fit
    throw new JiraError('person', 'Ключ Jira не разрешает искать людей. Выберите «на мне» или другой ключ')
  }
  if (status === 401 || status === 403) throw new JiraError('key', 'Jira не приняла ключ. Он мог кончиться: создайте новый в профиле Jira')
  if (status === 429) throw new JiraError('busy', 'Jira просит спрашивать реже', restOf(headers.get('retry-after')))
  if (status >= 300 && status < 400) throw new JiraError('address', 'Jira отправляет на другой адрес, ключ туда не ушёл. Проверьте адрес, http или https')
  if (status >= 500) throw new JiraError('network', `Jira сейчас не работает (${status})`)
  let body: any
  try {
    body = JSON.parse(text)
  } catch {}
  if (status === 404 && path.startsWith('issue/')) throw new JiraError('ticket', `Тикета ${path.slice('issue/'.length)} нет, или он вам не виден`)
  if (status === 400 && path === 'search') {
    const why = clean([body?.errorMessages].flat().filter(Boolean).join(' ')).replace(/\s+/g, ' ').slice(0, 300)
    throw new JiraError('filter', `Jira не поняла ${filter?.trim() ? 'ваш фильтр. Поправьте или очистите «Свой фильтр»' : 'запрос'}${why && `. Её ответ: ${why}`}`)
  }
  if (status === 414 || status === 431) throw new JiraError('filter', 'Свой фильтр слишком длинный для этой Jira')
  if (status !== 200 || typeof body !== 'object' || body === null) throw foreign()
  return body
}

function restOf(after: string | null): number {
  const now = Date.now()
  const at = after === null || after.trim() === '' ? NaN : Number.isNaN(Number(after)) ? Date.parse(after) : now + Number(after) * 1000
  return Number.isNaN(at) ? now + 60_000 : Math.min(Math.max(at, now), now + LONGEST_REST)
}

function unreachable(error: any): JiraError {
  const code = String(error?.cause?.code ?? error?.code ?? '')
  if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|ERR_SSL/.test(code)) return new JiraError('network', `Мак не доверяет сертификату этой Jira (${code})`)
  return new JiraError('network', `Jira не отвечает${/^[A-Z_]+$/.test(code) ? ` (${code})` : ''}. Проверьте сеть или VPN`)
}
