import { EventEmitter } from 'node:events'
import { parseLine, plus, summarize, tokensOf } from './agents/process.ts'
import type { ServedEvent } from './gateway/engine.ts'
import { clipLine } from './handoff.ts'
import { redact } from './secrets.ts'
import type { Store } from './store.ts'
import type { AgentEvent, Helper, LiveNode, Session, Spent, Usage, Voice } from './types.ts'
import { deedWords, NAMELESS, spoken } from './words.ts'

// What the agents and their helpers do this very moment. Only the page hears of it: neither the hub nor the next agent does. See docs/LIVE.md.

const TELL_MS = 400
const SAVE_MS = 20_000
const MODEL_WAIT_MS = 2000   // a shorter wait would only hide the last deed
const VOICE = 160
const NAME = 60
const WHOLE = 2000
const LONG = 8000            // of a thought still being written; what is complete of it goes to the database
const TOGETHER = ['', 'помощника', 'двоих помощников', 'троих помощников', 'четверых помощников']

interface Speaker {
  helper?: Helper            // unset: the agent itself
  voice?: Voice
  spent?: Spent
  open?: 'thinks' | 'says'   // still being written, `raw` is all there is of it
  raw: string
  said?: string              // the last words
  waits?: NodeJS.Timeout
  introduced?: true          // the program has told his name
  final?: true               // its last answer has asked for nothing more
  told?: string              // what the page knows of him
}
interface Run {
  step: string
  leg: number
  gateway: boolean
  session?: string
  self: Speaker
  helpers: Map<string, Speaker>
  exact?: Spent              // of all, by the program itself
  tapped?: Usage             // of the helpers, through the gateway
  aloud?: true               // its thoughts come through the gateway, so the program only repeats them
  savedAt: number
  saved?: number
}

/** Of a long text the end: that is where a thought is now. */
function latest(text: string): string {
  const line = (text.split('\n').at(-1) ?? '').replace(/\s+/g, ' ')
  if (line.length <= VOICE) return line
  const tail = line.slice(1 - VOICE), sentence = tail.search(/(?<=[.!?…] )\S/)
  return sentence > 0 && sentence < VOICE / 2 ? tail.slice(sentence) : `…${tail.slice(tail.indexOf(' ') + 1)}`
}
const words = (kind: 'thinks' | 'says', text: string): string => kind === 'thinks' ? latest(spoken(text)) : clipLine(spoken(text), VOICE)
const whole = (text: string): string => redact(text).trim().slice(0, WHOLE)
const isOpen = ({ state }: Helper): boolean => state === 'working' || state === 'waiting'

export class Live extends EventEmitter<{ live: [LiveNode[]] }> {
  protected store: Store
  protected now: () => number
  private runs = new Map<string, Run>()
  private news = new Map<Speaker, Run>()
  private timer?: NodeJS.Timeout
  private toldAt = 0

  constructor(store: Store, now: () => number = Date.now) {
    super()
    this.store = store
    this.now = now
  }

  /** A run begins. `gateway`: its model is reached through baton, so `tap` will hear it too. */
  begin(step: string, leg: number, gateway: boolean): void {
    this.end(step)
    this.runs.set(step, { step, leg, gateway, self: { raw: '' }, helpers: new Map(), savedAt: this.now() })
  }

  /** Everything the driver tells. An unknown step is passed over in silence. */
  hear(step: string, event: AgentEvent): void {
    const run = this.runs.get(step)
    if (!run) return
    const who = 'helper' in event && event.helper !== undefined ? this.helper(run, event.helper) : run.self
    // Its next thought is already on the way through the gateway, and the program is late with what was before it. A thought torn in two could show a key by halves.
    if (who.open && (event.type === 'text' || event.type === 'tool' || event.type === 'waits')) return
    switch (event.type) {
      case 'session':
        run.session = event.id
        return
      case 'thought':
        if (who !== run.self || !run.aloud) this.say(run, who, 'thinks', event.text)
        return
      case 'text':
        this.say(run, who, 'says', event.text)
        return
      case 'tool':
        this.act(run, who, `${event.name}: ${event.summary}`)
        return
      case 'waits':
        this.voice(run, who, 'waits', event.on === 'model' ? 'ждёт ответа модели' : `ждёт ${TOGETHER[event.count || 1] ?? `${event.count} помощников`}`)
        return
      case 'helper':
        this.meet(run, event.id, event.patch)
        return
      case 'spent':
        who.spent = event.spent
        this.count(run, who)
        return
      case 'usage':
        run.exact = {
          tokens: (run.exact?.tokens ?? 0) + tokensOf(event.usage), ...(event.about && { about: true }), ...(event.partial && { partial: true }),
        }
        this.count(run, who)
    }
  }

  /** Everything the gateway answers to this step or to a helper of it. */
  tap(step: string, { id, parent }: Session, event: ServedEvent | { type: 'open' | 'close' }): void {
    const run = this.runs.get(step)
    if (!run?.gateway) return
    // A command of the agent may have started the same program once more, and that one is neither the agent nor its helper.
    const host = parent ?? id
    if (run.session !== undefined && host !== undefined && host !== run.session && !run.helpers.has(host)) return
    const helper = parent !== undefined && id !== undefined
    const who = helper ? this.helper(run, id, parent) : run.self
    clearTimeout(who.waits)
    switch (event.type) {
      case 'open':
        who.final = undefined
        if (who.helper && !isOpen(who.helper)) this.meet(run, who.helper.id, { state: 'working' })
        // The driver knows nothing of the helpers of a helper. When their host goes on, whoever has said his last word is ready.
        if (who.helper) for (const { helper, final } of run.helpers.values()) if (final && helper!.parent === id && isOpen(helper!)) this.meet(run, helper!.id, { state: 'done' })
        who.waits = setTimeout(() => this.voice(run, who, 'waits', 'ждёт ответа модели'), MODEL_WAIT_MS).unref()
        return
      case 'reasoning':
        if (!helper) run.aloud = true
        this.say(run, who, 'thinks', event.text, true)
        return
      // Words, deeds and numbers of the agent itself come from its driver, here they would be counted twice.
      case 'text':
        if (helper) this.say(run, who, 'says', event.text, true)
        else this.close(run, who)
        return
      case 'tool':
        // But the driver may tell of a deed only when it is over, so it is shown already now.
        this.act(run, who, `${event.call.name}: ${summarize(parseLine(event.call.args) ?? event.call.args)}`)
        return
      case 'usage':
        if (!helper) return
        run.tapped = plus(run.tapped ?? { input: 0, output: 0, cached: 0 }, event.usage)
        who.spent = { tokens: (who.spent?.tokens ?? 0) + tokensOf(event.usage) }
        this.count(run, who)
        return
      case 'finish':
        if (event.reason === 'stop') who.final = true
        this.close(run, who)
        return
      default: this.close(run, who)
    }
  }

  /** The run is over, and the helpers still open are lost. `spent`: of all, an estimate when nothing exact was heard; `helpers`: what they have used through the gateway. */
  end(step: string): { spent?: Spent, helpers?: Usage } {
    const run = this.runs.get(step)
    if (!run) return {}
    for (const who of [run.self, ...run.helpers.values()]) {
      clearTimeout(who.waits)
      this.close(run, who)
    }
    for (const { helper, final } of run.helpers.values()) if (helper && isOpen(helper)) this.meet(run, helper.id, { state: final ? 'done' : 'lost' })
    this.keep(run)
    this.runs.delete(step)
    run.self.voice = undefined
    this.changed(run, run.self)
    const spent = total(run)
    return { ...(spent && { spent }), ...(run.tapped && { helpers: run.tapped }) }
  }

  /** What is known of the run that goes on. `spent` is of this run alone and of all in it, `helpers` in the order in which they were called. Undefined when nobody works on it. */
  of(step: string): { voice?: Voice, spent?: Spent, helpers: Helper[] } | undefined {
    const run = this.runs.get(step)
    if (!run) return undefined
    const { voice, spent } = nodeOf(run, run.self)
    return { ...(voice && { voice }), ...(spent && { spent }), helpers: [...run.helpers.values()].map(who => nodeOf(run, who).helper!) }
  }

  // ---------- who speaks ----------

  private helper(run: Run, id: string, parent?: string): Speaker {
    const known = run.helpers.get(id)
    if (known) return known
    // An earlier run of the step may have called it already, and it goes on with the same name.
    const { name = NAMELESS, asked, parent: host } = this.store.helpers(run.step).find(other => other.id === id) ?? {}
    const helper: Helper = { id, name, ...(asked && { asked }), ...(host !== undefined && { parent: host }), state: 'working', since: this.now(), ...(parent !== undefined && run.helpers.has(parent) && { parent }) }
    const who: Speaker = { helper, raw: '' }
    run.helpers.set(id, who)
    this.store.putHelper(run.step, run.leg, helper)
    this.changed(run, who)
    return who
  }

  private meet(run: Run, id: string, { name, asked, result, state, ended, spent, ...rest }: Extract<AgentEvent, { type: 'helper' }>['patch']): void {
    const who = this.helper(run, id)
    const over = state !== undefined && !isOpen({ state } as Helper)
    if (over) {
      clearTimeout(who.waits)
      this.close(run, who)
      who.voice = undefined
    }
    const last = who.helper!, answer = result ?? (state === 'done' ? who.said : undefined)
    const helper: Helper = {
      ...last, ...rest, ...(name && { name: clipLine(redact(name), NAME) }), ...(asked && { asked: whole(asked) }),
      // Whoever has finished has finished: the program may say it twice, and in different words.
      ...(state && (!over || isOpen(last)) && { state }), ...(over && { ended: last.ended ?? ended ?? this.now() }),
      ...(answer && (result || !last.result) && { result: whole(answer) }),
    }
    if (state && !over) {
      delete helper.ended
      delete helper.result
    }
    if (!helper.mute) delete helper.mute
    who.helper = helper
    if (spent) who.spent = spent
    this.store.putHelper(run.step, run.leg, withSpent(who))
    if (!who.introduced && name && helper.parent === undefined && !over && !run.self.open) this.voice(run, run.self, 'does', 'зовёт помощника')
    if (name) who.introduced = true
    this.changed(run, who)
    // Nobody else tells that they are over, and one that is still at it will ask the gateway again.
    if (over && run.gateway) for (const { helper: other, final } of run.helpers.values()) if (other!.parent === id && isOpen(other!)) this.meet(run, other!.id, { state: state !== 'lost' || final ? 'done' : 'lost' })
  }

  // ---------- words and deeds ----------

  private voice(run: Run, who: Speaker, kind: Voice['kind'], text?: string): void {
    this.close(run, who)
    who.voice = { kind, ...(text && { text }), at: this.now() }
    this.changed(run, who)
  }

  private act(run: Run, who: Speaker, deed: string): void {
    this.voice(run, who, 'does', deedWords(deed))
    this.trace(run, who, 'does', deed)
  }

  /** `piece`: more of it will come. */
  private say(run: Run, who: Speaker, kind: 'thinks' | 'says', text: string, piece = false): void {
    if (!piece || who.open !== kind) this.close(run, who)
    // Without words the last ones of the same thought stay.
    if (kind === 'thinks' && who.voice?.kind !== kind) who.voice = { kind, at: this.now() }
    who.open = kind
    who.raw += text
    if (!piece) this.close(run, who)
    else if (who.raw.length > LONG) {
      const cut = Math.max(who.raw.lastIndexOf('\n'), 0) || who.raw.lastIndexOf(' ')
      const rest = who.raw.slice(cut + 1)
      if (cut > 0) {
        who.raw = who.raw.slice(0, cut)
        this.close(run, who)
        Object.assign(who, { open: kind, raw: rest })
      }
    }
    this.changed(run, who)
  }

  // Nothing more will come of what was being written.
  private close(run: Run, who: Speaker): void {
    const { open, raw } = who
    if (!open) return
    who.open = undefined
    who.raw = ''
    const text = redact(raw).trim()
    if (!text || (open === 'thinks' && !spoken(text))) return
    this.show(who, open, text)
    if (open === 'says') who.said = text
    this.trace(run, who, open, text)
  }

  private show(who: Speaker, kind: 'thinks' | 'says', clean: string): void {
    const text = words(kind, clean)
    if (text && (who.voice?.kind !== kind || who.voice.text !== text)) who.voice = { kind, text, at: this.now() }
  }

  // The words and deeds of the agent itself are in the journal.
  private trace({ step, leg }: Run, { helper }: Speaker, kind: 'thinks' | 'says' | 'does', text: string): void {
    if (helper || kind === 'thinks') this.store.addTrace({ task: step, at: this.now(), leg, ...(helper && { helper: helper.id }), kind, text })
  }

  // ---------- to the page and to the database ----------

  private changed(run: Run, who: Speaker): void {
    this.news.set(who, run)
    // A clock that has been set back must not silence the page.
    this.timer ??= setTimeout(() => this.tell(), Math.min(TELL_MS, Math.max(0, this.toldAt + TELL_MS - this.now()))).unref()
  }

  private tell(): void {
    this.timer = undefined
    this.toldAt = this.now()
    const nodes: LiveNode[] = []
    for (const [who, run] of this.news) {
      // What is still being written may end with a half of a key, so its last word is not shown.
      const complete = who.open && who.raw.slice(0, who.raw.search(/\s\S*$/) + 1)
      if (who.open && complete?.trim()) this.show(who, who.open, redact(complete))
      const node = nodeOf(run, who), text = JSON.stringify(node)
      if (text === who.told) continue
      who.told = text
      nodes.push(node)
    }
    this.news.clear()
    if (nodes.length) this.emit('live', nodes)
  }

  private keep({ step, leg, helpers }: Run): void {
    for (const who of helpers.values()) if (who.spent) this.store.putHelper(step, leg, withSpent(who))
  }

  private count(run: Run, who: Speaker): void {
    this.changed(run, who)
    this.changed(run, run.self)
    if (this.now() - run.savedAt >= SAVE_MS) this.save(run)
  }

  // Whatever happens to this run, what it has spent is known.
  private save(run: Run): void {
    run.savedAt = this.now()
    const spent = total(run)
    if (!spent || spent.tokens === run.saved) return
    run.saved = spent.tokens
    this.store.updateLeg(run.leg, { usage: { input: spent.tokens, output: 0 }, about: true, ...(spent.partial && { partial: true }) })
    this.keep(run)
  }
}

const withSpent = ({ helper, voice, spent }: Speaker): Helper => ({ ...helper!, ...(voice && { voice }), ...(spent && { spent }) })

function nodeOf(run: Run, who: Speaker): LiveNode {
  if (who.helper) return { step: run.step, helper: withSpent(who) }
  const spent = total(run)
  return { step: run.step, ...(who.voice && { voice: who.voice }), ...(spent && { spent }) }
}

function total({ exact, gateway, tapped, self, helpers }: Run): Spent | undefined {
  const others = [...helpers.values()]
  const silent = others.some(({ helper, spent }) => !spent && (helper!.mute || helper!.ended !== undefined))
  if (exact) return { ...exact, tokens: exact.tokens + (tapped ? tokensOf(tapped) : 0), ...(gateway && silent && { partial: true }) }
  const known = [self, ...others].flatMap(({ spent }) => spent ?? [])
  if (!known.length) return undefined
  return {
    tokens: known.reduce((sum, { tokens }) => sum + tokens, 0),
    ...(known.some(({ about }) => about) && { about: true }), ...((silent || known.some(({ partial }) => partial)) && { partial: true }),
  }
}
