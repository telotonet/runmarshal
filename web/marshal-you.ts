import { tr } from './language.ts'
import { file, sumLine } from './accept.ts'
import { button, el } from './parts.ts'
import type { Child } from './parts.ts'
import { ago, area, empty, field, forget, head, input, link, main, quiet, typed, write } from './marshal-parts.ts'
import type { Host } from './marshal-parts.ts'
import { muteNote, sessionName } from './marshal-agents.ts'
import { helpersOf } from './marshal-map.ts'
import type { Run } from '../src/flow.ts'
import type { Out } from '../src/outbox.ts'
import type { FileDiff } from '../src/types.ts'

// Everything that cannot go on without the owner, in one list, each with its own answer right there.

export interface Ask { id: string, title: string, about?: string, at: number, body(): Child[] }

const path = (kind: string, id: string) => `/api/${kind}/${encodeURIComponent(id)}`
export const decide = (host: Host, run: Run, word: string, text?: string, done?: string) => host.attempt(() => host.api(path('runs', run.id), 'POST', { word, ...(text && { text }) }), done)
export const runName = ({ ticket }: Run): string => ticket.key ? `${ticket.key} ${ticket.title}` : ticket.title

/** Tasks that belong to a flow are spoken of by the flow. */
const inFlow = (host: Host, task?: string) => host.office.runs.some(run => run.task !== undefined && run.task === task && run.state !== 'stopped')
export const flowName = (host: Host, run: Run) => host.office.flows.find(({ id }) => id === run.flow)?.name ?? ''

// The code of a merge request is seen before the yes. Asked once for every commit.
const changes = new Map<string, { files?: FileDiff[], error?: string }>(), seen = new Set<string>()
export function changesOf(host: Host, run: string, commit: string): HTMLElement {
  const key = `${run}:${commit}`, known = changes.get(key), all = typed(`all-${key}`) === 'yes', most = all ? 1000 : 12
  if (!known) { changes.set(key, {}); void host.api(path('runs', run) + '/changes').then(({ files }) => changes.set(key, { files }), error => changes.set(key, { error: error.message })).then(() => host.draw()) }
  const { files, error } = known ?? {}
  return el('div', 'files', !files ? el('p', error ? 'wrong' : 'none', error ?? tr('Смотрю, что изменилось…')) : sumLine(files),
    ...(files ?? []).slice(0, most).map(item => file(item, seen, `${key}:${item.path}`)), (files?.length ?? 0) > most && button(tr`Ещё файлов: ${files!.length - most}`, 'text', () => { write(`all-${key}`, 'yes'); host.draw() }))
}

function letter(host: Host, out: Out): Child[] {
  const text = `out-${out.id}-text`, subject = `out-${out.id}-subject`, { post } = out
  const silent = post.kind === 'move', back = `out-${out.id}-back`, run = host.office.runs.find(({ id }) => id === out.run)
  // What he has seen in the code goes to the crew, and a new letter comes in the place of this one.
  if (post.kind === 'merge' && run && typed(`${back}-on`)) return [
    changesOf(host, run.id, post.commit),
    field(tr('Что переделать'), area(back, '', { rows: 3 })),
    el('div', 'acts', main(tr('Передать команде'), () => host.attempt(async () => {
      await host.api(path('runs', run.id), 'POST', { word: 'say', text: typed(back) })
      forget(`out-${out.id}`)
    }, tr('Передал команде'))), button(tr('Отмена'), '', () => { forget(back); host.draw() }))]
  return [
    out.error && el('p', 'wrong', out.error),
    out.subject !== undefined && field(tr('Заголовок'), input(subject, out.subject)),
    !silent && field(post.kind === 'merge' ? tr('Описание') : tr('Текст'), area(text, out.text, { rows: Math.min(10, Math.max(3, out.text.split('\n').length + 1)) })),
    post.kind === 'merge' && out.run && changesOf(host, out.run, post.commit),
    el('div', 'acts',
      main(out.state === 'failed' ? tr('Отправить ещё раз') : silent ? tr('Передвинуть') : post.kind === 'merge' ? tr('Открыть MR') : tr('Отправить'), () => host.attempt(async () => {
        const sent: Out = await host.api(path('out', out.id), 'POST', { yes: true, ...(!silent && { text: typed(text, out.text) }), ...(out.subject !== undefined && { subject: typed(subject, out.subject) }) })
        if (sent.state === 'failed') throw new Error(sent.error)
        forget(`out-${out.id}`)
      }, tr('Ушло'))),
      post.kind === 'merge' && run && button(tr('Вернуть команде'), '', () => { write(`${back}-on`, 'yes'); host.draw() }),
      quiet(tr('Не надо'), () => host.attempt(() => host.api(path('out', out.id), 'POST', { yes: false })))),
  ]
}

/** What the owner can answer to a run that stands. */
export function answers(host: Host, run: Run): Child[] {
  const step = run.steps[run.at], id = `run-${run.id}-say`
  const say = (hint: string) => [field(hint, area(id, '', { rows: 2 })), el('div', 'acts', main(tr('Ответить'), () => host.attempt(async () => {
    await host.api(path('runs', run.id), 'POST', { word: 'say', text: typed(id) })
    forget(id)
  }, tr('Передал команде'))), quiet(tr('Повторить'), () => decide(host, run, 'retry')), quiet(tr('Идти дальше'), () => decide(host, run, 'next')))]
  if (!step) return []
  const out = host.office.out.find(({ run: of }) => of === run.id)
  if (out) return letter(host, out)
  if (step.type === 'work' || step.type === 'review') return say(tr('Что передать команде'))
  if ((step.type === 'watch' || step.type === 'deploy') && run.by[step.id]?.bad?.length) return [el('div', 'acts', main(tr('Чинить'), () => decide(host, run, 'fix', undefined, tr('Команда взялась'))), quiet(tr('Проверить ещё'), () => decide(host, run, 'retry')), quiet(tr('Всё в порядке, дальше'), () => decide(host, run, 'next')))]
  return [el('div', 'acts', main(tr('Идти дальше'), () => decide(host, run, 'next')), step.type !== 'confirm' && quiet(tr('Повторить'), () => decide(host, run, 'retry')))]
}

/** A new key in the place of the old one. Nothing that uses the service has to be set up again. */
export function newKey(host: Host, id: string, done?: () => void): Child[] {
  const box = `pass-${id}`
  return [field(tr('Новый ключ'), input(box, '', { type: 'password' })), el('div', 'acts', main(tr('Проверить и сохранить'), () => host.attempt(async () => {
    await host.api(path('services', id) + '/key', 'POST', { token: typed(box) })
    forget(box)
    done?.()
  }, tr('Ключ подходит. Работа пошла дальше'))), done && button(tr('Отмена'), '', () => { forget(box); done(); host.draw() }))]
}

const CHOICE = /(?<!\p{L})(или|либо|как\p{L}*|что|чт\p{L}|чем|чего|где|куда|когда|кто|кому|кого|сколько|почему|зачем|or|which|what|how|where|when|who|whom|whose|why)(?!\p{L})/iu
/** One word is enough for an answer. */
export const yesOrNo = (question: string): boolean => question.includes('?') && !CHOICE.test(question)

export function asks(host: Host): Ask[] {
  const { office, graph } = host, found: Ask[] = []
  for (const [id, { locked }] of Object.entries(office.passes)) {
    const name = office.services.find(service => service.id === id)?.name ?? office.trackers.find(tracker => tracker.id === id)?.name
    if (locked && name) found.push({ id: `pass-of-${id}`, title: tr`${name}: нужен новый ключ`, about: locked, at: 0, body: () => newKey(host, id) })
  }
  for (const run of office.runs) {
    const out = office.out.find(({ run: of }) => of === run.id)
    if (run.state === 'asks') found.push({
      id: `run-${run.id}`, title: runName(run), about: tr`Взять в работу? ${flowName(host, run)}`, at: run.createdAt,
      body: () => [run.ticket.text && el('p', 'quote', run.ticket.text.slice(0, 500)), el('div', 'acts', main(tr('Взять'), () => decide(host, run, 'take', undefined, tr('Взято'))), quiet(tr('Не брать'), () => decide(host, run, 'stop')), run.ticket.url && link(tr('Открыть тикет'), run.ticket.url))],
    })
    if (run.state === 'you') {
      const step = run.steps[run.at], note = step && run.by[step.id]?.note
      found.push({ id: `run-${run.id}`, title: runName(run), about: out ? out.title : note ? `${step.title}: ${note}` : step?.title, at: run.updatedAt, body: () => [...answers(host, run), button(tr('Вся история'), 'text', () => host.open({ kind: 'run', id: run.id }))] })
    }
  }
  for (const out of office.out) if (!office.runs.some(({ id, state }) => id === out.run && state === 'you')) found.push({ id: `out-${out.id}`, title: out.title, at: out.at, body: () => letter(host, out) })
  for (const { id, row, runs } of office.unclear) found.push({
    id: `unclear-${id}`, title: tr`${row.who} в чате «${row.room}»`, about: tr('О какой это работе?'), at: row.at,
    body: () => [el('p', 'quote', row.text), el('div', 'acts', ...runs.flatMap(run => { const found = office.runs.find(({ id }) => id === run); return found ? [quiet(runName(found).slice(0, 50), () => host.attempt(() => host.api(path('unclear', id), 'POST', { run }), tr('Передал')))] : [] }),
      quiet(tr('Ни о какой'), () => host.attempt(() => host.api(path('unclear', id), 'POST', {}))))],
  })
  for (const [index, { text, action, crew, task, goal, key }] of graph.attention.entries()) {
    if (inFlow(host, task)) continue
    const id = `task-${task ?? goal ?? index}`, name = graph.crews.find(({ id }) => id === crew)?.name
    found.push({ id, title: text, about: name, at: 0, body: () => [
      action === 'say' && (task ?? goal) && field(tr('Ваш ответ'), area(id, '', { rows: 2 })),
      el('div', 'acts',
        action === 'say' && task && main(tr('Ответить'), () => host.attempt(async () => { await host.api(path('tasks', task) + '/say', 'POST', { text: typed(id) }); forget(id) }, tr('Передал'))),
        action === 'take' && task && main(tr('Взять'), () => host.attempt(() => host.api(path('tasks', task) + '/resume', 'POST', {}), tr('Взято'))),
        action === 'resume' && task && main(tr('Продолжить'), () => host.attempt(() => host.api(path('tasks', task) + '/resume', 'POST', {}), tr('Продолжает'))),
        action === 'say' && goal && main(tr('Ответить'), () => host.attempt(async () => { await host.api(path('tasks', goal) + '/say', 'POST', { text: typed(id) }); forget(id) }, tr('Передал'))),
        action === 'accept' && (task ?? goal) && main(tr('Посмотреть и принять'), async () => host.open({ kind: 'accept', id: (task ?? goal)! })),
        action === 'heal' && main(tr('Проверить ещё раз'), () => host.attempt(() => host.api('/api/heal', 'POST', { key }), tr('Пауза снята, пробуем снова'))),
        crew && action !== 'accept' && button(tr('Команда'), 'text', () => host.open({ kind: 'crew', id: crew }))),
    ] })
  }
  // The cards stand by time, so the first card of a program is its session heard of last: only that one tells how to answer.
  const waiting = office.sessions.filter(row => row.asks && !row.hidden && !office.letters.some(({ to, state }) => to === row.id && (state === 'waits' || state === 'going')) && !helpersOf(office.sessions, row.id).some(({ state }) => state === 'busy')).sort((a, b) => b.updated - a.updated)
  for (const row of waiting) {
    const id = `session-${row.id}`, answer = (text: string) => host.attempt(async () => { await host.api(path('outside', row.id), 'POST', { text }); forget(id) }, tr('Передал'))
    found.push({ id, title: sessionName(row), about: row.asks, at: row.updated, body: () => { const silent = muteNote(host, row, waiting.find(({ source }) => source === row.source) === row); return [silent ?? field(tr('Ваш ответ'), area(id, '', { rows: 2 })), el('div', 'acts',
      !silent && main(tr('Ответить'), () => answer(typed(id))), !silent && yesOrNo(row.asks!) && quiet(tr('Да'), () => answer(tr('Да'))),
      button(tr('Открыть сессию'), 'text', () => host.open({ kind: 'session', id: row.id })),
      button(tr('Убрать'), 'text', () => void host.attempt(() => host.api('/api/hidden', 'POST', { ids: [row.id], on: true }))))] } })
  }
  return found.sort((a, b) => b.at - a.at)
}

export function youView(host: Host): Child[] {
  const all = asks(host), silent = 'Notification' in window && Notification.permission !== 'granted'
  return [head(tr('Ждут вас'), !all.length ? tr('Сюда попадает всё, что не может идти дальше без вас.') : host.office.out.length ? tr('Письма, MR и тикеты уходят только после вашего слова. Текст можно поправить прямо здесь.') : '',
    silent && button(tr('Звать меня уведомлением'), 'text', () => host.go('look'))),
    all.length ? el('div', 'ask-list', ...all.map(({ id, title, about, at, body }) => { const card = el('article', 'ask', el('header', '', el('b', '', title), at > 0 && el('time', '', ago(at))), about && el('p', 'about', about), ...body()); card.id = id; return card }))
      : empty(tr('Никто не ждёт'), tr('Когда команде понадобится решение, письмо или ваше «да», это появится здесь.'))]
}
