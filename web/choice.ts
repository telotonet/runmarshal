import { english, tr } from './language.ts'
import type { Ais, GraphMember, PlanModels, RoleId, Settings } from '../src/types.ts'
import { act, el, type Child } from './parts.ts'
import { count, origin, type Form, type Host } from './settings.ts'

// How baton chooses AIs: what matters more to the owner, who would work now and why.

type Knob = Ais['choice']
export const KNOBS: Record<Knob, [string, string]> = {
  save: [tr('Экономно'), tr('Самый дешёвый из тех, кто справится. Сильных зовёт только на сложное.')],
  wise: [tr('Разумно'), tr('Простое отдаёт дешёвым, сложное сильным. За небольшую доплату берёт того, кто лучше.')],
  best: [tr('Лучшее'), tr('Берёт самых сильных, на цену почти не смотрит.')],
  off: [tr('По очереди'), tr('Не подбирает. Работу берёт первый свободный из очереди.')],
}
const ROLE = { lead: tr('Ведёт'), easy: tr('Простое'), normal: tr('Обычное'), hard: tr('Сложное'), reviewer: tr('Проверяет') }
const FRESH = 5000

const dollars = (usd: number, about?: true, near = tr('около')) => !usd && !about ? tr('бесплатно') : usd < 0.01 ? tr('меньше $0,01') : `${about ? `${near} ` : ''}$${usd.toFixed(2).replace('.', ',')}`
const day = (at: number) => new Date(at).toLocaleDateString(english ? 'en-GB' : 'ru', { day: 'numeric', month: 'long' })
const source = (at: number | undefined, from = tr('Artificial Analysis, через OpenRouter')) => at === undefined ? '' : tr`Оценки за код и цены: ${from}, ${day(at)}.`
export const about = ({ code, usd, about, plan, trains }: { code?: number, usd?: number, about?: true, plan?: true, trains?: true }) =>
  [code !== undefined && tr`оценка ${Math.round(code)}`, plan ? tr('подписка') : usd !== undefined && dollars(usd, about), trains && tr('учится на запросах')].filter(Boolean).join(', ')

/** Who would do what, in one short line each. */
export const whoWorks = ({ who }: Ais): HTMLElement => who.length ? el('ul', 'queue brief', ...who.map(({ role, level, name, why, ...price }) => {
  const row = el('li', '', el('span', 'place', ROLE[level ?? role as 'lead']), el('span', '', el('b', '', name), el('span', 'small', about(price))))
  row.title = why
  return row
})) : el('p', 'small', tr('Сейчас никто не свободен.'))

/** What one task may cost, for a work that nobody watches. */
export const spentLimit = (money: number) => money ? tr`Одна задача тратит не больше ${dollars(money)}, подписки не считаются.` : tr('Предела денег на задачу нет, его ставят в настройках команды.')
// The work of a subscription is not in this sum, so zero does not mean that everybody here was free.
export const spentText = ({ usd, about, unknown }: NonNullable<GraphMember['cost']>) => !unknown ? usd || about ? tr`потрачено ${dollars(usd, about, tr('примерно'))}` : tr('по ключам ничего не потрачено')
  : usd ? tr`потрачено ${dollars(usd, about, tr('примерно'))} и ещё неизвестно сколько: не у всех моделей есть цена` : tr('сколько потрачено, неизвестно: у модели нет цены')

/** On the panel of a member: why this AI and what it has cost. */
export function because({ pick, cost }: GraphMember, ratedAt?: number): Child[] {
  if (!pick && !cost) return []
  const { why = '', code, plan } = pick ?? {}
  const facts = [code !== undefined && tr`Оценка за код ${Math.round(code)}`, plan ? tr('работает по подписке') : cost ? spentText(cost)
    : pick?.usd !== undefined && (pick.usd || pick.about ? tr`обычно стоит ${dollars(pick.usd, pick.about)}` : tr('бесплатно'))].filter(Boolean).join(', ')
  return [el('h3', '', tr('Почему он')), why && el('p', '', why), facts && el('p', 'small', facts), code !== undefined && el('p', 'small', source(ratedAt))]
}

// ---------- who would work now ----------

// The panel is drawn anew at any change, so the answer is kept outside of it.
const known = new Map<string, { answer: Ais, at: number }>()
const read = async (host: Host, crew: string): Promise<Ais> => {
  const answer = await host.api(`/api/ais?crew=${encodeURIComponent(crew)}`)
  known.set(crew, { answer, at: Date.now() })
  return answer
}
/** Shows what is known at once and asks when that is old. */
function live(form: Form, node: HTMLElement, show: (ais: Ais) => Child[]): HTMLElement {
  const { host } = form, crew = form.crew!
  const draw = (ais: Ais) => node.replaceChildren(...show(ais).filter(Boolean) as Node[])
  const old = known.get(crew)
  if (old) draw(old.answer)
  else node.append(el('p', 'small', tr('Смотрю, кто свободен…')))
  if (!old || Date.now() - old.at > FRESH) void read(host, crew).then(draw, error => { if (!old) node.replaceChildren(el('p', 'small', tr`Не получилось узнать: ${error.message}`)) })
  return node
}

const isUsual = ({ roles }: Settings, role: string): role is RoleId => Object.hasOwn(roles, role)
/** What this crew itself has set for one of the three or for a role that the owner has made. */
export const ownQueue = (settings: Settings, role: string): string[] | undefined => isUsual(settings, role) ? settings.roles[role].own.agents : settings.made?.find(({ id }) => id === role)?.agents
const queueOf = (settings: Settings, role: string) => ownQueue(settings, role) ?? (isUsual(settings, role) ? settings.roles[role].common.agents : undefined)
const same = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id))

/** The queue with this AI in front. Who had no place there gets none. */
export const pinned = (settings: Settings, role: string, ai: string): string[] => [ai, ...(queueOf(settings, role) ?? settings.team).filter(id => id !== ai)]

/** What a pin of this crew stands on: the few chosen for the whole crew, or null when baton chooses among all. */
export function unpinned({ roles, team }: Settings, role: string): string[] | null {
  const [few, ...others] = (Object.keys(roles) as RoleId[]).filter(other => other !== role).map(other => roles[other].own.agents)
  return few && others.every(queue => queue && same(queue, few)) && team.some(id => !few.includes(id)) ? few : null
}

/** Whether this queue is no pin but those few who alone work in this crew. */
export const onlyFew = (settings: Settings, role: string): boolean => {
  const few = unpinned(settings, role)
  return Boolean(few && same(few, ownQueue(settings, role) ?? []))
}

type Row = Omit<Ais['who'][number], 'role'> & { role: string, title?: string }
function lineUp(form: Form): HTMLElement {
  const { data } = form, { roles, made = [] } = data
  const save = (role: string, agents: string[] | null, done: string) => { known.delete(form.crew!); return form.save({ roles: { [role]: { agents } } }, done) }
  const few = Object.keys(roles).every(role => onlyFew(data, role)) ? roles.lead.own.agents : undefined
  const nameOf = (id: string) => data.agents.find(agent => agent.id === id)?.name ?? id
  const freed = few && act(tr('Снова брать всех'), 'back', () => {
    known.delete(form.crew!)
    return form.save({ roles: Object.fromEntries([...Object.keys(roles), ...made.map(({ id }) => id)].map(role => [role, { agents: null }])) }, tr('RunMarshal снова выбирает из всех'))
  })
  if (freed) freed.id = 'set-few-free'
  // The service tells only of the three. Whoever has no queue of his own is chosen like a builder, or like the reviewer if he only looks.
  const alike = (who: Ais['who'], { id, looks }: Settings['made'][number]) => {
    const [first] = ownQueue(data, id)?.filter(id => data.agents.some(agent => agent.id === id && !agent.why)) ?? []
    if (first) return { ai: first, name: nameOf(first), why: tr('Стоит в очереди, которая задана для этой роли') }
    // Hands put by the owner on another role say nothing of this one.
    const usual = looks ? 'reviewer' : 'builder', like = queueOf(data, usual) ? undefined : who.find(({ role, level }) => role === usual && (level === undefined || level === 'normal'))
    return like ?? { ai: '', name: tr('Подберёт baton'), why: tr('Когда дойдёт до его работы') }
  }
  return live(form, el('div', 'field lineup'), ({ who, offers, source: from, ratedAt }) => [
    few && el('p', 'origin', tr`Здесь работают только: ${few.map(nameOf).join(', ')}`, freed),
    el('p', 'label', tr('Кто сделает, если дать задачу сейчас')),
    who.length ? el('ul', 'queue', ...[...who, ...made.map(role => ({ ...alike(who, role), role: role.id, level: undefined, title: role.title }))].map(({ role, level, ai, name, why, title, ...price }: Row) => {
      const held = queueOf(data, role) !== undefined, few = unpinned(data, role)
      // One queue is for all the parts, so a builder is pinned by the ordinary ones.
      const pin = ai && (level === undefined || level === 'normal') && !onlyFew(data, role) && act(held ? tr('Снова подбирать') : tr('Закрепить'), 'back', () => held
        ? save(role, few, few ? tr('Закрепление снято') : tr('RunMarshal снова подбирает сам')) : save(role, pinned(data, role, ai), tr`${name} закреплён${level ? tr(' за всеми частями') : ''}`))
      if (pin) { pin.id = `set-pin-${role}`; pin.setAttribute('aria-label', `${pin.textContent}: ${name}`) }
      return el('li', '', el('span', 'place', title ?? ROLE[level ?? role as 'lead']), el('span', '', el('b', '', name), about(price) && el('span', 'small', about(price)), el('span', 'small', why)), pin)
    })) : el('p', 'small', tr('Сейчас никто не свободен.')),
    el('p', 'small', ratedAt === undefined ? tr('Оценок моделей пока нет, поэтому работают по порядку очереди.') : tr`${source(ratedAt, from)} Цена за часть такого размера, это прикидка.`),
    offers.length > 0 && form.fold('offers', tr`Из кого выбирает: ${offers.length}`, () => [el('ul', 'rows offers', ...offers.map(({ name, code, general, now, ...price }) =>
      el('li', now ? 'off' : '', el('span', '', el('b', '', name), el('span', 'small', [about({ code, ...price }), code === undefined && tr('оценки за код нет'), now && tr`занят, вернётся ${now}`].filter(Boolean).join(', '))))))]),
  ])
}

/** Whether the free ones go first. The second tick has a sense only with the first. */
function free(form: Form): HTMLElement {
  const { data, crew } = form, { usual, common, own } = data
  const mine = crew === undefined ? common : own, base = crew === undefined ? usual : { ...usual, ...common }
  const row = (key: 'freeFirst' | 'freeTrains', title: string) => {
    const box = el('input')
    box.type = 'checkbox'
    box.id = `set-${key}`
    box.checked = mine[key] ?? base[key]
    // The leave to learn from the code goes with the first tick, or it would come back unseen with the next one.
    box.onchange = async () => { known.clear(); if (!await form.save({ limits: { [key]: box.checked, ...(key === 'freeFirst' && !box.checked && mine.freeTrains !== undefined && { freeTrains: null }) } })) box.checked = !box.checked }
    return el('label', 'permit-row', box, title)
  }
  const on = mine.freeFirst ?? base.freeFirst
  const said = !base.freeFirst ? tr('нет') : base.freeTrains ? tr('да, и те, что учатся') : tr('да')
  return el('div', 'field', row('freeFirst', tr('Сначала бесплатные')),
    el('p', 'small', tr('Простые и обычные части сперва достаются бесплатным моделям, пока у них есть лимит. Не справились: работу берёт ИИ сильнее. Сложное, план и проверка как раньше.')),
    on && queueOf(data, 'builder') !== undefined && el('p', 'small', tr('Сейчас не действует: исполнители закреплены руками.')),
    on && row('freeTrains', tr('И те, что учатся на запросах')),
    on && el('p', 'small', tr('Их сервисы могут сохранять ваш код и учить на нём модели.')),
    origin(form, 'set-freeFirst', mine.freeFirst !== undefined || mine.freeTrains !== undefined, said, () => { known.clear(); return form.save({ limits: { freeFirst: null, freeTrains: null } }) }))
}

/** The knob, the limit of money and, for one crew, who would work now. */
export function choice(form: Form): HTMLElement {
  const { data: { usual, common, own }, crew } = form
  const mine = (crew === undefined ? common : own).choice, base = crew === undefined ? usual.choice : common.choice ?? usual.choice
  const now = mine ?? base
  const save = (choice: Knob | null) => { known.clear(); return form.save({ limits: { choice } }) }
  const group = el('div', 'choice', ...(Object.keys(KNOBS) as Knob[]).map(knob => {
    const node = act(KNOBS[knob][0], 'pick', () => save(knob))
    node.id = `set-choice-${knob}`
    node.setAttribute('aria-pressed', String(knob === now))
    return node
  }))
  group.role = 'group'
  group.ariaLabel = tr('Как подбирать ИИ')
  return el('div', 'pickings',
    el('div', 'field', el('p', 'label', tr('Как подбирать ИИ')), group, el('p', 'small', KNOBS[now][1]),
      origin(form, `set-choice-${now}`, mine !== undefined, KNOBS[base][0].toLowerCase(), () => save(null))),
    free(form), count(form, 'money'),
    crew !== undefined && !form.data.crew?.closed && lineUp(form))
}

/** Single models for a queue: "service/model" is as good there as an agent. */
export const singles = (form: Form, taken: string[], add: (ai: string) => Promise<unknown>): HTMLElement =>
  live(form, el('div', 'choice'), ({ offers }) => offers.filter(({ ai }) => !taken.includes(ai) && !form.data.agents.some(({ id }) => id === ai)).map(({ ai, name, code, ...price }) => {
    const node = act('', 'pick', () => add(ai))
    node.id = `set-single-${ai}`
    node.append(name, el('span', 'small', about({ code, ...price })))
    return node
  }))

// ---------- for all crews ----------

let plans: { answer: PlanModels[], at: number } | undefined

/** Which models of a subscription may be chosen, and whether the marks may be asked for. */
export function sources(form: Form): HTMLElement {
  const { host, data: { usual, common } } = form
  const box = el('input')
  box.type = 'checkbox'
  box.id = 'set-ratings'
  box.checked = common.ratings ?? usual.ratings
  box.onchange = async () => { if (!await form.save({ ratings: box.checked ? null : false }, tr('Сохранено'))) box.checked = !box.checked }
  const asking = el('div', 'field', el('label', 'permit-row', box, tr('Раз в день узнавать оценки и цены моделей')),
    el('p', 'small', tr('Берёт открытый каталог openrouter.ai. О вас и ваших проектах ничего не отправляет.')))
  const list = el('div', '', asking, el('p', 'small', tr('Спрашиваю у Codex и Claude, это несколько секунд…')))
  const show = (answer: PlanModels[]) => list.replaceChildren(asking, ...answer.map(({ agent, name, own, on, models, error }) => el('div', 'field',
    el('p', 'label', name), el('p', 'small', error ?? (own ? tr`Обычно работает ${own}. Отметьте, что ещё можно брать` : tr('У него не названа модель, поэтому подобрать его нельзя'))),
    ...(own ? models : []).map(({ id, code }) => {
      const box = el('input')
      box.type = 'checkbox'
      box.id = `set-plan-${agent}-${id}`
      box.checked = on.includes(id)
      box.onchange = async () => {
        const next = box.checked ? [...on, id] : on.filter(model => model !== id)
        plans = undefined
        known.clear()
        if (!await form.save({ models: { [agent]: next } })) box.checked = !box.checked
      }
      return el('label', 'permit-row', box, el('span', '', id, code !== undefined && el('span', 'small', tr`оценка ${Math.round(code)}`)))
    }))))
  if (plans && Date.now() - plans.at < 60_000) show(plans.answer)
  else void host.api('/api/plans').then((answer: PlanModels[]) => { plans = { answer, at: Date.now() }; show(answer) }, error => list.replaceChildren(el('p', 'small', tr`Не получилось узнать: ${error.message}`)))

  return list
}
