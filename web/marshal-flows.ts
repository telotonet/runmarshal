import { tr } from './language.ts'
import { button, el, sure } from './parts.ts'
import type { Child } from './parts.ts'
import { runMarks, runNote } from './marshal-chat.ts'
import { answers, changesOf, decide, flowName } from './marshal-you.ts'
import { ago, area, choices, choose, connect, day, empty, field, forget, head, input, link, main, quiet, tick, ticked, typed, write } from './marshal-parts.ts'
import type { Host } from './marshal-parts.ts'
import type { Flow, Run, Step, StepType } from '../src/flow.ts'
import type { Check, Hints } from '../src/ready.ts'

// Flows: the steps stand in a row, and under them go the works, each on the step where it is now.

const OUTWARD: StepType[] = ['merge', 'comment', 'move', 'chat', 'request']
const ABOUT: Record<StepType, string> = {
  learn: tr('Собирает связанные тикеты, память и переписку по теме'), work: tr('Команда агентов делает задачу в своей копии проекта'), merge: tr('Отправляет ветку и открывает merge request'),
  review: tr('Читает замечания в GitLab и в чате, чинит сборку и возвращает правки команде, пока MR не сольют'), deploy: tr('Ждёт, пока слитое доедет до среды'),
  watch: tr('Проверяет сервис и логи всё указанное время. Если что-то не так два раза подряд, зовёт вас'), comment: tr('Пишет комментарий в тикет'), move: tr('Меняет статус тикета'),
  chat: tr('Пишет человеку или в канал Rocket.Chat'), request: tr('Создаёт обращение в Service Desk'), wait: tr('Просто ждёт'), confirm: tr('Останавливается и спрашивает вас'),
}
const save = (host: Host, flow: Flow, steps: Step[], done?: string) => host.attempt(() => host.api('/api/flows', 'POST', { id: flow.id, steps }), done)
const over = ({ state }: Run) => state === 'done' || state === 'stopped'

/** The head of the board: a node for every step, with the way back from the review to the work. */
function chain(host: Host, flow: Flow): Child[] {
  const { steps } = flow, place = (node: HTMLElement, column: string, row: number) => { node.style.gridColumn = column; node.style.gridRow = String(row); return node }
  const live = steps.filter(({ off }) => !off), from = steps.findIndex(({ type, off }) => type === 'review' && !off), to = steps.findLastIndex(({ type, off }, index) => type === 'work' && !off && index < from)
  const nodes = steps.map((step, index) => {
    const open = host.panel?.kind === 'step' && host.panel.id === flow.id && host.panel.at === index
    const node = button('', `node${step.off ? ' off' : ''}${OUTWARD.includes(step.type) && !step.free || step.type === 'confirm' ? ' asks' : ''}${open ? ' open' : ''}${index === 0 ? ' first' : ''}${index === steps.length - 1 ? ' last' : ''}`, () => host.open({ kind: 'step', id: flow.id, at: index }))
    node.append(el('span', '', step.title), el('i'))
    node.title = ABOUT[step.type]
    return place(node, String(index + 2), 2)
  })
  const back = from > to && to >= 0 && el('div', 'back', el('span', '', tr('правки')))
  if (back) { place(back, `${to + 2} / ${from + 3}`, 1); back.style.marginInline = `${50 / (from - to + 1)}%` }
  return [place(el('div', 'corner', live.some(({ type, free }) => OUTWARD.includes(type) && !free) && el('small', '', tr('Кольцо: спросит вас'))), '1', 2), back, ...nodes]
}

function lane(host: Host, flow: Flow, run: Run, row: number): HTMLElement {
  // A flow may have changed since the work began, so its own steps are found among those on the board.
  const columns = new Map(flow.steps.map(({ id }, index) => [id, index])), marks = runMarks(run), step = run.steps[run.at], at = step ? columns.get(step.id) ?? run.at : flow.steps.length - 1
  const node = button('', `lane ${run.state}`, () => host.open({ kind: 'run', id: run.id }))
  node.style.gridRow = String(row)
  node.style.gridColumn = '1 / -1'
  const cells = flow.steps.map(({ id }, index) => { const own = run.steps.findIndex(step => step.id === id), mark = own < 0 ? 'none' : marks[own]; const cell = el('i', `cell ${over(run) && run.state === 'stopped' && mark !== 'done' ? 'next' : mark}`); cell.style.gridColumn = String(index + 2); return cell })
  // Where it stands is seen already, so only what goes on there is said, right under the mark.
  const all = flow.steps.length, note = el('span', 'note', step && run.by[step.id]?.note && run.state !== 'asks' ? run.by[step.id].note : runNote(run)), right = at > all / 2
  note.style.gridColumn = right ? `2 / ${Math.min(at + 3, all + 2)}` : `${at + 2} / -1`
  if (right) { note.classList.add('right'); note.style.marginRight = `calc(${over(run) ? 0 : 50 / (at + 1)}% - 7px)` } else note.style.marginLeft = `calc(${50 / (all - at)}% - 7px)`
  node.append(el('span', 'name', run.ticket.key && el('span', 'sign', run.ticket.key), el('b', '', run.ticket.title)), ...cells, note)
  return node
}

function board(host: Host, flow: Flow): HTMLElement {
  const runs = host.office.runs.filter(run => run.flow === flow.id), open = runs.filter(run => !over(run)).reverse(), done = runs.filter(over).reverse(), all = typed(`flow-${flow.id}-old`) === 'yes'
  const shown = [...open, ...(all ? done.slice(0, 30) : done.slice(0, 1))], id = `flow-${flow.id}-new`
  const grid = el('div', 'grid', ...chain(host, flow), ...shown.map((run, index) => lane(host, flow, run, index + 3)))
  grid.style.gridTemplateColumns = `minmax(190px, 260px) repeat(${flow.steps.length}, minmax(${flow.steps.length > 8 ? 78 : 96}px, 1fr))`
  const scroll = el('div', 'scroll', grid)
  scroll.dataset.scroll = flow.id
  const box = input(id, '', { hint: flow.tracker ? tr('APP-12 или что сделать') : tr('Что сделать') })
  box.ariaLabel = tr('Новая работа')
  const begin = () => host.attempt(async () => {
    const text = typed(id).trim()
    await host.api(`/api/flows/${flow.id}/begin`, 'POST', /^[A-Za-z][A-Za-z0-9_]+-\d+$|^https?:\S+$/.test(text) && flow.tracker ? { ticket: text } : { text })
    forget(id)
  }, tr('Взято в работу'))
  box.onkeydown = event => { if (event.key === 'Enter') void begin() }
  const crew = host.office.crews.find(({ id }) => id === flow.crew)?.name ?? flow.crew, missing = host.office.lacks[flow.id] ?? []
  return el('section', 'flow', el('header', '', el('div', '', el('h2', '', flow.name), el('p', '', [crew, flow.auto ? tr`сам находит тикеты ${flow.project ?? ''}${flow.take === 'now' ? tr(' и сразу берёт') : ''}` : tr('работу даёте вы'), flow.lookedAt ? tr`смотрел ${ago(flow.lookedAt)}` : ''].filter(Boolean).join(' · ')), flow.error && el('p', 'wrong', flow.error)),
    el('div', 'acts', box, main(tr('Взять'), begin), button(tr('Проверить'), '', () => check(host, flow.id)), button(tr('Настроить'), '', () => host.open({ kind: 'flow', id: flow.id })))),
  missing.length > 0 && el('p', 'lack', el('b', '', tr('До конца не дойдёт.')), ` ${missing[0].text}. `, button(missing.length > 1 ? tr`Ещё ${missing.length - 1} и как исправить` : tr('Как исправить'), 'text', () => check(host, flow.id))),
  scroll, !open.length && el('p', 'none', tr('Сейчас здесь пусто. Дайте номер тикета или опишите задачу словами.')),
  done.length > 1 && button(all ? tr('Скрыть законченные') : tr`Законченные: ${done.length}`, 'text', () => { write(`flow-${flow.id}-old`, all ? '' : 'yes'); host.draw() }))
}

export function flowsView(host: Host): Child[] {
  const { flows, crews } = host.office, add = () => button(tr('Новый процесс'), 'main', () => host.open({ kind: 'flow' }))
  return [head(tr('Процессы'), tr('Путь работы от тикета до прода. Нажмите на шаг, чтобы поменять его, или на работу, чтобы посмотреть подробности.'), flows.length > 0 && add()),
    flows.length ? el('div', 'flows', ...flows.map(flow => board(host, flow)))
      : empty(tr('Процессов пока нет'), crews.length ? tr('Возьмите готовый: тикет из Jira, код, MR, ревью, выкатка, наблюдение и отчёт. Любой шаг можно выключить или добавить.') : tr('Сначала добавьте проект: работать в процессе будет его команда.'), crews.length ? add() : button(tr('Добавить проект'), 'main', () => host.open({ kind: 'project' })))]
}

// ---------- panels ----------

// What the services have for the fields of a flow: asked once, when a step is opened.
const hints = new Map<string, Hints>()
function hintsOf(host: Host, id: string): Hints {
  const known = hints.get(id)
  if (!known) { hints.set(id, { envs: [], statuses: [], people: [] }); void host.api(`/api/flows/${id}/hints`).then(found => { hints.set(id, found); host.draw() }, () => {}) }
  return known ?? hints.get(id)!
}

/** What one step is asked to do. */
export function stepPanel(host: Host, flowId: string, at: number): Child[] | undefined {
  const flow = host.office.flows.find(({ id }) => id === flowId), step = flow?.steps[at]
  if (!flow || !step) return
  const { type } = step, key = `step-${step.id}-`, { office } = host
  const { envs, statuses, people } = hintsOf(host, flow.id), list: Partial<Record<keyof Step, string>> = { env: 'envs', status: 'statuses', to: 'people' }
  const text = (name: keyof Step, label: string, hint?: Child, place = '') => field(label, input(key + name, String(step[name] ?? ''), { hint: place, list: list[name] }), hint)
  const words = ['ticket', 'title', 'mr', 'checks', 'env', ...(type === 'comment' || type === 'chat' ? ['answer'] : [])], names: Record<string, string> = { ticket: tr('номер тикета'), title: tr('название'), mr: tr('ссылка на MR'), checks: tr('итог наблюдения'), env: tr('среда'), answer: tr('ответ команды') }
  const letter = (label: string) => [field(label, area(`${key}text`, step.text ?? '', { rows: 4 })), el('div', 'words-in', tr('Вставить: '), ...words.map(word => button(names[word], 'chip', () => { const id = `${key}text`; write(id, `${typed(id, step.text)}{${word}}`); host.draw() })))]
  const probes = JSON.parse(typed(`${key}probes`, JSON.stringify(step.probes ?? []))) as NonNullable<Step['probes']>
  const put = (next: typeof probes) => { write(`${key}probes`, JSON.stringify(next)); host.draw() }
  const loki = office.services.filter(({ type }) => type === 'loki')
  const probe = (row: typeof probes[number], index: number) => {
    const change = (more: object) => { write(`${key}probes`, JSON.stringify(probes.map((other, at) => at === index ? Object.assign(row, more) : other))) }
    const box = (name: string, value: unknown, hint: string, usual = '') => { const node = input(`${key}probe-${index}-${name}`, String(value ?? usual), { hint }); node.ariaLabel = hint; node.oninput = () => { write(node.id, node.value); change({ [name]: name === 'status' || name === 'most' ? Number(node.value) || 0 : node.value }) }; return node }
    return el('div', 'probe', ...(row.kind === 'http' ? [el('b', '', tr('Адрес отвечает')), box('url', row.url, 'https://dev.example.com/health'), box('match', row.match, tr('и в ответе есть слово (не обязательно)'))]
      : [el('b', '', tr('В логах тихо')), box('query', row.query, '{app="billing"} |= "ERROR"'), box('most', row.most, tr('сколько строк терпеть'), '0')]), button(tr('Убрать'), 'text', () => { forget(`${key}probe-`); put(probes.filter((_, at) => at !== index)) }))
  }
  const fields: Child[] = type === 'work' ? [field(tr('Что сказать команде кроме тикета'), area(`${key}text`, step.text ?? '', { rows: 4, hint: tr('Например: пиши тесты, не трогай миграции') }))]
    : type === 'merge' ? [...letter(tr('Описание MR')), el('p', 'hint', tr('Пусто: команда расскажет сама, что сделала.'))]
      : type === 'review' ? [text('every', tr('Смотреть раз в столько минут'))]
        : type === 'deploy' ? [text('env', tr('Среда в GitLab'), tr('Как она называется в Operate → Environments')), text('every', tr('Смотреть раз в столько минут'))]
          : type === 'watch' ? [text('env', tr('Что наблюдаем'), undefined, 'dev'), text('hours', tr('Сколько часов')), text('every', tr('Проверять раз в столько минут')),
            el('div', 'field', el('span', 'label', tr('Проверки')), ...probes.map(probe), el('div', 'acts', button(tr('＋ Адрес'), '', () => put([...probes, { kind: 'http', url: '' }])),
              loki.length ? button(tr('＋ Логи'), '', () => put([...probes, { kind: 'loki', service: loki[0].id, query: '', most: 0 }])) : el('small', '', tr('Чтобы смотреть логи, подключите Loki в «Ключах и сервисах»'))))]
            : type === 'comment' ? letter(tr('Текст комментария'))
              : type === 'move' ? [text('status', tr('В какой статус'), undefined, 'Done')]
                : type === 'chat' ? [text('to', tr('Кому'), undefined, tr('@ivan или #backend')), ...letter(tr('Текст'))]
                  : type === 'request' ? letter(tr('Текст обращения'))
                    : type === 'wait' ? [text('hours', tr('Сколько часов'))]
                      : type === 'confirm' ? [field(tr('Что спросить'), area(`${key}text`, step.text ?? '', { rows: 2 }))] : []
  const move = (by: number) => { const next = [...flow.steps]; [next[at], next[at + by]] = [next[at + by], next[at]]; return save(host, flow, next).then(ok => { if (ok) host.open({ kind: 'step', id: flow.id, at: at + by }) }) }
  const insert = `${key}insert`
  return [
    el('header', '', el('small', '', `${flow.name} · ${tr`шаг ${at + 1} из ${flow.steps.length}`}`), el('h2', '', step.title), el('p', '', ABOUT[type])),
    choices('envs', envs), choices('statuses', statuses), choices('people', people),
    text('title', tr('Название')), ...fields,
    OUTWARD.includes(type) && tick(`${key}free`, tr('Не спрашивать меня'), step.free === true, undefined, tr('Уйдёт сразу, как дойдёт до этого шага')),
    tick(`${key}off`, tr('Пропускать этот шаг'), step.off === true),
    el('div', 'acts', main(tr('Сохранить'), () => {
      const next: Record<string, unknown> = { ...step, free: ticked(`${key}free`), off: ticked(`${key}off`) }
      for (const name of ['title', 'text', 'to', 'env', 'status', 'hours', 'every']) next[name] = typed(key + name, String(step[name as keyof Step] ?? ''))
      if (type === 'watch') next.probes = probes
      return save(host, flow, flow.steps.map((other, index) => index === at ? next as unknown as Step : other), tr('Сохранено. Начатые работы идут по-старому')).then(ok => { if (ok) { forget(key); host.draw() } })
    }), at > 0 && button('←', 'icon', () => void move(-1)), at < flow.steps.length - 1 && button('→', 'icon', () => void move(1)), flow.steps.length > 1 && sure(tr('Удалить шаг'), tr('Точно удалить?'), () => save(host, flow, flow.steps.filter((_, index) => index !== at)).then(ok => { if (ok) host.open() }))),
    el('div', 'insert', field(tr('Добавить после него'), choose(insert, [['', tr('Выберите шаг…')], ...Object.entries(office.steps).map(([type, title]): [string, string] => [type, `${title}: ${ABOUT[type as StepType].toLowerCase()}`])], '', type => {
      forget(insert)
      if (type) void save(host, flow, [...flow.steps.slice(0, at + 1), { type, title: office.steps[type as StepType] } as Step, ...flow.steps.slice(at + 1)]).then(ok => { if (ok) host.open({ kind: 'step', id: flow.id, at: at + 1 }) })
    }))),
  ]
}

// What the services have said about a flow when they were last asked.
const checked = new Map<string, { at: number, going?: true, checks?: Check[], error?: string }>()
function check(host: Host, id: string): void {
  checked.set(id, { ...checked.get(id), at: Date.now(), going: true, error: undefined })
  host.open({ kind: 'check', id })
  void host.api(`/api/flows/${id}/check`, 'POST', {}).then(({ checks }) => checked.set(id, { at: Date.now(), checks }), error => checked.set(id, { at: Date.now(), error: error.message })).then(() => host.draw())
}
export function checkPanel(host: Host, id: string): Child[] | undefined {
  const flow = host.office.flows.find(flow => flow.id === id), { going, checks, error, at } = checked.get(id) ?? { at: 0 }
  if (!flow) return
  const rows = checks ?? host.office.lacks[id] ?? [], bad = rows.filter(({ state }) => state === 'bad'), order = { bad: 0, unsure: 1, good: 2 }
  return [
    el('header', '', el('small', '', flow.name), el('h2', '', going ? tr('Спрашиваю сервисы…') : error ? tr('Не получилось проверить') : bad.length ? tr`Не готово: ${bad.length}` : tr('Дойдёт до конца')),
      el('p', error ? 'wrong' : '', error ?? tr('Маршал только спрашивает: никуда не пишет и ничего не отправляет.'))),
    el('ul', 'checks', ...[...rows].sort((a, b) => order[a.state] - order[b.state]).map(({ state, text, step, keys }) => {
      const where = flow.steps.findIndex(({ id }) => id === step)
      return el('li', state, el('span', '', text), state !== 'good' && (keys ? button(tr('Подключить'), 'text', () => connect(host, keys)) : where >= 0 && button(tr('Открыть шаг'), 'text', () => host.open({ kind: 'step', id, at: where }))))
    })),
    !going && el('div', 'acts', main(tr('Проверить ещё раз'), async () => check(host, id)), at > 0 && el('small', '', ago(at))),
  ]
}

/** A new flow, or what an old one is fed with. */
export function flowPanel(host: Host, id?: string): Child[] | undefined {
  const flow = host.office.flows.find(flow => flow.id === id), { office } = host, key = `flow-${id ?? 'new'}-set-`
  if (id && !flow) return
  const list = (rows: { id: string, name: string, me?: string }[], none: string): [string, string][] => [['', none], ...rows.map(({ id, name, me }): [string, string] => [id, me ? `${name} (${me})` : name])]
  const of = (kind: string) => office.services.filter(({ type }) => type === kind), template = typed(`${key}template`, office.templates[0].id)
  const tracker = choose(`${key}tracker`, list(office.trackers, tr('Без Jira')), flow?.tracker ?? office.trackers[0]?.id, value => { write(`${key}tracker`, value); host.draw() })
  const fields = ['name', 'crew', 'project', 'label', 'gitlab', 'chat', 'target', 'most'] as const
  return [
    el('header', '', el('h2', '', flow ? flow.name : tr('Новый процесс'))),
    !flow && el('div', 'templates', ...office.templates.map(({ id, name, about, steps }) => { const node = button('', template === id ? 'template on' : 'template', () => { write(`${key}template`, id); host.draw() }); node.ariaPressed = String(template === id); node.append(el('b', '', name), el('small', '', about), el('span', 'dots', ...steps.map(() => el('i')))); return node })),
    field(tr('Название'), input(`${key}name`, flow?.name ?? '', { hint: office.templates.find(({ id }) => id === template)?.name })),
    field(tr('Кто делает'), choose(`${key}crew`, office.crews.map(({ id, name, closed }): [string, string] => [id, closed ? `${name} (${tr('закрыт')})` : name]), flow?.crew)),
    field(tr('Откуда тикеты'), tracker, !office.trackers.length && button(tr('Подключить Jira'), 'text', () => connect(host, 'jira'))),
    typed(`${key}tracker`, tracker.value) && el('div', 'pair', field(tr('Ключ проекта'), input(`${key}project`, flow?.project ?? '', { hint: 'APP' })), field(tr('Метка'), input(`${key}label`, flow?.label ?? '', { hint: tr('не обязательно') }))),
    typed(`${key}tracker`, tracker.value) && tick(`${key}auto`, tr('Самому находить мои новые тикеты'), flow?.auto ?? false, undefined, tr('Каждое новое покажет в «Ждут вас», без вашего слова не начнёт')),
    flow && typed(`${key}tracker`, tracker.value) && tick(`${key}now`, tr('И сразу брать в работу'), flow.take === 'now'),
    field('GitLab', choose(`${key}gitlab`, list(of('gitlab'), tr('Первый подключённый')), flow?.gitlab ?? '')),
    field(tr('Рабочий чат'), choose(`${key}chat`, list(of('rocketchat'), tr('Первый подключённый')), flow?.chat ?? '')),
    flow && el('div', 'pair', field(tr('Ветка для MR'), input(`${key}target`, flow.target ?? '', { hint: tr('основная') })), field(tr('Работ сразу'), input(`${key}most`, String(flow.most)))),
    el('div', 'acts', main(flow ? tr('Сохранить') : tr('Создать'), async () => {
      let made = ''
      const ok = await host.attempt(async () => {
        const body: Record<string, unknown> = { ...(flow ? { id: flow.id } : { template }), tracker: typed(`${key}tracker`, tracker.value), auto: ticked(`${key}auto`), take: ticked(`${key}now`) ? 'now' : 'ask' }
        for (const name of fields) { const value = typed(key + name); if (value || flow) body[name] = value || undefined }
        if (!body.name) delete body.name
        if (!body.most) delete body.most
        made = (await host.api('/api/flows', 'POST', body)).id
        forget(key)
        hints.clear()
        host.open()
        host.go('flows')
      }, tr('Сохранено'))
      if (ok && !flow) check(host, made)
    }), flow && sure(tr('Удалить процесс'), tr('Точно удалить?'), () => host.attempt(async () => { await host.api(`/api/flows/${flow.id}`, 'DELETE'); host.open() }))),
  ]
}

/** One work with all that is known about it. */
export function runPanel(host: Host, id: string): Child[] | undefined {
  const run = host.office.runs.find(run => run.id === id)
  if (!run) return
  const say = `run-${id}-say`, live = !over(run), you = run.state === 'you'
  return [
    el('header', '', el('small', '', [run.ticket.key, flowName(host, run)].filter(Boolean).join(' · ')), el('h2', '', run.ticket.title), el('p', you ? 'need' : '', runNote(run)),
      el('div', 'acts links', run.ticket.url && link(tr('Тикет'), run.ticket.url), run.merge && link(`MR !${run.merge.iid}`, run.merge.url), run.merge?.pipeline && link(tr('Сборка'), run.merge.pipeline.url), run.task && button(tr('Команда'), 'text', () => host.open({ kind: 'crew', id: run.crew })))),
    run.state === 'asks' && el('div', 'acts', main(tr('Взять'), () => decide(host, run, 'take')), quiet(tr('Не брать'), () => decide(host, run, 'stop'))),
    you && el('div', 'need-box', ...answers(host, run)),
    el('ol', 'steps', ...run.steps.map((step, index) => { const state = run.by[step.id], mark = runMarks(run)[index]; return el('li', mark, el('b', '', step.title), state?.ended ? el('time', '', day(state.ended)) : false, index <= run.at && state?.note && el('small', '', state.note)) })),
    live && !you && run.state !== 'asks' && el('div', '', field(tr('Уточнить'), area(say, '', { rows: 2, hint: tr('Команда учтёт это в работе') })), el('div', 'acts', main(tr('Передать'), () => host.attempt(async () => { await host.api(`/api/runs/${id}`, 'POST', { word: 'say', text: typed(say) }); forget(say) }, tr('Передал'))), quiet(tr('Пропустить шаг'), () => decide(host, run, 'next')))),
    run.commit && !(you && host.office.out.some(out => out.run === run.id && out.post.kind === 'merge')) && el('section', 'part', el('h3', '', tr('Код')), changesOf(host, run.id, run.commit)),
    run.facts.length > 0 && el('details', '', el('summary', '', tr`Что известно из других мест: ${run.facts.length}`), el('ul', '', ...run.facts.map(fact => el('li', '', fact)))),
    el('details', 'log', el('summary', '', tr('История')), ...[...run.log].reverse().map(({ at, text, tone }) => el('p', tone ?? '', el('time', '', day(at)), text))),
    live && el('div', 'acts', sure(tr('Остановить работу'), tr('Точно остановить?'), () => decide(host, run, 'stop'))),
  ]
}
