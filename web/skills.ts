import { tr } from './language.ts'
import { kept } from './kept.ts'
import type { CrewSkills, RoleId, SkillMark } from '../src/types.ts'
import { act, button, el, focusOn, type Child } from './parts.ts'
import type { Form } from './settings.ts'

type Item = CrewSkills['items'][number]

const HEAVY = 5000 // tokens
const NAMES: Record<SkillMark, string> = { plain: tr('Обычное'), work: tr('Рабочее'), own: tr('Личное') }
const MEANS: Record<SkillMark, string> = {
  plain: tr('можно дать любой команде'), work: tr('только в рабочем проекте и только разрешённым там ИИ'), own: tr('только для вас'),
}
const ROLES: Record<RoleId, string> = { lead: tr('Ведущий'), builder: tr('Исполнитель'), reviewer: tr('Проверяющий') }
const FAILED = tr('Не получилось узнать: ')

// Who has seen the page before remembers agents that took every skill. A new owner has nothing to be told.
const TOLD = 'baton-skills-told'
const news = (): boolean => {
  if (kept.get(TOLD) !== null) return false
  if (kept.any('baton-')) return true
  kept.set(TOLD, 'yes')
  return false
}
if (typeof document !== 'undefined') news()

// It outlives a redraw of the settings, so that a change of another field does not read the disk again.
let known: { crew: string, answer: CrewSkills, at: number } | undefined
let asking: string | undefined // which one is being marked

/** Which skills of the owner a crew gets, or one role of it. It stands inside the form of the settings and asks for its list itself. */
export function skillsBlock(form: Form, role?: string): Child {
  return form.fold(role ? `skills-${role}` : 'skills', role ? tr('Умения только для этой роли') : tr('Какие ваши умения можно брать'), () => [skillsList(form, role)])
}

/** Said once, where it is seen without opening anything. */
export function skillNews(): Child {
  if (!news()) return false
  const note = el('div', 'field skill-news', el('p', '', tr('Раньше агенты видели все ваши умения. Теперь только отмеченные.')),
    el('p', 'small', tr('Отметить нужные: «Настроить», «Какие ваши умения можно брать».')),
    button(tr('Понятно'), 'quiet', () => { kept.set(TOLD, 'yes'); note.remove(); focusOn(document.getElementById('fold-work')) }))
  return note
}

function skillsList({ host, crew, data }: Form, role?: string): HTMLElement {
  // Of a role that is no more nothing is said.
  const titleOf = (role: string) => ROLES[role as RoleId] ?? data.made?.find(({ id }) => id === role)?.title
  const path = `/api/crews/${encodeURIComponent(crew!)}/skills`
  const list = el('div', 'skills', el('p', 'small', tr('Смотрю, какие у вас есть…')))
  const has = (item: Item) => role ? item.roles.includes(role) : item.on
  const take = (answer: CrewSkills) => { known = { crew: crew!, answer, at: Date.now() }; draw() }
  const read = async () => take(await host.api(path))
  const give = (id: string, on: boolean) => host.attempt(async () => {
    const now = known!.answer.items.filter(item => !item.project && has(item)).map(item => item.id)
    take(await host.api(path, 'PUT', { ...(role && { role }), skills: on ? [...now, id] : now.filter(other => other !== id) }))
  }, on ? tr('Сохранено. Подействует со следующего шага') : tr('Убрано. Подействует со следующего шага'))

  /** `then` gives it at once: the owner has asked for that by the tick. */
  const mark = async ({ id }: Item, mark: SkillMark, then: boolean) => {
    const done = await host.attempt(async () => { await host.api(`/api/skills/${encodeURIComponent(id)}`, 'PUT', { mark }); asking = undefined; await read() }, tr('Запомнил'))
    const item = done && known!.answer.items.find(item => item.id === id)
    if (item && then && !item.why) await give(id, true)
    focusOn(document.getElementById(boxOf(id)))
  }
  const boxOf = (id: string) => `set-skill-${role ?? 'crew'}-${id}`

  function question(item: Item): HTMLElement {
    // One that is marked already is only being changed.
    const marks: SkillMark[] = item.mark ? ['plain', 'work', 'own'] : ['plain', 'work']
    return el('div', 'skill-ask', el('p', 'small', tr('Какое это умение?')),
      ...marks.map(kind => {
        const node = act('', 'pick', () => mark(item, kind, !item.mark))
        node.append(NAMES[kind], el('span', 'small', MEANS[kind]))
        node.id = `${boxOf(item.id)}-${kind}`
        node.setAttribute('aria-pressed', String(item.mark === kind))
        return node
      }),
      button(tr('Отмена'), 'back', () => { asking = undefined; draw(); focusOn(document.getElementById(boxOf(item.id))) }))
  }

  function row(item: Item): HTMLElement {
    const { id, name, about, tokens, project, why } = item
    const byCrew = role !== undefined && item.on
    const box = el('input')
    box.type = 'checkbox'
    box.id = boxOf(id)
    box.checked = byCrew || has(item)
    // What has been closed later can still be taken back.
    box.disabled = Boolean(project || byCrew || (why && !box.checked))
    box.onchange = async () => {
      if (box.checked && !item.mark) { asking = id; draw(); return focusOn(document.getElementById(`${boxOf(id)}-plain`)) }
      if (!await give(id, box.checked)) box.checked = !box.checked
    }
    const others = role ? [] : item.roles.map(titleOf).filter(Boolean)
    const notes = [
      why, project && tr('Лежит в самом проекте, его видят все'), byCrew && !project && tr('Есть у всей команды'),
      others.length > 0 && !item.on && tr`Есть у роли: ${others.join(', ')}`,
      item.mark === 'work' && !why && tr('Скрыто, но не заперто: по точному пути файл ещё можно прочитать'),
    ].filter(Boolean) as string[]
    const line = el('label', 'permit-row', box, el('span', '', el('b', '', name), ' ', el('span', 'weight', tokens >= HEAVY ? tr('тяжёлое') : tr('лёгкое')),
      about && el('span', 'small gist', about), ...notes.map(text => el('span', 'small note', text))))
    // Of these the owner decides nothing.
    const fixed = project || id === 'baton'
    const change = item.mark && !fixed && asking !== id && button(NAMES[item.mark], 'back', () => { asking = id; draw(); focusOn(document.getElementById(`${boxOf(id)}-${item.mark}`)) })
    if (change) change.setAttribute('aria-label', tr`${name}: ${NAMES[item.mark!]}, изменить`)
    return el('div', why && !box.checked ? 'skill off' : 'skill', el('div', 'skill-line', line, change), asking === id && question(item))
  }

  function draw(): void {
    const { items, unread } = known!.answer
    const mine = items.filter(({ project }) => !project)
    const open = mine.filter(item => !item.why || has(item)), closed = mine.filter(item => !open.includes(item)), project = items.filter(({ project }) => project)
    list.replaceChildren(...[
      unread.length > 0 && el('p', 'small', tr`Не удалось прочитать умения у: ${unread.join(', ')}. Пока это так, новые шаги не начнутся.`),
      ...open.map(row), ...project.map(row), ...closed.map(row),
      !items.length && !unread.length && el('p', 'small', tr('Умений у вас пока нет.')),
    ].filter(Boolean) as Node[])
  }

  if (known?.crew === crew && Date.now() - known!.at < 60_000) draw()
  else void read().catch(error => list.replaceChildren(el('p', 'small', FAILED + error.message)))
  return el('div', 'field', el('p', 'small', role ? tr('Их получит только тот, кто берёт эту работу, вдобавок к умениям команды.')
    : tr('Ваши умения закрыты для команды, пока вы их не отметите. Отмеченные получат все в команде и их помощники.')), list)
}
