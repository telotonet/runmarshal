import { randomUUID } from 'node:crypto'
import { getConfig, own } from './config.ts'
import { policyOf } from './policy.ts'
import { clean } from './secrets.ts'
import { planMission } from './mission-plan.ts'
import type { Deps } from './server.ts'
import type { Mission } from './types.ts'
import type { Store } from './store.ts'

const requireText = (input: unknown, length: number) => {
  const value = clean(input)
  if (!value || value.length > length) throw new Error('Нужен текст до ' + length + ' знаков')
  return value
}
function cents(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1000 || Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) throw new Error('Укажите бюджет от 0,01 до 1000 долларов с точностью до цента')
  return Math.round(value * 100)
}

export async function direct(deps: Deps, input: { goal: string, crews: string[], budget?: number, parts?: Mission['parts'], run?: boolean }) {
  const goal = requireText(input.goal, 4000), { crews, budget, run } = input
  if (!Array.isArray(crews) || !crews.length || crews.length > 4 || crews.some(id => typeof id !== 'string') || new Set(crews).size !== crews.length) throw new Error('Выберите от одной до четырёх разных команд')
  if (budget !== undefined && cents(budget) < crews.length) throw new Error('Нужно хотя бы по центу на команду')
  const config = getConfig()
  const projects = crews.map(id => {
    const crew = own(config.crews, id)
    if (!crew || policyOf(config, { crew: id, project: crew.project }).work) throw new Error('Для директора доступны только открытые личные проекты')
    return crew.project
  })
  const plan = input.parts === undefined ? await planMission(deps, { goal, crews, budget }) : { parts: input.parts, mode: 'manual' }
  if (!Array.isArray(plan.parts) || !plan.parts.length || plan.parts.length > crews.length) throw new Error('В плане нет подходящих задач')
  const seen = new Set<string>()
  let sum = 0
  const parts = plan.parts.map(({ crew, task, budget: share }) => {
    if (!crews.includes(crew) || seen.has(crew)) throw new Error('Проверьте участников плана')
    seen.add(crew)
    if (budget !== undefined) sum += cents(share)
    return { crew, task: requireText(task, 6000), ...(budget !== undefined && { budget: share }) }
  })
  if (budget !== undefined && sum > cents(budget)) throw new Error('Сумма по задачам больше общего бюджета')
  const mission = { goal, parts, budget }
  if (run !== true) return { ...plan, ...mission }
  const now = getConfig()
  for (const id of seen) {
    if (own(now.crews, id)?.project !== projects[crews.indexOf(id)] || policyOf(now, { crew: id }).work) throw new Error('Доступ или проект изменился. Обновите план')
  }
  if (parts.length > 1 && !deps.runner.submitGoal) throw new Error('Общие цели недоступны')
  const first = parts[0]
  const root = parts.length > 1 ? await deps.runner.submitGoal!({ crews: [...seen], goal, mission })
    : await deps.runner.submit({ crew: first.crew, dir: now.crews[first.crew].project, prompt: first.task === goal ? goal : goal + '\n\n' + first.task, mission })
  return { ...mission, id: root.id, target: parts.length > 1 ? 'goal:' + root.id : first.crew }
}

type Card = { id: string, crew: string, project: string, x?: number, y?: number, title?: string, text?: string, updatedAt: number }
export function canvas(store: Store, crew?: string) {
  const config = getConfig()
  const allowed = new Set(Object.keys(config.crews).filter(id => (!crew || id === crew) && !policyOf(config, { crew: id }).work?.closed))
  return (store.canvas() as Card[]).filter(c => allowed.has(c.crew) && config.crews[c.crew].project === c.project)
    .map(({ project, ...card }) => card)
}
export function changeCanvas(store: Store, body: Partial<Card>, remove?: string) {
  const all = store.canvas() as Card[]
  const id = remove ?? body.id ?? 'note:' + randomUUID()
  const old = all.find(item => item.id === id)
  const crew = remove ? old?.crew : body.crew
  const config = getConfig()
  if (!crew || typeof crew !== 'string' || !own(config.crews, crew) || policyOf(config, { crew }).work?.closed) throw new Error('Команда недоступна')
  const project = config.crews[crew].project
  if (old && (old.crew !== crew || old.project !== project)) throw new Error('Объект другого проекта')
  if (remove) {
    if (!old) throw new Error('Объект не найден')
    store.putCanvas(id)
    return { ok: true }
  }
  const note = typeof id === 'string' && id.startsWith('note:')
  if (note ? body.id !== undefined && !old : !['crew:' + crew, 'team:' + crew, 'task:' + crew].includes(id) && !(typeof id === 'string' && id.startsWith('chart:' + crew + ':') && id.length < 180)) throw new Error('Неизвестный объект холста')
  if (!old && all.length >= 1000) throw new Error('На холсте нет места для новых объектов')
  if (old && body.updatedAt !== undefined && old.updatedAt !== body.updatedAt) throw new Error('Объект уже изменился. Откройте его заново')
  const coord = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e6) throw new Error('Проверьте координаты')
    return Math.round(value)
  }
  const x = body.x ?? old?.x, y = body.y ?? old?.y
  const card = { id, crew, ...(x !== undefined && { x: coord(x) }), ...(y !== undefined && { y: coord(y) }),
    ...(note && { title: requireText(body.title ?? old?.title ?? 'Заметка', 100), text: requireText(body.text ?? old?.text, 8000) }),
    updatedAt: Math.max(Date.now(), (old?.updatedAt ?? 0) + 1) }
  store.putCanvas(id, { ...card, project })
  return card
}
