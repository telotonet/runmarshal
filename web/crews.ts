import { tr } from './language.ts'
import type { Graph, TalkRow } from '../src/types.ts'
import { act, el, redraw, type Child } from './parts.ts'
import type { Host, Section } from './settings.ts'
import { ofCrews } from './talk.ts'
import { handed, isSend, passed } from './task.ts'

// What crews say to each other, and what the owner says to several of them at once.

const FEW = 4 // so many messages are seen at once, or the field under them would be far away

/** The links between the two crews that these links join, both ways. */
export function linksOf(graph: Graph | undefined, ids: string[]): Graph['links'] {
  const one = graph?.links.find(({ id }) => ids.includes(id)), ends = [one?.from, one?.to]
  return graph?.links.filter(({ from, to }) => ends.includes(from) && ends.includes(to)) ?? []
}

/** The link along which this row of the talk of `crew` has gone. Rows of the old service have only names, new ones carry ids. */
export function linkOf(graph: Graph, crew: string | undefined, { who, to }: TalkRow): string | undefined {
  // Ids decide first: two crews may share a name.
  if (who.id && to?.id) {
    const ids = graph.links.find(link => {
      const [a, b] = [link.from, link.to]
      return (link.from === crew || link.to === crew) && ((a === who.id && b === to.id) || (a === to.id && b === who.id))
    })?.id
    if (ids) return ids
  }
  const name = (id: string) => graph.crews.find(crew => crew.id === id)?.name
  return graph.links.find(link => (link.from === crew || link.to === crew) && name(link.from) === who.name && name(link.to) === to?.name)?.id
    ?? graph.links.find(link => (link.from === crew || link.to === crew) && name(link.to) === who.name && name(link.from) === to?.name)?.id
}

/** A field whose words go to all of these crews. Who has heard them is said under it. */
function sayField(host: Host, label: string, crews: string[]): HTMLElement {
  const field = el('textarea'), draft = `say:${crews.toSorted().join()}`
  field.id = 'say-crews'
  field.rows = 3
  field.placeholder = tr('Например: поле total теперь называется sum')
  field.value = host.drafts.get(draft) ?? ''
  field.oninput = () => { host.drafts.set(draft, field.value) }
  const name = el('label', '', label), answer = el('p', 'small')
  name.htmlFor = field.id
  answer.role = 'status'
  const send = act(tr('Сказать'), 'main', async () => {
    const text = field.value.trim()
    if (!text) return field.focus()
    let heard: string | undefined
    answer.textContent = ''
    // Said is said, even when the graph cannot be read after it.
    await host.attempt(async () => { heard = (await host.api('/api/say', 'POST', { crews, text })).message })
    if (heard === undefined) return
    answer.textContent = heard
    if (field.value.trim() !== text) return
    field.value = ''
    host.drafts.delete(draft)
  })
  field.onkeydown = event => { if (isSend(event) && !send.disabled) { event.preventDefault(); send.click() } }
  return el('div', 'field noted', name, field, answer, el('div', 'actions', send))
}

export const sayToAll = (host: Host, graph: Graph, crews: string[]): HTMLElement =>
  el('section', '', el('h2', '', tr('Сказать всем')), el('p', 'up', graph.crews.filter(({ id }) => crews.includes(id)).map(({ name }) => name).join(', ')), sayField(host, tr('Что им сказать'), crews))

/** What the two crews of a line have said to each other. `lit`: the message that is looked at. */
export function wordsOf(host: Host, graph: () => Graph | undefined, ids: string[], lit?: string): Section {
  const { from, to } = linksOf(graph(), ids)[0]!, title = el('h2'), list = el('div'), open = new Set(lit ? [lit] : [])
  let rows: TalkRow[] | undefined, known: number | undefined, at: number | undefined, turn = 0, all = false, shown = ''

  function draw(): void {
    const now = JSON.stringify(rows)
    if (!rows || now === shown) return
    const first = !shown, passes = rows.map(handed).reverse()
    shown = now
    all ||= passes.findIndex(({ key }) => key === lit) >= FEW
    redraw(list, (): Child[] => {
      if (!passes.length) return [el('p', '', tr('Пока ничего не сообщали'))]
      if (passes.length <= FEW + 1) return [passed(passes, open, lit)]
      const summary = el('summary', '', tr`Раньше: ${passes.length - FEW}`), rest = el('details', '', summary, passed(passes.slice(FEW), open, lit))
      summary.id = 'words-before'
      rest.open = all
      rest.ontoggle = () => { if (rest.isConnected) all = rest.open }
      return [passed(passes.slice(0, FEW), open, lit), rest]
    })
    if (first) list.querySelector('.lit')?.scrollIntoView({ block: 'nearest' })
  }

  return {
    node: el('section', 'between', title, el('h3', '', tr('Последние сообщения')), list, sayField(host, tr('Сказать обеим'), [from, to])),
    refresh() {
      const now = graph()!, links = linksOf(now, ids), last = Math.max(0, ...links.map(({ last }) => last?.id ?? 0))
      const name = (id: string) => now.crews.find(crew => crew.id === id)?.name ?? id
      title.textContent = tr`${name(from)} и ${name(to)}`
      // Nothing tells of one that has been heard at last, so while any of them waits the list is read with every graph.
      if (at === now.at || (last === known && !rows?.some(({ mark }) => mark === 'waits'))) return
      at = now.at
      known = last
      const mine = ++turn
      host.api(`/api/links/${encodeURIComponent(links[0]!.id)}/news`).then(answer => {
        if (mine !== turn) return
        rows = (answer.rows as TalkRow[]).filter(ofCrews)
        draw()
      }).catch(() => { if (mine === turn) known = undefined })
    },
  }
}
