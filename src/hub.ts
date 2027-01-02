import { hostname } from 'node:os'
import { basename } from 'node:path'
import { accountOf, getConfig, healthKeys, own } from './config.ts'
import { withoutVerdict } from './handoff.ts'
import { buildGraph } from './graph.ts'
import type { Health } from './health.ts'
import { alsoOf, policyOf, untold } from './policy.ts'
import { redact, resolveSecret } from './secrets.ts'
import type { Store } from './store.ts'
import type { Config, Graph, GraphMember, Task, TaskState } from './types.ts'
import { workTask } from './work.ts'
import type { Run } from './flow.ts'
import type { Brief } from './office.ts'
import type { Marshal, Word } from './marshal.ts'
import { deedRest, deedWords } from '../web/deeds.ts'
import { tr } from '../web/language.ts'
import { folderName, folderOf, type Outside } from './external.ts'

const LIMIT_BYTES = 48 * 1024
const ACTIVE: TaskState[] = ['queued', 'running', 'waiting']

export interface HubRunner {
  stop(id: string): unknown
  resume(id: string): unknown
  switch(id: string, agent?: string): unknown
  heal(key?: string): unknown
}

function blocker(health: Health, keys: string[]) {
  const row = health.down(keys)
  // The pause is over, but it still does not work until somebody pays or signs in.
  const until = row && !health.available([row.key]) ? row.until : undefined
  return row && { kind: row.kind, why: redact(row.message ?? ''), until, exact: row.exact }
}

// Times here are epoch ms; the hub snapshot converts them to seconds.
export function agentViews(config: Config, store: Store, health: Health) {
  const running = new Set(store.listTasks({ state: 'running' }).map(task => task.agent))
  const limits = new Map(store.limits().map(row => [row.account, row.windows]))
  const order = [...new Set([...config.teams[config.defaultTeam] ?? [], ...Object.keys(config.agents)])]
  return order.filter(id => Object.hasOwn(config.agents, id)).map(id => {
    const agent = config.agents[id]
    const account = accountOf(id, agent)
    const down = blocker(health, healthKeys(id, agent))
    const state = agent.enabled === false ? 'off' as const : down ? 'down' as const : running.has(id) ? 'busy' as const : 'ok' as const
    return { id, name: agent.name ?? id, type: agent.type, model: agent.model, account, state, ...down, windows: limits.get(account) ?? [] }
  })
}

export function chainViews(config: Config, health: Health) {
  return Object.entries(config.chains).map(([id, items]) => {
    const models = items.flatMap(reference => {
      const slash = reference.indexOf('/')
      const providerId = reference.slice(0, slash)
      const model = reference.slice(slash + 1)
      const provider = config.providers[providerId]
      const spec = provider?.models[model]
      if (!spec) return []
      const down = blocker(health, [`provider:${providerId}`, `model:${reference}`])
      const state = provider.enabled === false ? 'off' as const : down ? 'down' as const : 'ok' as const
      return [{ id: reference, provider: provider.name ?? providerId, name: spec.name ?? model, state, ...down }]
    })
    return { id, default: id === config.defaultChain, now: models.find(model => model.state === 'ok')?.id, models }
  })
}

export function usageToday(store: Store) {
  return store.usageSince(new Date().setHours(0, 0, 0, 0))
}

const seconds = (ms: number | undefined) => ms === undefined ? undefined : ms / 1000
const cut = (text: string | undefined, length: number) => redact(text ?? '').slice(0, length)

const linked = (store: Store, crew: string | undefined) => crew === undefined ? [] : store.linkedTo(crew).map(link => link.from)

/** Nothing of such a crew leaves this Mac: neither its name nor the id, which is made of its folder. */
export function crewHidden(config: Config, store: Store, id: string): boolean {
  const from = linked(store, id)
  if (untold(policyOf(config, { crew: id, linked: from }))) return true
  // A long history is mostly the same: the answer depends on nothing else in a task, and it is asked at every snapshot.
  const kinds = new Map(store.listTasks({ crew: id, top: true }).map(task => [JSON.stringify([task.project, task.tracker, task.work]), task]))
  return [...kinds.values()].some(task => untold(policyOf(config, { task, linked: from }), task))
}

// The hub stands outside the company: of a work project it hears only the number of a task, its state and time.
export function isHidden(config: Config, store: Store, id: string): boolean {
  const task = store.getTask(id)
  if (task?.parent) return isHidden(config, store, task.parent)
  return task !== undefined && untold(policyOf(config, { task, linked: alsoOf(store, task) }), task)
}

function taskView(config: Config, store: Store, task: Task) {
  const times = { created: seconds(task.createdAt), updated: seconds(task.updatedAt), wake: seconds(task.wakeAt) ?? null }
  if (isHidden(config, store, task.id)) return { id: task.id, title: workTask(task.id), state: task.state, ...times, legs: [] }
  // A finished task already says how it ended in its note.
  const steps = store.steps(task.id)
  const working = steps.find(({ state }) => state === 'running') ?? steps.findLast(step => store.legs(step.id).length > 0) ?? task
  const last = task.state === 'done' ? '' : store.journal(working.id, 30).findLast(entry => entry.kind === 'text')?.text ?? ''
  return {
    id: task.id, title: cut(task.title, 120), project: basename(task.project), state: task.state, agent: task.state === 'running' ? working.agent : task.agent,
    note: cut(task.note, 240), ...times,
    legs: (steps.length ? steps : [task]).flatMap(({ id }) => store.legs(id)).slice(-12).map(leg => ({
      agent: leg.agent, start: seconds(leg.startedAt), end: seconds(leg.endedAt) ?? null, outcome: leg.outcome ?? null,
      why: cut(leg.failure?.message, 160), kind: leg.failure?.kind,
    })),
    last: cut(withoutVerdict(last), 240),
  }
}

function hubTasks(config: Config, store: Store) {
  const active = ACTIVE.flatMap(state => store.listTasks({ state, top: true }))
  const rest = store.listTasks({ limit: 20 + active.length, top: true }).filter(task => !ACTIVE.includes(task.state))
  return [...active, ...rest.slice(0, Math.max(0, 20 - active.length))]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(task => taskView(config, store, task))
}

const accountName = (id: string) =>
  ({ claude: 'Claude Code', codex: 'Codex' })[id] ?? id.replace(/^opencode:/, 'OpenCode · ')

function hubUsage(config: Config, store: Store) {
  const totals = new Map<string, { id: string, name: string, requests: number, errors: number, input: number, output: number, cost: number }>()
  for (const row of usageToday(store)) {
    // An agent that works through our own gateway is already counted there, by the provider that answered.
    if (row.provider === 'opencode:baton') continue
    const total = totals.get(row.provider)
      ?? { id: row.provider, name: config.providers[row.provider]?.name ?? accountName(row.provider), requests: 0, errors: 0, input: 0, output: 0, cost: 0 }
    for (const key of ['requests', 'errors', 'input', 'output', 'cost'] as const) total[key] += row[key]
    totals.set(row.provider, total)
  }
  return [...totals.values()]
}

// The phone needs less than the page. Times here stay in ms: the same code draws both.
// The hub refuses a snapshot with a field it does not know, and what agents think and say is not for it at all.
// So whatever is new in the graph stays on this Mac until its name is written here, see docs/HUB.md.
type Crew = Graph['crews'][number]
const GRAPH = ['v', 'at', 'ratedAt', 'links', 'resources', 'spare', 'areas', 'attention', 'crews'] as const satisfies (keyof Graph)[]
const CREW = ['id', 'name', 'project', 'duty', 'exclude', 'nobody', 'state', 'task', 'queued', 'recent', 'members', 'edges'] as const satisfies (keyof Crew)[]
const CREW_TASK = ['id', 'title', 'state', 'note', 'step', 'startedAt', 'wakeAt', 'unproven'] as const satisfies (keyof NonNullable<Crew['task']>)[]
const RECENT = ['id', 'title', 'state', 'note', 'at'] as const satisfies (keyof Crew['recent'][number])[]
const MEMBER = ['id', 'role', 'title', 'duty', 'state', 'agent', 'model', 'by', 'doing', 'task', 'since', 'signalAt', 'until', 'result', 'pick', 'cost'] as const satisfies (keyof GraphMember)[]
const EDGE = ['from', 'to', 'kind', 'count', 'at'] as const satisfies (keyof Crew['edges'][number])[]

// Agents write the words between crews, so they stay here.
const LINK = ['id', 'from', 'to', 'note', 'at'] as const satisfies (keyof Graph['links'][number])[]

const only = <T extends object, K extends keyof T>(from: T, keys: readonly K[]): Pick<T, K> =>
  Object.fromEntries(keys.filter(key => Object.hasOwn(from, key)).map(key => [key, from[key]])) as Pick<T, K>

/** What the hub hears of the graph. Exported for the test, which fills in everything that must not get there. */
export function hubGraph(config: Config, store: Store, whole: Graph) {
  // The hub does not know sources yet: it needs `sources` in its SNAPSHOT.graph first, and then those of hidden crews have to be taken out here.
  const graph = only(whole, GRAPH)
  const hidden = (id: string) => isHidden(config, store, id)
  // The id of a crew is made of its folder, so nothing of it may stay.
  const crews = graph.crews.filter(({ id }) => !crewHidden(config, store, id))
  const shown = (id: string) => crews.some(crew => crew.id === id)
  // One row for a task, however many of its parts have stopped.
  const awaited = (id: string) => ({ text: `${workTask(id)} ждёт вас`, task: id })
  return {
    ...graph,
    more: undefined as number | undefined, // how many crews had no room
    links: graph.links.filter(({ from, to }) => shown(from) && shown(to)).map(link => only(link, LINK)),
    // An outline may be named after the hidden project in it, or after one that was.
    areas: (graph.areas ?? []).filter(area => !area.work && area.crews.every(shown)),
    attention: graph.attention.filter(({ source, goal }) => source === undefined && goal === undefined).map(item => item.task && (hidden(item.task) || (item.crew && !shown(item.crew))) ? awaited(store.getTask(item.task)?.parent ?? item.task)
      // A work is accepted at the Mac: the phone does not see what has changed.
      : item.action === 'accept' ? { ...item, action: undefined }
      // The hub has a button for it, but no place for the words that a ticket without a description needs.
      : item.action === 'take' ? { ...item, action: store.getTask(item.task!)?.ticket?.bare ? undefined : 'resume' as const } : item)
      .filter((item, index, all) => all.findIndex(({ text, task }) => text === item.text && task === item.task) === index),
    crews: crews.map(crew => ({
      ...only(crew, CREW), ...(crew.task && { task: only(crew.task, CREW_TASK) }),
      recent: crew.recent.slice(0, 3).map(task => ({ ...only(task, RECENT), title: task.key ?? task.title, note: cut(task.note, 100) })),
      members: crew.members.map(member => ({ ...only(member, MEMBER), duty: cut(member.duty, 100), doing: member.doing && cut(member.doing, 100), result: member.result && cut(member.result, 100) })),
      edges: crew.edges.map(edge => only(edge, EDGE)),
    })),
  }
}

/** What the Marshal leads and asks about. Of a work project only the number and the state go, and of letters, the chat and keys only how many there are. */
export function hubMarshal(config: Config, store: Store, { runs, letters, unclear, locked, sessions, people }: Brief, shown: (string | undefined)[] = []) {
  const open = runs.filter(({ state }) => state !== 'done' && state !== 'stopped').reverse()
  const secret = ({ crew, task, ticket: { tracker } }: Run) => crewHidden(config, store, crew) || untold(policyOf(config, { crew, tracker, linked: linked(store, crew) })) || (task !== undefined && isHidden(config, store, task))
  const rows = open.map(run => {
    const step = run.steps[run.at], hidden = secret(run)
    return {
      run, title: hidden ? workTask(run.task ?? run.id) : cut([run.ticket.key, run.ticket.title].filter(Boolean).join(' '), 120), task: run.task,
      ...(!hidden && { step: cut(step?.title, 60), n: run.at + 1, of: run.steps.length }),
      state: run.state === 'you' || run.state === 'asks' ? 'you' : run.state === 'going' || (run.state === 'waits' && step?.type === 'work') ? 'now' : 'wait',
    }
  })
  const many = (title: string, count: number) => count ? [{ title: `${title}: ${count}`, note: '' }] : []
  const asking = rows.filter(({ state }) => state === 'you')
  return {
    // What the graph already says is not said twice.
    asks: [
      ...asking.filter(({ task }) => task === undefined || !shown.includes(task)).slice(0, 12).map(({ run, title, step }) => ({ title, note: run.state === 'asks' ? 'Взять в работу?' : step ?? '' })),
      ...many('Письма ждут вашего «да»', letters.filter(id => !asking.some(({ run }) => run.id === id)).length), ...many('Непонятно, о какой работе сообщения', unclear), ...many('Нужны новые ключи', locked),
    ],
    works: rows.filter(({ run }) => run.state !== 'asks').slice(0, 12).map(({ run: _, ...row }) => row),
    sessions,
    ...(people && hubPeople(config, people)),
  }
}

const TALK = 12, TALK_BYTES = 30 * 1024, WORD_TEXT = 3000, DEED_TEXT = 2000

/** The talk from the phone, the last words first when there is no room. What is said at the Mac stays there. */
export function hubTalk(config: Config, store: Store, { on, words }: { on: boolean, words: Word[] }, people: Outside[] = [], problem = '') {
  const names = { crew: (id: string) => own(config.crews, id)?.name ?? id, session: (id: string) => people.find(row => row.id === id || row.id.endsWith(`:${id}`))?.title || tr('Сессия') }
  const mine = on ? words.filter(({ phone, crew }) => phone !== undefined && !(crew && crewHidden(config, store, crew))).slice(-TALK) : []
  const rows = mine.reverse().map(({ id, at, by, text, thinking, waits, error, deeds, task }) => ({
    id, at: at / 1000, by, text: cut(text, WORD_TEXT), cut: text.length > WORD_TEXT, state: thinking ? 'thinks' as const : waits ? 'waits' as const : error ? 'failed' as const : 'said' as const, why: cut(error, 400), task: task ?? '',
    // What he is asked to agree to he sees whole, or he is not asked there at all.
    deeds: (deeds ?? []).slice(0, 12).map(deed => {
      const title = deedWords(deed, names), note = deed.state === 'offered' ? deedRest(deed, title) : deed.state === 'failed' ? deed.said ?? '' : ''
      return { title: cut(title, 250), state: deed.state, note: cut(note, DEED_TEXT), cut: title.length > 250 || note.length > DEED_TEXT }
    }),
  }))
  const size = (row: object) => Buffer.byteLength(JSON.stringify(row))
  if (rows[0] && size(rows[0]) > TALK_BYTES) rows[0].deeds = rows[0].deeds.map(deed => ({ ...deed, title: cut(deed.title, 80), note: '', cut: true }))
  let room = TALK_BYTES
  const fit = rows.findIndex(row => (room -= size(row)) < 0)
  return { on, problem: cut(problem, 200), words: (fit < 0 ? rows : rows.slice(0, fit)).reverse() }
}

const DAY = 86_400_000, PEOPLE = 24, HELPERS = 8, RANK = ['now', 'asks'] // the rest go after them by the time

/** Who has worked within a day: those who wait for an answer, then those at work. What they say stays here, their question too, and of a folder of a company nothing goes. */
export function hubPeople(config: Config, rows: Outside[], now = Date.now()) {
  const known = new Map<string, boolean>()
  // A folder nobody knows is not shown either.
  const secret = ({ folderId }: Outside) => {
    const path = folderOf(folderId)
    if (folderId === undefined || path === undefined) return true
    if (!known.has(folderId)) known.set(folderId, untold(policyOf(config, { project: path })))
    return known.get(folderId)!
  }
  const state = ({ state, updated }: Outside) => state === 'busy' ? 'now' as const : state === 'failed' ? 'failed' as const : updated > now - DAY ? 'done' as const : 'old' as const
  const mine = Map.groupBy(rows.filter(({ parent }) => parent !== null), ({ parent }) => parent!)
  const all = rows.filter(row => row.parent === null && !secret(row)).map(row => {
    const team = (mine.get(row.id) ?? []).filter(({ state, updated }) => state === 'busy' || updated > now - DAY), busy = team.filter(({ state }) => state === 'busy')
    const at = Math.max(row.updated, ...team.map(({ updated }) => updated))
    return {
      title: cut(row.title, 120) || row.source || 'Сессия', kind: cut(row.source, 40), project: cut(folderName(row.project), 80), model: cut(row.model.split('/').at(-1), 60),
      state: busy.length ? 'now' as const : row.asks && !row.hidden ? 'asks' as const : state({ ...row, updated: at }), tool: row.state === 'busy' ? cut(row.tool, 60) : '', at: at / 1000, helpers: team.length, busy: busy.length,
      team: [...busy, ...team.filter(({ state }) => state !== 'busy')].slice(0, HELPERS).map(helper => ({ title: cut(helper.title || helper.agent, 80), state: state(helper), tool: helper.state === 'busy' ? cut(helper.tool, 60) : '' })),
    }
  }).filter(({ at, state }) => state === 'now' || at * 1000 > now - DAY).sort((a, b) => RANK.indexOf(b.state) - RANK.indexOf(a.state) || b.at - a.at)
  return { people: all.slice(0, PEOPLE), day: { sessions: all.length, helpers: all.reduce((sum, { helpers }) => sum + helpers, 0), projects: new Set(all.map(({ project }) => project).filter(Boolean)).size } }
}

function build(config: Config, store: Store, health: Health, host: string, brief?: Brief) {
  const graph = hubGraph(config, store, buildGraph(config, store, health))
  return {
    v: 1,
    at: Date.now() / 1000,
    host,
    tasks: hubTasks(config, store),
    agents: agentViews(config, store, health).map(({ model, account, until, windows, ...agent }) => ({
      ...agent, why: agent.why && cut(agent.why, 160), until: seconds(until),
      windows: windows.map(window => ({ name: window.name, used: window.used, reset: seconds(window.resetAt) })),
    })),
    chains: chainViews(config, health).map(chain => ({
      ...chain, models: chain.models.map(model => ({ ...model, why: model.why && cut(model.why, 160), until: seconds(model.until) })),
    })),
    usage: hubUsage(config, store),
    events: store.events(40).filter(({ kind, task }) => kind !== 'permit' && !(task && isHidden(config, store, task)))
      .map(({ at, kind, text, task }) => ({ at: seconds(at), kind, text: cut(text, 240), task })),
    graph,
    ...(brief && { marshal: hubMarshal(config, store, brief, graph.attention.map(({ task }) => task)) }),
  }
}

function trim<T extends ReturnType<typeof build>>(body: T): T {
  const tooBig = () => Buffer.byteLength(JSON.stringify(body)) > LIMIT_BYTES
  while (tooBig()) {
    if (body.events.length) {
      body.events.pop()
      continue
    }
    const longest = body.tasks.reduce((a, b) => b.legs.length > a.legs.length ? b : a, body.tasks[0])
    if (longest?.legs.length) {
      longest.legs.shift()
      continue
    }
    const done = body.tasks.findLastIndex(task => !ACTIVE.includes(task.state))
    if (done >= 0) {
      body.tasks.splice(done, 1)
      continue
    }
    const people = body.marshal?.people
    if (people && people.length > 6) { people.pop(); continue }
    const { crews, spare } = body.graph
    const last = spare.ais.pop()
    if (last) {
      spare.relays = spare.relays.map(relay => relay.filter(id => id !== last.id)).filter(relay => relay.length > 1)
      continue
    }
    // Crews without work go first, then the last ones.
    if (!crews.length) break
    const calm = crews.findLastIndex(({ task }) => !task || !ACTIVE.includes(task.state))
    const [gone] = crews.splice(calm < 0 ? crews.length - 1 : calm, 1)
    body.graph.more = (body.graph.more ?? 0) + 1
    body.graph.links = body.graph.links.filter(({ from, to }) => from !== gone.id && to !== gone.id)
    body.graph.areas = body.graph.areas.map(area => ({ ...area, crews: area.crews.filter(id => id !== gone.id) })).filter(({ crews }) => crews.length)
  }
  return body
}

const shortHost = () => hostname().split('.')[0]

export function snapshot(config: Config, store: Store, health: Health): object {
  return trim(build(config, store, health, shortHost()))
}

interface Command { id: number, do: string, task?: string, agent?: string, key?: string, text?: string }

export interface HubOptions {
  store: Store
  health: Health
  runner: HubRunner
  office?: { brief(): Brief, marshal?: Pick<Marshal, 'hear' | 'calling'> }
  config?: () => Config
  delays?: { talk?: number, busy: number, idle: number, max: number }
}

export function startHub({ store, health, runner, office, config = getConfig, delays = { talk: 2000, busy: 5000, idle: 20_000, max: 120_000 } }: HubOptions): { close(): void } {
  const stopper = new AbortController()
  const acks = new Set<number>()
  // A command the hub repeats before it sees the ack must not run twice.
  const handled = new Set<number>()
  let failures = 0
  let problem = ''     // why the last word from the phone was not taken
  let watched = false  // the talk is open on the phone
  let timer: NodeJS.Timeout | undefined

  const run = async (command: Command) => {
    if (['say', 'yes', 'no'].includes(command.do)) {
      problem = ''
      try { office?.marshal?.hear(command) } catch (error) { problem = (error as Error).message }
      return
    }
    if (command.do === 'heal') return runner.heal(command.key)
    if (!command.task) return
    if (command.do === 'stop') await runner.stop(command.task)
    // The button may have been pressed before the task finished; only the owner at the Mac reopens a finished task.
    else if (store.getTask(command.task)?.state === 'done') return
    // It has shown only a number, and nobody takes a work he has not seen.
    else if (store.getTask(command.task)?.asks === 'start' && isHidden(config(), store, command.task)) return
    else if (command.do === 'resume') await runner.resume(command.task)
    else if (command.do === 'switch') await runner.switch(command.task, command.agent)
  }

  const push = async (hub: { url: string, token: string }) => {
    const token = resolveSecret(hub.token)
    if (!token) throw new Error('hub token is not available')
    const sent = [...acks], brief = office?.brief()
    const body = trim({ ...build(config(), store, health, shortHost(), brief), acks: sent })
    // It has a room of its own, or a long answer would push crews out.
    if (body.marshal && brief?.talk) Object.assign(body.marshal, { talk: hubTalk(config(), store, brief.talk, brief.people, problem) })
    const response = await fetch(`${hub.url.replace(/\/+$/, '')}/agents/push`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([stopper.signal, AbortSignal.timeout(15_000)]),
    })
    if (!response.ok) throw new Error(`hub answered ${response.status}`)
    const answer = await response.json() as { ok?: boolean, commands?: Command[], watched?: boolean }
    if (!answer?.ok) throw new Error('hub answered without ok')
    watched = answer.watched === true
    for (const id of sent) acks.delete(id)
    for (const command of answer.commands ?? []) {
      if (!handled.has(command.id)) {
        handled.add(command.id)
        if (handled.size > 1000) handled.delete(handled.values().next().value!)
        try {
          await run(command)
        } catch (error) {
          console.error(`hub command ${command.id} failed: ${redact(String(error))}`)
        }
      }
      acks.add(command.id)
    }
  }

  const tick = async () => {
    let delay = delays.idle
    try {
      const { hub } = config()
      if (hub) {
        await push(hub)
        failures = 0
        if (ACTIVE.slice(0, 2).some(state => store.listTasks({ state, limit: 1 }).length)) delay = delays.busy
        if (watched || office?.marshal?.calling()) delay = Math.min(delay, delays.talk ?? delay)
      }
    } catch (error) {
      if (stopper.signal.aborted) return
      if (!failures) console.error(`hub push failed: ${redact(String(error))}`)
      delay = Math.min(delays.busy * 2 ** ++failures, delays.max)
    }
    if (!stopper.signal.aborted) timer = setTimeout(tick, delay)
  }

  timer = setTimeout(tick, 0)
  return {
    close() {
      stopper.abort()
      clearTimeout(timer)
    },
  }
}
