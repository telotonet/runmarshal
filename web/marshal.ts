import { lookPanel } from './look.ts'
import { atWork } from './outside.ts'
import { drawMap, leaveMap, tiePanel } from './marshal-map.ts'
import { tr } from './language.ts'
import { button, el } from './parts.ts'
import type { Child } from './parts.ts'
import { reader } from './live.ts'
import { door, kept, tab } from './kept.ts'
import { enter, local, reopen, requestPage, ticket } from './peers.ts'
import { agentsView, crewPanel, projectPanel, sessionPanel } from './marshal-agents.ts'
import { homeView, isBusy } from './marshal-chat.ts'
import { callOwner } from './marshal-call.ts'
import { openFind } from './marshal-find.ts'
import { checkPanel, flowPanel, flowsView, runPanel, stepPanel } from './marshal-flows.ts'
import { empty, fill } from './marshal-parts.ts'
import type { Host, Panel } from './marshal-parts.ts'
import { keysView, memoryView, skillsView, timeView } from './marshal-rest.ts'
import { asks, youView } from './marshal-you.ts'
import type { Word } from '../src/marshal.ts'

// The one window: the talk with the marshal and everything he leads. The graph of the crews lives on as "the map".

const $ = (id: string) => document.getElementById(id)!
const VIEWS: Record<string, [title: string, view: (host: Host) => Child[]]> = {
  map: [tr('Карта'), () => []], marshal: [tr('Маршал'), homeView], you: [tr('Ждут вас'), youView], flows: [tr('Процессы'), flowsView], agents: [tr('Агенты'), agentsView],
  time: [tr('Расписание'), timeView], memory: [tr('Память'), memoryView], keys: [tr('Ключи и сервисы'), keysView], skills: [tr('Навыки'), skillsView],
}
const PANELS: Record<Panel['kind'], (host: Host, panel: Panel) => Child[] | undefined> = {
  run: (host, { id }) => runPanel(host, id!), step: (host, { id, at }) => stepPanel(host, id!, at!), flow: (host, { id }) => flowPanel(host, id),
  session: (host, { id }) => sessionPanel(host, id!), crew: (host, { id }) => crewPanel(host, id!), check: (host, { id }) => checkPanel(host, id!), project: host => projectPanel(host), tie: tiePanel, look: lookPanel,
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
    draw()
    if (panel) {
      $('drawer').scrollTo(0, 0)
      $('drawer').focus({ preventScroll: true })
      document.querySelector('.node.open')?.scrollIntoView({ block: 'nearest', inline: 'center' })
    }
    else opener?.focus({ preventScroll: true })
  },
  go(next: string) {
    if (next.startsWith('map:')) { const target = next.slice(4); if (target) tab.set('baton-visit', JSON.stringify({ id: local.id, target })); location.href = '/ui'; return }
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
  const wait = asks(host).length, { runs } = host.office, busy = atWork(host.office.sessions.filter(({ hidden }) => !hidden)).length + host.graph.crews.filter(isBusy).length
  const counts: Record<string, number> = { you: wait, flows: runs.filter(({ state }) => state !== 'done' && state !== 'stopped').length, agents: busy }
  const item = (id: string, title: string) => {
    const node = el('a', `item${view === id ? ' on' : ''}${id === 'you' && wait ? ' need' : ''}`, el('span', '', title), counts[id] ? el('b', '', String(counts[id])) : false)
    node.href = `#${id}`
    if (view === id) node.ariaCurrent = 'page'
    return node
  }
  return [
    el('div', 'brand', el('b', '', 'RunMarshal'), online ? search() : el('small', '', tr('нет связи'))),
    el('div', 'items', ...Object.entries(VIEWS).map(([id, [title]]) => item(id, title))),
    el('div', 'crews', el('div', 'crews-head', el('small', '', tr('Проекты')), button('＋', 'icon', () => host.open({ kind: 'project' }))), ...host.graph.crews.map(crew => {
      const node = button('', `crew ${crew.state === 'you' ? 'you' : crew.state === 'failed' ? 'bad' : isBusy(crew) ? 'now' : 'next'}`, () => host.open({ kind: 'crew', id: crew.id }))
      node.append(el('i'), el('span', '', crew.name))
      return node
    })),
    el('div', 'low', button(tr('Внешний вид'), '', () => host.open({ kind: 'look' })), button(tr('Настройка команд'), '', () => host.go('map:')), button(tr('Настройки'), '', () => host.go('map:settings:'))),
  ]
}

function draw(): void {
  if (!ready) return
  fill($('rail'), rail(), draw)
  $('main').className = view
  if (view === 'map') drawMap(host, $('main'))
  else { leaveMap(); fill($('main'), VIEWS[view][1](host), draw) }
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
  const first = !ready
  ready = online = true
  draw()
  callOwner(host)
  if (first) document.querySelector<HTMLElement>('[data-scroll="words"]')?.scrollTo(0, 1e9)
}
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
  if (ready) { draw(); $('main').scrollTo(0, 0) }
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
setInterval(() => { if (!document.hidden && online && ready && (view === 'map' || view === 'agents')) later(0) }, 5000)
here()
route()
if (ticket(local)) void listen()
else lock()
