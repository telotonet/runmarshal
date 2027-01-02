import { tr } from './language.ts'
import { acceptance, fileList, lostList, plainFacts } from './accept.ts'
import { act, button, el, sure } from './parts.ts'
import type { Child } from './parts.ts'
import { knowsBlock } from './knows.ts'
import { permitScreen } from './permit.ts'
import { commonSettings, crewSettings } from './settings.ts'
import type { Host as Lent, Section } from './settings.ts'
import { newSource, sourceSettings } from './source.ts'
import { live, strip } from './marshal-parts.ts'
import type { Host } from './marshal-parts.ts'
import type { GoalHandover } from '../src/goal.ts'

// Settings of the crews, what comes to them by itself, and the work that waits to be accepted. These forms draw themselves, so a redraw of the page leaves them alone.

const drafts = new Map<string, string>()
function lent(host: Host): Lent {
  return {
    drafts, api: host.api, say: text => host.tell(text),
    async attempt(run, done) {
      let message: string | undefined
      const ok = await host.attempt(async () => { message = (await run() as { message?: string } | undefined)?.message })
      if (ok && (message ?? done)) host.tell((message ?? done)!)
      return ok
    },
    choose(target) {
      const [, source] = /\/source:(.+)$/.exec(target) ?? [], [, task] = /^accept:(.+)$/.exec(target) ?? []
      if (source) host.open({ kind: 'source', id: source })
      else if (task) host.open({ kind: 'accept', id: task })
      else if (target.startsWith('ticket:')) { host.open(); host.go('you') }
      else host.open({ kind: 'setup', id: target })
    },
    common(field) { host.open(); host.go('crews'); setTimeout(() => document.getElementById(`set-${field}`)?.focus(), 400) },
    works: (crew, role) => host.graph.crews.find(({ id }) => id === crew)?.members.some(member => (member.own ?? member.role) === role && ['working', 'checking', 'waiting', 'you'].includes(member.state)) ?? false,
  }
}

export const crewsView = (host: Host): Child[] => [live('common', () => commonSettings(lent(host)))]

/** Who may see the code of the project. */
function permit(host: Host, id: string, closed?: string): Section {
  const node = el('section'), path = `/api/crews/${encodeURIComponent(id)}/permit`
  const read = () => void host.api(path).then(found => node.replaceChildren(el('h3', '', closed ? tr('Проект закрыт') : tr('Кому можно отдавать код')), permitScreen(found, answer => host.attempt(async () => { await host.api(path, 'POST', answer); read() }), closed)), error => node.replaceChildren(el('p', 'wrong', error.message)))
  read()
  return { node, refresh() {} }
}

export function setupPanel(host: Host, id: string): Child[] | undefined {
  const crew = host.graph.crews.find(crew => crew.id === id)
  if (!crew) return
  const own = lent(host), sources = (host.graph.sources ?? []).filter(source => source.crew === id)
  return [
    el('header', '', el('small', '', tr('Настройки команды')), el('h2', '', crew.name), el('div', 'acts links', button(tr('К команде'), 'text', () => host.open({ kind: 'crew', id })))),
    crew.locked && live(`locked-${id}`, () => permit(host, id, crew.locked)),
    live(`crew-${id}`, () => crewSettings(own, id)),
    el('section', 'part', el('header', '', el('h3', '', tr('Дела по расписанию и тикеты')), button(tr('Добавить'), 'text', () => host.open({ kind: 'source', to: id }))),
      ...sources.map(({ id, name, words }) => strip({ state: 'next', sign: '', title: name, note: words, open: () => host.open({ kind: 'source', id }) })), !sources.length && el('p', 'none', tr('Пока задачи даёте только вы.'))),
    live(`knows-${id}`, () => knowsBlock(own, id)),
    !crew.locked && live(`permit-${id}`, () => permit(host, id)),
  ]
}

export function sourcePanel(host: Host, id: string | undefined, crew: string | undefined): Child[] | undefined {
  const known = host.graph.sources?.find(source => source.id === id)
  if (id ? !known : !crew) return
  const back = known?.crew ?? crew!
  return [
    el('header', '', el('h2', '', known?.name ?? tr('Новое постоянное дело')), el('div', 'acts links', button(tr('Настройки команды'), 'text', () => host.open({ kind: 'setup', id: back })))),
    live(id ? `source-${id}` : `source-new-${crew}`, () => id ? sourceSettings(lent(host), id, () => host.graph.crews.map(({ id, name }) => ({ id, name })), () => host.graph.sources?.find(source => source.id === id)) : newSource(lent(host), crew!)),
  ]
}

/** What several crews have made together. It is taken or refused as one. */
function goalWork(host: Host, id: string): Section {
  const node = el('div', 'acceptance'), path = `/api/tasks/${encodeURIComponent(id)}`, opened = new Set<string>()
  const press = (action: string, body: object, done: string) => host.attempt(() => host.api(`${path}/${action}`, 'POST', body), done).then(ok => { if (ok) host.open() })
  host.api(`${path}/handover`).then(({ goal }: { goal: GoalHandover }) => node.replaceChildren(
    ...goal.parts.map(part => el('section', '', el('h3', '', part.crewName), part.facts && plainFacts(part.facts), part.files ? fileList(part.files, opened, part.task) : el('p', 'wrong', part.unknown), part.lost.length > 0 && lostList(part.lost))),
    el('section', 'decision', el('div', 'actions', act(tr('Принять'), 'main', () => press('accept', { agreed: goal.parts.flatMap(({ lost }) => lost.map(({ path }) => path)) }, tr('Принято'))),
      sure(tr('Отклонить'), tr('Точно удалить эту работу?'), () => press('reject', {}, tr('Работа отклонена, папка не менялась')))))), error => node.replaceChildren(el('p', 'wrong', error.message)))
  return { node, refresh() {} }
}

export function acceptPanel(host: Host, id: string): Child[] | undefined {
  const whole = host.graph.attention.find(({ goal }) => goal === id)
  if (whole) return [el('header', '', el('h2', '', whole.text)), live(`goal-${id}`, () => goalWork(host, id))]
  const find = () => host.graph.crews.flatMap(({ inbox }) => inbox).find(item => item.id === id), item = find()
  return item && [el('header', '', el('small', '', host.graph.crews.find(({ inbox }) => inbox.includes(item))?.name), el('h2', '', item.title)),
    live(`accept-${id}`, () => acceptance(lent(host), id, find, { node: el('div'), refresh() {} }))]
}
