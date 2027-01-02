import { tr } from './language.ts'
import { button, el, sure } from './parts.ts'
import type { Child } from './parts.ts'
import { soon } from './marshal-chat.ts'
import { area, choose, clock, connect, date, day, empty, field, forget, head, input, main, quiet, rich, strip, tick, typed, write } from './marshal-parts.ts'
import type { Host } from './marshal-parts.ts'
import { newKey } from './marshal-you.ts'
import type { Item } from '../src/registry.ts'
import type { Desk, ServiceType } from '../src/services.ts'
import type { CrewSkills } from '../src/types.ts'

// Quieter pages: the schedule, the memory, keys and services, skills.

// ---------- schedule ----------

export function timeView(host: Host): Child[] {
  const rows = soon(host), now = Date.now(), day24 = rows.filter(({ at }) => at < now + 86400_000), { crews } = host.office
  const ruler = el('div', 'ruler')
  for (let hour = 0; hour <= 24; hour += 3) { const mark = el('span', '', clock(new Date(now).setMinutes(0, 0, 0) + hour * 3600_000)); mark.style.left = `${hour / 24 * 100}%`; ruler.append(mark) }
  for (const { at, title, kind } of day24) { const dot = el('i', kind); dot.style.left = `${Math.max(0, (at - new Date(now).setMinutes(0, 0, 0)) / 864000)}%`; dot.title = `${clock(at)} ${title}`; ruler.append(dot) }
  const { report } = host.office, set = (body: object) => host.attempt(() => host.api('/api/report', 'PATCH', body))
  const sources = host.graph.sources ?? [], order = async () => host.attempt(async () => {
    const { message, source, task } = await host.api('/api/orders', 'POST', { crew: typed('order-crew', crews[0]?.id), text: typed('order-text') })
    if (source || task) forget('order-text')
    host.tell(message)
  })
  return [head(tr('Расписание'), tr('Всё, что запускается само: дела команд, cron и launchd этого Мака, проверки сервисов и сводка чата.')),
    crews.length > 0 && el('section', 'order', field(tr('Новое регулярное дело'), input('order-text', '', { hint: tr('По будням в 09:00 проверяй, что сборка зелёная') })), field(tr('Команда'), choose('order-crew', crews.map(({ id, name }) => [id, name]))), main(tr('Завести'), order)),
    rows.length > 0 && el('section', 'part', el('h2', '', tr('Ближайшие сутки')), ruler),
    el('section', 'part', el('h2', '', tr('Отчёт Маршала')), el('div', 'card', tick('report-on', tr('Рассказывать каждый день'), report.on, on => void set({ on }), tr('Что сделали агенты, что застряло и что ждёт вас. Придёт в разговор с Маршалом')),
      report.on && el('div', 'pair', field(tr('Во сколько'), (() => { const box = input('report-at', report.at, { type: 'time' }); box.onchange = () => void set({ at: box.value }); return box })()),
        field(tr('О чём рассказать'), (() => { const box = input('report-text', report.text ?? '', { hint: tr('Например: только про магазин и бота') }); box.onchange = () => void set({ text: box.value }); return box })())))),
    el('section', 'part', el('h2', '', tr('Дела команд')), ...sources.map(source => {
      const on = source.state !== 'off', url = `/api/sources/${encodeURIComponent(source.id)}`
      return el('div', 'line', strip({ state: source.state === 'error' ? 'bad' : source.waits ? 'you' : on ? 'wait' : 'next', sign: on && source.nextAt ? day(source.nextAt) : tr('пауза'), title: source.name, note: [crews.find(({ id }) => id === source.crew)?.name, source.how, source.note].filter(Boolean).join(' · '), open: () => host.open({ kind: 'crew', id: source.crew }) }),
        quiet(tr('Сейчас'), () => host.attempt(async () => host.tell((await host.api(`${url}/check`, 'POST', {})).message))), quiet(on ? tr('Пауза') : tr('Включить'), () => host.attempt(() => host.api(url, 'PATCH', { enabled: !on }))))
    }), !sources.length && el('p', 'none', tr('Пока ничего. Напишите выше или попросите Маршала: он поймёт обычные слова.'))),
    host.office.jobs.length > 0 && el('section', 'part', el('h2', '', tr('Этот Мак')), ...host.office.jobs.map(({ name, from, how, what, nextAt }) => strip({ state: 'next', sign: nextAt ? day(nextAt) : from, title: name, note: `${from} · ${how} · ${what}` })))]
}

// ---------- memory ----------

let memory: Item[] | undefined, memoryAt = 0
const MEMORY = ['decision', 'preference', 'note', 'goal'], KIND: Record<string, string> = { decision: tr('Решение'), preference: tr('Правило'), note: tr('Заметка'), goal: tr('Цель') }
export const staleMemory = () => { memoryAt = 0 }
export function memoryView(host: Host): Child[] {
  if (Date.now() - memoryAt > 30_000) { memoryAt = Date.now(); void host.api('/api/registry').then(({ rows }) => { memory = rows; host.draw() }, () => {}) }
  const { digest, digests, ai, services, crews } = host.office, find = typed('memory-find').toLowerCase()
  const rows = (memory ?? []).filter(({ kind, archived, name, fields, aliases }) => !archived && MEMORY.includes(kind) && (!find || [name, ...aliases, ...Object.values(fields)].join(' ').toLowerCase().includes(find))).sort((a, b) => b.updated - a.updated)
  const box = input('memory-find', '', { hint: tr('Тикет, сервис, человек, слово'), type: 'search' }), chat = services.some(({ type }) => type === 'rocketchat'), set = (body: object) => host.attempt(() => host.api('/api/digest', 'PATCH', body))
  box.ariaLabel = tr('Найти в памяти')
  box.addEventListener('input', host.draw)
  const today = digests[0]
  return [head(tr('Память'), tr('Что знают все команды: решения, договорённости и то, что важного было в рабочем чате. Подходящее само попадает в каждую задачу.')),
    el('div', 'two', el('section', 'part', el('header', '', el('h2', '', tr('Записи')), box),
      el('div', 'order', field(tr('Запомнить'), input('memory-new', '', { hint: tr('Например: релизы только по вторникам') })), main(tr('Сохранить'), () => host.attempt(async () => {
        await host.api('/api/registry', 'POST', { op: 'upsert', id: `said-${crypto.randomUUID().slice(0, 12)}`, kind: 'note', name: typed('memory-new').slice(0, 180), fields: {}, reason: 'Со страницы' })
        forget('memory-new')
        staleMemory()
      }))),
      ...rows.slice(0, 60).map(row => el('article', 'fact', el('div', '', el('p', '', row.fields['что'] ?? row.name), el('small', '', [KIND[row.kind], row.fields['где'], row.fields['кто'], row.fields['тикеты'], day(row.updated)].filter(Boolean).join(' · '))), sure(tr('Забыть'), tr('Точно?'), () => host.attempt(async () => { await host.api('/api/registry', 'POST', { op: 'upsert', id: row.id, version: row.version, archived: true }); staleMemory() })))),
      memory && !rows.length && el('p', 'none', find ? tr('Ничего не нашлось.') : tr('Пока пусто. Память пополняется сама: из чата, из задач и с ваших слов.'))),
    el('section', 'part', el('h2', '', tr('Рабочий чат')),
      chat ? el('div', 'card', tick('digest-on', tr('Читать переписку раз в день'), digest.on, on => void set({ on, ...(on && { ai: typed('digest-ai', digest.ai) || ai.now }) }), tr('Важное становится памятью, остальное забывается через две недели')),
        el('div', 'pair', field(tr('Кому можно читать'), choose('digest-ai', [['', tr('Никому')], ...ai.all.map(({ ai, name }): [string, string] => [ai, name])], digest.ai ?? '', value => void set({ ai: value, ...(!value && { on: false }) }))), field(tr('Во сколько'), (() => { const box = input('digest-at', digest.at, { type: 'time' }); box.onchange = () => void set({ at: box.value }); return box })())),
        field(tr('Чья это память'), choose('digest-crew', [['', tr('Всех команд')], ...crews.map(({ id, name }): [string, string] => [id, name])], digest.crew ?? '', crew => void set({ crew }))),
        field(tr('Не читать комнаты'), (() => { const box = input('digest-skip', digest.skip.join(', '), { hint: tr('через запятую') }); box.onchange = () => void set({ skip: box.value.split(',').map(name => name.trim()).filter(Boolean) }); return box })()),
        digest.ai && el('div', 'acts', quiet(tr('Прочитать сейчас'), () => host.attempt(() => host.api('/api/digest', 'POST'), tr('Прочитано')))))
        : empty(tr('Чат не подключён'), tr('Подключите Rocket.Chat, и договорённости из переписки сами попадут в память и в задачи.'), button(tr('Подключить'), 'main', () => connect(host, 'rocketchat'))),
      today && el('article', 'digest', el('h3', '', day(today.at)), today.error ? el('p', 'wrong', today.error) : rich(today.text), today.todo.length > 0 && el('div', 'todo', el('b', '', tr('Ждут от вас')), el('ul', '', ...today.todo.map(item => el('li', '', item))))),
      digests.length > 1 && el('details', '', el('summary', '', tr('Прошлые дни')), ...digests.slice(1, 15).map(({ at, text }) => el('article', 'digest', el('h3', '', day(at)), rich(text))))))]
}

// ---------- keys and services ----------

const ABOUT: Record<ServiceType | 'jira', [does: string, where: string]> = {
  jira: [tr('Тикеты, комментарии и статусы'), tr('Профиль → Personal Access Tokens')], gitlab: [tr('MR, ревью, сборки и выкатки'), tr('Preferences → Access tokens, права api')],
  rocketchat: [tr('Переписка и сообщения от вас'), tr('Мой аккаунт → Токены личного доступа')], desk: [tr('Обращения в поддержку'), tr('Тот же токен, что и для Jira')],
  loki: [tr('Логи сервисов для наблюдения'), tr('Можно без ключа, если Loki открыт внутри сети')], telegram: [tr('Зовёт вас, когда нужно решение'), tr('Создайте бота у @BotFather')],
}
// What a Service Desk takes is asked of it: nobody knows these numbers by heart.
let desks: { of: string, all?: Desk[], error?: string } | undefined
function deskChoice(host: Host, { id, desk, request }: { id: string, desk?: string, request?: string }): Child {
  if (desks?.of !== id) { const mine: typeof desks = desks = { of: id }; void host.api(`/api/services/${id}/desks`).then(({ desks: all }) => { mine.all = all }, error => { mine.error = error.message }).then(() => host.draw()) }
  const { all, error } = desks
  if (!all) return el('small', error ? 'wrong' : '', error ?? tr('Спрашиваю, какие бывают обращения…'))
  return field(tr('Вид обращения'), choose(`desk-${id}`, [['', tr('Выберите')], ...all.map(({ desk, request, name }): [string, string] => [`${desk} ${request}`, name])], desk && request ? `${desk} ${request}` : '', value => {
    const [desk, request] = value.split(' ')
    if (request) void host.attempt(() => host.api(`/api/services/${id}`, 'PATCH', { desk, request }), tr('Сохранено'))
  }))
}
export function keysView(host: Host): Child[] {
  const { office } = host, types = ['jira', 'gitlab', 'rocketchat', 'loki', 'desk', 'telegram'] as const, adding = typed('service-type') as typeof types[number] | ''
  const name = (type: typeof types[number]) => type === 'jira' ? 'Jira' : office.kinds[type].title
  const gone = (id: string) => sure(tr('Отключить'), tr('Точно?'), () => host.attempt(() => host.api(`/api/services/${id}`, 'DELETE')))
  const form = (type: typeof types[number]) => el('div', 'form', type !== 'telegram' && field(tr('Адрес'), input('service-url', '', { hint: `https://${type === 'rocketchat' ? 'chat' : type === 'desk' ? 'jira' : type}.company.ru` })),
    type === 'rocketchat' && field('User ID', input('service-user'), tr('Показан рядом с токеном при создании')), type === 'telegram' && field(tr('Ваш номер чата'), input('service-chat'), tr('Его скажет бот @userinfobot')),
    type === 'desk' && office.trackers.length > 0 && el('p', 'hint', tr('Оставьте поля пустыми, если Service Desk живёт в вашей Jira: адрес и ключ возьмутся оттуда.')),
    field(type === 'loki' ? tr('Ключ, если нужен') : tr('Токен'), input('service-token', '', { type: 'password' }), ABOUT[type][1]),
    el('div', 'acts', main(tr('Проверить и подключить'), () => host.attempt(async () => {
      const body = Object.fromEntries(['type', 'url', 'token', 'user', 'chat'].map(part => [part, typed(`service-${part}`)]))
      const { message } = await host.api('/api/services', 'POST', body)
      forget('service-')
      host.tell(message)
    })), button(tr('Отмена'), '', () => { forget('service-'); host.draw() })))
  const crews = office.crews
  return [head(tr('Ключи и сервисы'), tr('Ключи лежат в зашифрованном сейфе на этом Маке. Обратно на страницу и в ответы агентов они не попадают.')),
    el('section', 'part', el('h2', '', tr('Сервисы')), el('div', 'cards', ...types.map(type => {
      const rows = type === 'jira' ? office.trackers.map(({ id, host }) => ({ id, url: host, me: '', error: undefined })) : office.services.filter(service => service.type === type)
      return el('article', `card${rows.length ? ' on' : ''}${adding === type || rows.some(({ id }) => typed('renew') === id) ? ' open' : ''}`, el('h3', '', name(type)), el('p', '', ABOUT[type][0]),
        ...rows.map(({ id, url, me, error }) => {
          const { locked = error, until } = office.passes[id] ?? {}, fresh = typed('renew') === id
          return el('div', 'service', el('span', '', url.replace(/^https?:\/\//, ''), me && el('small', '', ` ${me}`)), locked && el('small', 'wrong', locked),
            until && el('small', until - Date.now() < 14 * 86400_000 ? 'wrong' : '', tr`ключ до ${date(until)}`),
            fresh ? el('div', 'form', ...newKey(host, id, () => forget('renew'))) : el('div', 'acts', button(tr('Новый ключ'), 'text', () => { write('renew', id); host.draw() }), gone(id)))
        }),
        ...(type === 'desk' ? office.services.filter(service => service.type === 'desk').map(service => deskChoice(host, service)) : []),
        adding === type ? form(type) : button(rows.length ? tr('Ещё один') : tr('Подключить'), rows.length ? 'text' : '', () => { forget('service-'); write('service-type', type); host.draw() }))
    }))),
    office.phone !== undefined && el('section', 'part', el('h2', '', tr('Маршал в Telegram')), el('div', 'card', tick('phone-on', tr('Писать Маршалу с телефона'), office.phone, on => void host.attempt(() => host.api('/api/phone', 'PATCH', { on })),
      tr('Спрашивать и давать задачи из приложения в Telegram. Рабочие проекты туда не попадают')))),
    el('section', 'part', el('h2', '', tr('Ключи и пароли')), el('div', 'keys', ...office.secrets.filter(({ note }) => note !== 'Для подключения сервиса').map(secret => el('article', 'key', el('div', '', el('b', '', secret.name), el('code', '', `$${secret.env}`), el('small', '', [secret.login, secret.note, day(secret.at)].filter(Boolean).join(' · '))),
      el('div', 'who', el('small', '', tr('Кому доступен')), ...crews.map(({ id, name }) => { const has = secret.crews.includes(id), node = quiet(name, () => host.attempt(() => host.api('/api/secrets', 'POST', { id: secret.id, crews: has ? secret.crews.filter(other => other !== id) : [...secret.crews, id] }))); node.className = `chip${has ? ' on' : ''}`; node.ariaPressed = String(has); return node })),
      sure(tr('Удалить'), tr('Точно удалить?'), () => host.attempt(() => host.api(`/api/secrets/${secret.id}`, 'DELETE')))))),
    el('details', 'card add', el('summary', '', tr('Добавить ключ или пароль')), el('div', 'form', el('div', 'pair', field(tr('Название'), input('key-name', '', { hint: tr('Бот в Telegram') })), field(tr('Имя для агентов'), input('key-env', '', { hint: 'TELEGRAM_TOKEN' }), tr('Переменная окружения, можно не заполнять'))),
      el('div', 'pair', field(tr('Логин'), input('key-login', '', { hint: tr('не обязательно') })), field(tr('Ключ или пароль'), input('key-value', '', { type: 'password' }))), field(tr('Заметка'), input('key-note', '', { hint: tr('Для чего он и до какого числа') })),
      el('div', 'acts', main(tr('Положить в сейф'), () => host.attempt(async () => { await host.api('/api/secrets', 'POST', Object.fromEntries(['name', 'env', 'login', 'value', 'note'].map(part => [part, typed(`key-${part}`)]).filter(([, value]) => value))); forget('key-') }, tr('Лежит в сейфе. Отметьте, каким командам он нужен')))))))]
}

// ---------- skills ----------

let skills: Map<string, CrewSkills> | undefined, asked = '', marking: string | undefined
export function skillsView(host: Host): Child[] {
  const { crews } = host.office, url = (id: string) => `/api/crews/${encodeURIComponent(id)}/skills`
  const now = crews.map(({ id }) => id).join()
  if (asked !== now) { asked = now; void Promise.all(crews.map(async ({ id }) => [id, await host.api(url(id)) as CrewSkills] as const)).then(rows => { skills = new Map(rows); host.draw() }, error => { host.tell(error.message, true) }) }
  const items = new Map([...skills?.values() ?? []].flatMap(({ items }) => items.filter(({ project }) => !project).map(item => [item.id, item] as const)))
  const give = (crew: string, id: string, on: boolean) => host.attempt(async () => {
    const had = skills!.get(crew)!.items.filter(item => item.on && !item.project).map(({ id }) => id)
    skills!.set(crew, await host.api(url(crew), 'PUT', { skills: on ? [...had, id] : had.filter(other => other !== id) }))
  })
  const mark = (crew: string, id: string, kind: string) => host.attempt(async () => { await host.api(`/api/skills/${encodeURIComponent(id)}`, 'PUT', { mark: kind }); marking = undefined; skills!.set(crew, await host.api(url(crew))); await give(crew, id, true); asked = '' })
  const grid = el('div', 'matrix', el('span', 'corner'), ...crews.map(({ name }) => el('b', 'col', name)), ...[...items.values()].flatMap(item => [
    el('div', 'skill', el('b', '', item.name), el('small', '', item.about)),
    ...crews.map(({ id, name }) => {
      const own = skills!.get(id)?.items.find(other => other.id === item.id), key = `${id}:${item.id}`
      if (marking === key) return el('div', 'ask-mark', quiet(tr('Обычный'), () => mark(id, item.id, 'plain')), quiet(tr('Рабочий'), () => mark(id, item.id, 'work')))
      const box = el('input')
      Object.assign(box, { type: 'checkbox', checked: own?.on === true, disabled: !own || (own.why !== undefined && !own.on), title: own?.why ?? '', ariaLabel: `${item.name}: ${name}` })
      box.onchange = () => { if (box.checked && !own?.mark) { marking = key; host.draw() } else void give(id, item.id, box.checked) }
      return el('label', 'cell', box)
    })]))
  grid.style.gridTemplateColumns = `minmax(220px, 1fr) repeat(${crews.length}, minmax(86px, 120px))`
  return [head(tr('Навыки'), tr('Ваши навыки из Claude Code, Codex и OpenCode. Отметьте, какой команде что дать: сама она видит только отмеченное.')),
    !crews.length ? empty(tr('Некому раздавать'), tr('Сначала добавьте проект с командой.'), button(tr('Добавить проект'), 'main', () => host.open({ kind: 'project' })))
      : !skills ? el('p', 'none', tr('Смотрю, какие у вас есть…')) : items.size ? el('div', 'scroll', grid) : empty(tr('Навыков пока нет'), tr('Положите их в ~/.claude/skills или ~/.agents/skills, и они появятся здесь.'))]
}
