import type { Ais, Level, Reason, RoleId } from './types.ts'

// The choice in words, for the agent of the owner.

const LONGEST = 15
const ROLE: Record<RoleId, string> = { lead: 'Ведущий', builder: 'Исполнитель', reviewer: 'Проверяющий' }
const LEVEL: Record<Level, string> = { easy: 'простое', normal: 'обычное', hard: 'сложное' }
export const CHOICE: Record<Ais['choice'], string> = { off: 'по порядку очереди, без подбора', save: 'экономно', wise: 'разумно', best: 'лучшее' }

/** Of a usual part. "Около": the price is not of this very service. */
export const priceText = ({ usd, about, plan }: Pick<Reason, 'usd' | 'about' | 'plan'>): string =>
  plan ? 'подписка' : usd === undefined ? 'цена неизвестна' : !usd && !about ? 'бесплатно' : usd < 0.01 ? 'меньше $0.01' : `${about ? 'около ' : ''}$${usd.toFixed(2)}`
const markText = (code?: number) => code === undefined ? 'оценки нет' : `оценка ${Math.round(code)}`
const dayOf = (at: number) => new Date(at).toLocaleDateString('ru', { day: 'numeric', month: 'long' })
const sourceText = ({ ratedAt, source }: Ais) => ratedAt === undefined ? 'Оценок моделей пока нет: каталог не ответил или выключен. Пока работают по порядку очереди.'
  : `Оценки за код и цены: ${source}, ${dayOf(ratedAt)}.`

export function describeWho({ choice, freeFirst, money: limit, who }: Ais): string {
  return [
    `Подбор: ${CHOICE[choice]}${freeFirst ? ', простое и обычное сначала бесплатным' : ''}${limit ? `, не больше $${limit} на задачу` : ''}`,
    ...who.map(({ role, level, name, ai, why, code, ...price }) =>
      `${ROLE[role]}${level ? `, ${LEVEL[level]}` : ''}: ${name}${name === ai ? '' : ` [${ai}]`}, ${markText(code)}, ${priceText(price)}. ${why}`),
  ].join('\n')
}

export function describeAis(ais: Ais): string {
  const { offers, closed, freeFirst } = ais
  const used = new Set(ais.who.map(({ ai }) => ai))
  // Whoever is chosen is always in the table, and of the rest the strongest that are free.
  const shown = new Set([...offers.filter(({ ai }) => used.has(ai)), ...(freeFirst ? offers.filter(({ now, usd, about }) => !now && usd === 0 && !about) : []), ...offers.filter(({ now }) => !now), ...offers].slice(0, LONGEST))
  const rows = offers.filter(offer => shown.has(offer)).map(({ ai, name, code, general, context, images, now, record, trains, ...price }) => [
    ai, name === ai ? '' : name, code === undefined ? '' : Math.round(code), general === undefined ? '' : Math.round(general), priceText(price),
    context ? `${Math.round(context / 1000)}k` : '', images ? 'да' : '', now || 'свободен', record ? `${record.good} из ${record.n}` : '', trains ? 'да' : '',
  ].join(' | '))
  return [
    closed && `${closed}`,
    describeWho(ais), '',
    'Из кого выбирает:', 'ai | имя | код | общая | обычная часть стоит | контекст | картинки | сейчас | справился у нас | учится на запросах', ...rows,
    ...(offers.length > shown.size ? [`и ещё ${offers.length - shown.size}`] : []),
    sourceText(ais),
  ].filter(line => typeof line === 'string').join('\n')
}
