import { english, tr } from './language.ts'
import type { FileDiff, GraphCrew, Handover } from '../src/types.ts'
import { spentText } from './choice.ts'
import { act, button, el, plural, sure, type Child } from './parts.ts'
import type { Host, Section } from './settings.ts'
import { outside } from './ticket.ts'

// The work of a crew that lies in a copy: what the owner asked for, what came out, every changed line, and his decision.

type Waiting = GraphCrew['inbox'][number]

const KIND: Record<FileDiff['kind'], string> = { added: tr('новый'), changed: '', deleted: tr('удалён') }
const JOIN = tr('Соедини эту работу с моими правками в папке')
const date = (at: number) => new Date(at).toLocaleDateString(english ? 'en-GB' : 'ru', { day: 'numeric', month: 'long' })
const total = (files: FileDiff[], key: 'added' | 'removed') => files.reduce((sum, file) => sum + (file[key] ?? 0), 0)
const counts = (added = 0, removed = 0) => el('span', 'counts',
  added > 0 && el('span', 'plus', `+${added}`), removed > 0 && el('span', 'minus', `−${removed}`),
  el('span', 'unseen', tr` добавлено строк ${added}, удалено строк ${removed}`))

// ---------- what the common check has said ----------

/** Letters written as %D0%B4 become letters again. All the rest stays as it was: a space or a slash written so may be what it is about. */
export const decodePercents = (text: string): string =>
  text.replace(/%[cd][0-9a-f]%[89ab][0-9a-f]|%e[0-9a-f](?:%[89ab][0-9a-f]){2}|%f[0-7](?:%[89ab][0-9a-f]){3}/gi, raw => {
    try {
      const letter = decodeURIComponent(raw)
      return /^\p{L}$/u.test(letter) ? letter : raw
    } catch {
      return raw
    }
  })

type Fact = Handover['facts'][number]
type Point = Fact & Required<Pick<Fact, 'item' | 'met'>>
const isPoint = (fact: Fact): fact is Point => fact.item !== undefined && fact.met !== undefined

/** One line above the points: how many were checked and whether everything came together. `remarks`: the check has ended dissatisfied all the same. */
export function factSummary(facts: Fact[], remarks = false): { state: 'ok' | 'bad' | 'empty', text: string } {
  const points = facts.filter(isPoint), of = (met: Point['met']) => points.filter(point => point.met === met).length
  const failed = of('no'), unknown = of('unknown'), head = tr`Проверено ${plural(points.length, tr('пункт'), tr('пункта'), tr('пунктов'))}`
  if (!points.length) return { state: remarks ? 'bad' : 'empty', text: remarks ? tr`${head}, есть замечания` : head }
  if (!failed && !unknown) return remarks ? { state: 'bad', text: tr`${head}: сошлись, но есть замечания` } : { state: 'ok', text: tr`${head}: всё сошлось` }
  return { state: 'bad', text: tr`${head}: не всё сошлось — ${[failed && tr`не выполнено: ${failed}`, unknown && tr`не проверено: ${unknown}`].filter(Boolean).join(', ')}` }
}

function markOf(state: Point['met']): HTMLElement {
  const mark = el('i', 'mark')
  mark.dataset.met = state
  return mark
}

/** Lines of git in words a person reads: where it is, what is gone, what is new. */
export function diffLines(lines: string[]): { kind: 'place' | 'plus' | 'minus' | 'same', text: string }[] {
  return lines.filter(line => !line.startsWith('\\')).map(line => {
    const place = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line)
    if (place) return { kind: 'place', text: tr`Строка ${place[1]}` }
    return { kind: line[0] === '+' ? 'plus' : line[0] === '-' ? 'minus' : 'same', text: line.slice(1) }
  })
}

function code(lines: string[]): HTMLElement {
  return el('div', 'code', el('div', '', ...diffLines(lines).map(({ kind, text }) =>
    el('div', kind, (kind === 'plus' || kind === 'minus') && el('i', '', kind === 'plus' ? '+' : '−'), text || ' '))))
}

/** One file, its lines open under it. `open` remembers which are. */
export function file({ path, kind, added, removed, lines, cut }: FileDiff, open: Set<string>, key = path): HTMLElement {
  const at = path.lastIndexOf('/') + 1
  const node = el('details', 'file', el('summary', '', el('span', 'path', at > 0 && el('span', '', path.slice(0, at)), path.slice(at)), KIND[kind] && el('span', 'kind', KIND[kind]), counts(added, removed)))
  const fill = () => {
    if (!node.open || node.childElementCount > 1) return
    if (lines?.length) node.append(code(lines))
    const why = cut ? tr('Дальше не показано: изменений слишком много.') : lines ? !lines.length && tr('Строк в нём не прибавилось и не убавилось.') : added === undefined ? tr('Это не текст, показать нечего.') : tr('Изменений слишком много, чтобы показать их здесь.')
    if (why) node.append(el('p', 'small', why))
  }
  node.ontoggle = () => { open[node.open ? 'add' : 'delete'](key); fill() }
  node.open = open.has(key)
  fill()
  return node
}

/** Many files behind one line: how many and how many lines, the list opens on a press. `blocks` remembers which are open. */
export function fileList(files: FileDiff[], open: Set<string>, keyPrefix = '', blocks?: Set<string>): HTMLElement {
  if (!files.length) return el('p', 'sum', tr('Файлы не менялись'))
  const added = total(files, 'added'), removed = total(files, 'removed')
  const plus = el('span', 'plus', `+${added}`), minus = el('span', 'minus', `−${removed}`), all = tr`Файлов: ${files.length}, +${added} −${removed}`
  const summary = el('summary', '', el('span', 'files-sum', tr`Файлов: ${files.length}, `), el('span', 'counts', plus, ' ', minus))
  summary.setAttribute('aria-label', tr`${all}. Добавлено строк ${added}, удалено строк ${removed}. Показать список файлов`)
  const key = `${keyPrefix}:files`
  const node = el('details', 'files-block', summary, el('div', 'files-list',
    ...files.map(item => file(item, open, keyPrefix ? `${keyPrefix}:${item.path}` : item.path))))
  if (blocks) {
    node.ontoggle = () => { blocks[node.open ? 'add' : 'delete'](key) }
    node.open = blocks.has(key)
  }
  return node
}

/** What the common check has shown: the outcome in one line, what does not belong to any point in full, and every point closed. */
export function factList(facts: Handover['facts'], open = new Set<string>(), remarks = false): HTMLElement {
  const { state, text } = factSummary(facts, remarks), others = facts.filter(fact => !isPoint(fact))
  const sum = el('p', 'facts-sum', markOf(state === 'ok' ? 'yes' : state === 'bad' ? 'no' : 'unknown'), el('span', '', text))
  sum.dataset.state = state
  const items = facts.filter(isPoint).map(({ item, met, text }) => {
    const node = el('details', 'fact', el('summary', '', markOf(met), el('span', 'fact-item', decodePercents(item)),
      met !== 'yes' && el('span', 'fact-state', met === 'no' ? tr('не выполнено') : tr('не проверено'))))
    node.dataset.state = met
    const fill = () => {
      if (!node.open || node.childElementCount > 1) return
      node.append(el('p', 'fact-full', decodePercents(text)))
    }
    node.ontoggle = () => { open[node.open ? 'add' : 'delete'](text); fill() }
    node.open = open.has(text)
    fill()
    return node
  })
  return el('div', 'facts-block', sum, others.length > 0 && plainFacts(others), el('ul', 'facts over fact-list', ...items.map(node => el('li', '', node))))
}

/** A plain list of facts, for one part of a goal and for the notes of an ordinary acceptance. */
export const plainFacts = (facts: Handover['facts']): HTMLElement => el('ul', 'facts over', ...facts.map(({ text, good }) => {
  const mark = el('i', 'mark')
  mark.dataset.met = good ? 'yes' : 'unknown'
  return el('li', '', mark, el('span', '', text))
}))
export const lostList = (lost: Handover['lost']): HTMLElement =>
  el('div', 'lost', el('p', '', tr('Сохранить не получится')), el('ul', '', ...lost.map(({ path, why }) => el('li', '', el('b', '', path), `: ${why}`))))
export const sumLine = (files: FileDiff[]): HTMLElement =>
  el('p', 'sum', files.length ? tr`Файлов: ${files.length}` : tr('Файлы не менялись'), files.length > 0 && counts(total(files, 'added'), total(files, 'removed')))

const consequence = ({ to, base }: Handover): string => to === 'folder'
  ? tr('Изменения появятся в вашей папке, коммита не будет. Потом можно вернуть как было.')
  : tr`Работа сохранится одним коммитом в новой ветке${base ? tr` от ${base.name}, какой она была ${date(base.at)}` : ''}. Папка не изменится, на сервер ничего не уйдёт. Проверки git этого проекта не запустятся.`

/** `criteria` is the list of the task made by the page. */
export function acceptance({ api, attempt, drafts }: Host, id: string, waiting: () => Waiting | undefined, criteria: Section): Section {
  const about = el('div', 'about-work'), notes = el('section', 'notes'), changes = el('section', 'files'), decision = el('section', 'decision')
  const node = el('div', 'acceptance', about, criteria.node, notes, changes, decision)
  const opened = new Set<string>(), openedFiles = new Set<string>()
  const draft = `note:${id}`
  let asked = '', shown = '', returning = drafts.has(draft)
  notes.hidden = true
  const path = `/api/tasks/${encodeURIComponent(id)}`
  const block = (title: string, ...children: Child[]) => el('section', '', el('h3', '', title), ...children)

  function draw(work: Handover): void {
    const { files, unknown, facts, along, lost, said, asked, title, why, cost, ticket, report } = work
    about.replaceChildren(...[
      report && block(tr('Коротко'), ...report.slice(1).map(line => el('p', '', line))),
      why && block(tr('Почему остановилась'), el('p', 'long', why)),
      asked !== title && block(ticket ? tr`Что было в ${ticket.key}` : tr('Вы просили'), el('p', 'long asked', asked), ticket && outside(ticket.url, tr('Открыть в Jira'))),
      !report && said.length > 0 && block(tr('Что вышло'), ...said.map(text => el('p', '', text))),
    ].filter(Boolean) as Node[])
    notes.hidden = !facts.length && !cost
    notes.replaceChildren(el('h3', '', tr('Что стоит знать')), cost ? el('p', 'small', tr`Деньги: ${spentText(cost)}`) : '', plainFacts(facts))
    changes.replaceChildren(...[
      el('h3', '', tr('Что изменилось')),
      files ? fileList(files, opened, '', openedFiles) : el('p', 'long', tr`Точно не известно, поэтому принять эту работу нельзя. Верните её с замечанием, и команда уберёт помеху.\nМешает: ${unknown}`),
      along.length > 0 && el('p', 'small', tr`Ещё перейдёт в папку, хотя git этого не хранит: ${along.join(', ')}. «Вернуть как было» это не уберёт`),
      lost.length > 0 && lostList(lost),
    ].filter(Boolean) as Node[])
    decide(work)
  }

  function decide(work: Handover): void {
    const post = (action: string, body: object, done: string) => attempt(() => api(`${path}/${action}`, 'POST', body), done)
    // A refusal may have changed what the owner has to decide.
    const accept = async () => { if (!await post('accept', { agreed: work.lost.map(({ path }) => path) }, work.to === 'folder' ? tr('Принято, изменения в папке') : tr('Принято, работа сохранена веткой'))) void read(asked) }
    const back = button(tr('Вернуть с замечанием'), 'quiet', () => { returning = !returning; decide(work); if (returning) decision.querySelector('textarea')!.focus() })
    back.setAttribute('aria-expanded', String(returning))
    const field = el('textarea')
    field.id = 'note'
    field.rows = 2
    field.placeholder = tr('Что исправить')
    field.setAttribute('aria-label', tr('Что исправить'))
    field.value = drafts.get(draft) ?? ''
    field.oninput = () => { drafts.set(draft, field.value) }
    const send = act(tr('Отправить команде'), 'main', async () => {
      const text = field.value.trim()
      if (!text) return field.focus()
      if (await post('say', { text }, tr('Передал. Работа придёт сюда снова'))) drafts.delete(draft)
    })
    const can = Boolean(work.files?.length || (work.to === 'folder' && work.along.length))
    decision.replaceChildren(...[
      ...work.behind ? [el('p', '', tr('Пока работа ждала, в папке изменились те же места. Команда соединит обе правки, и работа придёт сюда снова.'))]
        : returning ? [field] : can ? [el('p', 'small', consequence(work))] : [],
      el('div', 'actions',
        work.behind ? act(tr('Соединить правки'), 'main', () => post('say', { text: JOIN }, tr('Передал. Работа придёт сюда снова')))
          : returning ? send : can && act(work.state === 'done' ? tr('Принять') : tr('Принять как есть'), 'main', accept),
        !work.behind && (returning ? button(tr('Отмена'), 'quiet', () => { returning = false; drafts.delete(draft); decide(work) }) : back),
        !returning && sure(tr('Отклонить'), tr('Точно удалить эту работу?'), () => post('reject', {}, tr('Работа отклонена, папка не менялась')))),
    ].filter(Boolean) as Node[])
  }

  async function read(key: string): Promise<void> {
    try {
      const work = await api(`${path}/handover`) as Handover
      const now = JSON.stringify(work)
      if (key !== asked || now === shown) return
      shown = now
      draw(work)
    } catch (error) {
      asked = '' // the next change of the graph asks again
      if (!shown) about.replaceChildren(el('p', '', tr`Не получилось открыть работу: ${(error as Error).message}`))
    }
  }

  return {
    node,
    refresh() {
      const item = waiting()
      if (!item) return
      criteria.refresh()
      const key = JSON.stringify([item.state, item.at])
      if (key !== asked) void read(asked = key)
    },
  }
}
