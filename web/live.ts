import { tr } from './language.ts'
import type { Graph, GraphMember, Helper, LiveNode, NodeState } from '../src/types.ts'
import { brief, mark, took } from './course.ts'
import { doingLine, tokensLine, voiceLine } from './graph.ts'
import { el, type Child } from './parts.ts'

// What the daemon tells the open page, see "SSE" in docs/LIVE.md.

/** Reads a stream of events piece by piece: the network may cut an event anywhere. */
export function reader(hear: (event: string, data: string) => void): (piece: string) => void {
  let rest = '', event = '', data: string[] = []
  return piece => {
    const lines = (rest + piece).split('\n')
    rest = lines.pop()!
    for (const line of lines.map(line => line.replace(/\r$/, ''))) {
      const [, field, value] = /^(event|data): ?(.*)$/.exec(line) ?? []
      if (field === 'event') event = value!
      if (field === 'data') data.push(value!)
      if (line) continue
      if (data.length) hear(event, data.join('\n'))
      event = ''
      data = []
    }
  }
}

const HELPERS = 12 // as many as the graph carries

/** Puts the fresh words and numbers where they belong. They are whole values, so a missed event breaks nothing. */
export function apply(graph: Graph, nodes: LiveNode[]): void {
  const members = new Map(graph.crews.flatMap(crew => crew.members.map(member => [member.task, { member, task: crew.task }] as const)))
  for (const { step, helper, voice, spent } of nodes) {
    const { member, task } = members.get(step) ?? {}
    if (!member) continue
    const at = Math.max(member.signalAt ?? 0, voice?.at ?? 0, helper?.voice?.at ?? 0)
    if (at) member.signalAt = at
    if (voice) member.voice = voice
    if (spent) {
      // The whole task grows by as much as the member has.
      const more = spent.tokens - (member.spent?.tokens ?? 0), stop = task?.course?.stops.find(({ id }) => id === step)
      for (const sum of [task, stop]) if (sum) sum.spent = { ...sum.spent, ...spent, tokens: (sum.spent?.tokens ?? 0) + more }
      member.spent = spent // all that the member has spent, as in the graph; an exact number may be less than the estimate before it
    }
    if (!helper) continue
    const { helpers = [], helped = helpers.length } = member, index = helpers.findIndex(({ id }) => id === helper.id)
    member.helpers = index < 0 ? [...helpers, helper].slice(-HELPERS) : helpers.with(index, helper)
    member.helped = index < 0 ? helped + 1 : helped
  }
}

// ---------- the panel of an agent ----------

const HELPER_STATES: Record<Helper['state'], [NodeState, string]> = {
  working: ['working', tr('Работает')], waiting: ['waiting', tr('Ждёт')], done: ['done', tr('Закончил')], failed: ['failed', tr('Не получилось')], lost: ['idle', tr('Не дождались')],
}
const MUTE = tr('Не рассказывает, что делает')

/** What it thinks or says this moment, and the last deed. Nothing is made up: what the program does not tell is called so. */
export function wordsBlock(member: GraphMember, live: boolean): Child[] {
  const { state, voice, result } = member, doing = state === 'done' ? undefined : doingLine(member)
  if (!voice?.text || state === 'done') return [
    (voice || doing) && el('h3', '', tr('Сейчас')), (voice || doing) && el('p', '', voiceLine(voice) ?? doing!),
    live && !voice && state === 'working' && el('p', 'small', tr('Своих слов эта программа пока не показала')),
    result && el('h3', '', tr('Результат')), result && el('p', 'long', result),
  ]
  const speech = voice.kind === 'thinks' || voice.kind === 'says'
  return [el('h3', '', voice.kind === 'thinks' ? tr('О чём думает') : speech ? tr('Что говорит') : tr('Сейчас')), el('p', 'voice', speech ? voice.text : voiceLine(voice)!),
    // "обдумывает" is said in better words already
    speech && doing && !/^обдумывает/i.test(doing) && el('p', 'small', tr`Последнее дело: ${doing.charAt(0).toLowerCase()}${doing.slice(1)}`)]
}

/** How much is spent by the agent itself and by its helpers. The bar is drawn only when both are known. */
export function spentBlock({ spent, helpers = [], state }: GraphMember): Child[] {
  if (!spent) return state === 'working' || state === 'checking' ? [el('h3', '', tr('Токены')), el('p', 'small', tr('Посчитаем, когда закончит'))] : []
  const others = helpers.reduce((sum, { spent }) => sum + (spent?.tokens ?? 0), 0), own = spent.tokens - others
  const about = spent.about || helpers.some(({ spent }) => spent?.about), silent = helpers.some(({ spent }) => !spent || spent.partial)
  const line = (tokens: number) => tokensLine({ tokens, ...(about && { about: true as const }) })
  const bar = others > 0 && own > 0 && el('div', 'share', el('i', 'own'), el('i', 'theirs'))
  if (bar) {
    (bar.firstChild as HTMLElement).style.flexGrow = String(own);
    (bar.lastChild as HTMLElement).style.flexGrow = String(others)
  }
  return [el('h3', '', tr('Токены')), el('p', 'total', tokensLine(spent)), bar,
    bar && el('p', 'legend', el('span', 'own', tr`Сам ${line(own)}`), el('span', 'theirs', tr`Помощники ${line(others)}`)),
    silent && helpers.length > 0 && el('p', 'small', tr('Не все помощники говорят, сколько потратили'))]
}

/** Every helper is a line that opens. `open` keeps the opened ones while the numbers change. */
export function helpersBlock({ helpers = [], helped = 0 }: GraphMember, open: Set<string>, now: number): Child[] {
  if (!helpers.length) return []
  const ids = new Set(helpers.map(({ id }) => id)), of = (parent?: string) => helpers.filter(item => (item.parent && ids.has(item.parent) ? item.parent : undefined) === parent)
  const tree = (parent: string | undefined, depth: number): [Helper, number][] => of(parent).flatMap(item => [[item, depth] as [Helper, number], ...tree(item.id, depth + 1)])
  const row = ([item, depth]: [Helper, number]) => {
    const { id, name, state, voice, asked, result, spent, mute, since, ended } = item, [dot, word] = HELPER_STATES[state], over = ended !== undefined || ['done', 'failed', 'lost'].includes(state)
    const words = over ? word : mute ? MUTE : voiceLine(voice) ?? word, tokens = tokensLine(spent?.tokens ? spent : undefined)
    const head = el('summary', '', mark(dot), el('span', '', el('b', '', name), el('span', '', words)), el('span', 'cost', tokens))
    head.id = `helper-${id}`
    const node = el('details', 'helper', head, el('div', 'about-helper',
      asked && el('h3', '', tr('Попросили')), asked && el('p', 'long', asked), result && el('h3', '', state === 'failed' ? tr('Что вышло') : tr('Ответ')), result && el('p', 'long', result),
      el('p', 'small', [`${word}${ended !== undefined && ended > since ? ` ${took(ended - since)}` : !over && now - since >= 60_000 ? ` ${brief(now - since)}` : ''}`, !tokens && !over && tr('расход посчитаем, когда закончит')].filter(Boolean).join(', '))))
    node.open = open.has(id)
    node.ontoggle = () => { if (node.isConnected) node.open ? open.add(id) : open.delete(id) }
    if (depth) node.classList.add('deeper')
    return el('li', '', node)
  }
  return [el('h3', '', tr('Помощники')), el('ul', 'helpers', ...tree(undefined, 0).map(row)), helped > helpers.length && el('p', 'small', tr`Всего позвал ${helped}, здесь последние ${helpers.length}`)]
}
