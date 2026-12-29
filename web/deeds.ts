import { tr } from './language.ts'
import type { Graph, GraphCrew, GraphMember, Resource, RoleId } from '../src/types.ts'
import type { Grid, MenuTarget, Shown } from './graph.ts'
import type { Item, Spot } from './menu.ts'
import { ALL_PAUSED, lookNow, toDecide } from './duty.ts'
import { activeGoals, goalAvailability, goalOfPart } from './goal.ts'
import { plural } from './parts.ts'

// What can be done with what is under the pointer. Only words and order are here, the deeds themselves are lent by the page.

// What the owner may take off the screen.
export type Part = 'course' | 'talk' | keyof Shown
export const PARTS: Record<Part, string> = { course: tr('Ход работ'), talk: tr('Разговор'), words: tr('Слова'), helpers: tr('Помощники'), passes: tr('Что передают'), tokens: tr('Токены'), motion: tr('Движение') }

export interface Deeds {
  open(id: string): void
  task(crews: string[]): void
  goal(crews: string[]): void
  say(id: string): void              // a crew, or one of its people
  result(task: string): void
  accept(task: string): void
  hands(crew: string, member: string): Promise<Item[][]>
  role(id: string): void
  newRole(crew: string): void
  dropRole(crew: string, role: string): void
  duty(crew: string, role?: RoleId): void
  look(source: string): void
  pause(source: string, on: boolean): void
  drop(source: string): void
  stop(tasks: string[]): void
  resume(task: string): void
  undo(task: string): void
  ban(ai: string, crew?: string): void
  crewSettings(crew: string): void
  show(crew: string): void
  remove(crew: string): void
  link(pairs: [from: string, to: string][]): void
  ways(links: Graph['links'], way: [from: string, to: string] | 'both'): void
  unlink(links: string[]): void
  note(links: string[]): void
  talk(links: string[], on: boolean): void
  words(links: string[]): void
  tell(crews: string[]): void
  newArea(crews: string[]): void
  area(id: string): void
  fillArea(id: string, crews: string[]): void
  removeArea(id: string): void
  project(at: Spot | undefined, ais: string[]): void
  assign(ai: string, crew: string, roles: string[]): void
  probe(ai: string): void
  heal(key: string): void
  outline(): void
  unpick(): void
  fit(): void
  rearrange(crew?: string): void
  grid(kind: Grid): void
  spare(): void
  parts(): Record<Part, boolean>
  part(name: Part): void
  legend(): void
  settings(): void
}

const OVER = ['done', 'failed', 'stopped']
const LIVE = ['working', 'waiting', 'you']
const ALL: RoleId[] = ['lead', 'builder', 'reviewer']
const SHUTS = tr('Закрытый проект закроет и другой')
const CLOSED = tr('Проект закрыт. Сначала отметьте, кому можно отдавать код')
const GRIDS: Record<Grid, string> = { dots: tr('Точки'), lines: tr('Сетка'), none: tr('Без фона') }

const some = <T>(...items: (T | false | undefined | '' | null)[]): T[] => items.filter(Boolean) as T[]
export const crewsIn = (ids: string[]): string[] => [...new Set(ids.filter(id => !id.startsWith('resource:')).map(id => id.split('/')[0]!))]
export const aisIn = (ids: string[]): string[] => ids.filter(id => id.startsWith('resource:')).map(id => id.slice('resource:'.length))
/** "agent:opus" and "model:cloptima/glm" are circles; a queue and a new crew call the same AIs without the kind. */
export const plainAi = (id: string): string => id.replace(/^(?:agent|model):/, '')
const pairsOf = (crews: string[]): [string, string][] => crews.flatMap((from, index) => crews.slice(index + 1).map((to): [string, string] => [from, to]))

export const isLive = (crew: GraphCrew): boolean => crew.task !== undefined && !OVER.includes(crew.task.state)
/** Whose settings hold for a circle: one of the three, or a role that the owner has made. */
export const roleKey = ({ own, role }: GraphMember): string => own ?? role
/** Several work, or he alone has stopped: what is said to him and done with him is about his part, not about the whole task. */
export function isApart({ attention }: Graph, crew: GraphCrew, { task, state }: GraphMember): boolean {
  return isLive(crew) && task !== undefined && task !== crew.task!.id && [...LIVE, 'checking', 'failed'].includes(state)
    && ((crew.task!.course?.now?.length ?? 0) > 1 || attention.some(item => item.crew === crew.id && item.task === task))
}
// A team that has asked goes on with the answer, not with a button.
const goesOn = ({ task, inbox }: GraphCrew): boolean => task !== undefined && !task.undone && !task.accepted && ['waiting', 'failed', 'stopped'].includes(task.state) && !inbox.some(({ id, asks }) => asks && id === task.id)
/** The last work that is over and does not wait for the owner. */
export function lastResult({ task, recent, inbox }: GraphCrew): string | undefined {
  return task && OVER.includes(task.state) && !inbox.some(({ id }) => id === task.id) ? task.id : recent[0]?.id
}

/** Why the menu about this has nothing to speak of any more. */
export function goneFrom({ kind, ids }: Pick<MenuTarget, 'kind' | 'ids'>, graph: Graph): string | undefined {
  const crews = crewsIn(kind === 'link' || kind === 'area' ? [] : ids).map(id => graph.crews.find(crew => crew.id === id)), [first = ''] = ids
  if (crews.some(crew => !crew)) return kind === 'many' ? tr('Одной из этих команд больше нет на графе') : tr('Этой команды больше нет на графе')
  if (kind === 'source' && !graph.sources?.some(({ id, crew }) => `${crew}/source:${id}` === first)) return tr('Этого дела больше нет')
  if (kind === 'member' && !crews[0]!.members.some(({ id }) => `${crews[0]!.id}/${id}` === first)) return tr('Этого агента в команде больше нет')
  if (aisIn(ids).some(id => !graph.spare.ais.some(ai => ai.id === id))) return ids.length > 1 ? tr('Одного из этих ИИ больше нет на графе') : tr('Этого ИИ больше нет на графе')
  if (kind === 'link' && !graph.links.some(({ id }) => ids.includes(id))) return tr('Этой связи больше нет')
  if (kind === 'area' && !graph.areas?.some(({ id }) => id === first)) return tr('Этой обводки больше нет')
  return undefined
}

export function itemsFor({ kind, ids, world }: MenuTarget, graph: Graph, grid: Grid, deeds: Deeds, spare = false): { title: string, groups: Item[][] } | undefined {
  const crewOf = (id: string | undefined) => graph.crews.find(crew => crew.id === id)
  const nameOf = (id: string) => crewOf(id)?.name ?? id
  const [first = ''] = ids

  if (kind === 'member') {
    const [crewId = '', ...rest] = first.split('/')
    const crew = crewOf(crewId), member = crew?.members.find(({ id }) => id === rest.join('/'))
    return crew && member && { title: `${member.title}, ${crew.name}`, groups: personItems(crew, member, first) }
  }
  if (kind === 'source') return sourceItems()
  if (kind === 'crew') return crewOf(first) && { title: nameOf(first), groups: crewItems(crewOf(first)!) }
  if (kind === 'spare') {
    const ai = graph.spare.ais.find(({ id }) => `resource:${id}` === first)
    return ai && { title: ai.service ? `${ai.name}, ${ai.service}` : ai.name, groups: aiItems(ai) }
  }
  if (kind === 'service') return serviceItems()
  if (kind === 'link') return linkItems()
  if (kind === 'area') {
    const area = graph.areas?.find(({ id }) => id === first)
    return area && { title: area.name, groups: [
      [taskForAll(area.crews), { text: tr('Имя и состав…'), run: () => deeds.area(area.id) }],
      [{ text: tr('Убрать обводку'), hint: tr('Команды останутся'), run: () => deeds.removeArea(area.id) }],
    ] }
  }
  if (kind === 'many') return manyItems()
  return { title: tr('Граф'), groups: [
    [{ text: tr('Новый проект'), run: () => deeds.project(world, []) }, ...(graph.crews.length || spare ? [{ text: tr('Выбрать'), hint: tr('Проведите вокруг нужных команд'), run: deeds.outline }] : [])],
    [{ text: tr('Весь граф'), run: deeds.fit }, ...(graph.crews.length ? [{ text: tr('Расставить заново'), hint: tr('Забудет места, которые вы выбрали'), run: () => deeds.rearrange() }] : []), { text: tr('Фон'), more: () => [Object.entries(GRIDS).map(([kind, text]) => ({ text, on: kind === grid, run: () => deeds.grid(kind as Grid) }))] },
      { text: tr('Свободные ИИ'), on: spare, hint: spare ? tr('Видны те, кого можно поставить на работу') : tr('Сейчас видны только команды'), run: deeds.spare },
      { text: tr('Что показывать'), more: shownItems }, { text: tr('Что значат кружки'), run: deeds.legend }],
    [{ text: tr('Настройки'), run: deeds.settings }],
  ] }

  function shownItems(): Item[][] {
    const on = deeds.parts(), row = (part: Part): Item => ({ text: PARTS[part], on: on[part], stay: true, run: () => deeds.part(part) })
    return [(['course', 'talk'] as const).map(row), (['words', 'helpers', 'passes', 'tokens', 'motion'] as const).map(row)]
  }

  function taskForAll(crews: string[]): Item {
    const open = crews.filter(id => !crewOf(id)?.locked)
    return { text: crews.length > 1 ? tr('Дать задачу всем') : tr('Дать задачу'), ...(crews.length > 1 && { hint: tr`Каждая из ${plural(open.length, tr('команды'), tr('команд'), tr('команд'))} сделает её у себя` }), ...(!open.length && { off: CLOSED }), run: () => deeds.task(open) }
  }

  function goingOn(crew: GraphCrew, text = tr('Остановить работу')): Item[] {
    return some<Item>(
      goesOn(crew) && { text: crew.task!.state === 'waiting' ? tr('Попробовать сейчас') : tr('Продолжить'), run: () => deeds.resume(crew.task!.id) },
      isLive(crew) && { text, ask: tr`Остановить работу «${crew.name}»?`, run: () => deeds.stop([crew.task!.id]) },
    )
  }

  // What waits for the owner: by itself, or as a list when there is more.
  function waiting(inbox: GraphCrew['inbox']): Item[] {
    const rows = inbox.map(({ id, title, asks }): Item => ({ text: toDecide(asks), hint: title, run: () => deeds.accept(id) }))
    return rows.length > 1 ? [{ text: tr`Ждут вас: ${rows.length}`, hint: tr('Решить, что с каждой'), more: () => [rows] }] : rows
  }

  function personItems(crew: GraphCrew, member: GraphCrew['members'][number], id: string): Item[][] {
    const now = isLive(crew) && LIVE.includes(member.state)
    const apart = isApart(graph, crew, member), stopped = apart && crew.task!.state === 'running' && { failed: tr('Продолжить'), waiting: tr('Попробовать сейчас') }[member.state as string]
    const by = member.by && graph.spare.ais.find(ai => ai.id === member.by)
    return [
      some<Item>(
        // Only the lead asks before the work begins.
        ...member.role === 'lead' ? waiting(crew.inbox.filter(({ asks }) => asks === 'answer')) : [],
        stopped && { text: stopped, hint: tr('Остальные работают'), run: () => deeds.resume(member.task!) },
        (now || apart) && { text: tr('Написать ему'), run: () => deeds.say(apart ? id : crew.id) },
        now && { text: tr('Что он делает'), run: () => deeds.open(id) },
        { text: tr('Дать задачу команде'), ...(crew.locked ? { off: CLOSED } : isLive(crew) && { hint: tr('Встанет в очередь') }), run: () => deeds.task([crew.id]) },
        !now && { text: tr('Подробнее'), run: () => deeds.open(id) },
      ),
      member.role === 'check' ? [] : some<Item>(
        { text: tr('Поставить другой ИИ'), hint: now ? tr('Возьмёт работу сразу') : tr('Закрепится за этой ролью'), ...(crew.locked && { off: CLOSED }), more: () => deeds.hands(crew.id, member.id) },
        { text: tr('Настроить роль'), run: () => deeds.role(id) },
        // A standing work hangs on one of the three.
        member.own === undefined && { text: tr('Написать агенту…'), hint: dutiesOf(crew.id, member.role) ?? tr('Например, следить за Jira'), ...(crew.locked && { off: CLOSED }), run: () => deeds.duty(crew.id, member.role as RoleId) },
        member.own !== undefined && { text: tr('Убрать роль'), ...(!['idle', 'next', 'done'].includes(member.state) && { hint: tr('Он закончит начатое') }), ask: tr('Точно убрать?'), run: () => deeds.dropRole(crew.id, member.own!) },
      ),
      [{ text: tr`Команда «${crew.name}»`, more: () => crewItems(crew) }],
      some<Item>(
        // The whole crew stops, so it is said so, and only beside the one who works.
        ...now || !isLive(crew) ? goingOn(crew, tr('Остановить работу команды')) : [],
        member.by && { text: tr('Не использовать этот ИИ здесь'), hint: by ? by.name : member.model ?? member.agent, ask: tr('Точно не использовать?'), run: () => deeds.ban(member.by!, crew.id) }),
    ]
  }

  function dutiesOf(crew: string, role: string): string | undefined {
    const own = (graph.sources ?? []).filter(source => source.crew === crew && source.who === role)
    return own.length ? tr`Уже есть: ${own.map(({ name }) => name).join(', ')}` : undefined
  }

  function sourceItems() {
    const source = graph.sources?.find(({ id, crew }) => `${crew}/source:${id}` === first), crew = crewOf(source?.crew)
    if (!source || !crew) return undefined
    const { id, name, state, words, pausedAll, waits } = source, off = state === 'off'
    return { title: `${name}, ${crew.name}`, groups: [
      [
        { text: lookNow(source.type), hint: words.charAt(0).toUpperCase() + words.slice(1), ...(state === 'locked' ? { off: CLOSED } : off && { off: pausedAll ? ALL_PAUSED : tr('На паузе') }), run: () => deeds.look(id) },
        ...waiting(crew.inbox.filter(({ id }) => id === waits)),
        { text: off ? tr('Снять паузу') : tr('Пауза'), ...(pausedAll ? { off: ALL_PAUSED } : !off && { hint: tr('Взятая задача доделается') }), run: () => deeds.pause(id, off) },
      ],
      [{ text: tr('Настроить'), run: () => deeds.open(first) }, { text: tr`Команда «${crew.name}»`, more: () => crewItems(crew) }],
      [{ text: tr('Убрать дело'), hint: tr('Взятые задачи останутся у команды'), ask: tr('Точно убрать?'), run: () => deeds.drop(id) }],
    ] }
  }

  // Files stay, and all the rest is lost for good.
  function lost({ id, inbox }: GraphCrew): string {
    const duties = (graph.sources ?? []).filter(({ crew }) => crew === id).map(({ name }) => name), tickets = inbox.filter(({ asks }) => asks === 'start').map(({ key, title }) => key ?? title)
    return [tr('Файлы проекта останутся'), duties.length && tr`Постоянные дела удалятся: ${duties.join(', ')}`, tickets.length && tr`Невзятое забудется: ${tickets.join(', ')}`].filter(Boolean).join('. ')
  }

  function crewItems(crew: GraphCrew): Item[][] {
    const { id, task, inbox } = crew, last = lastResult(crew)
    const free = graph.crews.filter(other => other.id !== id && !['from', 'to'].every(end => graph.links.some(link => link[end as 'from'] === id && [link.from, link.to].includes(other.id))))
    const areas = graph.areas ?? []
    return [
      some<Item>(
        { text: tr('Дать задачу'), quick: true, ...(crew.locked ? { off: CLOSED } : isLive(crew) && { hint: tr('Встанет в очередь') }), run: () => deeds.task([id]) },
        ...waiting(inbox),
        last && { text: tr('Последний итог'), run: () => deeds.result(last) },
      ),
      some<Item>(
        free.length > 0 && { text: tr('Связать с…'), more: () => [free.map(other => ({ text: other.name, ...(!other.locked !== !crew.locked && { hint: SHUTS, ask: tr('Точно связать?') }), run: () => deeds.link([[id, other.id]]) }))] },
        graph.crews.length > 1 && { text: tr('Обвести с другими…'), ...(areas.length ? { more: () => [
          areas.map(area => ({ text: area.name, on: area.crews.includes(id), run: () => deeds.fillArea(area.id, area.crews.includes(id) ? area.crews.filter(other => other !== id) : [...area.crews, id]) })),
          [{ text: tr('Новая обводка…'), run: () => deeds.newArea([id]) }],
        ] } : { run: () => deeds.newArea([id]) }) },
      ),
      [{ text: tr('Настройки команды'), run: () => deeds.crewSettings(id) }, { text: tr('Добавить роль…'), hint: tr('Например, тестировщик или дизайнер'), run: () => deeds.newRole(id) }, { text: tr('Откуда брать задачи…'), hint: tr('Jira, расписание или агент, который следит сам'), ...(crew.locked && { off: CLOSED }), run: () => deeds.duty(id) }, { text: tr('Расставить заново'), hint: tr('Найдёт этой команде место сам'), run: () => deeds.rearrange(id) }, { text: tr('Открыть папку'), key: 'Finder', run: () => deeds.show(id) }],
      some<Item>(
        ...goingOn(crew),
        task && OVER.includes(task.state) && !task.undone && task.accepted !== 'branch' && !goalOfPart(graph, task.id) && !inbox.some(item => item.id === task.id)
          && { text: tr('Вернуть как было'), hint: tr('Файлы, как до последней задачи'), ask: tr('Точно вернуть файлы?'), run: () => deeds.undo(task.id) },
        { text: tr('Убрать команду с графа'), ask: tr('Точно убрать?'), run: () => deeds.remove(id),
          ...(activeGoals(graph).some(({ crews }) => crews.includes(id)) ? { off: tr('Участвует в общем деле. Сначала закончите его или отклоните') } : isLive(crew) || crew.queued ? { off: tr('Сначала остановите её задачи') } : inbox.some(({ asks }) => asks === 'answer') ? { off: tr('Сначала ответьте на её вопрос или откажитесь от этой работы') }
            : inbox.some(({ asks }) => !asks) ? { off: tr('Сначала примите или отклоните её работу') } : { hint: lost(crew) }) },
      ),
    ]
  }

  function aiItems(ai: Resource): Item[][] {
    return [
      some<Item>(
        { text: tr('Новый проект с этим ИИ'), run: () => deeds.project(undefined, [ai.id]) },
        graph.crews.length > 0 && { text: tr('Взять в команду…'), more: () => [graph.crews.map(crew => ({ text: crew.name, ...(crew.locked && { off: CLOSED }), more: () => rolesFor(ai.id, crew.id, deeds, ownRoles(crew)) }))] },
      ),
      some<Item>(
        { text: tr('Подробнее'), run: () => deeds.open(first) },
        { text: tr('Проверить сейчас'), hint: tr('Уйдёт один короткий запрос'), run: () => deeds.probe(ai.id) },
        ai.state === 'down' && { text: ai.until ? tr('Снять паузу') : tr('Проверить вход ещё раз'), hint: ai.short, run: () => deeds.heal(ai.key) },
      ),
      [{ text: tr('Не использовать нигде'), ask: tr('Точно не использовать?'), run: () => deeds.ban(ai.id) }],
    ]
  }

  function serviceItems() {
    const ais = graph.spare.ais.filter(({ id }) => ids.includes(`resource:${id}`))
    if (!ais.length) return undefined
    const down = ais.find(({ state }) => state === 'down')
    const provider = ais.every(({ id }) => id.startsWith('model:')) && ais[0]!.id.slice('model:'.length).split('/')[0]
    return { title: ais[0]!.service ?? ais[0]!.name, groups: [
      [projectWith(ais.map(({ id }) => id))],
      some<Item>(down && { text: down.until ? tr('Снять паузу') : tr('Проверить ещё раз'), hint: down.short, run: () => deeds.heal(down.key) },
        provider && { text: tr('Не использовать нигде'), ask: tr('Точно не использовать весь сервис?'), run: () => deeds.ban(`provider:${provider}`) }),
    ] }
  }

  function projectWith(ais: string[]): Item {
    return { text: ais.length === 1 ? tr('Новый проект с этим ИИ') : tr('Новый проект с этими ИИ'), ...(ais.length > 1 && { hint: tr('Работать будут только они') }), run: () => deeds.project(undefined, ais) }
  }

  function linkItems() {
    const links = graph.links.filter(({ id }) => ids.includes(id)), [link] = links
    if (!link) return undefined
    const { from, to } = link, two = links.length > 1, all = links.map(({ id }) => id), talk = !links.some(({ quiet }) => quiet)
    return { title: tr`${nameOf(from)} и ${nameOf(to)}`, groups: [
      [
        { text: tr('Знают друг о друге'), on: two, run: () => deeds.ways(links, 'both') },
        ...([[from, to], [to, from]] as [string, string][]).map(([a, b]) => ({ text: tr`Только «${nameOf(b)}» знает о проекте «${nameOf(a)}»`, on: !two && a === from, run: () => deeds.ways(links, [a, b]) })),
      ],
      [
        { text: tr('Разговаривают'), on: talk, ...(!talk && { hint: tr('Только итоги, перед планом') }), run: () => deeds.talk(all, !talk) },
        { text: tr('Сообщения…'), run: () => deeds.words(all) },
      ],
      [{ text: link.note ? tr('Изменить заметку…') : tr('Добавить заметку…'), ...(link.note && { hint: link.note }), run: () => deeds.note(all) }],
      [{ text: tr('Убрать связь'), run: () => deeds.unlink(all) }],
    ] }
  }

  function manyItems() {
    const crews = crewsIn(ids).filter(id => crewOf(id)), ais = aisIn(ids)
    if (crews.length === 1 && !ais.length) return { title: nameOf(crews[0]!), groups: crewItems(crewOf(crews[0])!) }
    if (!crews.length && !ais.length) return undefined
    const all = pairsOf(crews), pairs = all.filter(ends => !ends.every(from => graph.links.some(link => link.from === from && ends.includes(link.to)))), live = crews.map(crewOf).filter(crew => crew && isLive(crew)) as GraphCrew[]
    const locked = crews.filter(id => crewOf(id)!.locked).length, shuts = locked > 0 && locked < crews.length
    const common = goalAvailability(graph, crews, ais)
    return { title: pickedText(ids), groups: [
      some<Item>(crews.length > 0 && { ...taskForAll(crews), quick: true },
        crews.length > 1 && { text: tr('Общее дело'), quick: true, ...(!common.ok && { off: common.why }), run: () => deeds.goal(crews) },
        crews.length > 1 && { text: tr('Сказать всем…'), hint: tr('Услышат те, кто сейчас работает'), ...(!live.length && { off: tr('Сейчас никто из них не работает') }), run: () => deeds.tell(crews) }, ais.length > 0 && { ...projectWith(ais), quick: true }),
      some<Item>(
        all.length > 0 && { text: tr('Связать между собой'), ...(!pairs.length && { off: tr('Уже знают друг о друге') }), hint: crews.length > 2 ? tr`Каждую с каждой, ${plural(pairs.length, tr('новая связь'), tr('новые связи'), tr('новых связей'))}` : tr('Будут знать о делах друг друга'), ...(shuts && { hint: tr('Закрытый проект закроет и остальные'), ask: tr('Точно связать?') }), run: () => deeds.link(pairs) },
        crews.length > 0 && { text: tr('Обвести и назвать…'), quick: true, run: () => deeds.newArea(crews) },
      ),
      some<Item>(
        live.length > 0 && { text: tr('Остановить работу'), hint: tr`Сейчас ${live.length === 1 ? tr('работает') : tr('работают')} ${plural(live.length, tr('команда'), tr('команды'), tr('команд'))}`, ask: tr`Остановить ${plural(live.length, tr('команду'), tr('команды'), tr('команд'))}?`, run: () => deeds.stop(live.map(({ task }) => task!.id)) },
        { text: tr('Снять выделение'), key: 'Esc', run: deeds.unpick },
      ),
    ] }
  }
}

/** The roles that the owner has made for a crew, each once, though it may have several circles. */
export const ownRoles = ({ members }: GraphCrew): [title: string, role: string][] => [...new Map(members.flatMap(({ own, title }) => own === undefined ? [] : [[own, title] as const]))].map(([role, title]) => [title, role])

/** What an AI would do in the crew. */
export const rolesFor = (ai: string, crew: string, deeds: Pick<Deeds, 'assign'>, own: [title: string, role: string][] = []): Item[][] => [
  [[tr('Ведущим'), 'lead'], [tr('Исполнителем'), 'builder'], [tr('Проверяющим'), 'reviewer'], ...own.map(([title, role]) => [tr`Роль «${title}»`, role])].map(([text, role]) => ({ text, run: () => deeds.assign(ai, crew, [role!]) })),
  [{ text: tr('На всю работу'), run: () => deeds.assign(ai, crew, [...ALL, ...own.map(([, role]) => role)]) }],
]

export const pickedText = (ids: string[]): string => {
  const crews = crewsIn(ids).length, ais = aisIn(ids).length
  return some<string>(crews > 0 && plural(crews, tr('команда'), tr('команды'), tr('команд')), ais > 0 && tr`${ais} ИИ`).join(tr(' и '))
}
