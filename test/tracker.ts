import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TrackerConfig } from '../src/types.ts'

// A made-up Jira on this Mac. It understands enough of JQL to give away a filter that gets out of its brackets,
// and it breaks the test on any request that is not a GET.

export interface Issue {
  key: string
  assignee?: string        // name of a user
  labels?: string[]
  title?: string
  text?: string | null
  status?: 'new' | 'indeterminate' | 'done'
  priority?: number        // 1 is the highest
  comments?: { body: string, created: string, author?: string }[]
  files?: number
}

export interface FakeJira {
  config: TrackerConfig    // its key is in the environment as FAKE_JIRA_KEY
  issues: Issue[]
  me: string
  people: Record<string, string> // login and the whole name
  names: Record<string, string>  // of projects, by their keys
  asked: { path: string, jql?: string, authorization?: string }[]
  /** What the queries themselves have found, before anybody has checked the answer. */
  found: string[]
  /** Answers instead of the usual ones: by the end of the path, or '*' for all. */
  answers: Record<string, [status: number, body: string | object, headers?: Record<string, string>]>
  writes: string[]
  /** Call it at the end of each test. */
  assertReadOnly(): void
  close(): Promise<void>
}

export const JIRA_KEY = 'made-up-jira-key-0123456789'
export const keyOfUser = (name: string) => `JIRAUSER-${name}`

const project = (key: string) => key.slice(0, key.lastIndexOf('-'))
const titleOf = ({ key, title = `Тикет ${key}` }: Issue) => title
const user = (name?: string, displayName = `Человек ${name}`) => name === undefined ? null : { key: keyOfUser(name), name, displayName, emailAddress: `${name}@example.com`, active: true }

export async function fakeJira(issues: Issue[] = [], { path = '' } = {}): Promise<FakeJira> {
  process.env.FAKE_JIRA_KEY = JIRA_KEY
  const jira: FakeJira = {
    config: { type: 'jira', url: '', token: 'env:FAKE_JIRA_KEY' }, issues, me: 'me', people: { me: 'Я Сам', bob: 'Боб Соседов', 'i.petrov': 'Иван Петров', 'i.petrova': 'Ирина Петрова' }, names: {}, asked: [], found: [], answers: {}, writes: [],
    assertReadOnly() { if (jira.writes.length) throw new Error(`Jira must only be read, but got: ${jira.writes.join(', ')}`) },
    close: () => new Promise(done => { server.close(() => done()); server.closeAllConnections() }),
  }
  const view = (issue: Issue) => ({
    id: '1', key: issue.key, self: `${jira.config.url}/rest/api/2/issue/1`,
    fields: {
      summary: titleOf(issue), description: issue.text ?? null, labels: issue.labels ?? [], assignee: user(issue.assignee),
      project: { id: '1', key: project(issue.key), name: project(issue.key) },
      status: { name: 'x', statusCategory: { id: 1, key: issue.status ?? 'new', name: 'x' } },
      attachment: Array.from({ length: issue.files ?? 0 }, (_, id) => ({ id: String(id), filename: `file-${id}.png`, author: user('bob') })),
      comment: {
        comments: (issue.comments ?? []).map(({ body, created, author }, id) => ({ id: String(id), body, created, updated: created, author: user(author ?? 'bob') })),
        maxResults: issue.comments?.length ?? 0, total: issue.comments?.length ?? 0, startAt: 0,
      },
    },
  })
  const answer = (route: string, query: URLSearchParams): [number, unknown] => {
    if (route === 'myself') return [200, user(jira.me)]
    // The words stand in the login, the name or the address, as the real one looks for them.
    if (route === 'user/search') return [200, Object.entries(jira.people).filter(([name, whole]) => `${name} ${whole} ${name}@example.com`.toLowerCase().includes((query.get('username') ?? '-').toLowerCase())).map(([name, whole]) => user(name, whole))]
    if (route === 'project') return [200, [...new Set(jira.issues.map(({ key }) => project(key)))].map((key, id) => ({ id: String(id), key, name: jira.names[key] ?? `Проект ${key}`, archived: false }))]
    if (route === 'search') {
      try {
        const found = search(query.get('jql') ?? '', jira.issues, jira.me)
        jira.found.push(...found.map(({ key }) => key))
        const startAt = Number(query.get('startAt') ?? 0)
        return [200, { startAt, maxResults: 50, total: found.length, issues: found.slice(startAt, startAt + Number(query.get('maxResults') ?? 50)).map(view) }]
      } catch (error) {
        return [400, { errorMessages: [(error as Error).message], errors: {} }]
      }
    }
    const issue = jira.issues.find(({ key }) => route === `issue/${key}`)
    return issue ? [200, view(issue)] : [404, { errorMessages: ['Issue Does Not Exist'], errors: {} }]
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x')
    if (req.method !== 'GET') jira.writes.push(`${req.method} ${url.pathname}`)
    const route = url.pathname.slice(`${path}/rest/api/2/`.length)
    jira.asked.push({ path: url.pathname, jql: url.searchParams.get('jql') ?? undefined, authorization: req.headers.authorization })
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body))
    const given = jira.answers[route] ?? jira.answers['*']
    if (given) return send(...given)
    if (req.method !== 'GET') return send(405, 'read only')
    if (!url.pathname.startsWith(`${path}/rest/api/2/`)) return send(404, '<html>')
    if (req.headers.authorization !== `Bearer ${process.env.FAKE_JIRA_KEY}`) return send(401, '<html>Unauthorized (401)</html>')
    send(...answer(route, url.searchParams))
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  jira.config.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`
  return jira
}

// ---------- JQL ----------

type Test = (issue: Issue) => boolean
const RANKS: Record<string, (issue: Issue) => string | number> = { priority: ({ priority = 3 }) => -priority, created: ({ key }) => Number(key.split('-')[1]), key: ({ key }) => key }

/** AND, OR, NOT, brackets, = != ~ in, strings in both kinds of quotes with escapes, ORDER BY. There are no comments in JQL. */
export function search(jql: string, issues: Issue[], me: string): Issue[] {
  const tokens: { text: string, quoted: boolean }[] = []
  let rest = jql
  while ((rest = rest.trimStart())) {
    const found = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(!=|!~|[=~(),])|((?:[^\s"'\\=!~(),;#/*]|\\.)+))/s.exec(rest)
    if (!found) throw new Error(`Error in the JQL Query: the character '${rest[0]}' is a reserved JQL character`)
    const text = (found[1] ?? found[2] ?? found[3] ?? found[4]).replace(/\\(.)/gs, (_, char) => {
      if (!'"\'\\tnr u'.includes(char)) throw new Error(`Error in the JQL Query: '\\${char}' is an illegal JQL escape sequence`)
      return char
    })
    tokens.push({ text, quoted: found[1] !== undefined || found[2] !== undefined })
    rest = rest.slice(found[0].length)
  }
  let at = 0
  const is = (word: string) => tokens[at] !== undefined && !tokens[at].quoted && tokens[at].text.toLowerCase() === word
  const eat = (word: string) => is(word) && !!++at
  const need = (word: string) => { if (!eat(word)) throw new Error(`Error in the JQL Query: expecting '${word}' but got '${tokens[at]?.text ?? 'the end'}'`) }
  const value = (): string => {
    const { text, quoted } = tokens[at++] ?? { text: ')', quoted: false }
    if (!quoted && /^[=~(),]$|^!/.test(text)) throw new Error('Error in the JQL Query: expecting a value')
    if (!quoted && eat('(')) {
      need(')')
      if (text.toLowerCase() !== 'currentuser') throw new Error(`Unable to find JQL function '${text}()'`)
      return me
    }
    return text
  }
  const either = (): Test => {
    let left = both()
    while (eat('or')) { const [a, b] = [left, both()]; left = issue => a(issue) || b(issue) }
    return left
  }
  const both = (): Test => {
    let left = single()
    while (eat('and')) { const [a, b] = [left, single()]; left = issue => a(issue) && b(issue) }
    return left
  }
  const single = (): Test => {
    if (eat('not')) { const inner = single(); return issue => !inner(issue) }
    if (eat('(')) { const inner = either(); need(')'); return inner }
    const field = value().toLowerCase()
    const values = (issue: Issue): string[] => {
      switch (field) {
        case 'project': return [project(issue.key)]
        case 'assignee': return issue.assignee === undefined ? [] : [issue.assignee]
        case 'labels': return issue.labels ?? []
        case 'statuscategory': return [issue.status ?? 'new']
        case 'summary': return [titleOf(issue)]
        case 'key': return [issue.key]
        default: throw new Error(`Field '${field}' does not exist or you do not have permission to view it.`)
      }
    }
    values({ key: 'X-1' })
    const has = (issue: Issue, wanted: string) => values(issue).some(own => own.toLowerCase() === wanted.toLowerCase())
    if (eat('in')) {
      need('(')
      const wanted = [value()]
      while (eat(',')) wanted.push(value())
      need(')')
      return issue => wanted.some(one => has(issue, one))
    }
    const sign = ['=', '!=', '~'].find(eat)
    if (!sign) throw new Error(`Error in the JQL Query: expecting an operator after '${field}'`)
    const wanted = value()
    return sign === '~' ? issue => values(issue).some(own => own.toLowerCase().includes(wanted.toLowerCase())) : issue => has(issue, wanted) === (sign === '=')
  }

  const test = tokens.length && !is('order') ? either() : () => true
  const order: [rank: (issue: Issue) => string | number, sign: number][] = []
  if (eat('order')) {
    need('by')
    do {
      const field = value().toLowerCase()
      if (!RANKS[field]) throw new Error(`Not able to sort using field '${field}'.`)
      order.push([RANKS[field], eat('desc') ? -1 : (eat('asc'), 1)])
    } while (eat(','))
  }
  if (at < tokens.length) throw new Error(`Error in the JQL Query: expecting the end but got '${tokens[at].text}'`)
  return issues.filter(test).sort((a, b) => {
    for (const [rank, sign] of order) if (rank(a) !== rank(b)) return rank(a) < rank(b) ? -sign : sign
    return 0
  })
}
