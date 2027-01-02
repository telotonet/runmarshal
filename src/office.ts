import { randomBytes } from 'node:crypto'
import { Caller } from './caller.ts'
import { jobs } from './clock.ts'
import type { Job } from './clock.ts'
import { aiOf, getConfig, own, updateConfig } from './config.ts'
import { Chat } from './digest.ts'
import type { Digest, DigestSettings, Unclear } from './digest.ts'
import { folderName, veil, working } from './external.ts'
import type { Hidden } from './external.ts'
import type { Outside } from './external.ts'
import { anyone, enlist } from './setup/workers.ts'
import { Flows, STEP_TITLES, TEMPLATES } from './flow.ts'
import type { Flow, Run } from './flow.ts'
import { projects } from './jira.ts'
import { Marshal } from './marshal.ts'
import type { ReportSettings, Word } from './marshal.ts'
import { observed } from './observers.ts'
import { Outbox } from './outbox.ts'
import type { Out } from './outbox.ts'
import { policyOf } from './policy.ts'
import { keepKey, Passes } from './passes.ts'
import type { Pass } from './passes.ts'
import { examine, hints, lacks } from './ready.ts'
import type { Check } from './ready.ts'
import { questionIn, Reach, read, topicOf } from './reach.ts'
import { riding, setRide } from './ride.ts'
import type { Letter, Mute, Pair } from './reach.ts'
import type { Runner } from './runner.ts'
import type { Deps } from './server.ts'
import { checkUrl, desks, meet, SERVICES, serviceOf, services } from './services.ts'
import type { Service, ServiceType } from './services.ts'
import type { Store } from './store.ts'
import { think } from './think.ts'
import type { Drivers } from './think.ts'
import { removeTracker, trackerViews } from './trackers.ts'
import type { TrackerConfig } from './types.ts'
import { removeSecret, saveSecret } from './vault.ts'
import type { Secret } from './vault.ts'
import { tr } from '../web/language.ts'

export interface Brief { runs: Run[], letters: (string | undefined)[], unclear: number, locked: number, sessions: number, people?: Outside[], talk?: { on: boolean, words: Word[] } } // letters: the run of each that waits for a yes

export interface OfficeView {
  words: Word[]
  ai: { chosen?: string, now?: string, name?: string, all: { ai: string, name: string, now: string }[] }
  flows: Flow[], lacks: Record<string, Check[]>, runs: Run[], // lacks: why a flow will not reach its end, by its id
   templates: typeof TEMPLATES, steps: typeof STEP_TITLES
  out: Out[], unclear: Unclear[]
  sessions: Outside[], limited: boolean, pairs: Pair[], letters: Letter[], mute?: Record<string, Mute>
  secrets: Secret[], services: Omit<Service, 'token'>[], trackers: { id: string, name: string, host: string }[], kinds: typeof SERVICES, passes: Record<string, Pass>
  digest: DigestSettings, digests: Digest[], jobs: Job[], report: ReportSettings
  ended: { id: string, title: string, crew?: string, state: string, note?: string, at: number }[] // tasks that are over, without those of the flows
  phone?: boolean // may the owner write from Telegram; absent without a hub
  ride?: boolean  // does news go to Claude Code along with the owner's words; absent without Claude Code
  crews: { id: string, name: string, folder?: string, work?: true, closed?: string }[]
}

// Everything around the crews: the one who leads, flows, sessions from outside, letters, the chat, keys and services. See docs/MARSHAL.md.

export class Office {
  readonly flows: Flows
  readonly reach: Reach
  readonly outbox: Outbox
  readonly chat: Chat
  readonly marshal: Marshal
  readonly caller: Caller
  readonly passes: Passes
  private store: Store
  private runner: Runner
  private asking = new Map<string, { updated: number, text?: string }>()
  private topics = new Map<string, { updated: number, text?: string }>()
  private seen?: { at: number, rows: ReturnType<typeof observed> }

  constructor(store: Store, runner: Runner, deps: () => Deps, { drivers }: { drivers?: Drivers } = {}) {
    this.store = store
    const ask: typeof think = (ai, prompt, options) => think(ai, prompt, { ...options, ...(drivers && { drivers }) })
    this.outbox = new Outbox(store)
    this.passes = new Passes(store, () => this.flows.unlocked())
    this.caller = new Caller(store, this.outbox, this.passes)
    this.flows = new Flows(store, runner, this.outbox, { judge: async (crew, prompt, policies) => {
      const { project } = getConfig().crews[crew], ai = runner.ais({ project, crew }).who.find(({ role }) => role === 'lead')?.ai
      if (!ai) throw new Error(tr('некому прочитать'))
      return (await ask(ai, prompt, { policies })).text
    } })
    this.reach = new Reach(store, { look: this.sessions, ...(drivers && { drivers }) })
    this.chat = new Chat(store, this.flows, (ai, prompt, policies) => ask(ai, prompt, { policies }))
    this.runner = runner
    this.marshal = new Marshal(store, runner, { flows: this.flows, reach: this.reach, chat: this.chat, outbox: this.outbox, check: id => this.check(id), locked: () => [...this.passes.known()].filter(([id]) => this.passes.all()[id]?.locked).map(([, { title }]) => title) }, { deps, look: this.sessions, ask })
  }

  start(): void { this.flows.start(); this.reach.start(); this.chat.start(); this.marshal.start(); this.caller.start(); this.passes.start() }
  async close(): Promise<void> { await Promise.all([this.marshal.close(), this.reach.close(), this.chat.close(), this.flows.close(), this.caller.close(), this.passes.close()]); await this.outbox.close() }

  // Several readers ask within a second, and each look goes over many files.
  sessions = (): ReturnType<typeof observed> => {
    if (!this.seen || Date.now() - this.seen.at > 3000) { const rows = observed(this.store.knownSessions()); this.seen = { at: Date.now(), rows: { ...rows, sessions: this.withQuestions(this.named(rows.sessions)) } } }
    return this.seen.rows
  }
  // A first request stays what it is, so it is looked for only until it is there.
  private named(rows: Outside[]): Outside[] {
    let few = 8
    return rows.map(row => ({ ...row, project: folderName(row.project) })).map(row => {
      if (row.parent || row.title) return row
      let known = this.topics.get(row.id)
      if (!known?.text && known?.updated !== row.updated && few-- > 0) this.topics.set(row.id, known = { updated: row.updated, text: topicOf(row.id) })
      return known?.text ? { ...row, topic: known.text } : row
    })
  }
  // Of those that have ended within a day. Each is read once after its last word, and only a few at one look.
  private withQuestions(rows: Outside[]): Outside[] {
    let few = 8
    const since = Date.now() - 24 * 3600_000, asking = new Map<string, { updated: number, text?: string }>()
    const all = rows.map(row => {
      if (row.parent || row.state !== 'idle' || row.updated < since) return row
      const known = this.asking.get(row.id), one = known?.updated === row.updated ? known : few-- > 0 ? { updated: row.updated, text: questionIn(read(row.id, 40)) } : undefined
      if (one) asking.set(row.id, one)
      return one?.text ? { ...row, asks: one.text } : row
    })
    this.asking = asking
    return all
  }

  private shown = (): Outside[] => veil(this.sessions().sessions, this.store.docs<Hidden>('hidden'))

  /** For the hub, which shows it on the phone. What may leave this Mac is decided there. */
  brief(): Brief {
    const people = this.shown().filter(({ hidden }) => !hidden)
    return {
      runs: this.flows.runs(), letters: this.outbox.waiting().map(({ run }) => run), unclear: this.store.docs<Unclear>('unclear').length,
      locked: Object.values(this.passes.all()).filter(({ locked }) => locked).length, sessions: working(people), people, talk: { on: this.marshal.phone(), words: this.marshal.words() },
    }
  }

  /** All the page needs at once. */
  async view(runner: Deps['runner']): Promise<OfficeView> {
    const config = getConfig(), { limited } = this.sessions(), sessions = this.shown(), pairs = this.reach.pairs()
    const ais = (() => { try { return runner.ais({ project: process.env.HOME ?? '/' }).offers.map(({ ai, name, now }) => ({ ai, name, now })) } catch { return [] } })()
    const all = services(this.store), trackers = Object.keys(config.trackers ?? {}), runs = this.flows.runs(), ofRuns = new Set(runs.map(({ task }) => task))
    return {
      words: this.marshal.words(), ai: { chosen: this.marshal.settings().ai, now: this.marshal.ai(), name: nameOf(this.marshal.ai()), all: ais },
      flows: this.flows.flows(), lacks: Object.fromEntries(this.flows.flows().map(flow => [flow.id, lacks(flow, all, trackers)])), runs: runs.slice(-200), templates: TEMPLATES, steps: STEP_TITLES,
      out: this.outbox.waiting(), unclear: this.store.docs<Unclear>('unclear').slice(-50),
      sessions, limited: limited === true, pairs, letters: this.reach.letters(), mute: this.reach.mute(),
      secrets: this.store.docs<Secret>('secret'), services: all.map(({ token: _, ...service }) => service), trackers: trackerViews(config).trackers, kinds: SERVICES, passes: this.passes.all(),
      digest: this.chat.settings(), digests: this.chat.digests(), report: this.marshal.report(), ...(config.hub && { phone: this.marshal.phone() }), ride: riding(), jobs: await jobs(),
      ended: this.store.listTasks({ top: true, limit: 60 }).filter(({ id, state }) => ['done', 'failed', 'stopped'].includes(state) && !ofRuns.has(id))
        .map(({ id, title, crew, state, note, updatedAt }) => ({ id, title, crew, state, note: note?.slice(0, 300), at: updatedAt })),
      crews: Object.entries(config.crews).map(([id, { name, project }]) => { const { work } = policyOf(config, { crew: id }); return { id, name, folder: project.split('/').at(-1), ...(work && { work: true as const }), ...(work?.closed && { closed: work.closed }) } }),
    }
  }

  /** Undefined: not one of ours. */
  async route(route: string, id: string | undefined, body: () => Promise<Record<string, any>>, runner: Deps['runner']): Promise<object | undefined> {
    const done = { ok: true }, key = id ?? ''
    switch (route) {
      case 'GET office': return this.view(runner)
      case 'POST marshal': return this.marshal.say((await body()).text)
      case 'DELETE marshal': return this.marshal.clear(), done
      case 'POST marshal/:id/stop': return this.marshal.halt(), done
      case 'POST marshal/:id/press': { const { index, yes } = await body(); return this.marshal.press(key, index, yes === true) }
      case 'PATCH marshal': return this.marshal.setAi((await body()).ai), done

      case 'GET outside/:id': return { entries: read(key, 200), letters: this.reach.letters(key) }
      case 'POST outside/:id': return this.reach.say(key, String((await body()).text ?? ''))
      case 'POST workers': { enlist(await anyone()); return { agents: Object.keys(getConfig().agents).length } }
      case 'POST hidden': {
        const { ids, on } = await body(), rows = this.sessions().sessions, now = Date.now()
        if (!Array.isArray(ids) || ids.length > 200 || ids.some(id => typeof id !== 'string')) throw new Error(tr('Что скрыть?'))
        for (const id of ids as string[]) {
          if (on === false) this.store.dropDoc('hidden', id)
          else if (rows.some(row => row.id === id)) this.store.putDoc<Hidden>('hidden', id, { id, at: now, ...(working(rows.filter(row => row.id === id || row.parent === id)) && { busy: true as const }) })
        }
        return done
      }
      case 'DELETE letters/:id': return this.reach.drop(key), done
      case 'POST pairs': { const { a, b, note, live, every } = await body(); return this.reach.link(String(a), String(b), { note, live: live !== false, every: every === true }) }
      case 'PATCH pairs/:id': { const { live, every } = await body(); return this.reach.setLive(key, live === true, every === true), done }
      case 'DELETE pairs/:id': return this.reach.unlink(key), done

      case 'POST flows': return this.flows.save(await body())
      case 'DELETE flows/:id': return this.flows.remove(key), done
      case 'POST flows/:id/begin': return this.flows.begin(key, await body())
      case 'POST flows/:id/check': return { checks: await this.check(key) }
      case 'GET flows/:id/hints': return hints(this.store, this.flows.flow(key))
      case 'POST flows/:id/look': return await this.flows.look(key), this.flows.flow(key)
      case 'GET runs/:id/changes': return { files: await this.flows.changes(key) }
      case 'POST runs/:id': return this.flows.decide(key, await body() as { word: string })

      case 'POST out/:id': { const { yes, text, subject } = await body(); return yes === true ? this.outbox.send(key, { text, subject }) : this.outbox.refuse(key) }
      case 'POST unclear/:id': return this.chat.settle(key, (await body()).run), done
      case 'PATCH ride': setRide((await body()).on === true); return this.reach.tick(), done
      case 'PATCH phone': return this.marshal.setPhone((await body()).on === true), done
      case 'PATCH report': return this.marshal.setReport(await body())
      case 'PATCH digest': return this.chat.set(await body())
      case 'POST digest': return this.chat.read()

      case 'POST secrets': return saveSecret(this.store, Object.keys(getConfig().crews), await body())
      case 'DELETE secrets/:id': return this.dropSecret(key), done
      case 'POST services': return this.connect(await body())
      case 'POST services/:id/key': return await this.passes.renew(key, (await body()).token), done
      case 'GET services/:id/desks': return { desks: await desks(serviceOf(this.store, 'desk', key)) }
      case 'PATCH services/:id': {
        const { desk, request } = await body()
        return this.store.putDoc('service', key, { ...serviceOf(this.store, 'desk', key), desk: String(desk), request: String(request) }), done
      }
      case 'DELETE services/:id': return this.disconnect(key), done
    }
  }

  /** Asks the services themselves whether the flow will reach its end. */
  private check(id: string): Promise<Check[]> {
    const flow = this.flows.flow(id), { crew } = flow, project = own(getConfig().crews, crew)?.project
    const nobody = project === undefined ? tr('Команды этого процесса больше нет') : (() => { const { closed, who } = this.runner.ais({ project, crew }); return closed ?? (who.some(({ role }) => role === 'builder') ? undefined : tr('Команде некому отдать работу: подключите ИИ в настройках')) })()
    return examine(this.store, flow, nobody)
  }

  private uses(secret: string): string | undefined {
    const ref = `vault:${secret}`
    return services(this.store).find(({ token }) => token === ref)?.name ?? (Object.values(getConfig().trackers ?? {}).some(({ token }) => token === ref) ? 'Jira' : undefined)
  }
  private dropSecret(id: string): void {
    const by = this.uses(id)
    if (by) throw new Error(tr`Этим ключом пользуется ${by}. Сначала отключите его`)
    removeSecret(this.store, id)
  }

  /** The key goes to the safe first, and out of it again when the service does not take it. */
  private async connect(body: Record<string, any>): Promise<object> {
    const type = body.type as ServiceType | 'jira', text = (field: string) => String(body[field] ?? '').trim().slice(0, 300)
    if (type !== 'jira' && !Object.hasOwn(SERVICES, type)) throw new Error(tr('Такой сервис Маршал пока не знает'))
    // A Service Desk lives in the Jira and takes the same key.
    const same = type === 'desk' && !text('url') && !text('token') ? Object.values(getConfig().trackers ?? {})[0] : undefined
    const title = type === 'jira' ? 'Jira' : SERVICES[type].title, url = type === 'telegram' ? SERVICES.telegram.url! : same ? checkUrl(same.url) : checkUrl(text('url'))
    if (type === 'rocketchat' && !text('user')) throw new Error(tr('Нужен User ID: он показан рядом с токеном, когда вы его создаёте'))
    if (type === 'telegram' && !/^-?\d+$/.test(text('chat'))) throw new Error(tr('Нужен номер чата, куда писать: его скажет бот @userinfobot'))
    const host = new URL(url).host
    const secret = !same && (text('token') || type !== 'loki') ? keepKey(this.store, type, title, host, body.token) : undefined
    const token = same?.token ?? (secret ? `vault:${secret.id}` : 'env:RUNMARSHAL_NO_TOKEN')
    try {
      if (type === 'jira') {
        const tracker: TrackerConfig = { type: 'jira', url, token }, found = await projects(tracker)
        const all = getConfig().trackers ?? {}, id = ['jira', ...Array.from({ length: 50 }, (_, index) => `jira-${index + 2}`)].find(name => !own(all, name))!
        updateConfig(raw => { (raw.trackers ??= {})[id] = tracker })
        getConfig()
        return { id, message: tr`Jira ${host} подключена, проектов видно: ${found.length}` }
      }
      const service: Service = { id: randomBytes(5).toString('hex'), type, name: title, url, token, at: Date.now(), ...Object.fromEntries(['user', 'desk', 'request', 'chat'].flatMap(field => text(field) ? [[field, text(field)]] : [])) }
      service.me = await meet(service) || undefined
      this.store.putDoc('service', service.id, service)
      return { id: service.id, message: tr`${title} подключён${service.me ? tr`, вы там ${service.me}` : ''}` }
    } catch (error) {
      if (secret) removeSecret(this.store, secret.id)
      throw error
    }
  }

  private disconnect(id: string): void {
    const config = getConfig(), tracker = own(config.trackers ?? {}, id), service = this.store.doc<Service>('service', id)
    const flow = this.flows.flows().find(flow => flow.tracker === id || flow.gitlab === id || flow.chat === id)
    if (flow) throw new Error(tr`Его использует процесс «${flow.name}». Сначала поменяйте процесс`)
    if (tracker) removeTracker(id)
    else if (service) this.store.dropDoc('service', id)
    else throw new Error(tr('Этот сервис и так не подключён'))
    this.passes.forget(id)
    const secret = /^vault:(.+)$/.exec((tracker ?? service)!.token)?.[1]
    if (secret && !this.uses(secret) && this.store.doc('secret', secret)) removeSecret(this.store, secret)
  }
}

const nameOf = (ai?: string) => ai && (aiOf(getConfig(), ai)?.config.name ?? ai)

/** What only the page may ask for: an agent with the main token must not press the buttons of the owner. */
export const OFFICE_ROUTES = ['POST hidden', 'POST workers',
  'GET office', 'POST marshal', 'DELETE marshal', 'PATCH marshal', 'POST marshal/:id/stop', 'POST marshal/:id/press',
  'GET outside/:id', 'POST outside/:id', 'DELETE letters/:id', 'POST pairs', 'PATCH pairs/:id', 'DELETE pairs/:id',
  'POST flows', 'DELETE flows/:id', 'POST flows/:id/begin', 'POST flows/:id/look', 'POST flows/:id/check', 'GET flows/:id/hints', 'GET runs/:id/changes', 'POST runs/:id', 'POST out/:id', 'POST unclear/:id', 'PATCH digest', 'PATCH report', 'PATCH phone', 'PATCH ride', 'POST digest',
  'POST secrets', 'DELETE secrets/:id', 'POST services', 'POST services/:id/key', 'GET services/:id/desks', 'PATCH services/:id', 'DELETE services/:id',
]
