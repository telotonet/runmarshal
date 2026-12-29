import type { GraphCrew, Task } from '../src/types.ts'
import { moment } from './graph.ts'
import { act, el, redraw, sure, type Child } from './parts.ts'
import type { Host, Section } from './settings.ts'

// A task that waits for a word of the owner: a ticket he may take or not, or the questions of the lead.
// Everything that others have written is put here as a plain text, so there is nothing in it that he does not see.

type Waiting = GraphCrew['inbox'][number]

export function outside(address: string, words: string): HTMLElement | undefined {
  if (!URL.canParse(address) || !/^https?:$/.test(new URL(address).protocol)) return undefined
  const node = el('a', 'outside', words)
  node.href = address
  node.target = '_blank'
  node.rel = 'noopener noreferrer'
  return node
}

export function ticketCard({ api, attempt, drafts }: Host, id: string, waiting: () => Waiting | undefined): Section {
  const node = el('div', 'ticket')
  const path = `/api/tasks/${encodeURIComponent(id)}`, draft = `ticket:${id}`
  let asked = '', shown = ''

  function draw({ ticket, asks, note, source, createdAt }: Task): Child[] {
    const answering = asks === 'answer', found = ticket && !ticket.url // by an agent, not by baton in Jira
    const post = (action: string, body: object, done: string) => attempt(() => api(`${path}/${action}`, 'POST', body), done)
    const field = el('textarea')
    field.id = 'ticket-words'
    field.rows = 3
    field.placeholder = answering ? 'Напишите, как поступить' : ticket?.bare ? 'Например: добавь кнопку «Повторить заказ» в список заказов' : 'Можно ничего не добавлять'
    field.value = drafts.get(draft) ?? ''
    const label = el('label', '', answering ? 'Ваш ответ' : ticket?.bare ? 'Что сделать' : 'Что добавить от себя')
    label.htmlFor = field.id
    const go = act(answering ? 'Ответить' : 'Взять', 'main', async () => {
      const text = field.value.trim()
      if (!text && (answering || ticket?.bare)) return field.focus()
      if (await post(text ? 'say' : 'resume', text ? { text } : {}, answering ? 'Передал. Ведущий продолжит с вашим ответом' : 'Взял. Команда начинает с плана')) drafts.delete(draft)
    })
    go.id = 'ticket-take'
    const ready = () => { go.disabled = !field.value.trim() && Boolean(answering || ticket?.bare) }
    field.oninput = () => { drafts.set(draft, field.value); ready() }
    ready()
    const no = act(answering ? 'Не продолжать' : 'Не брать', 'quiet', () => post('reject', {}, answering ? 'Работа отклонена' : `Не берём.${ticket?.url ? ` Передумаете: «Всё-таки взять» в панели команды или скажите агенту «возьми ${ticket.key}»` : ''}`))
    no.id = 'ticket-drop'
    const again = ticket?.changed && source !== undefined && act('Показать новый текст', 'quiet', () => attempt(() => api(`/api/sources/${encodeURIComponent(source)}/check`, 'POST', { ticket: ticket.key }).then(() => undefined), 'Теперь здесь новый текст'))
    if (again) again.id = 'ticket-again'
    const written = ticket && [el('p', 'words', ticket.text || 'Описания нет.'), outside(ticket.url, `Открыть ${ticket.key} в Jira`)]
    return [
      answering && el('section', '', el('h3', '', 'Команда спрашивает'), el('p', 'long', (note ?? '').replace(/^Вопросы?[^\n]*:\n/, ''))),
      ticket?.gone && !answering && el('section', 'changed', el('p', '', `${ticket.gone}. Скорее всего, брать его уже не нужно. Решать вам.`)),
      ticket?.changed && !answering && el('section', 'changed', el('p', '', 'В Jira этот тикет с тех пор изменили. Команда будет работать по тексту, который ниже.'), el('div', 'actions', again)),
      written && (answering ? el('details', '', el('summary', '', found ? 'Что нашлось' : 'Что написано в тикете'), ...written.filter(Boolean) as Node[])
        : el('section', '', el('h3', '', found ? 'Что нашлось' : 'Что написано в тикете'), ...written, el('p', 'small', found ? `Нашёл ИИ по вашей просьбе: ${moment(createdAt, Date.now())}. Проверьте, прежде чем брать.` : `Так было, когда baton его нашёл: ${moment(createdAt, Date.now())}. Писали другие люди.`))),
      el('section', '', ticket?.bare && !answering && el('p', '', 'В тикете не написано, что сделать. Допишите это сами.'),
        el('div', 'say', label, field), el('div', 'actions', go, no),
        !answering && el('p', 'small', found ? 'Пока вы не нажали «Взять», команда этого не начнёт.' : 'Пока вы не нажали «Взять», тикет не читает ни один ИИ. В Jira ничего не пишу.')),
    ]
  }

  async function read(key: string): Promise<void> {
    try {
      const { task } = await api(path) as { task: Task }
      const now = JSON.stringify([task.ticket, task.asks, task.note])
      if (key !== asked || now === shown || !task.asks) return
      shown = now
      redraw(node, () => draw(task))
    } catch (error) {
      asked = '' // the next change of the graph asks again
      if (!shown) node.replaceChildren(el('p', '', `Не получилось открыть: ${(error as Error).message}`))
    }
  }

  return { node, refresh() {
    const item = waiting(), key = item && JSON.stringify([item.asks, item.at])
    if (key && key !== asked) void read(asked = key)
  } }
}

/** The question of the lead in the panel of its crew: what the task came from, and the way out of it. The answer is written in the field under the talk. */
export function questionCard({ api, attempt }: Host, waiting: () => Waiting | undefined, job: () => string | undefined): Section {
  const node = el('section', 'ticket')
  let shown = ''

  function draw({ id, title, note }: Pick<Waiting, 'id' | 'title' | 'note'>, ticket?: Task['ticket']): Child[] {
    const drop = sure('Не продолжать', 'Точно не продолжать?', () => attempt(() => api(`/api/tasks/${encodeURIComponent(id)}/reject`, 'POST', {}), 'Работа отклонена'))
    drop.id = 'question-drop'
    drop.className = 'quiet'
    return [
      el('h3', '', 'Команда спрашивает'), id !== job() && el('p', 'job-title', title), el('p', 'long', (note ?? '').replace(/^Вопросы?:\s*/, '')),
      ticket && el('details', '', el('summary', '', ticket.url ? 'Что написано в тикете' : 'Что нашлось'), el('p', 'words', ticket.text || 'Описания нет.'), outside(ticket.url, `Открыть ${ticket.key} в Jira`)),
      el('p', 'small', 'Ответьте в поле «Написать команде». Если дело больше не нужно, от него можно отказаться.'), el('div', 'actions', drop),
    ]
  }

  return { node, refresh() {
    const item = waiting(), key = item ? JSON.stringify([item.id, item.note, item.at]) : ''
    node.hidden = !item
    if (key === shown) return
    shown = key
    if (!item) return node.replaceChildren()
    redraw(node, () => draw(item))
    // The graph keeps only the beginning of a long question.
    void api(`/api/tasks/${encodeURIComponent(item.id)}`).then(({ task }) => { if (shown === key && task?.asks) redraw(node, () => draw(task, task.ticket)) }, () => {})
  } }
}
