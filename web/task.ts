import { tr } from './language.ts'
import type { Ais, Criterion, GraphCrew, NodeState, Settings, Stop, TalkRow, Task, TaskState } from '../src/types.ts'
import { about as modelDetails, spentText } from './choice.ts'
import { atOnce, besides, brief, courseLine, mark, nearest, underStop } from './course.ts'
import { criteria } from './criteria.ts'
import { doingLine, moment, span, tokensLine, voiceLine } from './graph.ts'
import { act, button, el, focusOn, plural, sure, type Child } from './parts.ts'
import { keptHere } from './kept.ts'
import type { Host, Section } from './settings.ts'
import { FATE, howSaid, ofCrews } from './talk.ts'
import { outside } from './ticket.ts'

// Giving a task and looking at what has come of the others.

const STATES: Record<TaskState, [NodeState, string]> = {
  queued: ['next', tr('В очереди')], running: ['working', tr('В работе')], waiting: ['waiting', tr('Ждёт')], done: ['done', tr('Готово')], failed: ['failed', tr('Не получилось')], stopped: ['idle', tr('Остановлена')],
}
export const UNDONE = tr('изменения отменены')
const MAC = /Mac|iP(?:hone|ad)/.test(globalThis.navigator?.platform ?? '')
export const SEND_KEYS = MAC ? '⌘ Enter' : 'Ctrl Enter'
export const isSend = (event: KeyboardEvent): boolean => event.key === 'Enter' && (MAC ? event.metaKey : event.ctrlKey)

// ---------- drafts ----------

// A long task is a pity to lose, so it outlives a reload of this very tab, but not the tab.
const KEPT = 'baton-task:'
interface Draft { text: string, solo?: true, apart?: true, first?: string }
export function draftOf(key: string): Draft {
  try {
    return { text: '', ...JSON.parse(keptHere.get(KEPT + key) ?? '{}') }
  } catch {
    return { text: '' }
  }
}
export function keepDraft(key: string, draft: Draft): void {
  if (draft.text || draft.solo || draft.apart || draft.first) keptHere.set(KEPT + key, JSON.stringify(draft))
  else keptHere.drop(KEPT + key)
}

// ---------- the composer ----------

export interface Choice<T extends string> { value: T, text: string, about: string, off?: string }
/** A few neighbouring buttons of which one is pressed, and a line about it. */
export function oneOf<T extends string>(name: string, title: string, now: T, choices: Choice<T>[], pick: (value: T) => void): HTMLElement {
  const about = el('p', 'small')
  const nodes = choices.map(choice => {
    const node = button(choice.text, 'pick', () => { pick(choice.value); show(choice.value) })
    node.id = `${name}-${choice.value}`
    node.disabled = choice.off !== undefined
    return node
  })
  const show = (value: T) => {
    choices.forEach((choice, index) => nodes[index]!.setAttribute('aria-pressed', String(choice.value === value)))
    const { about: words } = choices.find(choice => choice.value === value)!
    about.textContent = [words, ...choices.flatMap(({ off }) => off ?? [])].join(' ')
  }
  show(now)
  const group = el('div', 'choice', ...nodes)
  group.role = 'group'
  group.ariaLabel = title
  return el('div', 'field', group, about)
}

/** Writes a task for one crew or one for each of several. `sent` is called when all of them have it. */
export function composer(host: Host, crews: () => GraphCrew[], sent: () => void): Section {
  const node = el('section', 'composer')
  const ids = crews().map(({ id }) => id), key = [...ids].sort().join(',')
  const draft = draftOf(key)
  let left = ids // those that have it already do not get it twice
  let git = true, copy: boolean | undefined

  const field = el('textarea')
  field.id = 'task-text'
  field.rows = 4
  field.placeholder = tr('Что сделать? Можно подробно: где посмотреть, что должно получиться')
  field.setAttribute('aria-label', tr('Задача'))
  field.value = draft.text
  const send = act('', 'main', deliver)
  send.id = 'task-send'
  const keep = () => { keepDraft(key, draft); send.disabled = !draft.text.trim() }
  field.oninput = () => { draft.text = field.value; keep() }
  field.onkeydown = event => { if (isSend(event) && !send.disabled) { event.preventDefault(); send.click() } }
  const options = el('div', 'options'), about = el('span', 'small')
  const first = el('select')
  first.id = 'task-first'
  first.append(new Option(tr('Автоподбор'), ''))
  const hint = el('span', 'small')
  first.onchange = () => {
    draft.first = first.value || undefined
    keep()
    hint.textContent = first.value ? tr('Для этой задачи. Если модель недоступна, RunMarshal сможет её заменить.') : ''
  }
  const picker = el('label', 'task-first', tr('Исполнитель'), first, hint)
  picker.hidden = true
  if (draft.first && ids.length === 1) {
    picker.hidden = false
    first.append(new Option(draft.first, draft.first, true, true))
    hint.textContent = tr('Исполнитель из черновика')
  }
  if (ids.length === 1) void host.api('/api/ais?crew=' + encodeURIComponent(ids[0]!)).then(({ offers }: Ais) => {
    for (const offer of offers) {
      if (offer.trains) continue
      const option = new Option([offer.name, modelDetails(offer), offer.now].filter(Boolean).join(' · '), offer.ai)
      option.disabled = Boolean(offer.now)
      if (first.value === offer.ai) {
        first.options[1]!.remove()
        option.selected = true
      }
      first.append(option)
    }
    picker.hidden = first.options.length === 1
  }).catch(() => {})

  function draw(): void {
    options.replaceChildren(
      oneOf('task-how', tr('Как делать'), draft.solo ? 'solo' : 'auto', [
        { value: 'auto', text: tr('Сначала план'), about: tr('Ведущий разберёт задачу, исполнители сделают, проверяющий посмотрит.') },
        { value: 'solo', text: tr('Сразу делать'), about: tr('Для мелочей: один исполнитель, без плана и проверяющего.') },
      ], how => { draft.solo = how === 'solo' || undefined; keep() }),
      copy ? el('p', 'small', tr('Работа пойдёт в отдельной копии, пока вы не примете: так задано в настройках команды.'))
        : oneOf('task-where', tr('Где делать'), draft.apart && git ? 'copy' : 'folder', [
          { value: 'folder', text: tr('Сразу в папке'), about: tr('Правки появятся в проекте сразу.') },
          { value: 'copy', text: tr('В отдельной копии'), about: tr('Папка не изменится, пока вы не посмотрите работу и не примете.'), off: git ? undefined : tr('Копию сделать нельзя: папка не в git.') },
        ], where => { draft.apart = where === 'copy' || undefined; keep() }))
  }

  async function deliver(): Promise<void> {
    const { text, solo, apart } = draft
    const ai = first.value
    if (!text.trim()) return field.focus()
    const failed: string[] = []
    let why = ''
    for (const crew of left) {
      try {
        await host.api('/api/tasks', 'POST', { crew, prompt: text, mode: solo ? 'solo' : 'auto', ...(ai && { first: ai }), ...(apart && git && !copy && { worktree: true }) })
      } catch (error) {
        failed.push(crew)
        why ||= (error as Error).message
      }
    }
    const all = left.length
    left = failed
    // What is typed meanwhile is the next task.
    if (!failed.length) {
      left = ids
      if (first.value === ai) { first.value = ''; hint.textContent = ''; delete draft.first; keep() }
      if (draft.text === text) { draft.text = field.value = ''; keep() }
    }
    const names = () => crews().filter(({ id }) => failed.includes(id)).map(({ name }) => `«${name}»`).join(', ')
    await host.attempt(async () => {
      if (failed.length) throw new Error(all > 1 ? tr`Не взяли: ${names()}. ${why}` : why)
      return { message: all > 1 ? tr`Задача отправлена, команд: ${all}` : tr('Задача отправлена') }
    })
    refresh()
    if (!failed.length) sent()
  }

  function refresh(): void {
    const now = crews().filter(({ id }) => left.includes(id)), busy = now.filter(({ task, queued }) => queued || (task && !['done', 'failed', 'stopped'].includes(task.state))).length
    send.textContent = now.length > 1 ? tr`Отправить, команд: ${now.length}` : tr('Отправить')
    about.textContent = !busy ? SEND_KEYS : now.length > 1 ? tr`В очередь: ${busy}` : tr('Встанет в очередь')
  }

  keep()
  draw()
  refresh()
  node.append(field, picker, options, el('div', 'actions', send, about))
  // Whether a copy can be made is known only to the service.
  void Promise.all(ids.map(id => host.api(`/api/settings?crew=${encodeURIComponent(id)}`) as Promise<Settings>)).then(all => {
    git = all.every(({ crew }) => crew?.git)
    copy = all.every(({ crew }) => crew?.copy)
    draw()
  }, () => {})
  return { node, refresh }
}

/** The panel for several crews at once. */
export function manyTasks(host: Host, crews: () => GraphCrew[], done: () => void): (Section | HTMLElement)[] {
  const all = crews()
  return [
    el('section', '', el('h2', '', tr`Задача для ${plural(all.length, tr('команды'), tr('команд'), tr('команд'))}`), el('p', 'up', all.map(({ name }) => name).join(', ')),
      el('p', 'small', tr('Каждая получит свою задачу с этим текстом и сделает её в своём проекте.'))),
    composer(host, crews, done),
  ]
}

// ---------- the task at work, by its stops ----------

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** How much is done, how long it goes and what it has cost. */
export function summary(crew: GraphCrew, now: number): { line: string, tokens: string } {
  const { course, spent, cost } = crew.task!, { stops, open } = course!, ready = stops.filter(({ state }) => state === 'done').length
  const words = courseLine(crew, now), tokens = spent?.tokens ? tokensLine(spent) : ''
  return {
    line: open || crew.task!.state === 'done' || crew.task!.undone ? words : tr`${ready} из ${stops.length} готово${atOnce(crew) ? `, ${words.charAt(0).toLowerCase()}${words.slice(1)}` : words.replace(/^Шаг \d+ из \d+/, '')}`,
    tokens: capital([tokens && tr`${tokens} токенов`, cost && spentText(cost)].filter(Boolean).join(', ')),
  }
}

/** Every stop: who has it, with which AI, what has come of it or what goes on, how long and how many tokens. */
export function inOrder(crew: GraphCrew, lit: string | undefined, now: number, open: (stop: Stop) => (() => void) | false): HTMLElement {
  const { stops } = crew.task!.course!, near = nearest(stops), groups = besides(stops)
  return el('ol', 'order', ...stops.flatMap((stop, i) => {
    const { n, id, title, state, who, ais = [], ms, line, spent, kind } = stop, member = crew.members.find(({ id }) => id === stop.member)
    const works = state === 'working' || state === 'checking', words = works && kind !== 'check' && !stop.fixing && member ? voiceLine(member.voice) ?? doingLine(member) : undefined
    const under = capital(underStop(stop, now, near?.[0] === i ? near.slice(1) : undefined) || (stop.after?.length === 0 && state === 'next' && member?.doing) || ''), by = [who, ais.length > 1 ? tr`${ais.slice(0, -1).join(', ')}, потом ${ais.at(-1)}` : ais[0]].filter(Boolean).join(', ')
    const run = open(stop), row = run ? button('', 'person', run) : el('div', 'person still'), tokens = spent?.tokens ? tokensLine(spent) : ''
    if (run) row.id = `order-${id}`
    row.append(mark(state, String(n)), el('span', '', el('b', '', title), by && el('span', 'by', by), (words || line) && el('span', '', words ?? line!), state !== 'done' && under && el('span', 'under', under)),
      el('span', 'cost', ms !== undefined && el('span', '', brief(ms)), tokens && el('span', '', tokens)))
    const item = el('li', id === lit ? 'lit' : '', row), group = groups.find(group => group.includes(i))
    item.dataset.state = state
    if (!group) return [item]
    item.classList.add('beside')
    if (i === group.at(-1)) item.classList.add('last')
    return i === group[0] ? [el('li', 'at-once', tr('Одновременно')), item] : [item]
  }))
}

export interface Handed { key: string, at: number, from: string, to: string, back: boolean, text: string, whole?: string, fate?: string }
/** A row of the talk that has gone from one to another. */
export function handed(row: TalkRow): Handed {
  const { key, at, who, to, kind, text, whole, mark } = row, how = ofCrews(row) ? howSaid(kind) : ''
  return { key, at, from: who.name, to: to!.name, back: kind === 'back', text: how + text, whole: whole && how + whole, ...(mark && { fate: FATE[mark] }) }
}
/** What has gone from hand to hand, the newest first: the last of every line, and those before it from the talk. */
export function passesOf({ members, edges }: GraphCrew, rows: TalkRow[]): Handed[] {
  const nameOf = (id: string) => members.find(member => member.id === id)?.title ?? id
  const all = new Map(rows.flatMap((row): [string, Handed][] => (row.kind === 'pass' || row.kind === 'back' || ofCrews(row)) && row.to ? [[row.key, handed(row)]] : []))
  for (const { from, to, kind, last } of edges) if (last?.text) all.set(`p:${from}:${to}:${last.at}`, { key: `p:${from}:${to}:${last.at}`, from: nameOf(from), to: nameOf(to), back: kind === 'back', ...last })
  return [...all.values()].sort((a, b) => b.at - a.at)
}

export function passed(passes: Handed[], open: Set<string>, lit?: string): HTMLElement {
  return el('ul', 'passes', ...passes.map(({ key, at, from, to, back, text, whole, fate }) => {
    const head = el('span', '', el('b', '', `${from} → ${to}`), el('span', back ? 'back' : 'short', text), fate && el('span', 'fate', fate)), time = el('time', '', moment(at, Date.now()))
    if (!whole || whole === text) return el('li', key === lit ? 'lit' : '', el('p', 'pass', time, head))
    // Words that only begin what is under them are not read twice.
    const begins = whole.replace(/\s+/g, ' ').startsWith(text.replace(/…$/, ''))
    const node = el('details', begins ? 'goes-on' : '', el('summary', 'pass', time, head), el('p', 'long', whole))
    node.firstElementChild!.id = `pass-${key}`
    node.open = open.has(key)
    node.ontoggle = () => { if (node.isConnected) node.open ? open.add(key) : open.delete(key) }
    return el('li', key === lit ? 'lit' : '', node)
  }))
}

// ---------- the queue and what was before ----------

// `report`: of one that came by itself, its first line is the title.
export interface Row { id: string, title: string, state: TaskState, note?: string, at: number, report?: string[] }
export function taskRow({ id, title, state, note, at, report }: Row, open: (id: string) => void, ...extra: Child[]): HTMLElement {
  const [dot, word] = STATES[state]
  const mark = el('i', 'dot')
  mark.dataset.state = dot
  const row = button('', 'person', () => open(id))
  row.append(mark, el('span', '', el('b', '', title), ...report ? report.slice(1).map(line => el('span', '', line)) : [note && note !== word && el('span', '', note)], el('time', '', `${word}, ${moment(at, Date.now())}`)))
  return el('li', '', row, ...extra)
}

const rowOf = ({ id, title, state, note, updatedAt }: Task): Row => ({ id, title, state, note, at: updatedAt })
const listOf = (host: Host, crew: string, state = '') => host.api(`/api/tasks?crew=${encodeURIComponent(crew)}&limit=100${state && `&state=${state}`}`) as Promise<Task[]>

/** Tasks that wait for their turn; the graph knows only how many. */
export function queue(host: Host, crew: string, count: () => { queued: number, task?: string }, open: (id: string) => void): Section {
  const node = el('section', 'queued')
  node.hidden = true
  let asked = ''
  return { node, refresh() {
    const { queued, task } = count(), key = `${queued} ${task}`
    if (key === asked) return
    asked = key
    if (!queued) node.hidden = true
    else void listOf(host, crew, 'queued').then(all => {
      if (key !== asked) return
      const rows = all.filter(({ id }) => id !== task).reverse()
      node.hidden = !rows.length
      node.replaceChildren(el('h3', '', tr('В очереди')), el('ul', 'recent', ...rows.map(item => {
        const away = sure(tr('Убрать'), tr('Точно убрать?'), () => host.attempt(() => host.api(`/api/tasks/${encodeURIComponent(item.id)}/stop`, 'POST', {}), tr('Убрал из очереди')))
        away.className = 'small-button'
        return taskRow({ ...rowOf(item), note: undefined }, open, away)
      })))
    }, () => { asked = '' })
  } }
}

/** Everything the crew has ever been asked, read when the owner wants to see it. */
export function allTasks(host: Host, crew: string, open: (id: string) => void): HTMLElement {
  const list = el('div', '', el('p', 'small', tr('Смотрю…')))
  const node = el('details', '', el('summary', '', tr('Все задачи')), list)
  node.ontoggle = () => {
    if (node.open) void listOf(host, crew).then(
      all => list.replaceChildren(all.length ? el('ul', 'recent', ...all.map(task => taskRow(rowOf(task), open))) : el('p', 'small', tr('Задач ещё не было.'))),
      error => list.replaceChildren(el('p', 'small', tr`Не получилось узнать: ${error.message}`)))
  }
  return node
}

// ---------- one result ----------

interface Result { title: string, state: TaskState, note?: string, confirmed?: boolean, criteria: Criterion[], check: string, files?: string[], steps: { who?: string, title: string, state: TaskState, result?: string, note?: string }[] }

/** What was asked, what has come of it and which files have changed. */
export function result(host: Host, id: string, crews: () => GraphCrew[], actions: (task: Task) => Child[]): Section {
  const node = el('div', 'result')
  const head = el('section', 'intro'), body = el('section'), files = el('section'), rest = el('section')
  const path = `/api/tasks/${encodeURIComponent(id)}`
  let state: TaskState = 'done', undone = false, asked = '', shown = '', of: string | undefined
  const crewOf = () => crews().find(({ id }) => id === of)
  const marks = criteria(host, () => ({ id, title: '', state, step: '', startedAt: 0, ...(undone && { undone }) }))
  node.append(head, body, marks.node, files, rest)

  function draw(task: Task, answer: Result): void {
    state = task.state
    of = task.crew
    undone = task.note === UNDONE
    const [dot, word] = STATES[state], crew = crewOf(), unproven = state === 'done' && answer.confirmed === false
    const mark = el('i', 'dot'), chip = el('p', 'chip', mark, unproven ? tr('Проверьте результат') : undone ? tr('Отменена') : word)
    mark.dataset.state = chip.dataset.state = unproven ? 'waiting' : dot
    head.replaceChildren(...[el('h2', '', task.title), crew && button(crew.name, 'up', () => host.choose(crew.id)), chip,
      el('p', 'small', tr`${moment(task.updatedAt, Date.now())}, заняла ${span(task.updatedAt - task.createdAt)}`)].filter(Boolean) as Node[])
    const buttons = actions(task).filter(Boolean)
    // Of a ticket its own words are shown, as when it is accepted: the request is made up for the AI.
    const { ticket } = task, wish = ticket ? `${ticket.title}\n\n${ticket.text}`.trim() : task.prompt.trim()
    body.replaceChildren(...[
      wish !== task.title && el('h3', '', ticket ? tr`Что было в ${ticket.key}` : tr('Вы просили')), wish !== task.title && el('p', 'long asked', wish), ticket && outside(ticket.url, tr('Открыть в Jira')),
      undone ? el('p', '', tr('Файлы снова такие, какими были до неё.')) : task.note && el('h3', '', state === 'done' ? tr('Что вышло') : tr('Почему так')), !undone && task.note && el('p', 'long', task.note),
      buttons.length > 0 && el('div', 'actions', ...buttons),
    ].filter(Boolean) as Node[])
    const { files: paths, steps, check } = answer
    files.replaceChildren(el('h3', '', paths?.length ? tr`${undone ? tr('Менялись') : tr('Изменились')} файлы: ${paths.length}` : tr('Файлы')),
      paths?.length ? el('ul', 'paths', ...paths.map(path => {
        const cut = path.lastIndexOf('/') + 1
        return el('li', '', el('span', '', path.slice(0, cut)), path.slice(cut))
      })) : el('p', '', paths ? tr('Файлы не менялись') : tr('Что изменилось, неизвестно: папка не в git или работа ещё не начиналась')))
    rest.replaceChildren(...[
      steps.length > 0 && el('h3', '', tr('Как делали')),
      steps.length > 0 && el('ul', 'recent', ...steps.map(step => {
        const mark = el('i', 'dot')
        mark.dataset.state = STATES[step.state][0]
        return el('li', '', mark, el('span', '', el('b', '', step.who ?? step.title), el('span', '', step.result ?? step.note ?? STATES[step.state][1])))
      })),
      el('p', 'small', tr`Проверка проекта: ${check}`),
    ].filter(Boolean) as Node[])
    marks.refresh()
  }

  async function read(key: string): Promise<void> {
    try {
      const [{ task }, answer] = await Promise.all([host.api(`${path}?limit=1`), host.api(`${path}/result`)]) as [{ task: Task }, Result]
      const now = JSON.stringify([task, answer])
      if (key !== asked || now === shown) return
      shown = now
      const held = node.contains(document.activeElement)
      draw(task, answer)
      if (held && !node.contains(document.activeElement)) focusOn(node.querySelector('button'))
    } catch (error) {
      asked = ''
      if (!shown) head.replaceChildren(el('h2', '', tr('Итог')), el('p', '', tr`Не получилось открыть: ${(error as Error).message}`))
    }
  }

  return { node, refresh() {
    // One that is over changes only when something is done with it here.
    const seen = crews().flatMap(({ task, recent, inbox }) => [task && { ...task, startedAt: 0 }, ...recent, ...inbox]).find(item => item?.id === id)
    const key = JSON.stringify(seen ?? null)
    if (key !== asked) void read(asked = key)
  } }
}
