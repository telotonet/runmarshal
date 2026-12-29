import type { GraphSource, Reason, RoleId, SourceConfig, Task, When } from '../src/types.ts'
import { moment } from './graph.ts'
import { act, el, type Child } from './parts.ts'

// The standing work of an agent: whose it is, what becomes of what he finds and what his looks cost.

export function choices(label: string, id: string, items: [name: string, on: boolean, run: () => Promise<unknown>][]): HTMLElement {
  const group = el('div', 'choice', ...items.map(([name, on, run], i) => {
    const node = act(name, 'pick', run)
    node.id = `${id}-${i}`
    node.setAttribute('aria-pressed', String(on))
    return node
  }))
  group.role = 'group'
  group.ariaLabel = label
  return group
}

export const WHO: Record<RoleId, string> = { lead: 'Ведущий', builder: 'Исполнитель', reviewer: 'Проверяющий' }
export type Duty = Pick<SourceConfig, 'who' | 'start' | 'accept'>

const pick = <Key extends keyof Duty>(id: string, title: string, field: Key, now: Duty[Key], names: [NonNullable<Duty[Key]>, string][], save: (change: Duty) => Promise<unknown>, hint: string) =>
  el('div', 'field', el('p', 'label', title), choices(title, `${id}-${field}`, names.map(([value, name]) => [name, value === now, () => save({ [field]: value })])), el('p', 'small', hint))

export const whoField = (id: string, { who = 'lead' }: Duty, save: (change: Duty) => Promise<unknown>): HTMLElement =>
  pick(id, 'Чьё это дело', 'who', who, Object.entries(WHO) as [RoleId, string][], save, 'На графе дело висит на этом кружке.')

export const startField = (id: string, { start = 'ask' }: Duty, save: (change: Duty) => Promise<unknown>): HTMLElement =>
  pick(id, 'Что делать с найденным', 'start', start, [['now', 'Сразу в работу'], ['ask', 'Сначала показать мне']], save, start === 'now'
    ? 'Беру сам, по одной и не больше, чем разрешено в день. Старые задачи пачкой не хватаю.' : 'Пока вы не нажмёте «Взять», команда ничего не начнёт.')

export const acceptField = (id: string, { accept = 'owner' }: Duty, save: (change: Duty) => Promise<unknown>): HTMLElement =>
  pick(id, 'Кто принимает готовое', 'accept', accept, [['owner', 'Я'], ['auto', 'baton, если всё сошлось']], save, accept === 'auto'
    ? 'Всё сошлось значит: проверка проекта прошла и проверяющий согласен с каждым условием. Иначе работа ждёт вас.' : 'Готовая работа ждёт вас в отдельной копии.')

const minutes = (clock: string) => { const [hours, rest] = clock.split(':').map(Number); return hours! * 60 + rest! }
/** The same as `timesADay` of src/sources.ts: the page has no code of the daemon. */
export function timesADay({ every, at = [], from = '00:00', to }: When): number {
  if (!every) return at.length
  const last = to === undefined ? 24 * 60 - 1 : minutes(to) + (to < from ? 24 * 60 : 0)
  return Math.max(0, Math.floor((last - minutes(from)) / every) + 1)
}

const times = (n: number) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'запуск' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'запуска' : 'запусков'}`
/** What the looks of an agent cost. Jira is looked at by plain code, for free. */
export function costLine(perDay: number, by?: { name: string } & Reason): string {
  const usd = (by?.usd ?? 0) * perDay
  const price = by?.plan ? 'Денег не тратит, работает по подписке' : usd ? `Примерно $${usd < 0.01 ? '0,01' : usd.toFixed(2).replace('.', ',')} в день` : ''
  return [perDay ? `Каждая проверка запускает ИИ: в день ${times(perDay)}` : 'Каждая проверка запускает ИИ', by && `Сейчас смотреть будет ${by.name}`, price].filter(Boolean).join('. ') + '.'
}

/** A schedule does not look for anything, it begins. */
export const lookNow = (type: GraphSource['type']): string => type === 'schedule' ? 'Сделать сейчас' : 'Проверить сейчас'

/** One thing that waits for the owner is called the same wherever it is opened from. */
export const toDecide = (asks: Task['asks']): string => asks === 'start' ? 'Решить, брать ли' : asks ? 'Ответить на вопрос' : 'Посмотреть работу'
export const ALL_PAUSED = 'Все на паузе в настройках'
export const DROPPED = 'Дело убрано. Взятые задачи остались у команды'

/** When it last looked and what came of it. */
export function lastLook({ lastAt, found, left, type }: GraphSource): string {
  if (type === 'schedule') return lastAt === undefined ? 'Ещё не запускалось' : `Последний запуск: ${moment(lastAt, Date.now())}`
  if (lastAt === undefined) return 'Проверок ещё не было'
  const what = found === undefined ? ', не вышло' : found ? `, подошло ${found}` : ', нового нет'
  return `Последняя проверка: ${moment(lastAt, Date.now())}${what}${left ? `, ждут очереди ${left}` : ''}`
}

export interface DutyActions { open(id: string): void, check(id: string): Promise<unknown>, enable(id: string, on: boolean): Promise<unknown>, add(): void }

/** In the panel of a circle: all that is given to it for good. */
export function dutyList(items: GraphSource[], { open, check, enable, add }: DutyActions): Child[] {
  const more = act(items.length ? 'Поручить ещё' : 'Настроить расписание вручную', 'quiet', async () => add())
  more.id = 'duty-add'
  return [
    ...items.map(item => {
      const { id, name, seeks, how, words, note, state, type, pausedAll } = item
      const off = state === 'off'
      const look = act(lookNow(type), 'main', () => check(id)), pause = act(off ? 'Снять паузу' : 'Пауза', 'quiet', () => enable(id, off)), more = act('Настроить', 'quiet', async () => open(id))
      look.id = `duty-check-${id}`
      pause.id = `duty-pause-${id}`
      more.id = `duty-open-${id}`
      return el('div', 'duty-item', el('b', '', name), seeks.toLowerCase() !== name.toLowerCase() && el('p', '', seeks), el('p', 'small', `${how.charAt(0).toUpperCase()}${how.slice(1)}. ${pausedAll ? ALL_PAUSED : off ? 'На паузе' : `Дальше: ${words}`}. ${lastLook(item)}.`),
        note && el('p', 'long', note), el('div', 'actions', !off && look, !pausedAll && pause, more))
    }),
    !items.length && el('p', '', 'Пока ничего. Например: проверять Jira каждые 5 минут и отдавать задачи в разработку.'),
    el('div', 'actions', more),
  ]
}
