import { tr } from './language.ts'
import type { Deed } from '../src/marshal.ts'

// What the Marshal does and offers, in the words of the owner: on the page and on the phone alike.

const short = (text: unknown, most = 90) => { const line = String(text ?? '').replace(/\s+/g, ' '); return line.length > most ? `${line.slice(0, most - 1)}…` : line }

const RUN: Record<string, string> = { take: tr('Взять в работу'), next: tr('Пустить работу дальше'), retry: tr('Повторить шаг работы'), stop: tr('Остановить работу'), say: tr('Уточнить работу') }

/** The rest of what stands behind a button, whole. */
export const deedRest = ({ args }: Pick<Deed, 'args'>, title: string): string => [args.text, args.duty, args.why].filter(text => typeof text === 'string' && text.trim() && !title.includes(text)).join('\n\n')

export function deedWords({ do: name, args, state }: Pick<Deed, 'do' | 'args' | 'state'>, names: { crew(id: string): string, session(id: string): string }): string {
  // What the owner is asked to agree to is shown by its own words, and what is done by its name.
  const work = short(state === 'done' && args.title ? args.title : args.text), crew = names.crew(args.crew)
  switch (name) {
    case 'task': return tr`Задача для «${crew}»: ${work}`
    case 'project': return tr`Команда на папке ${args.folder}` + (args.name ? ` «${short(args.name)}»` : '')
    case 'goal': return tr`Общее дело: ${work}` + (Array.isArray(args.crews) ? ` (${args.crews.map(id => names.crew(String(id))).join(', ')})` : '')
    case 'run': return `${RUN[args.word] ?? short(args.word)}: ${args.run}`
    case 'say': return tr`Передать команде: ${short(args.text)}`
    case 'stop': return tr`Остановить задачу ${args.task}`
    case 'report': return args.on === false ? tr('Не рассказывать каждый день') : tr`Рассказывать каждый день в ${args.at ?? ''}`
    case 'order': return tr`Расписание «${crew}»: ${short(args.text)}`
    case 'write': return tr`Написать в «${names.session(args.id)}»: ${short(args.text)}`
    case 'link': return tr`Связать «${names.session(args.a)}» и «${names.session(args.b)}»`
    case 'flow': return tr`Взять в процесс: ${short(args.ticket ?? args.text)}` + (args.flow ? ` (${short(args.flow)})` : '')
    case 'flow_new': return tr`Новый процесс «${args.name ?? ''}»`
    case 'remember': return tr`Запомнить: ${short(args.text)}`
    default: return short(args.text ?? name)
  }
}
