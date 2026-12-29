import { tr } from './language.ts'
import type { Ais, RoleId, SourceCheck, SourceView, When } from '../src/types.ts'
import { spentLimit, spentText } from './choice.ts'
import { acceptField, choices, costLine, DROPPED, lastLook, lookNow, startField, whoField, timesADay, toDecide, type Duty } from './duty.ts'
import { moment } from './graph.ts'
import { jiraFields, newJira } from './jira.ts'
import { act, button, el, focusOn, redraw, sure, type Child } from './parts.ts'
import { stepper, text, type Fields, type Host, type Section } from './settings.ts'

// Where the tasks of a crew come from when nobody gives them: what to do, how often and what has come of it.

const SAVED = tr('Сохранено')
const EXAMPLE = tr('Например: проверь, не устарели ли зависимости')
const WATCH_EXAMPLE = tr('Например: смотри почту поддержки, нужны письма, где что-то сломалось')
const WORK_DAYS = [1, 2, 3, 4, 5]
const DAYS = [tr('пн'), tr('вт'), tr('ср'), tr('чт'), tr('пт'), tr('сб'), tr('вс')]
const OFTEN: [every: number, name: string][] = [[1, tr('1 мин')], [5, tr('5 мин')], [15, tr('15 мин')], [30, tr('30 мин')], [60, tr('час')], [180, tr('3 часа')], [1440, tr('день')]]
const FIRST: [name: string, when: When][] = [[tr('Каждое утро'), { at: ['09:00'] }], [tr('По будням утром'), { at: ['09:00'], days: WORK_DAYS }], [tr('Каждый час'), { every: 60 }], [tr('Только кнопкой'), {}]]
const WATCH_FIRST: typeof FIRST = [[tr('Каждый час'), { every: 60 }], [tr('По будням днём'), { every: 60, from: '09:00', to: '19:00', days: WORK_DAYS }], [tr('Каждое утро'), { at: ['09:00'] }], [tr('Только кнопкой'), {}]]

const drafted = (host: Host, key: string) => ({ get: () => host.drafts.get(key), set: (text: string) => void host.drafts.set(key, text), drop: () => void host.drafts.delete(key) })

function timeField(id: string, label: string, value: string, typed: () => void): HTMLInputElement {
  const field = el('input')
  field.type = 'time'
  field.id = id
  field.value = value
  field.setAttribute('aria-label', label)
  field.oninput = typed
  return field
}

// ---------- when ----------

const MODES = { every: tr('Через равное время'), at: tr('В часы'), button: tr('Только кнопкой') }

function whenFields(form: Fields, { when, type }: SourceView['config'], range: [number, number]): HTMLElement {
  const { every, at = [], from, to, days } = when
  const mode = every ? 'every' : at.length ? 'at' : 'button'
  const kept = days && { days }
  const save = (when: When) => form.save({ when }, SAVED)

  // The clocks are saved together: half of a window means nothing.
  const clocks: { key: string, field: HTMLInputElement }[] = []
  const confirm = act(tr('Сохранить'), 'main', () => put(read()))
  confirm.id = 'source-clock-save'
  confirm.hidden = true
  const clock = (key: string, label: string, value = '') => {
    const draft = form.draft(key), field = timeField(`source-${key}`, label, draft.get() ?? value, () => {
      if (field.value === value) draft.drop()
      else draft.set(field.value)
      confirm.hidden = clocks.every(({ key }) => form.draft(key).get() === undefined)
    })
    field.onkeydown = event => { if (event.key === 'Enter' && !confirm.hidden) confirm.click() }
    if (draft.get() !== undefined) confirm.hidden = false
    clocks.push({ key, field })
    return field
  }
  const read = (): When => {
    const said = (key: string) => clocks.find(clock => clock.key === key)?.field.value || undefined
    if (mode === 'at') return { at: clocks.map(({ field }) => field.value).filter(Boolean), ...kept }
    const [from, to] = [said('from'), said('to')]
    return { every, ...(from && { from }), ...(to && { to }), ...kept }
  }
  const put = async (next: When) => {
    if (mode === 'at' && !next.at?.length) return form.host.say(tr('Нужно хотя бы одно время'))
    const typed = clocks.map(({ key }) => [key, form.draft(key).get()] as const)
    for (const { key } of clocks) form.draft(key).drop()
    if (await save(next)) return void (confirm.hidden = true)
    for (const [key, text] of typed) if (text !== undefined) form.draft(key).set(text)
  }

  const pick = (every: number): When => every === 1440 ? { every, from: from ?? '09:00', ...kept } : { every, ...(from && { from }), ...(to && { to }), ...kept }
  const often = (): Child[] => [
    choices(tr('Как часто'), 'source-every', OFTEN.map(([minutes, name]) => [name, minutes === every, () => save(pick(minutes))])),
    stepper(form, 'every', { title: tr('Своё число, минут'), value: every!, range, step: 5, change: every => ({ when: pick(every) }) }),
    every === 1440 ? el('div', 'clocks', el('span', '', tr('Во сколько')), clock('from', tr('Во сколько'), from ?? '00:00'))
      : el('div', 'clocks', el('span', '', tr('С')), clock('from', tr('Не раньше'), from), el('span', '', tr('до')), clock('to', tr('Не позже'), to)),
    every !== 1440 && el('p', 'small', tr('Пусто значит круглые сутки.')),
  ]
  const hours = (): Child[] => [
    el('div', 'clocks', ...at.map((value, i) => {
      const field = clock(`at${i}`, tr('Во сколько'), value)
      const less = act('×', 'move', async () => put({ ...read(), at: clocks.filter(clock => clock.field !== field).map(({ field }) => field.value).filter(Boolean) }))
      less.id = `source-at${i}-less`
      less.setAttribute('aria-label', tr`Убрать ${value}`)
      return el('span', 'clock', field, at.length > 1 && less)
    }), more()),
  ]
  const more = () => {
    const node = act(tr('Ещё время'), 'pick', () => {
      const all = read().at!, last = Number([...all].sort().at(-1)?.slice(0, 2) ?? 8)
      const free = Array.from({ length: 24 }, (_, i) => `${String((last + 1 + i) % 24).padStart(2, '0')}:00`).find(time => !all.includes(time))
      return put({ at: [...all, ...(free ? [free] : [])], ...kept })
    })
    node.id = 'source-at-more'
    return node
  }
  const toggle = (day: number) => {
    const now = days?.length ? days : [1, 2, 3, 4, 5, 6, 7], next = now.includes(day) ? now.filter(other => other !== day) : [...now, day].sort()
    if (!next.length) return Promise.resolve(form.host.say(tr('Нужен хотя бы один день')))
    const { days: _, ...rest } = when
    return save({ ...rest, ...(next.length < 7 && { days: next }) })
  }

  return el('div', 'field when', el('p', 'label', tr('Как часто')),
    choices(tr('Когда смотреть'), 'source-mode', (Object.keys(MODES) as (keyof typeof MODES)[]).map(name => [MODES[name], name === mode, () => {
      for (const { key } of clocks) form.draft(key).drop()
      return name === mode ? Promise.resolve() : save(name === 'every' ? { every: 60, ...kept } : name === 'at' ? { at: [from ?? '09:00'], ...kept } : {})
    }])),
    ...mode === 'every' ? often() : mode === 'at' ? hours() : [el('p', 'small', tr`${type === 'schedule' ? tr('Само ничего не начнётся') : tr('Сам ничего не возьмёт')}, пока вы не нажмёте «${lookNow(type)}».`)],
    confirm,
    mode !== 'button' && el('div', 'days', el('p', 'label', tr('В какие дни')), choices(tr('В какие дни'), 'source-day', DAYS.map((name, i) => [name, !days?.length || days.includes(i + 1), () => toggle(i + 1)]))),
    mode !== 'button' && el('p', 'small', tr('Время по часам этого Мака. Если он спал, возьмёт одну задачу, когда проснётся.')))
}

// ---------- one source ----------

const checkLine = ({ task, why = tr('нового нет'), times = 1, cost }: SourceCheck) => `${task ? `${task.asks ? tr('Нашёл') : tr('Взял')}: ${task.title}` : `${why.charAt(0).toUpperCase()}${why.slice(1)}${times > 1 ? tr`, подряд ${times} ${times % 10 > 1 && times % 10 < 5 && (times % 100 < 10 || times % 100 > 20) ? tr('раза') : tr('раз')}` : ''}`}${cost ? `. ${spentText(cost)}` : ''}`

/** `crews`: whom its tasks may be given to. `about`: what the graph says of it now. */
export function sourceSettings(host: Host, id: string, crews: () => { id: string, name: string }[], about: () => unknown): Section {
  const live = el('section', 'source-now'), fields = el('section', 'settings source'), log = el('section', '')
  const node = el('div', '', live, fields, log)
  const path = `/api/sources/${encodeURIComponent(id)}`
  let asked = '', drawn = '', waiting = false, opened = false
  const form: Fields = {
    crew: undefined, host,
    draft: field => drafted(host, `source:${id}/${field}`),
    save: (change, done = SAVED) => host.attempt(async () => {
      const { source, message } = await host.api(path, 'PATCH', change)
      drawn = ''
      take(source)
      return message && { message }
    }, done),
  }
  const post = (action: string, done?: string) => host.attempt(async () => {
    const { source, message } = await host.api(`${path}/${action}`, 'POST', {})
    take(source)
    return { message }
  }, done)

  function take(view: SourceView): void {
    const { holds, today, perDay, money, config, state, looks } = view, asks = config.type !== 'schedule' && config.start !== 'now'
    redraw(live, () => {
      const check = act(lookNow(config.type), 'main', () => post('check'))
      check.id = 'source-check'
      check.disabled = state === 'off'
      const skip = act(tr('Больше не ждать её'), 'quiet', () => post('skip', tr('Следующая задача придёт в своё время')))
      skip.id = 'source-skip'
      return [
        view.note && el('p', 'long', view.note),
        view.pausedAll && el('p', '', tr('Все постоянные дела на паузе в настройках. Пока пауза не снята, само ничего не начнётся.')),
        holds && el('p', '', tr`${holds.why}: «${holds.title}». Новых задач отсюда пока не будет.`),
        el('p', 'small', `${lastLook(view)}.`),
        looks && el('p', 'small', costLine(looks.perDay, looks.by)),
        el('p', 'small', tr`Сегодня ${asks ? tr('показано') : tr('взято')} ${today} из ${perDay}. ${spentLimit(money)}`),
        el('div', 'actions', check, holds?.accept ? button(toDecide(undefined), 'quiet', () => host.choose(`accept:${holds.id}`))
          : holds?.asks ? button(toDecide(holds.asks), 'quiet', () => host.choose(`ticket:${holds.id}`))
          : holds?.why === tr('Прошлая не закончена') && skip,
        state === 'locked' && button(tr('Кому можно отдавать код'), 'quiet', () => host.choose(config.crew))),
      ]
    })
    redraw(log, () => view.log.length ? [el('h3', '', view.type === 'schedule' ? tr('Последние запуски') : tr('Последние проверки')), el('ul', 'recent checks', ...view.log.map(check =>
      el('li', '', el('time', '', moment(check.at, Date.now())), el('span', check.task ? '' : 'not', checkLine(check)))))] : [])

    const now = JSON.stringify([config, view.after, crews()])
    if (now === drawn) return
    // The browser gives nothing of a time that is typed only by half, so it is not touched.
    const held = document.activeElement as HTMLInputElement | null
    if (held?.type === 'time' && fields.contains(held)) {
      if (!waiting) held.addEventListener('blur', () => { waiting = false; setTimeout(() => void load(), 0) }, { once: true })
      waiting = true
      return
    }
    drawn = now
    redraw(fields, () => draw(view))
  }

  function draw(view: SourceView): Child[] {
    const { config, after, range } = view
    const box = el('input')
    box.type = 'checkbox'
    box.id = 'source-paused'
    box.checked = config.enabled === false
    box.onchange = async () => { if (!await form.save({ enabled: !box.checked }, box.checked ? tr('На паузе. Взятая задача доделается') : tr('Пауза снята'))) box.checked = !box.checked }
    const team = el('select')
    team.id = 'source-crew'
    team.append(...crews().map(({ id, name }) => new Option(name, id, false, id === config.crew)))
    team.onchange = async () => { if (await form.save({ crew: team.value })) host.choose(`${team.value}/source:${id}`); else team.value = config.crew }
    const label = el('label', '', tr('Команда'))
    label.htmlFor = team.id
    const more = el('details', 'field', el('summary', '', tr('Ещё')),
      el('div', 'field', el('p', 'label', tr('После приёмки')), choices(tr('Что сделать после приёмки'), 'source-after', ([['folder', tr('Перенести в папку')], ['branch', tr('Сохранить веткой')]] as const).map(([to, name]) => [name, after === to, () => form.save({ after: to })])),
        el('p', 'small', tr('Команда делает эти задачи в отдельной копии. Ваша папка не меняется, пока вы не примете работу.'))),
      whoField('source', config, form.save),
      crews().length > 1 && el('div', 'field', label, team),
      text(form, 'name', { title: tr('Как называть на графе'), value: config.name, change: name => ({ name }) }))
    more.id = 'source-more'
    more.open = opened || form.draft('name').get() !== undefined
    more.ontoggle = () => { opened = more.open }
    return [
      el('div', 'field', el('label', 'permit-row', box, tr('На паузе'))),
      ...config.type === 'jira' ? jiraFields(form, view) : [text(form, 'task', { title: config.type === 'watch' ? tr('За чем следить') : tr('Что сделать'), value: config.task ?? '', holder: config.type === 'watch' ? WATCH_EXAMPLE : EXAMPLE, rows: 3, change: task => ({ task }), done: tr('Сохранено. Подействует на новые задачи') })],
      whenFields(form, config, range.every),
      config.type !== 'schedule' && startField('source', config, form.save),
      el('div', 'field', stepper(form, 'perDay', { title: tr('Не больше задач в день'), value: config.perDay ?? 3, range: range.perDay, step: 1, change: perDay => ({ perDay }) }),
        el('p', 'small', tr`Считаются с полуночи. ${config.type !== 'schedule' && config.start === 'now' ? tr('Берутся по одной. Если задача ждёт вас, следующая идёт дальше.') : tr('Пока прошлая не закончена или ждёт вас, новой не будет.')}`)),
      acceptField('source', config, form.save),
      more,
      el('div', 'actions', sure(tr('Убрать дело'), tr('Точно убрать?'), async () => {
        if (await host.attempt(() => host.api(path, 'DELETE'), DROPPED)) host.choose(config.crew)
      })),
    ]
  }

  async function load(): Promise<void> {
    try {
      take((await host.api(path)).source)
    } catch { asked = '' } // the next change of the graph asks again
  }
  return { node, refresh() {
    const key = JSON.stringify([about(), crews()])
    if (key !== asked) { asked = key; void load() }
  } }
}

// ---------- a new one ----------

const KINDS = [tr('По расписанию'), tr('Из Jira'), tr('Следить за другим')]

/** `who`: the circle it is given to. */
export function newSource(host: Host, crew: string, who: RoleId = 'lead'): Section {
  const node = el('section', 'settings source'), body = el('div', ''), kinds = el('div', 'field')
  let kind = 0
  const duty: Duty = { who }
  const pick = () => {
    kinds.replaceChildren(choices(tr('Откуда брать задачи'), 'source-kind', KINDS.map((name, i) => [name, kind === i, async () => { kind = i; pick(); focusOn(document.getElementById(`source-kind-${i}`)) }])))
    body.replaceChildren(kind === 1 ? newJira(host, crew, duty).node : newWords(host, crew, duty, kind === 2))
  }
  pick()
  node.append(kinds, body)
  return { node, refresh() {} }
}

/** The owner's own words: what to do each time, or what to look for. */
function newWords(host: Host, crew: string, duty: Duty, watch: boolean): HTMLElement {
  const node = el('div', ''), first = watch ? WATCH_FIRST : FIRST
  const draft = drafted(host, `source:new:${crew}${watch ? ':watch' : ''}`)
  let chosen = 0, ais: Ais | undefined
  const add = act(tr('Добавить'), 'main', async () => {
    const task = draft.get()?.trim()
    if (!task) return document.getElementById('source-new')!.focus()
    let id = ''
    if (!await host.attempt(async () => {
      const { source, message } = await host.api('/api/sources', 'POST', { ...(watch && { type: 'watch' }), crew, task, when: first[chosen]![1], ...duty })
      id = source.id
      return { message }
    })) return
    draft.drop()
    host.choose(`${crew}/source:${id}`)
  })
  add.id = 'source-add'
  const save = async (change: Duty) => { Object.assign(duty, change); draw() }
  const draw = () => redraw(node, () => {
    const field = el('textarea')
    field.id = 'source-new'
    field.rows = 3
    field.placeholder = watch ? WATCH_EXAMPLE : EXAMPLE
    field.value = draft.get() ?? ''
    field.oninput = () => draft.set(field.value)
    const label = el('label', '', watch ? tr('За чем следить') : tr('Что сделать'))
    label.htmlFor = field.id
    return [
      el('div', 'field', label, field, watch && el('p', 'small', tr('Агент только смотрит: ничего не меняет и никому не пишет. Пользуется подключениями, которые вы разрешили команде.'))),
      el('div', 'field', el('p', 'label', tr('Как часто')), choices(tr('Как часто'), 'source-first', first.map(([name], i) => [name, i === chosen, async () => { chosen = i; draw() }])),
        watch && el('p', 'small', costLine(timesADay(first[chosen]![1]), ais?.looks[duty.who ?? 'lead'])), el('p', 'small', tr('Часы, дни и предел в день можно поменять сразу после.'))),
      watch && startField('new', duty, save), whoField('new', duty, save),
      el('div', 'actions', add),
    ]
  })
  draw()
  if (watch) void host.api(`/api/ais?crew=${encodeURIComponent(crew)}`).then(answer => { ais = answer; draw() }, () => {})
  return node
}
