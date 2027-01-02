import { english, tr } from './language.ts'
// Design work without a daemon: `node web/demo.ts [port]` serves the real page with invented crews.
// /canvas is the graph alone with everything it can do and nothing around: ?grid=lines, ?areas=1, ?readonly=1, and `canvas` in the console.
// ?helpers=0..10 of the one who works in the first crew, ?steps=7..20 stops of its task, ?old=1 as a daemon that knows nothing of the live work.
// ?together=1 several at once in the first crew, with roles that the owner has made; 2: one of them has stopped with a question, and one waits for a free place.
// Crews speak to each other every ten seconds; PATCH links/:id {talk: false} silences them.
// ?n=0..10 crews, ?sources=0 without their schedules, ?sessions=0 without the sessions from outside, ?live=0 stops the invented events, ?attention=0 hides the requests to the owner.
import { openStore } from '../src/store.ts'
import { createServer, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { addRole, setCommon, setCrew, settingsOf } from '../src/settings.ts'
import { nextAt, timesADay, whenWords } from '../src/sources.ts'
import { SOURCE_RANGE } from '../src/limits.ts'
import type { Outside } from '../src/external.ts'
import type { Ais, BoardGroup, BoardRow, Clone, Config, Connections, CrewNews, CrewSkills, Criterion, FileDiff, FoundProjects, Graph, GraphCrew, GraphMember, GraphSource, Handover, Helper, LiveNode, NodeState, Party, Place, PlanModels, Resource, RoleId, Settings, SkillMark, SourceCheck, SourceConfig, SourceView, Stop, TalkRow, Task, TaskState, Through, ThroughItem, TicketText, TrackerViews } from '../src/types.ts'
import { pageFile } from '../src/ui.ts'
import type { GoalHandover, GoalView } from '../src/goal.ts'
import { tokensLine } from './graph.ts'
import { officeDemo } from './marshal-demo.ts'
import type { KnowsAnswer, KnowledgeItem } from './knows.ts'

const MINUTE = 60_000

// Who usually does the work of a role here, and who does it is not among the spare ones.
const HANDS: Record<RoleId | 'check', Pick<GraphMember, 'agent' | 'model' | 'by'>> = {
  lead: { agent: 'Opus', model: 'Opus 5.5', by: 'agent:opus' },
  builder: { agent: 'opencode', model: 'Kimi K3', by: 'model:cloptima/kimi-k3' },
  reviewer: { agent: 'Codex', model: 'GPT 6.2', by: 'agent:codex' },
  check: { by: 'model:cloptima/kimi-k3' }, // whoever has handed in the work
}
const holds = (state: NodeState) => ['working', 'checking', 'waiting'].includes(state)

type Person = [role: RoleId | 'check', title: string, duty: string, state: NodeState, more?: Partial<GraphMember>]

function crew(at: number, id: string, name: string, duty: string, state: NodeState, people: Person[], more: Partial<GraphCrew> = {}): GraphCrew {
  let builders = 0
  const members = people.map(([role, title, duty, state, more]): GraphMember => ({
    id: role === 'builder' ? `builder:${id}${++builders}` : role, role, title, duty, state,
    ...HANDS[role], by: holds(state) ? HANDS[role].by : undefined,
    ...state === 'idle' ? {} : { task: `${id}-${role}${builders}`, since: at - 7 * MINUTE, signalAt: at - 9000 }, ...more,
  }))
  const reached = (member: GraphMember) => !['idle', 'next'].includes(member.state)
  const edges: GraphCrew['edges'] = members.slice(1).map((member, i) => ({ from: members[i]!.id, to: member.id, kind: 'flow', count: reached(member) ? 1 : 0, at: reached(member) ? at - (members.length - i) * MINUTE : undefined }))
  return { id, name, project: id, duty, exclude: [], agents: ['opus', 'codex', 'opencode', 'copilot'].map(name => `agent:${name}`), state, queued: 0, recent: [], inbox: [], members, edges, ...more }
}

const job = (title: string, state: TaskState, step: string, note?: string, wakeAt?: number): GraphCrew['task'] => ({ id: `job-${title}`, title, state, step, note, startedAt: Date.now() - 26 * MINUTE, wakeAt })

const LEAD = tr('Читает проект и делит задачу на шаги'), REVIEW = tr('Смотрит готовую работу свежим взглядом'), CHECK = tr('Запускает тесты проекта')
const rest: Person[] = [['lead', tr('Ведущий'), LEAD, 'idle'], ['builder', tr('Исполнитель'), tr('Делает работу по шагам'), 'idle'], ['reviewer', tr('Проверяющий'), REVIEW, 'idle']]

const EXPORT = tr('Клиенты выгружаются в таблицу вместе с телефонами и суммой сделок')

// For a long task: the plan, three parts, the check, the review and the acceptance are there anyway.
const MORE = [[tr('чеков'), tr('Чеки')], [tr('возвратов'), tr('Возвраты')], [tr('подсказок'), tr('Подсказки')], [tr('переводов'), tr('Переводы')], [tr('доставки'), tr('Доставка')], [tr('остатков'), tr('Остатки')], [tr('отзывов'), tr('Отзывы')], [tr('подарков'), tr('Подарки')], [tr('цен'), tr('Цены')], [tr('адресов'), tr('Адреса')], [tr('картинок'), tr('Картинки')], [tr('отчётов'), tr('Отчёты')], [tr('поиска'), tr('Поиск')]] as const
const longer = (steps: number): Person[] => MORE.slice(0, Math.max(0, steps - 7)).map(([whose, what]) => ['builder', tr`Мастер ${whose}`, tr`Учитывает скидку здесь: ${what.toLowerCase()}`, 'next'])

export function demo(n: number, at = Date.now(), attention = true, steps = 7): Graph {
  const all = [
    crew(at, 'shop', tr('Магазин мерча'), tr('Продаёт футболки и кружки с рисунками'), 'working', [
      ['lead', tr('Ведущий'), LEAD, 'done', { result: tr('Разделил работу на три шага: скидка, корзина, письма') }],
      ['builder', tr('Мастер скидок'), tr('Считает скидку по промокоду'), 'done', { result: tr('Скидка считается, неверный код объясняется покупателю') }],
      ['builder', tr('Мастер корзины'), tr('Показывает скидку в корзине и в чеке'), 'working', { doing: tr('правит cart.ts'), pick: { why: tr('Сменил прежний ИИ: проверка не прошла дважды'), code: 66, usd: 0.31 }, cost: { usd: 0.42 } }],
      ['builder', tr('Мастер писем'), tr('Добавляет скидку в письмо о заказе'), 'next'], ...longer(steps),
      ['check', tr('Проверка'), CHECK, 'next'],
      ['reviewer', tr('Проверяющий'), REVIEW, 'next'],
    ], {
      task: job(tr('Добавить промокоды в корзину'), 'running', tr('Шаг 2 из 3, мастер корзины')), queued: 2, exclude: [tr('подписки'), 'Claude'],
      recent: [
        { id: 'r1', title: tr('Починить оплату с телефона'), state: 'done', note: tr('Готово, тесты прошли'), at: at - 180 * MINUTE },
        { id: 'r2', title: tr('Обновить фото товаров'), state: 'failed', note: tr('Три раза не прошла проверка'), at: at - 1600 * MINUTE },
      ],
    }),
    crew(at, 'bot', tr('Бот записи'), tr('Записывает клиентов в барбершоп'), 'you', [
      ['lead', tr('Ведущий'), LEAD, 'done', { result: tr('Хватит одного исполнителя') }],
      ['builder', tr('Мастер расписания'), tr('Переносит запись на другое время'), 'you', { doing: tr('Спрашивает: можно ли переносить запись меньше чем за час?') }],
      ['check', tr('Проверка'), CHECK, 'next'],
      ['reviewer', tr('Проверяющий'), REVIEW, 'next'],
    ], {
      task: job(tr('Перенос записи одной кнопкой'), 'stopped', tr('Ждёт ответа'), tr('Можно ли переносить запись меньше чем за час до визита?')),
      inbox: [{ id: tr('job-Перенос записи одной кнопкой'), title: tr('Перенос записи одной кнопкой'), state: 'stopped', note: tr('Можно ли переносить запись меньше чем за час до визита?'), at: at - 18 * MINUTE, asks: 'answer' }],
    }),
    crew(at, 'site', tr('Сайт студии'), tr('Показывает работы и собирает заявки'), 'checking', [
      ['lead', tr('Ведущий'), LEAD, 'done'],
      ['builder', tr('Верстальщик'), tr('Собирает страницу с портфолио'), 'done', { result: tr('Страница готова на телефоне и на компьютере') }],
      ['check', tr('Проверка'), CHECK, 'done', { result: tr('Все 48 тестов прошли') }],
      ['reviewer', tr('Проверяющий'), REVIEW, 'checking', { doing: tr('Читает изменения в 6 файлах') }],
    ], { task: job(tr('Страница с портфолио'), 'running', tr('Проверяющий смотрит результат')) }),
    crew(at, 'game', tr('Остров'), tr('Игра про выживание на острове'), 'waiting', [
      ['lead', tr('Ведущий'), LEAD, 'done'],
      ['builder', tr('Мастер погоды'), tr('Делает дождь и ветер'), 'waiting', { doing: tr('Ждёт, когда вернётся лимит'), until: at + 95 * MINUTE, model: 'GLM 5.2', by: 'model:cloptima/glm-5.2' }],
      ['reviewer', tr('Проверяющий'), REVIEW, 'next'],
    ], { task: job(tr('Погода и смена дня'), 'waiting', tr('Пауза'), tr('У всех разрешённых агентов кончился лимит'), at + 95 * MINUTE), exclude: ['Codex'] }),
    crew(at, 'reels', tr('Ролики'), tr('Собирает короткие видео'), 'done', [
      ['lead', tr('Ведущий'), LEAD, 'done'], ['builder', tr('Монтажёр'), tr('Склеивает сцены и звук'), 'done', { result: tr('Звук совпадает с картинкой') }],
      ['check', tr('Проверка'), CHECK, 'done'], ['reviewer', tr('Проверяющий'), REVIEW, 'done', { result: tr('Замечаний нет') }],
    ], { task: { ...job(tr('Исправить отставание звука'), 'done', tr('Готово'), tr('Звук совпадает с картинкой. Не проверено: Звук не отстаёт на телефоне'))!, unproven: true } }),
    crew(at, 'payments-reconciliation-service', tr('Сверка платежей с банковскими выписками за квартал'), tr('Находит расхождения между выпиской банка и заказами и объясняет, откуда они взялись'), 'failed', [
      ['lead', tr('Ведущий'), LEAD, 'done'],
      ['builder', tr('Специалист по разбору банковских выписок'), tr('Читает выписки пяти банков и приводит к одному виду'), 'done'],
      ['builder', tr('Мастер сопоставления'), tr('Находит пару каждому платежу'), 'done'],
      ['builder', tr('Мастер отчётов'), tr('Пишет понятный отчёт о расхождениях'), 'done'],
      ['builder', tr('Мастер скорости'), tr('Ускоряет сверку больших файлов'), 'done'],
      ['builder', tr('Мастер исправлений'), tr('Устраняет замечания проверки'), 'failed', { doing: tr('Тест на округление копеек не проходит') }],
      ['check', tr('Проверка'), CHECK, 'failed', { doing: tr('Не прошли 2 теста из 131') }],
      ['reviewer', tr('Проверяющий'), REVIEW, 'next'],
    ], { task: job(tr('Сверять выписки в разных валютах с учётом курса на день платежа и комиссий посредников'), 'failed', tr('Не получилось'), tr('Четыре раза подряд не прошла проверка: округление копеек')) }),
    crew(at, 'notes', tr('Заметки'), tr('Хранит заметки и напоминания'), 'idle', rest),
    crew(at, 'crm', tr('Клиенты'), tr('Учёт клиентов и сделок'), 'you', rest, {
      task: job(tr('Выгрузка клиентов в таблицу'), 'done', tr('Ждёт приёмки'), EXPORT),
      inbox: [
        { id: tr('job-Выгрузка клиентов в таблицу'), title: tr('Выгрузка клиентов в таблицу'), state: 'done', note: EXPORT, at: at - 12 * MINUTE },
        { id: 'w2', title: tr('Поиск по телефону'), state: 'done', note: tr('Клиент находится и по последним четырём цифрам'), at: at - 5900 * MINUTE },
      ],
      recent: [{ id: 'r3', title: tr('Карточка клиента на телефоне'), state: 'done', note: tr('Готово'), at: at - 9000 * MINUTE }],
    }),
    crew(at, 'api', tr('Общий сервер'), tr('Отдаёт данные сайту и боту'), 'working', [
      ['lead', tr('Ведущий'), LEAD, 'working', { doing: tr('Читает проект') }], ['builder', tr('Исполнитель'), tr('Делает работу по шагам'), 'next'], ['reviewer', tr('Проверяющий'), REVIEW, 'next'],
    ], { task: job(tr('Единый вход для сайта и бота'), 'running', tr('Ведущий составляет план')) }),
    crew(at, 'docs', tr('Справка'), tr('Пишет инструкции для клиентов'), 'idle', rest),
  ].slice(0, n)
  const shop = all[0], site = all[2]
  const back = (crew: GraphCrew | undefined, from: string, to: number, count: number) => crew?.edges.push({ from, to: crew.members[to]!.id, kind: 'back', count, at: at - 5 * MINUTE })
  back(site, 'reviewer', 1, 1)
  back(all[5], 'check', 5, 2)
  const pair = (id: string, from: string, to: string, note?: string) => all.some(c => c.id === from) && all.some(c => c.id === to)
    ? [{ id, from, to, note, at: at - 60 * MINUTE }, { id: `${id}-back`, from: to, to: from, note }] : []
  return {
    v: 1, at, ratedAt: at, crews: all,
    links: [...pair('l1', 'shop', 'bot'), ...pair('l2', 'api', 'site', tr('Общий список услуг и цен')), ...pair('l3', 'reels', 'site').slice(0, 1)],
    ...hands(at), exclude: [],
    attention: attention && shop ? [
      ...n > 1 ? [{ text: tr('Можно ли переносить запись меньше чем за час до визита?'), action: 'say' as const, crew: 'bot', task: 'job-bot' }] : [],
      ...n > 5 ? [{ text: tr('Четыре раза подряд не прошла проверка'), action: 'resume' as const, crew: 'payments-reconciliation-service', task: 'job-pay' }] : [],
      ...n > 7 ? [{ text: tr('Ждёт приёмки: Выгрузка клиентов в таблицу'), action: 'accept' as const, crew: 'crm', task: tr('job-Выгрузка клиентов в таблицу') }] : [],
    ] : [],
  }
}

// ---------- several at once, and roles of the owner ----------

// Who stands on whose work; the others could begin at once.
const STANDS: Record<string, string[]> = { [tr('Мастер писем')]: [tr('Мастер скидок'), tr('Мастер корзины')], [tr('Мастер доставки')]: [tr('Мастер чеков')], [tr('Мастер цен')]: [tr('Мастер доставки'), tr('Мастер отзывов')] }

const DOUBT = tr('складывать ли промокод со скидкой на распродаже?')

/** The first crew with three parts side by side: one of them is done by a role of the owner, another role comes after every work, a third one waits to be called. */
export function together(graph: Graph, steps = 8, stopped = false): Graph {
  const at = graph.at, old = graph.crews[0]!
  const made = (id: string, more: Partial<GraphMember> = {}): Partial<GraphMember> => ({ id: `role:${id}`, own: id, ...more })
  const full: Partial<GraphMember> = { doing: tr('ждёт свободного места') }
  // Of a long task a half is done already.
  const more = longer(steps - 1), before = more.slice(0, more.length >> 1).map(([role, title, duty]): Person => [role, title, duty, 'done']), later = more.slice(before.length).map(([role, title, duty]): Person => [role, title, duty, 'next', full])
  const next = crew(at, old.id, old.name, old.duty, 'working', [
    ['lead', tr('Ведущий'), LEAD, 'done', { result: tr('Разделил на четыре части, три можно делать сразу') }], ...before,
    ['builder', tr('Мастер скидок'), tr('Считает скидку по промокоду'), ...stopped ? ['you', { doing: tr`Спрашивает: ${DOUBT}` }] as const : ['working'] as const],
    ['builder', tr('Мастер корзины'), tr('Показывает скидку в корзине и в чеке'), 'working'],
    ['builder', tr('Художник'), tr('Рисует значки и картинки'), 'working', made('painter')],
    ['builder', tr('Мастер писем'), tr('Добавляет скидку в письмо о заказе'), 'next'], ...later, ...stopped ? [['builder', tr('Мастер чеков'), tr('Печатает скидку в чеке'), 'next', full] as Person] : [],
    ['builder', tr('Юрист'), tr('Проверяет, что обещания покупателю законны'), 'idle', made('lawyer', { looks: true })],
    ['check', tr('Проверка'), CHECK, 'next'],
    ['builder', tr('Тестировщик'), tr('Пробует готовое как покупатель'), 'next', made('tester', { looks: true })],
    ['reviewer', tr('Проверяющий'), REVIEW, 'next'],
  ], { task: { ...old.task!, step: stopped ? tr('Работают двое: Мастер корзины, Художник') : tr('Работают трое: Мастер скидок, Мастер корзины, Художник') }, queued: old.queued, exclude: old.exclude, recent: old.recent })
  next.edges = restingEdges(next.members)
  for (const edge of next.edges) if (edge.from === 'lead' && next.members.some(({ id, state }) => id === edge.to && state === 'working')) Object.assign(edge, { count: 1, at: at - 7 * MINUTE })
  graph.crews[0] = waits(next)
  if (stopped) graph.attention.unshift({ text: tr`Часть «Скидки» остановилась: ${DOUBT} Остальные работают`, action: 'say', crew: old.id, task: byTitle(next.members, tr('Мастер скидок'))!.task })
  return graph
}

const byTitle = (members: GraphMember[], title: string) => members.find(member => member.title === title)
const isPart = ({ role, looks }: GraphMember) => role === 'builder' && !looks

// The lines nobody has gone along yet: from whoever is stood on, then all to the check and from it to those who look.
function restingEdges(members: GraphMember[]): GraphCrew['edges'] {
  const line = (from: string, to: string) => ({ from, to, kind: 'flow' as const, count: 0 })
  const parts = members.filter(member => isPart(member) && member.state !== 'idle'), stood = parts.flatMap(({ title }) => STANDS[title] ?? [])
  const check = members.some(({ role }) => role === 'check'), last = parts.filter(({ title }) => !stood.includes(title)).map(({ id }) => id)
  return members.slice(1).flatMap(member => {
    if (member.state === 'idle') return [line('lead', member.id)]
    if (isPart(member)) return (STANDS[member.title]?.flatMap(title => byTitle(members, title)?.id ?? []) ?? ['lead']).map(from => line(from, member.id))
    return (member.role === 'check' || !check ? last : ['check']).map(from => line(from, member.id))
  })
}

function waits(crew: GraphCrew): GraphCrew {
  const open = (member: GraphMember) => !['done', 'idle'].includes(member.state), parts = crew.members.filter(isPart).filter(open)
  for (const member of crew.members) {
    const on = member.state !== 'next' ? [] : isPart(member) ? parts.filter(({ title }) => STANDS[member.title]?.includes(title))
      : member.role === 'check' || !crew.members.some(other => other.role === 'check' && open(other)) ? parts : crew.members.filter(({ role }) => role === 'check')
    if (on.length) member.after = on.map(({ id }) => id)
    else delete member.after
  }
  return crew
}

function* sideBySide(graph: Graph): Generator<void> {
  const crew = graph.crews[0]!
  const who = (title: string) => byTitle(crew.members, title)
  const done = (...titles: string[]) => titles.forEach(title => { const member = who(title); if (member) Object.assign(member, { state: 'done', by: undefined, doing: undefined }) })
  const pass = (from: string, to: string, kind: 'flow' | 'back' = 'flow') => {
    const a = who(from), b = who(to)
    if (!a || !b) return
    const now = Date.now(), edge = crew.edges.find(other => other.from === a.id && other.to === b.id && other.kind === kind)
    Object.assign(b, { state: b.role === 'check' || b.role === 'reviewer' || b.looks ? 'checking' : 'working', by: HANDS[b.role].by, since: now, signalAt: now, task: b.task ?? `${crew.id}-${b.id}` })
    if (edge) Object.assign(edge, { at: now, count: edge.count + 1 })
    else crew.edges.push({ from: a.id, to: b.id, kind, count: 1, at: now })
  }
  const say = (state: NodeState, step: string) => { crew.state = state; Object.assign(crew.task!, { state: state === 'done' ? 'done' : 'running', step }); waits(crew) }
  for (;;) {
    yield; yield
    done(tr('Мастер скидок')); say('working', tr('Работают двое: Мастер корзины, Художник'))
    yield
    done(tr('Мастер корзины')); pass(tr('Мастер скидок'), tr('Мастер писем')); pass(tr('Мастер корзины'), tr('Мастер писем')); say('working', tr('Работают двое: Художник, Мастер писем'))
    yield
    done(tr('Художник')); say('working', tr('Шаг 4 из 4, Мастер писем'))
    yield
    done(tr('Мастер писем')); pass(tr('Художник'), tr('Проверка')); pass(tr('Мастер писем'), tr('Проверка')); say('checking', tr('Проверка'))
    yield
    done(tr('Проверка')); pass(tr('Проверка'), tr('Тестировщик')); pass(tr('Проверка'), tr('Проверяющий')); say('checking', tr('Смотрят двое: Тестировщик, Проверяющий'))
    yield; yield
    done(tr('Тестировщик'), tr('Проверяющий')); pass(tr('Тестировщик'), tr('Мастер писем'), 'back'); say('working', tr('Исправляет Мастер писем'))
    yield; yield
    done(tr('Мастер писем')); say('done', tr('Готово'))
    yield; yield
    for (const member of crew.members) if (member.state !== 'idle' && member.role !== 'lead') Object.assign(member, { state: 'next', by: undefined })
    for (const title of [tr('Мастер скидок'), tr('Мастер корзины'), tr('Художник')]) pass(tr('Ведущий'), title)
    say('working', tr('Работают трое: Мастер скидок, Мастер корзины, Художник'))
  }
}

/** The circles follow the roles that the owner makes and takes away. */
function showRoles(crew: GraphCrew, made: Settings['made']): void {
  crew.members = crew.members.filter(({ own }) => own === undefined || made.some(({ id }) => id === own))
  for (const { id, title, duty, looks, after } of made) {
    const known = crew.members.find(({ own }) => own === id)
    if (known) { Object.assign(known, { title, duty, looks }); continue }
    const member: GraphMember = { id: `role:${id}`, own: id, role: 'builder', title, duty, state: 'idle', ...(looks && { looks }) }
    const place = crew.members.findIndex(({ role }) => role === (after ? 'reviewer' : 'check'))
    crew.members.splice(place < 0 ? crew.members.findIndex(({ role }) => role === 'reviewer') : place, 0, member)
    crew.edges.push({ from: 'lead', to: member.id, kind: 'flow', count: 0 })
  }
  crew.edges = crew.edges.filter(({ from, to }) => [from, to].every(end => crew.members.some(({ id }) => id === end)))
}

// Nine services, two of them out of order, and three agents with models of their own.
function hands(at: number): Pick<Graph, 'resources' | 'spare'> {
  const agent = (id: string, name: string, more: Partial<Resource> = {}): Resource => ({ id: `agent:${id}`, key: `agent:${id}`, name, kind: 'agent', state: 'ok', short: '', ...more })
  const opus = agent('opus', 'Opus', { state: 'low', short: tr('осталось 12%'), detail: tr('На неделю: осталось 12%, обновится в воскресенье') })
  const codex = agent('codex', 'Codex')
  const copilot = agent('copilot', 'Copilot', { state: 'down', short: tr('нужен вход'), detail: tr('Нужен вход. Скажите своему агенту «войди в GitHub Copilot через opencode» и подтвердите в браузере') })
  const services: [id: string, name: string, trouble: Partial<Resource>, models: [id: string, name: string, more?: Partial<Resource>][]][] = [
    ['cloptima', 'Cloptima', {}, [['kimi-k3', 'Kimi K3'], ['glm-5.2', 'GLM 5.2']]],
    ['subq', 'SubQ', {}, [['savant', 'Savant'], ['savant-mini', 'Savant Mini', { state: 'down', short: tr('до 18:40'), detail: tr('Слишком много запросов подряд'), until: at + 40 * MINUTE }]]],
    ['shisa', 'Shisa', {}, [['shisa-v3', 'Shisa V3'], ['llama-5', 'Llama 5'], ['shisa-v3-mini', 'Shisa V3 Mini']]],
    ['modular', 'Modular', {}, [['deepseek-v4', 'DeepSeek V4'], ['gemma-4', 'Gemma 4']]],
    ['hoonify', 'Hoonify', { state: 'down', short: tr('нет денег'), detail: tr('Кончились деньги на счёте') }, [['step-4', 'Step 4']]],
    ['gpuai', 'GPU.ai', { state: 'down', short: tr('нужен ключ'), detail: tr('Ключ не подошёл') }, [['qwen-4-coder', 'Qwen 4 Coder'], ['nemotron-5', 'Nemotron 5']]],
    ['demo-east', 'Demo East', {}, [['qwen-4', 'Qwen 4']]],
    ['demo-west', 'Demo West', {}, [['minimax-m3', 'MiniMax M3']]],
    ['vldtech', 'VLDTech', {}, [['gpt-oss-240b', 'GPT OSS 240B']]],
  ]
  const models = services.flatMap(([id, service, trouble, models]) => models.map(([model, name, more]): Resource => {
    const key = `model:${id}/${model}`
    return { id: key, key, name, kind: 'model', service, state: 'ok', short: '', ...trouble, ...more }
  }))
  const chain = (...ids: string[]) => ids.map(id => `model:${id}`)
  return {
    resources: [
      opus, codex, agent('opencode', 'opencode'), copilot,
      ...services.map(([id, name, trouble]): Resource => ({ id: `provider:${id}`, key: `provider:${id}`, name, kind: 'provider', state: 'ok', short: '', ...trouble })),
    ],
    spare: { ais: [opus, copilot, codex, ...models], relays: [
      ['agent:opus', 'agent:copilot', 'agent:codex', ...chain('cloptima/kimi-k3', 'subq/savant', 'shisa/shisa-v3', 'modular/deepseek-v4', 'cloptima/glm-5.2', 'gpuai/qwen-4-coder', 'hoonify/step-4', 'demo-east/qwen-4',
        'demo-west/minimax-m3', 'shisa/llama-5', 'vldtech/gpt-oss-240b', 'modular/gemma-4', 'subq/savant-mini', 'gpuai/nemotron-5', 'shisa/shisa-v3-mini')],
      ['agent:codex', 'agent:opus', ...chain('subq/savant', 'cloptima/kimi-k3', 'modular/deepseek-v4', 'demo-west/minimax-m3', 'vldtech/gpt-oss-240b', 'shisa/shisa-v3')],
    ] },
  }
}

// One invented day of the first crew: the plan appears, the work goes from hand to hand, one return.
function* story(graph: Graph): Generator<void> {
  const crew = graph.crews[0]
  if (!crew) return
  const team = crew.members
  const pass = (from: number, to: number, kind: 'flow' | 'back' = 'flow') => {
    const [a, b] = [crew.members[from]!, crew.members[to]!]
    Object.assign(a, { state: 'done', by: undefined })
    Object.assign(b, { by: HANDS[b.role].by, state: b.role === 'reviewer' || b.role === 'check' ? 'checking' : 'working', since: Date.now(), signalAt: Date.now(), doing: b.role === 'builder' ? tr('Правит файлы') : tr('Смотрит изменения'), task: `${crew.id}-${to}` })
    crew.state = b.state
    const edge = crew.edges.find(other => other.from === a.id && other.to === b.id && other.kind === kind)
    if (edge) Object.assign(edge, { at: Date.now(), count: edge.count + 1 })
    else crew.edges.push({ from: a.id, to: b.id, kind, count: 1, at: Date.now() })
  }
  for (;;) {
    crew.members = [team[0]!, { ...rest2(crew.id) }, team.at(-1)!]
    crew.edges = [[0, 1], [1, 2]].map(([a, b]) => ({ from: crew.members[a!]!.id, to: crew.members[b!]!.id, kind: 'flow', count: 0 }))
    crew.members.forEach((member, i) => Object.assign(member, { state: i ? 'next' : 'working', by: i ? undefined : HANDS.lead.by, doing: i ? undefined : tr('Читает проект'), since: Date.now(), signalAt: Date.now() }))
    crew.state = 'working'
    Object.assign(crew.task!, { state: 'running', startedAt: Date.now() })
    yield; yield
    crew.members = team
    team.forEach((member, i) => Object.assign(member, { state: i ? 'next' : 'working', by: i ? undefined : HANDS.lead.by }))
    crew.edges = team.slice(1).map((member, i) => ({ from: team[i]!.id, to: member.id, kind: 'flow', count: 0 }))
    yield
    for (let i = 1; i < team.length; i++) { pass(i - 1, i); yield }
    pass(team.length - 1, 2, 'back')
    yield
    for (let i = 3; i < team.length; i++) { pass(i - 1, i); yield }
    Object.assign(team.at(-1)!, { state: 'done', by: undefined })
    crew.state = 'done'
    crew.task!.state = 'done'
    const link = graph.links[0]
    if (link) link.at = Date.now()
    yield; yield
  }
}
const rest2 = (id: string): GraphMember => ({ id: `builder:${id}0`, role: 'builder', title: tr('Исполнитель'), duty: tr('Делает работу по шагам'), state: 'next' })

// ---------- the live work, see docs/LIVE.md ----------

const THOUGHTS: Record<RoleId, [kind: 'thinks' | 'says' | 'does', text: string][]> = {
  lead: [['thinks', tr('Проект небольшой, хватит трёх частей: правила, экран и письма')], ['does', tr('читает README.md')], ['says', tr('Сначала посмотрю, как устроен заказ, потом разделю работу')]],
  builder: [['thinks', tr('Скидка должна считаться до доставки, меняю порядок расчёта')], ['does', tr('правит cart.ts')], ['says', tr('Проверяю, что без кода сумма осталась прежней')], ['thinks', tr('Если код уже использован, покупателю нужно сказать об этом словами')], ['does', tr('запускает проверку')]],
  reviewer: [['thinks', tr('Сверяю готовую работу с просьбой, а не только с планом')], ['does', tr('читает cart.ts')], ['says', tr('Пробую ввести неверный код и смотрю, что увидит покупатель')]],
}
const ASKED: [name: string, asked: string, doing: string, result: string][] = [
  [tr('Поиск мест'), tr('Найди, где считается сумма корзины и где её показывают'), tr('читает total.ts'), tr('Сумма считается в total.ts, показывают её корзина и чек')],
  [tr('Чтение тестов'), tr('Посмотри, что уже проверяют тесты корзины'), tr('читает cart.test.ts'), tr('Проверяют сумму и доставку, скидку никто не проверяет')],
  [tr('Правила скидок'), tr('Выпиши все правила скидок из старых заказов'), tr('читает orders.ts'), tr('Правил три: процент, сумма и бесплатная доставка')],
  [tr('Округление'), tr('Проверь, где копейки округляются дважды'), tr('читает money.ts'), tr('Дважды округляет только чек')],
  [tr('Старые коды'), tr('Узнай, остались ли коды прошлого года'), tr('читает codes.json'), tr('Не вышло: файл пустой')],
  [tr('Чек на телефоне'), tr('Посмотри, помещается ли скидка в чек на узком экране'), tr('читает receipt.css'), tr('Помещается, если имя кода короче 12 букв')],
  [tr('Цены доставки'), tr('Собери цены доставки по городам'), tr('читает delivery.ts'), tr('Цены лежат в одном месте, городов девять')],
  [tr('Разбор ошибок'), tr('Найди в журнале ошибки корзины за неделю'), tr('читает журнал'), tr('Ошибок две, обе про пустую корзину')],
  [tr('Второе мнение'), tr('Прочитай правку свежим взглядом'), tr('читает изменения'), tr('Замечаний нет')],
  [tr('Тексты'), tr('Предложи слова для неверного кода'), tr('продумывает порядок работы'), tr('Такого кода нет. Проверьте буквы и попробуйте ещё раз')],
]
// Two at work first: with a few helpers everything is calm, with ten there is every state.
const HELPS: Helper['state'][] = ['working', 'working', 'done', 'waiting', 'failed', 'done', 'working', 'lost', 'working', 'waiting']

function helpersOf(member: GraphMember, count: number, mute = false): Helper[] {
  return ASKED.slice(0, count).map(([name, asked, doing, result], i): Helper => {
    const state = mute ? 'working' : HELPS[i]!, since = member.since! + (i + 1) * 8000, over = ['done', 'failed', 'lost'].includes(state)
    if (mute) return { id: `${member.task}-h${i}`, name, state, since, mute: true, spent: { tokens: 0, partial: true } }
    return {
      id: `${member.task}-h${i}`, ...(i === 6 && { parent: `${member.task}-h0` }), name, asked, state, since, spent: { tokens: 6000 + i * 2300, ...(!over && { about: true as const }) },
      ...(over ? { ended: since + 45_000 } : { voice: { kind: state === 'waiting' ? 'waits' as const : 'does' as const, text: state === 'waiting' ? tr('ждёт ответа модели') : doing, at: member.signalAt! } }),
      ...(['done', 'failed'].includes(state) && { result }),
    }
  })
}

const isWorking = ({ state, role }: GraphMember) => role !== 'check' && (state === 'working' || state === 'checking')
const PARTS = new Map<string, string>([
  ...[[tr('скидок'), tr('Скидки')], [tr('корзины'), tr('Корзина')], [tr('писем'), tr('Письма')], [tr('расписания'), tr('Перенос записи')], [tr('погоды'), tr('Дождь и ветер')], [tr('сопоставления'), tr('Пары платежей')], [tr('отчётов'), tr('Отчёты')], [tr('скорости'), tr('Скорость')], [tr('исправлений'), tr('Исправления')], ...MORE]
    .map(([whose, what]): [string, string] => [tr`Мастер ${whose}`, what!]),
  [tr('Верстальщик'), tr('Страница')], [tr('Художник'), tr('Значок промокода')], [tr('Монтажёр'), tr('Звук')], [tr('Специалист по разбору банковских выписок'), tr('Разбор выписок')], [tr('Исполнитель'), tr('Работа')],
])
const TOOK = [3, 11, 7, 9, 14, 6] // minutes

function courseIn(crew: GraphCrew): Stop[] {
  const { task, inbox, edges } = crew, over = task!.state === 'done'
  // Whoever only waits to be called has no stop. All who look at the end share one.
  const looking = crew.members.filter(({ own, looks, state }) => own !== undefined && looks && state !== 'idle')
  const members = crew.members.filter(member => member.own === undefined || (!looking.includes(member) && member.state !== 'idle'))
  const kinds = { lead: 'plan', builder: 'build', check: 'check', reviewer: 'review' } as const, titles = { lead: tr('План'), check: tr('Проверка'), reviewer: tr('Просмотр') }
  const stateOf = ({ state }: GraphMember) => over && state === 'idle' ? 'done' : state
  // Until the lead is ready nobody knows how many parts there will be.
  const planned = members[0]!.state === 'done' || over
  const stops = members.slice(0, planned ? undefined : 1).map((member, i): Stop => ({
    n: i + 1, id: member.task && member.role !== 'check' ? member.task : { lead: 'plan', builder: member.id, check: 'check', reviewer: 'review' }[member.role],
    kind: kinds[member.role], title: member.role === 'builder' ? PARTS.get(member.title) ?? member.title : titles[member.role], state: stateOf(member),
    // The check has no work of its own: it is seen at whoever has written the code.
    member: member.role === 'check' ? members[i - 1]!.id : member.id, ...(member.role !== 'check' && { who: member.title }),
    ...(member.model && member.state !== 'next' && member.state !== 'idle' && { ais: member.pick ? ['GLM 5.2', member.model] : [member.model] }),
    ...(isWorking(member) || member.state === 'checking' ? { since: member.since } : {}), ...(stateOf(member) === 'done' && { ms: TOOK[i % TOOK.length]! * MINUTE }),
    ...(member.until && { until: member.until }), ...(member.spent && { spent: member.spent }), ...(member.result && { line: member.result }),
  }))
  if (!planned) return stops
  const parts = stops.filter(({ kind }) => kind === 'build')
  if (edges.filter(({ from, to }) => from === 'lead' && members.some(({ id }) => id === to)).length > 1) {
    for (const part of parts) part.after = parts.filter(({ who }) => STANDS[part.who!]?.includes(who!)).map(({ n }) => n)
  }
  // Its findings are dealt with inside the review: there are no more stops than before.
  const backs = edges.filter(({ kind, from }) => kind === 'back' && from === 'reviewer').reduce((sum, { count }) => sum + count, 0)
  const review = stops.find(({ kind }) => kind === 'review'), looks = looking.find(isWorking)
  if (review && looks && review.state !== 'checking') Object.assign(review, { state: looks.state, member: looks.id, who: looks.title, since: looks.since, ms: undefined })
  const mends = members.find(({ role, state }) => role === 'builder' && state === 'working')
  if (review && backs) review.round = backs + 1
  if (review?.state === 'done' && mends) {
    Object.assign(stops.find(({ member, kind }) => member === mends.id && kind === 'build')!, { state: 'done', ms: 5 * MINUTE, since: undefined })
    Object.assign(review, { state: 'working', fixing: true, member: mends.id, who: mends.title, since: mends.since, ms: undefined })
  }
  // A copy of its own is what makes a task wait for the word of the owner.
  const waits = inbox.some(({ id }) => id === task!.id)
  if (waits || crew.id === 'shop') stops.push({ n: stops.length + 1, id: 'accept', kind: 'accept', title: tr('Приёмка'), state: waits ? 'you' : over ? 'done' : 'next' })
  return stops
}

const TOLD: Record<string, string> = { lead: tr('План и правила'), builder: tr('Работа готова'), check: tr('Проверка прошла'), reviewer: tr('2 замечания') }
const WHOLE: Record<string, string> = {
  lead: tr('Скидка считается до доставки, сумма округляется до рубля. Правила лежат в discounts.ts'), builder: tr('Скидка видна в корзине и в чеке. Правила лежат в discounts.ts'),
  check: tr('Прошли все 48 тестов'), reviewer: tr('Неверный код очищает поле без объяснения. Скидка не видна на узком экране'),
}

/** Fills in what only the page is told. It all follows from the states of the circles, so it is called anew when they change. */
export function enliven(graph: Graph, helpers = 2): Graph {
  // What is already said and spent stays: numbers never go back.
  for (const crew of graph.crews) {
    if (!crew.task) continue
    crew.members.forEach((member, i) => {
      const works = isWorking(member), busy = works || member.state === 'waiting', began = busy || ['done', 'you', 'failed'].includes(member.state)
      const mute = crew.id === 'api', same = member.helpers?.[0]?.id.startsWith(`${member.task}-`) || (works && member.voice)
      const called = !works ? [] : same ? member.helpers ?? [] : helpersOf(member, mute ? 1 : crew.id === 'shop' ? helpers : 0, mute)
      const [kind, text] = THOUGHTS[member.role as RoleId]?.[0] ?? []
      Object.assign(member, {
        voice: works ? member.voice ?? { kind, text, at: member.signalAt } : undefined, skills: crew.id === 'shop' && member.role === 'builder' ? [tr('Таблицы')] : undefined,
        spent: began && member.role !== 'check' ? { tokens: member.spent?.tokens ?? 21_000 + (i * 37_000) % 160_000 + called.reduce((sum, { spent }) => sum + spent!.tokens, 0), ...(busy && { about: true }), ...(mute && { partial: true }) } : undefined,
        helpers: called.length ? called : undefined, helped: called.length || undefined,
      })
    })
    const stops = courseIn(crew), spent = crew.members.flatMap(({ spent }) => spent ?? [])
    const at = stops.find(({ state }) => ['working', 'checking', 'waiting', 'you', 'failed'].includes(state))?.n
    const now = stops.filter(({ state }) => ['working', 'checking', 'waiting', 'you', 'failed'].includes(state)).map(({ n }) => n)
    crew.task.course = { stops, ...(at && { at }), ...(now.length > 1 && { now }), ...(stops.length === 1 && { open: true as const }) }
    crew.task.spent = { tokens: spent.reduce((sum, { tokens }) => sum + tokens, 0), ...(spent.some(({ about }) => about) && { about: true }), ...(spent.some(({ partial }) => partial) && { partial: true }) }
    for (const edge of crew.edges) {
      const role = crew.members.find(({ id }) => id === edge.from)?.role ?? ''
      if (edge.at === undefined) delete edge.last
      else edge.last = edge.kind === 'back' && role === 'check' ? { at: edge.at, text: tr('Проверка не прошла'), whole: tr('Не прошли 2 теста из 131') } : { at: edge.at, text: TOLD[role]!, whole: WHOLE[role] }
    }
  }
  return graph
}

const QUEUED = [tr('Проверить оплату по частям'), tr('Собрать отзывы покупателей на одной странице')] as const

const GROUPS: Record<BoardGroup, number> = { owner: 0, work: 1, queue: 2, done: 3 }

/** The rows of "All tasks" for the invented world, as the real service builds them from its store. */
/** Sessions that the owner has started himself. */
function demoOutside(now = Date.now()): Outside[] {
  return [
    { id: 'a', source: 'OpenCode', parent: null, project: 'checkout', title: tr('Проверить расчёт скидок в корзине'), agent: 'build', model: 'demo-east/coding-agent-heavy', state: 'busy', updated: now, tool: 'subagent', status: 'running' },
    { id: 'b', parent: 'a', project: 'checkout', title: tr('Найти тесты для промокодов'), agent: 'general', model: 'demo-east/glm-5.3-flash', state: 'busy', updated: now, tool: 'grep', status: 'running' },
    { id: 'c', parent: 'a', project: 'checkout', title: tr('Проверить округление суммы'), agent: 'explore', model: 'demo-east/dev/Qwen3.8-Flash-Next', state: 'idle', updated: now - 78000, tool: 'read', status: 'completed' },
    { id: 'e', source: 'Codex', parent: null, project: 'api', title: tr('Проверить миграцию схемы заказов'), agent: '', model: 'GPT', state: 'busy', updated: now, tool: 'commandExecution' },
    { id: 'f', source: 'Claude Code', parent: null, project: 'mobile', title: tr('Собрать экран доставки'), agent: '', model: 'Sonnet', state: 'idle', updated: now - 240000, tool: 'Edit' },
    { id: 'd', source: 'OpenCode', parent: null, project: 'catalog', title: tr('Обновить индекс товаров'), agent: 'build', model: 'demo-east/dev-default', state: 'failed', updated: now - 500000, tool: 'shell', status: 'error' },
  ]
}

export function demoBoard(graph: Graph): BoardRow[] {
  const rows = new Map<string, BoardRow>()
  const activeStates = ['working', 'checking', 'waiting', 'you']
  for (const crew of graph.crews) {
    const put = (row: BoardRow) => rows.set(row.id, row)
    for (const item of crew.inbox) {
      put({
        id: item.id, title: item.title, crew: crew.id, crewName: crew.name,
        who: '', doing: item.asks === 'start' ? tr('Ждёт вашего слова') : item.asks === 'answer' ? tr('Ждёт вашего ответа') : tr('Готово'),
        step: '', tokens: '', fromOwner: item.asks === 'start' ? tr('Решить, брать ли') : item.asks === 'answer' ? tr('Ответить') : tr('Принять'),
        group: 'owner', at: item.at,
      })
    }
    const task = crew.task
    if (task && !rows.has(task.id)) {
      const member = crew.members.find(({ state }) => activeStates.includes(state))
      const course = task.course, stops = course?.stops ?? []
      const group: BoardGroup = task.state === 'running' || task.state === 'waiting' ? 'work' : task.state === 'queued' ? 'queue' : 'done'
      const step = course?.open || !stops.length ? '' : task.state === 'done' ? tr`${stops.length} из ${stops.length}` : course?.at ? tr`${course.at} из ${stops.length}` : ''
      put({
        id: task.id, title: task.title, crew: crew.id, crewName: crew.name,
        who: member ? [member.title, member.model].filter(Boolean).join(', ') : '',
        doing: member?.doing ?? member?.result ?? task.note ?? task.step ?? '',
        step, tokens: task.spent?.tokens ? tokensLine(task.spent) : '',
        fromOwner: '', group, at: task.startedAt,
      })
    }
    for (const item of crew.recent) {
      if (rows.has(item.id)) continue
      put({
        id: item.id, title: item.title, crew: crew.id, crewName: crew.name, who: '', doing: item.note ?? '',
        step: '', tokens: '', fromOwner: '', group: 'done', at: item.at,
      })
    }
  }
  const shop = graph.crews.find(({ id }) => id === 'shop')
  if (shop?.queued) QUEUED.slice(0, Math.min(shop.queued, QUEUED.length)).forEach((title, i) => {
    rows.set(title, {
      id: title, title, crew: shop.id, crewName: shop.name, who: '', doing: tr('в очереди'), step: '', tokens: '', fromOwner: '',
      group: 'queue', at: graph.at - (i + 1) * MINUTE,
    })
  })
  return [...rows.values()].sort((a, b) => GROUPS[a.group] - GROUPS[b.group] || b.at - a.at).slice(0, 200)
}

/** The next words of everybody who works, as `event: live` brings them. */
export function speak(graph: Graph, turn: number, at = Date.now()): LiveNode[] {
  return graph.crews.flatMap(crew => crew.members.filter(member => isWorking(member) && member.voice).flatMap((member): LiveNode[] => {
    const lines = THOUGHTS[member.role as RoleId], [kind, text] = lines[turn % lines.length]!
    member.signalAt = at
    member.voice = { kind, text, at }
    member.spent = { ...member.spent!, tokens: member.spent!.tokens + 1000 }
    const talking = member.helpers?.filter(({ state, mute }) => state === 'working' && !mute) ?? [], helper = talking[turn % (talking.length || 1)]
    if (helper) Object.assign(helper, { voice: { kind: turn % 2 ? 'does' : 'thinks', text: turn % 2 ? tr('читает проект') : tr('Здесь сумма считается второй раз'), at }, spent: { ...helper.spent!, tokens: helper.spent!.tokens + 300 } })
    return [{ step: member.task!, voice: member.voice, spent: member.spent }, ...helper ? [{ step: member.task!, helper }] : []]
  }))
}

const partyOf = ({ id, title }: GraphMember) => ({ id, name: title })
const WHO_YOU = { name: tr('Вы') }

/** What has been said in the task of a crew, oldest first. */
export function demoTalk(crew: GraphCrew): TalkRow[] {
  const { task, members, edges } = crew
  if (!task) return []
  const rows: Omit<TalkRow, 'key'>[] = [{ at: task.startedAt, who: WHO_YOU, kind: 'owner', text: task.title }]
  members.forEach((member, i) => {
    const role = member.role
    if (role === 'check' || ['idle', 'next'].includes(member.state)) return
    const at = task.startedAt + (i * 4 + 1) * MINUTE, who = partyOf(member), step = member.task
    for (const [j, [kind, text]] of THOUGHTS[role].slice(0, 3).entries()) rows.push({ at: at + j * 40_000, step, who, kind, text })
    if (member.state === 'you' && member.doing) rows.push({ at: at + 3 * MINUTE, step, who, kind: 'says', text: member.doing })
    for (const { id, name, asked, result, since, ended } of member.helpers ?? []) {
      if (asked) rows.push({ at: since, step, who, to: { id: member.id, helper: id, name }, kind: 'asks', text: asked })
      if (result) rows.push({ at: ended!, step, who: { id: member.id, helper: id, name }, to: who, kind: 'answers', text: result })
    }
  })
  return rows.map((row, i): TalkRow => ({ key: `t${i + 1}`, ...row })).concat(edges.flatMap(edge => passRow(crew, edge) ?? [])).sort((a, b) => a.at - b.at)
}

function passRow({ members }: GraphCrew, { from, to, kind, last }: GraphCrew['edges'][number]): TalkRow | undefined {
  const [a, b] = [from, to].map(id => members.find(member => member.id === id))
  return a && b && last && { key: `p:${from}:${to}:${last.at}`, at: last.at, step: b.task, who: partyOf(a), to: partyOf(b), kind: kind === 'back' ? 'back' : 'pass', text: last.text, whole: last.whole }
}

// ---------- what crews say to each other ----------

const WORDS: [from: string, to: string, kind: CrewNews['kind'], text: string, mark?: TalkRow['mark']][] = [
  ['shop', 'bot', 'tells', tr('Поле total в заказе теперь называется sum. Старое имя уберём сегодня, в чеке записи оно тоже встречается')],
  ['bot', 'shop', 'asks', tr('Промокод из бота считать до скидки на распродаже или после?')],
  ['shop', 'bot', 'answers', tr('После. Правило лежит в discount.ts')],
  ['api', 'site', 'tells', tr('Вход теперь отдаёт не id, а uuid. Страницам с профилем нужно новое поле')],
  ['shop', 'bot', 'facts', tr('Принята работа «Починить оплату с телефона». Изменились src/pay.ts, src/order.ts и ещё 3')],
  ['site', 'api', 'asks', tr('Можно ли получать работы портфолио одним запросом?'), 'waits'],
  ['bot', 'shop', 'tells', tr('Время в уведомлениях перевели на пояс клиента'), 'held'],
]
const AS = { tells: 'pass', asks: 'asks', answers: 'answers', facts: 'pass' } as const
const shorter = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit - 1)}…` : text

const TWIN_A = tr('Склад'), TWIN_B = tr('Доставка')
const TWIN_WORDS: [from: string, to: string, text: string][] = [
  ['twin-b1', 'twin-a1', tr('Счёт из склада отправлен, ждём оплату')],
  ['twin-b2', 'twin-a1', tr('Оплата из доставки прошла, подтвердите')],
  ['twin-a1', 'twin-b1', tr('Прайс на складе готов, цены пересчитаны')],
  ['twin-a1', 'twin-b2', tr('Перевожу товары по новому прайсу')],
]

/** One crew with two linked crews of the same name: a word between them must open the pair of their own ids. */
export function twins(graph: Graph): void {
  const at = Date.now()
  const pairs: [id: string, name: string, title: string][] = [
    ['twin-a1', TWIN_A, tr('Пересчитать цены на складе')],
    ['twin-b1', TWIN_B, tr('Отправить счёт')],
    ['twin-b2', TWIN_B, tr('Принять оплату')],
  ]
  for (const [id, name, title] of pairs) {
    const made = crewNow(id, name)
    made.task = job(title, 'running', tr('Работает'))
    graph.crews.push(made)
  }
  for (const [a, b] of [['twin-a1', 'twin-b1'], ['twin-a1', 'twin-b2']] as const) {
    graph.links.push({ id: `t-${a}-${b}`, from: a, to: b, at: at - 30 * MINUTE }, { id: `t-${b}-${a}`, from: b, to: a, at: at - 30 * MINUTE })
  }
}

/** `next`: somebody says one thing more, and it lies on the link at once. `between`: what the panel of a link shows, oldest first. */
export function demoWords(graph: Graph): { next(at?: number): { crews: string[], row: TalkRow } | undefined, between(link: string): TalkRow[] } {
  const said: { from: string, to: string, row: TalkRow }[] = []
  const twin = graph.crews.some(({ id }) => id === 'twin-a1')
  const next = (at = Date.now()) => {
    const all = (twin
      ? TWIN_WORDS.map(([from, to, text]): typeof WORDS[number] => [from, to, 'tells', text])
      : WORDS).filter(([from, to]) => graph.links.some(link => link.from === from && link.to === to && !link.quiet))
    if (!all.length) return undefined
    const id = said.length + 1, [from, to, kind, whole, mark] = all[said.length % all.length]!, name = (id: string): Party => ({ id, name: graph.crews.find(crew => crew.id === id)?.name ?? id })
    const text = shorter(whole, 160), row: TalkRow = { key: `n${id}`, at, who: name(from), to: name(to), kind: AS[kind], text, ...(text !== whole && { whole }), ...(mark && { mark }) }
    said.push({ from, to, row })
    graph.links.find(link => link.from === from && link.to === to)!.last = { id, at, kind, text: shorter(whole, 28), whole }
    return { crews: [from, to], row }
  }
  return {
    next,
    between(id) {
      const link = graph.links.find(link => link.id === id)
      return said.filter(({ from, to }) => link && [link.from, link.to].includes(from) && [link.from, link.to].includes(to)).map(({ row }) => row)
    },
  }
}

/** The skills of an invented owner. */
export function demoSkills(): (method: string, kind: string, id: string, body: { role?: string, skills?: string[], mark?: SkillMark | null }) => object {
  const all: Omit<CrewSkills['items'][number], 'on' | 'roles' | 'why'>[] = [
    { id: 'tables', name: tr('Таблицы'), about: tr('Собирает и проверяет таблицы Excel'), tokens: 1800, mark: 'plain' },
    { id: 'voice', name: tr('Голос магазина'), about: tr('Как писать покупателям: коротко, на «вы», без восклицаний'), tokens: 900 },
    { id: 'pages', name: tr('Красивые страницы'), about: tr('Правила отступов, цветов и шрифтов'), tokens: 6200 },
    { id: 'release', name: tr('Выкладка на работе'), about: tr('Как выкладывать сервисы компании'), tokens: 2400, mark: 'work' },
    { id: 'baton', name: 'baton', about: tr('Управляет командами агентов'), tokens: 5400, mark: 'own' },
    { id: 'cart-rules', name: tr('Правила корзины'), about: tr('Лежит в самом проекте'), tokens: 700, project: true },
  ]
  const given = new Map<string, string[]>() // "crew" or "crew/role"
  const why = ({ mark }: typeof all[number]) => mark === 'work' ? tr('Рабочее: в личный проект не даём') : mark === 'own' ? tr('Личное: только для вас') : undefined
  const has = (key: string, id: string) => (given.get(key) ?? (key === 'shop' ? ['tables'] : [])).includes(id)
  const view = (crew: string): CrewSkills => ({ unread: [], items: all.map(item => ({
    ...item, on: item.project ?? has(crew, item.id), roles: [...given.keys()].filter(key => key.startsWith(`${crew}/`) && has(key, item.id)).map(key => key.slice(crew.length + 1)), ...(why(item) && { why: why(item) }),
  })) })
  return (method, kind, id, { role, skills = [], mark }) => {
    if (method === 'GET') return view(id)
    const known = (id: string) => { const item = all.find(item => item.id === id); if (!item) throw new Error(tr`Нет умения ${id}`); return item }
    if (kind === 'skills') {
      const item = known(id)
      if (id === 'baton') throw new Error(tr('Это умение всегда только для вас'))
      if (mark) item.mark = mark
      else delete item.mark
      return { ok: true }
    }
    const closed = skills.map(known).find(item => why(item) ?? (!item.mark && !item.project))
    if (closed) throw new Error(`${closed.name}: ${why(closed) ?? tr('сначала отметьте, обычное оно или рабочее')}`)
    given.set(role ? `${id}/${role}` : id, skills)
    return view(id)
  }
}

/** What the crews know: rules, materials and past tasks. The shop has all of it, the others have nothing yet. */
export function demoKnows(graph: Graph) {
  // A missing file and a file outside the project, as the real service finds them on disk.
  const missing = (where: string) => where.trim() === '~/shop/src/cart/old-total.ts'
  const forbidden = (where: string) => where.trim().startsWith('/Users/admin/') ? tr('Файл лежит вне папки проекта') : undefined
  const fixed = (item: { name: string, where: string, when?: string }): KnowledgeItem => ({
    name: item.name, where: item.where, ...(item.when && { when: item.when }),
    ...(missing(item.where) && { missing: true as const }), ...(forbidden(item.where) && { forbidden: forbidden(item.where) }),
  })
  const state = new Map<string, KnowsAnswer>()
  if (graph.crews.some(({ id }) => id === 'shop')) state.set('shop', {
    rules: [tr('Папку legacy не трогать'), tr('Цены показывать в рублях без копеек')],
    knowledge: [
      { name: tr('Правила корзины'), where: '~/shop/src/cart/discount.ts', when: tr('Перед правкой скидок') },
      { name: tr('Описание заказа'), where: '/Users/me/shop/docs/order.md', when: tr('Когда меняешь состав заказа') },
      { name: tr('Документация магазина'), where: '~/shop/docs/' },
      { name: tr('Старый расчёт суммы'), where: '~/shop/src/cart/old-total.ts' },
      { name: tr('Заметки отдела продаж'), where: '/Users/admin/notes/sales.md' },
      { name: tr('Сайт магазина'), where: 'https://shop.example.com', when: tr('Когда нужны тексты и цены') },
    ],
    deeds: [
      { id: 'r1', title: tr('Починить оплату с телефона'), outcome: tr('принято, вчера'), at: graph.at - 180 * MINUTE },
      { id: 'r2', title: tr('Обновить фото товаров'), outcome: tr('отклонено, 20 декабря'), at: graph.at - 1600 * MINUTE },
      { id: 'r3', title: tr('Добавить скидку в письмо о заказе'), outcome: tr('остановлено, 3 дня назад'), at: graph.at - 4300 * MINUTE },
    ],
  })
  const copy = (answer: KnowsAnswer): KnowsAnswer => JSON.parse(JSON.stringify(answer))
  const of = (crew: string): KnowsAnswer => state.get(crew) ?? { rules: [], knowledge: [], deeds: [] }
  const view = (crew: string): KnowsAnswer => {
    const answer = copy(of(crew))
    return { ...answer, knowledge: answer.knowledge.map(fixed), deeds: answer.deeds.map(deed => ({ ...deed, ...(deed.hidden && { hidden: true }) })) }
  }
  return {
    read: (crew: string): KnowsAnswer => view(crew),
    change(crew: string, body: { rules?: unknown, knowledge?: unknown }): KnowsAnswer {
      const answer = of(crew)
      if ('rules' in body) {
        const rules = body.rules === null ? [] : body.rules
        if (!Array.isArray(rules) || rules.some(rule => typeof rule !== 'string')) throw new Error(tr('Правила должны быть списком строк'))
        if (rules.length > 20) throw new Error(tr('Правил у команды может быть не больше 20'))
        const trimmed = (rules as string[]).map(rule => rule.trim())
        for (const rule of trimmed) {
          if (!rule) throw new Error(tr('Правило не может быть пустым'))
          if (rule.length > 300) throw new Error(tr('Правило длиннее 300 знаков'))
        }
        answer.rules = trimmed
      }
      if ('knowledge' in body) {
        const list = body.knowledge === null ? [] : body.knowledge
        if (!Array.isArray(list)) throw new Error(tr('Материалы должны быть списком'))
        if (list.length > 20) throw new Error(tr('Материалов у команды может быть не больше 20'))
        const items: { name: string, where: string, when?: string }[] = []
        for (const item of list) {
          if (!item || typeof item.name !== 'string' || !item.name.trim()) throw new Error(tr('У материала должно быть название'))
          if (typeof item.where !== 'string' || !item.where.trim()) throw new Error(tr('Где лежит: нужен путь от корня, ~/… или ссылка http/https'))
          const [name, where] = [item.name.trim(), item.where.trim()]
          if (!/^(https?:\/\/\S+|\/|~\/)/.test(where)) throw new Error(tr('Где лежит: нужен путь от корня, ~/… или ссылка http/https'))
          const when = typeof item.when === 'string' ? item.when.trim() : ''
          items.push({ name, where, ...(when && { when }) })
        }
        answer.knowledge = items.map(fixed)
      }
      state.set(crew, answer)
      return view(crew)
    },
    forget(task: string, body: { on?: unknown }): { ok: true } {
      for (const answer of state.values()) {
        const deed = answer.deeds.find(({ id }) => id === task)
        if (!deed) continue
        if (body.on) deed.hidden = true
        else delete deed.hidden
        return { ok: true }
      }
      throw new Error(tr('Прошлая задача не найдена'))
    },
  }
}

/** Settings that live as long as the page does. Without `change` they are only read; `adds`: it is a new role, and its key is in the answer. */
export function demoSettings(graph: Graph): (crew?: string, change?: object, adds?: true) => Settings & { role?: string } {
  const config: Config = {
    port: 4141, defaultChain: 'best', defaultTeam: 'default', maxParallel: 3, maxLegs: 40, idleMinutes: 15, keepDays: 30,
    providers: { cloptima: { type: 'openai', name: 'Cloptima', baseUrl: 'http://127.0.0.1:9/v1', models: Object.fromEntries(['glm-5.2', 'kimi-k3', 'flash', 'nova'].map(id => [id, { id }])) } }, chains: { best: ['cloptima/glm-5.2'] }, projects: {}, sources: {}, groups: {}, exclude: ['agent:sonnet'], teams: { default: ['opus', 'codex', 'kimi'] },
    agents: {
      opus: { type: 'claude', name: 'Opus', model: 'opus' }, codex: { type: 'codex', name: 'Codex', model: 'gpt-6-sol' }, kimi: { type: 'opencode', name: 'Kimi', model: 'cloptima/kimi-k3' },
      sonnet: { type: 'claude', name: 'Sonnet', model: 'sonnet' }, qwen: { type: 'opencode', name: 'Qwen', model: 'baton/best' },
    },
    roles: { reviewer: { agents: ['codex', 'opus'] } }, limits: { fixes: 3, choice: 'wise' },
    crews: Object.fromEntries(graph.crews.map(({ id, name, duty, members }) => {
      const roles = Object.fromEntries(members.flatMap(({ own, title, duty, looks }) => own === undefined ? [] : [[own, { title, duty, ...(looks && { looks }), ...(own === 'tester' && { after: true as const }) }]]))
      return [id, { name, duty, project: join(import.meta.dirname, '..'), check: 'npm test', ...(Object.keys(roles).length && { roles }) }]
    })),
  }
  const shown = (id: string) => {
    const settings = settingsOf(config, id), crew = graph.crews.find(crew => crew.id === id)
    if (crew) showRoles(crew, settings.made)
    return settings
  }
  return (crew, change, adds) => {
    if (adds) return { role: addRole(config, config, crew!, change!), ...shown(crew!) }
    if (change) crew === undefined ? setCommon(config, config, change) : setCrew(config, config, crew, change, change)
    return change && crew !== undefined ? shown(crew) : settingsOf(config, crew)
  }
}

/** Who would work now. The marks are invented. */
export function demoAis({ own, common, usual, roles }: Settings): Ais {
  const { choice, freeFirst, money } = { ...usual, ...common, ...own }
  const offers: Ais['offers'] = [
    { ai: 'codex', name: 'Codex', code: 78, general: 71, plan: true, context: 272_000, now: '' },
    { ai: 'opus', name: 'Opus', code: 77, general: 70, plan: true, context: 1_000_000, images: true, now: tr('через 2 ч') },
    { ai: 'cloptima/glm-5.2', name: 'GLM 5.2 (Cloptima)', code: 66, general: 58, usd: 0.31, context: 200_000, now: '' },
    { ai: 'cloptima/kimi-k3', name: 'Kimi K3 (Cloptima)', code: 61, general: 57, usd: 0.44, about: true, context: 256_000, images: true, now: '' },
    { ai: 'cloptima/flash', name: 'Flash (Cloptima)', code: 48, general: 44, usd: 0.03, context: 1_000_000, now: '' },
    { ai: 'cloptima/nova', name: 'Nova (Cloptima)', usd: 0.2, context: 128_000, now: '' },
    { ai: 'open/pebble', name: 'Pebble (Open)', code: 40, usd: 0, context: 256_000, now: '' },
    { ai: 'open/brook', name: 'Brook (Open)', usd: 0, trains: true, context: 1_000_000, now: '' },
  ]
  const line = (role: RoleId, ai: string, why: string, level?: 'easy' | 'normal' | 'hard'): Ais['who'][number] => {
    const pinned = roles[role].own.agents ?? roles[role].common.agents
    const id = pinned?.[0] ?? (choice === 'off' ? 'opus' : ai), { name, code, usd, about, plan } = offers.find(offer => offer.ai === id) ?? { name: id }
    return { role, level, ai: id, name, code, usd, about, plan, why: pinned ? tr('Стоит в очереди, которая задана для этой роли') : choice === 'off' ? tr('Первый свободный в общей очереди') : why }
  }
  const free = tr('Сначала бесплатные: выбран по оценке за код')
  return {
    choice, money, ...(freeFirst && { freeFirst }), ratedAt: Date.now(), source: tr('Artificial Analysis, через OpenRouter'), offers,
    looks: { lead: LOOKER, builder: LOOKER, reviewer: LOOKER },
    who: [
      line('lead', 'codex', tr('От плана зависит всё остальное, поэтому из сильных')),
      freeFirst ? line('builder', 'open/pebble', free, 'easy') : line('builder', choice === 'best' ? 'cloptima/glm-5.2' : 'cloptima/flash', tr('Часть простая: самый дешёвый из тех, кто справится'), 'easy'),
      freeFirst ? line('builder', 'open/pebble', free, 'normal') : line('builder', choice === 'best' ? 'codex' : 'cloptima/glm-5.2', tr('Часть обычная: недорогой и достаточно сильный'), 'normal'),
      line('builder', 'codex', tr('Часть сложная: из самых сильных'), 'hard'),
      line('reviewer', 'codex', tr('Смотрит свежим взглядом: код писал другой ИИ')),
    ],
  }
}
export const PLANS: PlanModels[] = [
  { agent: 'opus', name: 'Opus', own: 'opus', on: [], models: [{ id: 'claude-sonnet-5', code: 71 }, { id: 'claude-haiku-5', code: 55 }] },
  { agent: 'codex', name: 'Codex', own: 'gpt-6-sol', on: ['gpt-6-luna'], models: [{ id: 'gpt-6-luna', code: 69 }] },
]

const LOOKER = { name: 'Flash (Cloptima)', usd: 0.006, why: tr('Только смотрит, поэтому недорогой') }

/** Where the tasks of the first crews come from. Nothing is really done: only what the page asks for and what it gets. */
export function demoSources(graph: Graph, jira = false): (method: string, id?: string, action?: string, body?: any) => object {
  const at = Date.now(), ago = (minutes: number) => at - minutes * MINUTE
  const known = new Map<string, { config: SourceConfig, log: SourceCheck[], today: number, note?: string }>()
  const put = (id: string, config: Omit<SourceConfig, 'type'> & { type?: SourceConfig['type'] }, log: SourceCheck[] = [], more = {}) => {
    if (graph.crews.some(crew => crew.id === config.crew)) known.set(id, { config: { type: 'schedule', ...config }, log, today: log.filter(({ task }) => task).length, ...more })
  }
  put('deps', { name: tr('Зависимости'), crew: 'shop', when: { at: ['09:00'], days: [1, 2, 3, 4, 5] }, task: tr('Проверь, не устарели ли зависимости') }, [
    { at: ago(60), found: 1, task: { id: 'r1', title: tr('Проверь, не устарели ли зависимости') } }, { at: ago(1500), found: 1, why: tr('прошлая ждёт вас'), times: 3 }, { at: ago(2900), found: 1, why: tr('берегу лимит подписки') },
  ])
  put('links', { name: tr('Битые ссылки'), crew: 'shop', enabled: false, when: { every: 180, from: '09:00', to: '18:00' }, task: tr('Найди ссылки, которые никуда не ведут') })
  put('reviews', { name: tr('Отзывы'), crew: 'site', when: { every: 20 }, task: tr('Перенеси новые отзывы на страницу'), perDay: 5 }, [{ at: ago(8), found: 0, why: tr('Папка не в git. Попросите агента завести git') }], { note: tr('Папка не в git. Попросите агента завести git') })
  put('backup', { name: tr('Порядок в заметках'), crew: 'crm', when: { at: ['21:30'] }, task: tr('Разбери заметки') }, [{ at: ago(700), found: 1, task: { id: tr('job-Выгрузка клиентов в таблицу'), title: tr('Выгрузка клиентов в таблицу') } }], { holds: true })
  if (jira) put('jira', { type: 'jira', name: tr('Jira магазина'), crew: 'shop', when: { every: 20, from: '09:00', to: '19:00', days: [1, 2, 3, 4, 5] }, tracker: 'jira', assignee: 'i.petrov', project: 'DEMO', label: 'baton' }, [
    { at: ago(6), found: 2, why: tr('прошлая ждёт вас'), times: 2 }, { at: ago(46), found: 2, task: { id: 't12', title: 'DEMO-12' } }, { at: ago(66), found: 0, why: tr('нового нет'), times: 9 },
  ], { holds: true })
  if (jira) put('mail', { type: 'watch', name: tr('Почта поддержки'), crew: 'shop', who: 'reviewer', start: 'now', when: { every: 60, from: '09:00', to: '19:00' }, task: tr('Смотри почту поддержки: нужны письма, где у покупателя что-то сломалось') }, [
    { at: ago(16), found: 0, why: tr('нового нет'), times: 4, cost: { usd: 0.02 } }, { at: ago(310), found: 1, task: { id: 'r1', title: tr('Находка 3') }, cost: { usd: 0.006 } },
  ])
  const seeks = ({ type, task, assignee, project, label }: SourceConfig) => type !== 'jira' ? task! : tr`Открытые задачи ${assignee ? tr`на @${assignee}` : tr('на мне')}, проект ${project}${label ? tr`, с меткой ${label}` : ''}`
  const brief = (id: string): GraphSource => {
    const { config, log, today, note, ...rest } = known.get(id)!, { type, name, crew, enabled, when, perDay = 3 } = config, on = enabled !== false, next = on ? nextAt(when, Date.now()) : undefined
    const words = !on ? tr('на паузе') : note ? tr('не получилось') : 'holds' in rest ? tr('прошлая ждёт вас') : next === undefined ? tr('только кнопкой') : tr`${new Date(next).toDateString() === new Date().toDateString() ? '' : tr('завтра ')}в ${new Date(next).toTimeString().slice(0, 5)}`
    return { id, crew, type, who: config.who ?? 'lead', name, seeks: seeks(config), how: whenWords(when), state: !on ? 'off' : note ? 'error' : 'on', words, today, perDay, ...(log.length && { lastAt: log[0]!.at, ...(!note && { found: log[0]!.found }) }), ...(next !== undefined && { nextAt: next }), ...(on && note && { note }) }
  }
  const view = (id: string): SourceView => {
    const { config, log, ...rest } = known.get(id)!
    if (config.type === 'jira') {
      const held = graph.crews.some(({ inbox }) => inbox.some(({ id }) => id === 't12'))
      return { ...brief(id), config, log, range: SOURCE_RANGE, money: 2, after: config.after ?? 'branch', ...(held && { holds: { id: 't12', title: 'DEMO-12', why: tr('Прошлая ждёт вас'), asks: 'start' as const } }) }
    }
    return { ...brief(id), config, log, range: SOURCE_RANGE, money: 2, after: config.after ?? 'folder', ...(config.type === 'watch' && { looks: { perDay: timesADay(config.when, Date.now()), by: LOOKER } }), ...('holds' in rest && { holds: { id: tr('job-Выгрузка клиентов в таблицу'), title: tr('Выгрузка клиентов в таблицу'), why: tr('Прошлая ждёт вас'), accept: true as const } }) }
  }
  const draw = () => { graph.sources = [...known.keys()].map(brief) }
  draw()
  return (method, id = '', action, body = {}) => {
    if (method === 'DELETE') return known.delete(id), draw(), {}
    if (method === 'POST' && !action) {
      const project = body.project?.toUpperCase()
      put(id = `s${known.size}`, { ...body, ...(project && { project }), name: body.name ?? (body.type === 'jira' ? ['Jira', body.assignee && `@${body.assignee}`, project].filter(Boolean).join(' ') : body.task.slice(0, 40)) })
      return draw(), { source: view(id), message: tr('Дело поручено') }
    }
    const item = known.get(id)!
    if (method === 'PATCH') {
      item.config = JSON.parse(JSON.stringify({ ...item.config, ...body }))
    }
    if (action === 'check' && body.ticket) return { source: view(id), message: tr`Нашёл ${body.ticket}`, check: { at: Date.now(), found: 1, task: { id: 't12', title: body.ticket, asks: 'start' } } }
    if (action === 'check') {
      item.log.unshift({ at: Date.now(), found: 1, why: tr('команда занята') })
      return draw(), { source: view(id), message: tr('Команда занята') }
    }
    return draw(), { source: view(id) }
  }
}

/** A ticket that nobody has taken yet. It is put into the graph; the answer is what the page asks for to show it. */
export function demoTicket(graph: Graph, ticket: Partial<TicketText> = {}): Pick<Task, 'id' | 'asks' | 'ticket' | 'source' | 'createdAt' | 'note'> {
  const at = Date.now() - 46 * MINUTE, crew = graph.crews[0]!
  const text = tr('Покупатели просят повторить прошлый заказ одной кнопкой: сейчас нужно снова искать каждую кружку.\n\nКнопка нужна в списке заказов. Если товара больше нет, о нём надо сказать, а остальное положить в корзину.\n\nПоследние комментарии:\n\n- Старые заказы, где цена была другой, повторяем по новой цене.\n\nВложений: 1')
  const full: TicketText = { key: 'DEMO-12', url: 'https://jira.example.com/browse/DEMO-12', title: tr('Кнопка «Повторить заказ»'), text, version: '1', ...ticket }
  const title = `${full.key} ${full.title}`
  crew.inbox.unshift({ id: 't12', title, state: 'stopped', at, asks: 'start', key: full.key })
  graph.attention.unshift({ text: tr`Взять в работу: ${full.key}`, action: 'take', crew: crew.id, task: 't12' })
  return { id: 't12', asks: 'start', ticket: full, source: 'jira', createdAt: at, note: tr('ждёт, когда вы разрешите начать') }
}

/** Nothing is connected at first, but opencode knows an address. */
export function demoTrackers(connected = false): (method: string, id?: string, action?: string) => object {
  const host = 'jira.example.com'
  const views = (): TrackerViews => ({ trackers: connected ? [{ id: 'jira', name: host, host, company: true }] : [], found: connected ? [] : [{ name: 'jira', host }] })
  return (method, id, action) => {
    if (action === 'projects') return { projects: [{ key: 'BOT', name: tr('Бот записи') }, { key: 'DEMO', name: tr('Магазин кружек') }] }
    if (method === 'POST') return connected = true, { id: 'jira', message: tr`Jira ${host} подключена. RunMarshal будет только читать`, ...views() }
    if (method === 'DELETE') connected = false
    return views()
  }
}

/** Where the owner has put the circles, as src/store.ts keeps it. */
export function demoPlaces(graph: Graph, method: string, crew: string, { placed = {}, stood = {} }: Partial<Record<'placed' | 'stood', Record<string, [number, number]>>> = {}): object {
  const old = Object.entries(graph.places ?? {}), mine = (id: string) => !crew || id === crew || id.startsWith(`${crew}/`)
  graph.places = method === 'DELETE' ? Object.fromEntries(old.filter(([id]) => !mine(id)))
    : { ...stood, ...Object.fromEntries(old.filter(([, [, , hand]]) => hand)), ...Object.fromEntries(Object.entries(placed).map(([id, [x, y]]) => [id, [x, y, 1 as const]])) }
  return { ok: true }
}

/** Folders, new crews, tasks and outlines: what the page may ask for besides the settings. Undefined: it is not about them. */
export function demoDesk(graph: Graph, words = demoWords(graph)) {
  const at = Date.now(), home = '/Users/me'
  const folders: [name: string, where: string, minutes: number, more?: Partial<Place>][] = [
    ['shop-mobile', '~/Desktop', 12, { checks: ['npm test', 'npm run lint'] }], ['loyalty', '~/work', 95, { closed: tr('Проект «loyalty» закрыт: похоже на рабочий репозиторий (git.company.ru). На графе отметьте, каким сервисам можно отдавать его код') }],
    ['calendar-widget', '~/Desktop', 60 * 26, { checks: ['make test'] }], ['landing-2026', '~/Desktop/clients', 60 * 50], ['dotviewer', '~/Projects', 60 * 24 * 9, { checks: ['cargo test'] }],
    ['telegram-export', '~/Projects', 60 * 24 * 16], ['notes', '~/Documents', 60 * 24 * 40, { git: false, inside: ['loyalty'] }],
  ]
  const placeOf = ([name, where, , more]: typeof folders[number]): Place => ({ path: `${home}${where.slice(1)}/${name}`, name, where, git: true, checks: [], crews: [], ...more })
  const tasks = new Map<string, Task>()
  let clone: Clone | undefined, last = 0
  const id = (word: string) => `${word}${++last}`
  const kept = (crew: GraphCrew): Task[] => [...tasks.values()].filter(task => task.crew === crew.id).concat([...crew.task ? [{ ...crew.task, at: crew.task.startedAt }] : [], ...crew.inbox, ...crew.recent].map(({ id, title, state, note, at }) => {
    const asks = crew.inbox.find(item => item.id === id)?.asks
    return { id, title, state, note, ...(asks && { asks }), prompt: tr`${title}.\nПосмотри, как это сделано в соседних местах, и сделай так же.`, crew: crew.id, team: 'default', dir: '', project: '', createdAt: at - 22 * MINUTE, updatedAt: at }
  }))
  for (const title of QUEUED) tasks.set(title, { id: title, title, prompt: title, crew: 'shop', state: 'queued', team: 'default', dir: '', project: '', createdAt: at, updatedAt: at })
  const find = (id: string) => graph.crews.flatMap(kept).find(task => task.id === id)
  const said = new Map<string, string[]>()
  const crewOfTask = (taskId: string): GraphCrew | undefined => graph.crews.find(crew =>
    crew.task?.id === taskId || crew.inbox.some(item => item.id === taskId) || crew.recent.some(item => item.id === taskId)
    || crew.members.some(member => member.task === taskId) || kept(crew).some(task => task.id === taskId))
  const heard = (crew: GraphCrew, text: string, taskId: string, also: (string | undefined)[] = []): void => {
    graph.attention = graph.attention.filter(item => item.task !== taskId && !also.includes(item.task))
    if (crew.task) Object.assign(crew.task, { state: 'running', note: text })
    crew.state = 'working'
    enliven(graph)
  }
  const wake = (crew: GraphCrew, text: string, taskId: string): void => {
    const at = Date.now(), woken = crew.members.filter(member => member.state === 'you')
    for (const member of woken) {
      const hand = HANDS[member.role] ?? HANDS.builder
      Object.assign(member, { state: 'working', by: hand.by, since: at, signalAt: at, doing: undefined })
    }
    heard(crew, text, taskId, woken.map(({ task }) => task))
  }
  /** What the words of the owner do to what the crew is at. */
  const hearing = ({ inbox, task, members }: GraphCrew): 'asking' | 'accepting' | 'checking' | undefined =>
    inbox.some(({ asks }) => asks === 'answer') || task?.state === 'stopped' ? 'asking' : inbox.some(({ asks }) => asks === undefined) ? 'accepting' : members.some(({ role, looks, state }) => (role === 'check' || role === 'reviewer' || looks) && state === 'checking') ? 'checking' : undefined
  const sayToTask = (taskId: string, text: string): object => {
    const crew = crewOfTask(taskId)
    if (!crew) throw new Error(tr`Нет задачи ${taskId}`)
    if (typeof text !== 'string' || !text.trim()) throw new Error(tr('text: пустое сообщение'))
    const all = said.get(crew.id) ?? []
    all.push(text)
    said.set(crew.id, all)
    const item = crew.inbox.find(one => one.id === taskId), place = hearing(crew)
    // A work waiting for acceptance stays the same work in the same copy.
    if (item ? item.asks === undefined : place === 'accepting') {
      return { ok: true, task: find(taskId) ?? crew.task }
    }
    if (item?.asks === 'answer' || place === 'asking') {
      crew.inbox = crew.inbox.filter(one => one.id !== taskId)
      wake(crew, text, taskId)
      return { ok: true, task: find(taskId) ?? crew.task }
    }
    if (place === 'checking') {
      const at = Date.now(), builder = crew.members.find(member => member.role === 'builder' && member.state === 'working') ?? crew.members.find(member => member.role === 'builder')
      for (const member of crew.members) if ((member.role === 'check' || member.role === 'reviewer' || member.looks) && ['checking', 'working'].includes(member.state)) {
        Object.assign(member, { state: 'done', doing: undefined, by: undefined })
      }
      if (builder) {
        const hand = HANDS.builder
        Object.assign(builder, { state: 'working', by: hand.by, since: at, signalAt: at, doing: tr('Исправляет по вашим словам') })
      }
      heard(crew, text, taskId)
      return { ok: true, task: find(taskId) ?? crew.task }
    }
    wake(crew, text, taskId)
    return { ok: true, task: find(taskId) ?? crew.task }
  }

  return (method: string, path: string, query: URLSearchParams, body: any = {}): object | undefined => {
    const [, , kind, key = '', action] = path.split('/').map(decodeURIComponent)
    const crew = graph.crews.find(({ id }) => id === (kind === 'crews' ? key : body.crew ?? query.get('crew')))
    switch (`${method} ${kind}${key && '/:id'}${action ? `/${action}` : ''}`) {
      case 'GET projects': return {
        items: folders.map(folder => ({ ...placeOf(folder), at: at - folder[2] * MINUTE })).map(({ path, name, where, at }) => ({ path, name, where, at })),
        places: [['Desktop', '~/Desktop'], ['Projects', '~/Projects']].map(([folder, name]) => ({ path: `${home}/${folder}`, name })),
      } satisfies FoundProjects
      case 'GET place': return placeOf(folders.find(folder => placeOf(folder).path === query.get('path'))!)
      case 'POST pick': return body.around ? { path: `${home}/work`, name: '~/work' } : { path: '', place: placeOf(folders[3]!) }
      case 'POST folders': return placeOf([body.name, '~/Desktop', 0])
      case 'POST clones': return clone = { id: id('clone'), url: body.url, state: 'running', stage: tr('Подключаюсь') }
      case 'GET clones': return clone?.state === 'running' ? clone : {}
      case 'GET clones/:id': {
        const percent = (clone!.percent ?? 0) + 24
        if (clone!.state !== 'running') return clone
        return clone = percent < 100 ? { ...clone!, stage: tr('Скачиваю'), percent } : { ...clone!, state: 'done', stage: tr('Готово'), place: placeOf(['site-kit', '~/Desktop', 0, { checks: ['npm test'] }]) }
      }
      case 'DELETE clones/:id': return clone = { ...clone!, state: 'failed', stage: tr('Отменено') }
      case 'POST crews': {
        const folder = folders.find(folder => placeOf(folder).path === body.project), closed = folder?.[3]?.closed
        const made = { ...crewNow(id('new-'), body.name), ...(closed && { locked: closed }) }
        graph.crews.push(made)
        return { id: made.id, ...(closed && { locked: true }) }
      }
      case 'DELETE crews/:id':
        graph.crews = graph.crews.filter(({ id }) => id !== key)
        graph.links = graph.links.filter(({ from, to }) => from !== key && to !== key)
        return {}
      case 'POST tasks': {
        if (!crew) throw new Error(tr('Нет такой команды'))
        if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new Error(tr('prompt: задача пустая'))
        const task: Task = { id: id('task-'), title: body.prompt.trim().split('\n')[0].slice(0, 80), prompt: body.prompt, crew: crew.id, state: 'queued', team: 'default', dir: '', project: '', createdAt: Date.now(), updatedAt: Date.now() }
        if (crew.task && !['done', 'failed', 'stopped'].includes(crew.task.state)) { crew.queued++; tasks.set(task.id, task) }
        else Object.assign(crew, { state: 'working', task: { id: task.id, title: task.title, state: 'running', step: tr('План'), startedAt: Date.now() } })
        return task
      }
      case 'POST tasks/:id/say': return sayToTask(key, body.text)
      case 'GET tasks': return kept(crew!).filter(({ state }) => !query.get('state') || state === query.get('state'))
      case 'GET tasks/:id/work': {
        const crew = graph.crews.find(({ recent }) => recent.some(({ id }) => id === key)), item = crew?.recent.find(({ id }) => id === key)
        if (!item) return undefined
        const stop = (n: number, id: string, kind: Stop['kind'], title: string, who: string, ms: number, line: string): Stop => ({ n, id, kind, title, who, state: 'done', ms, line, spent: { tokens: ms / 12 } })
        return {
          id: key, title: item.title, state: item.state, note: item.note, at: item.at, check: tr('прошла'), crew: crew!.id, undoable: true,
          answer: tr('Кнопка оплаты пряталась под клавиатурой. Теперь она **всегда видна**, проверено на трёх размерах экрана.'),
          criteria: [{ text: tr('С телефона можно оплатить заказ'), met: 'yes', how: tr('прошёл оплату на экране 375 точек') }, { text: tr('На компьютере ничего не поменялось'), met: 'yes', how: tr('сравнил снимки до и после') }],
          files: [{ path: 'src/pay/button.css', kind: 'changed', added: 2, removed: 1, lines: ['@@ -4,2 +4,3 @@ .pay', '-  position: absolute;', '+  position: sticky;', '+  bottom: env(keyboard-inset-height, 0);'] }] satisfies FileDiff[],
          stops: [stop(1, `${key}-1`, 'plan', tr('План'), tr('Ведущий'), 120_000, tr('План готов, шагов: 1')), stop(2, `${key}-2`, 'build', tr('Кнопка оплаты'), tr('Исполнитель'), 540_000, tr('Кнопка больше не прячется')), stop(3, 'check', 'check', tr('Проверка'), '', 60_000, tr('всё прошло'))],
        }
      }
      case 'GET tasks/:id': {
        const found = find(key)
        if (query.get('limit') === '400') { const at = Date.now(), entry = (ago: number, kind: string, text: string) => ({ at: at - ago * 1000, leg: 0, agent: 'claude', kind, text }); return { legs: [], journal: [entry(300, 'text', tr('Смотрю, как сейчас считается сумма.')), entry(280, 'tool', 'Read: src/total.ts'), entry(250, 'tool', 'Edit: src/total.ts'), entry(200, 'text', tr('Скидка теперь вычитается **до доставки**, тест добавил.'))] } }
        return found && (query.get('limit') === '1' || found.asks) ? { task: found, legs: [], journal: [] } : undefined
      }
      case 'POST tasks/:id/stop':
        if (!tasks.delete(key)) return undefined
        for (const crew of graph.crews) crew.queued = [...tasks.values()].filter(task => task.crew === crew.id).length
        return {}
      case 'POST areas': {
        const area = { id: id('area-'), name: body.name, crews: body.crews };
        (graph.areas ??= []).push(area)
        return area
      }
      case 'PATCH areas/:id': return Object.assign(graph.areas!.find(({ id }) => id === key)!, body)
      case 'DELETE areas/:id': return graph.areas = graph.areas!.filter(({ id }) => id !== key)
      case 'PATCH links/:id': return Object.assign(graph.links.find(({ id }) => id === key)!, 'note' in body && { note: body.note || undefined }, 'talk' in body && { quiet: body.talk ? undefined : true })
      case 'GET links/:id/news': return { rows: words.between(key) }
      case 'POST say': {
        const chosen = graph.crews.filter(({ id }) => body.crews.includes(id)), heard = chosen.filter(({ task }) => task && ['running', 'waiting', 'queued'].includes(task.state)), idle = chosen.filter(crew => !heard.includes(crew))
        if (!heard.length) throw new Error(tr('Сейчас ни одна из этих команд не работает. Дайте им задачу'))
        const list = (crews: GraphCrew[]) => crews.map(({ name }) => `«${name}»`).join(', ')
        return { heard: heard.map(({ id, task }) => ({ crew: id, task: task!.id })), idle: idle.map(({ id }) => id), message: tr`Услышат: ${list(heard)}.${idle.length ? tr` Сейчас ничего не делают и не услышат: ${list(idle)}.` : ''}` }
      }
      case 'PUT places': case 'DELETE places': case 'DELETE places/:id': return demoPlaces(graph, method, key, body)
      case 'POST probe': return { ok: true, message: tr('Ответил за 2 с') }
    }
    return undefined
  }
}

export const crewNow = (id: string, name: string): GraphCrew => crew(Date.now(), id, name, '', 'idle', [['lead', tr('Ведущий'), LEAD, 'idle'], ['builder', tr('Исполнитель'), tr('Делает работу по шагам'), 'idle'], ['reviewer', tr('Проверяющий'), REVIEW, 'idle']])

// ---------- one common thing for several crews ----------

const GOAL_AGREEMENT = tr(`Магазин считает скидку до доставки и передаёт боту готовую сумму заказа.

Бот показывает ту же сумму в сообщении о записи. Если цена не изменилась, подтверждение не нужно.`)
const GOAL_TEXT = tr('Скидка должна быть видна и в заказе магазина, и в сообщении бота о записи')

const GOAL_FACTS: Handover['facts'] = [
  { text: tr('Магазин и бот договорились о сумме заказа. Сравнил корзину и сообщение о записи: «К оплате 1 620 ₽» вместо 1 800 ₽'), good: true, item: tr('Магазин и бот договорились о сумме заказа'), met: 'yes' },
  { text: tr('Сервер отдаёт заказ клиента «Мария» со скидкой. Открыл http://127.0.0.1:3000/api/orders?client=%D0%9C%D0%B0%D1%80%D0%B8%D1%8F&city=%D0%9C%D0%BE%D1%81%D0%BA%D0%B2%D0%B0 и получил {"id":42,"client":"Мария","city":"Москва","total":1620,"discount":180,"currency":"RUB"}'), good: true, item: tr('Сервер отдаёт заказ клиента «Мария» со скидкой'), met: 'yes' },
  { text: tr('Заказ без промокода получает скидку: не выполнено. Заказ на 1 800 ₽ без промокода показал «К оплате 1 620 ₽», хотя скидка должна считаться только по коду. Ответ: {"total":1620,"discount":180,"promo":null}'), item: tr('Заказ без промокода получает скидку'), met: 'no' },
  { text: tr('Письмо о заказе приходит с новой суммой: не проверено. Почта в этой копии не настроена, письмо не отправилось. Проверил только текст письма местным запуском'), item: tr('Письмо о заказе приходит с новой суммой'), met: 'unknown' },
]
const GOAL_MODES = ['1', 'accept', 'ask', 'error', 'findings', 'one']
/** Invented goal worlds for ?goal=1 (work goes on), accept (the common check has passed), ask (a question of the common lead), findings (the crews mend what the common check has found), error (it has stopped) and one (one crew is enough). */
export function demoGoals(graph: Graph, mode: string): void {
  if (!GOAL_MODES.includes(mode)) return
  const accept = mode === 'accept', at = graph.at
  const shop = graph.crews.find(({ id }) => id === 'shop'), bot = graph.crews.find(({ id }) => id === 'bot')
  if (!shop || !bot) return
  const goal: GoalView = {
    id: 'goal-1',
    text: GOAL_TEXT,
    crews: [shop.id, bot.id],
    phase: accept ? 'accept' : 'parts',
    state: accept ? 'done' : 'running',
    line: accept ? tr('Все части готовы, общая проверка прошла. Ждёт приёмки владельца') : tr`Части: готово 0 из 2 (${shop.name}, ${bot.name})`,
    agreement: { text: GOAL_AGREEMENT, examples: [tr('Заказ на 1 800 ₽ со скидкой 10% → «К оплате 1 620 ₽»')], done: [tr('Магазин и бот договорились о сумме заказа со скидкой')] },
    fix: true,
    parts: [
      {
        crew: shop.id, crewName: shop.name, task: shop.task?.id, title: tr('Скидка в заказе'),
        state: accept ? 'done' : 'running',
        line: accept ? tr('Сумма со скидкой готова') : tr('Считает скидку и готовит итог заказа'),
        stops: [
          { n: 1, id: 'plan', kind: 'plan', title: tr('План'), state: 'done', ms: 2 * MINUTE },
          { n: 2, id: 'discount', kind: 'build', title: tr('Скидка'), state: 'done', ms: 4 * MINUTE, line: tr('Скидка считается до доставки') },
          { n: 3, id: 'cart', kind: 'build', title: tr('Корзина'), state: accept ? 'done' : 'working', who: tr('Мастер корзины'), line: accept ? tr('Сумма со скидкой готова') : tr('Правит cart.ts'), since: at - 6 * MINUTE },
          { n: 4, id: 'check', kind: 'check', title: tr('Проверка'), state: accept ? 'done' : 'next', line: accept ? tr('Все 48 тестов прошли') : undefined },
        ],
      },
      {
        crew: bot.id, crewName: bot.name, task: bot.task?.id, title: tr('Сумма в сообщении'),
        state: accept ? 'done' : 'running',
        line: accept ? tr('Сумма в сообщении совпадает') : tr('Показывает сумму в сообщении о записи'),
        stops: [
          { n: 1, id: 'plan', kind: 'plan', title: tr('План'), state: 'done', ms: 90_000 },
          { n: 2, id: 'schedule', kind: 'build', title: tr('Перенос записи'), state: accept ? 'done' : 'working', who: tr('Мастер расписания'), line: accept ? tr('Сумма в сообщении совпадает') : tr('Показывает сумму в сообщении'), since: at - 4 * MINUTE },
          { n: 3, id: 'check', kind: 'check', title: tr('Проверка'), state: accept ? 'done' : 'next', line: accept ? tr('Тесты прошли') : undefined },
        ],
      },
    ],
    ...(accept && { joint: { round: 1, state: 'done' as const, outcome: 'passed' as const }, accept: { ready: true }, awaits: 'accept' as const, round: 1 }),
    at: at - 10 * MINUTE,
  }
  if (mode === 'ask') {
    const question = tr('Вопрос:\nПоказывать в сообщении старую цену рядом с новой?')
    delete goal.agreement
    Object.assign(goal, { phase: 'agree', state: 'stopped', parts: [], asks: 'answer', question, line: tr`Ждёт ответа владельца: ${question}` } satisfies Partial<GoalView>)
  }
  if (mode === 'findings' || mode === 'error') {
    const findings = [{ crew: bot.id, serious: true, file: 'src/booking/message.ts', text: tr('Сумма в сообщении без скидки') }]
    Object.assign(goal, { joint: { round: 1, state: 'done', findings }, round: 1, line: tr('Общая проверка, круг 1: замечаний 1, команды исправляют') } satisfies Partial<GoalView>)
    if (mode === 'error') {
      const error = tr`Общая проверка нашла замечания и во втором круге: ${bot.name}: Сумма в сообщении без скидки`
      delete goal.fix
      Object.assign(goal, { joint: { round: 2, state: 'done', findings, outcome: 'failed' }, round: 2, state: 'stopped', error, line: tr`Остановлено: ${error}` } satisfies Partial<GoalView>)
    }
  }
  if (mode === 'one') {
    delete goal.agreement
    delete goal.fix
    Object.assign(goal, { one: shop.id, parts: [{ ...goal.parts[0]!, title: GOAL_TEXT }], line: tr`Одной команды достаточно: «${shop.name}», задача ${shop.task?.id}: в работе` } satisfies Partial<GoalView>)
  }
  graph.goals = [goal]
  if (mode === 'ask' || mode === 'error' || accept) graph.attention.unshift({ text: goal.question ?? (goal.error ? tr`Общее дело стоит: ${goal.error}` : tr`Ждёт приёмки: ${goal.text}`), action: goal.asks ? 'say' : 'accept', goal: goal.id })
}

/** The routes of a common thing, in the demo world: POST /api/goals, say, accept, reject and handover. */
export function demoGoal(graph: Graph) {
  const goals = () => graph.goals ??= []
  const find = (id: string) => goals().find(goal => goal.id === id)
  return (method: string, path: string, body: any = {}): object | undefined => {
    const [, , kind, id, action] = path.split('/').map(decodeURIComponent)
    if (kind === 'goals' && method === 'POST') {
      const crews: string[] = Array.isArray(body.crews) ? body.crews.filter((one: unknown): one is string => typeof one === 'string') : []
      if (crews.some(crew => !graph.crews.some(one => one.id === crew))) throw new Error(tr('Одной из этих команд больше нет на графе'))
      const text = typeof body.goal === 'string' ? body.goal.trim() : ''
      if (!text) throw new Error(tr('Что сделать вместе: пустое описание'))
      let n = Math.max(0, ...goals().map(goal => Number(/^goal-(\d+)$/.exec(goal.id)?.[1] ?? 0))) + 1
      while (find(`goal-${n}`)) n++
      const newId = `goal-${n}`
      const goal: GoalView = {
        id: newId, text, crews, phase: 'agree', state: 'queued', line: tr('Общий ведущий пишет договорённость'), fix: true, parts: [], at: Date.now(),
      }
      goals().push(goal)
      return { id: newId }
    }
    if (kind !== 'tasks' || !id) return undefined
    const goal = find(id)
    if (!goal) return undefined
    if (method === 'GET' && !action) {
      return { task: { id: goal.id, title: goal.text, prompt: goal.text, crew: goal.crews[0], crews: goal.crews, mode: 'goal', goalState: { phase: goal.phase, version: 1, rounds: goal.round ?? 0 }, state: goal.state, createdAt: goal.at, updatedAt: goal.at }, legs: [], journal: [] }
    }
    if (method === 'GET' && action === 'result') return { state: goal.state, title: goal.text, goal, criteria: [], files: [], steps: [] }
    if (method === 'GET' && action === 'talk') return { rows: [] }
    if (method === 'GET' && action === 'handover') {
      const partFiles: Record<string, string[]> = { shop: ['src/cart/discount.ts', 'src/cart/total.ts'], bot: ['src/booking/message.ts'] }
      const parts: GoalHandover['parts'] = goal.crews.map(crewId => {
        const crew = graph.crews.find(one => one.id === crewId)!, task = `part-${goal.id}-${crewId}`
        return {
          task, crew: crewId, crewName: crew.name, project: `/Users/me/Projects/${crew.project}`, to: 'folder',
          files: (partFiles[crewId] ?? [`src/${crewId}.ts`]).map(file => ({ path: file, kind: 'changed', added: 1, removed: 1, lines: ['@@ -3,1 +3,1 @@', '-  return price', '+  return price - discount'] })),
          along: [], lost: crewId === 'bot' ? [{ path: `${task}:.env`, why: tr('в папке уже есть свой') }] : [],
          facts: [{ text: tr('Проверка «npm test» прошла'), good: true }],
        }
      })
      const answer: Handover = {
        id: goal.id, title: goal.text, state: goal.state, to: 'folder', asked: goal.text, said: [],
        facts: goal.phase === 'accept' ? GOAL_FACTS : (goal.agreement?.done ?? []).map(item => ({ text: tr`${item}. Сравнил заказ и сообщение`, good: true, item, met: 'yes' })),
        along: [], lost: parts.flatMap(part => part.lost), goal: { parts },
      }
      return answer
    }
    if (method === 'POST') graph.attention = graph.attention.filter(item => item.goal !== goal.id)
    if (method === 'POST' && action === 'resume') {
      for (const key of ['joint', 'accept', 'awaits', 'error', 'round'] as const) delete goal[key]
      Object.assign(goal, { phase: 'parts', state: 'running', at: Date.now(), line: tr`Части: готово 0 из ${goal.parts.length}` } satisfies Partial<GoalView>)
      return { ok: true }
    }
    if (method === 'POST' && action === 'say') {
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (!text) throw new Error(tr('text: пустое сообщение'))
      goal.at = Date.now()
      if (goal.asks) {
        delete goal.asks
        delete goal.question
        Object.assign(goal, { state: 'running', line: tr('Общий ведущий пишет договорённость') } satisfies Partial<GoalView>)
        return { ok: true }
      }
      // One correction, as the service allows, and everything begins anew from it.
      if (goal.agreement) goal.agreement = { ...goal.agreement, text: tr`${goal.agreement.text}\n\nПоправка от вас: ${text}` }
      for (const key of ['fix', 'joint', 'accept', 'awaits', 'error', 'round'] as const) delete goal[key]
      Object.assign(goal, {
        phase: 'parts', state: 'running', line: tr`Части: готово 0 из ${goal.parts.length}`,
        parts: goal.parts.map(({ crew, crewName, title }) => ({ crew, crewName, title, state: 'queued', line: tr('Ещё не начата') })),
      } satisfies Partial<GoalView>)
      return { ok: true }
    }
    if (method === 'POST' && (action === 'accept' || action === 'reject')) {
      const taken = action === 'accept'
      if (taken && !goal.accept?.ready) throw new Error(tr('общее дело ещё не готово к приёмке'))
      for (const key of ['fix', 'accept', 'awaits', 'asks', 'question', 'error'] as const) delete goal[key]
      Object.assign(goal, {
        phase: taken ? 'accepted' : 'rejected', state: taken ? 'done' : 'stopped', at: Date.now(),
        line: taken ? tr('Дело принято: все части перенесены в проекты') : tr('Дело отклонено: копии частей удалены, проекты не изменены'),
      } satisfies Partial<GoalView>)
      return { ok: true }
    }
    return undefined
  }
}

/** What the reviewer has said about the last task of a crew. */
export function demoResult(graph: Graph, id: string) {
  const crew = graph.crews.find(({ task }) => task?.id === id)
  const state = crew?.task?.state ?? 'done'
  const said: Record<string, Criterion[]> = {
    shop: [
      { text: tr('Скидка видна в корзине и в чеке'), met: 'yes', how: tr('Положил две кружки, ввёл код МЕРЧ10: сумма стала 1 620 вместо 1 800 и в корзине, и в чеке') },
      { text: tr('Неверный код объясняется покупателю'), met: 'no', how: tr('Ввёл код АБВ: поле просто очищается, объяснения нет') },
      { text: tr('Скидка есть в письме о заказе'), met: 'unknown', how: tr('Почта здесь не настроена, письмо не отправилось') },
    ],
    reels: [
      { text: tr('Звук совпадает с картинкой до конца ролика'), met: 'yes', how: tr('Собрал ролик на 40 секунд и сравнил хлопок в начале и в конце: расхождения нет') },
      { text: tr('Старые ролики собираются как раньше'), met: 'yes', how: tr('Запустил сборку трёх старых роликов, длина и размер прежние') },
      { text: tr('Звук не отстаёт на телефоне'), met: 'unknown', how: tr('Телефона здесь нет, проверил только на компьютере') },
    ],
  }
  said.crm = [
    { text: tr('В таблице есть все клиенты'), met: 'yes', how: tr('Выгрузил базу из 312 клиентов, в таблице 312 строк') },
    { text: tr('Русские буквы открываются в Excel'), met: 'unknown', how: tr('Excel здесь нет, проверил кодировку файла') },
  ]
  const criteria = said[crew?.id ?? ''] ?? []
  return {
    state, criteria: state === 'done' ? criteria : criteria.map(({ text }): Criterion => ({ text, met: 'unknown' })), check: tr('прошла'), files: ['src/cart/discount.ts', 'src/cart/total.ts', 'test/discount.test.ts'],
    steps: [{ who: tr('Ведущий'), title: tr('План'), state: 'done', result: tr('Разделил на две части') }, { who: tr('Корзина'), title: tr('Скидка'), state: 'done', result: tr('Скидка считается до доставки') }, { who: tr('Проверяющий'), title: tr('Просмотр'), state: 'done', result: tr('Замечаний нет') }],
  }
}

/** The owner has looked at it. */
export function decided(graph: Graph, id: string): void {
  for (const crew of graph.crews) if (crew.inbox.some(item => item.id === id)) {
    crew.inbox = crew.inbox.filter(item => item.id !== id)
    if (crew.task?.id === id) Object.assign(crew, { state: 'done', task: { ...crew.task, step: tr('Готово'), accepted: 'folder' } })
  }
  graph.attention = graph.attention.filter(item => item.task !== id)
}

export const CONNECTIONS: Connections = { found: [{ name: 'jira', at: ['Opus', 'Codex'] }, { name: 'mail', at: ['Opus'] }], unread: ['Kimi'] }

/** What opencode has. ChatGPT is at its limit, and the last one has no sign-in at all. */
export function demoThrough() {
  const items: ThroughItem[] = [
    { id: 'openai', name: 'ChatGPT', state: 'signed', models: ['gpt-6.1-sol', 'gpt-6-luna'], marks: { 'gpt-6.1-sol': { code: 52, in: 2, out: 10 }, 'gpt-6-luna': { code: 26, in: 0.1, out: 0.5 } }, on: false, wallet: 'Codex' },
    { id: 'github-copilot', name: 'GitHub Copilot', state: 'signed', models: ['claude-opus-5.5', 'gpt-6-luna'], marks: { 'claude-opus-5.5': { code: 58, in: 4, out: 20 } }, on: true, agent: 'copilot', model: 'claude-opus-5.5', rests: tr('1 января в 03:00') },
    { id: 'claude-agent', name: 'Claude Agent', state: 'blocked', why: tr('Нужен вход. Скажите своему агенту «войди в Claude» и подтвердите в браузере'), models: ['opus', 'sonnet'], marks: {}, on: false, wallet: 'Opus' },
    { id: 'inferray', name: 'inferray', state: 'unseen', models: ['kimi-k3', 'glm-6'], marks: {}, on: false },
  ]
  const list = (): Through => ({ items, gateway: ['Cloptima', 'SubQ'] })
  return (change?: { service: string, on?: boolean, model?: string, apart?: boolean }): object => {
    const item = items.find(({ id }) => id === change?.service)
    if (!change || !item) return list()
    const { on, model, apart } = change
    if (item.state === 'unseen') return { status: 'failed', message: tr`Не подключено. ${item.name}: Нужен вход. Скажите своему агенту «войди в ${item.name} через opencode» и подтвердите в браузере`, through: list() }
    if (apart !== undefined) item.apart = apart || undefined
    else Object.assign(item, { on: on ?? true, model: model ?? item.model })
    return { status: 'ok', message: on === false ? tr`${item.name} отключён` : model ? tr`${item.name} подключён, ${model} ответила` : tr('Сохранено'), through: list() }
  }
}

/** What came of a ticket that has gone the whole way by itself. */
const REPORT = [tr('DEMO-9 Выгрузка клиентов в таблицу'), tr('Сделано: на странице клиентов есть кнопка «Скачать таблицу», русские буквы в Excel читаются'), tr('Проверено: «npm test» прошла, проверяющий согласен'), tr('Предположил: сумма сделок идёт последним столбцом'), tr('От вас: принять или отклонить'), tr('Где: в отдельной копии. После приёмки попадёт в папку crm')]

/** A work that waits for the owner. */
export function demoHandover(graph: Graph, id: string): Handover {
  const { title, state } = graph.crews.flatMap(crew => crew.inbox).find(item => item.id === id)!
  const files: FileDiff[] = [
    { path: 'src/clients/export.ts', kind: 'added', added: 12, removed: 0, lines: ['@@ -0,0 +1,12 @@',
      ...["import { clients } from './store.ts'", '', tr('// Excel узнаёт русские буквы только по этой метке.'), "const MARK = '\\uFEFF'", '', 'export function table(): string {', "  const rows = clients().map(({ name, phone, deals }) => [name, phone, deals.reduce((sum, deal) => sum + deal.price, 0)])", tr("  return MARK + [['Имя', 'Телефон', 'Сумма сделок'], ...rows].map(row => row.map(cell).join(';')).join('\\n')"), '}', '', "const cell = (value: unknown) => `\"${String(value).replaceAll('\"', '\"\"')}\"`", ''].map(line => `+${line}`)] },
    { path: 'src/clients/page.ts', kind: 'changed', added: 3, removed: 1, lines: ['@@ -3,3 +3,4 @@ import', " import { list } from './list.ts'", "+import { table } from './export.ts'", ' ', ' export const page = () => [',
      '@@ -41,4 +42,5 @@ export const page', '   list(clients()),', tr("-  button('Обновить', reload),"), tr("+  button('Обновить', reload),"), tr("+  button('Скачать таблицу', () => save('clients.csv', table())),"), ' ]'] },
    { path: 'src/clients/old-export.ts', kind: 'deleted', added: 0, removed: 2, lines: ['@@ -1,2 +0,0 @@', tr('-// TODO: выгрузка'), '-export {}'] },
    { path: 'public/table.png', kind: 'added' },
  ]
  return {
    id, title, state, to: 'folder', cost: { usd: 0.42 }, asked: tr('Сделай кнопку, чтобы скачать всех клиентов таблицей: имя, телефон и на сколько всего купили.\nСтарую заготовку выгрузки убери.'),
    said: [EXPORT],
    facts: [{ text: tr('Проверка «npm test» прошла'), good: true }, { text: tr('Остались мелкие замечания: кнопку на узком экране лучше перенести под список') }], files, along: [], lost: [],
  }
}

/** The graph without the page. `canvas.calls` keeps what it has asked for. */
export function canvasFile(path: string): ReturnType<typeof pageFile> {
  const page = pageFile('/ui')!
  if (path === '/canvas') return { ...page, body: `<!doctype html><html lang="${english ? 'en' : 'ru'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>RunMarshal</title><link rel="stylesheet" href="/ui/graph.css"><link rel="stylesheet" href="/canvas.css"><main id="graph" aria-label="Agent graph"></main><script type="module" src="/canvas.js"></script></html>` }
  if (path === '/canvas.css') return { body: 'html, body { margin: 0; height: 100% } #graph { position: fixed; inset: 0 }', headers: { ...page.headers, 'content-type': 'text/css; charset=utf-8' } }
  if (path === '/canvas.js') return { body: `import { mountGraph } from '/ui/graph.ts'
const query = new URLSearchParams(location.search), graph = await (await fetch('/api/graph')).json(), calls = [], crews = graph.crews.map(({ id }) => id)
const says = name => (...given) => { calls.push([name, ...given]) }
const view = mountGraph(document.getElementById('graph'), {
  spare: true, readonly: query.has('readonly'), grid: query.get('grid') ?? undefined,
  areas: query.has('areas') ? [{ id: 'sale', name: 'Sales', crews: [crews[0], crews[1]] }, { id: 'home', name: 'Personal', crews: crews.slice(3, 5) }] : undefined,
  onSelect: says('select'), onLink: says('link'), onUnlink: says('unlink'), onMenu: says('menu'), onPick: says('pick'), onNew: says('new'), onAssign: says('assign'),
})
window.canvas = { view, graph, calls }
view.update(graph)`, headers: { ...page.headers, 'content-type': 'text/javascript; charset=utf-8' } }
  return undefined
}

/** `asked` hears everything that would change something, and may refuse it. */
export function serve(port: number, asked: (method: string, path: string, body: any) => string | void = () => {}) {
  const sample = openStore(':memory:')
  sample.registry.networks()
  sample.registry.write({id:'content-en',version:1,name:'English network',aliases:['EN','Global studio'],fields:{cadence:'Daily',timezone:'UTC'},reason:'Publishing schedule approved'},'owner')
  sample.registry.write({id:'launch',kind:'decision',name:'Publish short clips first',parent:'content-en',links:['content-ru'],fields:{reason:'Compare retention before translating long videos'}},'owner')
  const worlds = new Map<string, { graph: Graph, outside: Outside[], streams: Set<ServerResponse>, settings: ReturnType<typeof demoSettings>, sources?: ReturnType<typeof demoSources>, trackers: ReturnType<typeof demoTrackers>, ticket?: ReturnType<typeof demoTicket>, through: ReturnType<typeof demoThrough>, desk: ReturnType<typeof demoDesk>, goalRoute: ReturnType<typeof demoGoal>, skills: ReturnType<typeof demoSkills>, knows: ReturnType<typeof demoKnows>, talk: Map<string, TalkRow[]>, old: boolean, speaks(at?: number): void }>()
  const world = (key: string) => {
    let found = worlds.get(key)
    if (!found) {
      const query = new URLSearchParams(key), jira = query.get('jira') === '1'
      const graph = demo(Number(query.get('n') ?? 3), Date.now(), query.get('attention') !== '0', Number(query.get('steps') ?? 7))
      const several = query.has('together') && graph.crews.length > 0
      if (several) together(graph, Number(query.get('steps') ?? 8), query.get('together') === '2')
      const old = query.get('old') === '1', helpers = Number(query.get('helpers') ?? 2)
      if (!old) enliven(graph, helpers)
      if (query.has('twins')) twins(graph)
      if (query.get('goal')) demoGoals(graph, query.get('goal')!)
      const words = demoWords(graph), goalRoute = demoGoal(graph)
      found = { graph, outside: query.get('sessions') === '0' ? [] : demoOutside(), streams: new Set(), settings: demoSettings(graph), through: demoThrough(), trackers: demoTrackers(jira), ...(jira && { ticket: demoTicket(graph) }), ...(query.get('sources') !== '0' && { sources: demoSources(graph, jira) }), desk: demoDesk(graph, words), goalRoute, skills: demoSkills(), knows: demoKnows(graph), old, speaks,
        talk: new Map(old ? [] : graph.crews.filter(({ task }) => task).map(crew => [crew.task!.id, demoTalk(crew)])) }
      worlds.set(key, found)
      const { streams, talk } = found
      const send = (event: string, data: object) => { for (const res of streams) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }
      const add = (crew: GraphCrew, row: TalkRow) => {
        const root = crew.task!.id, rows = talk.get(root)!
        if (rows.some(({ key }) => key === row.key)) return
        rows.push(row)
        if (rows.length > 500) rows.shift()
        send('talk', { root, row })
      }
      function speaks(at?: number): void {
        const said = words.next(at)
        for (const id of said?.crews ?? []) { const crew = graph.crews.find(crew => crew.id === id); if (crew?.task && talk.has(crew.task.id)) add(crew, said!.row) }
      }
      if (!old) for (const minutes of [9, 6, 4]) speaks(Date.now() - minutes * MINUTE)
      for (const rows of talk.values()) rows.sort((a, b) => a.at - b.at)
      const next = several ? sideBySide(graph) : story(graph)
      let beats = 0
      if (query.get('live') !== '0') setInterval(() => {
        next.next()
        graph.at = Date.now()
        if (!old) {
          enliven(graph, helpers)
          const [crew] = graph.crews
          for (const edge of crew?.edges ?? []) { const row = passRow(crew!, edge); if (row && row.at > Date.now() - 1000) add(crew!, row) }
        }
        if (!old && ++beats % 3 === 0) speaks()
        send('task', {})
      }, 3500).unref()
      let turn = 0
      if (query.get('live') !== '0' && !old) setInterval(() => {
        const at = Date.now()
        send('live', { at, nodes: speak(graph, ++turn, at) })
        const crews = graph.crews.filter(({ members }) => members.some(member => member.voice)), crew = crews[turn % (crews.length || 1)], member = crew?.members.find(({ voice }) => voice)
        if (member) add(crew!, { key: `t${1000 + turn}`, at, step: member.task, who: partyOf(member), kind: member.voice!.kind as 'thinks', text: member.voice!.text! })
      }, 1300).unref()
    }
    return found
  }
  // What a service from before says of the settings.
  const plain = ({ made, usual: { parallel, messages, keepDays, ...usual }, range: { parallel: _, messages: __, keepDays: ___, ...range }, ...rest }: Settings) => ({ ...rest, usual, range })
  let shown = '' // the page sends no referrer, so the last opened address decides
  const offices = new Map<string, ReturnType<typeof officeDemo>>()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    const file = pageFile(url.pathname) ?? canvasFile(url.pathname)
    if (['/ui', '/ui/marshal', '/canvas'].includes(url.pathname)) shown = url.search.slice(1)
    if (file) return void res.writeHead(200, file.headers).end(url.pathname === '/ui' ? file.body.replace('<html ', '<html data-demo ') : file.body)
    const { graph, outside, streams, settings, through, sources, trackers, ticket, desk, goalRoute, skills, knows, talk, old } = world(shown)
    let text = ''
    for await (const chunk of req) text += chunk
    const body = text ? JSON.parse(text) : {}
    const before = (all: Settings): Settings => old ? plain(all) as Settings : all
    const withKnows = (all: Settings, crewId?: string) => {
      if (old || !crewId || !all.crew) return all
      const { rules, knowledge } = knows.read(crewId)
      return { ...all, crew: { ...all.crew, rules, knowledge } } as Settings
    }
    const json = (data: unknown, status = 200) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    const [, , kind, id, action] = url.pathname.split('/')
    if (url.pathname === '/ui/login') return json({ token: 'demo' })
    if (!offices.has(shown)) offices.set(shown, officeDemo(() => world(shown).graph, (kind, id, word) => { for (const stream of streams) stream.write(`event: doc\ndata: ${JSON.stringify({ kind, id, word })}\n\n`) }, graph.crews.length === 0))
    const office = offices.get(shown)!(req.method!, url.pathname, body)
    if (office) return json(office)
    if (url.pathname === '/api/registry') {
      try {
        if (req.method === 'GET') return json({...sample.registry.dashboard(),crews:[],demo:true})
        if (body?.op === 'bind' || body?.op === 'sync') return json({error:{message:'Connect services in the local app.'}},400)
        return json(sample.atomic(()=>sample.registry.request(body,true)))
      } catch (e) { return json({error:{message:(e as Error).message}},400) }
    }
    if (url.pathname === '/api/external') return json({ limited: false, sessions: outside })
    if (url.pathname === '/api/board') return json({ rows: demoBoard(graph) })
    if (kind === 'orders') return json({ message: tr('Демонстрация. Поручение не отправлено. Откройте рабочий RunMarshal через baton open.') })
    if (kind === 'canvas' && req.method === 'GET') return json({ cards: [] })
    if (kind === 'missions' || kind === 'canvas') return json({ error: { message: tr('В демоверсии изменения не сохраняются.') } }, 400)
    if (kind === 'charts') return req.method === 'GET' ? json({ charts: [] }) : json({ error: { message: tr('В демоверсии изменения не сохраняются.') } }, 400)
    if (kind === 'events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': ok\n\n')
      streams.add(res)
      return void res.on('close', () => streams.delete(res))
    }
    if (kind === 'trackers') return json(trackers(req.method!, id, action))
    if (id === 't12' && ticket && req.method === 'GET' && !action) return json({ task: ticket, legs: [], journal: [] })
    if (kind === 'sources' && sources) return json(sources(req.method!, id, action, body))
    const refusal = req.method === 'GET' ? undefined : asked(req.method!, url.pathname, body)
    if (refusal) return json({ error: { message: refusal } }, 400)
    try {
      const goalAnswer = goalRoute(req.method!, url.pathname, body)
      if (goalAnswer !== undefined) {
        json(goalAnswer)
        if (req.method !== 'GET') for (const stream of streams) stream.write('event: graph\ndata: {}\n\n')
        return
      }
    } catch (error) {
      return json({ error: { message: (error as Error).message } }, 400)
    }
    if (kind === 'crews' && id && action === 'memory' && req.method === 'GET') {
      if (old) return json({ error: { message: tr('Нет такого адреса') } }, 404)
      return json(knows.read(decodeURIComponent(id)))
    }
    if (kind === 'crews' && id && req.method === 'PATCH' && ('rules' in body || 'knowledge' in body)) {
      try {
        const crewId = decodeURIComponent(id)
        knows.change(crewId, body)
        return json({ settings: withKnows(before(settings(crewId)), crewId) })
      } catch (error) {
        return json({ error: { message: (error as Error).message } }, 400)
      }
    }
    if (kind === 'tasks' && id && action === 'forget') {
      try {
        return json(knows.forget(decodeURIComponent(id), body))
      } catch (error) {
        return json({ error: { message: (error as Error).message } }, 400)
      }
    }
    if (action === 'talk' || action === 'skills' || kind === 'skills') {
      if (old) return json({ error: { message: tr('Нет такого адреса') } }, 404)
      if (action === 'talk') {
        const before = Number(url.searchParams.get('before')) || Infinity, limit = Number(url.searchParams.get('limit')) || 60
        const rows = (talk.get(decodeURIComponent(id!)) ?? []).filter(({ at }) => at < before)
        return json({ rows: rows.slice(-limit), ...(rows.length > limit && { more: true }) })
      }
      try {
        return json(skills(req.method!, kind!, decodeURIComponent(id!), body))
      } catch (error) {
        return json({ error: { message: (error as Error).message } }, 400)
      }
    }
    let answer: ReturnType<typeof desk>
    try {
      answer = desk(req.method!, url.pathname, url.searchParams, body)
    } catch (error) {
      return json({ error: { message: (error as Error).message } }, 409)
    }
    if (answer) {
      json(answer)
      if (req.method !== 'GET') for (const stream of streams) stream.write('event: graph\ndata: {}\n\n')
      return
    }
    if (kind === 'links' && req.method === 'POST') {
      const { from, to, both = true } = body
      for (const [a, b] of both ? [[from, to], [to, from]] : [[from, to]]) {
        if (!graph.links.some(link => link.from === a && link.to === b)) graph.links.push({ id: `l${a}-${b}`, from: a, to: b })
      }
    }
    if (kind === 'links' && req.method === 'DELETE') graph.links = graph.links.filter(link => link.id !== id)
    if (kind === 'heal') for (const item of [...graph.resources, ...graph.spare.ais]) if (item.key === body.key) Object.assign(item, { state: 'ok', short: '', detail: undefined, until: undefined })
    if (kind === 'exclude') {
      const { ais } = hands(Date.now()).spare, called = ({ name, service }: Resource) => service ? `${service} · ${name}` : name
      graph.exclude = [...graph.exclude.filter(name => !body.remove?.includes(name)), ...ais.filter(({ id }) => body.add?.includes(id)).map(called)]
      graph.spare.ais = ais.filter(ai => !graph.exclude.includes(called(ai)))
    }
    if (url.pathname.endsWith('/connections')) return json(CONNECTIONS)
    if (kind === 'through') return void setTimeout(() => json(through(req.method === 'POST' ? body : undefined)), req.method === 'POST' ? 1500 : 300)
    if (kind === 'ais') return json({ ...demoAis(settings(url.searchParams.get('crew') ?? undefined)), ...(url.searchParams.has('choice') && { choice: url.searchParams.get('choice') }) })
    if (kind === 'plans') return json(PLANS)
    if (kind === 'settings' && req.method === 'GET') {
      const crewId = url.searchParams.get('crew') ?? undefined
      return json(withKnows(before(settings(crewId)), crewId))
    }
    if (req.method === 'PATCH' || (kind === 'crews' && action === 'roles')) {
      try {
        const crewId = id && decodeURIComponent(id)
        const { role, ...set } = settings(crewId, body, req.method === 'POST' || undefined)
        json({ settings: withKnows(before(set), crewId), ...(role && { role }) })
        for (const stream of streams) stream.write('event: graph\ndata: {}\n\n')
        return
      } catch (error) {
        return json({ error: { message: (error as Error).message } }, 400)
      }
    }
    if (kind === 'crews') {
      const crew = graph.crews.find(crew => crew.id === id)!
      crew.exclude = [...crew.exclude.filter(name => !body.remove?.includes(name)), ...body.add ?? []]
      return json({ message: tr`Команда не использует: ${crew.exclude.join(', ') || tr('никаких запретов')}` })
    }
    if (url.pathname.endsWith('/result')) return json(demoResult(graph, decodeURIComponent(id!)))
    if (url.pathname.endsWith('/handover')) return json({ ...demoHandover(graph, decodeURIComponent(id!)), ...(ticket && { report: REPORT }) })
    if (/\/(accept|reject|say|resume)$/.test(url.pathname)) decided(graph, decodeURIComponent(id!))
    if (kind === 'tasks' && req.method === 'POST') {
      const crew = graph.crews.find(({ task, members }) => task && [task.id, ...members.map(({ task }) => task)].includes(decodeURIComponent(id!)))
      const member = crew?.members.find(({ task }) => task === decodeURIComponent(id!)), busy = crew?.task?.course?.now?.length ? crew.members.filter(isWorking) : []
      if (action === 'switch' && crew && !member && busy.length > 1) return json({ error: { message: tr`Сейчас работают несколько: ${busy.map(({ title }) => title).join(', ')}. Скажите, кого сменить` } }, 400)
      if (busy.length && member && ['say', 'resume'].includes(action!) && member.state === 'you') {
        Object.assign(member, { state: 'working', doing: undefined, by: HANDS.builder.by, since: Date.now(), signalAt: Date.now() })
        crew!.task!.step = tr`Работают трое: ${crew!.members.filter(isWorking).map(({ title }) => title).join(', ')}`
        enliven(graph)
      }
    }
    if (kind === 'tasks' && req.method === 'GET') {
      const at = Date.now()
      return json({ legs: [{ agent: 'opencode', startedAt: at - 7 * MINUTE }], journal: [
        { at: at - 6.8 * MINUTE, kind: 'text', text: tr('Сначала посмотрю, как корзина считает сумму сейчас.') }, { at: at - 6.5 * MINUTE, kind: 'tool', text: 'read: src/cart.ts' }, { at: at - 6.4 * MINUTE, kind: 'tool', text: 'grep: total' },
        { at: at - 5 * MINUTE, kind: 'text', text: tr('Скидка должна применяться до доставки. Меняю порядок расчёта.') }, { at: at - 4 * MINUTE, kind: 'tool', text: 'edit: src/cart.ts' },
        { at: at - 3 * MINUTE, kind: 'user', text: tr('не трогай оформление') }, { at: at - MINUTE, kind: 'tool', text: 'bash: npm test' },
      ] })
    }
    return json(kind === 'graph' ? graph : { ok: true })
  }).listen(port, '127.0.0.1')
  server.once('close',()=>sample.close())
  return { server, world }
}

if (import.meta.main) {
  const port = Number(process.argv[2] ?? 4199)
  serve(port).server.on('listening', () => console.log(`http://127.0.0.1:${port}/ui?n=1&together=2&helpers=4&attention=0#demo`))
}
