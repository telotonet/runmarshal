import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

// A made-up company on this Mac: GitLab, Rocket.Chat, Jira that may be written to, a service under watch and its logs.

export interface Note { id: number, who: string, text: string, resolved?: boolean }
export interface Merge { iid: number, branch: string, target: string, title: string, text: string, state: 'opened' | 'merged' | 'closed', notes: Note[], reviewers: string[], pipeline?: { id: number, status: string }, mergedAt?: string }
export interface Company {
  url: string
  merges: Merge[]
  deployed: { env: string, iid: number, status?: string }[]
  rooms: { _id: string, t: string, name?: string, usernames?: string[], lm: string }[]
  messages: Record<string, { _id: string, ts: string, msg: string, u: { username: string } }[]>
  tickets: Record<string, { summary: string, description?: string, status: string, assignee?: string, links?: string[] }>
  comments: { key: string, text: string }[]
  links: { key: string, url: string }[]
  posted: { to: string, text: string }[]
  logs: string[]           // what Loki finds
  health: number           // what the service under watch answers
  down: boolean
  envs: string[]           // environments of GitLab
  level: number            // what the owner is in the project: 30 is a developer
  people: string[]         // logins and rooms of the chat
  refused: string[]        // keys that are not taken any more
  forbidden: string[]      // rights the owner does not have in Jira
  keys: string[]
  say(room: string, who: string, text: string): void
  close(): Promise<void>
}

const STATUSES = ['To Do', 'In Progress', 'Done']

export async function company(): Promise<Company> {
  let last = 0
  const co: Company = {
    url: '', merges: [], deployed: [], rooms: [], messages: {}, tickets: {}, comments: [], links: [], posted: [], logs: [], health: 200, down: false, keys: [], envs: ['dev', 'production'], level: 30, people: ['ivan'], refused: [], forbidden: [],
    say(room, who, text) {
      const ts = new Date().toISOString(), found = co.rooms.find(({ _id }) => _id === room)
      if (found) found.lm = ts
      else co.rooms.push({ _id: room, t: room.startsWith('@') ? 'd' : 'p', ...(room.startsWith('@') ? { usernames: ['me', who] } : { name: room }), lm: ts });
      (co.messages[room] ??= []).push({ _id: `m${++last}`, ts, msg: text, u: { username: who } })
    },
    close: () => new Promise(done => { server.close(() => done()); server.closeAllConnections() }),
  }
  const mr = (merge: Merge) => ({
    iid: merge.iid, web_url: `${co.url}/group/app/-/merge_requests/${merge.iid}`, state: merge.state, sha: 'x', has_conflicts: false, merged_at: merge.mergedAt ?? null,
    head_pipeline: merge.pipeline ? { ...merge.pipeline, web_url: `${co.url}/p/${merge.pipeline.id}` } : null, reviewers: merge.reviewers.map(username => ({ username })), assignees: [],
  })
  const issue = (key: string) => {
    const ticket = co.tickets[key]
    return ticket && { id: key, key, fields: {
      summary: ticket.summary, description: ticket.description ?? null, labels: [], assignee: { key: 'me', name: 'me', displayName: 'Я' }, project: { id: '1', key: key.split('-')[0], name: 'Проект' },
      status: { name: ticket.status, statusCategory: { key: ticket.status === 'Done' ? 'done' : 'new' } }, attachment: [], comment: { comments: [], total: 0, startAt: 0, maxResults: 0 },
      issuelinks: (ticket.links ?? []).map(other => ({ type: { outward: 'блокирует' }, outwardIssue: { key: other, fields: { summary: co.tickets[other]?.summary, status: { name: co.tickets[other]?.status } } } })), subtasks: [],
    } }
  }
  const answer = (method: string, path: string, query: URLSearchParams, body: any): [number, unknown] | undefined => {
    const gl = /^\/api\/v4\/(.*)$/.exec(path)?.[1]
    if (gl !== undefined) {
      if (gl === 'personal_access_tokens/self') return [200, { scopes: ['api'], expires_at: '2030-03-12' }]
      if (gl === 'user') return [200, { username: 'me' }]
      if (gl === 'projects/group%2Fapp') return [200, { default_branch: 'main', permissions: { project_access: { access_level: co.level }, group_access: null } }]
      const rest = /^projects\/group%2Fapp\/(.*)$/.exec(gl)?.[1] ?? ''
      if (rest === 'merge_requests' && method === 'GET') return [200, co.merges.filter(({ branch, state }) => branch === query.get('source_branch') && state === 'opened').map(mr)]
      if (rest === 'merge_requests') {
        const merge: Merge = { iid: co.merges.length + 1, branch: body.source_branch, target: body.target_branch, title: body.title, text: body.description, state: 'opened', notes: [], reviewers: ['lead'] }
        co.merges.push(merge)
        return [201, mr(merge)]
      }
      const [, iid, more] = /^merge_requests\/(\d+)(?:\/(.*))?$/.exec(rest) ?? [], merge = co.merges[Number(iid) - 1]
      if (merge) return more === 'discussions'
        ? [200, merge.notes.map(({ id, who, text, resolved = false }) => ({ id: `d${id}`, notes: [{ id, body: text, author: { username: who }, system: false, resolved, created_at: new Date().toISOString() }] }))]
        : [200, mr(merge)]
      if (/^pipelines\/\d+\/jobs$/.test(rest)) return [200, [{ id: 5, name: 'test', allow_failure: false }]]
      if (rest === 'jobs/5/trace') return [200, 'Error: сломан тест оплаты']
      if (rest === 'environments') return [200, co.envs.filter(name => !query.has('name') || query.get('name') === name).map(name => ({ name }))]
      if (rest === 'repository/branches/main') return [200, { name: 'main' }]
      if (rest === 'deployments') return [200, co.deployed.flatMap(({ env, status = 'success' }, id) => env === query.get('environment') && [null, status].includes(query.get('status')) ? [{ id, status, created_at: new Date().toISOString(), deployable: { id: 5, web_url: `${co.url}/job/5` } }] : []).sort((a, b) => query.get('sort') === 'desc' ? b.id - a.id : a.id - b.id)]
      const deployment = /^deployments\/(\d+)\/merge_requests$/.exec(rest)?.[1]
      if (deployment) return [200, [{ iid: co.deployed[Number(deployment)].iid }]]
    }
    const rc = /^\/api\/v1\/(.*)$/.exec(path)?.[1]
    if (rc === 'me') return [200, { username: 'me' }]
    if (rc === 'users.info' || rc === 'rooms.info') return co.people.includes(query.get('username') ?? query.get('roomName')!) ? [200, { success: true }] : [400, { success: false, error: 'not found' }]
    if (rc === 'rooms.get') return [200, { update: co.rooms }]
    if (rc?.endsWith('.history')) return [200, { messages: (co.messages[query.get('roomId')!] ?? []).filter(({ ts }) => ts > query.get('oldest')!) }]
    if (rc === 'chat.postMessage') return co.posted.push({ to: body.channel ?? body.roomId, text: body.text }), [200, { success: true }]
    const jira = /^\/rest\/api\/2\/(.*)$/.exec(path)?.[1]
    if (jira === 'myself') return [200, { key: 'me', name: 'me', displayName: 'Я', active: true }]
    if (jira === 'project') return [200, [{ id: '1', key: 'APP', name: 'Приложение', archived: false }]]
    if (jira === 'project/APP') return [200, { key: 'APP' }]
    if (jira === 'project/APP/statuses') return [200, [{ statuses: STATUSES.map(name => ({ name })) }]]
    if (jira === 'status') return [200, STATUSES.map(name => ({ name }))]
    if (jira === 'mypermissions') return [200, { permissions: Object.fromEntries(['ADD_COMMENTS', 'TRANSITION_ISSUES'].map(name => [name, { havePermission: !co.forbidden.includes(name) }])) }]
    if (jira === 'search') { const issues = Object.keys(co.tickets).filter(key => co.tickets[key].status === 'To Do').map(issue); return [200, { startAt: 0, maxResults: 50, total: issues.length, issues }] }
    const [, key, what] = /^issue\/([A-Z]+-\d+)(?:\/(\w+))?$/.exec(jira ?? '') ?? []
    if (key && !co.tickets[key]) return [404, { errorMessages: ['Issue Does Not Exist'] }]
    if (key && !what) return [200, issue(key)]
    if (what === 'comment') return co.comments.push({ key, text: body.body }), [201, {}]
    if (what === 'remotelink') return co.links.push({ key, url: body.object.url }), [201, {}]
    if (what === 'transitions' && method === 'GET') return [200, { transitions: STATUSES.map((name, id) => ({ id: String(id), name, to: { name } })) }]
    if (what === 'transitions') return co.tickets[key].status = STATUSES[body.transition.id], [200, {}]
    if (path === '/rest/servicedeskapi/servicedesk') return [200, { values: [{ id: 4, projectName: 'IT' }] }]
    if (path === '/rest/servicedeskapi/servicedesk/4/requesttype') return [200, { values: [{ id: 17, name: 'Доступ' }] }]
    if (path === '/rest/servicedeskapi/servicedesk/4/requesttype/17') return [200, { id: 17 }]
    if (path === '/rest/servicedeskapi/request') return co.posted.push({ to: 'desk', text: body.requestFieldValues.summary }), [201, { issueKey: 'HELP-7' }]
    if (path === '/loki/api/v1/query_range') return [200, { data: { result: [{ values: co.logs.map((line, at) => [String(at), line]) }] } }]
    if (path === '/health') return [co.health, { ok: co.health === 200 }]
  }
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const url = new URL(req.url!, 'http://x'), key = req.headers['private-token'] ?? req.headers['x-auth-token'] ?? req.headers.authorization?.replace('Bearer ', '')
    if (key) co.keys.push(String(key))
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body))
    if (co.down) return send(503, {})
    if (key === 'wrong' || co.refused.includes(String(key))) return send(401, {})
    send(...answer(req.method!, url.pathname, url.searchParams, text ? JSON.parse(text) : undefined) ?? [404, { message: '404 Not Found' }])
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  co.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return co
}
