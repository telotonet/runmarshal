/// <reference lib="dom" />
import { tr } from './language.ts'
import { act, button, el, focusOn, redraw, sure, type Child } from './parts.ts'
import type { Host, Section } from './settings.ts'

// What a crew knows: its rules, the materials it reads and the tasks it remembers. See "Что команда знает" in docs/FACTORY.md.

/** One material of a crew, as `CrewConfig.knowledge` keeps it: what it is called, where it lies and when to look. */
export interface KnowledgeItem {
  name: string
  where: string
  when?: string
  /** It is a folder, as the service sees it on the disk. */
  folder?: true
  /** The file or folder is no longer on disk. */
  missing?: true
  /** Why the service will not give this material to the crew. */
  forbidden?: string
}

export interface RememberedTask {
  id: string
  title: string
  outcome?: string
  at?: number
  hidden?: boolean
}

export interface KnowsAnswer {
  rules: string[]
  knowledge: KnowledgeItem[]
  deeds: RememberedTask[]
  /** Why the past tasks could not be read; those read before stay. */
  unread?: string
}

/** What `PATCH /api/crews/:id` takes: the fields of a crew, named as the service names them. */
export interface KnowsChange {
  rules?: string[]
  knowledge?: { name: string, where: string, when?: string }[]
}

/**
 * Where the page reads and changes what a crew knows.
 * The names of rules and materials are the service's own; the list of past tasks still comes from its memory route.
 */
export const KNOWS = {
  read: (crew: string) => `/api/settings?crew=${encodeURIComponent(crew)}`,
  memory: (crew: string) => `/api/crews/${encodeURIComponent(crew)}/memory`,
  change: (crew: string) => `/api/crews/${encodeURIComponent(crew)}`,
  forget: (task: string) => `/api/tasks/${encodeURIComponent(task)}/forget`,
}

const FRESH = 5000
const RULE_PLACEHOLDER = tr('Папку legacy не трогать')
const NO_LINK = tr('Нет связи с RunMarshal. Проверьте, что он запущен, и попробуйте ещё раз.')
const KIND = { file: tr('Файл'), folder: tr('Папка'), link: tr('Ссылка') } as const

type Part = 'rules' | 'materials' | 'memory'
type Kind = keyof typeof KIND
interface Editing { part: 'rules' | 'materials', kind: 'add' | 'edit', index?: number, was?: string }
interface Wrong { part: Part | 'read', text: string }

const blank = () => ({ rule: '', title: '', where: '', when: '' })

function failure(error: unknown): string {
  if (error instanceof TypeError) return NO_LINK
  const text = error instanceof Error ? error.message : ''
  return text || tr('Не получилось. Попробуйте ещё раз.')
}

function answerOf(raw: any): KnowsAnswer {
  const from = raw?.settings?.crew ?? raw?.crew ?? raw?.memory ?? raw
  return {
    rules: Array.isArray(from?.rules) ? from.rules : [],
    knowledge: Array.isArray(from?.knowledge) ? from.knowledge : [],
    deeds: Array.isArray(from?.deeds) ? from.deeds : Array.isArray(from?.remembered) ? from.remembered : [],
  }
}

const knowsRaw = (raw: any): boolean => {
  const from = raw?.settings?.crew ?? raw?.crew ?? raw
  return Boolean(from && (Array.isArray(from.rules) || Array.isArray(from.knowledge)))
}

const kindOf = ({ where, folder }: KnowledgeItem): Kind => /^https?:\/\//i.test(where.trim()) ? 'link' : folder || /[\\/]$/.test(where.trim()) ? 'folder' : 'file'
const wire = (item: KnowledgeItem) => ({ name: item.name, where: item.where, ...(item.when && { when: item.when }) })
const same = (item: KnowledgeItem): string => JSON.stringify(wire(item))

/** One change in a list that may have become another one meanwhile. What is not there any more is added, not lost; without `to` it is taken away. */
function put<T>(list: T[], key: (item: T) => string, was: string | undefined, index: number | undefined, to?: T): T[] {
  const at = was === undefined ? -1 : index !== undefined && list[index] !== undefined && key(list[index]) === was ? index : list.findIndex(item => key(item) === was)
  if (to === undefined) return list.filter((_, i) => i !== at)
  return at < 0 ? [...list, to] : list.map((item, i) => i === at ? to : item)
}

/** The part of the crew panel that tells and changes what a crew knows. */
export function knowsBlock(host: Host, crew: string): Section {
  const root = el('section', 'settings knows')
  root.id = 'knows'
  let data: KnowsAnswer | undefined
  let readAt = 0
  let loading = false
  let later: ReturnType<typeof setTimeout> | undefined
  let busy = false
  let edit: Editing | undefined
  let wrong: Wrong | undefined
  let draft = blank()

  const draw = () => redraw(root, () => build())
  const focus = (id: string | undefined) => { if (id) focusOn(document.getElementById(id)) }
  const wrongLine = (id: string, text: string) => {
    const node = el('p', 'wrong', text)
    node.id = id
    node.role = 'alert'
    return node
  }

  // Rules and materials come with the settings of the crew; past tasks come from its memory.
  async function readAll(): Promise<KnowsAnswer> {
    const next = answerOf(await host.api(KNOWS.read(crew)))
    try { next.deeds = answerOf(await host.api(KNOWS.memory(crew))).deeds } catch (error) {
      next.deeds = data?.deeds ?? []
      next.unread = failure(error)
    }
    return next
  }

  async function load(): Promise<void> {
    if (loading || busy) return
    loading = true
    try {
      // A refusal of the service is said in its own words; only no connection needs ours.
      const next = await readAll(), changed = JSON.stringify(next) !== JSON.stringify(data)
      // The owner has begun to change something meanwhile, and that goes by the list he sees.
      if (edit || busy) return
      data = next
      readAt = Date.now()
      if (wrong?.part === 'read') wrong = undefined
      if (changed) draw()
    } catch (error) {
      readAt = Date.now()
      if (!data) { wrong = { part: 'read', text: failure(error) }; draw() }
    } finally { loading = false }
  }

  // The answer of a change is the new state if it has one; otherwise it is read again.
  async function after(raw: any): Promise<KnowsAnswer> {
    readAt = Date.now()
    if (knowsRaw(raw)) return { ...answerOf(raw), deeds: data?.deeds ?? [], ...(data?.unread && { unread: data.unread }) }
    return readAll()
  }

  // The service takes only whole lists, and the one here may be old: an agent or another window may have changed it.
  async function change(to: (now: KnowsAnswer) => KnowsChange): Promise<void> {
    data = await after(await host.api(KNOWS.change(crew), 'PATCH', to(answerOf(await host.api(KNOWS.read(crew))))))
  }

  function refresh(): void {
    // What is being typed is never redrawn under the owner's fingers.
    if (edit || busy) return
    const wait = loading ? FRESH : readAt + FRESH - Date.now()
    if (wait <= 0) return void load()
    // There may be no other event after this one.
    later ??= setTimeout(() => { later = undefined; if (root.isConnected) refresh() }, wait)
  }

  function startAdd(part: 'rules' | 'materials'): void {
    wrong = undefined
    edit = { part, kind: 'add' }
    draft = blank()
    draw()
    focus(part === 'rules' ? 'knows-rule-input' : 'knows-material-title')
  }

  function startEdit(part: 'rules' | 'materials', index: number): void {
    wrong = undefined
    edit = { part, kind: 'edit', index, was: part === 'rules' ? data!.rules[index] : same(data!.knowledge[index]!) }
    if (part === 'rules') draft = { ...blank(), rule: data!.rules[index] ?? '' }
    else {
      const item = data!.knowledge[index]
      draft = { ...blank(), title: item?.name ?? '', where: item?.where ?? '', when: item?.when ?? '' }
    }
    draw()
    focus(part === 'rules' ? 'knows-rule-input' : 'knows-material-title')
  }

  function cancel(): void {
    const part = edit?.part
    const back = part === 'rules' ? edit?.kind === 'add' ? 'knows-rules-add' : `knows-rule-edit-${edit?.index}`
      : edit?.kind === 'add' ? 'knows-materials-add' : `knows-material-edit-${edit?.index}`
    edit = undefined
    wrong = undefined
    draft = blank()
    draw()
    focus(back)
    refresh()
  }

  async function saveRule(): Promise<void> {
    if (!edit || edit.part !== 'rules') return
    const text = draft.rule.trim()
    if (!text) {
      wrong = { part: 'rules', text: tr('Напишите правило') }
      draw()
      focus('knows-rule-input')
      return
    }
    const adding = edit.kind === 'add', { index, was } = edit
    busy = true
    wrong = undefined
    try {
      await change(now => ({ rules: put(now.rules, rule => rule, was, index, text) }))
      edit = undefined
      draft = blank()
      busy = false
      draw()
      focus(adding ? 'knows-rules-add' : `knows-rule-edit-${index}`)
    } catch (error) {
      busy = false
      wrong = { part: 'rules', text: failure(error) }
      draw()
      focus('knows-rule-input')
    }
  }

  async function dropRule(index: number): Promise<void> {
    const was = data!.rules[index]
    busy = true
    wrong = undefined
    try {
      await change(now => ({ rules: put(now.rules, rule => rule, was, index) }))
      busy = false
      draw()
      focus('knows-rules-add')
    } catch (error) {
      busy = false
      wrong = { part: 'rules', text: failure(error) }
      draw()
      focus(`knows-rule-drop-${index}`)
    }
  }

  async function saveMaterial(): Promise<void> {
    if (!edit || edit.part !== 'materials') return
    const [title, where, when] = [draft.title.trim(), draft.where.trim(), draft.when.trim()]
    if (!title || !where) {
      wrong = { part: 'materials', text: title ? tr('Напишите, где лежит: файл, папка или ссылка') : tr('Напишите название материала') }
      draw()
      focus(title ? 'knows-material-where' : 'knows-material-title')
      return
    }
    const item: KnowledgeItem = { name: title, where, ...(when && { when }) }
    const adding = edit.kind === 'add', { index, was } = edit
    busy = true
    wrong = undefined
    try {
      await change(now => ({ knowledge: put(now.knowledge, same, was, index, item).map(wire) }))
      edit = undefined
      draft = blank()
      busy = false
      draw()
      focus(adding ? 'knows-materials-add' : `knows-material-edit-${index}`)
    } catch (error) {
      busy = false
      wrong = { part: 'materials', text: failure(error) }
      draw()
      // The service nearly always refuses the place.
      focus('knows-material-where')
    }
  }

  async function dropMaterial(index: number): Promise<void> {
    const was = same(data!.knowledge[index]!)
    busy = true
    wrong = undefined
    try {
      await change(now => ({ knowledge: put(now.knowledge, same, was, index).map(wire) }))
      busy = false
      draw()
      focus('knows-materials-add')
    } catch (error) {
      busy = false
      wrong = { part: 'materials', text: failure(error) }
      draw()
      focus(`knows-material-drop-${index}`)
    }
  }

  async function forget(index: number, on: boolean): Promise<void> {
    const deed = data!.deeds[index]
    if (!deed) return
    busy = true
    wrong = undefined
    try {
      await host.api(KNOWS.forget(deed.id), 'POST', { on })
      data = await readAll()
      readAt = Date.now()
      busy = false
      draw()
      focus(`knows-deed-${on ? 'show' : 'hide'}-${index}`)
    } catch (error) {
      busy = false
      wrong = { part: 'memory', text: failure(error) }
      draw()
      focus(`knows-deed-${on ? 'hide' : 'show'}-${index}`)
    }
  }

  function ruleForm(): HTMLElement {
    const input = el('input')
    input.id = 'knows-rule-input'
    input.type = 'text'
    input.placeholder = RULE_PLACEHOLDER
    input.autocomplete = 'off'
    input.value = draft.rule
    input.oninput = () => { draft.rule = input.value }
    input.onkeydown = event => {
      if (event.key === 'Enter') { event.preventDefault(); void saveRule() }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel() }
    }
    const label = el('label', '', tr('Правило'))
    label.htmlFor = input.id
    const save = act(tr('Сохранить'), 'main', saveRule)
    save.id = 'knows-rule-save'
    const back = button(tr('Отмена'), 'back', cancel)
    back.id = 'knows-rule-cancel'
    return el('div', 'knows-form', label, input, el('div', 'knows-acts', save, back))
  }

  function ruleRow(text: string, index: number): HTMLElement {
    if (edit?.part === 'rules' && edit.kind === 'edit' && edit.index === index) return el('li', 'knows-row editing', ruleForm())
    const change = button(tr('Изменить'), 'small-button', () => startEdit('rules', index))
    change.id = `knows-rule-edit-${index}`
    change.setAttribute('aria-label', tr`Изменить правило: ${text}`)
    const drop = sure(tr('Убрать'), tr('Точно убрать?'), () => dropRule(index))
    drop.id = `knows-rule-drop-${index}`
    drop.className = 'small-button knows-drop'
    drop.setAttribute('aria-label', tr`Убрать правило: ${text}`)
    return el('li', 'knows-row', el('p', 'knows-text', text), el('div', 'knows-acts', change, drop))
  }

  function rulesPart(): HTMLElement {
    const rules = data!.rules, adding = edit?.part === 'rules' && edit.kind === 'add'
    const part = el('div', 'knows-part', el('h4', '', tr('Правила')))
    part.id = 'knows-rules'
    const list = el('ul', 'knows-list')
    list.id = 'knows-rules-list'
    if (!rules.length && !adding) {
      const add = button(tr('Добавить'), 'main', () => startAdd('rules'))
      add.id = 'knows-rules-add'
      list.append(el('li', 'knows-empty', el('p', '', tr('Правил пока нет. Например: «Папку legacy не трогать».')), add))
    } else {
      rules.forEach((text, index) => list.append(ruleRow(text, index)))
      if (adding) list.append(el('li', 'knows-row editing', ruleForm()))
      else {
        const add = button(tr('Добавить'), 'quiet', () => startAdd('rules'))
        add.id = 'knows-rules-add'
        list.append(el('li', 'knows-add-row', add))
      }
    }
    part.append(list)
    // Beside the form the owner is filling in, so a refusal is seen where it happened.
    if (wrong?.part === 'rules') part.append(wrongLine('knows-rules-wrong', wrong.text))
    return part
  }

  function materialField(id: string, title: string, key: 'title' | 'where' | 'when', placeholder: string, hint?: string): HTMLElement {
    const input = el('input')
    input.id = id
    input.type = 'text'
    input.placeholder = placeholder
    input.autocomplete = 'off'
    input.value = draft[key]
    input.oninput = () => { draft[key] = input.value }
    input.onkeydown = event => {
      if (event.key === 'Enter') { event.preventDefault(); void saveMaterial() }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel() }
    }
    const label = el('label', '', title)
    label.htmlFor = id
    return el('div', 'knows-field', label, hint && el('p', 'small', hint), input)
  }

  function materialForm(): HTMLElement {
    const save = act(tr('Сохранить'), 'main', saveMaterial)
    save.id = 'knows-material-save'
    const back = button(tr('Отмена'), 'back', cancel)
    back.id = 'knows-material-cancel'
    return el('div', 'knows-form',
      materialField('knows-material-title', tr('Название'), 'title', tr('Например, правила корзины')),
      materialField('knows-material-where', tr('Где лежит'), 'where', tr('Файл, папка или ссылка'), tr('Например, ~/shop/src/cart.ts, /Users/me/docs/ или https://…')),
      materialField('knows-material-when', tr('Когда смотреть'), 'when', tr('По желанию: перед правкой скидок')),
      el('div', 'knows-acts', save, back))
  }

  function troubleLines(item: KnowledgeItem): HTMLElement[] {
    const lines: HTMLElement[] = []
    // Its place stands in the line above.
    if (item.missing) lines.push(el('p', 'knows-missing', tr('На диске этого больше нет')))
    if (item.forbidden) lines.push(el('p', 'knows-forbidden', tr`Нельзя открыть: ${item.forbidden}`))
    return lines
  }

  function materialRow(item: KnowledgeItem, index: number): HTMLElement {
    if (edit?.part === 'materials' && edit.kind === 'edit' && edit.index === index) return el('li', 'knows-row editing', materialForm())
    // Of what is gone only the name is left: nobody can say whether it was a file or a folder.
    const kind = kindOf(item), named = !(item.missing && kind === 'file')
    const change = button(tr('Изменить'), 'small-button', () => startEdit('materials', index))
    change.id = `knows-material-edit-${index}`
    change.setAttribute('aria-label', tr`Изменить материал: ${item.name}`)
    const drop = sure(tr('Убрать'), tr('Точно убрать?'), () => dropMaterial(index))
    drop.id = `knows-material-drop-${index}`
    drop.className = 'small-button knows-drop'
    drop.setAttribute('aria-label', tr`Убрать материал: ${item.name}`)
    return el('li', `knows-row knows-material${item.missing ? ' missing' : ''}${item.forbidden ? ' forbidden' : ''}`,
      el('p', 'knows-text', el('b', '', item.name)),
      el('p', 'knows-where', named && el('span', 'knows-kind', KIND[kind]), named && ' ', item.where),
      ...troubleLines(item),
      item.when && el('p', 'small knows-when', tr`Когда смотреть: ${item.when}`),
      el('div', 'knows-acts', change, drop))
  }

  function materialsPart(): HTMLElement {
    const items = data!.knowledge, adding = edit?.part === 'materials' && edit.kind === 'add'
    const part = el('div', 'knows-part', el('h4', '', tr('Материалы')))
    part.id = 'knows-materials'
    const list = el('ul', 'knows-list')
    list.id = 'knows-materials-list'
    if (!items.length && !adding) {
      const add = button(tr('Добавить'), 'main', () => startAdd('materials'))
      add.id = 'knows-materials-add'
      list.append(el('li', 'knows-empty', el('p', '', tr('Материалов пока нет. Можно добавить файл, папку или ссылку и по желанию указать, когда смотреть.')), add))
    } else {
      items.forEach((item, index) => list.append(materialRow(item, index)))
      if (adding) list.append(el('li', 'knows-row editing', materialForm()))
      else {
        const add = button(tr('Добавить'), 'quiet', () => startAdd('materials'))
        add.id = 'knows-materials-add'
        list.append(el('li', 'knows-add-row', add))
      }
    }
    part.append(list)
    if (wrong?.part === 'materials') part.append(wrongLine('knows-materials-wrong', wrong.text))
    return part
  }

  function deedRow(deed: RememberedTask, index: number): HTMLElement {
    const outcome = [deed.outcome, deed.hidden && tr('скрыта')].filter(Boolean).join(' · ')
    const line = el('p', 'knows-one', el('b', '', deed.title),
      outcome && el('span', 'knows-outcome', ` — ${outcome}`))
    const toggle = act(deed.hidden ? tr('Вернуть') : tr('Скрыть'), 'small-button', () => forget(index, !deed.hidden))
    toggle.id = `knows-deed-${deed.hidden ? 'show' : 'hide'}-${index}`
    toggle.setAttribute('aria-label', tr`${deed.hidden ? tr('Вернуть') : tr('Скрыть')} задачу: ${deed.title}`)
    return el('li', `knows-row knows-deed${deed.hidden ? ' hidden' : ''}`, line, toggle)
  }

  function memoryPart(): HTMLElement {
    const deeds = data!.deeds
    const part = el('div', 'knows-part', el('h4', '', tr('Что команда помнит')))
    part.id = 'knows-memory'
    const list = el('ul', 'knows-list')
    list.id = 'knows-memory-list'
    if (data!.unread) part.append(wrongLine('knows-memory-unread', data!.unread))
    if (!deeds.length && !data!.unread) {
      const again = button(tr('Обновить'), 'main', () => { void load() })
      again.id = 'knows-memory-refresh'
      list.append(el('li', 'knows-empty', el('p', '', tr('Прошлых задач пока нет. После первой работы команда запомнит, что делала и чем это кончилось.')), again))
    } else {
      deeds.forEach((deed, index) => list.append(deedRow(deed, index)))
    }
    part.append(list)
    if (wrong?.part === 'memory') part.append(wrongLine('knows-memory-wrong', wrong.text))
    return part
  }

  function build(): Child[] {
    const children: Child[] = [
      el('h3', '', tr('Что команда знает')),
      el('p', 'small', tr('Правила и материалы команда читает перед каждой задачей. Прошлые задачи она помнит сама.')),
    ]
    if (wrong?.part === 'read') children.push(wrongLine('knows-wrong', wrong.text))
    if (!data) {
      if (wrong?.part !== 'read') children.push(el('p', 'small', tr('Смотрю, что команда знает…')))
      return children
    }
    children.push(rulesPart(), materialsPart(), memoryPart())
    return children
  }

  draw()
  void load()
  return {
    node: root,
    refresh,
  }
}
