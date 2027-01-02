import { tr } from './language.ts'
import type { Deed } from '../src/marshal.ts'

// What the Marshal does and offers, in the words of the owner: on the page and on the phone alike.

const short = (text: unknown, most = 90) => { const line = String(text ?? '').replace(/\s+/g, ' '); return line.length > most ? `${line.slice(0, most - 1)}…` : line }

export function deedWords({ do: name, args, state }: Pick<Deed, 'do' | 'args' | 'state'>, names: { crew(id: string): string, session(id: string): string }): string {
  // What the owner is asked to agree to is shown by its own words, and what is done by its name.
  const work = short(state === 'done' && args.title ? args.title : args.text), crew = names.crew(args.crew)
  switch (name) {
    case 'task': return tr`Задача для «${crew}»: ${work}`
    case 'project': return tr`Команда на папке ${args.folder}`
    case 'goal': return tr`Общее дело: ${work}`
    case 'say': return tr`Передать команде: ${short(args.text)}`
    case 'stop': return tr`Остановить задачу ${args.task}`
    case 'report': return args.on === false ? tr('Не рассказывать каждый день') : tr`Рассказывать каждый день в ${args.at ?? ''}`
    case 'order': return tr`Расписание «${crew}»: ${short(args.text)}`
    case 'write': return tr`Написать в «${names.session(args.id)}»: ${short(args.text)}`
    case 'link': return tr`Связать «${names.session(args.a)}» и «${names.session(args.b)}»`
    case 'flow': return tr`Взять в процесс: ${short(args.ticket ?? args.text)}`
    case 'flow_new': return tr`Новый процесс «${args.name ?? ''}»`
    case 'remember': return tr`Запомнить: ${short(args.text)}`
    default: return short(args.text ?? name)
  }
}
