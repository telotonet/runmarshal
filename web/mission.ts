import type { Graph, Mission } from '../src/types.ts'
import { button, el } from './parts.ts'
import { keptHere } from './kept.ts'

export function mountMission(graph: () => Graph | undefined, api: (path: string, method: string, body: unknown) => Promise<any>, jump: (target: string) => void) {
  const box = el('dialog', 'mission'), goal = el('textarea'), budget = el('input')
  box.ariaLabel = 'Директор'
  goal.rows = 3
  goal.maxLength = 4000
  goal.placeholder = 'Например, выпустить новую версию. Обновить API, интерфейс и документацию.'
  goal.ariaLabel = 'Цель'
  budget.type = 'number'
  budget.min = '0.01'
  budget.max = '1000'
  budget.step = '0.01'
  budget.placeholder = 'По лимитам команд'
  const candidates = el('div', 'ms-picks'), parts = el('section', 'ms-parts'), status = el('p', 'ms-status')
  status.role = 'status'
  const close = button('×', '', () => box.close())
  close.ariaLabel = 'Закрыть'
  const draft = button('Составить план', 'ms-outline', () => void act(false))
  const run = button('Запустить', 'ms-primary', () => void act(true))
  const foot = el('footer', '', draft, run)
  const name = (id: string) => graph()?.crews.find(c => c.id === id)?.name ?? id
  const cost = el('label', 'ms-budget', 'Бюджет на исполнение, $', budget)
  const body = el('div', 'ms-body', goal, cost, el('p', 'ms-help', 'Учитываются известные расходы API. Подписки и запросы без цены не входят в лимит.'),
    el('h3', '', 'Из каких команд выбирать'), candidates, parts, status)
  box.append(el('header', '', el('h2', '', 'Директор'), close), body, foot)
  document.body.append(box)
  let selected = new Set<string>(), plan: Mission | undefined, busy = false
  function ready() {
    goal.disabled = budget.disabled = busy
    for (const field of box.querySelectorAll('button, .ms-parts input, .ms-parts textarea') as NodeListOf<HTMLButtonElement>) field.disabled = busy
    close.disabled = false
    draft.disabled = run.disabled = busy || !goal.value.trim() || !selected.size
    run.textContent = plan ? 'Запустить план' : 'Поручить директору'
    draft.textContent = plan ? 'Пересобрать' : 'Составить план'
  }
  function invalidate() {
    plan = undefined
    parts.replaceChildren()
    keptHere.set('baton-goal-draft', goal.value)
    status.textContent = 'До четырёх проектов на этой машине. Директор сам распределит работу. Можно сначала проверить план.'
    ready()
  }
  let manual = false, preferredId: string | undefined
  const eligible = () => (graph()?.crews ?? []).filter(c => !c.work && !c.locked && !c.nobody)
  function suggest() {
    const list = eligible(), words = goal.value.toLowerCase()
    const mentioned = list.filter(c => [c.name, c.project].some(n => n.length >= 3 && words.includes(n.toLowerCase())))
    const choices = mentioned.length ? mentioned : list.filter(c => c.id === preferredId || list.length === 1)
    selected = new Set(choices.slice(0, 4).map(c => c.id))
    choose()
  }
  goal.oninput = () => { if (!manual) suggest(); invalidate() }
  budget.oninput = invalidate
  function choose() {
    candidates.replaceChildren(...eligible().map(c => {
      const pick = button(c.name, '', () => {
        manual = true
        if (selected.has(c.id)) selected.delete(c.id)
        else if (selected.size === 4) { status.textContent = 'Выбрано четыре команды. Снимите отметку с одной из них.'; return }
        else selected.add(c.id)
        pick.setAttribute('aria-pressed', String(selected.has(c.id)))
        invalidate()
      })
      pick.title = c.duty || c.project
      pick.setAttribute('aria-pressed', String(selected.has(c.id)))
      return pick
    }))
  }
  function edit(result: Mission & { mode: string, model?: string }) {
    plan = result
    parts.replaceChildren(el('h3', '', 'План работы'))
    for (const part of result.parts) {
      const task = el('textarea')
      task.value = part.task
      task.rows = 3
      task.ariaLabel = 'Задача · ' + name(part.crew)
      task.oninput = () => { part.task = task.value }
      const amount = el('input')
      amount.type = 'number'
      amount.step = '0.01'
      amount.min = '0.01'
      amount.ariaLabel = 'Бюджет · ' + name(part.crew)
      amount.value = String(part.budget ?? '')
      amount.oninput = () => { part.budget = amount.valueAsNumber }
      parts.append(el('article', '', el('div', '', el('b', '', name(part.crew)), result.budget ? el('label', '', '$ ', amount) : null), task))
    }
    status.textContent = (result.mode === 'model' ? 'План составила модель ' + result.model : 'Локальное распределение без модели') + '. Перед запуском можно изменить поручения.'
    parts.scrollIntoView({ block: 'nearest' })
  }
  async function act(start: boolean) {
    if (busy || !goal.value.trim() || !selected.size) return
    if (!budget.reportValidity()) return
    busy = true
    ready()
    status.textContent = start ? 'Распределяю работу…' : 'Подбираю исполнителей…'
    try {
      const result = await api('/api/missions', 'POST', { goal: goal.value, crews: [...selected], run: start,
        ...(budget.value && { budget: Number(budget.value) }), ...(plan && start && { parts: plan.parts }) })
      if (start) {
        if (!result.id) throw new Error('Служба не вернула номер работы')
        keptHere.drop('baton-goal-draft')
        plan = undefined
        goal.value = ''
        parts.replaceChildren()
        status.textContent = 'Запущено · ' + result.id
        if (box.open) { box.close(); jump(result.target) }
      } else edit(result)
    } catch (e) { status.textContent = (e as Error).message }
    finally { busy = false; ready() }
  }
  return (text = '', preferred?: string) => {
    if (!busy && (text || !goal.value)) {
      goal.value = text || keptHere.get('baton-goal-draft') || ''
      preferredId = preferred
      manual = false
      budget.value = ''
      suggest()
      invalidate()
      if (!eligible().length) status.textContent = 'Для запуска нужна хотя бы одна команда личного проекта с доступным исполнителем.'
    }
    box.showModal()
    if (!busy) goal.focus()
  }
}
