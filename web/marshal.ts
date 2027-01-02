import { lookView } from './look.ts'
import { acceptPanel, crewsView, setupPanel, sourcePanel } from './marshal-setup.ts'
import { drawMap, leaveMap, tiePanel } from './marshal-map.ts'
import { tr } from './language.ts'
import { button, el } from './parts.ts'
import type { Child } from './parts.ts'
import { reader } from './live.ts'
import { door, kept } from './kept.ts'
import { enter, local, reopen, requestPage, ticket } from './peers.ts'
import { agentsView, crewPanel, projectPanel, sessionPanel, workPanel } from './marshal-agents.ts'
import { homeView, isBusy } from './marshal-chat.ts'
import { callOwner, calls } from './marshal-call.ts'
import { openFind } from './marshal-find.ts'
import { checkPanel, flowPanel, flowsView, runPanel, stepPanel } from './marshal-flows.ts'
import { empty, fill } from './marshal-parts.ts'
import type { Host, Panel } from './marshal-parts.ts'
import { keysView, memoryView, skillsView, timeView } from './marshal-rest.ts'
import { asks, youView } from './marshal-you.ts'
import type { Word } from '../src/marshal.ts'

// The one window: the talk with the marshal and everything he leads.

const $ = (id: string) => document.getElementById(id)!
const VIEWS: Record<string, [title: string, view: (host: Host) => Child[]]> = {
  map: [tr('Карта'), () => []], marshal: [tr('Маршал'), homeView], you: [tr('Ждут вас'), youView], agents: [tr('Все агенты'), agentsView],
  look: [tr('Вид и уведомления'), lookView], crews: [tr('Команды'), crewsView], flows: [tr('Тикеты до прода'), flowsView], time: [tr('Расписание'), timeView], keys: [tr('Ключи и сервисы'), keysView], memory: [tr('Память'), memoryView], skills: [tr('Навыки'), skillsView],
}
// What is set up once and seldom looked at lives behind one door.
const SETUP = ['look', 'crews', 'flows', 'time', 'keys', 'memory', 'skills']
const PANELS: Record<Panel['kind'], (host: Host, panel: Panel) => Child[] | undefined> = {
  run: (host, { id }) => runPanel(host, id!), step: (host, { id, at }) => stepPanel(host, id!, at!), flow: (host, { id }) => flowPanel(host, id),
  session: (host, { id }) => sessionPanel(host, id!), crew: (host, { id }) => crewPanel(host, id!), check: (host, { id }) => checkPanel(host, id!), project: host => projectPanel(host), tie: tiePanel,
  setup: (host, { id }) => setupPanel(host, id!), source: (host, { id, to }) => sourcePanel(host, id, to), accept: (host, { id }) => acceptPanel(host, id!), work: (host, { id }) => workPanel(host, id!),
}
class Locked extends Error {}

let view = 'map', online = true, ready = false, timer: ReturnType<typeof setTimeout> | undefined, told: ReturnType<typeof setTimeout> | undefined, opener: HTMLElement | null = null
const host = {
  async api(path: string, method = 'GET', body?: unknown) {
    const response = await requestPage(local, path, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) })
    const answer = await response.json().catch(() => ({}))
    if (response.status === 401) throw new Locked(tr('Откройте страницу заново'))
    if (!response.ok) throw new Error(answer.error?.message ?? tr('Не получилось'))
    return answer
  },
  async attempt(run: () => Promise<unknown>, done?: string) {
    try {
      await run()
      if (done) host.tell(done)
      await load()
      return true
    } catch (error) {
      if (error instanceof Locked) { lock(); return false }
      host.tell((error as Error).message, true)
      return false
    }
  },
  draw() { draw() },
  open(panel?: Panel) {
    if (panel && !host.panel) opener = document.activeElement as HTMLElement
    host.panel = panel
    // The same fields twice on one page would answer for each other.
    if (panel?.kind === 'setup' && view === 'crews') location.hash = 'map'
    draw()
    if (panel) {
      $('drawer').scrollTo(0, 0)
      $('drawer').focus({ preventScroll: true })
      document.querySelector('.node.open')?.scrollIntoView({ block: 'nearest', inline: 'center' })
    }
    else opener?.focus({ preventScroll: true })
  },
  go(next: string) {
    if (next in VIEWS) location.hash = next
  },
  tell(text: string, bad = false) {
    const node = $('toast')
    node.textContent = text
    node.className = bad ? 'bad' : ''
    node.hidden = !text
    clearTimeout(told)
    told = setTimeout(() => { node.hidden = true }, bad ? 9000 : 3500)
  },
} as Host

const wide = () => door.get('drawer-wide') === 'yes'
const find = () => { if (ready) openFind(host, Object.entries(VIEWS).map(([id, [title]]) => [id, title])) }
function search(): HTMLElement {
  const node = button(/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K', 'keys', find)
  node.ariaLabel = node.title = tr('Найти что угодно')
  return node
}

function rail(): Child[] {
  const wait = asks(host).length, flows = host.office.runs.filter(({ state }) => state !== 'done' && state !== 'stopped').length
  const item = (id: string, title = VIEWS[id]![0], on = view === id, count = 0) => {
    const node = el('a', `item${on ? ' on' : ''}${id === 'you' && wait ? ' need' : ''}`, el('span', '', title), count > 0 && el('b', '', String(count)))
    node.href = `#${id}`
    if (on) node.ariaCurrent = 'page'
    return node
  }
  // Tickets on their way are looked at every day, so then they stand beside the map.
  const tickets = flows > 0
  return [
    el('div', 'brand', el('b', '', 'RunMarshal'), online ? search() : el('small', '', tr('нет связи'))),
    el('div', 'items', item('map', undefined, view === 'map' || view === 'agents'), item('marshal'), (wait > 0 || view === 'you') && item('you', undefined, undefined, wait), tickets && item('flows', undefined, undefined, flows),
      item(SETUP.includes(door.get('setup') ?? '') ? door.get('setup')! : 'look', tr('Настройки'), SETUP.includes(view) && !(tickets && view === 'flows'))),
    el('div', 'crews', el('div', 'crews-head', el('small', '', tr('Проекты')), button('＋', 'icon', () => host.open({ kind: 'project' }))), ...host.graph.crews.map(crew => {
      const node = button('', `crew ${crew.state === 'you' ? 'you' : crew.state === 'failed' ? 'bad' : isBusy(crew) ? 'now' : 'next'}`, () => host.open({ kind: 'crew', id: crew.id }))
      node.append(el('i'), el('span', '', crew.name))
      return node
    })),
  ]
}

function sections(): HTMLElement {
  const node = el('nav', 'sections', ...SETUP.map(id => { const link = el('a', view === id ? 'on' : '', VIEWS[id]![0]); link.href = `#${id}`; if (view === id) link.ariaCurrent = 'page'; return link }))
  node.ariaLabel = tr('Разделы настроек')
  return node
}

function draw(): void {
  if (!ready) return
  fill($('rail'), rail(), draw)
  $('main').className = view
  if (view === 'map') drawMap(host, $('main'))
  else { leaveMap(); fill($('main'), [SETUP.includes(view) && sections(), ...VIEWS[view][1](host)], draw) }
  const inside = host.panel && PANELS[host.panel.kind](host, host.panel), drawer = $('drawer')
  drawer.hidden = !inside
  document.body.classList.toggle('drawn', Boolean(inside))
  if (inside) { const close = button('×', 'icon close', () => host.open()); close.ariaLabel = tr('Закрыть'); drawer.dataset.kind = host.panel!.kind; const widen = button(wide() ? '⇥' : '⇤', 'icon widen', () => { door.set('drawer-wide', wide() ? '' : 'yes'); draw() }); widen.ariaLabel = widen.title = wide() ? tr('Сузить') : tr('Раздвинуть'); document.body.classList.toggle('wide', wide()); fill(drawer, [widen, close, ...inside], draw) } else if (host.panel) host.panel = undefined
  const wait = asks(host).length
  document.title = `${wait ? `(${wait}) ` : ''}${VIEWS[view][0]} · RunMarshal`
}

async function load(): Promise<void> {
  const [office, graph] = await Promise.all([host.api('/api/office'), host.api('/api/graph')])
  Object.assign(host, { office, graph })
  $('main').dataset.at = String(graph.at)
  const first = !ready
  ready = online = true
  draw()
  callOwner(host)
  if (first) lastWord()
}
// A talk opens where it has stopped.
const lastWord = () => document.querySelector<HTMLElement>('[data-scroll="words"]')?.scrollTo(0, 1e9)
// Many things happen at once, and one look is enough for all of them.
function later(ms = 400): void { timer ??= setTimeout(() => { timer = undefined; void load().catch(() => {}) }, ms) }

function hear(event: string, data: string): void {
  if (event === 'doc') {
    const { kind, word } = JSON.parse(data) as { kind: string, word?: Word }
    // The answer of the marshal grows before the eyes, without asking for everything else.
    if (kind === 'word' && word && ready) {
      const { words } = host.office, at = words.findIndex(({ id }) => id === word.id)
      if (at < 0) words.push(word); else words[at] = word
      draw()
      if (word.thinking) return
    }
  }
  if (event !== 'live') later(event === 'journal' ? 1500 : 300)
}

function lock(): void {
  ready = false
  leaveMap()
  $('drawer').hidden = true
  $('rail').replaceChildren(el('div', 'brand', el('b', '', 'RunMarshal')))
  $('main').className = 'locked'
  $('main').replaceChildren(empty(tr('Нужно войти заново'), tr('Вход в этом браузере закончился. Нажмите кнопку, и страница откроется уже со входом.'), button(tr('Войти'), 'main', async () => { host.tell(await reopen()) })))
}

async function listen(): Promise<never> {
  for (let pause = 1000; ; pause = Math.min(pause * 2, 15_000)) {
    const abort = new AbortController()
    let silence = setTimeout(() => abort.abort(), 40_000)
    try {
      await load()
      const response = await requestPage(local, '/api/events', { signal: abort.signal })
      if (!response.ok) throw new Error()
      const decoder = new TextDecoder(), take = reader(hear)
      for (const stream = response.body!.getReader(); ;) {
        const { done, value } = await stream.read()
        if (done) break
        clearTimeout(silence)
        silence = setTimeout(() => abort.abort(), 40_000)
        pause = 1000
        take(decoder.decode(value, { stream: true }))
      }
    } catch (error) {
      if (error instanceof Locked) { lock(); return new Promise(() => {}) }
    } finally { clearTimeout(silence) }
    online = false
    draw()
    await new Promise(done => setTimeout(done, pause))
  }
}

// The map leads here by the session itself.
const sessionIn = (hash: string) => hash.startsWith('session:') ? decodeURIComponent(hash.slice(8)) : undefined
function route(): void {
  const name = location.hash.slice(1), session = sessionIn(name)
  if (session !== undefined) host.panel = { kind: 'session', id: session }
  view = name in VIEWS ? name : 'map'
  if (view === 'crews' && host.panel?.kind === 'setup') host.panel = undefined
  if (SETUP.includes(view) && view !== 'flows') door.set('setup', view)
  if (ready) { draw(); $('main').scrollTo(0, 0); lastWord() }
}

// He was here when he last moved the mouse or pressed a key: an open page alone says nothing.
const SEEN = 'baton-marshal-seen', AWAY = 20 * 60_000
function here(): void {
  const now = Date.now(), last = Number(kept.get(SEEN))
  if (last && now - last < 5000) return
  kept.set(SEEN, String(now))
  if (last && now - last > AWAY && !host.away) { host.away = last; draw() }
}
for (const sign of ['pointermove', 'pointerdown', 'keydown', 'wheel']) addEventListener(sign, here, { passive: true })

const code = location.hash.slice(1)
if (code && !(code in VIEWS) && sessionIn(code) === undefined) {
  history.replaceState(null, '', location.pathname)
  await enter(code).catch(() => {})
}
addEventListener('hashchange', route)
// Another tab has come in, so this one may too.
addEventListener('storage', ({ key }) => { if (key === 'baton-page' && $('main').className === 'locked' && ticket(local)) location.reload() })
addEventListener('keydown', event => { if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.code === 'KeyK') { event.preventDefault(); find() } })
addEventListener('keydown', event => { if (event.key === 'Escape' && host.panel && !(event.target as HTMLElement).closest('select')) host.open() })
setInterval(draw, 30_000)
// Nobody tells of the sessions from outside, so they are looked at while somebody sees them.
let looked = 0
setInterval(() => {
  if (!online || !ready || (document.hidden ? !calls() || Date.now() - looked < 14_000 : view !== 'map' && view !== 'agents' && !calls())) return
  looked = Date.now()
  later(0)
}, 5000)
here()
route()
if (ticket(local)) void listen()
else lock()
