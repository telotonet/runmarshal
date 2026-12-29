import { tr } from './language.ts'
import type { Graph, RoleId } from '../src/types.ts'
import { el, button } from './parts.ts'
import { keptHere } from './kept.ts'

type Answer = { message: string, task?: string, source?: string, chart?: string, card?: string, clarify?: boolean, suggestion?: string }
type Entry = { text: string, answer: Answer }
export function mountCommand(graph: () => Graph | undefined, send: (body: { crew: string, who: RoleId, text: string }) => Promise<Answer>, open: (target: string) => void, charts: () => void, workspace: (id: string) => void) {
  const box = el('dialog', 'command'), history = el('div', 'command-log'), name = el('h2')
  box.ariaLabel = tr('Поручение агенту')
  history.role = 'log'
  const field = el('textarea'), close = button('×', 'command-close', () => box.close())
  field.rows = 3
  field.maxLength = 16000
  field.placeholder = tr('Напишите поручение…')
  field.ariaLabel = tr('Ваше сообщение')
  close.ariaLabel = tr('Закрыть')
  const submit = button(tr('Отправить'), 'main', post)
  const hint = el('p', 'command-hint', tr('Новые задачи выполняет команда. Для уточнения напишите «Передай команде…».'))
  const templates = el('div', 'command-examples')
  const status = el('p', 'command-status')
  status.role = 'status'
  const roles = { lead: tr('Ведущий'), builder: tr('Исполнитель'), reviewer: tr('Проверяющий') }
  let crew = '', who: RoleId = 'lead', messages: Entry[] = []
  const pending = new Map<string, string>()
  const errors = new Map<string, string>()
  const key = () => 'baton-command:' + crew + ':' + who
  const draft = () => key() + ':draft'
  for (const [label, text] of [[tr('Статус'), tr('Что сейчас в работе?')], [tr('Расписание'), tr('Покажи расписание')], [tr('Каждое утро'), tr('По будням в 09:00 проверяй сборку и сообщай об ошибках')], [tr('Диаграмма'), tr('Построй график задач по статусам')]]) {
    templates.append(button(label, '', () => { field.value = text; edit(); field.focus() }))
  }
  function edit() {
    if (field.value) keptHere.set(draft(), field.value)
    else keptHere.drop(draft())
    submit.disabled = pending.has(key()) || !field.value.trim()
  }
  function draw() {
    history.replaceChildren()
    const link = (label: string, action: () => void) => button(label + ' →', 'up', () => { box.close(); action() })
    for (const { text, answer } of messages) {
      const row = el('div', 'command-reply', el('p', '', answer.message))
      if (answer.task) row.append(link(tr('Открыть команду'), () => open(crew)))
      if (answer.source) row.append(link(tr('Открыть расписание'), () => open(crew + '/source:' + answer.source)))
      if (answer.chart) row.append(link(tr('Открыть диаграммы'), charts))
      if (answer.card) row.append(link(tr('На холст'), () => workspace(answer.card!)))
      if (answer.suggestion) row.append(button(answer.suggestion, 'quiet', () => { field.value = answer.suggestion!; edit(); field.focus() }))
      history.append(el('p', 'command-user', text), row)
    }
    const waiting = pending.get(key())
    if (waiting) history.append(el('p', 'command-user', waiting))
    status.textContent = waiting ? tr('Передаю поручение…') : errors.get(key()) ?? ''
    field.placeholder = waiting ? tr('Можно написать следующее сообщение…') : tr('Напишите поручение…')
    edit()
    history.scrollTop = history.scrollHeight
  }
  async function post() {
    const text = field.value.trim(), dest = key()
    if (!text || pending.has(dest)) return
    const thread = messages
    pending.set(dest, text)
    errors.delete(dest)
    field.value = ''
    draw()
    let error = ''
    try {
      const answer = await send({ crew, who, text })
      thread.push({ text, answer })
      if (thread.length > 12) thread.shift()
      keptHere.set(dest, JSON.stringify(thread))
    } catch (e) {
      error = (e as Error).message || tr('Нет ответа. Проверьте состояние команды перед повтором.')
      errors.set(dest, error)
      if (!keptHere.get(dest + ':draft')) keptHere.set(dest + ':draft', text)
    } finally {
      pending.delete(dest)
      if (dest === key()) {
        messages = thread
        if (error && !field.value) field.value = text
        draw()
        if (error) status.textContent = error
        if (box.open) field.focus()
      }
    }
  }
  field.oninput = edit
  field.onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void post() }
  }
  box.append(el('div', 'command-head', name, close), hint, history, status, templates, field,
    el('div', 'command-foot', el('small', '', tr('Shift + Enter для новой строки')), submit))
  document.body.append(box)
  return (id?: string, text?: string, role: RoleId = 'lead') => {
    const team = graph()?.crews.find(c => id ? c.id === id : !c.locked)
    if (!team) return
    crew = team.id
    who = role
    name.textContent = roles[role] + ' · ' + team.name
    try { messages = JSON.parse(keptHere.get(key()) ?? '[]') } catch { messages = [] }
    field.value = text ?? keptHere.get(draft()) ?? ''
    if (!box.open) box.showModal()
    draw()
    if (text) void post()
    else field.focus()
  }
}
