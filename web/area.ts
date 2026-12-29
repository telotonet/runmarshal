import { tr } from './language.ts'
import type { Area, Graph } from '../src/types.ts'
import { act, el, sure } from './parts.ts'
import type { Host } from './settings.ts'

/** The name of an outline and who is in it. Without `id` it is a new one around `crews`. */
export function areaForm(host: Host, id: string | undefined, crews: string[], done: () => void): { node: HTMLElement, draw(graph: Graph): void } {
  const node = el('section', 'area')
  const title = el('h2', '', id ? tr('Обводка') : tr('Новая обводка'))
  const field = el('input')
  field.id = 'area-name'
  field.maxLength = 60
  field.placeholder = tr('Например: Магазин целиком')
  const label = el('label', '', tr('Имя'))
  label.htmlFor = field.id
  const list = el('div', 'area-crews')
  let was = '', now: Area | undefined
  const picked = new Set(crews)

  const save = act(id ? tr('Сохранить') : tr('Обвести'), 'main', async () => {
    const name = field.value.trim()
    if (!name) return field.focus()
    const body = { name, crews: [...picked] }
    if (await host.attempt(() => host.api(id ? `/api/areas/${encodeURIComponent(id)}` : '/api/areas', id ? 'PATCH' : 'POST', body), id ? tr('Сохранено') : tr('Обводка готова'))) done()
  })
  field.oninput = () => bounds()
  field.onkeydown = event => { if (event.key === 'Enter' && !save.disabled) save.click() }
  const bounds = () => { save.disabled = !picked.size || !field.value.trim() }

  node.append(title, el('p', 'up', tr('Рамка с именем вокруг команд. На их работу она не влияет')), el('div', 'field', label, field), el('h3', '', tr('Кто внутри')), list,
    el('div', 'actions decision', save, id && sure(tr('Убрать обводку'), tr('Точно убрать?'), async () => { if (await host.attempt(() => host.api(`/api/areas/${encodeURIComponent(id)}`, 'DELETE'), tr('Обводки больше нет'))) done() })))

  return { node, draw(graph) {
    const area = graph.areas?.find(area => area.id === id)
    const key = JSON.stringify([area, graph.crews.map(({ id, name }) => [id, name])])
    if (key === was) return
    was = key
    if (area && JSON.stringify(area) !== JSON.stringify(now)) {
      if (field.value === (now?.name ?? '')) field.value = area.name
      picked.clear()
      area.crews.forEach(crew => picked.add(crew))
      now = area
    }
    list.replaceChildren(...graph.crews.map(({ id, name }) => {
      const box = el('input')
      box.type = 'checkbox'
      box.id = `area-${id}`
      box.checked = picked.has(id)
      box.onchange = () => { picked[box.checked ? 'add' : 'delete'](id); bounds() }
      return el('label', 'permit-row', box, name)
    }))
    bounds()
  } }
}
