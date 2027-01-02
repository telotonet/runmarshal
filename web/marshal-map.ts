import { tr } from './language.ts'
import { mountGraph, tokensLine } from './graph.ts'
import type { GraphView, MenuTarget, Placed } from './graph.ts'
import { button, el, plural, sure } from './parts.ts'
import type { Child } from './parts.ts'
import { isBusy, missed, sendWord } from './marshal-chat.ts'
import { passField, passing, sessionName } from './marshal-agents.ts'
import { ago, area, empty, field, fill, forget, input, main, quiet, rich, typed } from './marshal-parts.ts'
import type { Host, Panel } from './marshal-parts.ts'
import { closeMenu, openMenu } from './menu.ts'
import type { Item } from './menu.ts'
import { actionOf } from './outside.ts'
import { door } from './kept.ts'
import type { Outside } from '../src/external.ts'
import type { Letter, Pair } from '../src/reach.ts'
import type { Graph, GraphCrew, GraphMember, NodeState } from '../src/types.ts'

// The map: every agent of this Mac at once. A session with its helpers is drawn as a crew is: who leads, and who works for him.

const SESSION = 'session:', SAY = 'map-say', HOUR = 3600_000, MOST = 12
const SPANS: [hours: string, title: string][] = [['0', tr('Сейчас')], ['3', tr('3 часа')], ['24', tr('Сутки')]]
const STATES: Record<Outside['state'], NodeState> = { busy: 'working', idle: 'done', failed: 'failed', stale: 'waiting', unknown: 'done' }

export const helperName = (row: Outside) => row.title || row.agent || tr('Субагент')

/** All under a session, the helpers of its helpers too. Those at work first, then the last ones. */
export function helpersOf(rows: Outside[], id: string): Outside[] {
  const found = new Map<string, Outside>(), look = (parent: string) => { for (const row of rows) if (row.parent === parent && row.id !== id && !found.has(row.id)) { found.set(row.id, row); look(row.id) } }
  look(id)
  return [...found.values()].sort((a, b) => Number(b.state === 'busy') - Number(a.state === 'busy') || b.updated - a.updated)
}

function crewOf(row: Outside, helpers: Outside[], folded: number): GraphCrew {
  const waits = row.state !== 'busy' && helpers.some(({ state }) => state === 'busy'), asks = !waits && row.asks, state = waits ? 'working' : asks ? 'you' : STATES[row.state]
  const person = (row: Outside, more: Pick<GraphMember, 'id' | 'role' | 'title' | 'state'>, doing = row.state === 'busy' ? actionOf(row) : undefined): GraphMember =>
    ({ duty: '', ...more, ...(row.model && { model: row.model }), ...(doing && { doing }), ...(row.state === 'busy' && { signalAt: row.updated }) })
  return {
    id: SESSION + row.id, name: sessionName(row), project: row.project, duty: '', exclude: [], agents: [], state, queued: 0, recent: [], inbox: [], edges: [],
    members: [{ ...person(row, { id: 'lead', role: 'lead', title: row.source ?? '', state }, waits ? tr('ждёт субагентов') : asks ? tr`Спрашивает: ${asks}` : undefined), ...(folded > 0 && state === 'done' && { result: tr`субагентов: ${folded}` })},
      // One that has stopped halfway asks for nothing: its session has gone on without it.
      ...helpers.slice(0, MOST).map(helper => person(helper, { id: helper.id, role: 'builder', title: helperName(helper), state: helper.state === 'stale' ? 'idle' : STATES[helper.state] }))],
  }
}

const between = (hours: number) => Math.min(3, Math.max(0.5, hours))

/** What the map shows: all crews, the sessions at work, the tied ones, and those that were at work within `hours`. */
export function mapGraph(graph: Graph, rows: Outside[], pairs: Pair[], hours: number, now = Date.now()): Graph {
  const tied = new Set(pairs.flatMap(({ a, b }) => [a, b])), ids = new Set(rows.map(({ id }) => id))
  const crews = rows.filter(({ parent, hidden }) => !hidden && (!parent || !ids.has(parent))).flatMap(row => {
    // Of what is long over only its session is left, or a day would not fit on the map.
    const all = helpersOf(rows, row.id), helpers = all.filter(({ state, updated }) => state === 'busy' || now - updated < between(hours) * HOUR)
    return row.asks || [row, ...helpers].some(({ state, updated }) => state === 'busy' || now - updated < hours * HOUR) || tied.has(row.id) ? [crewOf(row, helpers, all.length - helpers.length)] : []
  })
  const shown = new Set(crews.map(({ id }) => id))
  return {
    ...graph, crews: [...graph.crews, ...crews], spare: { ais: [], relays: [] },
    links: [...graph.links, ...pairs.filter(({ a, b }) => shown.has(SESSION + a) && shown.has(SESSION + b)).flatMap(({ id, a, b, note, live, sent }) => [[a, b], [b, a]].map(([from, to], back) => ({
      // Both know of each other, so there is a link each way.
      id: `pair:${id}${back ? ':back' : ''}`, from: SESSION + from, to: SESSION + to, ...(note && !back && { note }), ...(sent.length > 0 && { at: sent.at(-1)! }), ...(!live && { quiet: true as const }) })))],
  }
}

// Where everything stands, for this browser. A crew by its id, its people by how far they are from its lead, and when it was last seen.
const PLACES = 'map-places', FORGET = 30 * 24 * HOUR
type Spots = Record<string, [x: number, y: number, hand?: 1]>
interface Kept { spots: Spots, seen: Record<string, number> }
const crewIn = (id: string) => id.split('/')[0]!
let known: Kept | undefined
function places(): Kept {
  if (known) return known
  try { const { spots, seen } = JSON.parse(door.get(PLACES) ?? '') as Kept; known = { spots: { ...spots }, seen: { ...seen } } } catch { known = { spots: {}, seen: {} } }
  return known
}
function keepPlaces({ placed, stood }: Placed, crews: string[]): void {
  const { spots, seen } = places(), now = Date.now(), round = ([x, y]: [number, number]): [number, number] => [Math.round(x), Math.round(y)]
  for (const [id, at] of Object.entries(stood)) spots[id] = round(at)
  for (const [id, at] of Object.entries(placed)) spots[id] = [...round(at), 1]
  for (const id of crews) seen[id] = now
  for (const id of Object.keys(spots)) if (now - (seen[crewIn(id)] ?? now) > FORGET) delete spots[id]
  door.set(PLACES, JSON.stringify({ spots, seen }))
}

let stage: HTMLElement | undefined, view: GraphView | undefined, was = '', picked: string[] = [], opened: string | undefined, shown: string[] = [], watch: MutationObserver | undefined, count = ''
const sessionOf = (id: string) => id.startsWith(SESSION) ? id.slice(SESSION.length) : undefined
const nameOf = (host: Host, id: string) => { const session = sessionOf(id), row = host.office.sessions.find(({ id }) => id === session); return row ? sessionName(row) : host.graph.crews.find(crew => crew.id === id)?.name ?? '' }

function mount(host: Host): HTMLElement {
  const box = el('div', 'graph')
  box.tabIndex = 0
  stage = el('div', 'stage', el('header', 'over'), el('div', 'field-of', box, el('div', 'blank')), el('footer', 'under'))
  watch = new MutationObserver(() => {
    // Once all stand still, each has a place of his own, and whoever comes later looks for a free one.
    if (!box.dataset.still || !shown.length || !view) return
    const { spots } = places()
    if (shown.some(id => !spots[id])) view.keep()
  })
  watch.observe(box, { attributeFilter: ['data-still'] })
  view = mountGraph(box, {
    onPlaced: spots => keepPlaces(spots, shown),
    onMenu: (target, at) => menu(host, target, at),
    spare: false, past: true, grid: 'dots', shown: { words: true, helpers: true, passes: true, tokens: false, motion: true },
    onSelect(id) {
      if (!id) { if (host.panel && ['session', 'crew', 'tie'].includes(host.panel.kind)) host.open(); return }
      const at = id.indexOf('/'), crew = at < 0 ? id : id.slice(0, at), member = at < 0 ? '' : id.slice(at + 1), session = sessionOf(crew)
      opened = id
      host.open(session === undefined ? { kind: 'crew', id: crew } : { kind: 'session', id: member && member !== 'lead' ? member.split('#')[0]! : session })
    },
    onPick(ids) { picked = [...new Set(ids.map(id => id.split('/')[0]!))]; host.draw() },
    onLink(from, to) {
      const a = sessionOf(from), b = sessionOf(to)
      if (a !== undefined && b !== undefined) { forget('tie-'); return host.open({ kind: 'tie', id: a, to: b }) }
      if (a !== undefined || b !== undefined) return host.tell(tr('Связать можно две сессии или две команды'), true)
      void host.attempt(() => host.api('/api/links', 'POST', { from, to }), tr('Связал. Теперь они в курсе дел друг друга'))
    },
    onUnlink: ids => unlink(host, ids),
  })
  return stage
}

const unlink = (host: Host, ids: string[]) => void host.attempt(async () => { for (const id of ids.filter(id => !id.endsWith(':back'))) await host.api(id.startsWith('pair:') ? `/api/pairs/${id.slice(5)}` : `/api/links/${encodeURIComponent(id)}`, 'DELETE') }, tr('Связи больше нет'))
const hide = (host: Host, ids: string[], on = true) => host.attempt(() => host.api('/api/hidden', 'POST', { ids, on }), on ? tr('Скрыл. Вернуть можно в «Агентах»') : tr('Вернул'))

function rearrange(): void {
  const { spots } = places()
  for (const id of Object.keys(spots)) if (shown.includes(crewIn(id))) delete spots[id]
  door.set(PLACES, JSON.stringify(places()))
  view?.rearrange()
}

function menu(host: Host, { kind, ids }: MenuTarget, at: { x: number, y: number }): void {
  const crews = [...new Set(ids.map(crewIn))], sessions = crews.flatMap(id => sessionOf(id) ?? []), [first] = crews, ended = finished(host)
  const open = (id: string) => { const session = sessionOf(id); host.open(session === undefined ? { kind: 'crew', id } : { kind: 'session', id: session }) }
  if (kind === 'link') {
    const pair = host.office.pairs.find(({ id }) => ids.includes(`pair:${id}`))
    return pair ? host.open({ kind: 'tie', id: pair.a, to: pair.b }) : openMenu(tr('Связь'), [[{ text: tr('Убрать связь'), ask: tr('Точно разорвать?'), run: () => unlink(host, ids) }]], at)
  }
  const groups: Item[][] = ['empty', 'area', 'service'].includes(kind) || !first ? [
    [{ text: tr('Показать всех'), run: () => view?.fit() }, { text: tr('Расставить заново'), hint: tr('Забудет места, которые вы выбрали'), run: rearrange }],
    [{ text: tr('Скрыть закончившие'), ...(ended.length ? {} : { off: tr('Никто ещё не закончил') }), run: () => void hide(host, ended) }, { text: tr('Внешний вид'), run: () => host.go('look') }],
  ] : [
    ...(crews.length === 1 ? [[{ text: tr('Открыть'), run: () => open(first) }]] : []),
    ...(sessions.length === 2 ? [[{ text: tr('Связать'), run: () => { forget('tie-'); host.open({ kind: 'tie', id: sessions[0]!, to: sessions[1]! }) } }]] : []),
    ...(sessions.length ? [[{ text: sessions.length > 1 ? tr`Скрыть с карты: ${sessions.length}` : tr('Скрыть с карты'), hint: tr('Сама сессия останется на месте'), run: () => void hide(host, sessions) }]] : []),
    ...(!sessions.length && crews.length === 1 ? [[{ text: tr('Настройки команды'), run: () => host.open({ kind: 'setup', id: first }) }]] : []),
  ]
  if (groups.length) openMenu(crews.length > 1 ? tr`Выбрано: ${crews.length}` : first && groups.length && kind !== 'empty' ? nameOf(host, first) : tr('Карта'), groups, at)
}
const finished = (host: Host) => shown.flatMap(id => { const session = sessionOf(id), rows = host.office.sessions; return session !== undefined && ![...rows.filter(row => row.id === session), ...helpersOf(rows, session)].some(({ state, asks }) => state === 'busy' || asks) ? [session] : [] })

export function leaveMap(): void {
  watch?.disconnect()
  if (stage) closeMenu()
  view?.destroy()
  stage?.remove()
  stage = view = opened = watch = undefined
  shown = []
  was = ''
  picked = []
}

export function drawMap(host: Host, place: HTMLElement): void {
  if (!stage) { place.replaceChildren(mount(host)) }
  const [over, middle, under] = stage!.children as unknown as HTMLElement[], blank = middle!.lastElementChild as HTMLElement, { sessions, pairs } = host.office, hours = Number(door.get('map-hours') ?? 3)
  const graph = mapGraph(host.graph, sessions, pairs, hours), key = JSON.stringify({ ...graph, at: 0, places: 0 })
  shown = graph.crews.map(({ id }) => id)
  graph.places = { ...graph.places, ...places().spots }
  if (key !== was) { was = key; view!.update(graph) }
  if (opened && !host.panel) { opened = undefined; view!.select(undefined) }
  picked = picked.filter(id => graph.crews.some(crew => crew.id === id))
  const busy = graph.crews.filter(isBusy).length, helpers = sessions.filter(({ state, parent, hidden }) => parent && state === 'busy' && !hidden).length, away = sessions.filter(({ hidden, parent }) => hidden && !parent).length, done = graph.crews.filter(({ state }) => state === 'done').length
  const news = host.away ? missed(host).length : 0, redraw = () => drawMap(host, place)
  stage!.classList.toggle('thinks', host.office.words.some(({ thinking }) => thinking))
  const words = busy ? plural(busy, tr('агент работает'), tr('агента работают'), tr('агентов работают')) : tr('Все отдыхают'), [, digits = '', after = ''] = /^(\d*)(.*)$/.exec(words)!, number = el('span', digits !== count ? 'roll' : '', digits)
  blank.hidden = graph.crews.length > 0
  fill(blank, [empty(tr('Сейчас никто не работает'), tr('Запустите Claude Code, Codex или OpenCode в любой папке, и агент появится здесь. Или добавьте проект, и над ним будет работать команда.'),
    el('div', 'acts', button(tr('Добавить проект'), 'main', () => host.open({ kind: 'project' })), hours < 24 && button(tr('Показать за сутки'), '', () => { door.set('map-hours', '24'); host.draw() })))], redraw)
  fill(over!, [
    el('p', '', el('b', '', digits && number, after),
      helpers > 0 && el('span', '', plural(helpers, tr('субагент'), tr('субагента'), tr('субагентов'))), done > 0 && el('span', '', tr`закончили: ${done}`),
      away > 0 && button(tr`скрыто: ${away}`, 'text', () => host.go('agents')),
      news > 0 && button(`${tr('Пока вас не было')}: ${news}`, 'text', () => host.go('marshal'))),
    el('div', 'spans', ...SPANS.map(([value, title]) => { const node = button(title, `chip${String(hours) === value ? ' on' : ''}`, () => { door.set('map-hours', value); host.draw() }); node.ariaPressed = String(String(hours) === value); return node }),
      button(tr('Показать всех'), 'chip', () => view?.fit()), button(tr('Списком'), 'chip', () => host.go('agents')), finished(host).length > 1 && button(tr('Скрыть закончившие'), 'chip', () => void hide(host, finished(host)))),
  ], redraw)
  count = digits
  fill(under!, composer(host), redraw)
}

function unpick(host: Host): void { picked = []; view?.pick([]); host.draw() }

// One line for everybody: to the marshal, or to those the owner has picked.
function composer(host: Host): Child[] {
  const box = area(SAY, '', { rows: 1, hint: picked.length ? tr('Что им передать?') : tr('Скажите Маршалу, что сделать') }), { words } = host.office, last = words.at(-1)
  box.ariaLabel = picked.length ? tr('Сообщение выбранным') : tr('Сообщение Маршалу')
  const send = () => {
    const text = typed(SAY).trim(), to = [...picked]
    if (!text) return
    forget(SAY)
    box.value = ''
    if (!to.length) return sendWord(host, text)
    void host.attempt(async () => {
      for (const id of to) {
        const session = sessionOf(id), crew = host.graph.crews.find(crew => crew.id === id)
        if (session !== undefined) await host.api(`/api/outside/${encodeURIComponent(session)}`, 'POST', { text })
        else if (crew?.task && (isBusy(crew) || crew.state === 'you')) await host.api(`/api/tasks/${encodeURIComponent(crew.task.id)}/say`, 'POST', { text })
        else await host.api('/api/tasks', 'POST', { crew: id, prompt: text })
      }
      unpick(host)
    }, tr('Передал. Кто занят, прочитает после своего хода'))
  }
  box.onkeydown = event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); send() } }
  const answer = last?.by === 'marshal' && (last.thinking || Date.now() - last.at < 10 * 60_000) && last, pair = picked.length === 2 && picked.every(id => sessionOf(id) !== undefined)
  return [
    !picked.length && answer && el('div', 'answer', el('small', '', tr('Маршал')), answer.thinking && !answer.text ? el('p', '', tr('Смотрю, что происходит…')) : el('p', '', answer.text.replace(/[*`#]/g, '')), button(tr('Весь разговор'), 'text', () => host.go('marshal'))),
    el('div', 'composer', picked.length > 0 && el('div', 'whom', ...picked.map(id => el('span', '', nameOf(host, id))), button(tr('Снять выбор'), 'text', () => unpick(host))), box,
      el('div', 'acts', el('small', '', picked.length ? '' : tr('Перетащите одну сессию на другую, чтобы связать. С Shift выберите несколько. Правая кнопка открывает меню.')), el('span', 'room'),
        pair && quiet(tr('Связать'), async () => { forget('tie-'); host.open({ kind: 'tie', id: sessionOf(picked[0]!)!, to: sessionOf(picked[1]!)! }) }), picked.some(id => sessionOf(id) !== undefined) && quiet(tr('Скрыть'), () => hide(host, picked.flatMap(id => sessionOf(id) ?? []))), button(tr('Отправить'), 'main', send))),
  ]
}

export function tiePanel(host: Host, { id, to }: Panel): Child[] | undefined {
  const [a, b] = [id, to].map(key => host.office.sessions.find(row => row.id === key))
  if (!a || !b) return
  const known = host.office.pairs.find(pair => [pair.a, pair.b].includes(a.id) && [pair.a, pair.b].includes(b.id))
  if (known) return toldPanel(host, known, id => sessionName(id === a.id ? a : b))
  return [el('header', '', el('small', '', tr('Связать сессии')), el('h2', '', `${sessionName(a)} ⇄ ${sessionName(b)}`), el('p', '', host.office.ride && [a, b].every(({ id }) => id.startsWith('Claude Code:')) ? tr('Каждая узнает, что делает другая, из короткой справки вместе с вашим следующим сообщением.') : tr('Каждая узнает, что делает другая. Обе сейчас прочитают короткую справку, это займёт у каждой один ход.'))),
    field(tr('Зачем им знать друг о друге'), input('tie-why', '', { hint: tr('Например: первая меняет API, вторая на нём строит витрину') })),
    passField(host, [a.id, b.id]),
    el('div', 'acts', main(tr('Связать'), () => host.attempt(async () => {
      await host.api('/api/pairs', 'POST', { a: a.id, b: b.id, note: typed('tie-why'), ...passing(typed('tie-pass')) })
      forget('tie-')
      unpick(host)
      host.open()
    }, tr('Связал. Линия между ними появилась на карте'))))]
}

/** What two tied sessions have told each other, what came of it and what it has cost. */
function toldPanel(host: Host, pair: Pair, name: (id: string) => string): Child[] {
  const letters = host.office.letters.filter(letter => letter.pair === pair.id), read = letters.reduce((sum, letter) => sum + (letter.read ?? 0), 0)
  const list = el('div', 'script told', ...letters.map(letter => toldView(host, letter, name(letter.to === pair.a ? pair.b : pair.a), name(letter.to))))
  Object.assign(list.dataset, { scroll: 'told', end: '' })
  return [
    el('header', '', el('small', '', tr('Связь')), el('h2', '', `${name(pair.a)} ⇄ ${name(pair.b)}`), pair.note && el('p', '', pair.note),
      read > 0 && el('small', '', tr`На передачи прочитано токенов: ${tokensLine({ tokens: read })}`)),
    pair.error && el('p', 'wrong', pair.error),
    letters.length ? list : el('p', 'none', tr('Пока ничего не передавали.')),
    passField(host, [pair.a, pair.b], pair),
    el('div', 'acts', sure(tr('Разорвать'), tr('Точно разорвать?'), () => host.attempt(async () => { await host.api(`/api/pairs/${pair.id}`, 'DELETE'); host.open() }, tr('Связи больше нет')))),
  ]
}

function toldView(host: Host, { id, said, state, at, doneAt, answer, error, read, rides }: Letter, from: string, to: string): HTMLElement {
  // What the answer says to the other side stands below as a word of its own.
  const back = answer?.replace(/^[*_\s]*СОСЕДУ[*_]*\s*:[\s\S]*$/im, '').trim()
  return el('article', 'letter', el('small', '', `${from} → ${to} · ${ago(at)}`), said ? rich(said) : el('p', 'none', tr('Короткая справка о своей работе')),
    state === 'waits' ? el('div', 'acts', el('small', '', rides ? tr`Ждёт вашего следующего сообщения в «${to}»` : tr`Ждёт, пока «${to}» закончит ход`), button(tr('Не передавать'), 'text', () => void host.attempt(() => host.api(`/api/letters/${id}`, 'DELETE'))))
      : state === 'going' ? el('small', '', tr('Читает и отвечает…'))
      : state === 'failed' ? el('small', 'wrong', tr`Не дошло: ${error ?? ''}`)
      : rides ? el('small', '', tr`Пришло с вашим сообщением, ${ago(doneAt ?? at)}`)
      : back && el('div', 'heard', el('small', '', [tr`Ответ «${to}»`, ago(doneAt ?? at), read && tr`${tokensLine({ tokens: read })} токенов`].filter(Boolean).join(' · ')), rich(back)))
}
