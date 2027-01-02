import { tr } from './language.ts'
import { choice, onlyFew, sources, unpinned } from './choice.ts'
import type { CommonLimits, Connections, RoleId, Settings } from '../src/types.ts'
import { act, button, el, focusOn, redraw, type Child } from './parts.ts'
import { newRole, ownFields, roleFields, type NewRole } from './roles.ts'
import { skillNews, skillsBlock } from './skills.ts'
import { through } from './through.ts'

// What the owner sets himself: the same fields for one crew and for all of them.

/** What the page lends to its parts. `attempt` shows an error and takes a fresh graph. */
export interface Host {
  api(path: string, method?: string, body?: unknown): Promise<any>
  attempt(run: () => Promise<unknown>, done?: string): Promise<boolean>
  say(text: string): void
  choose(id: string): void
  common(field: string): void        // the settings for all crews, at this field
  works(crew: string, role: string): boolean
  drafts: Map<string, string>        // what is typed and not saved yet: it outlives the panel
}
/** A part of the panel. `refresh` is called at every change of the graph. */
export interface Section { node: HTMLElement, refresh(): void }

export interface Form {
  data: Settings
  crew?: string                      // unset: for all crews
  draft(field: string): { get(): string | undefined, set(text: string): void, drop(): void }
  save(change: object, done?: string): Promise<boolean>
  add(role: NewRole): Promise<{ wrong?: string, id?: string }>
  host: Host
  fold(name: string, title: string, make: () => Child[]): HTMLElement
  turn(name: string, open: boolean): void // for the next time it is drawn
}
/** What a field needs of it. */
export type Fields = Pick<Form, 'draft' | 'save' | 'crew' | 'host'>

const FRESH = 3000
const NEXT_STEP = tr('Сохранено. Подействует со следующего шага')

export function form(host: Host, crew: string | undefined, make: (form: Form) => Child[]): Section {
  const node = el('section', 'settings')
  const opened = new Set<string>()
  const path = crew === undefined ? '/api/settings' : `/api/crews/${encodeURIComponent(crew)}`
  let shown = '', read = 0
  const self: Form = {
    data: undefined!, crew, host,
    draft(field) {
      const key = `${crew ?? ''}/${field}`
      return { get: () => host.drafts.get(key), set: text => void host.drafts.set(key, text), drop: () => void host.drafts.delete(key) }
    },
    save: (change, done = NEXT_STEP) => host.attempt(async () => {
      const { settings, note } = await host.api(path, 'PATCH', change)
      // Even when nothing is new: the fields must show what holds now, not what was typed.
      shown = ''
      take(settings)
      return { message: note }
    }, done),
    async add(role) {
      let answer: { wrong?: string, id?: string } = {}
      await host.attempt(async () => {
        const added = await host.api(`${path}/roles`, 'POST', role).catch((error: Error) => {
          // What the service has to say stands beside the fields. No connection is said by the page.
          if (error instanceof TypeError || !error.message) throw error
          answer = { wrong: error.message }
        })
        if (!added) return
        answer = { id: added.role }
        self.turn(added.role, true)
        self.turn('role-new', false)
        shown = ''
        take(added.settings)
        return { message: tr`${role.title}: теперь в команде. ${role.after ? tr('Придёт после каждой работы') : tr('Ведущий позовёт его, когда понадобится')}` }
      })
      return answer
    },
    turn: (name, open) => void opened[open ? 'add' : 'delete'](name),
    fold(name, title, children) {
      const summary = el('summary', '', title)
      summary.id = `fold-${name}`
      const details = el('details', '', summary)
      const fill = () => { if (details.open && details.childElementCount === 1) details.append(...children().filter(Boolean) as Node[]) }
      details.ontoggle = () => { opened[details.open ? 'add' : 'delete'](name); fill() }
      details.open = opened.has(name)
      fill()
      return details
    },
  }

  function take(data: Settings): void {
    read = Date.now()
    const now = JSON.stringify(data)
    if (now === shown) return
    shown = now
    self.data = data
    redraw(node, () => make(self))
  }

  async function load(): Promise<void> {
    read = Date.now()
    try {
      take(await host.api(`/api/settings${crew === undefined ? '' : `?crew=${encodeURIComponent(crew)}`}`))
    } catch { /* the next change of the graph asks again */ }
  }
  void load()
  return { node, refresh: () => { if (Date.now() - read > FRESH) void load() } }
}

// ---------- fields ----------

/** Whose value this is, and the way back to the common one. `field` gets the focus when the way back is gone. */
export function origin(form: Fields, field: string, own: boolean, usual: string, back: () => Promise<unknown>): Child {
  const all = form.crew !== undefined
  if (!own) return all && el('p', 'origin', tr('Как у всех'))
  const node = act(`${all ? tr('Как у всех') : tr('Как обычно')}${usual && `: ${usual}`}`, 'back', async () => {
    await back()
    if (!node.isConnected) focusOn(document.getElementById(field))
  })
  return el('p', 'origin', all ? tr('Своё') : tr('Изменено вами'), node)
}

export function text(form: Fields, name: string, { title, hint, value, holder = '', rows, own, usual = '', change, done }: {
  title: string, hint?: string, value: string, holder?: string, rows?: number, own?: boolean, usual?: string, change(text: string | null): object, done?: string
}): HTMLElement {
  const draft = form.draft(name)
  const field = rows ? el('textarea') : el('input')
  field.id = `set-${name}`
  if (field instanceof HTMLTextAreaElement) field.rows = rows!
  field.placeholder = holder
  field.value = draft.get() ?? value
  const label = el('label', '', title)
  label.htmlFor = field.id
  const back = form.crew === undefined ? tr('Вернул как обычно') : tr('Вернул как у всех')
  const save = act(tr('Сохранить'), 'main', async () => {
    const typed = field.value.trim()
    draft.drop()
    // Refused: what was typed is still there to be corrected.
    if (!await form.save(change(typed || null), !typed && own !== undefined ? back : done)) draft.set(typed)
    save.hidden = draft.get() === undefined
  })
  save.id = `${field.id}-save`
  save.hidden = draft.get() === undefined
  field.oninput = () => {
    if (field.value === value) draft.drop()
    else draft.set(field.value)
    save.hidden = draft.get() === undefined
  }
  if (!rows) (field as HTMLInputElement).onkeydown = event => { if (event.key === 'Enter' && !save.hidden) save.click() }
  return el('div', 'field', label, hint && el('p', 'small', hint), field, save, own !== undefined && origin(form, field.id, own, usual, () => { draft.drop(); return form.save(change(null), back) }))
}

type Count = Exclude<keyof CommonLimits, 'review' | 'tell' | 'choice' | 'freeFirst' | 'freeTrains' | 'ratings' | 'sourcesPaused'>
const COUNTS: Record<Count, { title: string, hint: string, step?: number }> = {
  fixes: { title: tr('Сколько раз исправлять по замечаниям'), hint: tr('Потом команда остановится и спросит вас. При 0 спросит сразу.') },
  steps: { title: tr('Самое большое число шагов'), hint: tr('На сколько частей ведущий может разделить одну задачу.') },
  parallel: { title: tr('Сколько агентов работают одновременно'), hint: tr('Части одной задачи, которые не зависят друг от друга. 1: по очереди.') },
  messages: { title: tr('Сообщений связанным командам'), hint: tr('Сколько раз одна задача может сообщить или спросить. Столько же раз чужие слова могут вернуть её к работе. Остальное сохранится и будет видно вам. 0: никого не отвлекает и сама не отвлекается.') },
  redChecks: { title: tr('Сколько раз проверка может не пройти'), hint: tr('Потом команда остановится и спросит вас.') },
  legs: { title: tr('Сколько попыток на задачу'), hint: tr('Попытка это один заход одного ИИ. Потом команда спросит вас.'), step: 5 },
  checkMinutes: { title: tr('Сколько ждать проверку, минут'), hint: tr('Если не успеет, будет считаться, что не прошла.'), step: 5 },
  tokens: { title: tr('Предел на задачу, млн токенов'), hint: tr('Последняя попытка может выйти за предел. Кто не сообщает расход, не считается.'), step: 0.5 },
  money: { title: tr('Предел на задачу, долларов'), hint: tr('Считается только оплата по ключу. Подписки и модели, у которых цена неизвестна, не считаются. Выйти за предел может последний ответ модели, а у сервисов через opencode вся последняя попытка.'), step: 1 },
  maxParallel: { title: tr('Сколько агентов работают сразу во всех командах'), hint: tr('Остальные подождут в очереди.') },
  idleMinutes: { title: tr('Сколько ждать молчащего ИИ, минут'), hint: tr('Потом работу возьмёт следующий.'), step: 5 },
  reserve: { title: tr('Оставлять мне от лимитов подписок, %'), hint: tr('Когда останется столько, работу возьмёт другой ИИ. Если заменить некем, ваша работа не остановится, а задачи, которые пришли сами, подождут.'), step: 5 },
  keepDays: { title: tr('Сколько дней хранить прошлые задачи и журналы'), hint: tr('Память команды, незаконченные задачи и те, что ждут владельца, не удаляются никогда.') },
}

const ownOf = ({ data, crew }: Form): CommonLimits => crew === undefined ? data.common : data.own
const baseOf = ({ data, crew }: Form) => crew === undefined ? data.usual : { ...data.usual, ...data.common, tell: { ...data.usual.tell, ...data.common.tell } }
const spoken = (value: number) => value ? String(value).replace('.', ',') : '0'

export function count(form: Form, key: Count): HTMLElement {
  const { title, hint, step = 1 } = COUNTS[key]
  const own = ownOf(form)[key], usual = baseOf(form)[key], value = own ?? usual
  const all = form.data.common.maxParallel ?? form.data.usual.maxParallel
  const none = key === 'tokens' || key === 'money'
  const change = (value: number | null) => form.crew === undefined && key in { maxParallel: 0, idleMinutes: 0, reserve: 0, keepDays: 0 } ? { [key]: value } : { limits: { [key]: value } }
  return el('div', 'field', stepper(form, key, { title, value, range: form.data.range[key]!, step, none, change }),
    el('p', 'small', hint), key === 'parallel' && value > all && ceiling(form, all), origin(form, `set-${key}`, own !== undefined, none && !usual ? tr('нет') : spoken(usual), () => { form.draft(key).drop(); return form.save(change(null)) }))
}

// More of one crew than of all together can never work, and the owner must see why.
function ceiling({ host }: Form, all: number): HTMLElement {
  const node = button(tr('Изменить'), 'back', () => host.common('maxParallel'))
  node.id = 'set-parallel-all'
  node.ariaLabel = tr('Изменить, сколько агентов работают сразу во всех командах')
  return el('p', 'small ceiling', tr`Всего у RunMarshal сейчас не больше ${all}`, node)
}

/** A number that is saved by itself. `none`: zero is no limit, and tenths are allowed. */
export function stepper(form: Fields, key: string, { title, value, range: [min, max], step, none = false, change }: {
  title: string, value: number, range: [min: number, max: number], step: number, none?: boolean, change(value: number): object
}): HTMLElement {
  const say = (value: number) => none && !value ? '' : spoken(value)
  const draft = form.draft(key)
  let timer: ReturnType<typeof setTimeout>

  const field = el('input')
  field.id = `set-${key}`
  field.inputMode = none ? 'decimal' : 'numeric'
  field.placeholder = none ? tr('нет') : ''
  field.value = draft.get() ?? say(value)
  const label = el('label', '', title)
  label.htmlFor = field.id

  // Nothing is written between two quick presses.
  const set = (next: number, wait: number) => {
    const known = none && next === 0 ? 0 : Math.min(max, Math.max(min, none ? Math.round(next * 10) / 10 : Math.round(next)))
    const moved = known === next ? undefined : tr`${next < min || next > max ? tr`Можно от ${spoken(min)} до ${spoken(max)}` : none ? tr('Можно до десятых') : tr('Нужно целое число')}, поставил ${spoken(known)}`
    field.value = say(known)
    bounds(known)
    clearTimeout(timer)
    if (known === value) {
      if (moved) form.host.say(moved)
      return draft.drop()
    }
    const mine = say(known)
    draft.set(mine)
    timer = setTimeout(async () => {
      if (draft.get() === mine) draft.drop()
      if (!await form.save(change(known), moved)) field.value = say(value)
    }, wait)
  }
  const typed = () => Number(field.value.replace(',', '.') || (none ? 0 : NaN))
  field.oninput = () => draft.set(field.value)
  field.onchange = () => {
    if (Number.isFinite(typed())) return set(typed(), 0)
    draft.drop()
    field.value = say(value)
    form.host.say(tr`Нужно число, оставил ${say(value) || tr('как было')}`)
  }
  const mover = (sign: string, name: string, about: string, move: (now: number) => number) => {
    // Not disabled at the end of the range: it would lose the focus.
    const node = button(sign, 'move', () => { if (node.ariaDisabled !== 'true') set(Math.min(max, Math.max(none ? 0 : min, move(Number.isFinite(typed()) ? typed() : value))), 450) })
    node.id = `set-${key}-${name}`
    node.setAttribute('aria-label', `${title}: ${about}`)
    return node
  }
  const less = mover('−', 'less', tr('меньше'), now => (Math.ceil(now / step) - 1) * step), more = mover('+', 'more', tr('больше'), now => (Math.floor(now / step) + 1) * step)
  const bounds = (now: number) => {
    less.ariaDisabled = String(now <= (none ? 0 : min))
    more.ariaDisabled = String(now >= max)
  }
  bounds(value)
  return el('div', 'count', label, el('div', 'stepper', less, field, more))
}

const REVIEW = { lead: tr('Решает ведущий'), always: tr('Всегда'), never: tr('Никогда') }

function review(form: Form): HTMLElement {
  const own = ownOf(form).review, usual = baseOf(form).review
  const options = Object.entries(REVIEW).map(([value, name]) => {
    const node = act(name, 'pick', () => form.save({ limits: { review: value } }))
    node.id = `set-review-${value}`
    node.setAttribute('aria-pressed', String(value === (own ?? usual)))
    return node
  })
  const group = el('div', 'choice', ...options)
  group.role = 'group'
  group.ariaLabel = tr('Когда проверяющий смотрит результат')
  return el('div', 'field', el('p', 'label', tr('Проверяющий смотрит результат')), group,
    el('p', 'small', tr('Ведущий пропускает мелочи вроде опечаток. С проверяющим дольше, зато ошибок меньше.')),
    origin(form, `set-review-${usual}`, own !== undefined, REVIEW[usual].toLowerCase(), () => form.save({ limits: { review: null } })))
}

function tell(form: Form): HTMLElement {
  const own = ownOf(form).tell ?? {}, usual = baseOf(form).tell
  const row = (key: 'done' | 'waiting', title: string) => {
    const box = el('input')
    box.type = 'checkbox'
    box.id = `set-tell-${key}`
    box.checked = own[key] ?? usual[key]
    box.onchange = async () => { if (!await form.save({ limits: { tell: { [key]: box.checked } } }, tr('Сохранено'))) box.checked = !box.checked }
    return el('label', 'permit-row', box, title)
  }
  const said = [usual.done && tr('когда готово'), usual.waiting && tr('когда ждёт')].filter(Boolean).join(tr(' и ')) || tr('только важное')
  return el('div', 'field', el('p', 'label', tr('Писать в Telegram')), row('done', tr('Когда задача готова')), row('waiting', tr('Когда все ИИ заняты и задача ждёт')),
    el('p', 'small', tr('Вопросы к вам, неудачи и просьбы проверить или принять работу приходят всегда.')),
    origin(form, 'set-tell-done', Object.keys(own).length > 0, said, () => form.save({ limits: { tell: { done: null, waiting: null } } }, tr('Сохранено'))))
}

// A service from before does not know how many may work at once.
const limits = (form: Form): Child[] => [form.data.range.parallel && count(form, 'parallel'), count(form, 'steps'), form.data.range.messages && count(form, 'messages'), count(form, 'redChecks'), count(form, 'legs'), count(form, 'checkMinutes'), count(form, 'tokens'), tell(form)]

// ---------- one crew ----------

// The names are asked from the agents themselves, and only when the owner wants to see them: that takes seconds.
function tools(form: Form): HTMLElement {
  const { tools } = form.data.crew!, { host } = form, crew = form.crew!
  const list = el('div', '', el('p', 'small', tr('Спрашиваю у ваших агентов…')))
  const row = (name: string, about: string) => {
    const box = el('input')
    box.type = 'checkbox'
    box.id = `set-tool-${name}`
    box.value = name
    box.checked = tools.includes(name)
    box.onchange = async () => { if (!await form.save({ tools: [...list.querySelectorAll<HTMLInputElement>('input:checked')].map(({ value }) => value) })) box.checked = !box.checked }
    return el('label', 'permit-row', box, el('span', '', name, el('span', 'small', about)))
  }
  const show = ({ found, unread }: Connections) => {
    const lost = tools.filter(name => !found.some(item => item.name === name))
    list.replaceChildren(...[
      ...found.map(({ name, at }) => row(name, tr`Есть у: ${at.join(', ')}`)),
      ...lost.map(name => row(name, tr('Ни у кого из ваших агентов такого нет, поэтому ничего не откроется'))),
      !found.length && !lost.length && !unread.length && el('p', 'small', tr('У ваших агентов нет подключений.')),
      unread.length > 0 && el('p', 'small', tr`Не удалось узнать у: ${unread.join(', ')}`),
    ].filter(Boolean) as Node[])
  }
  if (known && known.crew === crew && Date.now() - known.at < 60_000) show(known.answer)
  else void host.api(`/api/crews/${encodeURIComponent(crew)}/connections`).then(answer => { known = { crew, answer, at: Date.now() }; show(answer) })
    .catch(error => list.replaceChildren(el('p', 'small', tr`Не получилось узнать: ${error.message}`)))
  return el('div', 'field', el('p', 'small', tr('Почта, Jira и другие подключения ваших агентов закрыты для команды, пока вы их не отметите.')), list)
}
let known: { crew: string, answer: Connections, at: number } | undefined // so that a change of another field does not ask again

function check(form: Form): HTMLElement {
  const { check = '', inherited, found } = form.data.crew!
  const done = tr('Сохранено. Подействует на новые задачи')
  const now = !check && (inherited ? tr`Сейчас: ${inherited}, из настроек папки. ` : tr('Сейчас её нет: ведущий возьмёт подходящую сам, если найдёт. '))
  const picks = found.map(command => {
    const node = act(command, 'pick', () => { form.draft('check').drop(); return form.save({ check: command === check ? null : command }, done) })
    node.id = `set-check-${command}`
    node.setAttribute('aria-pressed', String(command === check))
    return node
  })
  return el('div', 'field',
    text(form, 'check', {
      title: tr('Проверка проекта'), value: check, holder: tr('Команда, например npm test'), done, change: check => ({ check }),
      hint: tr`${now || ''}Эта команда запускается на вашем Маке, когда работа сдана. Подействует на новые задачи.`,
    }),
    picks.length > 0 && el('div', 'choice', el('span', 'small', tr('Нашлось в проекте:')), ...picks))
}

const WHERE = { folder: tr('Перенести в папку'), branch: tr('Сохранить веткой') }

function copy(form: Form): HTMLElement {
  const { copy, git, prepare = '', prepares } = form.data.crew!
  const done = tr('Сохранено. Подействует на новые задачи')
  const box = el('input')
  box.type = 'checkbox'
  box.id = 'set-copy'
  box.checked = copy !== undefined
  box.disabled = !git && !copy
  box.onchange = async () => { if (!await form.save({ copy: box.checked ? 'folder' : null }, done)) box.checked = !box.checked }
  const pick = (text: string, on: boolean, id: string, change: object) => {
    const node = act(text, 'pick', () => form.save(change, done))
    node.id = id
    node.setAttribute('aria-pressed', String(on))
    return node
  }
  const where = el('div', 'choice', ...(['folder', 'branch'] as const).map(to => pick(WHERE[to], copy === to, `set-copy-${to}`, { copy: to })))
  where.role = 'group'
  where.ariaLabel = tr('Что сделать после приёмки')
  return el('div', 'field', el('label', 'permit-row', box, tr('Работать в отдельной копии, пока я не приму')),
    el('p', 'small', git ? tr('Ваша папка не меняется, пока вы не посмотрите работу и не нажмёте «Принять». Файлов .env и ключей в копии не будет. Подействует на новые задачи.')
      : tr('Папка не в git, поэтому копию сделать нельзя. Попросите своего агента завести git.')),
    copy && el('div', 'field', el('p', 'label', tr('После приёмки')), where, el('p', 'small', copy === 'folder'
      ? tr('Копия делается с вашей папки, вместе с незаконченными правками. Принятое появится в ней без коммита.')
      : tr('Копия делается с основной ветки проекта. Принятое станет новой веткой с одним коммитом, а папка не изменится.'))),
    copy && el('div', 'field', text(form, 'prepare', {
      title: tr('Подготовить копию'), hint: tr('Эта команда запускается в новой копии перед работой, например ставит зависимости. Папки node_modules копируются сами.'),
      value: prepare, holder: tr('Ничего не запускать'), done, change: prepare => ({ prepare }),
    }), prepares.length > 0 && el('div', 'choice', el('span', 'small', tr('Подойдёт:')), ...prepares.map(command =>
      pick(command, command === prepare, `set-prepare-${command}`, { prepare: command === prepare ? null : command })))))
}

const often = (count: number) => tr`до ${count} ${count === 1 ? tr('раза') : tr('раз')}`

/** How the crew works now, in two or three short sentences. */
export function summary({ usual, common, own, crew }: Settings): string {
  const { review, fixes, choice, freeFirst, money, parallel } = { ...usual, ...common, ...own }
  const check = crew!.check ?? crew!.inherited
  return [
    { off: '', save: tr('ИИ подбирает сам, экономно.'), wise: tr('ИИ подбирает сам.'), best: tr('ИИ подбирает сам, берёт лучших.') }[choice], freeFirst && tr('Простое и обычное сначала отдаёт бесплатным.'), money > 0 && tr`Не дороже $${spoken(money)} за задачу.`,
    parallel > 1 ? tr`Одновременно работают до ${parallel}.` : parallel === 1 && tr('Части делают по очереди.'),
    { lead: tr('Проверяющего зовёт ведущий, когда нужно.'), always: tr('Проверяющий смотрит каждую задачу.'), never: tr('Проверяющий не смотрит.') }[review],
    review !== 'never' && (fixes ? tr`Замечания исправляют ${often(fixes)}.` : tr('С замечаниями сразу спрашивают вас.')),
    check ? tr`Проверка: ${check}.` : tr('Проверка не задана.'),
    crew!.copy && tr('Работает в отдельной копии, пока вы не примете.'),
  ].filter(Boolean).join(' ')
}

const USUAL_ROLES = [['lead', tr('Ведущий')], ['builder', tr('Исполнители')], ['reviewer', tr('Проверяющий')]] as const

export const crewSettings = (host: Host, id: string): Section => form(host, id, form => {
  const { name, duty = '', closed } = form.data.crew!
  return [
    el('h3', '', tr('Как работает команда')), el('p', '', summary(form.data)), skillNews(),
    form.fold('choice', tr('Кто работает и почему'), () => [choice(form)]),
    form.fold('roles', tr('Роли'), () => [
      // Nobody may see a closed project, so a queue decides nothing.
      ...closed ? [] : USUAL_ROLES.map(([role, title]) => form.fold(role, title, () => [...roleFields(form, role), skillsBlock(form, role)])),
      ...(form.data.made ?? []).map(role => form.fold(role.id, role.title, () => ownFields(form, role))),
      form.fold('role-new', tr('Добавить роль'), () => newRole(form)),
    ]),
    form.fold('work', tr('Настроить'), () => [
      copy(form), review(form), count(form, 'fixes'), check(form),
      text(form, 'name', { title: tr('Имя команды'), value: name, change: name => ({ name }), done: tr('Сохранено') }),
      text(form, 'duty', { title: tr('За что отвечает команда'), hint: tr('Это читает каждый её ИИ и связанные команды.'), value: duty, rows: 2, change: duty => ({ duty }) }),
      form.fold('limits', tr('Пределы'), () => [
        ...limits(form),
      ]),
      form.fold('tools', tr('Какие ваши подключения можно брать'), () => [tools(form)]),
      skillsBlock(form),
    ]),
  ]
})

/** Of one of the three, or of a role that the owner has made. `calm`: he has nothing to do now. */
export function roleSettings(host: Host, crew: string, role: string, calm: () => boolean = () => false): Section {
  let words = () => {}
  const { node, refresh } = form(host, crew, form => {
    const own = form.data.made?.find(({ id }) => id === role)
    if (!own) return Object.hasOwn(form.data.roles, role) ? whoTakes(form, role) : []
    const what = el('p')
    words = () => { what.textContent = `${own.looks ? tr('Только смотрит') : tr('Меняет файлы')}. ${calm() ? own.after ? tr('Придёт, когда работа будет готова') : tr('Ждёт, когда его позовёт ведущий') : own.after ? tr('Работает после каждой работы') : tr('Работает, когда позовёт ведущий')}.` }
    words()
    return [el('h3', '', tr('Как он работает')), what, ...whoTakes(form, role, own)]
  })
  return { node, refresh() { refresh(); words() } }
}

function whoTakes(form: Form, role: string, own?: Settings['made'][number]): Child[] {
  const { host, data: { roles, team, agents } } = form, usual = own ? undefined : roles[role as RoleId]
  // Nobody may see this project yet, so a queue decides nothing.
  if (form.data.crew?.closed) return [el('h3', '', tr('Кто берёт эту работу')), el('p', '', tr('Проект закрыт, работать здесь пока некому.')),
    el('div', 'actions', button(tr('Кому можно отдавать код'), 'quiet', () => host.choose(form.crew!))), own && form.fold('role', tr('Настроить'), () => ownFields(form, own))]
  const mine = own ? own.agents : usual!.own.agents, set = mine ?? usual?.common.agents
  const now = { ...form.data.usual, ...form.data.common, ...form.data.own }
  const chosen = !set && now.choice !== 'off'
  const free = !set && !chosen && now.freeFirst && role === 'builder' ? tr('Простое и обычное сначала берут бесплатные, потом ') : ''
  const gone = set?.length && !set.some(id => agents.some(agent => agent.id === id)) ? set : undefined
  const few = unpinned(form.data, role), only = onlyFew(form.data, role)
  const unpin = () => act(tr('Снять закрепление'), 'quiet', () => form.save({ roles: { [role]: { agents: few } } }, few ? tr('Закрепление снято') : tr('Сохранено. RunMarshal подберёт сам')))
  const queue = (set ?? team).filter(id => agents.some(agent => agent.id === id && !agent.why))
    .map(id => agents.find(agent => agent.id === id)!.name).join(tr(', потом '))
  return [
    el('h3', '', tr('Кто берёт эту работу')), el('p', '', chosen ? tr('RunMarshal подбирает сам, под каждую часть.') : queue ? free + queue : tr('Сейчас некому')),
    gone && el('p', 'small', tr`Закреплён ИИ, которого больше нет: ${gone.join(', ')}. Без него эта работа остановится.`),
    gone && (mine ? el('div', 'actions', unpin())
      : el('p', 'small', tr('Так задано для всех команд: «Настройки», «Кто за что берётся».'))),
    !gone && mine && (only ? el('p', 'small', tr('Других ИИ в этот проект не берут.')) : el('div', 'actions', unpin())),
    form.fold('role', tr('Настроить'), () => own ? ownFields(form, own) : [...roleFields(form, role as RoleId), skillsBlock(form, role)]),
  ]
}

// ---------- all crews ----------

function paused(form: Form): HTMLElement {
  const box = el('input')
  box.type = 'checkbox'
  box.id = 'set-sourcesPaused'
  box.checked = form.data.common.sourcesPaused ?? false
  box.onchange = async () => { if (!await form.save({ sourcesPaused: box.checked || null }, box.checked ? tr('Сами новые задачи больше не появятся') : tr('Пауза снята'))) box.checked = !box.checked }
  return el('div', 'field', el('label', 'permit-row', box, tr('Все постоянные дела на паузе')),
    el('p', 'small', tr('Новые задачи перестанут сами появляться у всех команд. То, что уже взято, доделается.')))
}

export const commonSettings = (host: Host): Section => form(host, undefined, form => [
  el('h3', '', tr('Как работают команды')), review(form), count(form, 'fixes'), form.fold('limits', tr('Пределы'), () => limits(form)),
  el('h3', '', tr('Кто работает')), choice(form),
  el('h3', '', tr('Нагрузка и подписки')), count(form, 'maxParallel'), count(form, 'reserve'), count(form, 'idleMinutes'),
  el('h3', '', tr('Хранение')), form.data.range.keepDays && count(form, 'keepDays'),
  el('h3', '', tr('Откуда берутся задачи')), paused(form),
  el('h3', '', tr('Откуда берутся ИИ')), form.fold('through', tr('Через opencode'), () => [through(form)]),
  form.fold('sources', tr('Модели подписок и оценки'), () => [sources(form)]),
  el('h3', '', tr('Кто за что берётся')),
  ...USUAL_ROLES.map(([role, title]) => form.fold(role, title, () => roleFields(form, role))),
])
