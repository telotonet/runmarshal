import { getConfig, own } from './config.ts'
import { SOURCE_RANGE, USUAL_PER_DAY } from './limits.ts'
import { clean } from './secrets.ts'
import type { Deps } from './server.ts'
import { sourceOf, timesADay } from './sources.ts'
import type { RoleId, When } from './types.ts'

export interface Order { crew: string, text: string, who?: RoleId }
export interface Reply { message: string, task?: string, source?: string, clarify?: boolean }
type Host = Pick<Deps, 'sources' | 'store' | 'runner'>
const clarify = (message: string): Reply => ({ message, clarify: true })
const roles = { lead: 'Ведущий', builder: 'Исполнитель', reviewer: 'Проверяющий' }
const days = ['понедельник', 'вторник', 'сред', 'четверг', 'пятниц', 'суббот', 'воскресен']
const plain = (s: string) => s.trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim()
const trim = (s: string) => s.trim().replace(/^[,:;—–\s]+|[,:;—–\s]+$/g, '')
const named = (s: string) => plain(trim(s).replace(/^(?:дело|задачу|расписание|постоянную задачу|постоянное дело)\s+/i, '')).replace(/^[«"]|[»"]$/g, '')
const periodic = /(?:^|\s)(?:кажд(?:ый|ую|ое|ые|ого)\s+(?:\d+|раз|неделю|месяц|вечер|ночь|утро|день|час|минуту|секунду|пару|полчаса|год|будний|рабочий)|ежедневно|ежечасно|еженедельно|ежемесячно|регулярно|периодически|постоянн(?:ую задачу|ое дело)|по (?:будням|выходным|утрам|вечерам|понедельникам|вторникам|средам|четвергам|пятницам|субботам|воскресеньям|расписанию)|раз в|раза в|раз через|cron|крон|расписани[еяю]|автоматизацию|таймер|завтра в|через \d+ (?:мин|минут|час|часа|часов|дня|дней))(?=$|[\s,:.\-])/i
const recurring = /(?:^|\s)(по будням|по рабочим дням|каждый (?:рабочий|будний) день|по выходным|каждый выходной|каждое утро|по утрам|каждый день|раз в день|ежедневно|еженедельно|(?:по|кажд(?:ый|ую|ое)) (?:понедельник(?:ам)?|вторник(?:ам)?|сред[уа]м?|четверг(?:ам)?|пятниц[уа]м?|суббот[уа]м?|воскресенье|воскресеньям))(?=$|[\s,:.])/i
const interval = /(?:^|\s)(?:ежечасно|каждые полчаса|(?:кажд(?:ый|ую|ые)|раз в)\s+(?:(\d+)\s*)?(мин(?:ут(?:у|ы)?)?|ч(?:ас(?:а|ов)?)?))(?=$|[\s,:.])/i
const timing = /(?:^|\s)(?:в|на)\s+(\d{1,2})(?::(\d\d))?(?:\s+час(?:а|ов)?)?(?:\s+(утра|вечера|дня|ночи))?(?=$|[\s,.]|:\s)/i
const windowOf = /(?:^|\s)с\s+(\d{1,2})(?::(\d\d))?\s+до\s+(\d{1,2})(?::(\d\d))?(?=$|[\s,.])/i
const askTime = 'Уточните расписание и что делать. Например, «по будням в 09:00 проверяй тесты» или «каждые 30 минут проверяй сборку».'
const projectWork = /(?:добавь|реализуй|исправь|напиши|переделай|сделай|проверь|удали|настрой).*(?:cron|крон|планировщик|расписани).*(?:в (?:нашем )?(?:проект|код|приложени|сервис|репозитори)|\.ya?ml|\.ts|\.py)/i

function clock(hour: string, minute = '00', part?: string): string {
  let n = Number(hour)
  if (n > 23 || Number(minute) > 59 || part && (!n || n > 12)) return ''
  if (part) n = n % 12 + (/вечера|дня/i.test(part) ? 12 : 0)
  return String(n).padStart(2, '0') + ':' + minute
}

// Only unambiguous time clauses are removed. A second time or qualifier needs clarification.
function schedule(text: string, moving: boolean) {
  let rest = text
  const take = (pattern: RegExp) => {
    const found = pattern.exec(rest)
    if (found) rest = trim(rest.replace(pattern, ' '))
    return found
  }
  const day = take(recurring)?.[1].toLowerCase()
  const each = take(interval), range = each && take(windowOf), time = take(timing)
  if (!day && !each && !(moving && time)) return
  const when: When = {}
  if (day) {
    const number = days.findIndex(word => day.includes(word)) + 1
    if (number) when.days = [number]
    else if (/будн|рабоч/.test(day)) when.days = [1, 2, 3, 4, 5]
    else if (day.includes('выходн')) when.days = [6, 7]
    else if (day === 'еженедельно') return
  }
  if (each) {
    if (time || day?.includes('утр')) return
    when.every = /полчаса/i.test(each[0]) ? 30 : Number(each[1] ?? 1) * (/^м/i.test(each[2] ?? '') ? 1 : 60)
    if (when.every < 1 || when.every > SOURCE_RANGE.every[1]) return
    if (range) {
      when.from = clock(range[1], range[2])
      when.to = clock(range[3], range[4])
      if (!when.from || !when.to) return
    }
  } else {
    const at = time ? clock(time[1], time[2], time[3]) : day?.includes('утр') ? '09:00' : ''
    if (!at) return
    when.at = [at]
  }
  if (periodic.test(rest) || recurring.test(rest) || interval.test(rest) || timing.test(rest)
      || /(?:^|\s)(?:кроме|до \d+|с \d+|по москве|мск|utc|gmt|или \d+|и \d+|\d+:\d+)(?=$|[\s,.+])/i.test(rest)) return
  return { when, rest: trim(rest.replace(/\s+/g, ' ')), preserveDays: !day }
}

export async function order(deps: Host, input: Order, interpret?: (text: string) => Promise<string | undefined>): Promise<Reply> {
  const { crew } = input, text = clean(input.text)
  const config = getConfig(), team = own(config.crews, crew)
  if (!team) throw new Error('Этой команды больше нет')
  if (!text || input.who !== undefined && !Object.hasOwn(roles, input.who)) return clarify('Укажите поручение и роль в команде.')
  const { sources, store } = deps
  const local = Object.entries(config.sources).filter(([, source]) => source.crew === crew)
  const view = (id: string) => sourceOf(getConfig(), store, id, Date.now())
  const line = (id: string) => {
    const v = view(id)
    const state = v.state === 'on' && v.nextAt ? 'следующий запуск ' + new Date(v.nextAt).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : v.words
    return roles[v.who] + ' · «' + v.name + '» · ' + v.how + ' · ' + state + ' · до ' + v.perDay + ' в день'
  }
  const all = () => local.map(([id]) => line(id)).join('\n') || 'У команды пока нет постоянных дел.'
  const submit = async (): Promise<Reply> => {
    const task = await deps.runner.submit({ dir: team.project, prompt: text, crew })
    return { task: task.id, message: 'Команда «' + team.name + '» получила задачу.' }
  }

  let words = text.replace(/^(?:пожалуйста|ведущий|лид)[,:\s]+/i, '')
  const weekdays = /^Weekdays at (\d{2}:\d{2}), (.+)$/i.exec(words)
  if (weekdays) words = 'по будням в ' + weekdays[1] + ' ' + weekdays[2]
  if (/^Show the schedule[.?!]?$/i.test(words)) {
    return { message: local.map(([id, s]) => {
      const next = view(id).nextAt
      return (s.name || s.task || id) + ' · ' + (next ? new Date(next).toLocaleString('en-GB') : view(id).state)
    }).join('\n') || 'No scheduled tasks.' }
  }
  const status = /^What's in progress now[?]?$/i.test(words)
  if (status || /^(?:статус(?: команды)?|как дела|что (?:сейчас )?(?:в работе|происходит|делаете)|чем (?:заняты|занимаетесь)|покажи статус)[?.!]*$/i.test(words)) {
    const tasks = store.listTasks({ top: true, crew })
    const count = (state: string) => tasks.filter(t => t.state === state).length
    if (status) return { message: team.name + ' · ' + count('running') + ' running · ' + count('queued') + ' queued · ' + count('waiting') + ' waiting · ' + count('failed') + ' failed' }
    return { message: '«' + team.name + '». В работе ' + count('running') + ', в очереди ' + count('queued') + ', ждут ' + count('waiting') + ', ждут ответа ' + tasks.filter(t => t.asks).length + ', с ошибками ' + count('failed') + '.' }
  }
  if (/^(?:(?:покажи|какие|список|что|что у нас)\s+)?(?:у нас )?(?:по расписанию|расписание|постоянны(?:е|х) (?:задач[иа]?|дела?)|регулярные задачи|автоматизации)[?.!]*$/i.test(words)) return { message: all() }
  if (projectWork.test(words)) return submit()

  const role = /^(?:(?:поручи|назначь|пусть|отдай|попроси)\s+)?(ведущему|ведущий|исполнителю|исполнитель|проверяющему|проверяющий|ревьюеру|ревьюер)[,:\s]+/i.exec(words)
  const who = role ? /^вед/i.test(role[1]) ? 'lead' : /^исп/i.test(role[1]) ? 'builder' : 'reviewer' : input.who
  if (role) words = words.slice(role[0].length)
  const pause = /^(?:поставь(?:\s+(.+?))? на паузу|пауза|приостанови|приостановить)(?=$|[\s,:])/i.exec(words)
  const resume = /^(?:возобнови|возобновить|сними(?:\s+(.+?))? с паузы|снять с паузы|продолжи расписание)(?=$|[\s,:])/i.exec(words)
  const move = /^(?:перенеси|перенести|измени расписание|поменяй расписание|сдвинь)(?=$|\s)/i.exec(words)
  const action = pause || resume || move
  const setup = /^(?:поставь|создай|добавь|назначь|заведи|настрой|запланируй)(?:\s+себе)?\s+(?:(?:регулярную|постоянную|повторяющуюся)\s+задачу|постоянное дело|расписание|крон[- ]?задачу|cron[- ]?задачу|крон[- ]?джобу|автоматизацию)[,:\s]*/i.exec(words)
  const tail = action ? trim(action[1] ?? words.slice(action[0].length)) : trim(words.slice(setup?.[0].length ?? 0).replace(/^(?:поставь|создай|добавь|заведи)(?: себе)? задачу[,: ]+/i, ''))
  let parsed = schedule(tail, !!move)
  const recurringOrder = periodic.test(words) || recurring.test(words) || interval.test(words)
  const changing = !!(move && (parsed || recurringOrder || /расписание|на \d/i.test(words)))
  if (!pause && !resume && !changing && !setup && !recurringOrder && !parsed) return submit()
  if (!sources) throw new Error('Служба расписаний недоступна')

  const find = (name: string) => {
    const key = named(name)
    const exact = local.filter(([id, s]) => id === key || plain(s.name) === key)
    return exact.length ? exact : local.filter(([, s]) => !key || plain(s.name).includes(key))
  }
  const pickOne = () => clarify('Какое именно дело? Назовите его полностью.\n' + all())
  if (pause || resume) {
    const found = find(tail)
    if (found.length !== 1) return pickOne()
    const [source] = found[0]
    const before = view(source)
    if (resume && (before.pausedAll || before.state === 'locked')) return clarify(line(source))
    await sources.change(source, { enabled: !!resume })
    return { source, message: (pause ? 'Пауза. Уже начатая работа продолжится.\n' : 'Пауза снята.\n') + line(source) }
  }
  // An interpreter can only normalise the time. It cannot change the job, team, role or kind of operation.
  if (!parsed && interpret && !action && recurringOrder && !text.endsWith('?') && !/^(?:не |как |если |удали |отмени )/i.test(words)) {
    const candidate = schedule(clean(await interpret(text)), false)
    if (candidate?.rest && plain(text).includes(plain(candidate.rest))) parsed = candidate
    if (getConfig() !== config) return clarify('Настройки изменились. Повторите поручение.')
  }
  if (!parsed) return clarify(askTime)
  const { when, rest, preserveDays } = parsed
  if (!changing && (!rest || /^(?:не |как |что |если |например|допустим|расскажи |объясни |удали |отмени )/i.test(rest) || text.endsWith('?'))) return clarify(askTime)
  const matches = changing ? find(rest.replace(/\s+на$/i, '')) : local.filter(([, s]) => s.type === 'schedule' && plain(s.task ?? '') === plain(rest))
  if (changing && matches.length !== 1 || matches.length > 1) return pickOne()
  const [id, old] = matches[0] ?? []
  if (old && changing && preserveDays && old.when.days) when.days = old.when.days
  const count = timesADay(when, Date.now())
  const limit = SOURCE_RANGE.perDay[1]
  if (count > limit) return clarify('По этому расписанию получается ' + count + ' запусков в день, максимум ' + limit + '. Укажите окно, например «с 9 до 18», или увеличьте интервал.')
  const manual = old?.perDay !== undefined && old.perDay !== Math.max(USUAL_PER_DAY, timesADay(old.when, Date.now()))
  const perDay = manual ? old!.perDay : Math.max(USUAL_PER_DAY, count)
  const patch = { when, perDay, ...(who && (!changing || role) && { who }) }
  let source = id
  if (id) await sources.change(id, patch)
  else source = (await sources.add({ ...patch, crew, type: 'schedule', task: rest })).id
  if (weekdays) return { source, message: (id ? 'Schedule updated' : 'Scheduled') + ' for weekdays at ' + weekdays[1] + ' local time.' }
  return { source, message: (id ? 'Расписание обновлено.' : 'Постоянное дело создано.') + ' Часы машины, задачу выполняет команда.\n' + line(source) }
}
