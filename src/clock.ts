import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { clean } from './secrets.ts'
import { tr } from '../web/language.ts'

// What starts by itself on this Mac besides the crews: the crontab and the launchd jobs of the owner. Only to look at.

export interface Job { id: string, name: string, from: 'cron' | 'launchd', how: string, what: string, nextAt?: number }
const run = promisify(execFile)
const MINUTE = 60_000
const DAYS = [tr('вс'), tr('пн'), tr('вт'), tr('ср'), tr('чт'), tr('пт'), tr('сб')]
const two = (value: number | string) => String(value).padStart(2, '0')

const ALIASES: Record<string, string> = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *' }
const NAMES: Record<string, number> = Object.fromEntries([...['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].map((name, i) => [name, i + 1]), ...['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((name, i) => [name, i])])

/** The values of one field; undefined when it is not understood. */
function field(text: string, min: number, max: number): Set<number> | undefined {
  const values = new Set<number>()
  for (const part of text.toLowerCase().split(',')) {
    const [, from, to, step] = /^(\*|\d+|[a-z]{3})(?:-(\d+|[a-z]{3}))?(?:\/(\d+))?$/.exec(part) ?? []
    if (from === undefined) return undefined
    const number = (word: string) => /^\d+$/.test(word) ? Number(word) : NAMES[word] ?? NaN
    const a = from === '*' ? min : number(from), b = to !== undefined ? number(to) : from === '*' || step ? max : a, by = Number(step ?? 1)
    if (!(a >= min && b <= max && a <= b && by > 0)) return undefined
    for (let value = a; value <= b; value += by) values.add(value)
  }
  return values
}

export function nextCron(schedule: string, after: number): number | undefined {
  const parts = (ALIASES[schedule] ?? schedule).trim().split(/\s+/)
  if (parts.length !== 5) return undefined
  const [minutes, hours, dates, months, days] = [field(parts[0], 0, 59), field(parts[1], 0, 23), field(parts[2], 1, 31), field(parts[3], 1, 12), field(parts[4], 0, 7)]
  if (!minutes || !hours || !dates || !months || !days) return undefined
  if (days.has(7)) days.add(0)
  const at = new Date(after)
  at.setSeconds(0, 0)
  at.setMinutes(at.getMinutes() + 1)
  // With both a date and a day of the week cron takes either.
  const either = !parts[2].startsWith('*') && !parts[4].startsWith('*')
  const day = () => months.has(at.getMonth() + 1) && (either ? dates.has(at.getDate()) || days.has(at.getDay()) : dates.has(at.getDate()) && days.has(at.getDay()))
  for (let turns = 0; turns < 5000; turns++) {
    if (!day()) { at.setDate(at.getDate() + 1); at.setHours(0, 0) }
    else if (!hours.has(at.getHours())) at.setHours(at.getHours() + 1, 0)
    else if (!minutes.has(at.getMinutes())) at.setMinutes(at.getMinutes() + 1)
    else return at.getTime()
  }
}

export function cronWords(schedule: string): string {
  const text = ALIASES[schedule] ?? schedule, [minute, hour, date, month, day] = text.split(/\s+/)
  const plain = /^\d+$/
  const every = /^\*\/(\d+)$/
  if ([date, month, day].every(part => part === '*')) {
    if (minute === '*' && hour === '*') return tr('каждую минуту')
    if (every.test(minute) && hour === '*') return tr`каждые ${every.exec(minute)![1]} мин`
    if (plain.test(minute) && hour === '*') return tr`каждый час в :${two(minute)}`
    if (plain.test(minute) && every.test(hour)) return tr`каждые ${every.exec(hour)![1]} ч`
  }
  if (plain.test(minute) && plain.test(hour) && date === '*' && month === '*') {
    const at = `${two(hour)}:${two(minute)}`
    if (day === '*') return tr`каждый день в ${at}`
    if (day === '1-5') return tr`по будням в ${at}`
    if (/^[0-7](?:,[0-7])*$/.test(day)) return tr`${day.split(',').map(number => DAYS[Number(number) % 7]).join(', ')} в ${at}`
  }
  return text
}

export function readCrontab(text: string, now: number): Job[] {
  return text.split('\n').flatMap((line, index): Job[] => {
    const [, schedule, what] = /^\s*(@\w+|(?:[^\s#=]+\s+){4}[^\s]+)\s+(\S.*)$/.exec(line) ?? []
    if (!schedule || line.trimStart().startsWith('#')) return []
    const plain = schedule.replace(/\s+/g, ' '), nextAt = nextCron(plain, now)
    if (nextAt === undefined && plain !== '@reboot') return []
    const command = clean(what).slice(0, 300)
    return [{ id: `cron:${index}`, name: nameOf(command), from: 'cron', how: plain === '@reboot' ? tr('при включении Мака') : cronWords(plain), what: command, ...(nextAt && { nextAt }) }]
  })
}
const nameOf = (command: string) => command.replace(/^(?:cd\s+\S+\s*&&\s*)?/, '').split(/\s+/).slice(0, 3).map(word => word.split('/').at(-1)).join(' ').slice(0, 60)

type Calendar = Partial<Record<'Minute' | 'Hour' | 'Day' | 'Weekday' | 'Month', number>>
export function readAgent(file: string, plist: any, now: number): Job[] {
  const { Label, StartInterval, StartCalendarInterval, ProgramArguments, Program } = plist ?? {}
  const what = clean([ProgramArguments ?? Program].flat().filter(Boolean).join(' ')).slice(0, 300), name = clean(Label) || file
  if (typeof StartInterval === 'number') return [{ id: `launchd:${file}`, name, from: 'launchd', how: StartInterval < 60 ? tr`каждые ${StartInterval} сек` : StartInterval < 3600 ? tr`каждые ${Math.round(StartInterval / 60)} мин` : tr`каждые ${Math.round(StartInterval / 360) / 10} ч`, what }]
  if (!StartCalendarInterval) return []
  const times = [StartCalendarInterval].flat().map(({ Minute, Hour, Day, Month, Weekday }: Calendar) => [Minute, Hour, Day, Month, Weekday].map(part => part ?? '*').join(' '))
  const next = times.map(time => nextCron(time, now)).filter(at => at !== undefined)
  return [{ id: `launchd:${file}`, name, from: 'launchd', how: [...new Set(times.map(cronWords))].slice(0, 3).join('; '), what, ...(next.length && { nextAt: Math.min(...next) }) }]
}

let last: { at: number, jobs: Job[] } | undefined
export async function jobs(now = Date.now()): Promise<Job[]> {
  if (last && now - last.at < 30_000) return last.jobs
  const folder = join(homedir(), 'Library/LaunchAgents')
  let files: string[] = []
  try { files = readdirSync(folder).filter(name => name.endsWith('.plist')).slice(0, 100) } catch {}
  const [cron, agents] = await Promise.all([
    run('crontab', ['-l'], { timeout: 5000 }).then(({ stdout }) => readCrontab(stdout, now), () => []),
    Promise.all(files.map(file => run('plutil', ['-convert', 'json', '-o', '-', join(folder, file)], { timeout: 5000 }).then(({ stdout }) => readAgent(file, JSON.parse(stdout), now), () => []))),
  ])
  last = { at: now, jobs: [...cron, ...agents.flat()] }
  return last.jobs
}
