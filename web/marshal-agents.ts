import { tr } from './language.ts'
import { button, copy, el, plural, sure } from './parts.ts'
import type { Child } from './parts.ts'
import { askMarshal, isBusy } from './marshal-chat.ts'
import { ago, area, choose, clock, day, empty, field, forget, head, input, main, quiet, rich, strip, tick, typed, write } from './marshal-parts.ts'
import type { Host, Mark } from './marshal-parts.ts'
import type { Outside } from '../src/external.ts'
import { actionOf } from './outside.ts'
import { fileList } from './accept.ts'
import { helperName, helpersOf } from './marshal-map.ts'
import type { Pair } from '../src/reach.ts'
import type { Criterion, FileDiff, FoundProjects, GraphCrew, GraphMember, NodeState, Stop } from '../src/types.ts'
import { span, stateLine, tokensLine, voiceLine } from './graph.ts'

// Every agent on this Mac: the crews, and the sessions the owner has opened himself in other programs. Any two of those can be tied.

const STATES: Record<Outside['state'], [Mark, string]> = { busy: ['now', tr('работает')], idle: ['done', tr('закончил ход')], failed: ['bad', tr('сбой')], stale: ['next', tr('давно молчит')], unknown: ['next', tr('неизвестно')] }
export const sessionName = (row: Outside) => row.title || row.topic || row.project || row.id.slice(row.id.indexOf(':') + 1, 20)
let linking: string | undefined

/** What goes over between two tied sessions. `pair`: they are tied already, and a choice counts at once. */
export function passField(host: Host, ends: string[], pair?: Pair): HTMLElement {
  const now = !pair ? 'main' : !pair.live ? 'none' : pair.every ? 'every' : 'main'
  const change = pair && ((value: string) => void host.attempt(() => host.api(`/api/pairs/${pair.id}`, 'PATCH', passing(value))))
  const claude = ends.some(id => id.startsWith('Claude Code:')) && host.office.ride !== undefined, all = host.office.ride === true && ends.every(id => id.startsWith('Claude Code:'))
  return el('div', 'form', field(tr('Что передавать дальше'), choose(pair ? `pair-${pair.id}` : 'tie-pass', [['main', tr('Только важное')], ['every', tr('Итог каждого хода')], ['none', tr('Ничего')]], now, change),
    all ? tr('Важное отмечает сам агент.') : tr('Важное отмечает сам агент. Ради каждой передачи другая сессия перечитывает всю свою историю, поэтому итог каждого хода быстро съедает лимиты.')),
    claude && tick('ride-on', tr('Claude Code: вместе с моим сообщением'), host.office.ride === true, on => void host.attempt(() => host.api('/api/ride', 'PATCH', { on })),
      tr('Сессия узнаёт новость, когда вы ей напишете, и почти не тратит на неё токены. Включается для всех связанных сессий Claude Code.')))
}
export const passing = (value: string) => ({ live: value !== 'none', every: value === 'every' })

function pairView(host: Host, pair: Pair): HTMLElement {
  const end = (id: string) => { const row = host.office.sessions.find(row => row.id === id); const node = button('', 'end', () => host.open({ kind: 'session', id })); node.append(el('small', '', row?.source ?? id.split(':')[0]), el('b', '', row ? sessionName(row) : tr('сессия закрыта'))); return node }
  const last = host.office.letters.filter(letter => letter.pair === pair.id).at(-1), url = `/api/pairs/${pair.id}`
  return el('article', `tie${pair.live ? ' live' : ''}`, el('div', 'ends', end(pair.a), el('i', 'rope'), end(pair.b)),
    pair.note && el('p', '', pair.note), pair.error && el('p', 'wrong', pair.error),
    last && el('p', 'last', last.state === 'waits' ? last.rides ? tr('Новость ждёт вашего следующего сообщения') : tr('Новость ждёт, пока сессия закончит ход') : last.state === 'going' ? tr('Передаю новость…') : last.state === 'failed' ? tr`Не дошло: ${last.error ?? ''}` : last.rides ? tr`Новость пришла с вашим сообщением, ${ago(last.doneAt ?? last.at)}` : tr`${ago(last.doneAt ?? last.at)}: ${last.answer ?? ''}`),
    el('div', 'acts', quiet(tr('Что передали'), async () => host.open({ kind: 'tie', id: pair.a, to: pair.b })), sure(tr('Разорвать'), tr('Точно разорвать?'), () => host.attempt(() => host.api(url, 'DELETE')))))
}

const standing = (row: Outside) => row.asks ? ['you', tr('Ждёт вашего ответа')] as const : STATES[row.state]
function sessionRow(host: Host, row: Outside, helpers: number): HTMLElement {
  const [mark, words] = standing(row), tied = host.office.pairs.some(({ a, b }) => a === row.id || b === row.id), first = linking === row.id
  const node = strip({ state: mark, sign: row.source ?? '', title: sessionName(row), note: [(row.title || row.topic) && row.project, row.state === 'busy' && actionOf(row) || words, helpers > 0 && plural(helpers, tr('субагент'), tr('субагента'), tr('субагентов')), tied && tr('связана')].filter(Boolean).join(' · '), at: ago(row.updated),
    open: () => { if (!linking) return host.open({ kind: 'session', id: row.id }); if (linking !== row.id) { write('tie-b', row.id); host.draw() } } })
  if (first || typed('tie-b') === row.id) node.classList.add('picked')
  return node
}

export function startLink(host: Host, id: string): void { linking = id; forget('tie-'); host.open(); host.go('agents') }

function linkBar(host: Host): HTMLElement | false {
  if (!linking) return false
  const name = (id: string) => { const row = host.office.sessions.find(row => row.id === id); return row ? `${row.source} · ${sessionName(row)}` : '' }, other = typed('tie-b'), stop = () => { linking = undefined; forget('tie-'); host.draw() }
  return el('section', 'linking', el('p', '', el('b', '', name(linking)), ' ⇄ ', other ? el('b', '', name(other)) : tr('выберите вторую сессию ниже')),
    other && field(tr('Зачем им знать друг о друге'), input('tie-why', '', { hint: tr('Например: первая меняет API, вторая на нём строит витрину') })),
    other && passField(host, [linking, other]),
    el('div', 'acts', other && main(tr('Связать'), () => host.attempt(async () => { await host.api('/api/pairs', 'POST', { a: linking, b: other, note: typed('tie-why'), ...passing(typed('tie-pass')) }); stop() }, tr('Связал'))), button(tr('Отмена'), '', stop)))
}

const crewState = (crew: GraphCrew): Mark => crew.state === 'you' ? 'you' : crew.state === 'failed' ? 'bad' : isBusy(crew) ? 'now' : 'next'
export const crewNote = (crew: GraphCrew) => crew.locked ? tr('закрыт, пока вы не разрешите') : crew.task && (isBusy(crew) || crew.state === 'you') ? [crew.task.title, crew.task.step].filter(Boolean).join(' · ') : crew.queued ? tr`в очереди ${crew.queued}` : crew.duty || tr('свободна')

/** The sessions of the owner by the time of their last word: the ones at work now, then today, yesterday and earlier. */
export function sessionGroups(rows: Outside[], now = Date.now()): [string, Outside[]][] {
  const groups: [string, Outside[]][] = [[tr('Сейчас'), []], [tr('Сегодня'), []], [tr('Вчера'), []], [tr('Раньше'), []]]
  const today = new Date(now).setHours(0, 0, 0, 0)
  for (const row of rows) {
    const days = Math.round((new Date(row.updated).setHours(0, 0, 0, 0) - today) / 86400_000)
    groups[row.state === 'busy' ? 0 : days >= 0 ? 1 : days === -1 ? 2 : 3][1].push(row)
  }
  return groups.filter(([, list]) => list.length > 0).map(([word, list]) => [word, list.sort((a, b) => b.updated - a.updated)])
}

export function agentsView(host: Host): Child[] {
  const { office, graph } = host, find = typed('agents-find').toLowerCase(), helpers = new Map<string, number>()
  for (const { parent } of office.sessions) if (parent) helpers.set(parent, (helpers.get(parent) ?? 0) + 1)
  const away = office.sessions.filter(row => row.hidden && !row.parent), bring = (ids: string[], on: boolean) => () => void host.attempt(() => host.api('/api/hidden', 'POST', { ids, on }))
  const rows = office.sessions.filter(row => !row.parent && !row.hidden && (!find || `${row.source} ${row.title} ${row.topic ?? ''} ${row.project} ${row.model}`.toLowerCase().includes(find))).sort((a, b) => Number(b.state === 'busy') - Number(a.state === 'busy') || b.updated - a.updated)
  const box = input('agents-find', '', { hint: tr('Проект, название, программа'), type: 'search' }), most = typed('agents-all') ? 200 : 12
  box.ariaLabel = tr('Найти сессию')
  box.addEventListener('input', host.draw)
  const shown: Child[] = []
  let last = ''
  for (const [group, row] of sessionGroups(rows).flatMap(([group, list]) => list.map(row => [group, row] as const)).slice(0, most)) {
    if (group !== last) { last = group; shown.push(el('h3', '', group)) }
    shown.push(sessionRow(host, row, helpers.get(row.id) ?? 0))
  }
  return [head(tr('Все агенты'), tr('То же, что на карте, но списком и за всё время.'), button(tr('На карту'), '', () => host.go('map'))),
    linkBar(host),
    office.pairs.length > 0 && !linking && el('section', 'part', el('h2', '', tr('Связаны')), el('div', 'ties', ...office.pairs.map(pair => pairView(host, pair)))),
    !linking && el('section', 'part', el('h2', '', tr('Команды проектов')), ...graph.crews.map(crew => strip({ state: crewState(crew), sign: '', title: crew.name, note: crewNote(crew), marks: crew.members.filter(({ state }) => state !== 'idle').map(({ state }) => state === 'done' ? 'done' : state === 'working' || state === 'checking' ? 'now' : state === 'you' ? 'you' : state === 'failed' ? 'bad' : 'next'), open: () => host.open({ kind: 'crew', id: crew.id }) })),
      !graph.crews.length && empty(tr('Команд пока нет'), tr('Команда появится вместе с первым проектом.'), button(tr('Добавить проект'), 'main', () => host.open({ kind: 'project' })))),
    el('section', 'part', el('header', '', el('h2', '', tr('Ваши сессии')), box), ...shown,
      rows.length > most && button(tr`Показать ещё ${rows.length - most}`, 'text', () => { write('agents-all', 'yes'); host.draw() }),
      !rows.length && el('p', 'none', find ? tr('Ничего не нашлось.') : tr('Запустите Claude Code, Codex или OpenCode в любой папке, и сессия появится здесь.'))),
    away.length > 0 && !linking && el('section', 'part', fold(tr`Скрытые: ${away.length}`, false, button(tr('Вернуть все'), 'text', bring(away.map(({ id }) => id), false)),
      ...away.map(row => el('div', 'put-away', sessionRow(host, row, 0), button(tr('Вернуть'), '', bring([row.id], false))))))]
}

// ---------- panels ----------

const COMMANDS: Record<string, [install: string, login: string]> = { 'Claude Code': ['npm install -g @anthropic-ai/claude-code', 'claude auth login'], Codex: ['npm install -g @openai/codex', 'codex login'] }
/** Instead of a field for the answer, when nothing can be written into the sessions of this program from here. The fold of how to answer stands only in the first card of the program. */
export function muteNote({ office }: Host, { source = '' }: Outside, help = true): HTMLElement | undefined {
  const why = office.mute?.[source], commands = COMMANDS[source]
  if (!why || !commands) return
  const note = el('div', 'mute', el('p', '', tr`Ответьте в самом приложении: отсюда в ${source} пока не написать.`))
  if (!help) return note
  note.append(foldAs(`mute-${source}`, tr('Как отвечать отсюда'), false, el('p', '', why === 'missing' ? tr('Выполните в терминале по очереди. Страница сама заметит через минуту.') : tr('Выполните в терминале. Страница сама заметит через минуту.')),
    ...commands.slice(why === 'missing' ? 0 : 1).map(command => el('code', '', command, copy(command)))))
  return note
}

const foldAs = (key: string, ...rest: Parameters<typeof fold>) => { const node = fold(...rest); node.dataset.fold = key; return node }
function fold(title: string, open: boolean, ...children: Child[]): HTMLElement {
  const node = el('details', 'helpers', el('summary', '', title), ...children)
  node.open = open
  return node
}

type Entry = { at: number, kind: string, text: string }
/** What was said, in full, and what was done between, one line for all of it. */
function talk(entries: Entry[], id: string): HTMLElement[] {
  const found: HTMLElement[] = []
  let steps: Entry[] = []
  const flush = () => {
    const last = steps.findLast(({ kind }) => kind === 'tool'), count = steps.filter(({ kind }) => kind === 'tool').length
    // An answer whose question is not here says nothing.
    if (steps.some(({ kind }) => kind !== 'tool_end')) {
      const node = fold([count ? plural(count, tr('действие'), tr('действия'), tr('действий')) : tr('Заметки'), last && actionOf({ tool: last.text.split(':')[0] })].filter(Boolean).join(' · '), false, ...steps.map(({ kind, text }) => el('p', `tool${kind === 'tool' ? '' : ' got'}`, text.slice(0, 300))))
      node.className = 'moves'
      node.dataset.fold = `steps-${id}-${steps[0]!.at}`
      found.push(node)
    }
    steps = []
  }
  for (const entry of entries) {
    if (entry.kind !== 'user' && entry.kind !== 'text') { steps.push(entry); continue }
    flush()
    found.push(entry.kind === 'user' ? el('div', 'word owner', rich(entry.text)) : el('div', 'word', rich(entry.text)))
  }
  flush()
  return found
}
let read: { id: string, updated: number, entries?: Entry[], error?: string } | undefined

export function sessionPanel(host: Host, id: string): Child[] | undefined {
  const row = host.office.sessions.find(row => row.id === id)
  if (!row) return
  if (read?.id !== id || read.updated !== row.updated) {
    const now = read = { id, updated: row.updated, entries: read?.id === id ? read.entries : undefined } as NonNullable<typeof read>
    void host.api(`/api/outside/${encodeURIComponent(id)}`).then(({ entries }) => { now.entries = entries }, error => { now.error = error.message }).then(() => { if (read === now) host.draw() })
  }
  const silent = muteNote(host, row), say = `session-${id}`, [mark, words] = standing(row), letters = host.office.letters.filter(({ to, by, state }) => to === id && by !== 'pair' && state !== 'done')
  const list = el('div', 'script', ...talk(read.entries ?? [], id),
    !read.entries && el('p', 'none', read.error ?? tr('Читаю сессию…')), read.entries?.length === 0 && el('p', 'none', tr('Здесь ещё ничего не сказано.')))
  Object.assign(list.dataset, { scroll: 'script', end: '' })
  const parent = row.parent && host.office.sessions.find(other => other.id === row.parent), helpers = helpersOf(host.office.sessions, id), busy = helpers.filter(({ state }) => state === 'busy').length
  if (parent) return [
    el('header', '', el('small', '', [tr('Субагент'), row.agent, row.model].filter(Boolean).join(' · ')), el('h2', '', helperName(row)), el('p', mark === 'now' ? 'go' : '', `${words} · ${ago(row.updated)}`),
      el('div', 'acts links', button(tr`Главный: ${sessionName(parent)}`, 'text', () => host.open({ kind: 'session', id: parent.id })))),
    list, el('p', 'none', tr('Субагенту пишет только его главный агент. Напишите главному, и он передаст.')),
  ]
  return [
    el('header', '', el('small', '', [row.source, row.project, row.model].filter(Boolean).join(' · ')), el('h2', '', sessionName(row)), el('p', mark === 'now' ? 'go' : '', `${words} · ${ago(row.updated)}`),
      el('div', 'acts links', host.office.ai.now !== undefined && button(tr('Пересказать'), 'text', () => void askMarshal(host, tr`Прочитай сессию ${id} и перескажи коротко: что просили, что вышло, что осталось`).then(sent => { if (sent) { host.open(); host.go('marshal') } })), !silent && button(tr('Связать с другой'), 'text', () => startLink(host, id)),
        button(row.hidden ? tr('Вернуть на карту') : tr('Скрыть с карты'), 'text', () => void host.attempt(() => host.api('/api/hidden', 'POST', { ids: [id], on: !row.hidden })).then(done => { if (done && !row.hidden) host.open() })))),
    helpers.length > 0 && foldAs(`helpers-${id}`, busy ? tr`Субагенты: ${helpers.length}, работают ${busy}` : tr`Субагенты: ${helpers.length}`, false, ...helpers.slice(0, 40).map(helper =>
      strip({ state: STATES[helper.state][0], sign: '', title: helperName(helper), note: [STATES[helper.state][1], helper.state === 'busy' && actionOf(helper)].filter(Boolean).join(' · '), at: ago(helper.updated), open: () => host.open({ kind: 'session', id: helper.id }) }))),
    list, ...letters.map(({ text, state, error, id }) => el('div', 'letter', el('p', '', text.slice(0, 300)), el('small', state === 'failed' ? 'wrong' : '', state === 'waits' ? tr('Уйдёт, как только сессия закончит ход') : state === 'going' ? tr('Отвечает…') : tr`Не дошло: ${error ?? ''}`), state !== 'going' && button(tr('Убрать'), 'text', () => void host.attempt(() => host.api(`/api/letters/${id}`, 'DELETE'))))),
    silent ?? el('div', 'foot', field(tr('Написать в сессию'), area(say, '', { rows: 2 }), tr('Ответ появится здесь. Если сессия открыта в терминале, там его видно после повторного входа.')), el('div', 'acts', main(tr('Отправить'), () => host.attempt(async () => { await host.api(`/api/outside/${encodeURIComponent(id)}`, 'POST', { text: typed(say) }); forget(say) })))),
  ]
}

const proofs = new Set<string>()
/** How a condition was checked. Of one that is met a line is enough until it is pressed, or what has changed and the buttons are far below. */
function proof(host: Host, met: boolean, key: string, how: string): HTMLElement {
  if (!met) return el('p', '', how)
  const node = button(how, 'proof', () => { if (!proofs.delete(key)) proofs.add(key); host.draw() })
  node.ariaExpanded = String(proofs.has(key))
  return node
}

interface Told { title: string, state: string, note?: string, answer?: string, at: number, criteria: Criterion[], files?: FileDiff[], stops: Stop[], crew?: string, undone?: true, undoable?: true }
let result: { id: string, at: number, told?: Told, error?: string } | undefined
const opened = new Set<string>(), openedFiles = new Set<string>()
let looked: { crew: string, step: string } | undefined, work: { id: string, at: number, entries?: Entry[], error?: string } | undefined
const MARK: Partial<Record<NodeState, string>> = { done: 'done', working: 'now', checking: 'now', you: 'you', failed: 'bad' }

/** What he is at now; who has said nothing for long does not seem busy. */
export function nowLine(member: GraphMember | undefined, now = Date.now()): string | undefined {
  const state = member && stateLine(member, now)
  return state?.startsWith(tr('Молчит')) ? state : voiceLine(member?.voice) ?? member?.doing
}
/** The way of a task from hand to hand: what came out of each part, and by a click all that was done in it. */
function stages(host: Host, crew: GraphCrew): Child {
  const stops = crew.task?.course?.stops
  if (stops?.length) return way(host, crew.id, stops, crew.members)
  return el('ol', 'steps', ...crew.members.filter(({ state, role }) => state !== 'idle' || role !== 'builder').map(member => el('li', member.state === 'done' ? 'done' : member.state === 'working' || member.state === 'checking' ? 'now' : member.state === 'you' ? 'you' : member.state === 'failed' ? 'bad' : 'next', el('b', '', member.title), el('small', '', [member.doing ?? member.result ?? MEMBER[member.state], member.agent && (member.model && member.model !== member.agent ? `${member.agent} · ${member.model}` : member.agent)].filter(Boolean).join(' · ')))))
}
function way(host: Host, key: string, stops: Stop[], members: GraphMember[] = []): Child {
  const now = stops.find(({ state }) => state === 'working' || state === 'checking')
  return el('ol', 'steps', ...stops.map(stop => {
    const member = members.find(({ id }) => id === stop.member), runs = stop === now, whole = !['plan', 'check', 'review', 'accept'].includes(stop.id), open = looked?.crew === key && looked.step === stop.id
    const about = [stop.kind === 'plan' || stop.kind === 'build' ? stop.who : '', runs && stop.since ? span(Date.now() - stop.since) : stop.ms ? span(stop.ms) : '', tokensLine(stop.spent)].filter(Boolean).join(' · ')
    const line = runs ? nowLine(member) ?? stop.line : stop.line
    return el('li', MARK[stop.state] ?? 'next', whole && stop.state !== 'next' ? button(stop.title, 'text', () => { looked = open ? undefined : { crew: key, step: stop.id }; host.draw() }) : el('b', '', stop.title),
      about && el('small', '', about), line && el('p', '', line), open && record(host, stop.id))
  }))
}
function record(host: Host, id: string): HTMLElement {
  if (work?.id !== id || work.at < Date.now() - 4000) {
    const now = work = { id, at: Date.now(), entries: work?.id === id ? work.entries : undefined } as NonNullable<typeof work>
    void host.api(`/api/tasks/${encodeURIComponent(id)}?limit=400`).then(({ journal }) => { now.entries = journal }, error => { now.error = error.message }).then(() => { if (work === now) host.draw() })
  }
  const list = el('div', 'script', ...talk(work.entries ?? [], `step-${id}`), !work.entries && el('p', 'none', work.error ?? tr('Читаю…')), work.entries?.length === 0 && el('p', 'none', tr('Здесь ещё ничего не сказано.')))
  Object.assign(list.dataset, { scroll: `step-${id}`, end: '' })
  return list
}

const MEMBER: Record<string, string> = { working: tr('работает'), checking: tr('проверяет'), next: tr('следующий'), waiting: tr('ждёт'), you: tr('ждёт вас'), failed: tr('сбой'), done: tr('готово'), idle: tr('свободен') }
/** All that is left of a task: what came out, what has changed, and the work of each. */
export function workPanel(host: Host, id: string): Child[] {
  if (result?.id !== id || result.at < Date.now() - 15_000) {
    const now = result = { id, at: Date.now(), told: result?.id === id ? result.told : undefined } as NonNullable<typeof result>
    void host.api(`/api/tasks/${encodeURIComponent(id)}/work`).then(told => { now.told = told }, error => { now.error = error.message }).then(() => { if (result === now) host.draw() })
  }
  const { told, error } = result
  if (!told) return [el('p', 'none', error ?? tr('Читаю…'))]
  const { title, note, answer, criteria, files, stops, state, undone, undoable } = told, say = `work-${id}-say`, over = ['done', 'failed', 'stopped'].includes(state), again = () => { result = undefined }
  const crew = host.graph.crews.find(crew => crew.id === told.crew)
  return [
    el('header', '', crew && button(crew.name, 'text', () => host.open({ kind: 'crew', id: crew.id })), el('h2', '', title), el('p', state === 'failed' ? 'wrong' : '', note), el('small', '', ago(told.at))),
    criteria.length > 0 && el('ul', 'signs', ...criteria.map(({ text, met, how }) => el('li', met === 'yes' ? 'done' : met === 'no' ? 'bad' : 'next', el('b', '', text), how && proof(host, met === 'yes', `${id} ${text}`, how)))),
    files && el('section', 'part files', el('h3', '', tr('Что изменилось')), fileList(files, opened, id, openedFiles)),
    stops.length > 0 && el('section', 'part', el('h3', '', tr('Кто что делал')), way(host, id, stops)),
    answer && foldAs(`answer-${id}`, tr('Весь ответ команды'), false, rich(answer)),
    undone && el('p', 'hint', tr('Файлы снова такие, какими были')),
    over && crew && !crew.locked && !undone && el('div', 'foot', field(tr('Что доделать'), area(say, '', { rows: 2, hint: tr('Та же команда продолжит с этого места') })),
      el('div', 'acts', main(tr('Доделать'), () => host.attempt(async () => { await host.api(`/api/tasks/${encodeURIComponent(id)}/say`, 'POST', { text: typed(say) }); forget(say); again() }, tr('Передал'))),
        undoable && !!files?.length && sure(tr('Вернуть как было'), tr('Вернуть файлы, какими были?'), () => host.attempt(async () => { await host.api(`/api/tasks/${encodeURIComponent(id)}/undo`, 'POST'); again() }, tr('Файлы снова такие, какими были'))))),
  ]
}

export function crewPanel(host: Host, id: string): Child[] | undefined {
  const crew = host.graph.crews.find(crew => crew.id === id)
  if (!crew) return
  const say = `crew-${id}-say`, { task } = crew, busy = task && (isBusy(crew) || crew.state === 'you'), plans = (host.graph.sources ?? []).filter(({ crew }) => crew === id)
  const send = (fresh: boolean) => host.attempt(async () => {
    await (fresh ? host.api('/api/tasks', 'POST', { crew: id, prompt: typed(say) }) : host.api(`/api/tasks/${encodeURIComponent(task!.id)}/say`, 'POST', { text: typed(say) }))
    forget(say)
  }, fresh ? tr('Задача у команды') : tr('Передал'))
  return [
    el('header', '', crew.project !== crew.name && el('small', '', crew.project), el('h2', '', crew.name), crew.duty && el('p', '', crew.duty), crew.locked && el('p', 'need', crew.locked)),
    crew.locked && el('div', 'acts', button(tr('Кому можно отдавать код'), 'main', () => host.open({ kind: 'setup', id }))),
    busy && el('section', 'part', el('h3', '', task.title), el('p', '', task.step)),
    task && !busy && el('section', 'part', button(task.title, 'text', () => host.open({ kind: 'work', id: task.id })), task.note && el('p', '', task.note)),
    stages(host, crew),
    !crew.locked && el('div', 'foot', field(busy ? tr('Сказать команде') : tr('Новая задача'), area(say, '', { rows: 3, hint: busy ? tr('Уточнение к этой задаче или новая задача') : tr('Что сделать') })),
      el('div', 'acts', main(busy ? tr('Уточнить') : tr('Отдать'), () => send(!busy)), busy && quiet(tr('Новой задачей'), () => send(true)), busy && sure(tr('Остановить'), tr('Точно остановить?'), () => host.attempt(() => host.api(`/api/tasks/${encodeURIComponent(task.id)}/stop`, 'POST', {}))))),
    crew.inbox.length > 0 && el('section', 'part', el('h3', '', tr('Ждёт вас')), ...crew.inbox.map(({ id, title, note, asks }) => strip({ state: 'you', sign: '', title, note, open: () => asks ? host.go('you') : host.open({ kind: 'accept', id }) }))),
    plans.length > 0 && el('section', 'part', el('h3', '', tr('По расписанию')), ...plans.map(({ name, how, nextAt }) => strip({ state: 'next', sign: nextAt ? day(nextAt) : '', title: name, note: how, open: () => host.go('time') }))),
    crew.recent.length > 0 && el('section', 'part', el('h3', '', tr('Недавно')), ...crew.recent.slice(0, 6).map(({ id, title, state, note, at }) => strip({ state: state === 'done' ? 'done' : state === 'failed' ? 'bad' : 'next', sign: '', title, note, at: ago(at), open: () => host.open({ kind: 'work', id }) }))),
    button(tr('Настройки команды'), 'text', () => host.open({ kind: 'setup', id })),
  ]
}

let found: FoundProjects | undefined, looking = false
/** The folders with code on this Mac that have no crew yet, the last used first. */
export function folders(host: Host): FoundProjects['items'] | undefined {
  if (!found && !looking) { looking = true; void host.api('/api/projects').then(answer => { found = answer }, () => { found = { items: [], places: [] } }).then(() => { looking = false; host.draw() }) }
  const used = new Set(host.graph.crews.map(({ project }) => project))
  return found?.items.filter(({ name }) => !used.has(name))
}
/** The form of a new project with its folder already chosen. */
export function takeFolder(host: Host, path: string, name: string): void { write('project-path', path); write('project-name', name); host.open({ kind: 'project' }) }

export function projectPanel(host: Host): Child[] {
  const free = folders(host)
  const path = typed('project-path'), take = (to: string, name: string) => { write('project-path', to); write('project-name', name); host.draw() }
  return [
    el('header', '', el('h2', '', tr('Новый проект')), el('p', '', tr('У папки появится своя команда: ведущий, исполнители и проверяющий.'))),
    el('div', 'acts', quiet(tr('Выбрать папку…'), () => host.attempt(async () => { const { place } = await host.api('/api/pick', 'POST', {}); if (place) take(place.path, place.name) }))),
    path ? el('div', '', el('p', 'path', path), field(tr('Имя команды'), input('project-name')), field(tr('О чём проект'), input('project-duty', '', { hint: tr('не обязательно') })),
      el('div', 'acts', main(tr('Создать команду'), () => host.attempt(async () => { const duty = typed('project-duty').trim(); const { id } = await host.api('/api/crews', 'POST', { project: path, name: typed('project-name'), ...(duty && { duty }) }); forget('project-'); host.open({ kind: 'crew', id }) }, tr('Команда готова'))), button(tr('Другая папка'), '', () => { forget('project-'); host.draw() })))
      : el('section', 'part', el('h3', '', tr('Недавние папки')), ...(free ?? []).slice(0, 12).map(({ path, name, where, at }) => strip({ state: 'next', sign: '', title: name, note: where, at: at ? ago(at) : undefined, open: () => take(path, name) })), !free && el('p', 'none', tr('Ищу проекты…')), free?.length === 0 && el('p', 'none', tr('Ничего не нашлось, выберите папку сами.'))),
  ]
}
