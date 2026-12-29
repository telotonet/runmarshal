import { tr } from './language.ts'
import type { Graph, GraphCrew, GraphMember } from '../src/types.ts'
import { isApart, isLive } from './deeds.ts'
import { moment } from './graph.ts'
import { kept } from './kept.ts'
import { el } from './parts.ts'

// The field under the conversation: where the owner's words go, decided by the state of the crew.

export type SayAction = 'say' | 'new-task' | 'none'

export interface SayOptions {
  newTask?: boolean // the owner chose to give a separate task instead of interrupting or answering
  goOn?: boolean    // the owner chose to go on with the finished task, see lastOf()
  about?: string    // what the owner has open of all that waits for him: its question is answered first
  task?: string     // words go to this task, e.g. to an agent working apart or to a stopped part
  heard?: string    // who hears the words, when it is not the whole crew
}

export interface SayPlace {
  text: string             // what will happen to the words, promised before sending
  action: SayAction        // what the page does: say to the task, new-task, or nothing in a closed project
  task?: string            // the task that hears the words when action is say
  busy: boolean            // the crew has unfinished work, so the "Новая задача" switch makes sense
}

export const SAY_TEXTS = {
  working: (name: string) => tr`Работает «${name}», услышит через несколько секунд`,
  checking: tr('Остановит проверку, исправит и проверит заново'),
  paused: (until: string) => until ? tr`Услышит, когда продолжит, в ${until}` : tr('Услышит, когда продолжит'),
  waiting: tr('Услышит, когда начнёт'),
  asking: tr('Это ответ на её вопрос'),
  goingOn: tr('Доделает эту же задачу'),
  closed: tr('Проект закрыт. Откройте его в панели команды, тогда можно писать'),
  accepting: tr('Доделает в той же копии и снова покажет вам'),
  fresh: tr('Станет новой задачей, прошлое команда помнит'),
  queued: tr('Станет новой задачей в очереди'),
} as const

type State = 'working' | 'checking' | 'paused' | 'waiting' | 'asking' | 'accepting' | 'goingOn' | 'fresh' | 'closed'

interface Place { state: State, task?: string }

function isWaiting(crew: GraphCrew | undefined, task: GraphCrew['task']): boolean {
  return Boolean(crew && task && crew.state === 'you' && ['stopped', 'done'].includes(task.state) && !task.undone && task.accepted === undefined)
}

function checkOrReview(crew: GraphCrew, task: GraphCrew['task']): boolean {
  if (crew.state === 'checking') return true
  const stops = task?.course?.stops ?? [], course = task?.course
  const looks = (stop: (typeof stops)[number]) => (stop.kind === 'check' || stop.kind === 'review') && (stop.state === 'checking' || (stop.kind === 'review' && stop.state === 'working' && !stop.fixing))
  const at = course?.at === undefined ? undefined : stops.find(({ n }) => n === course.at)
  if (at && looks(at)) return true
  if (stops.some(looks)) return true
  if (crew.members?.some(member => (member.role === 'check' || member.role === 'reviewer' || member.looks) && ['checking', 'working'].includes(member.state))) return true
  return !task?.course && /^(проверка|просмотр)(?:$|\s|[.:,])/i.test(task?.step ?? '')
}

// Every AI of the working parts is on a pause: nobody hears anything in a few seconds.
function allPaused(crew: GraphCrew, task: NonNullable<GraphCrew['task']>): boolean {
  if (task.state === 'waiting') return true
  const states = [...task.course?.stops ?? [], ...crew.members ?? []].map(({ state }) => state)
  return states.includes('waiting') && !states.includes('working') && !states.includes('checking')
}

/** The last task when it is over and the owner has not decided about it: his words may still go to it. */
export function lastOf(crew: GraphCrew | undefined): string | undefined {
  const task = crew?.task
  if (!task || !['done', 'failed', 'stopped'].includes(task.state) || task.undone || task.accepted !== undefined) return undefined
  return crew.inbox?.some(({ id }) => id === task.id) ? undefined : task.id
}

function workingName(crew: GraphCrew, task: GraphCrew['task']): string {
  const stops = task?.course?.stops ?? [], course = task?.course
  const working = (stop: (typeof stops)[number]) => ['plan', 'build', 'wish'].includes(stop.kind) && ['working', 'waiting'].includes(stop.state)
  const at = course?.at === undefined ? undefined : stops.find(({ n }) => n === course.at)
  const stop = at && working(at) ? at : stops.find(working)
  const name = stop?.title?.trim() || stop?.who?.trim()
  if (name) return name
  const member = crew.members?.find(member => !['check', 'reviewer'].includes(member.role) && !member.looks && ['working', 'waiting'].includes(member.state))
    ?? crew.members?.find(member => ['working', 'waiting'].includes(member.state))
  return member?.title?.trim() || crew.name || tr('Команда')
}

function placeOf(crew: GraphCrew | undefined, about?: string): Place & { name?: string } {
  if (!crew) return { state: 'fresh' }
  if (crew.locked !== undefined) return { state: 'closed' }
  const inbox = crew.inbox ?? [], task = crew.task
  // What waits for the owner is answered first: a question, then a work in a copy.
  const open = inbox.find(item => item.id === about)
  if (open && open.asks === undefined) return { state: 'accepting', task: open.id }
  const question = open?.asks === 'answer' ? open : inbox.find(item => item.asks === 'answer')
  if (question) return { state: 'asking', task: question.id }
  // A stopped task that waits for the owner takes his words as the answer, even without a question mark in its note.
  // A red check or a spent limit is not an answer: task.waitsAnswer is false there in the graph.
  if (task && task.state === 'stopped' && isWaiting(crew, task) && task.waitsAnswer !== false && inbox.find(item => item.id === task.id)?.asks !== 'start') return { state: 'asking', task: task.id }
  const acceptance = inbox.find(item => item.asks === undefined)
  if (acceptance) return { state: 'accepting', task: acceptance.id }
  if (task && isWaiting(crew, task) && task.state === 'done') return { state: 'accepting', task: task.id }
  if (task?.state === 'queued') return { state: 'waiting', task: task.id }
  if (task?.state === 'waiting') return { state: 'paused', task: task.id }
  if (task && checkOrReview(crew, task)) return { state: 'checking', task: task.id }
  if (task && !['done', 'failed', 'stopped'].includes(task.state) && allPaused(crew, task)) return { state: 'paused', task: task.id }
  if (task && !['done', 'failed', 'stopped'].includes(task.state)) return { state: 'working', task: task.id, name: workingName(crew, task) }
  // Stopped by the owner, by a red check or by a limit: it is not finished, so his words are about it.
  if (task?.state === 'stopped' && lastOf(crew)) return { state: 'goingOn', task: task.id }
  return { state: 'fresh' }
}

/** What the field under the talk promises and does for one crew. None of its words are sent here. */
export function whereWords(crew: GraphCrew | undefined, opts: SayOptions = {}): SayPlace {
  const placed = placeOf(crew, opts.about), last = lastOf(crew)
  if (placed.state === 'closed') return { text: SAY_TEXTS.closed, action: 'none', busy: false }
  if (placed.state === 'fresh' && opts.goOn && last) return { text: SAY_TEXTS.goingOn, action: 'say', task: last, busy: false }
  const busy = placed.state !== 'fresh'
  if (opts.newTask || placed.state === 'fresh') {
    return { text: busy && placed.state !== 'goingOn' ? SAY_TEXTS.queued : SAY_TEXTS.fresh, action: 'new-task', busy }
  }
  const task = opts.task ?? placed.task
  // A chosen task (an agent working apart, a stopped part, several working at once) takes the words itself,
  // even when another old task waits for the owner: the line and the action are about the same task.
  if (opts.heard && opts.task) return { text: opts.heard, action: 'say', task: opts.task, busy }
  if (placed.state === 'working') return { text: SAY_TEXTS.working(placed.name!), action: 'say', ...(task && { task }), busy }
  const wakeAt = crew!.task?.wakeAt
  const text = placed.state === 'paused' ? SAY_TEXTS.paused(wakeAt && wakeAt > Date.now() ? moment(wakeAt, Date.now()) : '') : SAY_TEXTS[placed.state as Exclude<State, 'working' | 'paused'>]
  return { text, action: 'say', ...(task && { task }), busy }
}

export interface SayPick {
  crew: GraphCrew
  member?: GraphMember
  task?: string // one part, when the selected agent works apart
  heard?: string // who hears the words, shown under the field
  draft: string // each crew and each agent keeps its own draft
}

/** Where the selected circle's words go: an agent working apart or a stopped part is its own task, the whole crew is the task of the crew. */
export function pickSay(graph: Graph | undefined, crewId: string | undefined, memberId?: string): SayPick | undefined {
  const crew = graph?.crews.find(one => one.id === crewId)
  if (!crew) return undefined
  const member = memberId === undefined ? undefined : crew.members.find(one => one.id === memberId)
  if (graph && crew && member && member.task && isApart(graph, crew, member)) {
    return { crew, member, task: member.task, heard: tr`Услышит только ${member.title}`, draft: `${crew.id}/${member.id}` }
  }
  const several = isLive(crew) && (crew.task!.course?.now?.length ?? 0) > 1
  if (several) return { crew, ...(member && { member }), task: crew.task!.id, heard: tr('Услышат все, кто работает'), draft: crew.id }
  return { crew, ...(member && { member }), draft: crew.id }
}

/** The label of the field itself. `alone`: the one agent who hears the words. */
export function sayPlaceholder(crew: Pick<GraphCrew, 'name'> | undefined, alone?: string): string {
  return alone === undefined ? tr`Написать команде «${crew?.name ?? ''}»` : tr`Написать: ${alone}`
}

export interface SayHost {
  api(path: string, method?: string, body?: unknown): Promise<any>
  order?(crew: string, text: string, role?: 'lead' | 'builder' | 'reviewer'): void
  done?(): void
  moved?(): void // the field takes another place or height, not counting what is being typed
}

/** Whom the field writes to. `chosen`: by the owner, not by the page itself. */
export interface SayTo { crew?: string, member?: string, about?: string, chosen: boolean }

export interface SayBlock {
  update(graph: Graph | undefined, to: SayTo): void
  focus(): void
  crew(): string | undefined
  /** Its height without what is typed: the graph makes room only for this and does not jump under the fingers. */
  rest(): number
}

// What is typed for each crew: it outlives a redraw, a graph update, a switch to another crew and a reload of the page.
// The key is the one that pickSay() gives: the id of the crew, or of the crew and its agent working apart.
const STORE = 'baton-say-drafts'

const drafts = new Map<string, string>()

const readDrafts = (): Record<string, string> => {
  try {
    const all: unknown = JSON.parse(kept.get(STORE) ?? '')
    return all && typeof all === 'object' && !Array.isArray(all)
      ? Object.fromEntries(Object.entries(all as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {}
  } catch { return {} }
}

// Read anew each time: the drafts of the crews that were not opened since the reload, and those of another tab, are only there.
const keep = (key: string, text: string): void => {
  if (text) drafts.set(key, text)
  else drafts.delete(key)
  const { [key]: _, ...others } = readDrafts()
  kept.set(STORE, JSON.stringify(text ? { ...others, [key]: text } : others))
}

const drop = (key: string): void => keep(key, '')

const take = (key: string): string => {
  if (!drafts.has(key)) drafts.set(key, readDrafts()[key] ?? '')
  return drafts.get(key)!
}
const REST = 40, LINE = 22, LOW = 760

export function mountSay(talk: HTMLElement, host: SayHost): SayBlock {
  const form = el('form', 'say-box')
  form.id = 'say-box'
  form.hidden = true
  form.noValidate = true
  const field = el('textarea')
  field.id = 'say'
  field.rows = 1
  field.setAttribute('enterkeyhint', 'send')
  field.setAttribute('autocomplete', 'off')
  const send = el('button', 'say-send', tr('Отправить'))
  send.type = 'submit'
  send.id = 'say-send'
  const where = el('p', 'say-where')
  where.id = 'say-where'
  where.setAttribute('aria-live', 'polite')
  const choice = (id: string, text: string) => {
    const box = el('input'), label = el('label', 'say-new', box, ` ${text}`)
    box.type = 'checkbox'
    box.id = label.htmlFor = id
    box.onchange = () => draw()
    label.hidden = true
    return [box, label] as const
  }
  const [toggle, toggleLabel] = choice('say-new-task', tr('Новая задача')), [goOn, goOnLabel] = choice('say-go-on', tr('Доделать прошлую'))
  const error = el('p', 'say-error')
  error.id = 'say-error'
  error.role = 'alert'
  error.setAttribute('aria-live', 'assertive')
  error.hidden = true
  form.append(el('div', 'say-row', field, send), el('div', 'say-under', where, toggleLabel, goOnLabel), error)
  talk.after(form)

  let graph: Graph | undefined, to: SayTo = { chosen: false }, draftKey: string | undefined
  let composing = false, room = 0
  // Of one draft each: another crew may be chosen before the answer comes.
  const sending = new Set<string>(), errors = new Map<string, string>()

  const rest = () => form.offsetHeight && form.offsetHeight - (field.offsetHeight - REST) - (error.hidden ? 0 : error.offsetHeight + 2)

  // The feed of the talk ends above the field; the talk box is higher by the field at rest.
  function reserve(): void {
    const list = talk.querySelector<HTMLElement>('.said')
    const down = list ? list.clientHeight > 0 && list.scrollHeight - list.scrollTop - list.clientHeight < 24 : false
    if (form.hidden) talk.style.removeProperty('--say-space')
    else talk.style.setProperty('--say-space', `${form.offsetHeight + 6}px`)
    talk.style.setProperty('--say-rest', `${rest()}px`)
    if (list && down) list.scrollTop = list.scrollHeight
    if (rest() === room) return
    room = rest()
    host.moved?.()
  }

  function fit(): void {
    field.style.height = `${REST}px`
    // In a low window the graph is only a strip, and the field must not take the rest of it.
    const most = Math.max(REST, innerHeight < LOW ? REST + 3 * LINE : Math.min(Math.round(innerHeight * 0.4), 220))
    const height = Math.min(field.scrollHeight, most)
    field.style.height = `${height}px`
    field.style.overflowY = field.scrollHeight > most ? 'auto' : 'hidden'
    reserve()
  }

  function tellError(key: string, text: string): void {
    if (text) errors.set(key, text)
    else errors.delete(key)
    draw()
  }

  const crewNow = () => graph?.crews.find(crew => crew.id === to.crew)
  const pickNow = () => pickSay(graph, to.crew, to.member)
  const placeNow = (crew: GraphCrew, pick: SayPick | undefined) => whereWords(crew, { newTask: toggle.checked, goOn: goOn.checked, about: to.about, ...(pick?.task && { task: pick.task }), ...(pick?.heard && { heard: pick.heard }) })

  function draw(): void {
    const crew = crewNow()
    form.hidden = !crew
    if (!crew) return reserve()
    const pick = pickNow(), place = placeNow(crew, pick), busy = draftKey !== undefined && sending.has(draftKey), wrong = errors.get(draftKey ?? '') ?? ''
    if (!place.busy) toggle.checked = false
    form.dataset.crew = crew.id
    form.dataset.member = pick?.member?.id ?? ''
    form.dataset.action = place.action
    form.dataset.error = String(Boolean(wrong))
    field.placeholder = sayPlaceholder(crew, pick?.member && pick.task === pick.member.task ? pick.member.title : undefined)
    field.setAttribute('aria-label', field.placeholder)
    field.readOnly = busy || place.action === 'none'
    send.disabled = field.readOnly
    if (busy) form.setAttribute('aria-busy', 'true')
    else form.removeAttribute('aria-busy')
    where.textContent = place.text
    error.textContent = wrong
    error.hidden = !wrong
    toggleLabel.hidden = !place.busy
    goOnLabel.hidden = place.busy || place.action === 'none' || lastOf(crew) === undefined
    if (goOnLabel.hidden) goOn.checked = false
    reserve()
  }

  async function submit(): Promise<void> {
    const crew = crewNow(), here = draftKey
    if (!crew || !here || sending.has(here)) return
    const text = field.value.trim()
    if (!text) return field.focus()
    // The same rule that wrote the line decides where the words go.
    const place = placeNow(crew, pickNow())
    if (place.action === 'none') return
    sending.add(here)
    tellError(here, '')
    let wrong = ''
    try {
      const instruction = /^(?:(?:ведущий|исполнитель|проверяющий|лид)[,: ]+)?(?:(?:поставь|назначь|создай|заведи|настрой|добавь)(?: себе)? (?:постоянную задачу|регулярную задачу|расписание|крон[- ]?джобу)|кажд(?:ые|ое утро|ый день|ый час|ый будний день)|ежедневно|по будням|покажи расписание|(?:построй|нарисуй) (?:диаграмму|схему|график))(?=\s|$|[:,?.!])/i
      if (host.order && instruction.test(text) && !to.about && !goOn.checked) {
        const member = pickNow()?.member
        host.order(crew.id, text, member?.role === 'check' || member?.own ? undefined : member?.role)
      } else if (place.action === 'say') {
        if (!place.task) throw new Error(tr('Не нашёл задачу, чтобы передать слова'))
        await host.api(`/api/tasks/${encodeURIComponent(place.task)}/say`, 'POST', { text })
      } else {
        await host.api('/api/tasks', 'POST', { crew: crew.id, prompt: text })
      }
      drop(here)
      if (draftKey === here) {
        field.value = ''
        toggle.checked = goOn.checked = false
      }
      host.done?.()
    } catch (error) {
      wrong = error instanceof TypeError ? tr('Нет связи, попробуйте чуть позже') : error instanceof Error && error.message ? error.message : tr('Не получилось, попробуйте ещё раз')
    }
    sending.delete(here)
    tellError(here, wrong)
    fit()
  }

  field.oninput = () => {
    if (draftKey) {
      keep(draftKey, field.value)
      tellError(draftKey, '')
    }
    fit()
  }
  field.onkeydown = event => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.isComposing || composing || event.keyCode === 229) return
    event.preventDefault()
    void submit()
  }
  field.addEventListener('compositionstart', () => { composing = true })
  field.addEventListener('compositionend', () => { composing = false })
  form.onsubmit = event => { event.preventDefault(); void submit() }
  addEventListener('resize', fit)
  new ResizeObserver(() => reserve()).observe(form)

  return {
    update(next, now) {
      graph = next
      // Nobody but the owner turns his words to another crew while he writes.
      const writes = Boolean(field.value) || document.activeElement === field
      if (!now.chosen && writes && crewNow()) now = { ...to, chosen: false }
      const moved = now.crew !== to.crew || now.member !== to.member
      to = now
      if (moved) toggle.checked = goOn.checked = false
      // An agent has a draft of his own only while he works apart; what is typed already stays in the field when that changes.
      const key = moved || !field.value ? pickNow()?.draft : draftKey, other = key !== draftKey
      if (other) {
        draftKey = key
        field.value = key === undefined ? '' : take(key)
      }
      draw()
      if (other) fit()
    },
    focus() {
      if (form.hidden) return
      field.focus({ preventScroll: true })
      field.scrollIntoView({ block: 'nearest' })
    },
    crew: () => crewNow()?.id,
    rest,
  }
}
