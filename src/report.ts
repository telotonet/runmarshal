import { basename } from 'node:path'
import { awaits } from './accept.ts'
import { criteriaOf, doubts, planOf, said, weighty } from './crew.ts'
import { clipLine } from './handoff.ts'
import { redact } from './secrets.ts'
import type { Task } from './types.ts'

// What the owner hears about a task that came by itself: not more than six short lines. See "Итог" in docs/FACTORY.md.

export function reportOf(task: Task, steps: Task[]): string[] {
  const { ticket, title, state, note, checks, check, copy, refused, project } = task
  const run = checks?.findLast(({ before, ok }) => !before && ok !== undefined), criteria = criteriaOf(steps)
  const unknown = criteria.filter(({ met }) => met !== 'yes').map(({ text }) => bare(text)).join('; ')
  const good = [check && run?.ok && `«${clipLine(check, 60)}» прошла`, criteria.length > 0 && !unknown && 'проверяющий согласен'].filter(Boolean).join(', ')
  const but = [unknown && weighty(steps).at(-1)?.step === 'review' && `${good && 'Не подтверждено: '}${unknown}`, ...doubts(task, steps)].filter(Boolean).join('. ')
  const assumed = planOf(steps)?.assumed?.map(bare).join('; ')
  const over = state === 'done'
  const lines: [string, string | false | undefined][] = [
    ['', ticket ? `${ticket.key} ${ticket.title}` : title],
    [over ? 'Сделано' : 'Не закончено', (over ? said(steps, 240).join('. ') : note) || 'подробностей нет'],
    [good ? 'Проверено' : 'Не проверено', over && ([good, but].filter(Boolean).join('. ') || 'проверки не было')],
    ['Предположил', assumed],
    ['От вас', !over ? 'решить, продолжать или отклонить' : awaits(task) ? refused ? `принять: сам не смог, ${refused}` : 'принять или отклонить' : task.confirmed === false ? 'посмотреть результат' : 'ничего'],
    ['Где', copy?.branch ? `ветка ${copy.branch}` : awaits(task) ? `в отдельной копии. После приёмки попадёт в ${copy!.to === 'branch' ? 'новую ветку' : `папку ${basename(project)}`}` : over && !task.changes?.files ? 'файлы не менялись' : `папка ${basename(project)}`],
  ]
  return lines.filter(([, text]) => text).map(([name, text]) => redact(bare(clipLine(name ? `${name}: ${text}` : text as string, name ? 300 : 120))))
}

const bare = (text: string) => text.replace(/\.$/, '')
