import { tr } from './language.ts'
import type { Permit } from '../src/types.ts'
import { el } from './parts.ts'

export interface PermitAnswer { allow?: string[], tell?: boolean, work?: boolean }

const RULES = tr('По правилам компании код и тикеты можно отдавать только в согласованные сервисы и только для согласованных проектов. ')
  + tr('Проверьте разрешение для этого проекта. RunMarshal сохранит ваш выбор.')

function tick(title: string, about: string[], checked: boolean): { row: HTMLElement, box: HTMLInputElement } {
  const box = el('input')
  box.type = 'checkbox'
  box.checked = checked
  return { box, row: el('label', 'permit-row', box, el('span', '', title, ...about.map(text => el('span', 'small', text)))) }
}

/** Asks the owner whom a work project may be shown to. `closed` says why nobody works here now. */
export function permitScreen(permit: Permit, send: (answer: PermitAnswer) => Promise<unknown>, closed?: string): HTMLElement {
  function button(text: string, name: string, answer: () => PermitAnswer): HTMLButtonElement {
    const node = el('button', name, text)
    node.type = 'button'
    node.onclick = async () => {
      node.disabled = true
      await send(answer())
      node.disabled = false
    }
    return node
  }

  const { work, refused, host, jira, services, tell } = permit
  if (refused) return el('div', 'permit', el('p', '', tr('Компания просит не давать этот репозиторий агентам. Открыть его здесь нельзя.')))
  if (!work && !jira) {
    return el('div', 'permit', el('p', '', closed ?? tr('baton считает этот проект личным, с ним работают все ваши агенты.')),
      button(tr('Это рабочий проект'), 'quiet', () => ({ work: true })))
  }

  const rows = services.map(({ id, name, about, company, allowed }) =>
    ({ id, ...tick(name, [about, ...company ? [tr('Он тоже может передавать запросы наружу')] : []], allowed) }))
  const telling = tick(tr('Показывать названия и итоги в Telegram'), [tr('Без этого туда уходит только номер задачи')], tell)
  const chosen = () => rows.filter(({ box }) => box.checked).map(({ id }) => id)

  const allow = button(tr('Согласование есть, разрешить только отмеченные'), 'main', () => ({ allow: chosen(), tell: telling.box.checked }))
  const list = el('fieldset', '', ...rows.map(({ row }) => row))
  list.setAttribute('aria-label', tr('Кому можно отдавать код'))
  const update = () => { allow.disabled = !chosen().length }
  list.onchange = update
  update()

  const personal = button(tr('Это мой личный проект'), 'quiet', () => ({ work: false }))
  const answer = personal.onclick
  // It opens the project to everybody, so one press is not enough.
  personal.onclick = () => {
    personal.textContent = tr('Точно личный? Код увидят все агенты')
    personal.onclick = answer
  }

  return el('div', 'permit',
    el('p', '', !work ? tr`Задачи этой команды приходят из рабочей Jira: ${jira}. Отметьте, каким сервисам можно читать их вместе с проектом.` : host ? tr`Похоже на рабочий репозиторий: ${host}.` : tr('Проект отмечен как рабочий.')), el('p', 'small', RULES),
    list, telling.row, allow,
    ...services.some(({ allowed }) => allowed) ? [button(tr('Закрыть для всех'), 'quiet', () => ({ allow: [] }))] : [], work && personal)
}
