import { tr } from './language.ts'
import type { GoalFinding, GoalHandoverPart, GoalPartView, GoalView } from '../src/goal.ts'
import type { Graph, Handover, NodeState, Stop, TaskState } from '../src/types.ts'
import { factList, fileList, lostList, plainFacts } from './accept.ts'
import { activeGoal, activeGoals, GOAL_NAME, goalCrewIds, goalLinkIds, goalOfPart, goalsOf } from './graph.ts'
import { button, el, mark, plural, redraw, sure } from './parts.ts'
import type { Host } from './settings.ts'

export { activeGoal, activeGoals, GOAL_NAME, goalCrewIds, goalLinkIds, goalOfPart, goalsOf }

// One thing several crews do together: the contract, what stops it, the form to begin it and the agreement to fix.
// The service keeps the rules, the routes and the types (src/goal.ts); the page only words and shows them.

// With "+" and the ids of the crews: a new common thing; with its id: the common thing itself.
export const GOAL = 'goal:'
export const GOAL_WHY = {
  few: tr('Выберите хотя бы две команды'),
  many: tr('В одно дело можно объединить не больше четырёх команд'),
  onlyCrews: tr('Для общего дела выберите только команды'),
  work: (name: string) => tr`Команда «${name}» из рабочего проекта. Общее дело для рабочих проектов недоступно`,
  apart: (a: string, b: string) => tr`Команды «${a}» и «${b}» не связаны. Сначала свяжите их`,
} as const

const NODE_WORD: Record<NodeState, string> = {
  idle: tr('Остановлено'), next: tr('Ждёт очереди'), working: tr('В работе'), checking: tr('Проверяется'),
  waiting: tr('Пауза'), you: tr('Ждёт вас'), failed: tr('Не получилось'), done: tr('Готово'),
}
const NODE: Record<TaskState, NodeState> = { queued: 'next', running: 'working', waiting: 'waiting', done: 'done', failed: 'failed', stopped: 'idle' }
const nodeOf = ({ state, asks }: { state: TaskState, asks?: 'answer' }): NodeState => asks ? 'you' : NODE[state]

/** What the owner opens the panel of a goal for right now. */
export const goalPress = ({ asks, agreement }: GoalView): string => asks ? tr('Ответить') : agreement ? tr('Договорённость') : tr('Открыть')
/** He has to do something, or it does not go on. */
const waitsOwner = (graph: Graph, { id }: GoalView): boolean => graph.attention.some(({ goal }) => goal === id)

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

const linked = (graph: Graph, a: string, b: string): boolean =>
  (graph.links ?? []).some(link => (link.from === a && link.to === b) || (link.from === b && link.to === a))

export interface GoalCheck { ok: boolean, why?: string }

/** Whether these crews may begin one common thing, and if not, exactly why. */
export function goalAvailability(graph: Graph, crews: string[], ais: string[] = []): GoalCheck {
  const ids = [...new Set(crews)]
  if (ids.length < 2) return { ok: false, why: GOAL_WHY.few }
  if (ids.length > 4) return { ok: false, why: GOAL_WHY.many }
  if (ais.length > 0) return { ok: false, why: GOAL_WHY.onlyCrews }
  const name = (id: string) => graph.crews.find(crew => crew.id === id)?.name ?? id
  const working = ids.map(id => graph.crews.find(crew => crew.id === id)).find(crew => crew?.locked !== undefined)
  if (working) return { ok: false, why: GOAL_WHY.work(working.name) }
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      if (!linked(graph, ids[i]!, ids[j]!)) return { ok: false, why: GOAL_WHY.apart(name(ids[i]!), name(ids[j]!)) }
    }
  }
  return { ok: true }
}

const errorText = (error: unknown): string =>
  error instanceof TypeError ? tr('Нет связи, попробуйте чуть позже') : (error as Error)?.message || tr('Не получилось, попробуйте ещё раз')

export interface GoalForm {
  node: HTMLElement
  refresh(graph: Graph): void
}

/** The form of a new common thing: one field and one button. */
export function goalForm(host: Host, crews: string[], made: (id: string) => Promise<void> | void): GoalForm {
  const ids = [...new Set(crews)]
  const node = el('section', 'goal goal-form')
  const names = el('p', 'goal-crews')
  const label = el('label', '', tr('Что сделать вместе'))
  label.htmlFor = 'goal-text'
  const field = el('textarea')
  field.id = 'goal-text'
  field.rows = 4
  field.placeholder = tr('Например: скидка видна и в магазине, и в сообщении бота')
  const draft = `goal:${ids.join(',')}`
  field.value = host.drafts.get(draft) ?? ''
  const why = el('p', 'goal-why')
  why.id = 'goal-why'
  why.role = 'status'
  const error = el('p', 'goal-error')
  error.id = 'goal-error'
  error.role = 'alert'
  error.setAttribute('aria-live', 'assertive')
  error.hidden = true
  const send = button(tr('Начать общее дело'), 'main', () => { void submit() })
  send.id = 'goal-create'
  async function submit(): Promise<void> {
    if (send.disabled) return
    const text = field.value.trim()
    if (!text) return field.focus()
    if (!graph || !goalAvailability(graph, ids).ok) return
    error.hidden = true
    send.disabled = true
    try {
      const answer = await host.api('/api/goals', 'POST', { crews: ids, goal: text })
      field.value = ''
      host.drafts.delete(draft)
      await made(String(answer.id))
    } catch (failure) {
      error.textContent = errorText(failure)
      error.hidden = false
    } finally {
      bounds()
    }
  }
  field.oninput = () => { host.drafts.set(draft, field.value); bounds() }
  field.onkeydown = event => {
    // Enter begins a new line, as in any long text; Cmd/Ctrl+Enter sends it.
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !send.disabled) {
      event.preventDefault()
      send.click()
    }
  }
  node.append(el('h2', '', tr('Общее дело')), names, el('div', 'field', label, field), why, error, el('div', 'actions', send))

  let graph: Graph | undefined
  function bounds(): void {
    const check = graph ? goalAvailability(graph, ids) : { ok: false, why: GOAL_WHY.few }
    const off = !field.value.trim() || !check.ok
    send.disabled = off
    why.hidden = Boolean(check.ok)
    why.textContent = check.ok ? '' : check.why ?? ''
    field.setAttribute('aria-describedby', check.ok ? '' : why.id)
  }

  function refresh(next: Graph): void {
    graph = next
    names.textContent = ids.map(id => next.crews.find(crew => crew.id === id)?.name ?? id).join(', ')
    bounds()
  }
  bounds()
  return { node, refresh }
}

const LIVE: TaskState[] = ['queued', 'running', 'waiting']

/** The common thing that takes the place of the course. Undefined: the usual course of a crew is there. */
export function goalFor(graph: Graph, look: GoalRouteLook): GoalView | undefined {
  // The one that waits for the owner comes first.
  const all = activeGoals(graph).sort((a, b) => Number(waitsOwner(graph, b)) - Number(waitsOwner(graph, a)))
  const chosen = look.selected?.startsWith(GOAL) ? all.find(({ id }) => id === look.selected!.slice(GOAL.length)) : undefined
  if (chosen) return chosen
  const crewOf = (id: string | undefined) => graph.crews.find(crew => crew.id === id)
  const picked = crewOf(look.selected?.split('/')[0]), crew = picked ?? crewOf(look.followed), task = crew?.task?.course?.stops.length ? crew.task : undefined
  // A task of its own that is at work has nothing to do with the common thing.
  if (task && LIVE.includes(task.state) && !goalOfPart(graph, task.id)) return undefined
  // What he looked at before must not hide what waits for him.
  if (!picked && all[0] && waitsOwner(graph, all[0]) && !(task && LIVE.includes(task.state))) return all[0]
  return (crew && all.find(({ crews }) => crews.includes(crew.id))) ?? (task ? undefined : all[0])
}

export interface GoalRouteLook {
  selected?: string
  followed?: string
}

export interface GoalRouteOptions {
  onAgreement(id: string): void
  onAccept(id: string): void
  onGoal(id: string): void
}

export interface GoalRoute {
  update(graph: Graph, goal: GoalView | undefined, shown: boolean): void
}

const waitStop = (part: GoalPartView): Stop | undefined => {
  const stops = part.stops ?? []
  return stops.find(({ state }) => ['working', 'checking', 'waiting', 'you', 'failed'].includes(state))
    ?? stops.find(({ state }) => state !== 'done')
    ?? stops.at(-1)
}

/** The card of the common thing inside the course block. */
export function mountGoal(node: HTMLElement, options: GoalRouteOptions): GoalRoute {
  const route = el('section', 'goal-route')
  route.id = 'goal-route'
  route.ariaLabel = tr('Общее дело')
  node.insertBefore(route, node.querySelector('.others'))
  let drawn = ''

  const othersOf = (graph: Graph, goal: GoalView) => activeGoals(graph).filter(other => other.id !== goal.id)

  function stopNode(stop: Stop, current: boolean): HTMLElement {
    const item = el('li', current ? 'goal-step current' : 'goal-step')
    item.dataset.state = stop.state
    item.dataset.stop = String(stop.n)
    const words = stop.line ?? NODE_WORD[stop.state]
    item.append(mark(stop.state, String(stop.n)), el('span', 'goal-step-title', stop.title))
    if (current && words) item.append(el('small', 'goal-step-line', words))
    item.setAttribute('aria-label', [tr`Шаг ${stop.n}`, stop.title, words && capital(words)].filter(Boolean).join('. '))
    if (current) item.setAttribute('aria-current', 'step')
    else if (words) item.title = `${stop.title}. ${capital(words)}`
    return item
  }

  function track(goal: GoalView, graph: Graph, crewId: string): HTMLElement {
    const part = goal.parts.find(one => one.crew === crewId), name = part?.crewName ?? graph.crews.find(one => one.id === crewId)?.name ?? crewId
    const item = el('li', 'goal-track'), titleNode = el('p', 'goal-track-name', el('b', '', name), part && ' ', part && el('span', '', part.title))
    item.dataset.crew = crewId
    titleNode.title = name
    item.append(titleNode)
    if (!part) {
      item.append(el('p', 'goal-track-empty', tr('Ждёт договорённости')))
      return item
    }
    const stops = part.stops ?? [], state = nodeOf(part)
    item.dataset.state = state
    // What is over takes one line, the place is for those who work.
    if (state === 'done') titleNode.prepend(mark(state), ' ')
    else if (!stops.length) item.append(el('p', 'goal-track-empty', part.task ? tr('План ещё пишется') : part.line ?? NODE_WORD[state]))
    else {
      const now = waitStop(part)
      item.append(el('ol', 'goal-stops', ...stops.map(stop => stopNode(stop, stop === now))))
    }
    // Why its crew stands, in its own words: a question or a failure.
    if (part.line && (state === 'you' || state === 'failed' || state === 'idle')) item.append(el('p', 'goal-track-line', part.line))
    return item
  }

  function jointRow({ joint, error }: GoalView): HTMLElement {
    const found = joint?.findings?.length ?? 0, count = found && plural(found, tr('замечание'), tr('замечания'), tr('замечаний')), outcome = joint?.outcome
    const passed = outcome === 'passed' || outcome === 'partly', failed = outcome === 'failed' || (found > 0 && error !== undefined)
    const state = passed ? 'done' : failed ? 'failed' : !joint || found ? 'next' : NODE[joint.state]
    const circle = joint && joint.round > 1 ? tr`, круг ${joint.round}` : ''
    const words = passed ? [tr`Прошла${circle}`, outcome === 'partly' && tr('не всё удалось проверить'), count].filter(Boolean).join(', ')
      : count ? `${count}${circle}, ${failed ? tr('дальше решаете вы') : tr('команды исправляют')}`
      : failed ? tr`Не прошла${circle}` : !joint ? tr('После всех частей') : state === 'done' ? tr`Закончена${circle}` : `${joint.line ?? NODE_WORD[state]}${circle}`
    const row = el('p', 'goal-joint', mark(state), el('b', '', tr('Общая проверка')), el('span', 'goal-joint-line', words))
    row.dataset.state = state
    return row
  }

  function draw(graph: Graph, goal: GoalView): void {
    const title = el('p', 'goal-route-text', goal.text)
    title.id = 'goal-route-text'
    title.title = goal.text
    title.setAttribute('aria-label', tr`Общее дело: ${goal.text}`)
    const open = button(goalPress(goal), 'quiet goal-route-button', () => options.onAgreement(goal.id))
    open.id = 'goal-agreement-open'
    open.setAttribute('aria-label', tr`${goalPress(goal)}. Общее дело: ${goal.text}`)

    // What the tracks do not say: the agreement is being written, or the whole thing stands.
    const why = goal.asks || goal.error || goal.accept?.error || goal.phase === 'agree' || (goal.phase !== 'accept' && goal.parts.some(({ state }) => state === 'failed' || state === 'stopped'))
    const line = why && el('p', 'goal-route-line', goal.asks ? goal.question ?? goal.line : goal.line)
    if (line) line.dataset.state = goal.asks ? 'you' : goal.error || goal.accept?.error ? 'failed' : goal.state === 'waiting' ? 'waiting' : 'working'

    const ready = Boolean(goal.accept?.ready), acceptState: NodeState = ready ? 'you' : 'next'
    const words = ready ? goal.accept?.error ? tr('Не прошла, можно повторить') : tr('Ждёт вас') : tr('После общей проверки')
    const accept = button(tr('Приёмка'), 'quiet goal-route-button', () => options.onAccept(goal.id))
    accept.id = 'goal-accept-open'
    accept.disabled = !ready
    accept.title = ready ? '' : words
    accept.setAttribute('aria-label', ready ? tr`Приёмка общего дела: ${goal.text}` : tr`Приёмка недоступна: ${words}`)
    const acceptRow = el('p', 'goal-accept-row', mark(acceptState), el('b', '', tr('Общая приёмка')), el('span', 'goal-accept-line', words), accept)
    acceptRow.dataset.state = acceptState

    const others = othersOf(graph, goal)
    redraw(route, () => [
      el('div', 'goal-route-head', title, open), line,
      el('ul', 'goal-tracks', ...goal.crews.map(crewId => track(goal, graph, crewId))),
      el('div', 'goal-route-foot', jointRow(goal), acceptRow),
      others.length > 0 && el('p', 'goal-others', ...others.map(other => {
        const press = button(`${waitsOwner(graph, other) ? tr('Ещё ждёт вас') : tr('Ещё общее дело')}: ${other.text}`, 'goal-other', () => options.onGoal(other.id))
        press.title = other.text
        return press
      })),
    ])
  }

  return {
    update(graph, goal, shown) {
      node.classList.toggle('showing-goal', Boolean(goal))
      if (goal) node.hidden = !shown
      if (!goal) {
        drawn = ''
        route.replaceChildren()
        return
      }
      if (!shown) return
      const key = JSON.stringify([goal, othersOf(graph, goal).map(other => [other.id, other.text, waitsOwner(graph, other)])])
      if (key === drawn) return
      drawn = key
      draw(graph, goal)
    },
  }
}

export interface GoalPanelOptions {
  reload(): Promise<unknown> | unknown
  onCrew(crew: string): void
}

export interface GoalPanel {
  node: HTMLElement
  refresh(graph: Graph): void
  toAcceptance(): void               // brings it into view, as soon as there is something in it
}

const pathOf = ({ task }: GoalHandoverPart, path: string) => path.startsWith(`${task}:`) ? path.slice(task.length + 1) : path

/** The panel of one common thing: the agreement in full, the field to fix it or to answer, and the common acceptance. */
export function goalPanel(host: Host, id: string, options: GoalPanelOptions): GoalPanel {
  const title = el('p', 'goal-title'), status = el('p', 'goal-state'), who = el('p', 'goal-crews'), one = el('div', 'actions')

  const agreement = el('div', 'goal-agreement'), agreementText = el('div', 'goal-agreement-text'), agreementMore = el('div', 'goal-agreement-more')
  agreementText.id = 'goal-agreement-text'
  agreement.append(el('h3', '', tr('Договорённость')), agreementText, agreementMore)

  const findings = el('div', 'goal-findings')

  const label = el('label')
  label.htmlFor = 'goal-fix'
  const fix = el('textarea')
  fix.id = 'goal-fix'
  fix.rows = 3
  const draft = `goal:${id}`
  fix.value = host.drafts.get(draft) ?? ''
  const hint = el('p', 'goal-hint small')
  hint.id = 'goal-hint'
  fix.setAttribute('aria-describedby', hint.id)
  const done = el('p', 'goal-done')
  done.id = 'goal-done'
  done.role = 'status'
  done.hidden = true
  const send = button(tr('Отправить'), 'main', () => { void submit() })
  send.id = 'goal-send'
  const editor = el('div', 'goal-edit', el('div', 'field', label, fix, hint), el('div', 'actions', send))

  // What the owner decides about the whole common thing: every part's project, destination and files before any press.
  const acceptSection = el('section', 'goal-acceptance'), preview = el('div', 'goal-preview')
  acceptSection.id = 'goal-acceptance'
  preview.id = 'goal-preview'
  const remarks = el('p', 'goal-accept-state', tr('Общая проверка осталась недовольна, почему, сказано выше. Работу можно принять и такой.'))
  acceptSection.append(el('h3', '', tr('Общая приёмка')), remarks, el('p', 'goal-accept-state', tr('Изменения всех частей появятся в папках проектов вместе, коммитов не будет. Если хоть одну перенести не получится, папки останутся как были.')), preview)
  const error = el('p', 'goal-error')
  error.id = 'goal-error'
  error.role = 'alert'
  error.setAttribute('aria-live', 'assertive')
  error.hidden = true
  const acceptButton = button(tr('Принять всё'), 'main', () => { void decide('accept') })
  acceptButton.id = 'goal-accept'
  const rejectButton = sure(tr('Отклонить всё'), tr('Точно удалить работу всех команд?'), () => decide('reject'))
  rejectButton.id = 'goal-reject'
  const resumeButton = button(tr('Продолжить'), 'main', () => { void decide('resume') })
  resumeButton.id = 'goal-resume'
  const decision = el('div', 'actions goal-accept-actions', resumeButton, acceptButton, rejectButton)

  const body = el('div', 'goal-body', el('h2', '', tr('Общее дело')), title, status, who, one, agreement, findings, editor, done, acceptSection)
  const node = el('section', 'goal goal-panel', body, el('div', 'goal-foot', error, decision))

  let goal: GoalView | undefined, work: Handover | undefined, asked = '', shown = '', sending = false, deciding = false, wanted = false, rewriting = false
  const opened = new Set<string>(), openedBlocks = new Set<string>(), openedFacts = new Set<string>()
  const path = `/api/tasks/${encodeURIComponent(id)}`
  const unknown = () => work?.goal?.parts.some(part => part.unknown)

  function buttons(): void {
    send.disabled = sending || !fix.value.trim()
    acceptButton.disabled = deciding || !work || !goal?.accept?.ready || Boolean(unknown())
    rejectButton.disabled = resumeButton.disabled = deciding
  }

  const reload = async () => { try { await options.reload() } catch { /* the graph will come by itself */ } }
  const say = (node: HTMLElement, text: string) => { node.textContent = text; node.hidden = !text }

  async function submit(): Promise<void> {
    const text = fix.value.trim(), answer = goal?.asks
    if (!text || sending) return fix.focus()
    sending = true
    buttons()
    say(error, '')
    say(done, '')
    let sent = false
    try {
      await host.api(`${path}/say`, 'POST', { text })
      sent = true
      fix.value = ''
      host.drafts.delete(draft)
      say(done, answer ? tr('Ответ передан общему ведущему') : tr('Отправлено. Общий ведущий перепишет договорённость'))
    } catch (failure) {
      say(error, errorText(failure))
    } finally {
      sending = false
      buttons()
    }
    if (sent) await reload()
  }
  fix.oninput = () => { host.drafts.set(draft, fix.value); buttons(); say(done, '') }
  fix.onkeydown = event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !send.disabled) {
      event.preventDefault()
      send.click()
    }
  }

  async function decide(action: 'accept' | 'reject' | 'resume'): Promise<void> {
    if (deciding || (action === 'accept' && !work)) return
    deciding = true
    say(error, '')
    say(done, '')
    buttons()
    try {
      // He has seen what will be lost, so his press is the consent.
      await host.api(`${path}/${action}`, 'POST', action === 'accept' ? { agreed: work!.goal!.parts.flatMap(part => part.lost.map(({ path }) => path)) } : {})
    } catch (failure) {
      say(error, errorText(failure))
    }
    // A refusal may have changed what he has to decide too.
    await reload()
    deciding = false
    buttons()
  }

  function partNode(part: GoalHandoverPart): HTMLElement {
    const { crew, crewName, project, to, branch, files, unknown, along, lost, facts } = part
    const box = el('section', 'goal-part',
      el('h4', 'goal-part-name', crewName),
      el('p', 'goal-part-to', to === 'branch' ? tr`Куда пойдут изменения: ветка ${branch ?? ''} в ${project}` : tr`Куда пойдут изменения: папка ${project}`),
      files && el('div', 'files', fileList(files, opened, crew, openedBlocks)),
      unknown !== undefined && el('p', 'goal-unknown', tr`Точно не известно, что изменилось, поэтому принять всё дело нельзя. Мешает: ${unknown}`),
      along.length > 0 && el('p', 'goal-along', tr`Ещё перейдёт в папку, хотя git этого не хранит: ${along.join(', ')}`),
      lost.length > 0 && lostList(lost.map(item => ({ ...item, path: pathOf(part, item.path) }))),
      facts && plainFacts(facts))
    box.dataset.crew = crew
    return box
  }

  async function read(key: string): Promise<void> {
    try {
      const answer = await host.api(`${path}/handover`) as Handover
      if (key !== asked) return
      work = answer
      const remarks = Boolean(goal?.error), now = JSON.stringify([answer, remarks])
      if (now !== shown) preview.replaceChildren(...[
        el('h4', 'goal-preview-title', tr('Что показала общая проверка')), factList(answer.facts, openedFacts, remarks),
        ...(answer.goal?.parts ?? []).map(partNode),
      ].filter(Boolean) as Node[])
      shown = now
      if (wanted) acceptSection.scrollIntoView({ block: 'start' })
      wanted = false
    } catch (failure) {
      if (key !== asked) return
      asked = '' // the next change of the graph asks again
      say(error, errorText(failure))
    }
    buttons()
  }

  const list = (title: string, items: string[] = []) => items.length > 0 && el('div', '', el('h3', '', title), el('ul', 'goal-list', ...items.map(text => el('li', '', text))))
  const findingText = (graph: Graph, { crew, file, text }: GoalFinding) =>
    `${graph.crews.find(({ id }) => id === crew)?.name ?? crew}. ${file ? `${file}: ` : ''}${text}`

  let drawn = ''
  function refresh(graph: Graph): void {
    goal = goalsOf(graph).find(item => item.id === id)
    // It may arrive a moment later than its panel.
    node.dataset.goal = goal?.id ?? ''
    for (const part of [title, status, who, one, agreement, findings, editor, acceptSection, decision]) part.hidden = !goal
    if (!goal) return
    const active = activeGoal(goal), { asks, question, joint, accept } = goal, words = goal.agreement
    title.textContent = goal.text
    status.textContent = asks ? question ?? goal.line : goal.line
    status.dataset.state = asks ? 'you' : goal.error || accept?.error ? 'failed' : ''
    who.textContent = goal.crews.map(crewId => graph.crews.find(crew => crew.id === crewId)?.name ?? crewId).join(', ')

    const key = JSON.stringify([goal.one, words, joint?.findings, graph.crews.map(({ id, name }) => [id, name])])
    if (key !== drawn) {
      drawn = key
      const its = goal.one
      one.replaceChildren(...its === undefined ? [] : [button(tr('Открыть задачу команды'), 'main', () => options.onCrew(its))])
      agreementText.textContent = words?.text ?? ''
      agreementMore.replaceChildren(...[list(tr('Например'), words?.examples), list(tr('Готово, когда'), words?.done)].filter(Boolean) as Node[])
      findings.replaceChildren(...[list(tr('Замечания общей проверки'), joint?.findings?.map(item => findingText(graph, item)))].filter(Boolean) as Node[])
    }
    one.hidden = goal.one === undefined
    agreement.hidden = !words
    findings.hidden = !joint?.findings?.length

    // A word is of use when the lead asks, or while the agreement may still be written anew.
    const mayFix = Boolean(goal.fix && (words || goal.error))
    editor.hidden = !active || !(asks || mayFix || words)
    for (const part of [label, fix, send]) part.hidden = !asks && !mayFix
    label.textContent = asks ? tr('Ваш ответ') : words ? tr('Что поправить в договорённости') : tr('Что подсказать общему ведущему')
    fix.placeholder = asks ? '' : words ? tr('Например: бот не спрашивает подтверждение, если цена не изменилась') : ''
    hint.textContent = asks ? '' : !mayFix ? tr(`Договорённость уже исправляли, больше её менять нельзя. Если надо что-то доделать, напишите самой команде.`)
      : words ? tr('Поправить можно один раз: договорённость перепишут, и команды начнут свои части заново.') : ''
    hint.hidden = !hint.textContent

    // It is written, and what was said about sending it is not true any more.
    if (rewriting && goal.phase !== 'agree') say(done, '')
    rewriting = goal.phase === 'agree' && !asks

    decision.hidden = !active
    resumeButton.hidden = !goal.error || Boolean(asks) || !active
    acceptButton.className = resumeButton.hidden ? 'main' : 'quiet'
    remarks.hidden = !goal.error
    acceptButton.hidden = acceptSection.hidden = !active || !accept?.ready
    if (accept?.ready) {
      const now = JSON.stringify([goal.at, accept, Boolean(goal.error)])
      if (now !== asked) {
        work = undefined
        void read(asked = now)
      }
    } else {
      asked = ''
      work = undefined
    }
    buttons()
  }

  buttons()
  return {
    node, refresh,
    toAcceptance() {
      if (work) acceptSection.scrollIntoView({ block: 'start' })
      else wanted = true
    },
  }
}
