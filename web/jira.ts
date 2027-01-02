import { tr } from './language.ts'
import type { SourceView, TrackerViews, When } from '../src/types.ts'
import { choices, startField, whoField, type Duty } from './duty.ts'
import { act, button, el, redraw, sure, type Child } from './parts.ts'
import { text, type Fields, type Host, type Section } from './settings.ts'

// Tasks that come from the Jira of the owner: where to look, which of them to show and how to connect it.

const ONLY_READS = tr('В Jira ничего не пишу: ни комментариев, ни статусов.')
const FULL_KEY = tr('Это ваш полный ключ. RunMarshal умеет им только читать. Ключ останется там, где лежит, на странице его не видно.')
const COMPANY = tr('Это рабочая Jira. Дело заработает, когда вы отметите, каким сервисам можно читать её задачи.')
const WHOSE = tr('Имя или логин из Jira, например i.petrov. Пусто значит мои. Закрытые не беру.')
const FIRST: [name: string, when: When][] = [[tr('Каждые 5 минут'), { every: 5 }], [tr('Каждые 15 минут'), { every: 15 }], [tr('По будням днём'), { every: 15, from: '09:00', to: '19:00', days: [1, 2, 3, 4, 5] }], [tr('Каждый час'), { every: 60 }], [tr('Только кнопкой'), {}]]

const ALL = tr('Все проекты')
type Project = { key: string, name: string }
// They are read once for as long as the page is open.
const lists = new Map<string, Promise<Project[]>>()
function projectsOf(host: Host, tracker: string): Promise<Project[]> {
  const known = lists.get(tracker) ?? host.api(`/api/trackers/${encodeURIComponent(tracker)}/projects`).then(answer => answer.projects as Project[])
  lists.set(tracker, known)
  known.catch(() => lists.delete(tracker))
  return known
}

function labelled(title: string, field: HTMLElement, ...more: Child[]): HTMLElement {
  const label = el('label', '', title)
  label.htmlFor = field.id
  return el('div', 'field', label, field, ...more)
}

function input(id: string, value: string, holder = ''): HTMLInputElement {
  const field = el('input')
  field.id = id
  field.value = value
  field.placeholder = holder
  return field
}

/** A list of what the key can see. When it cannot be read, the owner types the key of the project. */
function projectField(host: Host, tracker: string, id: string, value: string, pick: (key: string | null) => unknown): HTMLElement {
  const node = el('div', 'field'), wait = el('select')
  wait.id = id
  wait.append(new Option(value || ALL, value))
  wait.disabled = true
  node.append(labelled(tr('Проект в Jira'), wait))
  projectsOf(host, tracker).then(projects => {
    const list = el('select')
    list.id = id
    const known = projects.some(({ key }) => key === value)
    list.append(new Option(ALL, '', false, !value), ...known || !value ? [] : [new Option(value, value, true, true)], ...projects.map(({ key, name }) => new Option(name === key ? key : `${name} (${key})`, key, false, key === value)))
    list.onchange = () => pick(list.value || null)
    node.replaceChildren(labelled(tr('Проект в Jira'), list))
  }, error => {
    const field = input(id, value, tr('Все проекты. Или начало номера, например DEMO'))
    field.onchange = () => pick(field.value.trim().toUpperCase() || null)
    node.replaceChildren(labelled(tr('Проект в Jira'), field, el('p', 'small', tr`Список не открылся: ${(error as Error).message}`)))
  })
  return node
}

function trackerField(id: string, trackers: TrackerViews['trackers'], value: string, pick: (id: string) => unknown): HTMLElement {
  if (trackers.length < 2) return el('p', '', tr`Где: ${trackers[0]?.host ?? tr('адрес больше не подключён')}`)
  const list = el('select')
  list.id = id
  list.append(...trackers.map(({ id, name, host }) => new Option(name === host ? host : `${name}, ${host}`, id, false, id === value)))
  list.onchange = () => pick(list.value)
  return labelled(tr('Где'), list)
}

/** What a source of this kind has instead of the words about what to do. */
export function jiraFields(form: Fields, { config, seeks }: SourceView): Child[] {
  const { host } = form, { tracker = '', assignee = '', project = '', label = '', filter = '' } = config
  const where = el('div', 'field', seeks && el('p', 'seeks', seeks))
  void host.api('/api/trackers').then(({ trackers }: TrackerViews) => {
    const now = trackers.length > 1 ? trackers : trackers.filter(({ id }) => id === tracker)
    where.append(trackerField('source-tracker', now, tracker, tracker => form.save({ tracker })))
  }, () => {})
  const own = el('details', '', el('summary', '', filter ? tr('Свой фильтр задан') : tr('Свой фильтр')),
    text(form, 'filter', { title: tr('Условие на языке Jira (JQL)'), hint: tr('Только сужает поиск. Чьи задачи, он не меняет.'), value: filter, holder: 'priority = High AND sprint in openSprints()', rows: 2, change: filter => ({ filter }) }))
  own.open = Boolean(filter) || form.draft('filter').get() !== undefined
  return [
    where,
    text(form, 'assignee', { title: tr('Чьи задачи'), hint: WHOSE, value: assignee, holder: tr('Мои'), change: assignee => ({ assignee }) }),
    projectField(host, tracker, 'source-project', project, project => form.save({ project })),
    text(form, 'label', { title: tr('Метка'), hint: tr('Беру только тикеты с ней. Пусто значит с любой меткой или без неё.'), value: label, holder: tr('Любая'), change: label => ({ label }) }),
    el('div', 'field', own, el('p', 'small', ONLY_READS)),
  ]
}

// ---------- a new one ----------

export function newJira(host: Host, crew: string, duty: Duty): Section {
  const node = el('div', '')
  let known: TrackerViews | undefined, tracker = '', chosen = 0, connecting = false
  // They outlive a look at the other kinds of sources.
  const draft = (field: string) => `source:new:${crew}:${field}`, typedIn = (field: string) => host.drafts.get(draft(field)) ?? '', keep = (field: string, text: string) => void host.drafts.set(draft(field), text)
  const typed = { url: '', keychain: '' }

  const connect = (body: object) => host.attempt(async () => {
    const { id, message, ...views } = await host.api('/api/trackers', 'POST', body)
    known = views
    tracker = id
    lists.delete(id)
    keep('project', '')
    connecting = false
    draw()
    return { message }
  })

  function connectFields({ found, trackers }: TrackerViews): Child[] {
    const url = input('jira-url', typed.url, 'https://jira.example.com'), keychain = input('jira-keychain', typed.keychain, tr('Например: baton-jira'))
    url.oninput = () => { typed.url = url.value }
    keychain.oninput = () => { typed.keychain = keychain.value }
    const other = el('details', 'field', el('summary', '', found.length ? tr('Другой адрес или ключ') : tr('Адрес и ключ')),
      labelled(tr('Адрес Jira'), url), labelled(tr('Запись в Связке ключей'), keychain, el('p', 'small', tr('Сам ключ сюда не вставляйте. Сохраните его в программе «Связка ключей», а здесь напишите название записи.'))),
      el('div', 'actions', act(tr('Подключить'), found.length ? 'quiet' : 'main', () => connect({ url: typed.url.trim(), keychain: typed.keychain.trim() }))))
    other.open = !found.length
    return [
      !found.length && !trackers.length && el('p', '', tr('Jira ещё не подключена.')),
      ...found.map(({ name, host }, i) => {
        const take = act(tr('Взять ключ оттуда'), 'main', () => connect({ found: name }))
        take.id = `jira-found-${i}`
        return el('div', 'field', el('p', '', tr`Нашёл ${host} в настройках opencode.`), el('p', 'small', FULL_KEY), el('div', 'actions', take))
      }),
      other, trackers.length > 0 && el('div', 'actions', button(tr('Назад'), 'quiet', () => { connecting = false; draw() })),
    ]
  }

  function sourceFields({ trackers }: TrackerViews): Child[] {
    const here = trackers.find(({ id }) => id === tracker) ?? trackers[0]!
    tracker = here.id
    const mark = input('jira-label', typedIn('label'), tr('Любая')), whose = input('jira-who', typedIn('assignee'), tr('Мои'))
    mark.oninput = () => keep('label', mark.value)
    whose.oninput = () => keep('assignee', whose.value)
    const often = choices(tr('Как часто смотреть'), 'jira-first', FIRST.map(([name], i) => [name, i === chosen, async () => { chosen = i; draw() }]))
    const save = async (change: Duty) => { Object.assign(duty, change); draw() }
    const add = act(tr('Добавить'), 'main', async () => {
      const [assignee, project, label] = ['assignee', 'project', 'label'].map(field => typedIn(field).trim())
      let id = ''
      if (await host.attempt(async () => {
        const { source, message } = await host.api('/api/sources', 'POST', { type: 'jira', crew, tracker, ...(assignee && { assignee }), ...(project && { project }), ...(label && { label }), when: FIRST[chosen]![1], ...duty })
        id = source.id
        return { message }
      })) {
        for (const field of ['assignee', 'project', 'label']) host.drafts.delete(draft(field))
        host.choose(`${crew}/source:${id}`)
      }
    })
    add.id = 'source-add'
    return [
      el('div', 'field', trackerField('jira-where', trackers, tracker, id => { tracker = id; keep('project', ''); draw() }), here.company && el('p', 'small', COMPANY)),
      labelled(tr('Чьи задачи'), whose, el('p', 'small', WHOSE)),
      projectField(host, tracker, 'jira-project', typedIn('project'), key => keep('project', key ?? '')),
      labelled(tr('Метка'), mark, el('p', 'small', tr('Если хотите отдавать не все задачи, а только отмеченные в Jira. Пусто значит все.'))),
      el('div', 'field', el('p', 'label', tr('Как часто смотреть')), often, el('p', 'small', tr('Это бесплатно: смотрит обычный код, а не ИИ. Всё можно поменять сразу после.'))),
      startField('new', duty, save), whoField('new', duty, save),
      el('p', 'small', ONLY_READS),
      el('div', 'actions', add, button(tr('Другая Jira'), 'quiet', () => { connecting = true; draw() }),
        !here.used && sure(tr('Отключить эту'), tr('Точно отключить?'), () => host.attempt(async () => { known = await host.api(`/api/trackers/${encodeURIComponent(here.id)}`, 'DELETE'); tracker = ''; keep('project', ''); draw() }, tr('Jira отключена')))),
    ]
  }

  function draw(): void {
    redraw(node, () => !known ? [el('p', '', tr('Смотрю, что подключено…'))] : connecting || !known.trackers.length ? connectFields(known) : sourceFields(known))
  }
  draw()
  void host.attempt(async () => { known = await host.api('/api/trackers'); draw() })
  return { node, refresh() {} }
}
