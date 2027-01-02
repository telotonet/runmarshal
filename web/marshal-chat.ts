import { tr } from './language.ts'
import { actionOf } from './outside.ts'
import { keptHere } from './kept.ts'
import { button, el } from './parts.ts'
import type { Child } from './parts.ts'
import { asks, flowName, runName } from './marshal-you.ts'
import { ago, area, choose, clock, connect, day, forget, main, quiet, rich, strip, typed, wands, write } from './marshal-parts.ts'
import type { Host, Mark } from './marshal-parts.ts'
import { folders, sessionName, takeFolder } from './marshal-agents.ts'
import type { Run } from '../src/flow.ts'
import type { Deed, Word } from '../src/marshal.ts'
import type { GraphCrew } from '../src/types.ts'

// The first page: the talk with the marshal, and beside it what goes on right now.

const SAY = 'marshal-say'
const short = (text: unknown, most = 90) => { const line = String(text ?? '').replace(/\s+/g, ' '); return line.length > most ? `${line.slice(0, most - 1)}…` : line }

function deedWords(host: Host, { do: name, args, state }: Deed): string {
  // What the owner is asked to agree to is shown by its own words, and what is done by its name.
  const work = short(state === 'done' && args.title ? args.title : args.text)
  const crew = host.office.crews.find(({ id }) => id === args.crew)?.name ?? args.crew
  const session = (id: string) => { const row = host.office.sessions.find(row => row.id === id || row.id.endsWith(`:${id}`)); return row ? sessionName(row) : id }
  switch (name) {
    case 'task': return tr`Задача для «${crew}»: ${work}`
    case 'project': return tr`Команда на папке ${args.folder}`
    case 'goal': return tr`Общее дело: ${work}`
    case 'say': return tr`Передать команде: ${short(args.text)}`
    case 'stop': return tr`Остановить задачу ${args.task}`
    case 'report': return args.on === false ? tr('Не рассказывать каждый день') : tr`Рассказывать каждый день в ${args.at ?? ''}`
    case 'order': return tr`Расписание «${crew}»: ${short(args.text)}`
    case 'write': return tr`Написать в «${session(args.id)}»: ${short(args.text)}`
    case 'link': return tr`Связать «${session(args.a)}» и «${session(args.b)}»`
    case 'flow': return tr`Взять в процесс: ${short(args.ticket ?? args.text)}`
    case 'flow_new': return tr`Новый процесс «${args.name ?? ''}»`
    case 'remember': return tr`Запомнить: ${short(args.text)}`
    default: return short(args.text ?? name)
  }
}

export function goTo(host: Host, target: string): void {
  const [kind, ...rest] = target.split(':'), id = rest.join(':')
  if (kind === 'crew' || kind === 'run' || kind === 'session' || kind === 'flow') return host.open({ kind, id })
  host.go(target)
}

function deedLine(host: Host, word: Word, deed: Deed, index: number): HTMLElement {
  const { state, said, open } = deed, press = (yes: boolean) => host.attempt(() => host.api(`/api/marshal/${word.id}/press`, 'POST', { index, yes }))
  const text = el('span', 'what', el('b', '', deedWords(host, deed)), said && state !== 'offered' && el('small', '', said))
  const node = el('div', `deed ${state}`, el('i', '', state === 'done' ? '✓' : state === 'failed' ? '!' : state === 'refused' ? '–' : '?'), text)
  if (state === 'offered') node.append(el('div', 'acts', main(tr('Сделать'), () => press(true)), quiet(tr('Не надо'), () => press(false))))
  else if (open && state === 'done') node.append(button(tr('Открыть'), 'text', () => goTo(host, open)))
  return node
}

// Lines as they stand in the talk, where about sixty letters go into one.
export const isLong = (text: string): boolean => text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 60)), 0) > 8
// A long word of the owner stands folded to six lines until he unfolds it, and how it stands survives a redraw.
function ownerWord(word: Word): HTMLElement {
  if (!isLong(word.text)) return el('p', '', word.text)
  const key = `marshal-fold-${word.id}`, open = keptHere.get(key) === 'yes'
  const fold = el('div', `fold${open ? ' open' : ''}`, el('p', '', el('span', '', word.text)), button(open ? tr('Свернуть') : tr('Показать всё'), 'text', self => {
    const shown = !fold.classList.contains('open')
    fold.classList.toggle('open', shown)
    self.textContent = tr(shown ? 'Свернуть' : 'Показать всё')
    shown ? keptHere.set(key, 'yes') : keptHere.drop(key)
  }))
  return fold
}

function wordView(host: Host, word: Word): HTMLElement {
  if (word.by === 'owner') return el('div', 'word owner', ownerWord(word), word.waits && el('small', 'by', tr('отвечу, как закончу')))
  return el('div', 'word', word.thinking && !word.text && !word.deeds?.length ? el('p', 'thinking', tr('Смотрю, что происходит…')) : false,
    word.text && rich(word.text), ...(word.deeds ?? []).map((deed, index) => deedLine(host, word, deed, index)),
    word.task && el('div', 'acts', button(tr('Что сделано'), '', () => host.open({ kind: 'work', id: word.task! }))),
    word.error && el('p', 'wrong', word.error), !word.thinking && el('small', 'by', `${word.ai ?? ''} · ${clock(word.at)}`))
}

/** A ready question: what stands in the box stays there. */
export const askMarshal = (host: Host, text: string): Promise<boolean> => host.attempt(() => host.api('/api/marshal', 'POST', { text }))

export function sendWord(host: Host, text: string): void {
  if (!text.trim()) return
  forget(SAY)
  const box = document.getElementById(SAY) as HTMLTextAreaElement | null
  if (box) { box.value = ''; grow(box) }
  void host.attempt(() => host.api('/api/marshal', 'POST', { text })).then(ok => { if (!ok && !typed(SAY)) { write(SAY, text); host.draw() } })
}
const grow = (box: HTMLTextAreaElement) => { box.style.height = 'auto'; box.style.height = `${Math.min(box.scrollHeight + 2, 220)}px` }

function composer(host: Host): HTMLElement {
  const { words, ai } = host.office, busy = words.some(({ thinking }) => thinking)
  const box = area(SAY, '', { hint: tr('Что сделать или что узнать?'), rows: 1 })
  box.ariaLabel = tr('Сообщение Маршалу')
  box.addEventListener('input', () => grow(box))
  box.onkeydown = event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); sendWord(host, box.value) } }
  const who = choose('marshal-ai', [['', ai.name ? tr`Сам выберет: ${ai.name}` : tr('Некому отвечать')], ...ai.all.map(({ ai, name, now }): [string, string] => [ai, now ? `${name} (${now})` : name])], ai.chosen ?? '', chosen => void host.attempt(() => host.api('/api/marshal', 'PATCH', { ai: chosen })))
  who.ariaLabel = tr('Кто отвечает за Маршала')
  return el('div', 'composer', box, el('div', 'acts', who, el('span', 'room'), words.length > 0 && !busy && button(tr('Начать заново'), 'text', () => void host.attempt(() => host.api('/api/marshal', 'DELETE'))),
    busy && quiet(tr('Остановить'), () => host.attempt(() => host.api('/api/marshal/now/stop', 'POST'))), button(tr('Отправить'), 'main', () => sendWord(host, box.value))))
}

// ---------- what goes on now ----------

export function runMarks(run: Run): Mark[] {
  return run.steps.map((_, index) => index < run.at ? 'done' : index > run.at ? 'next' : run.state === 'you' || run.state === 'asks' ? 'you' : run.state === 'going' || run.steps[run.at].type === 'work' ? 'now' : 'wait')
}
export function runNote(run: Run): string {
  const step = run.steps[run.at]
  return run.state === 'asks' ? tr('ждёт разрешения начать') : run.state === 'queued' ? tr('в очереди') : run.state === 'done' ? tr('готово') : run.state === 'stopped' ? tr('остановлено') : [step?.title, step && run.by[step.id]?.note].filter(Boolean).join(': ')
}
export const isBusy = ({ state }: GraphCrew) => state === 'working' || state === 'checking' || state === 'waiting'
const crewMarks = ({ members }: GraphCrew): Mark[] => members.filter(({ state }) => state !== 'idle').map(({ state }) => state === 'done' ? 'done' : state === 'working' || state === 'checking' ? 'now' : state === 'you' ? 'you' : state === 'failed' ? 'bad' : state === 'waiting' ? 'wait' : 'next')

/** What starts by itself, soonest first. */
export function soon(host: Host): { at: number, title: string, note: string, kind: string, open?: () => void }[] {
  const { office, graph } = host, now = Date.now(), names = new Map(office.crews.map(({ id, name }) => [id, name]))
  const rows = [
    ...(graph.sources ?? []).filter(({ state, nextAt }) => state !== 'off' && nextAt).map(source => ({ at: source.nextAt!, title: source.name, note: `${names.get(source.crew) ?? ''} · ${source.how}`, kind: 'crew', open: () => host.open({ kind: 'crew', id: source.crew }) })),
    ...office.jobs.filter(({ nextAt }) => nextAt).map(job => ({ at: job.nextAt!, title: job.name, note: `${job.from} · ${job.how}`, kind: job.from })),
    ...office.runs.filter(({ state, wakeAt }) => state === 'waits' && wakeAt).map(run => ({ at: run.wakeAt!, title: run.ticket.key ?? run.ticket.title, note: runNote(run), kind: 'run', open: () => host.open({ kind: 'run', id: run.id }) })),
  ]
  const daily = (hour: string, title: string, view: string) => {
    const [hours, minutes] = hour.split(':').map(Number), at = new Date()
    at.setHours(hours, minutes, 0, 0)
    if (at.getTime() < now) at.setDate(at.getDate() + 1)
    rows.push({ at: at.getTime(), title, note: tr('каждый день'), kind: 'digest', open: () => host.go(view) })
  }
  if (office.digest.on) daily(office.digest.at, tr('Сводка рабочего чата'), 'memory')
  if (office.report.on) daily(office.report.at, tr('Отчёт Маршала'), 'time')
  return rows.filter(({ at }) => at > now - 60_000).sort((a, b) => a.at - b.at)
}

export function working(host: Host): HTMLElement[] {
  const { office, graph } = host, runs = office.runs.filter(({ state }) => state === 'going' || state === 'waits'), taken = new Set(runs.map(({ task }) => task))
  return [
    ...runs.slice(-12).reverse().map(run => strip({ state: run.state === 'going' || run.steps[run.at]?.type === 'work' ? 'now' : 'wait', sign: run.ticket.key ?? flowName(host, run), title: run.ticket.title, note: runNote(run), marks: runMarks(run), open: () => host.open({ kind: 'run', id: run.id }) })),
    ...graph.crews.filter(crew => isBusy(crew) && !taken.has(crew.task?.id)).map(crew => strip({ state: crew.state === 'waiting' ? 'wait' : 'now', sign: crew.name, title: crew.task?.title ?? '', note: crew.members.find(({ state }) => state === 'working' || state === 'checking')?.doing ?? crew.task?.step, marks: crewMarks(crew), open: () => host.open({ kind: 'crew', id: crew.id }) })),
    ...office.sessions.filter(({ state, parent }) => state === 'busy' && !parent).slice(0, 8).map(row => strip({ state: 'now', sign: row.source ?? '', title: sessionName(row), note: [row.project, actionOf(row)].filter(Boolean).join(' · '), at: ago(row.updated), open: () => host.open({ kind: 'session', id: row.id }) })),
  ]
}

/** What has ended or gone wrong since the owner was last here. What goes on and what waits for him stand apart. */
export function missed({ office, away = Infinity }: Pick<Host, 'office' | 'away'>): { state: Mark, kind: 'work' | 'run', id?: string, sign: string, title: string, note: string, at: number }[] {
  const names = new Map(office.crews.map(({ id, name }) => [id, name]))
  return [
    ...office.ended.map(({ id, crew, state, title, note = '', at }) => ({ state: (state === 'done' ? 'done' : 'bad') as Mark, kind: 'work' as const, id, sign: names.get(crew ?? '') ?? '', title, note, at })),
    ...office.runs.flatMap(({ id, state, ticket, log }) => {
      const last = log.findLast(({ at, tone }) => at > away && (tone === 'good' || tone === 'bad'))
      return last && (state === 'done' || last.tone === 'bad') ? [{ state: (state === 'done' ? 'done' : 'bad') as Mark, kind: 'run' as const, id, sign: ticket.key ?? '', title: ticket.title, note: last.text, at: last.at }] : []
    }),
  ].filter(({ at }) => at > away).sort((a, b) => b.at - a.at)
}

function awaySide(host: Host): HTMLElement | false {
  const rows = missed(host)
  if (!rows.length) return false
  return el('div', 'part away', el('header', '', el('h2', '', tr('Пока вас не было')), button(tr('Понятно'), 'text', () => { host.away = undefined; host.draw() })),
    ...rows.slice(0, 5).map(({ kind, id, at, ...row }) => strip({ ...row, at: clock(at), ...(id && { open: () => host.open({ kind, id }) }) })), rows.length > 5 && el('p', 'none', tr`И ещё ${rows.length - 5}`))
}

/** Until the first flow is there: what is left to do before tickets go by themselves. */
export function firstSteps(host: Host): HTMLElement {
  const { crews, trackers, services } = host.office
  const rows: [done: boolean, title: string, note: string, open: () => void][] = [
    [crews.length > 0, tr('Проект'), tr('Папка с кодом, у неё появится команда'), () => host.open({ kind: 'project' })],
    [trackers.length > 0, 'Jira', tr('Откуда приходят тикеты'), () => connect(host, 'jira')],
    [services.some(({ type }) => type === 'gitlab'), 'GitLab', tr('Куда уходят MR и откуда видно ревью'), () => connect(host, 'gitlab')],
    [false, tr('Процесс'), tr('Путь тикета: от задачи до прода'), () => { host.go('flows'); if (crews.length) host.open({ kind: 'flow' }) }],
  ]
  return el('div', 'part firsts', el('h2', '', tr('Чтобы тикеты шли сами')),
    ...rows.map(([done, title, note, open]) => strip({ state: done ? 'done' : 'next', sign: '', title, note: done ? tr('готово') : note, ...(!done && { open }) })))
}

function nowSide(host: Host): HTMLElement {
  const wait = asks(host), work = working(host), next = soon(host).slice(0, 4)
  const more = (text: string, view: string) => button(text, 'text', () => host.go(view))
  return el('section', 'side',
    wait.length > 0 && el('div', 'part', el('h2', 'you', tr('Ждут вас')), ...wait.slice(0, 4).map(({ id, title, about }) => strip({ state: 'you', sign: '', title, note: about, open: () => { host.go('you'); document.getElementById(id)?.scrollIntoView({ block: 'center' }) } })), wait.length > 4 && more(tr`Ещё ${wait.length - 4}`, 'you')),
    awaySide(host),
    el('div', 'part', el('h2', '', tr('Сейчас в работе')), ...(work.length ? work : [el('p', 'none', tr('Никто не работает.'))])),
    next.length > 0 && el('div', 'part', el('h2', '', tr('Скоро начнётся')), ...next.map(({ at, title, note, open }) => strip({ state: 'next', sign: day(at), title, note, open })), more(tr('Всё расписание'), 'time')))
}

/** Nobody can answer: what to do about it, and a button for when it is done. */
function nobody(host: Host): HTMLElement {
  const look = () => host.attempt(async () => { const { agents } = await host.api('/api/workers', 'POST', {}); if (!agents) throw new Error(tr('Пока никто не вошёл.')) }, tr('Нашёл, можно писать'))
  return el('div', 'welcome', el('h1', '', tr('Маршалу нужен ИИ')), el('p', '', tr('Он работает через вашу подписку. Войдите в любую из этих программ в терминале, потом вернитесь сюда.')),
    el('ul', 'ways', ...[['Claude Code', 'claude auth login'], ['Codex', 'codex login']].map(([name, command]) => el('li', '', el('b', '', name!), el('code', '', command!)))),
    el('div', 'tries', button(tr('Я вошёл, проверить'), 'main', look)))
}

function welcome(host: Host): HTMLElement {
  if (!host.office.ai.now && !host.office.ai.all.length) return nobody(host)
  const { office } = host, wait = asks(host).length, work = working(host).length
  const first = !office.crews.length
  // A whole question is asked at one press, and what has to be finished goes into the box first.
  const whole = [...(office.sessions.length || !first ? [tr('Что сегодня сделали агенты?'), tr('Кто застрял или ждёт меня?')] : []), ...(office.runs.length ? [tr('Что сделано со вчера? Напиши коротко, для дейлика')] : [])]
  const begun = first ? [] : [office.flows.length ? tr('Возьми в работу тикет ') : tr('Настрой процесс: тикет из Jira до прода')]
  return el('div', 'welcome', el('h1', '', first ? tr('Начнём с проекта') : wait ? tr`Ждёт вас: ${wait}` : work ? tr`В работе: ${work}` : tr('Всё спокойно')),
    el('p', '', first ? tr('Добавьте папку с кодом, и у неё появится команда агентов. Дальше пишите сюда: я разберусь, раздам работу и расскажу, что вышло.') : tr('Пишите мне как коллеге: отдам задачу нужной команде, загляну в любую сессию Claude Code, Codex или OpenCode, свяжу их между собой.')),
    el('div', 'tries', first && button(tr('Добавить проект'), 'main', () => host.open({ kind: 'project' })), ...whole.map(text => button(text, '', () => void askMarshal(host, text))), ...begun.map(text => button(text, '', () => { const box = document.getElementById(SAY) as HTMLTextAreaElement; write(SAY, text); box.value = text; box.focus() }))),
    first && el('div', 'near', ...(folders(host) ?? []).slice(0, 5).map(({ path, name, where, at }) => strip({ state: 'next', sign: '', title: name, note: where, at: at ? ago(at) : undefined, open: () => takeFolder(host, path, name) }))))
}

export function homeView(host: Host): Child[] {
  const { words } = host.office, stop = words.at(-1)?.deeds?.some(({ state }) => state === 'offered')
  const list = el('div', 'words', ...(words.length ? words.map(word => wordView(host, word)) : [welcome(host)]))
  Object.assign(list.dataset, { scroll: 'words', end: '' })
  const face = el('div', 'face')
  face.append(wands(words.some(({ thinking }) => thinking) ? 'think' : stop || (!words.length && asks(host).length) ? 'stop' : 'rest'))
  return [el('section', 'talk', list, el('div', 'say', face, composer(host))), nowSide(host)]
}
