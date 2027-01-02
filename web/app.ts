import { tr } from './language.ts'
import type { Ais, Graph, GraphCrew, GraphMember, GraphSource, JournalEntry, Leg, NodeState, Resource, RoleId, Settings, TalkRow } from '../src/types.ts'
import { crewLine, crewPhrase, doingLine, helperOf, moment, mountGraph, span, split, stateLine, type Grid, type MenuTarget, type Placed, type Places } from './graph.ts'
import { acceptance } from './accept.ts'
import { areaForm } from './area.ts'
import { knowsBlock } from './knows.ts'
import { mountBoard } from './board.ts'
import { mountFleet } from './fleet.ts'
import { mountRegistry } from './registry.ts'
import { mountDesk } from './desk.ts'
import { mountMission } from './mission.ts'
import { mountWorkspace } from './workspace.ts'
import { mountCharts } from './charts.ts'
import { mountCommand } from './command.ts'
import { atWork, withSessions } from './outside.ts'
import type { Outside, Snapshot } from '../src/external.ts'
import { arrival, current, enter, local, reopen, requestPage, ticket, visit } from './peers.ts'
import { mountCourse } from './course.ts'
import { criteria } from './criteria.ts'
import { act, button, el, focusOn, plural, sure, type Child } from './parts.ts'
import { permitScreen } from './permit.ts'
import { about, because, onlyFew, ownQueue, pinned, spentText, unpinned } from './choice.ts'
import { aisIn, crewsIn, goneFrom, isApart, isLive, itemsFor, ownRoles, PARTS, pickedText, plainAi, roleKey, rolesFor, type Deeds, type Part } from './deeds.ts'
import { kept, keptHere } from './kept.ts'
import { legend } from './legend.ts'
import { apply, helpersBlock, reader, spentBlock, wordsBlock } from './live.ts'
import { checkMenu, closeMenu, openMenu, type Item, type Spot } from './menu.ts'
import { linkOf, linksOf, sayToAll, wordsOf } from './crews.ts'
import { activeGoal, activeGoals, GOAL, goalFor, goalForm, goalOfPart, goalPanel, goalPress, goalsOf, mountGoal, type GoalPanel } from './goal.ts'
import { newPlan, projectForm } from './project.ts'
import { commonSettings, crewSettings, roleSettings, type Host, type Section } from './settings.ts'
import { allTasks, composer, inOrder, manyTasks, passed, passesOf, queue, result, summary, taskRow, UNDONE } from './task.ts'
import { newSource, sourceSettings } from './source.ts'
import { DROPPED, dutyList, toDecide, WHO } from './duty.ts'
import { mountTalk, ofCrews } from './talk.ts'
import { mountSay } from './say.ts'
import { questionCard, ticketCard } from './ticket.ts'

// ---------- words ----------

export { plural }
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const teams = (count: number) => plural(count, tr('команда'), tr('команды'), tr('команд'))

// The page answers "is everything all right?" before anything else.
export function headline(graph: Graph, outside = 0): { title: string, sub: string } {
  const count = (...states: string[]) => graph.crews.filter(crew => states.includes(crew.state)).length
  const busy = count('working', 'checking'), paused = count('waiting', 'next'), failed = count('failed'), left = count('failed', 'you')
  if (!graph.crews.length) return { title: outside ? tr`${plural(outside, tr('сессия'), tr('сессии'), tr('сессий'))} в работе` : tr('Пока нет команд'), sub: '' }
  const works = busy ? tr`${teams(busy)} в работе` : ''
  const rest = [paused && tr`${teams(paused)} на паузе`, failed && plural(failed, tr('неудача'), tr('неудачи'), tr('неудач'))].filter(Boolean)
  if (graph.attention.length) return { title: tr('Нужны вы'), sub: [works, ...rest].filter(Boolean).join(', ') || tr('Остальное спокойно') }
  const stuck = graph.crews.filter(crew => crew.nobody)
  if (stuck.length) return { title: tr('Работать некому'), sub: tr`${stuck.length < graph.crews.length ? tr`${stuck.map(crew => crew.name).join(', ')}: в` : tr('В')}се ИИ запрещены или выключены` }
  if (busy) return { title: works, sub: rest.join(', ') || tr('От вас ничего не нужно') }
  // Its common lead works for no single crew.
  const goals = activeGoals(graph).filter(({ state }) => state === 'running' || state === 'queued').length
  if (goals) return { title: goals === 1 ? tr('Идёт общее дело') : tr`Идут общие дела: ${goals}`, sub: rest.join(', ') || tr('От вас ничего не нужно') }
  if (paused) return { title: tr`${teams(paused)} на паузе`, sub: paused === 1 ? tr('Продолжит сама, от вас ничего не нужно') : tr('Продолжат сами, от вас ничего не нужно') }
  // What the owner has left alone for days is not an alarm, but it is still on the graph.
  return { title: tr('Всё спокойно'), sub: left ? plural(left, tr('незаконченная задача'), tr('незаконченные задачи'), tr('незаконченных задач')) : tr('Сейчас задач нет') }
}

// Only the owner ends these: everything else comes back by itself at `until`.
export const broken = (resources: Resource[]): Resource[] => resources.filter(item => item.state === 'down' && item.until === undefined)

export function checkLine({ state, doing, result }: GraphMember): string {
  const said = state === 'checking' ? tr('идёт сейчас') : result ?? doing ?? tr('ещё не запускалась')
  return tr`Проверка проекта: ${said.charAt(0).toLowerCase()}${said.slice(1)}`
}

const DEEDS: [RegExp, string][] = [
  [/^(edit|write|multiedit|notebookedit|patch|apply_patch|file_change)/i, tr('Правит файлы')],
  [/^(read|view|open|cat|list|ls|glob|grep|search|find)/i, tr('Читает проект')],
  [/^(bash|shell|exec|run|command)/i, tr('Запускает команды')],
  [/^(web|fetch|http|browser)/i, tr('Ищет в интернете')],
  [/^(agent|task|subagent|spawn_agent)\b/i, tr('Зовёт помощника')],
]

// The answer of the lead or of the reviewer, which is meant for baton. Undefined when it is something else.
function answerInWords(json: string): string | undefined {
  try {
    const { steps, findings, criteria = [] } = JSON.parse(json)
    if (Array.isArray(steps)) return tr`План: ${steps.map(step => step.title).filter(Boolean).join(', ')}`
    if (!Array.isArray(findings)) return undefined
    const count = (met: string) => criteria.filter((item: { met?: string }) => item.met === met).length
    return capital([findings.length ? tr`замечаний: ${findings.length}` : tr('замечаний нет'), count('no') && tr`не выполнено: ${count('no')}`, count('unknown') && tr`не проверено: ${count('unknown')}`].filter(Boolean).join(', '))
  } catch {
    return undefined
  }
}

export interface Deed { at: number, text: string, count: number }

// The journal of a step in plain words: speech as it is, tools only as what they are for, repeats as a number.
export function timeline(journal: JournalEntry[], legs: Pick<Leg, 'agent' | 'startedAt'>[], nameOf: (agent: string) => string): Deed[] {
  const deeds: Deed[] = legs.map((leg, i) => ({ at: leg.startedAt, text: `${i ? tr('Работу взял') : tr('Начал')} ${nameOf(leg.agent)}`, count: 1 }))
  for (const { at, kind, text } of journal) {
    if (kind === 'tool_end') continue
    const said = kind === 'tool'
      ? DEEDS.find(([tool]) => tool.test(text))?.[1] ?? tr('Пользуется инструментом')
      : (kind === 'user' ? tr('Вы: ') : '') + text.replace(/```(?:json)?\n([\s\S]*?)(?:```|(?![\s\S]))|^\{[\s\S]*\}$/gm, (all, inside) => answerInWords(inside ?? all) ?? '').replace(/^[ \-*_#`]*BATON:.*$/gm, '').split('\n').map(line => line.replace(/^[#>*\s-]+/, '').trim()).find(line => line && !/^```\w*$/.test(line))
    if (said && !said.endsWith('undefined')) deeds.push({ at, text: said, count: 1 })
  }
  const merged: Deed[] = []
  for (const deed of deeds.sort((a, b) => a.at - b.at)) {
    const last = merged.at(-1)
    if (last?.text === deed.text) { last.count++; last.at = deed.at }
    else merged.push({ ...deed })
  }
  return merged.reverse()
}

// ---------- page ----------

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

const OVER: string[] = ['done', 'failed', 'stopped']
const BUSY: NodeState[] = ['working', 'checking', 'waiting', 'you']
const PHRASE = tr('Запусти батон на этом проекте')
const PHONE = 720, BESIDE = 1040
const SIGHT = 260 // so much of the height is left to the graph when the talk is opened wide
const COARSE = globalThis.matchMedia?.('(pointer: coarse)')
const LOOP = COARSE?.matches ? tr('Проведите вокруг нужных команд и ИИ или коснитесь каждой') : tr('Проведите вокруг нужных команд и ИИ')
// Remembered in this browser only. PLACES: in this tab, what the page has arranged by itself; OLD_PLACES: from before the service kept what the owner had placed.
const PLACES = 'baton-places-now', OLD_PLACES = 'baton-places', SPARE = 'baton-spare', LEARNT = 'baton-learnt', GRID = 'baton-grid', SHOW = 'baton-show'
// Not an id of the graph: the list of who does not work and who is forbidden.
const SESSION = 'resource:session:'
const ASIDE = 'aside:'
const SETTINGS = 'settings:'
// With the id of a task: its work waits for the owner.
const ACCEPT = 'accept:'
// The same, but it waits for his word: whether to begin, or an answer.
const TICKET = 'ticket:'
const taskIn = (id: string | undefined): string | undefined => [ACCEPT, TICKET].filter(name => id?.startsWith(name)).map(name => id!.slice(name.length))[0]
// After the crew, with the id of where its tasks come from, or for a new one, also with the role it is given to.
const SOURCE = 'source:', NEW_SOURCE = 'source:new'
const isNew = (id: string | undefined): boolean => id === NEW_SOURCE || Boolean(id?.startsWith(`${NEW_SOURCE}:`))

const RESULT = 'result:'
const NEW = 'new:'
// With the id of a task, and after "#" the id of its stop or the key of what was handed over.
const STEPS = 'steps:'
const LEGEND = 'legend:'
// With the ids of the crews: one task for each of them.
const TASKS = 'tasks:'
// With the id of an outline, or with "+" and the crews of a new one.
const AREA = 'area:'
// With the ids of the links between two crews, and after "#" the key of what was said; with the ids of crews that the owner speaks to.
const LINK = 'link:', TELL = 'tell:'
const ROLES: Record<string, string> = { lead: tr('ведущий'), builder: tr('исполнитель'), reviewer: tr('проверяющий') }
const SOURCE_DOTS: Record<GraphSource['state'], NodeState> = { on: 'done', checking: 'checking', off: 'idle', locked: 'idle', error: 'failed', late: 'waiting' }

class Locked extends Error {}

async function api(path: string, method = 'GET', body?: unknown): Promise<any> {
  const response = await requestPage(current, path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  if (response.status === 401) throw new Locked()
  const answer = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(answer.error?.message ?? tr('Не получилось, попробуйте ещё раз'))
  return answer
}

const openRegistry = typeof location !== 'undefined' && new URLSearchParams(location.search).has('registry')
async function login(): Promise<void> {
  const code = location.hash.slice(1)
  if (!code) return
  history.replaceState(null, '', location.pathname + (new URLSearchParams(location.search).has('desk') ? '?desk=1' : ''))
  await enter(code)
}

function start(): void {
  const root = $('graph'), panel = $('panel')
  const fleet = mountFleet(jump)
  const arrived = arrival()
  function jump(target: string): void {
    showDesk(false)
    if (target.startsWith('inbox:')) return deeds.accept(target.slice(6))
    if (target.startsWith('compose:')) return deeds.task([target.slice(8)])
    choose(target)
    view.reveal(target)
  }
  let graph: Graph | undefined
  let selected: string | undefined
  let refresh: ((graph: Graph) => void) | undefined
  let online = true
  let opener: HTMLElement | undefined

  let spare = kept.get(SPARE) === 'yes'

  let grid = (kept.get(GRID) ?? 'lines') as Grid
  let picked: string[] = [], outlining = false
  let plan = newPlan()
  const saved = JSON.parse(kept.get(SHOW) ?? '{}')
  const seen = Object.fromEntries(Object.keys(PARTS).map(part => [part, saved[part] !== false])) as Record<Part, boolean>

  let oldPlaces: Places['spots'] | undefined = JSON.parse(kept.get(OLD_PLACES) ?? 'null')?.spots
  const view = mountGraph(root, {
    spare, grid, shown: seen,
    onPass: (crew, from, to) => openPass(crew, from, to),
    onWord: (link, id) => openWords([link], `n${id}`),
    onMenu(target, at) { learnt(); showMenu(target, at) },
    onPick: ids => {
      picked = ids
      // One outline at a time, or the graph could not be moved any more. A finger has no Shift, so it goes on adding.
      if (ids.length && !COARSE.matches) outline(false)
      else if (ids.length) hushLoop()
      drawPicked()
    },
    onNew: at => project(at, []),
    onAssign: (ai, to) => assignTo(ai.replace(/^resource:/, ''), to),
    places: oldPlaces ? { spots: oldPlaces } : JSON.parse(keptHere.get(PLACES) ?? 'null') ?? undefined,
    onSelect: id => {
      // Opened from the keyboard, the panel takes the focus and gives it back when it closes.
      opener = root.querySelector<HTMLElement>(':focus-visible') ?? undefined
      choose(id)
      if (opener && !panel.hidden) panel.focus()
    },
    onLink: (from, to) => connect(from, to),
    onUnlink: ids => cut(ids),
    onPlaces: places => keptHere.set(PLACES, JSON.stringify(places)),
    onPlaced: spots => {
      placing = { placed: { ...placing?.placed, ...spots.placed }, stood: spots.stood }
      void savePlaces()
    },
  })

  const course = mountCourse($('course'), {
    onStop: (root, stop) => choose(`${STEPS}${root}#${stop}`),
    onOpen: root => choose(STEPS + root),
    onCrew(crew) {
      if (!panel.hidden) return choose(crew)
      follow = crew
      drawCourse()
      // Its button is gone, and the way from the keyboard must not begin anew.
      if (document.activeElement === document.body) focusOn($('route-head'))
    },
  })
  let goalShown: GoalPanel | undefined
  const goalCourse = mountGoal($('course'), {
    onAgreement(id) {
      choose(GOAL + id)
      if (!COARSE.matches) $('goal-fix')?.focus({ preventScroll: true })
    },
    onAccept(id) {
      choose(GOAL + id)
      goalShown?.toAcceptance()
    },
    onGoal: openGoal,
  })
  const talk = mountTalk($('talk'), {
    load: (root, before) => api(`/api/tasks/${encodeURIComponent(root)}/talk?limit=60${before === undefined ? '' : `&before=${before}`}`),
    onRow: openRow,
    onShown: () => { if (graph) refresh?.(graph) },
  })
  const sayBlock = mountSay($('talk'), { api, order: (...args) => ask(...args), done: () => { void load().catch(fail) }, moved: () => margins() })
  const board = mountBoard({
    load: () => api('/api/board'),
    onRow: ({ id, group, goal }, fromKeyboard) => {
      const item = inboxed(id)
      // Opened from the keyboard, the panel takes the focus and gives it back to the board button.
      opener = fromKeyboard ? $('board') : undefined
      if (goal) openGoal(id)
      else if (group === 'owner') {
        if (item?.asks === 'answer') answerHere(id)
        else choose((item?.asks ? TICKET : ACCEPT) + id)
      }
      else choose(graph?.crews.some(({ task }) => task?.id === id && task.course) ? STEPS + id : RESULT + id)
      if (opener && !panel.hidden) panel.focus()
    },
  })
  // Whose course is open: the one chosen on the graph or among the other tasks.
  let follow: string | undefined
  // The question he has pressed "Ответить" at, when a crew has several.
  let asked: string | undefined
  function sayCrew(): string | undefined {
    const id = selected
    if (id?.startsWith(STEPS)) return ownerOf(stepsIn(id)[0])
    if (id?.startsWith(ACCEPT) || id?.startsWith(TICKET)) return ownerOf(taskIn(id) ?? '')
    if (id?.startsWith(RESULT)) return ownerOf(id.slice(RESULT.length))
    return id && !id.startsWith(LINK) && !id.startsWith(AREA) ? crewOf(split(id)[0])?.id : undefined
  }
  const questionOf = (crewId: string) => {
    const questions = crewOf(crewId)?.inbox.filter(({ asks }) => asks === 'answer') ?? []
    return questions.find(({ id }) => id === asked) ?? questions[0]
  }
  function sayMemberId(): string | undefined {
    const [crewId, memberId] = split(selected)
    if (!crewId || memberId === undefined) return undefined
    return crewOf(crewId)?.members.some(member => member.id === memberId) ? memberId : undefined
  }
  function openGoal(id: string): void {
    choose(GOAL + id)
    if (!COARSE.matches && goalsOf(graph).find(goal => goal.id === id)?.asks) $('goal-fix')?.focus({ preventScroll: true })
  }
  // A question of the crew is answered in the field under the talk, not in an old panel field.
  function answerHere(taskId: string): void {
    const crewId = ownerOf(taskId)
    asked = taskId
    if (crewId) choose(crewId)
    sayBlock.focus()
  }
  function drawCourse(): void {
    if (!graph) return
    const goal = goalFor(graph, { selected, followed: follow })
    course.update(graph, { picked: follow, now: online ? Date.now() : graph.at, shown: seen.course, goal })
    goalCourse.update(graph, goal, seen.course)
    const mine = sayCrew(), other = course.crew(), about = selected?.startsWith(ACCEPT) ? taskIn(selected) : asked
    sayBlock.update(graph, { crew: mine ?? other, member: sayMemberId(), about, chosen: mine !== undefined || (other !== undefined && other === follow) })
    document.body.classList.toggle('about-crew', mine !== undefined)
    // The field and the talk over it are of one crew.
    const crew = crewOf(sayBlock.crew() ?? other)
    if (course.root() === undefined) talk.show(undefined)
    else talk.show(crew?.id === other ? course.root() : crew?.task?.id, crew?.name)
  }

  function openRow(root: string, row: TalkRow): void {
    const crew = crewOf(ownerOf(root)), link = ofCrews(row) && linkOf(graph!, crew?.id, row)
    if (link) return openWords([link], row.key)
    const about = (row.kind === 'asks' || row.kind === 'does' ? row.to : row.who) ?? row.who
    if (row.kind === 'pass' || row.kind === 'back' || ofCrews(row)) return choose(`${STEPS}${root}#${row.key}`)
    choose(crew?.members.some(({ id }) => id === about.id) ? `${crew.id}/${about.id}${about.helper === undefined ? '' : `#${about.helper}`}` : STEPS + root)
  }
  const openWords = (links: string[], key = '') => choose(`${LINK}${links.join()}${key && `#${key}`}`)
  function openPass(id: string, from: string, to: string): void {
    const { task, edges = [] } = crewOf(id) ?? {}, last = Math.max(...edges.filter(edge => edge.from === from && edge.to === to).map(({ last }) => last?.at ?? 0))
    if (task) choose(`${STEPS}${task.id}#p:${from}:${to}:${last}`)
  }

  // The graph does not repeat what it was told.
  function gather(ids: string[]): void {
    view.pick(picked = ids)
    if (!ids.length) outline(false)
    drawPicked()
  }
  const hushLoop = () => { if ($('toast').textContent === LOOP) $('toast').hidden = true }
  function outline(on: boolean): void {
    outlining = on
    view.outline(on)
    if (on) toast(LOOP)
    else hushLoop()
    $('outline').setAttribute('aria-pressed', String(on))
  }

  const crewOf = (id: string | undefined) => graph?.crews.find(crew => crew.id === id)
  // the team has a question, and only words from the owner help it
  const asks = (id: string) => graph?.attention.some(item => item.crew === id && item.action === 'say' && !partOf(item)) ?? false
  // Whose part a request is about, when it is not about the whole task.
  const partOf = ({ crew: id, task }: Graph['attention'][number]) => {
    const crew = crewOf(id), member = task !== undefined && task !== crew?.task?.id && crew?.members.find(member => member.task === task)
    return member ? `${id}/${member.id}` : undefined
  }
  const inboxed = (task: string | undefined) => graph?.crews.flatMap(crew => crew.inbox).find(item => item.id === task)
  const waits = (task: string | undefined) => { const item = inboxed(task); return item?.asks ? undefined : item }
  const ownerOf = (id: string) => graph?.crews.find(({ task, inbox, recent }) => task?.id === id || [...inbox, ...recent].some(item => item.id === id))?.id
  // What the crew is busy with; a finished work that waits for the owner is in its list.
  const open = (id: string) => { const job = crewOf(id)?.task; return job?.state === 'done' && waits(job.id) ? undefined : job }
  // Why nobody may work here, or why nobody may read what comes from Jira.
  const closedOf = (id: string) => crewOf(id)?.locked ?? graph?.sources?.find(({ crew, state }) => crew === id && state === 'locked')?.note
  const nameOf = (id: string) => crewOf(id)?.name ?? id
  const sourceOf = (id: string) => graph?.sources?.find(item => item.id === id)
  const aiOf = (id: string | undefined) => graph?.spare.ais.find(item => item.id === id)
  const agentName = (id: string) => graph?.resources.find(item => item.id === `agent:${id}`)?.name ?? id

  // ---------- acting ----------

  let toastTimer: ReturnType<typeof setTimeout>
  function toast(text: string, long = 5000): void {
    $('toast').textContent = text
    $('toast').hidden = false
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { $('toast').hidden = true }, long + text.length * 30)
  }

  async function attempt(run: () => Promise<any>, done?: string): Promise<boolean> {
    try {
      const answer = await run()
      const text = answer?.message ?? done
      if (text) toast(text, 1200)
      await load()
      return true
    } catch (error) {
      if (error instanceof Locked) lock()
      else toast(error instanceof TypeError ? tr('Нет связи, попробуйте чуть позже') : capital((error as Error).message))
      return false
    }
  }

  const task = (id: string, action: string, body?: object, done?: string) => attempt(() => api(`/api/tasks/${encodeURIComponent(id)}/${action}`, 'POST', body ?? {}), done)
  const connect = (from: string, to: string) => attempt(() => api('/api/links', 'POST', { from, to }), tr`Теперь «${nameOf(from)}» и «${nameOf(to)}» в курсе друг друга`)
  const cut = (ids: string[]) => attempt(async () => {
    for (const id of ids) await api(`/api/links/${encodeURIComponent(id)}`, 'DELETE')
  }, tr('Команды больше не связаны'))
  const heal = (key: string | undefined) => attempt(() => api('/api/heal', 'POST', { key }), tr('Пауза снята, пробуем снова'))

  // What the owner types, for as long as the page is open: a panel may close or change under his hands.
  const drafts = new Map<string, string>()
  const host: Host = {
    api, attempt, say: toast, choose: id => choose(id), drafts,
    common(field) { choose(SETTINGS); there(`set-${field}`, focusField) },
    works: (crew, role) => crewOf(crew)?.members.some(member => roleKey(member) === role && BUSY.includes(member.state)) ?? false,
  }

  // ---------- the menu ----------

  const crewPath = (id: string, rest = '') => `/api/crews/${encodeURIComponent(id)}${rest}`
  const focusField = (id: string) => { $(id)?.focus({ preventScroll: true }); $(id)?.scrollIntoView({ block: 'center' }) }
  // The settings are read by their panel itself, so what is in them is there a moment later.
  function there(id: string, then: (id: string) => void): void {
    if ($(id)) return then(id)
    const wait = new MutationObserver(() => { if ($(id)) { wait.disconnect(); then(id) } })
    wait.observe(panel, { childList: true, subtree: true })
    setTimeout(() => wait.disconnect(), 5000)
  }
  const unfold = (name: string) => there(`fold-${name}`, id => {
    const summary = $(id);
    (summary.parentElement as HTMLDetailsElement).open = true
    summary.focus({ preventScroll: true })
    summary.scrollIntoView({ block: 'start' })
  })

  const deeds: Deeds = {
    open: id => choose(id),
    task(ids) {
      choose(ids.length > 1 ? TASKS + ids.join(',') : ids[0])
      const fold = panel.querySelector<HTMLDetailsElement>('.new-task')
      if (fold) fold.open = true
      $('task-text')?.focus({ preventScroll: true })
      $('task-text')?.scrollIntoView({ block: fold ? 'start' : 'nearest' })
    },
    goal(crews) {
      choose(`${GOAL}+${crews.join(',')}`)
      if (!COARSE.matches) $('goal-text')?.focus({ preventScroll: true })
    },
    say(id) { choose(id); sayBlock.focus() },
    result: id => choose(RESULT + id),
    accept(id) {
      const asks = inboxed(id)?.asks
      if (asks === 'answer') return answerHere(id)
      choose((asks ? TICKET : ACCEPT) + id)
    },
    duty: (crew, role) => role ? ask(crew, undefined, role) : choose(`${crew}/${NEW_SOURCE}`),
    look,
    pause: pauseSource,
    drop: id => attempt(() => api(sourcePath(id), 'DELETE'), DROPPED),
    hands,
    role(id) { choose(id); unfold('role') },
    newRole(id) {
      if (selected !== id) choose(id)
      unfold('roles')
      unfold('role-new')
      // On a phone the keyboard would cover the examples.
      there('new-role-title', id => { if (!COARSE.matches) $(id).focus({ preventScroll: true }) })
    },
    dropRole: (id, role) => attempt(() => api(crewPath(id), 'PATCH', { roles: { [role]: null } }), tr`${titleOf(id, role)}: больше не в команде`),
    stop: ids => attempt(async () => { for (const id of ids) await api(`/api/tasks/${encodeURIComponent(id)}/stop`, 'POST', {}) }, tr('Работа остановлена')),
    resume: id => task(id, 'resume'),
    undo: id => task(id, 'undo', undefined, tr('Файлы возвращены, кроме .env и ключей')),
    ban: (ai, crew) => attempt(() => api(crew === undefined ? '/api/exclude' : crewPath(crew, '/exclude'), 'PUT', { add: [ai] }), tr('Больше не используется. Вернуть можно в строке «Запрещено» сверху')),
    crewSettings(id) { choose(id); unfold('work') },
    show: id => attempt(() => api(crewPath(id, '/show'), 'POST', {})),
    remove: id => attempt(async () => { const { duties } = await api(crewPath(id), 'DELETE'); if (selected?.split('/')[0] === id) choose(undefined); return { message: tr`Команды «${nameOf(id)}» больше нет на графе. Файлы проекта на месте${duties?.length ? tr`, постоянные дела удалены: ${duties.join(', ')}` : ''}` } }),
    link: pairs => attempt(async () => {
      const answers = []
      for (const [from, to] of pairs) answers.push(await api('/api/links', 'POST', { from, to }))
      return pairs.length > 1 ? { message: [tr('Теперь они в курсе друг друга.'), ...new Set(answers.flatMap(({ bans = [] }) => bans))].join(' ') } : answers[0]
    }),
    ways: (links, way) => attempt(async () => {
      const [{ from, to, note }] = links as [Graph['links'][number]]
      if (way === 'both') return api('/api/links', 'POST', { from, to, note })
      // The new one first: a break between the two must not leave them parted.
      const answer = await api('/api/links', 'POST', { from: way[0], to: way[1], note, both: false })
      for (const link of links) if (link.from !== way[0]) await api(`/api/links/${encodeURIComponent(link.id)}`, 'DELETE')
      return answer
    }),
    unlink: ids => cut(ids),
    note: ids => noteForm(ids),
    talk: (ids, on) => attempt(async () => { for (const id of ids) await api(`/api/links/${encodeURIComponent(id)}`, 'PATCH', { talk: on }) }, on ? tr('Снова разговаривают') : tr('Больше не разговаривают: только итоги, перед планом')),
    words(ids) { opener = document.activeElement as HTMLElement; openWords(ids); panel.focus({ preventScroll: true }) },
    tell(ids) { choose(TELL + ids.join()); begin() },
    newArea(ids) { choose(`${AREA}+${ids.join(',')}`); begin() },
    area(id) { choose(AREA + id); begin() },
    fillArea: (id, crews) => attempt(() => api(`/api/areas/${encodeURIComponent(id)}`, crews.length ? 'PATCH' : 'DELETE', crews.length ? { crews } : undefined)),
    removeArea: id => attempt(() => api(`/api/areas/${encodeURIComponent(id)}`, 'DELETE'), tr('Обводки больше нет')),
    project,
    assign,
    probe(id) { toast(tr('Спрашиваю, это несколько секунд'), 20_000); void attempt(() => api('/api/probe', 'POST', { ai: id })) },
    heal,
    outline: () => outline(true),
    unpick: () => gather([]),
    fit: () => view.fit(),
    rearrange: crew => attempt(async () => {
      await api(`/api/places${crew === undefined ? '' : `/${encodeURIComponent(crew)}`}`, 'DELETE')
      placing = undefined
      version++
      view.rearrange(crew)
    }, tr('Расставлено заново')),
    grid(kind) { kept.set(GRID, grid = kind); view.grid(kind) },
    spare() {
      spare = !spare
      kept.set(SPARE, spare ? 'yes' : 'no')
      if (!spare && selected?.startsWith('resource:')) choose(undefined)
      view.spare(spare)
    },
    parts: () => seen,
    part(name) {
      seen[name] = !seen[name]
      kept.set(SHOW, JSON.stringify(seen))
      showParts()
    },
    legend: () => choose(LEGEND),
    settings: () => choose(SETTINGS),
  }
  function showParts(): void {
    view.shown(seen)
    talk.hide(!seen.talk)
    document.body.classList.toggle('calm', !seen.motion)
    drawCourse()
    margins()
  }

  const sourcePath = (id: string) => `/api/sources/${encodeURIComponent(id)}`
  function look(id: string): Promise<unknown> { return attempt(async () => ({ message: (await api(`${sourcePath(id)}/check`, 'POST', {})).message })) }
  function pauseSource(id: string, enabled: boolean): Promise<unknown> { return attempt(async () => { await api(sourcePath(id), 'PATCH', { enabled }) }, enabled ? tr('Пауза снята') : tr('На паузе. Взятая задача доделается')) }

  function showMenu(target: MenuTarget, at: Spot): void {
    const found = graph && itemsFor(target, graph, grid, deeds, spare)
    if (found) openMenu(found.title, found.groups, at, () => goneFrom(target, graph!))
  }

  // On a phone a field in focus brings the keyboard over everything.
  const begin = () => { if (!COARSE.matches) panel.querySelector<HTMLElement>('input, textarea')?.focus({ preventScroll: true }) }

  // Where it was opened from decides who works and where the crew will stand.
  function project(at: Spot | undefined, ais: string[]): void {
    plan.at = at
    plan.only = ais
    choose(NEW)
    begin()
  }

  // Who may do this part. While it runs the work goes over at once, otherwise the AI is pinned to the role.
  async function hands(crewId: string, id: string): Promise<Item[][]> {
    const crew = crewOf(crewId), member = crew?.members.find(member => member.id === id)
    if (!crew || !member) throw new Error(goneFrom({ kind: 'member', ids: [`${crewId}/${id}`] }, graph!))
    const role = roleKey(member)
    const now = isLive(crew) && ['working', 'waiting', 'you'].includes(member.state)
    const [{ offers }, settings] = await Promise.all([api(`/api/ais?crew=${encodeURIComponent(crewId)}`), api(`/api/settings?crew=${encodeURIComponent(crewId)}`)]) as [Ais, Settings]
    const { agents } = settings, few = unpinned(settings, role)
    // An agent whose model is not known has no price, but it may be put here all the same.
    const all: Ais['offers'] = [...offers, ...agents.filter(({ id, why }) => !why && !offers.some(({ ai }) => ai === id)).map(({ id, name }) => ({ ai: id, name, now: '' }))]
    const rows = all.filter(({ ai }) => !member.by || ai !== plainAi(member.by)).sort((a, b) => Number(Boolean(a.now)) - Number(Boolean(b.now)))
    if (!rows.length) return [[{ text: tr('Больше некому'), off: tr('Остальные ИИ запрещены или выключены') }]]
    return [
      ...ownQueue(settings, role) && !onlyFew(settings, role) ? [[{ text: tr('Снять закрепление'), hint: few ? tr`Снова только ${few.map(id => agents.find(agent => agent.id === id)?.name ?? id).join(', ')}` : tr('RunMarshal снова подберёт сам'),
        run: () => attempt(() => api(crewPath(crewId), 'PATCH', { roles: { [role]: { agents: few } } }), few ? tr('Закрепление снято') : tr('RunMarshal снова подбирает сам')) }]] : [],
      rows.map(({ ai, name, now: rests, ...price }): Item => ({
        text: name, hint: rests ? tr`Отдыхает, вернётся ${rests}` : capital(about(price)) || undefined,
        ...(now && rests && { off: tr`Отдыхает, вернётся ${rests}` }),
        run: () => now ? task(member.task ?? crew.task!.id, 'switch', { agent: ai }, tr`Работу берёт ${name}`) : assign(ai, crewId, [role]),
      })),
    ]
  }

  const titleOf = (crew: string, role: string) => ROLES[role] ?? crewOf(crew)?.members.find(({ own }) => own === role)?.title ?? role
  function assign(id: string, crew: string, roles: string[]): void {
    const ai = plainAi(id), name = graph?.spare.ais.find(({ id }) => plainAi(id) === ai)?.name ?? ai
    void attempt(async () => {
      const settings = await api(`/api/settings?crew=${encodeURIComponent(crew)}`) as Settings
      await api(crewPath(crew), 'PATCH', { roles: Object.fromEntries(roles.map(role => [role, { agents: pinned(settings, role, ai) }])) })
    }, tr`${roles.length > 1 ? tr('Всю работу') : capital(titleOf(crew, roles[0]!))} в команде «${nameOf(crew)}» теперь ${roles.length > 1 ? tr('делает ') : ''}${name}. Если этот ИИ занят, работу возьмёт следующий`)
  }

  // Dropped on a person, the AI takes that part. Dropped on a crew, it is asked which one.
  function assignTo(ai: string, to: string): void {
    const [crewId, memberId] = split(to), crew = crewOf(crewId)
    if (!crew) return
    if (crew.locked) return void toast(tr('Проект закрыт. Сначала отметьте, кому можно отдавать код'))
    const member = crew.members.find(({ id }) => id === memberId)
    if (!member || member.role === 'check') {
      const box = root.querySelector(`[data-id="${CSS.escape(to)}"]`)?.getBoundingClientRect()
      return openMenu(tr`${aiOf(ai)?.name ?? ai} в «${crew.name}»`, rolesFor(ai, crew.id, deeds, ownRoles(crew)), box ? { x: box.right, y: box.top } : { x: innerWidth / 2, y: innerHeight / 2 }, () => goneFrom({ kind: 'crew', ids: [crew.id] }, graph!))
    }
    if (isLive(crew) && ['working', 'waiting', 'you'].includes(member.state)) void task(member.task ?? crew.task!.id, 'switch', { agent: plainAi(ai) }, tr`Работу берёт ${aiOf(ai)?.name ?? ai}`)
    else assign(ai, crew.id, [roleKey(member)])
  }

  function drawPicked(): void {
    const box = $('picked')
    const crews = crewsIn(picked).length, ais = aisIn(picked).length
    box.hidden = !crews && !ais
    if (box.hidden) return
    const found = graph && itemsFor({ kind: 'many', ids: picked, world: { x: 0, y: 0 } }, graph, grid, deeds)
    const all = found?.groups.flat() ?? [], quick = all.filter(({ quick }) => quick)
    const more = button(tr('Ещё'), '', () => { const { left, top } = more.getBoundingClientRect(); showMenu({ kind: 'many', ids: picked, world: { x: 0, y: 0 } }, { x: left, y: top }) })
    const away = button('×', 'away', () => gather([]))
    away.setAttribute('aria-label', tr('Снять выделение'))
    const quickNodes = quick.flatMap(({ text, run, off }, index) => {
      const node = button(text, index ? 'next' : 'main', () => run?.())
      if (!off) return [node]
      node.disabled = true
      node.setAttribute('aria-disabled', 'true')
      return [node, el('span', 'goal-why', off)]
    })
    box.replaceChildren(el('span', '', crews === 1 && !ais ? found!.title : pickedText(picked)), ...quickNodes,
      // letting go of the set is the cross itself
      ...all.length > quick.length + 1 ? [more] : [], away)
  }

  // ---------- panel ----------

  // Whose work, not ready yet, holds him.
  const heldBy = ({ members }: GraphCrew, { state, after = [] }: GraphMember) => state !== 'next' ? [] : after.flatMap(id => members.filter(member => member.id === id).map(({ id, title }) => [id, title] as const))
  const waitLine = (crew: GraphCrew, member: GraphMember) => {
    const held = heldBy(crew, member)
    return held.length ? tr`Ждёт: ${held.map(([, title]) => title).join(', ')}` : member.state === 'next' && member.doing ? capital(member.doing) : undefined
  }

  function choose(id: string | undefined): void {
    if (id && !$('desk').hidden) showDesk(false)
    selected = id
    refresh = undefined
    panel.replaceChildren()
    const [crewId, inside] = split(id), [memberId, helper] = inside === undefined ? [] : helperOf(inside) ?? [inside]
    const crew = crewOf(crewId), ai = graph?.spare.ais.find(item => `resource:${item.id}` === id)
    const source = memberId?.startsWith(SOURCE) ? memberId.slice(SOURCE.length) : undefined
    if (crew && memberId && !isNew(memberId) && !(source === undefined ? crew.members.some(member => member.id === memberId) : sourceOf(source)?.crew === crew.id)) return choose(crew.id)
    if (crew && isNew(memberId)) refresh = newSourcePanel(crew.id, memberId!.slice(NEW_SOURCE.length + 1) as RoleId || undefined)
    else if (crew && source !== undefined) refresh = sourcePanel(crew.id, source)
    else if (crew && memberId) refresh = memberPanel(crew.id, memberId, helper)
    else if (crew) refresh = crewPanel(crew.id)
    else if (ai) refresh = aiPanel(ai.id)
    else if (id?.startsWith(SESSION) && sessions.some(row => row.id === id.slice(SESSION.length))) refresh = sessionPanel(id.slice(SESSION.length))
    else if (id === ASIDE) refresh = asidePanel()
    else if (id === SETTINGS) refresh = settingsPanel()
    else if (id?.startsWith(ACCEPT) && waits(taskIn(id))) refresh = acceptPanel(taskIn(id)!)
    else if (id?.startsWith(TICKET) && inboxed(taskIn(id))?.asks) refresh = ticketPanel(taskIn(id)!)
    else if (id?.startsWith(RESULT)) refresh = resultPanel(id.slice(RESULT.length))
    else if (id?.startsWith(TASKS)) refresh = tasksPanel(id.slice(TASKS.length).split(','))
    else if (id?.startsWith(AREA)) refresh = areaPanel(id.slice(AREA.length))
    else if (id?.startsWith(LINK) && linksOf(graph, linksIn(id)[0]).length) refresh = wordsPanel(...linksIn(id))
    else if (id?.startsWith(TELL)) panel.append(sayToAll(host, graph!, id.slice(TELL.length).split(','))), refresh = () => {}
    else if (id?.startsWith(`${GOAL}+`)) {
      const form = goalForm(host, id.slice(GOAL.length + 1).split(',').filter(Boolean), async created => {
        await load()
        gather([])
        choose(GOAL + created)
      })
      panel.append(form.node)
      refresh = next => form.refresh(next)
    }
    else if (id?.startsWith(GOAL)) {
      const found = goalPanel(host, id.slice(GOAL.length), { reload: () => load(), onCrew: choose })
      goalShown = found
      panel.append(found.node)
      refresh = next => found.refresh(next)
    }
    else if (id === NEW) refresh = newPanel()
    else if (id === LEGEND) panel.append(legend()), refresh = () => {}
    else if (id?.startsWith(STEPS) && graph?.crews.some(({ task }) => task?.id === stepsIn(id)[0] && task.course)) refresh = stepsPanel(...stepsIn(id))
    if (!refresh) selected = undefined
    panel.hidden = !refresh
    document.body.classList.toggle('with-panel', Boolean(refresh))
    document.body.classList.toggle('reviewing', Boolean(selected?.startsWith(ACCEPT) || goalsOf(graph).some(goal => selected === GOAL + goal.id && goal.accept?.ready)))
    document.body.classList.toggle('deciding', [NEW, TASKS, AREA, TELL, GOAL].some(kind => selected?.startsWith(kind)))
    if (graph) refresh?.(graph)
    if (refresh) panel.prepend(bar())
    panel.scrollTop = 0
    panel.querySelector('.lit')?.scrollIntoView({ block: 'nearest' })
    const about = selected?.startsWith(STEPS) ? ownerOf(stepsIn(selected)[0]) : crewOf(split(selected)[0])?.id
    if (about) follow = about
    drawCourse()
    margins()
    const [kind, what] = /^(\w+:)(.*)$/.exec(selected ?? '')?.slice(1) ?? []
    view.mark(selected === NEW ? plan.at : undefined)
    view.select(isNew(memberId) ? crewId : kind === STEPS ? doerOf(...stepsIn(selected!)) : kind === ACCEPT || kind === TICKET || kind === RESULT ? ownerOf(what!) : kind === 'resource:' || !kind ? selected : undefined)
  }

  const stepsIn = (id: string): [root: string, mark?: string] => {
    const [root, mark] = helperOf(id.slice(STEPS.length)) ?? [id.slice(STEPS.length)]
    return mark === undefined ? [root] : [root, mark]
  }
  const linksIn = (id: string): [links: string[], key?: string] => {
    const [links, key] = helperOf(id.slice(LINK.length)) ?? [id.slice(LINK.length)]
    return [links.split(','), key]
  }
  // Whose circle a stop belongs to, or the crew.
  function doerOf(root: string, mark?: string): string | undefined {
    const crew = crewOf(ownerOf(root)), member = crew?.task?.course?.stops.find(({ id }) => id === mark)?.member
    return crew && [crew.id, member].filter(Boolean).join('/')
  }

  // Rebuilds a part of the panel only when its data has changed: a text being typed and the focus stay.
  function part(name: string, make: (graph: Graph) => { key: unknown, build: () => Child[] }): (graph: Graph) => void {
    const node = el('section', name)
    panel.append(node)
    let was = ''
    return update
    function update(next: Graph): void {
      const { key, build } = make(next)
      const now = JSON.stringify(key) ?? ''
      if (now === was) return
      // A button replaced under a finger loses its press.
      if (node.querySelector(':is(button, summary):active')) return void setTimeout(() => { if (node.isConnected && graph) update(graph) }, 150)
      was = now
      const held = node.contains(document.activeElement) && document.activeElement!.id
      node.replaceChildren(...build().filter(Boolean) as Node[])
      node.hidden = !node.childNodes.length
      if (held) $(held)?.focus()
    }
  }

  // The settings are not in the graph: this part reads them itself.
  const reading = ({ node, refresh }: Section) => {
    panel.append(node)
    return refresh
  }

  function close(): void {
    choose(undefined)
    opener?.focus()
  }

  // Stays at the top of a long panel and says there whose settings these are.
  const bar = () => {
    const node = button('×', 'close', close)
    node.setAttribute('aria-label', tr('Закрыть'))
    return el('div', 'bar', el('span', ''), node)
  }
  panel.onscroll = () => {
    const title = panel.querySelector('h2'), bar = panel.querySelector('.bar')!
    if (!title) return
    const away = title.getBoundingClientRect().bottom < bar.getBoundingClientRect().bottom - 12
    if (bar.classList.toggle('over', away)) bar.firstChild!.textContent = [title.textContent, panel.querySelector('button.up')?.textContent].filter(Boolean).join(', ')
  }

  const dot = (state: NodeState) => {
    const node = el('i', 'dot')
    node.dataset.state = state
    return node
  }

  const chip = (state: NodeState, text: string) => {
    const node = el('p', 'chip', dot(state), text)
    node.dataset.state = state
    return node
  }

  const block = (title: string, ...children: Child[]) => [el('h3', '', title), ...children]

  let lastRole: { key: string, section: Section } | undefined
  function roleOf(crew: string, role: string): Section {
    const key = `${crew}/${role}`
    if (lastRole?.key !== key) lastRole = { key, section: roleSettings(host, crew, role, () => !crewOf(crew)?.members.some(member => roleKey(member) === role && member.state !== 'idle')) }
    return lastRole.section
  }

  function memberPanel(crewId: string, id: string, helper?: string): (graph: Graph) => void {
    const find = (): [GraphCrew, GraphMember] | undefined => {
      const crew = crewOf(crewId), member = crew?.members.find(other => other.id === id && other.role !== 'check')
      return crew && member && [crew, member]
    }
    const role = roleKey(find()![1]), own = find()![1].own !== undefined
    let deeds: Deed[] | undefined, whole = false
    let asked = ''
    const opened = new Set(helper === undefined ? [] : [helper])
    // An old daemon tells nothing of the live work, and then nothing is said about it.
    const live = () => find()![0].task?.course !== undefined
    let went: (graph: Graph) => void
    const parts = [
      part('intro', () => {
        const [crew, member] = find()!
        const line = stateLine(member, Date.now())
        return { key: [crew.name, member.title, member.state, line, crew.locked], build: () => [el('h2', '', member.title), button(crew.name, 'up', () => choose(crew.id)), chip(member.state, line),
          !own && !crew.locked && role !== 'check' && button(tr('Написать агенту'), 'main', () => ask(crew.id, undefined, role as RoleId))] }
      }),
      part('speech', () => {
        const [, member] = find()!
        const { state, voice, doing, result } = member
        return { key: [state, voice?.kind, voice?.text, doing, result, live()], build: () => wordsBlock(member, live()) }
      }),
      part('', () => {
        const [crew, member] = find()!, held = heldBy(crew, member)
        return { key: [held, member.state === 'next' && member.doing], build: () => held.length
          ? [el('p', 'held', tr('Ждёт: '), ...held.flatMap(([id, title], i) => [i > 0 && ', ', button(title, 'up', () => choose(`${crewId}/${id}`))]))]
          : member.state === 'next' && member.doing ? [el('p', '', capital(member.doing))] : [] }
      }),
      part('', next => {
        const [crew, member] = find()!, { state, task: step } = member, apart = isApart(next, crew, member)
        const needed = next.attention.some(item => item.crew === crewId && item.task === step && item.action === 'say')
        return { key: [apart, needed, state, step], build: () => apart && !needed && (state === 'failed' || state === 'waiting')
          ? [el('div', 'actions', act(state === 'failed' ? tr('Продолжить') : tr('Попробовать сейчас'), 'main', () => task(step!, 'resume')))] : [] }
      }),
      part('tokens', () => {
        const [, member] = find()!
        const { spent, helpers, state } = member
        return { key: [spent, helpers?.map(({ spent }) => spent), state], build: () => live() || spent ? spentBlock(member) : [] }
      }),
      part('', () => {
        const [, member] = find()!
        return { key: [member.helpers, member.helped], build: () => helpersBlock(member, opened, Date.now()) }
      }),
      went = part('', () => ({ key: [deeds, whole], build: () => {
        if (!deeds?.length) return []
        const list = deeds.slice(0, whole ? 40 : 6).map(deed => el('li', '', el('time', '', moment(deed.at, Date.now())), el('span', '', deed.text, deed.count > 1 && el('b', '', String(deed.count)))))
        const more = !whole && deeds.length > 6 && button(tr('Показать раньше'), 'small-button', () => { whole = true; if (graph) went(graph) })
        return block(tr('Как шла работа'), el('ol', 'timeline', ...list), more)
      } })),
      part('', () => {
        const { skills = [] } = find()![1]
        return { key: skills, build: () => skills.length ? block(tr('Умения'), el('p', '', skills.join(', ')), button(tr('Изменить'), 'small-button', () => unfold('role'))) : [] }
      }),
      part('', ({ ratedAt }) => {
        const [, member] = find()!
        const { duty, agent, model } = member
        const ai = aiOf(member.by)
        const about = [model && agent && tr`агент ${agent}`, ai?.service && tr`сервис ${ai.service}`, ai?.short].filter(Boolean).join(', ')
        return { key: [duty, agent, model, about, member.pick, member.cost, ratedAt], build: () => [
          ...block(tr('За что отвечает'), el('p', '', duty)),
          ...agent ? block(tr('Какой ИИ'), el('p', '', model ?? agent), about && el('p', 'small', capital(about))) : [],
          ...because(member, ratedAt),
        ] }
      }),
      part('', next => {
        const [crew, member] = find()!
        const live = crew.task && !OVER.includes(crew.task.state) && ['working', 'waiting', 'you'].includes(member.state)
        const agents = live ? next.resources.filter(item => crew.agents.includes(item.id) && item.state !== 'off') : []
        return { key: [member.task ?? crew.task?.id, agents.map(item => [item.id, item.short]), member.agent], build: () => agents.length ? [handOver(member.task ?? crew.task!.id, agents, member.agent)] : [] }
      }),
      // A standing work hangs on one of the three.
      !own && part('', next => {
        const items = (next.sources ?? []).filter(({ crew, who }) => crew === crewId && who === role)
        return { key: items, build: () => block(tr('Постоянное дело'), ...dutyList(items, {
          open: id => choose(`${crewId}/${SOURCE}${id}`), add: () => choose(`${crewId}/${NEW_SOURCE}:${role}`),
          check: look, enable: pauseSource,
        })) }
      }),
      reading(roleOf(crewId, role)),
    ].filter(update => update !== false)
    const here = () => (helperOf(selected ?? '')?.[0] ?? selected) === `${crewId}/${id}`
    async function read(taskId: string, key: string): Promise<void> {
      try {
        const answer = await api(`/api/tasks/${encodeURIComponent(taskId)}`)
        if (key !== asked || !here()) return
        deeds = timeline(answer.journal ?? [], answer.legs ?? [], agentName)
        if (graph && find()) went(graph)
      } catch { /* the panel is useful without it, the next change asks again */ }
    }
    return next => {
      const found = find()
      if (!found) {
        // The plan has given the role other hands. What is set here belongs to the role, so the panel goes on with them.
        const next = crewOf(crewId)?.members.find(member => roleKey(member) === role)
        const held = panel.contains(document.activeElement) ? document.activeElement as HTMLElement : null, top = panel.scrollTop
        choose(next ? `${crewId}/${next.id}` : crewOf(crewId) ? crewId : undefined)
        if (next) panel.scrollTop = top
        if (held?.isConnected) focusOn(held)
        return
      }
      for (const update of parts) update(next)
      const { task, signalAt, state } = found[1]
      const key = `${task} ${signalAt} ${state}`
      if (task && key !== asked) void read(task, asked = key)
    }
  }

  function handOver(taskId: string, agents: Resource[], current?: string): HTMLElement {
    const list = el('div', 'choice', ...agents.filter(item => item.name !== current).map(item =>
      act(item.short ? `${item.name}, ${item.short}` : item.name, 'pick', () => task(taskId, 'switch', { agent: item.id.slice('agent:'.length) }, tr`Работу берёт ${item.name}`))))
    return el('details', '', el('summary', '', tr('Передать другому агенту')), list)
  }

  // The graph does not carry the services, so they are read when the owner wants to see them.
  function permit(id: string, closed: string | undefined): HTMLElement {
    const path = `/api/crews/${encodeURIComponent(id)}/permit`
    const node = el('details', '', el('summary', '', closed ? tr('Проект закрыт') : tr('Кому можно отдавать код')))
    node.ontoggle = () => {
      if (node.open && node.childElementCount === 1) void attempt(async () => { node.append(permitScreen(await api(path), answer => attempt(() => api(path, 'POST', answer)), closed)) })
    }
    node.open = closed !== undefined
    return node
  }

  function crewPanel(id: string): (graph: Graph) => void {
    const parts = [
      part('intro', () => {
        const crew = crewOf(id)!
        const [state, word] = crew.task?.unproven ? ['waiting', tr('Проверьте результат')] as const : [crew.state, crewLine(crew, Date.now())] as const
        return { key: [crew.name, crew.project, crew.duty, state, word], build: () => [
          el('h2', '', crew.name), crew.project !== crew.name && el('p', 'up', tr`Папка ${crew.project}`), chip(state, word), crew.duty && el('p', 'duty', crew.duty),
        ] }
      }),
      part('', () => {
        const { nobody } = crewOf(id)!, locked = closedOf(id)
        return { key: [locked, nobody], build: () => locked ? [permit(id, locked)] : nobody ? [el('p', '', tr('Работать некому: все ИИ запрещены или выключены.')),
          el('div', 'actions', button(tr('Снять запрет'), 'main', () => panel.querySelector('.bans')!.scrollIntoView({ block: 'center' })))] : [] }
      }),
      part('goal-links', next => {
        const items = goalsOf(next).filter(goal => goal.one === undefined ? activeGoal(goal) && goal.crews.includes(id)
          // One crew was enough: said while its ordinary task is in the panel.
          : goal.one === id && goal.parts[0]?.task === crewOf(id)?.task?.id)
        return { key: items.map(goal => [goal.id, goal.text, goal.line, goalPress(goal)]), build: () => items.length ? block(tr('Общее дело'), el('ul', 'rows', ...items.map(goal => {
          const open = button(goalPress(goal), 'small-button', () => {
            choose(GOAL + goal.id)
            if (!COARSE.matches) $('goal-fix')?.focus({ preventScroll: true })
          })
          open.setAttribute('aria-label', tr`${goalPress(goal)}. Общее дело: ${goal.text}`)
          return el('li', '', el('span', '', el('b', '', goal.text), el('span', 'small', goal.line)), open)
        }))) : [] }
      }),
      part('', () => {
        // One that has stopped is the job below, with its question.
        const { inbox, task } = crewOf(id)!, items = inbox.filter(item => item.state === 'done' || item.id !== task?.id)
        return { key: items, build: () => items.length ? block(tr('Ждёт вас'), el('ul', 'people', ...items.map(item => {
          const row = button('', 'person', () => item.asks === 'answer' ? answerHere(item.id) : choose((item.asks ? TICKET : ACCEPT) + item.id))
          row.append(dot('you'), el('span', '', el('b', '', item.title), el('span', '', item.asks === 'start' ? tr('Решите, брать ли') : item.asks ? item.note ?? tr('Ждёт ответа') : item.report?.[1] ?? item.note ?? tr('Посмотреть, что сделано'))))
          return el('li', '', row)
        }))) : [] }
      }),
      part('job', () => {
        const { queued } = crewOf(id)!, job = open(id), question = job !== undefined && questionOf(id)?.id === job.id
        return { key: [job, queued, asks(id), waits(job?.id), question], build: () => job ? [
          ...block(tr('Задача'), el('p', 'job-title', job.title), !question && el('p', 'long', job.note ?? job.step), came(job) && el('p', 'small', came(job)), queued > 0 && el('p', 'small', tr`В очереди ещё ${queued}`)), !job.undone && jobActions(job, asks(id))] : [] }
      }),
      reading(questionCard(host, () => questionOf(id), () => crewOf(id)?.task?.id)),
      reading(criteria({ api }, () => open(id))),
      newTask(id),
      reading(queue(host, id, () => ({ queued: crewOf(id)!.queued, task: crewOf(id)!.task?.id }), task => choose(RESULT + task))),
      part('', () => {
        const crew = crewOf(id)!, { members } = crew
        const check = members.find(member => member.role === 'check')
        const about = check && checkLine(check)
        const more = button(tr('Добавить роль'), 'quiet', () => deeds.newRole(id))
        more.id = 'add-role'
        const lines = members.filter(member => member !== check).map(member => [member.id, member.title, member.state, doingLine(member) ?? waitLine(crew, member) ?? member.duty] as const)
        return { key: [lines, about], build: () => block(tr('Кто за что отвечает'), el('ul', 'people', ...lines.map(([memberId, title, state, text]) => {
          const row = button('', 'person', () => choose(`${id}/${memberId}`))
          row.append(dot(state), el('span', '', el('b', '', title), el('span', '', text)))
          return el('li', '', row)
        })), about && el('p', 'small', about), el('div', 'actions', more)) }
      }),
      part('', next => {
        const items = (next.sources ?? []).filter(({ crew }) => crew === id).map(({ id, name, words, state, note }) => ({ id, name, state, words: note ?? words }))
        return { key: items, build: () => {
          const add = button(tr('Добавить'), 'quiet', () => choose(`${id}/${NEW_SOURCE}`))
          add.id = 'add-source'
          return block(tr('Откуда берутся задачи'), items.length ? el('ul', 'people', ...items.map(item => {
            const row = button('', 'person', () => choose(`${id}/${SOURCE}${item.id}`))
            row.append(dot(SOURCE_DOTS[item.state]), el('span', '', el('b', '', item.name), el('span', '', capital(item.words))))
            return el('li', '', row)
          })) : el('p', '', tr('Пока только от вас. Можно добавить расписание, например каждое утро проверять зависимости, или брать задачи из Jira.')), el('div', 'actions', add))
        } }
      }),
      reading(crewSettings(host, id)),
      reading(knowsBlock(host, id)),
      part('', next => {
        const pairs = next.crews.filter(other => other.id !== id).map(other => ({
          id: other.id, name: other.name,
          links: next.links.filter(link => (link.from === id && link.to === other.id) || (link.from === other.id && link.to === id)),
        }))
        const linked = pairs.filter(({ links }) => links.length), free = pairs.filter(({ links }) => links.length < 2)
        return { key: pairs, build: () => pairs.length ? block(tr('Связи с командами'),
          linked.length > 0 && el('ul', 'rows', ...linked.map(({ name, links }) => {
            const last = Math.max(0, ...links.map(link => link.at ?? 0))
            const words = links.length > 1 ? tr`В курсе друг друга: «${name}»` : links[0]!.from === id ? tr`«${name}» знает о делах этой команды` : tr`Эта команда знает о делах «${name}»`
            return el('li', '', el('span', '', words, ...links.map(link => link.note).filter(Boolean).slice(0, 1).map(note => el('span', 'small', note!)), last > 0 && el('span', 'small', tr`Делились итогами: ${moment(last, Date.now())}`)),
              act(tr('Разорвать'), 'small-button', () => cut(links.map(link => link.id))))
          })),
          free.length > 0 && el('details', '', el('summary', '', tr('Связать с командой')),
            el('div', 'choice', ...free.map(other => act(other.name, 'pick', () => connect(id, other.id))))),
        ) : [] }
      }),
      part('bans', () => {
        const { exclude } = crewOf(id)!
        return { key: exclude, build: () => bans(id, exclude) }
      }),
      part('', () => {
        const { recent } = crewOf(id)!
        const show = (task: string) => choose(RESULT + task)
        return { key: recent, build: () => recent.length ? block(tr('Недавно'), el('ul', 'recent', ...recent.map(item => taskRow(item, show, item.accepted === 'folder' && undo(item.id, 'small-button'), item.retake && retake(item.retake)))), allTasks(host, id, show)) : [] }
      }),
      part('', () => {
        const locked = closedOf(id)
        return { key: locked ?? null, build: () => locked ? [] : [permit(id, undefined)] }
      }),
    ]
    return next => {
      if (!crewOf(id)) return choose(undefined)
      for (const update of parts) update(next)
    }
  }

  // The text may be another one by now, so it is asked for anew. Without a description he has to say what to do.
  const retake = ({ source, ticket }: NonNullable<GraphCrew['recent'][number]['retake']>) => act(tr('Всё-таки взять'), 'small-button', async () => {
    let shown: string | undefined
    await attempt(async () => {
      const { check, message } = await api(`/api/sources/${encodeURIComponent(source)}/check`, 'POST', { ticket })
      if (check.why || !check.task) throw new Error(message)
      if (!check.task.asks) return { message }
      shown = check.task.id
      await api(`/api/tasks/${encodeURIComponent(shown!)}/resume`, 'POST', {})
      shown = undefined
      return { message: tr('Взял. Команда начинает с плана') }
    })
    if (shown) await load().then(() => choose(TICKET + shown), () => {})
  })

  // Nobody has asked for it just now, so the owner sees from where it is and what it has cost.
  const came = ({ source, cost, id }: NonNullable<GraphCrew['task']>): string => {
    const plan = graph?.crews.find(({ task }) => task?.id === id)?.members.some(({ pick }) => pick?.plan)
    return [source !== undefined && tr`Пришла сама: «${source}».`, cost ? `${capital(spentText(cost))}.` : source !== undefined && plan && tr('Денег не потратила, работает по подписке.')].filter(Boolean).join(' ')
  }

  function sourcePanel(crewId: string, id: string): (graph: Graph) => void {
    const parts = [
      part('intro', () => {
        const { name, state, words, who } = sourceOf(id)!
        return { key: [name, state, words, who, nameOf(crewId)], build: () => [el('h2', '', name), button(nameOf(crewId), 'up', () => choose(crewId)), el('p', 'duty', tr`Постоянное дело: ${WHO[who]}`), chip(SOURCE_DOTS[state], capital(words))] }
      }),
      reading(sourceSettings(host, id, () => graph!.crews.map(({ id, name }) => ({ id, name })), () => sourceOf(id))),
    ]
    return next => {
      const now = sourceOf(id)
      // Removed, or given to another crew by somebody else.
      if (now?.crew !== crewId) return choose(now ? `${now.crew}/${SOURCE}${id}` : crewId)
      for (const update of parts) update(next)
    }
  }

  function newSourcePanel(crewId: string, who?: RoleId): (graph: Graph) => void {
    const update = part('intro', () => ({ key: nameOf(crewId), build: () => [el('h2', '', who ? tr('Настроить расписание вручную') : tr('Откуда брать задачи')), button(nameOf(crewId), 'up', () => choose(crewId)),
      el('p', 'duty', who ? tr`${WHO[who]} будет следить сам, а найденное отдавать команде.` : tr('Команда будет сама находить себе работу. Как и любую другую, её проверят и покажут вам.'))] }))
    panel.append(newSource(host, crewId, who).node)
    return next => crewOf(crewId) ? update(next) : choose(undefined)
  }

  // Folded while the crew is busy: what is said to it now is more likely about this work.
  function newTask(id: string): (graph: Graph) => void {
    const node = el('section')
    let text: Section | undefined
    panel.append(node)
    return () => {
      node.hidden = crewOf(id)?.locked !== undefined
      if (node.hidden) {
        text = undefined
        node.replaceChildren()
        return
      }
      if (!text) {
        text = composer(host, () => graph?.crews.filter(crew => crew.id === id) ?? [], () => {})
        const fold = el('details', 'new-task', el('summary', '', tr('Дать задачу')), text.node)
        fold.open = !open(id)
        node.append(fold)
      }
      text.refresh()
    }
  }

  function tasksPanel(ids: string[]): (graph: Graph) => void {
    const crews = () => graph?.crews.filter(({ id }) => ids.includes(id)) ?? []
    const [intro, text] = manyTasks(host, crews, () => choose(undefined)) as [HTMLElement, Section]
    panel.append(intro, text.node)
    return () => crews().length ? text.refresh() : choose(undefined)
  }

  function resultPanel(id: string): (graph: Graph) => void {
    const { node, refresh } = result(host, id, () => graph?.crews ?? [], ({ crew, state, note, copy }) => {
      const now = crewOf(crew)
      if (!now) return []
      const last = now.task?.id === id && !now.task.undone, asks = inboxed(id)?.asks
      return [
        waits(id) && button(tr('Посмотреть и принять'), 'main', () => choose(ACCEPT + id)),
        asks && button(toDecide(asks), 'main', () => asks === 'answer' ? answerHere(id) : choose(TICKET + id)),
        last && !asks && (state === 'failed' || state === 'stopped') && act(tr('Продолжить'), 'main', () => task(id, 'resume')),
        OVER.includes(state) && !waits(id) && note !== UNDONE && (copy ? copy.end === 'accepted' && copy.to === 'folder' : last) && undo(id),
      ]
    })
    panel.append(node)
    return refresh
  }

  function areaPanel(key: string): (graph: Graph) => void {
    const fresh = key.startsWith('+')
    const { node, draw } = areaForm(host, fresh ? undefined : key, fresh ? key.slice(1).split(',').filter(Boolean) : [], () => { gather([]); choose(undefined) })
    panel.append(node)
    return next => fresh || next.areas?.some(({ id }) => id === key) ? draw(next) : choose(undefined)
  }

  function newPanel(): (graph: Graph) => void {
    panel.append(projectForm(host, plan, {
      graph: () => graph!,
      made(crew, { at }) { if (at) view.place(crew, at); gather([]) },
      done(crew) { plan = newPlan(); choose(crew) },
    }))
    return () => {}
  }

  function wordsPanel(links: string[], key?: string): (graph: Graph) => void {
    const { node, refresh } = wordsOf(host, () => graph, links, key)
    panel.append(node)
    return next => linksOf(next, links).length ? refresh() : choose(undefined)
  }

  // A small panel of its own: a menu is not a place to type.
  function noteForm(ids: string[]): void {
    const link = graph?.links.find(({ id }) => ids.includes(id))
    if (!link) return
    choose(undefined)
    const field = el('textarea')
    field.id = 'link-note'
    field.rows = 3
    field.value = link.note ?? ''
    field.placeholder = tr('Например: общий список услуг и цен')
    const label = el('label', '', tr('О чём им знать друг о друге'))
    label.htmlFor = field.id
    const save = act(tr('Сохранить'), 'main', async () => {
      if (await attempt(async () => { for (const id of ids) await api(`/api/links/${encodeURIComponent(id)}`, 'PATCH', { note: field.value.trim() }) }, tr('Сохранено'))) choose(undefined)
    })
    panel.append(bar(), el('section', '', el('h2', '', tr`${nameOf(link.from)} и ${nameOf(link.to)}`), el('div', 'field noted', label, field, el('p', 'small', tr('Эти слова получит команда вместе с итогами другой.')), el('div', 'actions', save))))
    panel.hidden = false
    document.body.classList.add('with-panel')
    margins()
    field.focus()
  }

  function jobActions(job: NonNullable<GraphCrew['task']>, answer: boolean): HTMLElement {
    const over = OVER.includes(job.state)
    return el('div', 'actions',
      !answer && (job.state === 'waiting' || job.state === 'failed' || job.state === 'stopped') && act(job.state === 'waiting' ? tr('Попробовать сейчас') : tr('Продолжить'), 'main', () => task(job.id, 'resume')),
      !over && act(tr('Остановить'), 'quiet', () => task(job.id, 'stop', undefined, tr('Работа остановлена'))),
      waits(job.id) ? button(toDecide(undefined), 'quiet', () => choose(ACCEPT + job.id))
        : over && !inboxed(job.id) && job.accepted !== 'branch' && !goalOfPart(graph, job.id) && undo(job.id),
      goalOfPart(graph, job.id) && el('p', 'small', tr('Часть общего дела: принять или отклонить можно только всё вместе')))
  }

  const undo = (id: string, name = 'quiet') => {
    const node = sure(tr('Вернуть как было'), tr('Точно вернуть файлы?'), () => task(id, 'undo', undefined, tr('Файлы возвращены, кроме .env и ключей')))
    node.className = name
    return node
  }

  function bans(id: string | undefined, exclude: string[]): Child[] {
    const change = (body: object) => attempt(() => api(id === undefined ? '/api/exclude' : `/api/crews/${encodeURIComponent(id)}/exclude`, 'PUT', body))
    const field = el('input')
    field.placeholder = tr('Название агента, сервиса или модели')
    field.setAttribute('aria-label', tr('Кого не использовать'))
    const add = () => { if (field.value.trim()) void change({ add: [field.value.trim()] }) }
    field.onkeydown = event => { if (event.key === 'Enter') add() }
    const quick = [tr('подписки'), 'Claude', 'Codex'].filter(name => !exclude.some(other => other.toLowerCase() === name.toLowerCase()))
    return block(id === undefined ? tr('Кого не использовать нигде') : tr('Кого не использовать'),
      exclude.length > 0 && el('ul', 'rows', ...exclude.map(name => el('li', '', el('span', '', name), act(tr('Разрешить'), 'small-button', () => change({ remove: [name] }))))),
      el('details', '', el('summary', '', exclude.length ? tr('Запретить ещё') : tr('Запретить агента или модель')),
        el('div', 'choice', ...quick.map(name => act(capital(name), 'pick', () => change({ add: [name] })))),
        el('div', 'line', field, button(tr('Запретить'), 'quiet', add))))
  }

  function aiPanel(id: string): (graph: Graph) => void {
    const update = part('intro', next => {
      const item = aiOf(id)!
      const [crew, member] = next.crews.flatMap(crew => crew.members.filter(member => member.by === id).map(member => [crew, member] as const))[0] ?? []
      const wait = item.until && item.until > Date.now() ? tr`Вернётся ${moment(item.until, Date.now())}, через ${span(item.until - Date.now())}` : ''
      const state = ({ ok: member || item.busy ? 'working' : 'done', low: 'waiting', down: 'failed', off: 'idle' } as const)[item.state]
      return { key: [item, wait, crew?.name, member?.title], build: () => [
        el('h2', '', item.name), el('p', 'up', item.kind === 'agent' ? tr('Агент') : item.service ? tr`Сервис ${item.service}` : tr('Модель')),
        chip(state, item.state !== 'ok' ? capital(item.short || tr('недоступен')) : member || item.busy ? tr('Работает') : tr('Свободен')),
        item.detail && el('p', 'long', item.detail), wait && el('p', '', wait),
        crew && member && button(`${crew.name}: ${member.title}`, 'up', () => choose(`${crew.id}/${member.id}`)),
        el('div', 'actions',
          item.state === 'down' && act(tr('Проверить ещё раз'), 'main', () => heal(item.key)),
          sure(tr('Не использовать нигде'), tr('Точно не использовать?'), () => attempt(() => api('/api/exclude', 'PUT', { add: [item.id] })))),
      ] }
    })
    return next => aiOf(id) ? update(next) : choose(undefined)
  }

  function sessionPanel(id: string): (graph: Graph) => void {
    let row = sessions.find(row => row.id === id)!, said: { kind: string, text: string }[] | undefined, read = 0
    const ask = () => {
      if (read === row.updated) return
      read = row.updated
      void api(`/api/outside/${encodeURIComponent(id)}`).then(({ entries }) => { said = entries.filter(({ kind, text }: { kind: string, text: string }) => (kind === 'user' || kind === 'text') && text.trim()).slice(-4) }, () => { said ??= [] }).then(() => { if (graph) update(graph) })
    }
    const update = part('intro', () => {
      const busy = atWork(sessions).some(other => other.id === id), [drawn] = withSessions(graph!, [{ ...row, state: 'busy' }]).spare.ais.slice(-1)
      return { key: [row.title, busy, drawn!.short, said], build: () => [
        el('h2', '', drawn!.name), el('p', 'up', [row.source, row.project, row.model].filter(Boolean).join(' · ')),
        chip(busy ? 'working' : 'done', busy ? tr('Работает') : tr('Завершил ход')), busy && row.tool && el('p', 'small', drawn!.short),
        current === local && el('div', 'actions', button(tr('Открыть разговор'), 'main', () => { location.href = `/ui/marshal#session:${encodeURIComponent(id)}` })),
        ...(said?.length ? block(tr('Последнее'), ...said.map(({ kind, text }) => el('p', kind === 'user' ? 'small' : 'long', `${kind === 'user' ? tr('Вы: ') : ''}${text.length > 400 ? text.slice(0, 400) + '…' : text}`))) : []),
      ] }
    })
    ask()
    return next => { row = sessions.find(row => row.id === id) ?? row; ask(); update(next) }
  }

  function asidePanel(): (graph: Graph) => void {
    const parts = [
      part('intro', () => ({ key: '', build: () => [el('h2', '', tr('Кто не участвует'))] })),
      part('', next => {
        const items = broken(next.resources)
        return { key: items, build: () => items.length ? block(tr('Не работают'), el('ul', 'rows', ...items.map(item => el('li', '',
          el('span', '', el('b', '', item.name), el('span', 'small', item.detail ?? capital(item.short))),
          act(tr('Проверить ещё раз'), 'small-button', () => heal(item.key)))))) : [] }
      }),
      part('', ({ exclude }) => ({ key: exclude, build: () => exclude.length ? block(tr('Вы запретили всем'), el('ul', 'rows', ...exclude.map(name => el('li', '', el('span', '', name),
        act(tr('Разрешить'), 'small-button', () => attempt(() => api('/api/exclude', 'PUT', { remove: [name] }))))))) : [] })),
    ]
    return next => {
      if (!broken(next.resources).length && !next.exclude.length) return choose(undefined)
      for (const update of parts) update(next)
    }
  }

  function acceptPanel(id: string): (graph: Graph) => void {
    const item = () => waits(id)
    const crew = ownerOf(id)
    const parts = [
      part('intro', () => {
        const { title, state } = item()!
        return { key: [title, state, nameOf(crew!)], build: () => [el('h2', '', title), button(nameOf(crew!), 'up', () => choose(crew)), chip('you', state === 'done' ? tr('Ждёт приёмки') : tr('Не закончена'))] }
      }),
      reading(acceptance(host, id, item, criteria({ api }, () => { const now = item(); return now && { ...now, step: '', startedAt: 0 } }))),
    ]
    return next => {
      // Decided or sent back: the crew shows what goes on.
      if (!item()) return choose(crew)
      for (const update of parts) update(next)
    }
  }

  function ticketPanel(id: string): (graph: Graph) => void {
    const item = () => { const now = inboxed(id); return now?.asks ? now : undefined }
    const crew = ownerOf(id)!
    const parts = [
      part('intro', () => {
        const { title, asks } = item()!
        return { key: [title, asks, nameOf(crew)], build: () => [el('h2', '', title), button(nameOf(crew), 'up', () => choose(crew)), chip('you', asks === 'start' ? tr('Ждёт вашего слова') : tr('Ждёт вашего ответа'))] }
      }),
      reading(ticketCard(host, id, item)),
    ]
    return next => {
      if (!item()) return choose(crew)
      for (const update of parts) update(next)
    }
  }

  // The whole task: where it is, who does what in what order, what has gone from hand to hand.
  function stepsPanel(root: string, mark?: string): (graph: Graph) => void {
    const crew = () => graph?.crews.find(({ task }) => task?.id === root && task.course)
    const opened = new Set(mark === undefined ? [] : [mark])
    const parts = [
      part('intro', () => {
        const now = crew()!, { title, state, spent, cost, unproven } = now.task!, { line, tokens } = summary(now, Date.now())
        return { key: [title, now.name, now.state, line, spent, cost], build: () => [el('h2', '', title), button(now.name, 'up', () => choose(now.id)),
          chip(state === 'done' && now.state !== 'you' ? unproven ? 'waiting' : 'done' : now.state, line), tokens && el('p', 'small', tokens)] }
      }),
      part('job', () => {
        const job = crew()!.task!, needed = asks(crew()!.id), still = ['waiting', 'failed', 'stopped'].includes(job.state)
        return { key: [job, needed, waits(job.id)].map(item => item && { ...item as object, course: 0, spent: 0 }), build: () => job.undone ? [] : [still && job.note && el('p', 'long', job.note), jobActions(job, needed)] }
      }),
      part('', () => {
        const now = crew()!
        return { key: [now.task!.course, now.members.map(({ id, voice, doing }) => [id, voice, doing]), Math.floor(Date.now() / 60_000)], build: () => block(tr('По порядку'), inOrder(now, mark, Date.now(), stop =>
          stop.kind === 'accept' ? waits(root) !== undefined && (() => choose(ACCEPT + root)) : stop.member !== undefined && (() => choose(`${now.id}/${stop.member}`)))) }
      }),
      part('', () => {
        const now = crew()!, passes = passesOf(now, talk.rows(root))
        return { key: passes, build: () => passes.length ? block(tr('Кто что передал'), passed(passes, opened, mark)) : [] }
      }),
      reading(queue(host, crew()!.id, () => ({ queued: crew()!.queued, task: root }), task => choose(RESULT + task))),
    ]
    return next => {
      // The crew has begun the next one: this one is looked at as a result.
      if (!crew()) return choose(ownerOf(root) ? RESULT + root : undefined)
      for (const update of parts) update(next)
    }
  }

  function settingsPanel(): (graph: Graph) => void {
    const parts = [
      part('intro', () => ({ key: '', build: () => [el('h2', '', tr('Настройки')), el('p', 'up', tr('Для всех команд. Если команде задано своё, действует её'))] })),
      reading(commonSettings(host)),
      part('', ({ exclude }) => ({ key: exclude, build: () => bans(undefined, exclude) })),
      part('', ({ resources }) => {
        const names = broken(resources).map(({ name }) => name)
        return { key: names, build: () => names.length ? block(tr('Сейчас не могут работать'), el('p', 'small', names.join(', ')), button(tr('Почему'), 'small-button', () => choose(ASIDE))) : [] }
      }),
    ]
    return next => { for (const update of parts) update(next) }
  }

  // ---------- around the graph ----------

  const ACTIONS: Record<string, string> = { resume: tr('Продолжить'), heal: tr('Проверить ещё раз'), say: tr('Ответить'), accept: tr('Посмотреть'), take: toDecide('start') }

  let requests: Item[] = []
  function drawAttention({ attention }: Graph): void {
    $('attention').hidden = !attention.length
    requests = []
    $('attention').replaceChildren(...attention.map(item => {
      const crew = crewOf(item.crew)
      const wish = inboxed(item.task)?.asks
      const words = item.action === 'take' && inboxed(item.task) ? tr`Взять в работу: ${inboxed(item.task)!.title}` : item.text
      const open = item.goal !== undefined ? () => openGoal(item.goal!)
        : item.action === 'accept' ? () => choose(ACCEPT + item.task)
        : wish === 'start' ? () => choose(TICKET + item.task)
        : item.source !== undefined ? () => choose(`${item.crew}/${SOURCE}${item.source}`)
        : item.crew ? () => choose(partOf(item) ?? item.crew) : undefined
      const text = button('', 'about', () => open?.())
      text.append(...[(crew || item.goal !== undefined) && el('b', '', crew?.name ?? tr('Общее дело')), el('span', '', words)].filter(Boolean) as Node[])
      const run = item.action === 'heal' ? () => heal(item.key)
        : item.action === 'resume' && item.task ? () => task(item.task!, 'resume')
        : item.action === 'accept' || item.goal !== undefined || wish === 'start' ? async () => open!()
        : async () => { open?.(); sayBlock.focus() }
      const label = item.action && ACTIONS[item.action]
      requests.push({ text: crew?.name ?? words, ...(crew && { hint: words }), run: open ?? run })
      return el('li', '', text, label && act(label, 'main', run))
    }))
  }

  // Only whole cards are shown, the others are in a list. On a phone a finger moves them.
  function fitAttention(): void {
    const list = $('attention'), all = [...list.children].filter(node => !node.matches('.more')) as HTMLElement[]
    const held = document.activeElement?.id === 'attention-more'
    list.querySelector('.more')?.remove()
    for (const card of all) { card.hidden = false; card.style.maxWidth = '' }
    if (innerWidth < PHONE || !all.length) return
    const room = list.clientWidth, sizes = all.map(card => card.offsetWidth + 8), sum = (count: number) => sizes.slice(0, count).reduce((sum, size) => sum + size, 0)
    if (sum(all.length) - 8 <= room) return
    const rest = button('', '', () => { const { left, bottom } = rest.getBoundingClientRect(); openMenu(tr('Нужны вы'), [requests.slice(count)], { x: left, y: bottom }) })
    rest.id = 'attention-more'
    list.append(el('li', 'more', rest))
    if (held) focusOn(rest)
    rest.textContent = tr`Ещё ${all.length}`
    const left = room - rest.offsetWidth, count = Math.max(1, all.findLastIndex((_, i) => sum(i + 1) <= left) + 1)
    rest.textContent = tr`Ещё ${all.length - count}`
    all[0]!.style.maxWidth = `min(420px, ${left - 8}px)`
    all.forEach((card, i) => { card.hidden = i >= count })
  }

  function drawHint(): void {
    $('hint').hidden = !graph?.crews.length || kept.get(LEARNT) !== null
  }
  function learnt(): void {
    kept.set(LEARNT, 'yes')
    drawHint()
  }

  function cover(title: string, text: string, phrase?: string): void {
    $('cover').replaceChildren(el('h2', '', title), el('p', '', text))
    if (phrase) $('cover').append(el('blockquote', '', `«${phrase}»`), button(tr('Скопировать'), 'quiet', async self => {
      await navigator.clipboard.writeText(phrase)
      self.textContent = tr('Скопировано')
      setTimeout(() => { self.textContent = tr('Скопировать') }, 2500)
    }))
    $('cover').hidden = false
  }

  function lock(): void {
    showDesk(false)
    document.querySelectorAll('dialog[open]').forEach(dialog => (dialog as HTMLDialogElement).close())
    fleet.update()
    closeMenu()
    choose(undefined)
    document.body.classList.add('locked')
    $('link').hidden = true
    $('headline').textContent = tr('Граф закрыт')
    $('sub').textContent = ''
    cover(tr('Нужно войти заново'), tr('Вход в этом браузере закончился. Нажмите кнопку, и страница откроется уже со входом.'))
    if (current === local) $('cover').append(button(tr('Войти'), 'main', async () => toast(await reopen())))
    else $('cover').append(button(tr('Вернуться на этот компьютер'), 'main', () => visit(local)))
  }

  // Tells the graph what is covered, so that no circle rests under the words, the card or the panel.
  function margins(): void {
    const phone = innerWidth < PHONE, gap = phone ? 10 : 16
    const box = (id: string) => $(id).getBoundingClientRect()
    // In a wide window they stand beside the heading.
    $('attention').style.top = innerWidth < BESIDE ? `${box('top').bottom + gap / 2}px` : ''
    $('attention').style.left = innerWidth < BESIDE ? '' : `${box('top').right + 24}px`
    fitAttention()
    $('course').style.top = `${Math.max(box('top').bottom, box('attention').bottom) + 10}px`
    // The common thing takes what is left between them, and the least it needs in a low window.
    const under = Math.min(innerHeight, ...['talk', 'say-box'].map(id => box(id)).filter(({ height }) => height).map(({ top }) => top)) - box('course').top - 10
    const beneath = document.querySelector<HTMLElement>('#course > .others')?.offsetHeight ?? 0
    $('course').style.setProperty('--goal-room', `${Math.min(under, Math.max(phone ? 230 : 200, under - (phone ? 200 : SIGHT))) - (phone ? 0 : beneath && beneath + 6)}px`)
    // However much there is to read, the graph is still seen over it.
    if (!phone) $('talk').style.setProperty('--spare', `${innerHeight - Math.max(box('top').bottom, box('course').bottom) - SIGHT - (innerHeight - box('talk').bottom)}px`)
    // The sheet of a phone lies over everything for a while.
    const sheet = $('talk').dataset.mode === 'sheet', field = box('say-box'), foot = [box('talk'), { top: field.bottom - sayBlock.rest(), bottom: field.bottom, height: field.height }]
      .filter(({ height, top }) => height && !sheet && !(phone && !panel.hidden))
    const words = foot.length ? Math.max(...foot.map(({ bottom }) => bottom)) - Math.min(...foot.map(({ top }) => top)) : 0
    document.body.style.setProperty('--talk', `${words && words + 8}px`)
    const topOf = (id: string) => box(id).height ? box(id).top : innerHeight, talkTop = Math.min(innerHeight, ...foot.map(({ top }) => top))
    const card = !$('cover').hidden
    const right = panel.hidden || phone || selected === ASIDE ? gap : innerWidth - panel.offsetLeft + gap
    const bottom = phone && !panel.hidden ? panel.offsetHeight : innerHeight - (phone && card ? topOf('cover') : Math.min(topOf('controls'), topOf('hint'), talkTop))
    root.style.padding = `${Math.max(box('top').bottom, box('attention').bottom, box('course').bottom) + gap}px ${right}px ${bottom + gap}px ${card && !phone ? box('cover').right + gap : gap}px`
  }

  let shown = ''
  function show(next: Graph): void {
    const before = graph
    graph = next
    const { title, sub } = headline(next, atWork(sessions).length)
    $('headline').textContent = document.title = current === local ? title : current.name + ' · ' + title
    if (document.documentElement.hasAttribute('data-demo')) {
      document.title = 'Demo · ' + document.title
      $('headline').textContent = 'Demo · ' + $('headline').textContent
    }
    $('sub').textContent = sub.replace(/(\d) /g, '$1\u00a0')
    const bare = !next.crews.length && !atWork(sessions).length
    // Only what is really seen there: a button replaced under a finger loses its press.
    const look = JSON.stringify([bare, sub, next.attention, next.crews.map(crew => crew.name)])
    if (look !== shown) {
      shown = look
      document.body.classList.toggle('bare', bare)
      if (bare) {
        cover(tr('Начните с проекта'), tr('Выберите папку, и RunMarshal соберёт для неё команду.'), PHRASE)
        $('cover').children[1]!.after(button(tr('Новый проект'), 'main', () => project(undefined, [])), el('p', '', tr('Или скажите своему агенту в папке проекта:')))
      }
      else $('cover').hidden = true
      drawAttention(next)
      drawHint()
    }
    drawCourse()
    // Before the graph: at the first look it takes the shape of the place that is left to it.
    margins()
    view.areas(next.areas ?? [])
    view.update(withSessions(next, sessions))
    if (oldPlaces && next.crews.length) {
      // The service knows of no places yet, so it takes over these.
      if (Object.keys(next.places ?? {}).length) forgetOld()
      else if (!before) view.keep()
    }
    // Something has gone from hand to hand, or another AI goes on, and the talk does not know it yet.
    const now = crewOf(course.crew())
    if (before && now && now.task?.id === course.root()) {
      const told = new Set(talk.rows(course.root()!).map(({ key }) => key)), was = before.crews.find(({ id }) => id === now.id), old = was?.edges
      const hands = (crew?: GraphCrew) => JSON.stringify(crew?.task?.course?.stops.map(({ ais }) => ais?.at(-1)))
      if (hands(now) !== hands(was) || now.edges.some(({ from, to, last }) => last && !told.has(`p:${from}:${to}:${last.at}`) && !old?.some(edge => edge.from === from && edge.to === to && edge.last?.at === last.at))) talk.again()
    }
    root.dataset.at = String(next.at)
    fleet.update(next)
    workspace.refresh()
    if (!before && !arrived && new URLSearchParams(location.search).get('desk') === '1') {
      showDesk(true)
      if (openRegistry) void registry()
    }
    else if (!$('desk').hidden) desk.update(next)
    void charts.refresh()
    if (!before && arrived) jump(arrived)
    refresh?.(next)
    board.refresh()
    const gone = checkMenu()
    if (gone) toast(gone)
    if (picked.length) drawPicked()
    if (before) $('news').textContent = next.crews.filter(crew => ['you', 'done', 'failed'].includes(crew.state) && before.crews.find(old => old.id === crew.id)?.state !== crew.state)
      .map(crew => tr`Команда ${crew.name}. ${crewLine(crew, Date.now())}. ${crewPhrase(crew)}`).join(' ')
  }

  // ---------- staying up to date ----------

  function setOnline(value: boolean): void {
    online = value
    if (!value) fleet.update()
    document.body.classList.toggle('stale', !online)
    $('link').hidden = online
    if (!online) $('link').textContent = graph ? tr`Нет связи. Данные устарели: последние от ${moment(graph.at, Date.now())}` : tr('Нет связи. Пробую подключиться')
  }

  function forgetOld(): void {
    oldPlaces = undefined
    kept.drop(OLD_PLACES)
  }
  // `placing`: put in its place, and the service does not know it yet.
  let placing: Placed | undefined, sending = false, version = 0
  async function savePlaces(): Promise<void> {
    if (!placing || sending) return
    const now = placing
    placing = undefined
    sending = true
    try {
      await api('/api/places', 'PUT', now)
      forgetOld()
    } catch (error) {
      if (error instanceof Locked) lock()
      // without a connection it waits for the next one
      else if (error instanceof TypeError) placing = { placed: { ...now.placed, ...(placing as Placed | undefined)?.placed }, stood: (placing as Placed | undefined)?.stood ?? now.stood }
      else toast(capital((error as Error).message))
      return
    } finally {
      sending = false
      version++
    }
    await savePlaces()
  }

  // Nobody tells of these sessions, so they are looked at while somebody sees the map, and before its first look: what comes later has to find a place.
  let sessions: Outside[] = []
  async function watch(): Promise<void> {
    const { sessions: rows = [] } = await api('/api/external').catch(() => ({ sessions })) as Snapshot
    const changed = JSON.stringify(atWork(rows)) !== JSON.stringify(atWork(sessions))
    sessions = rows
    if (changed && graph) show(graph)
  }

  let loading: Promise<void> | undefined
  function load(): Promise<void> {
    const asked = version
    loading ??= api('/api/graph').then((next: Graph) => {
      setOnline(true)
      // What has been placed since it was asked for is newer, and the service will tell of it.
      if (placing || sending || asked !== version) delete next.places
      show(next)
      void savePlaces()
    }).finally(() => { loading = undefined })
    return loading
  }

  // Not more often than three times a second, and the last change is never lost.
  let timer: ReturnType<typeof setTimeout> | undefined
  function soon(): void {
    timer ??= setTimeout(() => {
      timer = undefined
      load().catch(fail)
    }, 350)
  }

  // The panel and the line of the course follow the words, but not faster than they are read.
  let drawing: ReturnType<typeof setTimeout> | undefined
  function redrawSoon(): void {
    drawing ??= setTimeout(() => {
      drawing = undefined
      if (!graph) return
      if (online) fleet.update(graph)
      if (!$('desk').hidden) desk.update(graph)
      drawCourse()
      refresh?.(graph)
      board.refresh()
    }, 700)
  }

  // The words are put in place at once, but what an agent does in general words comes only with the graph.
  let slow: ReturnType<typeof setTimeout> | undefined
  function later(): void {
    slow ??= setTimeout(() => { slow = undefined; soon() }, 15_000)
  }

  // Words and numbers are put in place, everything else is read from the graph.
  function hear(event: string, data: string): void {
    if (event === 'live') {
      const { nodes } = JSON.parse(data)
      view.live(nodes)
      if (graph) apply(graph, nodes)
      redrawSoon()
    } else if (event === 'talk') {
      const { root, row } = JSON.parse(data)
      talk.add(root, row)
    } else if (event === 'journal') later()
    else soon()
  }

  function fail(error: unknown): void {
    if (error instanceof Locked) lock()
    else setOnline(false)
  }

  // The daemon sends a ping every 15 seconds: a longer silence means the connection is dead.
  async function listen(): Promise<never> {
    for (let pause = 1000; ; pause = Math.min(pause * 2, 15_000)) {
      const abort = new AbortController()
      let silence = setTimeout(() => abort.abort(), 40_000)
      try {
        await load()
        const response = await requestPage(current, '/api/events', { signal: abort.signal })
        if (!response.ok) throw new Error()
        talk.again()
        const decoder = new TextDecoder(), take = reader(hear)
        for (const reader = response.body!.getReader(); ;) {
          const { done, value } = await reader.read()
          if (done) break
          clearTimeout(silence)
          silence = setTimeout(() => abort.abort(), 40_000)
          pause = 1000
          take(decoder.decode(value, { stream: true }))
        }
        setOnline(false)
      } catch (error) {
        fail(error)
        if (error instanceof Locked) return new Promise(() => {})
      } finally {
        clearTimeout(silence)
      }
      await new Promise(done => setTimeout(done, pause))
    }
  }

  const charts = mountCharts(api, () => graph)
  const mission = mountMission(() => graph, api, target => { void load().then(() => jump(target), fail) })
  const workspace = mountWorkspace(() => graph, { open: jump, ask: id => ask(id), charts: charts.show, mission })
  const ask = mountCommand(() => graph, async body => {
    const reply = await api('/api/orders', 'POST', body)
    await load().catch(fail)
    return reply
  }, jump, charts.show, workspace.show)
  const registry = mountRegistry(api)
  const desk = mountDesk($('desk'), {
    registry,
    workspace: () => workspace.show(), mission,
    ask, open: jump, graph: () => showDesk(false), fleet: fleet.show, outside: fleet.showOutside, charts: charts.show,
    project() { showDesk(false); project(undefined, []) },
    settings: () => choose(SETTINGS), board: () => board.show(),
  })
  function showDesk(on: boolean) {
    if (on === !$('desk').hidden) return
    if (on) {
      if (!graph) return
      choose(undefined)
      closeMenu()
      desk.update(graph)
    }
    $('desk').hidden = !on
    desk.visible?.(on)
    for (const id of ['controls', 'picked', 'top', 'attention', 'course', 'graph', 'talk', 'say-box', 'cover', 'hint', 'panel']) $(id).inert = on
    if (!location.hash) history.replaceState(null, '', location.pathname + (on ? '?desk=1' : ''))
    if (!on) margins()
  }
  $('to-desk').onclick = () => showDesk(true)
  $('outline').onclick = () => outline(!outlining)
  $('all').onclick = () => view.fit()
  $('board').onclick = () => board.show()
  $('closer').onclick = () => view.zoom(1.35)
  $('farther').onclick = () => view.zoom(1 / 1.35)
  $('settings').onclick = () => choose(SETTINGS)
  $('project').onclick = () => project(undefined, [])
  $('learnt').onclick = learnt
  addEventListener('keydown', event => {
    if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return
    if (board.opened()) return
    if (outlining) return outline(false)
    if (root.contains(event.target as Node)) return
    if (panel.hidden) return picked.length ? gather([]) : undefined
    if (panel.contains(event.target as Node) && (event.target as Element).matches('textarea, input:not([type=checkbox])')) panel.focus()
    else close()
  })
  const resized = new ResizeObserver(margins)
  for (const node of [document.body, panel, $('course'), $('talk')]) resized.observe(node)
  setInterval(() => { if (graph) { drawCourse(); refresh?.(graph) } }, 20_000)
  setInterval(() => { if (!document.hidden && online && graph) void watch() }, 5000)
  // a sleeping tab or a missed event must not leave an old picture
  let left: Map<string, number> | undefined
  const ready = () => new Map(graph?.crews.flatMap(({ task }) => task?.course ? [[task.id, task.course.stops.filter(({ state }) => state === 'done').length] as const] : []))
  addEventListener('visibilitychange', () => {
    if (document.hidden) return void (left = ready())
    void load().then(() => {
      // What was missed is not played again, only told.
      const count = [...ready()].reduce((sum, [id, now]) => sum + Math.max(0, now - (left?.get(id) ?? now)), 0)
      if (count) toast(tr`Пока вас не было: ${count % 10 === 1 && count % 100 !== 11 ? tr('готов') : tr('готовы')} ${plural(count, tr('шаг'), tr('шага'), tr('шагов'))}`)
    }, fail)
  })

  // a fresh link opened in this very tab changes only the part after #
  addEventListener('hashchange', () => location.reload())

  showParts()
  login().catch(() => {}).then(() => ticket(current) ? Promise.race([watch(), new Promise(done => setTimeout(done, 1500))]).then(listen) : lock())
}

if (typeof document !== 'undefined') start()
