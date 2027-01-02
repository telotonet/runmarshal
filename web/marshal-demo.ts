import { tr } from './language.ts'
import type { OfficeView } from '../src/office.ts'
import { STEP_TITLES, TEMPLATES } from '../src/flow.ts'
import type { Flow, Run, StepState, StepType } from '../src/flow.ts'
import type { Word } from '../src/marshal.ts'
import { lacks } from '../src/ready.ts'
import { SERVICES } from '../src/services.ts'
import type { FileDiff, Graph } from '../src/types.ts'

// Invented data for the page of the marshal. It answers the buttons, but only in memory.

const MINUTE = 60_000, HOUR = 60 * MINUTE
const FILES: FileDiff[] = [
  { path: 'src/payments/sum.ts', kind: 'changed', added: 3, removed: 1, lines: ['@@ -12,4 +12,6 @@', ' export function total(rows: Row[]): number {', '-  return rows.reduce((sum, { price }) => sum + price, 0)', '+  // kopecks, never fractions', '+  const cents = rows.reduce((sum, { price }) => sum + Math.round(price * 100), 0)', '+  return cents / 100', ' }'] },
  { path: 'src/payments/sum.test.ts', kind: 'added', added: 4, removed: 0, lines: ['@@ -0,0 +1,4 @@', "+import { total } from './sum.ts'", '+', "+test('0.1 and 0.2 make 0.3', () =>", '+  assert.equal(total([{ price: 0.1 }, { price: 0.2 }]), 0.3))'] },
]

export function officeDemo(graph: () => Graph, tell: (kind: string, id: string, word?: Word) => void, empty = false) {
  const now = Date.now(), at = (minutes: number) => now - minutes * MINUTE, crews = graph().crews.slice(0, 4), [one, two] = [crews[0]?.id ?? 'a', crews[1]?.id ?? 'b']
  const steps = (id: string) => TEMPLATES.find(template => template.id === id)!.steps.map((step, index) => ({ ...step, id: `${id}${index}`, title: tr(step.title), ...(step.type === 'watch' && { probes: [{ kind: 'http' as const, url: 'https://dev.example.com/health' }] }) }))
  const flow = (id: string, name: string, crew: string, more: Partial<Flow> = {}): Flow => ({ id, name, crew, steps: steps(id), auto: false, take: 'ask', most: 3, at: at(9000), ...more })
  const flows = [flow('prod', tr('Тикет до прода'), one, { tracker: 'jira', project: 'PAY', auto: true, lookedAt: at(2) }), flow('answer', tr('Разобраться и ответить'), two, { tracker: 'jira' })]
  const url = 'https://gitlab.example.com/pay/core/-/merge_requests/'
  const run = (id: string, of: Flow, key: string, title: string, state: Run['state'], step: number, note: string, more: Partial<Run> = {}): Run => ({
    id, flow: of.id, crew: of.crew, ticket: { key, title, text: title, url: `https://jira.example.com/browse/${key}`, tracker: 'jira' }, state, steps: of.steps, at: step,
    by: Object.fromEntries(of.steps.slice(0, step + 1).map(({ id }, index): [string, StepState] => [id, index < step ? { ended: at((step - index) * 47), note: tr('готово') } : { since: at(30), note }])),
    facts: [tr('PAY-204 «Новый биллинг»: сейчас на ревью'), tr('В чате «Платежи» Анна: ноль в сумме значит отмену, это не ошибка')], log: [{ at: at(200), text: tr('Взято в работу') }, { at: at(90), text: tr('Сделать: готово'), tone: 'good' }, { at: at(12), text: note }],
    rounds: 0, heard: [], chat: [], createdAt: at(300), updatedAt: at(4), ...more,
  })
  const merge = (iid: number) => ({ iid, url: url + iid, state: 'opened' as const, sha: '', conflicts: false, reviewers: ['ivan'], pipeline: { id: iid, status: 'success', url } })
  const [prod, answer] = flows
  const data: Omit<OfficeView, 'crews' | 'lacks'> = {
    words: [
      { id: '0', at: at(180), by: 'marshal', ai: tr('Магазин мерча'), task: 'r1', text: tr('**Готово: «Починить оплату с телефона».**\n\nКнопка больше не прячется под клавиатурой.') },
      { id: '1', at: at(9), by: 'owner', text: tr('Что с PAY-211? И свяжи сессию про API с той, где витрина') },
      { id: '2', at: at(8), by: 'marshal', ai: 'Opus', text: tr('**PAY-211** на ревью: Иван попросил вынести проверку суммы в отдельную функцию, команда уже правит. Сборка зелёная.\n\nСессии связал, теперь витрина узнает, когда поменяется формат ответа.'), deeds: [{ do: 'link', args: { a: 'Claude Code:s1', b: 'Codex:s2' }, state: 'done', said: tr('сессии связаны и узнают новости друг друга'), open: 'session:Claude Code:s1' }] },
      { id: '3', at: at(3), by: 'owner', text: tr('Загляни в сессию про перенос базы, там всё хорошо?') },
      { id: '4', at: at(2), by: 'marshal', ai: 'Opus', text: tr('Перенос дошёл до конца, но два индекса не создались: не хватило места. Агент остановился и спрашивает, можно ли почистить старые копии.\n\nПредлагаю сначала проверить, что копии есть на втором диске:'), deeds: [{ do: 'write', args: { id: 'OpenCode:s3', text: tr('Сначала проверь, что копии за декабрь есть на втором диске, потом удаляй') }, state: 'offered' }] },
    ],
    ai: { now: 'agent:opus', name: 'Opus', all: [{ ai: 'agent:opus', name: 'Opus', now: '' }, { ai: 'agent:codex', name: 'Codex', now: '' }, { ai: 'model:qwen', name: 'Qwen', now: '' }] },
    flows, runs: [
      run('r1', prod, 'PAY-198', tr('Возврат не виден в истории платежей'), 'done', prod.steps.length, '', { updatedAt: at(900) }),
      run('r2', prod, 'PAY-220', tr('Показать комиссию до оплаты'), 'asks', 0, ''),
      run('r3', prod, 'PAY-215', tr('Повторный платёж при обрыве связи'), 'going', 1, tr('команда работает')),
      run('r4', prod, 'PAY-207', tr('Чеки за прошлый месяц'), 'you', 6, tr('Комментарий в PAY-207: нужно ваше «да»'), { merge: { ...merge(411), state: 'merged' } }),
      run('r8', prod, 'PAY-233', tr('Сумма не округляется в меньшую сторону'), 'you', 2, tr('Открыть MR в pay/api: нужно ваше «да»'), { commit: 'c8' }),
      run('r5', prod, 'PAY-211', tr('Платёж на ноль рублей падает'), 'waits', 3, tr('ждём ревью: ivan, сборка зелёная'), { commit: 'c5', merge: merge(418), wakeAt: now + 4 * MINUTE, rounds: 1 }),
      run('r6', prod, 'PAY-190', tr('Лимиты на переводы между счетами'), 'waits', 8, tr('всё спокойно, проверок 41, ещё 13 ч'), { merge: { ...merge(402), state: 'merged' }, wakeAt: now + 9 * MINUTE }),
      run('r7', answer, 'SUP-31', tr('Почему письма приходят дважды'), 'going', 1, tr('команда работает')),
    ],
    templates: TEMPLATES.map(template => ({ ...template, name: tr(template.name), about: tr(template.about) })), steps: Object.fromEntries(Object.entries(STEP_TITLES).map(([type, title]) => [type, tr(title)])) as Record<StepType, string>,
    out: [{ id: 'o1', run: 'r4', title: tr('Комментарий в PAY-207'), text: tr('Проверено на dev. Наблюдали 4 ч, проверок 25, сбоев нет.\n') + url + '411', post: { kind: 'comment', tracker: 'jira', key: 'PAY-207' }, state: 'asks', at: at(6) },
      { id: 'o2', run: 'r8', title: tr`Открыть MR в ${'pay/api'}`, subject: tr('PAY-233 Сумма не округляется в меньшую сторону'), text: tr('Сумма считалась в рублях с дробью, теперь в копейках. Добавлен тест на спорные значения.'), post: { kind: 'merge', service: 'gl', project: 'pay/api', dir: '', commit: 'c8', branch: 'PAY-233', target: 'main' }, state: 'asks', at: at(3) }],
    unclear: [{ id: 'u1', at: at(14), runs: ['r5', 'r3'], row: { id: 'u1', service: 'rc', room: tr('Платежи'), who: 'ivan', text: tr('глянул твой MR, там тест забыли на отрицательную сумму'), at: at(14), mine: false } }],
    sessions: [
      { id: 'Claude Code:s1', parent: null, source: 'Claude Code', project: 'api', title: tr('Новый формат ответа API'), model: 'opus', agent: '', tool: 'Edit', state: 'busy', updated: at(.3) },
      { id: 'Claude Code:agent-h1', parent: 'Claude Code:s1', source: 'Claude Code', project: 'api', title: tr('Найти тесты для промокодов'), model: 'sonnet', agent: 'Explore', tool: 'Grep', state: 'busy', updated: at(.2) },
      { id: 'Claude Code:agent-h2', parent: 'Claude Code:s1', source: 'Claude Code', project: 'api', title: tr('Проверить округление суммы'), model: 'sonnet', agent: 'general-purpose', tool: 'Bash', state: 'busy', updated: at(.1) },
      { id: 'Claude Code:agent-h3', parent: 'Claude Code:s1', source: 'Claude Code', project: 'api', title: tr('Обновить индекс товаров'), model: 'sonnet', agent: 'general-purpose', state: 'idle', updated: at(6) },
      { id: 'Codex:s2', parent: null, source: 'Codex', project: 'storefront', title: tr('Витрина на новом API'), model: 'gpt', agent: '', state: 'idle', updated: at(7) },
      { id: 'OpenCode:s3', parent: null, source: 'OpenCode', project: 'infra', title: tr('Перенос базы на новый сервер'), model: 'qwen', agent: '', state: 'idle', updated: at(21), asks: tr('Можно удалить копии за декабрь?') },
      { id: 'OpenCode:s4', parent: 'OpenCode:s3', source: 'OpenCode', project: 'infra', title: 'explore', model: 'qwen', agent: 'explore', state: 'idle', updated: at(22) },
      { id: 'Claude Code:s5', parent: null, source: 'Claude Code', project: 'notes', title: tr('Поиск по заметкам'), model: 'sonnet', agent: '', state: 'failed', updated: at(190) },
    ], limited: false,
    pairs: [{ id: 'p1', a: 'Claude Code:s1', b: 'Codex:s2', note: tr('Первая меняет API, вторая на нём строит витрину'), live: true, seen: {}, sent: [], at: at(8) }],
    letters: [
      { id: 'l0', to: 'Claude Code:s1', text: '', by: 'pair', pair: 'p1', state: 'done', at: at(8), doneAt: at(8), read: 48_000, answer: tr('Понял: витрина читает цену из ответа API, предупрежу, когда он поменяется.') },
      { id: 'l1', to: 'Codex:s2', text: '', said: tr('Цена в ответе API теперь в копейках, поле называется **price_minor**.'), by: 'pair', pair: 'p1', state: 'done', at: at(7), doneAt: at(7), read: 62_000, answer: tr('Учту: цена теперь в копейках, поправлю карточку товара.') },
      { id: 'l2', to: 'Claude Code:s1', text: '', said: tr('Витрине нужна ещё валюта: вы оставите поле currency?'), by: 'pair', pair: 'p1', state: 'waits', rides: true, at: at(3) },
    ],
    secrets: [{ id: 'k1', name: tr('Бот в Telegram'), env: 'TELEGRAM_TOKEN', login: '@shop_bot', crews: [one], at: at(8000) }, { id: 'k2', name: tr('Тестовый стенд'), env: 'STAGE_PASSWORD', login: 'qa', note: tr('до 1 марта'), crews: [], at: at(40000) }],
    services: [{ id: 'gl', type: 'gitlab', name: 'GitLab', url: 'https://gitlab.example.com', me: 'aleksei', at: at(9000) }, { id: 'rc', type: 'rocketchat', name: 'Rocket.Chat', url: 'https://chat.example.com', me: 'aleksei', at: at(9000) }],
    trackers: [{ id: 'jira', name: 'Jira', host: 'jira.example.com' }], kinds: SERVICES, passes: { gl: { until: now + 200 * 24 * HOUR } },
    phone: true, ride: true, report: { on: true, at: '09:00' }, digest: { on: true, at: '18:30', ai: 'agent:opus', skip: [] },
    digests: [{ id: 'd1', at: at(700), messages: 84, text: tr('Договорились перенести релиз на вторник: ждём проверку безопасников. Анна подтвердила, что ноль в сумме значит отмену платежа. С понедельника стенд переезжает на новый адрес.'), facts: [], todo: [tr('Ответить Анне про возвраты'), tr('Согласовать окно релиза с Иваном')] }],
    ended: [{ id: 't1', title: tr('Поиск по заметкам на странице'), crew: one, state: 'done', note: tr('Ищет по словам и по дате, проверено на телефоне.'), at: at(70) }, { id: 't2', title: tr('Обновить зависимости'), crew: two, state: 'failed', note: tr('Тесты падают на новой версии, вернули как было.'), at: at(150) }],
    jobs: [{ id: 'cron:1', name: 'backup.sh', from: 'cron', how: tr('каждый день в 03:00'), what: '~/bin/backup.sh', nextAt: new Date(now + 24 * HOUR).setHours(3, 0, 0, 0) }],
  }
  if (empty) Object.assign(data, { words: [], flows: [], runs: [], out: [], unclear: [], pairs: [], letters: [], secrets: [], services: [], trackers: [], digests: [], ended: [], jobs: [], digest: { on: false, at: '18:30', skip: [] } })

  const missing = (flow: Flow) => lacks(flow, data.services, data.trackers.map(({ id }) => id))
  const view = (): OfficeView => ({ ...data, lacks: Object.fromEntries(data.flows.map(flow => [flow.id, missing(flow)])), crews: graph().crews.map(({ id, name, project, work, locked }) => ({ id, name, folder: project, ...(work && { work }), ...(locked && { closed: locked }) })) })
  /** Undefined: not one of ours. */
  return (method: string, path: string, body: any): object | undefined => {
    const [kind, id = '', action] = path.slice('/api/'.length).split('/').map(decodeURIComponent)
    const find = <T extends { id: string }>(list: T[]) => list.find(item => item.id === id), drop = (list: { id: string }[]) => { const at = list.findIndex(item => item.id === id); if (at >= 0) list.splice(at, 1) }
    if (kind === 'office') return view()
    if (kind === 'marshal') {
      if (method === 'DELETE') data.words = []
      if (method === 'PATCH') data.ai.chosen = body.ai || undefined
      if (action === 'press') { const deed = find(data.words)!.deeds![body.index]; deed.state = body.yes ? 'done' : 'refused'; if (body.yes) deed.said = tr('сообщение уйдёт, как только сессия освободится') }
      if (method === 'POST' && !id) {
        const time = Date.now(), answer: Word = { id: `${time}b`, at: time, by: 'marshal', ai: 'Opus', text: '', thinking: true }
        data.words.push({ id: `${time}a`, at: time, by: 'owner', text: body.text }, answer)
        setTimeout(() => { answer.text = tr('Это выдуманный пример, поэтому я ничего не запускаю. В настоящей программе здесь будет ответ.'); delete answer.thinking; tell('word', answer.id, answer) }, 1500)
      }
      return { ok: true }
    }
    if (kind === 'outside') return method === 'POST' ? { ok: true } : String(id).endsWith(':s1') ? { entries: [{ at: at(14), kind: 'user', text: tr('Переведи цены в ответе API на копейки, витрина уже ждёт') }, { at: at(13), kind: 'tool', text: 'Read: src/price.ts' }, { at: at(11), kind: 'tool', text: 'Edit: src/price.ts' }, { at: at(3), kind: 'text', text: tr('`/price` отдаёт **копейки**, старое поле пока оставил.\n\n- 41 тест проходит\n- три помощника смотрят промокоды, округление и индекс\n\nСоберу их находки и поправлю, что найдут.') }], letters: [] }
      : { entries: [{ at: at(30), kind: 'user', text: tr('Перенеси базу на новый сервер, старую пока не трогай') }, { at: at(28), kind: 'tool', text: 'bash: pg_dump --format=custom shop' }, { at: at(24), kind: 'text', text: tr('База перенесена, **214 таблиц** сошлись по числу строк.\n\n- два индекса не создались: на диске осталось 3 ГБ\n- старая база не тронута\n\nМожно удалить копии за декабрь?') }], letters: [] }
    if (kind === 'letters') return drop(data.letters), { ok: true }
    if (kind === 'hidden') { for (const row of data.sessions) if (body.ids.includes(row.id) || body.ids.includes(row.parent)) { if (body.on === false) delete row.hidden; else row.hidden = true } return { ok: true } }
    if (kind === 'pairs') {
      if (method === 'POST') data.pairs.push({ id: `p${Date.now()}`, a: body.a, b: body.b, note: body.note, live: body.live, every: body.every, seen: {}, sent: [], at: Date.now() })
      if (method === 'PATCH') Object.assign(find(data.pairs)!, { live: body.live, every: body.every })
      if (method === 'DELETE') drop(data.pairs)
      return { ok: true }
    }
    if (kind === 'flows') {
      if (method === 'DELETE') return drop(data.flows), { ok: true }
      if (action === 'check') return { checks: [...missing(find(data.flows)!), { state: 'good', text: tr('Команде есть кому работать') }, { state: 'good', text: tr`Jira отвечает, вы там ${'Алексей'}` }] }
      if (action === 'hints') return { envs: ['dev', 'stage', 'production'], statuses: ['To Do', 'In Progress', 'Done'], people: ['@ivan', '@anna', '#payments'] }
      if (action === 'begin') { const of = find(data.flows)!; data.runs.push(run(`r${Date.now()}`, of, body.ticket ?? '', body.text ?? body.ticket, 'going', 0, tr('смотрю, что связано'), { createdAt: Date.now() })); return { ok: true } }
      const old = data.flows.find(({ id }) => id === body.id), made = { ...(old ?? flow(body.template, tr('Новый процесс'), one)), ...body, steps: (body.steps ?? old?.steps ?? steps(body.template)).map((step: any, index: number) => ({ id: `n${Date.now()}${index}`, ...step })) }
      if (old) Object.assign(old, made)
      else data.flows.push({ ...made, id: `f${Date.now()}`, name: body.name || tr('Новый процесс') })
      return made
    }
    if (kind === 'runs') {
      if (action === 'changes') return { files: FILES }
      const own = find(data.runs)!, step = own.steps[own.at]
      if (body.word === 'stop') own.state = 'stopped'
      else if (body.word === 'say') { data.out = data.out.filter(out => out.run !== own.id); own.at = own.steps.findIndex(({ type }) => type === 'work'); own.state = 'going'; own.by[own.steps[own.at].id] = { since: Date.now(), note: tr('команда работает') } }
      else { own.state = 'going'; if (body.word === 'next') { own.by[step.id] = { ended: Date.now(), note: tr('готово') }; own.at++ } }
      return own
    }
    if (kind === 'out') { const out = find(data.out)!, own = data.runs.find(({ id }) => id === out.run); drop(data.out); if (own) { own.by[own.steps[own.at].id] = { ended: Date.now(), note: body.yes ? tr('отправлено') : tr('вы решили не отправлять') }; own.at++; own.state = 'waits' } return { ...out, state: body.yes ? 'sent' : 'refused' } }
    if (kind === 'unclear') return drop(data.unclear), { ok: true }
    if (kind === 'ride') return data.ride = body.on, { ok: true }
    if (kind === 'phone') return data.phone = body.on, { ok: true }
    if (kind === 'report') return Object.assign(data.report, body)
    if (kind === 'digest') { if (method === 'PATCH') Object.assign(data.digest, body); return data.digest }
    if (kind === 'secrets') {
      if (method === 'DELETE') drop(data.secrets)
      else { const old = data.secrets.find(({ id }) => id === body.id); if (old) Object.assign(old, { crews: body.crews ?? old.crews }); else if (body.name) data.secrets.push({ id: `k${Date.now()}`, name: body.name, env: body.env || 'KEY', login: body.login, note: body.note, crews: [], at: Date.now() }) }
      return { ok: true }
    }
    if (kind === 'services') { if (action === 'desks') return { desks: [{ desk: '1', request: '10', name: 'IT: Access' }] }; if (action === 'key') return { ok: true }; if (method === 'PATCH') return Object.assign(find(data.services)!, body); if (method === 'DELETE') drop(data.services); else data.services.push({ id: `s${Date.now()}`, type: body.type, name: body.type, url: body.url, at: Date.now() }); return { ok: true, message: tr('Подключено') } }
  }
}
