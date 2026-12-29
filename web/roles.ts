import type { RoleId, Settings } from '../src/types.ts'
import { singles, unpinned } from './choice.ts'
import { choices } from './duty.ts'
import { act, button, el, focusOn, sure, type Child } from './parts.ts'
import { origin, text, type Form } from './settings.ts'
import { skillsBlock } from './skills.ts'

const QUEUE: Record<RoleId, string> = {
  lead: 'Работу берёт первый свободный сверху.',
  builder: 'Работу берёт первый свободный сверху. Так для всех исполнителей команды.',
  reviewer: 'Берёт первый свободный сверху. Кто сам писал этот код, встаёт в конец.',
}
const EXAMPLES: Record<RoleId, string> = {
  lead: 'Например: не дели мелкие задачи', builder: 'Например: пиши тесты к каждой правке', reviewer: 'Например: сначала смотри вход и оплату',
}

/** The queue of a role and what its agents are told, for one crew or for all. */
export function roleFields(form: Form, role: RoleId): Child[] {
  const { data: { roles, team, agents }, crew } = form
  const { usual, common, own } = roles[role]
  const mine = crew === undefined ? common : own, base = crew === undefined ? {} : common
  const change = (part: object) => ({ roles: { [role]: part } })
  const inherited = base.agents ?? team
  return [
    queueField(form, role, mine.agents, base.agents, QUEUE[role],
      origin(form, `fold-${role}-more`, mine.agents !== undefined, inherited.map(id => nameIn(agents, id)).join(', '), () => form.save(change({ agents: null })))),
    text(form, `${role}-prompt`, {
      title: 'Что ещё учитывать', hint: 'Эти слова получит каждый, кто берёт эту работу.', rows: 3, holder: EXAMPLES[role],
      value: mine.prompt ?? base.prompt ?? '', own: mine.prompt !== undefined, usual: base.prompt ? '' : 'ничего', change: prompt => change({ prompt }),
    }),
    text(form, `${role}-duty`, {
      title: 'За что отвечает', hint: role === 'builder' ? 'Если ведущий не сказал точнее.' : undefined, rows: 2,
      value: mine.duty ?? base.duty ?? usual.duty, own: mine.duty !== undefined, change: duty => change({ duty }),
    }),
  ]
}

const nameIn = (agents: Settings['agents'], id: string) => agents.find(agent => agent.id === id)?.name ?? id

/** Who takes this work, in what order. `mine`: set here; `common`: for all crews. `last` says whose value it is. */
function queueField(form: Form, role: string, mine: string[] | undefined, common: string[] | undefined, about: string, last: Child): HTMLElement {
  const { data: { team, agents }, crew } = form
  // An agent that is gone from the settings holds no place.
  const queue = (mine ?? common ?? team).filter(id => agents.some(agent => agent.id === id))
  const order = (next: string[]) => form.save({ roles: { [role]: { agents: next } } }, 'Сохранено. Подействует со следующего шага')
  const swap = (at: number, to: number) => { const next = [...queue]; [next[at], next[to]] = [next[to]!, next[at]!]; return order(next) }

  const rows = queue.map((id, place) => {
    const { name, about, why } = agents.find(agent => agent.id === id)!
    const tool = (sign: string, action: string, off: boolean, run: () => Promise<unknown>) => {
      const node = button(sign, 'move', run)
      node.id = `set-${role}-${id}-${action}`
      node.disabled = off
      node.setAttribute('aria-label', `${name}: ${action}`)
      return node
    }
    return el('li', why ? 'off' : '', el('span', 'place', String(place + 1)), el('span', '', el('b', '', name), (why ?? about) !== name && el('span', 'small', why ?? about)),
      tool('↑', 'выше', !place, () => swap(place, place - 1)), tool('↓', 'ниже', place === queue.length - 1, () => swap(place, place + 1)),
      tool('×', 'убрать из очереди', false, () => order(queue.filter(other => other !== id))))
  })
  const chosen = !mine && !common && { ...form.data.usual, ...form.data.common, ...form.data.own }.choice !== 'off'
  const spare = agents.filter(({ id }) => !queue.includes(id))
  const picks = spare.map(({ id, name, about, why }) => {
    const node = act('', 'pick', () => order([...queue, id]))
    node.id = `set-${role}-${id}-добавить`
    node.append(name, (why ?? about) !== name ? el('span', 'small', why ?? about) : '')
    node.disabled = why !== undefined
    return node
  })
  return el('div', 'field', el('p', 'label', 'Очередь'), el('p', 'small', chosen ? 'Сейчас baton подбирает сам, а эта очередь на случай, когда подходящих нет. Измените её, и работать будут только они, по порядку.' : about), el('ol', 'queue', ...rows),
    spare.length > 0 && form.fold(`${role}-more`, 'Добавить в очередь', () => [el('div', 'choice', ...picks)]),
    crew !== undefined && !form.data.crew?.closed && form.fold(`${role}-single`, 'Добавить отдельную модель', () => [singles(form, queue, id => order([...queue, id]))]),
    last)
}

// ---------- roles that the owner makes ----------

type Own = Settings['made'][number]
export type NewRole = Pick<Own, 'title'> & { duty?: string, looks?: boolean, after?: boolean }

// Two neighbouring buttons and a line about the pressed one.
function either(id: string, title: string, now: boolean, [no, yes]: [string, string], about: string, save: (on: boolean) => Promise<unknown>): HTMLElement {
  return el('div', 'field', el('p', 'label', title), choices(title, id, [[no, !now, () => save(false)], [yes, now, () => save(true)]]), el('p', 'small', about))
}
const looksField = (id: string, looks: boolean, save: (on: boolean) => Promise<unknown>) =>
  either(`${id}-looks`, 'Что ему можно', looks, ['Меняет файлы', 'Только смотрит'], looks ? 'Читает проект и говорит, что не так. Файлы не трогает.' : 'Делает свою часть работы сам.', save)
const afterField = (id: string, after: boolean, save: (on: boolean) => Promise<unknown>) =>
  either(`${id}-after`, 'Когда он работает', after, ['Когда позовёт ведущий', 'После каждой работы'],
    after ? 'Что он найдёт, вернётся на исправление, как замечания проверяющего.' : 'Ведущий сам отдаст ему подходящую часть задачи.', save)

/** Everything about one of them. */
export function ownFields(form: Form, role: Own): Child[] {
  const { id, title, duty, prompt = '', agents } = role, looks = role.looks === true, after = role.after === true
  const change = (part: object) => ({ roles: { [id]: part } }), few = unpinned(form.data, id)
  const away = sure('Убрать роль', () => form.host.works(form.crew!, id) ? 'Он закончит начатое. Точно убрать?' : 'Точно убрать?', async () => {
    if (await form.save({ roles: { [id]: null } }, `${title}: больше не в команде`) && document.activeElement === document.body) focusOn(document.getElementById('fold-role-new') ?? document.getElementById('panel'))
  })
  away.id = `set-${id}-drop`
  return [
    text(form, `${id}-title`, { title: 'Имя', value: title, change: title => change({ title }), done: 'Сохранено' }),
    text(form, `${id}-duty`, { title: 'За что отвечает', hint: 'По этим словам ведущий решает, что ему отдать.', rows: 2, value: duty, change: duty => change({ duty }) }),
    looksField(`set-${id}`, looks, looks => form.save(change({ looks }))),
    afterField(`set-${id}`, after, after => form.save(change({ after }))),
    text(form, `${id}-prompt`, { title: 'Что ещё учитывать', hint: 'Эти слова получит каждый, кто берёт эту работу.', rows: 3, holder: 'Например: проверяй и на телефоне', value: prompt, change: prompt => change({ prompt }) }),
    !form.data.crew?.closed && queueField(form, id, agents, undefined, 'Работу берёт первый свободный сверху.',
      agents && el('p', 'origin', 'Закреплено вами', act('Снять закрепление', 'back', () => form.save(change({ agents: few }), few ? 'Закрепление снято' : 'Сохранено. RunMarshal подберёт сам')))),
    skillsBlock(form, id),
    el('div', 'field', el('div', 'actions', away)),
  ]
}

const READY: Required<NewRole>[] = [
  { title: 'Тестировщик', duty: 'Пробует готовое как обычный пользователь и говорит, что не работает', looks: true, after: true },
  { title: 'Дизайнер', duty: 'Делает страницы красивыми и понятными, на компьютере и на телефоне', looks: false, after: false },
  { title: 'Безопасность', duty: 'Ищет, где можно обойти вход, подменить данные или украсть ключи', looks: true, after: true },
]

/** A name and one sentence are enough, the rest has a value already. What is typed outlives the panel. */
export function newRole(form: Form): Child[] {
  const draft = (field: string) => form.draft(`new-role-${field}`), fields = ['title', 'duty', 'looks', 'after'].map(draft)
  const [titled, meant, looks, after] = fields as [typeof fields[0], typeof fields[0], typeof fields[0], typeof fields[0]]
  const typed = (node: HTMLInputElement | HTMLTextAreaElement, id: string, title: string, holder: string, kept: typeof titled) => {
    const label = el('label', '', title)
    label.htmlFor = node.id = `new-role-${id}`
    node.placeholder = holder
    node.value = kept.get() ?? ''
    node.oninput = () => kept.set(node.value)
    return el('div', 'field', label, node)
  }
  const name = el('input'), duty = el('textarea'), wrong = el('p', 'wrong'), both = el('div', 'both')
  duty.rows = 2
  name.maxLength = 60
  wrong.role = 'alert'
  wrong.hidden = true
  const turn = (kept: typeof titled) => async (on: boolean) => { on ? kept.set('yes') : kept.drop(); draw() }
  const draw = () => both.replaceChildren(looksField('new-role', looks.get() !== undefined, turn(looks)), afterField('new-role', after.get() !== undefined, turn(after)))

  const add = act('Добавить', 'main', async () => {
    const title = name.value.trim()
    if (!title) return name.focus()
    const refused = await form.add({ title, ...(duty.value.trim() && { duty: duty.value.trim() }), ...(looks.get() && { looks: true }), ...(after.get() && { after: true }) })
    wrong.textContent = refused.wrong ?? ''
    wrong.hidden = !refused.wrong
    if (!refused.id) return
    fields.forEach(field => field.drop())
    const fold = document.getElementById(`fold-${refused.id}`)
    focusOn(fold)
    fold?.scrollIntoView({ block: 'start' })
  })
  add.id = 'new-role-add'
  const examples = el('div', 'choice examples', ...READY.map(ready => {
    const node = button(ready.title, 'pick', () => {
      name.value = ready.title
      titled.set(ready.title)
      // His own words are not lost to an example.
      if (!duty.value.trim() || READY.some(other => other.duty === duty.value)) { duty.value = ready.duty; meant.set(ready.duty) }
      for (const [kept, on] of [[looks, ready.looks], [after, ready.after]] as const) on ? kept.set('yes') : kept.drop()
      draw()
    })
    node.id = `new-role-as-${ready.title}`
    return node
  }))
  examples.role = 'group'
  examples.ariaLabel = 'Готовые примеры'
  const first = typed(name, 'title', 'Имя', 'Например: Переводчик', titled)
  first.append(el('p', 'small', 'Или возьмите готовое и поправьте:'), examples)
  name.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); duty.value.trim() ? add.click() : duty.focus() } }
  draw()
  return [first, typed(duty, 'duty', 'За что отвечает', 'Одной фразой: что он делает для команды', meant), both, wrong, el('div', 'actions', add)]
}
