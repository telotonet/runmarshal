import { tr } from './language.ts'
import type { Ais, Clone, FoundProject, FoundProjects, Graph, Place } from '../src/types.ts'
import { KNOBS, whoWorks } from './choice.ts'
import { plainAi } from './deeds.ts'
import { moment } from './graph.ts'
import { act, button, el, focusOn, type Child } from './parts.ts'
import type { Host } from './settings.ts'
import { isSend, keepDraft, oneOf } from './task.ts'

// A new project from the graph: where the code is, who works, what to begin with. One panel, everything on it can be seen at once.

type Where = 'found' | 'new' | 'link'
const WHERE: [Where, string][] = [['found', tr('На этом Маке')], ['new', tr('Новая папка')], ['link', tr('Ссылка на git')]]
const SHOWN = 40

/** What is typed stays until the project is made, also when the panel was closed. */
export interface Plan {
  where: Where
  word: string                 // looked for in the list
  place?: Place
  folder: string               // of a new one
  around?: { path: string, name: string }
  url: string
  gb: number
  clone?: Clone
  name?: string                // unset: as the folder is called
  choice?: Ais['choice']       // unset: as for everybody
  only: string[]               // ids of circles
  named: Map<string, string>   // what they were called when they were still on the graph
  check?: string               // unset: the one that was found
  task: string
  links: Set<string>
  at?: { x: number, y: number }
}
export const newPlan = (): Plan => ({ where: 'found', word: '', folder: '', url: '', gb: 2, only: [], named: new Map(), task: '', links: new Set() })

interface Ways {
  graph(): Graph
  made(crew: string, plan: Plan): void // before the graph has it
  done(crew: string): void
}

export function projectForm(host: Host, plan: Plan, { graph, made, done }: Ways): HTMLElement {
  const node = el('div', 'project')
  const source = el('section', 'where'), rest = el('section', 'rest')
  // One who has left the graph is still chosen: dropping him in silence would let others see the code.
  const only = () => plan.only.map(id => {
    const name = graph().spare.ais.find(ai => ai.id === id)?.name ?? plan.named.get(id) ?? plainAi(id)
    plan.named.set(id, name)
    return name
  })
  only()
  let found: FoundProjects | undefined, failed = ''
  let watching: ReturnType<typeof setTimeout> | undefined

  const line = (id: string, title: string, value: string, holder: string, typed: (text: string) => void, hint?: Child) => {
    const field = el('input'), label = el('label', '', title)
    field.id = label.htmlFor = id
    field.value = value
    field.placeholder = holder
    field.autocomplete = 'off'
    field.spellcheck = false
    field.oninput = () => typed(field.value)
    return el('div', 'field', label, field, hint)
  }

  // ---------- where the code is ----------

  const tabs = el('div', 'choice tabs', ...WHERE.map(([where, text]) => {
    const node = button(text, 'pick', () => { plan.where = where; show(); (source.querySelector('input') as HTMLElement | null)?.focus() })
    node.id = `project-${where}`
    return node
  }))
  tabs.role = 'group'
  tabs.ariaLabel = tr('Где код')

  function take(place: Place | undefined): void {
    plan.place = place
    plan.name = plan.check = undefined
    show()
    // On a phone a field in focus brings the keyboard over everything.
    focusOn(node.querySelector<HTMLElement>(matchMedia('(pointer: coarse)').matches ? 'h2' : place ? '#project-task' : '#project-search') ?? node.querySelector<HTMLElement>('h2'))
  }
  const look = (path: string) => host.attempt(async () => take(await host.api(`/api/place?path=${encodeURIComponent(path)}`)))
  const finder = (around: boolean) => act(tr('Выбрать в Finder'), 'quiet', () => host.attempt(async () => {
    const { path, name, place } = await host.api('/api/pick', 'POST', { around })
    if (around && path) { plan.around = { path, name }; show() } else if (place) take(place)
  }))

  function chosen({ name, where }: Place): HTMLElement {
    return el('div', 'chosen', el('span', '', el('b', '', name), el('span', 'small', where)), button(tr('Другая'), 'small-button', () => { plan.clone = undefined; take(undefined) }))
  }

  function list(): HTMLElement {
    const rows = el('ul', 'folders')
    const field = el('input')
    field.id = 'project-search'
    field.type = 'search'
    field.placeholder = tr('Найти проект')
    field.setAttribute('aria-label', tr('Найти проект'))
    field.value = plan.word
    const row = ({ path, name, where, at }: FoundProject) => {
      const node = button('', 'person', () => look(path))
      node.append(el('span', '', el('b', '', name), el('span', '', where)), el('time', '', moment(at, Date.now())))
      return el('li', '', node)
    }
    const draw = () => {
      const words = plan.word.toLowerCase().split(/\s+/).filter(Boolean)
      const all = found?.items.filter(({ name, where }) => words.every(word => `${where}/${name}`.toLowerCase().includes(word))) ?? []
      rows.replaceChildren(...!found ? [el('li', 'small', failed || tr('Ищу проекты на этом Маке…'))] : all.length ? all.slice(0, SHOWN).map(row) : [el('li', 'small', words.length ? tr('Ничего не нашлось. Выберите папку в Finder') : tr('Проектов не нашлось. Выберите папку в Finder'))],
        ...all.length > SHOWN ? [el('li', 'small', tr`И ещё ${all.length - SHOWN}. Уточните поиск`)] : [])
    }
    field.oninput = () => { plan.word = field.value; draw() }
    field.onkeydown = event => { if (event.key === 'Enter') rows.querySelector('button')?.click() }
    draw()
    return el('div', 'field', field, rows, el('div', 'actions', finder(false)))
  }

  function around(title: string): HTMLElement {
    const places = [...found?.places ?? [], ...plan.around && !found?.places.some(({ path }) => path === plan.around!.path) ? [plan.around] : []]
    plan.around ??= places[0]
    const picks = places.map(place => {
      const node = button(place.name, 'pick', () => { plan.around = place; picks.forEach(other => other.setAttribute('aria-pressed', String(other === node))) })
      node.setAttribute('aria-pressed', String(place.path === plan.around?.path))
      return node
    })
    return el('div', 'field', el('p', 'label', title), el('div', 'choice', ...picks, finder(true)))
  }

  function link(): Child[] {
    const { clone } = plan
    if (clone?.state === 'running') {
      const bar = el('progress'), text = el('p', 'small', '')
      bar.max = 100
      progress = () => {
        const { stage, percent } = plan.clone!
        text.textContent = percent === undefined ? `${stage}…` : `${stage}, ${percent}%`
        if (percent === undefined) bar.removeAttribute('value')
        else bar.value = percent
      }
      progress()
      return [el('div', 'field', el('p', 'label', plan.url), bar, text, el('div', 'actions', act(tr('Отменить'), 'quiet', () => host.attempt(() => host.api(`/api/clones/${clone.id}`, 'DELETE')))))]
    }
    const start = act(tr('Скачать'), 'main', () => host.attempt(async () => {
      plan.clone = await host.api('/api/clones', 'POST', { url: plan.url, where: plan.around?.path, gb: plan.gb, ...(plan.folder.trim() && { name: plan.folder }) }).catch(async error => { await rejoin(); throw error })
      show()
      watch()
    }))
    const bounds = () => { start.disabled = !plan.url.trim() || !plan.around }
    const address = line('project-url', tr('Ссылка'), plan.url, 'https://github.com/…', text => { plan.url = text; bounds() }, el('p', 'small', tr('https или ssh. Вход git берёт тот, что уже есть на этом Маке')))
    address.querySelector('input')!.onkeydown = event => { if (event.key === 'Enter' && !start.disabled) start.click() }
    const size = line('project-gb', tr('Не больше, ГБ'), String(plan.gb), '', text => { plan.gb = Number(text.replace(',', '.')) })
    size.classList.add('short')
    const node = [address, around(tr('Куда скачать')), size, clone?.error && el('p', 'wrong', clone.error), el('div', 'actions', start)]
    bounds()
    return node
  }
  let progress: (() => void) | undefined

  // A download lives in baton and not in the page: after a reload the form finds it again.
  async function rejoin(): Promise<void> {
    if (plan.clone?.state === 'running' || plan.place) return
    const clone: Partial<Clone> = await host.api('/api/clones').catch(() => ({}))
    if (clone.state !== 'running' || plan.place) return
    Object.assign(plan, { where: 'link', clone, url: clone.url })
    show()
    watch()
  }

  function watch(): void {
    clearTimeout(watching)
    if (plan.clone?.state !== 'running') return
    watching = setTimeout(async () => {
      if (!node.isConnected) return // the panel that is opened next goes on
      const { id } = plan.clone!
      try {
        plan.clone = await host.api(`/api/clones/${id}`)
      } catch (error) {
        plan.clone = { id, url: plan.url, state: 'failed', stage: '', error: (error as Error).message }
      }
      if (plan.clone!.state === 'done' && plan.place) host.say(tr`«${plan.clone!.place!.name}» скачан и лежит в ${plan.clone!.place!.where}`)
      else if (plan.clone!.state === 'done') take(plan.clone!.place)
      else if (plan.clone!.state === 'failed') show()
      else progress?.()
      watch()
    }, 500)
  }

  // ---------- who works and what to begin with ----------

  let asked: string | undefined
  const who = el('div', 'who')
  async function preview(): Promise<void> {
    const query = new URLSearchParams({ ...(plan.place && { project: plan.place.path }), ...(plan.choice && { choice: plan.choice }) }).toString()
    if (query === asked) return
    asked = query
    try {
      const answer: Ais = await host.api(`/api/ais${query && `?${query}`}`)
      if (query !== asked) return
      if (!plan.choice) press(answer.choice)
      who.replaceChildren(answer.closed ? el('p', 'small', tr('Кто возьмётся, станет видно, когда вы откроете проект.')) : whoWorks(answer))
    } catch (error) {
      if (query === asked) who.replaceChildren(el('p', 'small', tr`Не получилось узнать, кто свободен: ${(error as Error).message}`))
    }
  }
  let press = (_: Ais['choice']) => {}

  function workers(): Child[] {
    const chosen = only()
    if (chosen.length) {
      return [el('div', 'field', el('p', 'label', tr('Кто работает')), el('p', '', tr`Только ${chosen.join(', ')}`),
        el('p', 'small', chosen.length > 1 ? tr('Работу берёт первый свободный по порядку, других RunMarshal сюда не позовёт.') : tr('Других RunMarshal сюда не позовёт, даже если он устанет.')),
        button(tr('Разрешить всех'), 'small-button', () => { plan.only = []; asked = undefined; show() }))]
    }
    const knobs = oneOf('project-choice', tr('Как подбирать ИИ'), plan.choice ?? 'wise', (Object.keys(KNOBS) as Ais['choice'][]).map(value => ({ value, text: KNOBS[value][0], about: KNOBS[value][1] })), value => { plan.choice = value; void preview() })
    press = value => {
      for (const node of knobs.querySelectorAll('.pick')) node.setAttribute('aria-pressed', String(node.id === `project-choice-${value}`))
      knobs.querySelector('.small')!.textContent = KNOBS[value][1]
    }
    knobs.prepend(el('p', 'label', tr('Кто работает')))
    if (!who.childNodes.length) who.append(el('p', 'small', tr('Смотрю, кто свободен…')))
    void preview()
    return [knobs, who]
  }

  function checks(): Child {
    const { place } = plan
    if (!place) return undefined
    const usual = place.check ?? place.checks[0] ?? ''
    const box = line('project-check', tr('Проверка'), plan.check ?? usual, tr('Команда, например npm test'), text => { plan.check = text },
      el('p', 'small', usual ? tr('Нашлась в проекте. Запускается на вашем Маке, когда работа сдана') : tr('В проекте такой команды не нашлось. Можно оставить пустым: ведущий попробует подобрать её сам')))
    const others = place.checks.filter(command => command !== usual)
    if (others.length) box.append(el('div', 'choice', ...[usual, ...others].map(command => button(command, 'pick', () => { plan.check = box.querySelector('input')!.value = command }))))
    return box
  }

  function links(): Child {
    const { crews } = graph()
    if (!crews.length) return undefined
    const picks = crews.map(({ id, name }) => {
      const node = button(name, 'pick', () => {
        if (!plan.links.delete(id)) plan.links.add(id)
        node.setAttribute('aria-pressed', String(plan.links.has(id)))
      })
      node.setAttribute('aria-pressed', String(plan.links.has(id)))
      return node
    })
    const box = el('details', '', el('summary', '', tr('Связать с другими командами')), el('p', 'small', tr('Они будут знать, что делают друг у друга. Запреты одной начнут действовать и в другой.')), el('div', 'choice', ...picks))
    box.open = plan.links.size > 0
    return box
  }

  async function create(): Promise<void> {
    let crew: string | undefined
    const text = plan.task.trim()
    await host.attempt(async () => {
      if (plan.where === 'new' && !plan.place) plan.place = await host.api('/api/folders', 'POST', { where: plan.around?.path, name: plan.folder })
      const place = plan.place!, check = plan.check ?? place.check ?? place.checks[0]
      const answer = await host.api('/api/crews', 'POST', {
        project: place.path, name: plan.name?.trim() || place.name, ...(check?.trim() && check !== place.check && { check: check.trim() }),
        ...(plan.only.length ? { only: plan.only.map(plainAi) } : plan.choice && { choice: plan.choice }),
      })
      crew = answer.id as string
      made(crew, plan)
      // The crew is there already, so whatever goes wrong now is said and nothing is lost.
      const wrong: string[] = []
      if (text) {
        const keep = () => keepDraft(crew!, { text })
        if (answer.locked) keep()
        else await host.api('/api/tasks', 'POST', { crew, prompt: text }).catch(error => { keep(); wrong.push(tr`задача не отправилась (${error.message}), её текст ждёт в панели команды`) })
      }
      for (const other of plan.links) await host.api('/api/links', 'POST', { from: crew, to: other }).catch(error => wrong.push(tr`не связал с «${graph().crews.find(({ id }) => id === other)?.name ?? other}»: ${error.message}`))
      const said = wrong.length ? tr`Команда есть, но ${wrong.join('; ')}` : answer.locked ? tr`Команда создана и закрыта. Отметьте, кому можно отдавать код${text ? tr(', и отправьте задачу') : ''}` : text ? tr('Команда создана и взялась за задачу') : tr('Команда создана')
      return { message: [said, answer.mates].filter(Boolean).join('. ') }
    })
    if (crew) done(crew)
    else if (plan.where === 'new' && plan.place) { plan.where = 'found'; show() } // the folder is there already
  }

  function show(): void {
    progress = undefined
    for (const [where] of WHERE) tabs.querySelector(`#project-${where}`)!.setAttribute('aria-pressed', String(where === plan.where))
    const { place, where } = plan
    source.replaceChildren(...[
      place ? chosen(place) : tabs,
      ...place ? [] : where === 'found' ? [list()] : where === 'link' ? link() : [line('project-folder', tr('Имя папки'), plan.folder, tr('Например: shop'), text => { plan.folder = text; bounds() }), around(tr('Где её создать'))],
    ].filter(Boolean) as Node[])
    const ready = place !== undefined || where === 'new'
    rest.hidden = !ready
    if (!ready) return void rest.replaceChildren()

    const task = el('textarea'), label = el('label', '', tr('Первая задача'))
    task.id = label.htmlFor = 'project-task'
    task.rows = 3
    task.placeholder = tr('Можно оставить пустым и дать её потом')
    task.value = plan.task
    const go = act(tr('Создать'), 'main', create)
    go.id = 'project-go'
    const bounds = () => {
      go.textContent = plan.task.trim() && !place?.closed ? tr('Создать и начать') : tr('Создать')
      go.disabled = place ? Boolean(place.refused) : !plan.folder.trim() || !plan.around
    }
    task.oninput = () => { plan.task = task.value; bounds() }
    task.onkeydown = event => { if (isSend(event) && !go.disabled) { event.preventDefault(); go.click() } }
    rest.replaceChildren(...[
      place?.refused ? el('p', 'wrong', tr('Компания просит не давать этот репозиторий агентам, поэтому команду здесь не создать.'))
        : place?.closed && el('p', 'wrong', tr('Это рабочий проект. Команда появится закрытой: никто не начнёт, пока вы не отметите, кому можно отдавать код.')),
      place?.inside?.length && el('p', 'wrong', tr`Внутри этой папки ${place.inside.length > 1 ? tr('лежат рабочие проекты') : tr('лежит рабочий проект')} ${place.inside.map(name => `«${name}»`).join(', ')}. Команда увидит и ${place.inside.length > 1 ? tr('их') : tr('его')} код. Лучше выбрать папку одного проекта.`),
      place && place.crews.length > 0 && el('p', 'small', tr`В этой папке уже есть ${place.crews.length > 1 ? tr('команды') : tr('команда')} ${place.crews.map(name => `«${name}»`).join(', ')}. Новую назовите иначе.`),
      ...place?.refused ? [] : [
        place && line('project-name', tr('Имя на графе'), plan.name ?? place.name, place.name, text => { plan.name = text }),
        el('div', 'field', label, task), ...workers(), checks(), links(), el('div', 'actions decision', go),
      ],
    ].filter(Boolean) as Node[])
    bounds()
  }

  node.append(el('section', 'intro', el('h2', '', tr('Новый проект'))), source, rest)
  show()
  watch()
  void rejoin()
  void host.api('/api/projects').then((answer: FoundProjects) => { found = answer }, error => { failed = tr`Не получилось найти: ${error.message}` }).then(() => {
    // Only the part that waited for the list: a text being typed stays.
    if (plan.place || (plan.where === 'link' && plan.clone?.state === 'running')) return
    const held = document.activeElement?.id, word = document.activeElement as HTMLInputElement | null
    const from = word?.matches?.('input') ? word.selectionStart : null
    show()
    const again = held ? document.getElementById(held) as HTMLInputElement | null : null
    if (again && node.contains(again)) { again.focus({ preventScroll: true }); if (from !== null && again.matches('input')) again.setSelectionRange(from, from) }
  })
  return node
}
