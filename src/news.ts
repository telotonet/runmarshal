import { clipLine, fenceAfter, NEWS, quote } from './handoff.ts'
import { redact } from './secrets.ts'
import type { CrewNews } from './types.ts'

// The lines by which an agent speaks to a linked crew. See "Разговор команд" in docs/FACTORY.md.

const LONGEST = 600
const LINES_MOST = 60 // of one text: more than any limit lets through
const KINDS = { TELL: 'tells', ASK: 'asks', ANSWER: 'answers' } as const

/** `lost`: a name in quotes that no crew has. Without both the line names nobody. */
export interface Line { kind: Exclude<CrewNews['kind'], 'facts'>, name?: string, lost?: string, about?: number, text: string }

const LINE = /^BATON:[\s*_]*(TELL|ASK|ANSWER)\b[\s*_:]*(.*)$/i
const OPENS = /^[«"“„'‘]/, CLOSES = /^[»"”“'’]/
const QUOTED = /^[«"“„'‘]([^»"”“'’]{1,80})[»"”“'’](.*)$/

/** What the agent itself says to others. A quotation, a piece of code and the pattern itself say nothing. `names`: of all crews. */
export function readNews(text: string, names: string[]): Line[] {
  if (!NEWS.test(text)) return []
  const known = names.toSorted((a, b) => b.length - a.length)
  const found: Line[] = []
  let fence = ''
  for (const line of text.split('\n')) {
    if (found.length >= LINES_MOST) break
    const before = fence
    fence = fenceAfter(line, fence)
    if (before || fence) continue
    const bare = line.replace(/^[\s*_#-]+/, ''), whole = bare.startsWith('`') ? /^`([^`]+)`[\s*_]*$/.exec(bare)?.[1] ?? '' : bare
    const [, verb, said] = LINE.exec(whole.trim()) ?? []
    if (!verb) continue
    const kind = KINDS[verb.toUpperCase() as keyof typeof KINDS]
    const { said: words, ...to } = kind === 'answers' ? numbered(said) : named(said, known)
    const clean = words.replace(/^[\s*_:.,—–-]+/, '').replace(/\s*\*+\s*$/, '').trim()
    // A key that is cut in half would not be known for a key any more.
    if (clean && !clean.startsWith('<')) found.push({ kind, ...to, text: clipLine(redact(clean), LONGEST) })
  }
  return found
}

function numbered(rest: string): { about?: number, said: string } {
  const [, about, said] = /^(?:№|#)?\s*(\d{1,12})\b(.*)$/.exec(rest) ?? []
  return about ? { about: Number(about), said } : { said: rest }
}

// Names may hold spaces and quotes themselves, so the longest that fits is meant.
function named(rest: string, known: string[]): { name?: string, lost?: string, said: string } {
  const begins = (text: string, name: string) => text.slice(0, name.length).toLowerCase() === name.toLowerCase()
  for (const name of known) {
    const inside = rest.slice(1), after = inside.slice(name.length)
    if (OPENS.test(rest) && begins(inside, name) && CLOSES.test(after)) return { name, said: after.slice(1) }
    const plain = rest.slice(name.length)
    if (begins(rest, name) && !/^(?:[\p{L}\p{N}_]|-[\p{L}\p{N}])/u.test(plain)) return { name, said: plain }
  }
  const [, lost, said] = QUOTED.exec(rest) ?? []
  return lost ? { lost: lost.trim(), said } : { said: rest }
}

/** As the agents of the crew that gets it read it. `name`: of the crew that has said it. */
export function newsText({ id, kind, text }: Pick<CrewNews, 'id' | 'kind' | 'text'>, name: string): string {
  const says = { tells: ' сообщает', asks: ` спрашивает (вопрос ${id})`, answers: ' отвечает на твой вопрос', facts: '' }[kind]
  return `«${name}»${says}: ${text}`
}

const SAID_LIMIT = 2000

/** What this crew has already said to its neighbours, so that its next agent does not say or ask it again. The newest stay when there is no room. */
export function saidText(said: { name: string, kind: CrewNews['kind'], text: string }[]): string {
  const lines: string[] = []
  let room = SAID_LIMIT
  for (const { name, kind, text } of said.toReversed()) {
    const line = `- «${name}», ${{ tells: 'сообщили', asks: 'спросили', answers: 'ответили', facts: '' }[kind]}: ${clipLine(redact(text), 400)}`
    if (line.length > room) break
    room -= line.length + 1
    lines.unshift(line)
  }
  return lines.length ? `Не повторяй и не переспрашивай: ответ придёт сам.\n${quote(lines.join('\n'))}` : ''
}

const NEAR_LIMIT = 1200
const COMMON_MOST = 12
const OTHERS_MOST = 8

/** A linked crew at work. Without `title` nobody may know what it does. `files`: unset when git has not told in time. `common`: which of them we have changed too. */
export interface Near { name: string, title?: string, who?: string[], files?: string[], common?: string[] }

/** What linked crews do now, for whoever begins a step. */
export function nearText(near: Near[]): string {
  const lines = near.toSorted((a, b) => (b.common?.length ?? 0) - (a.common?.length ?? 0)).map(({ name, title, who = [], files = [], common = [] }) => {
    if (title === undefined) return `«${name}»: занята другой задачей`
    const others = files.filter(file => !common.includes(file))
    const told = common.length ? [`общие с вами ${listed(common, COMMON_MOST)}`, others.length && `ещё ${listed(others, OTHERS_MOST)}`].filter(Boolean).join('; ') : listed(others, OTHERS_MOST)
    return `«${name}»: «${clipLine(redact(title), 100)}»${who.length ? ` (${who.length > 1 ? 'делают' : 'делает'} ${who.map(who => clipLine(redact(who), 40)).join(', ')})` : ''}.${told && ` Файлы: ${told}`}`
  })
  const room = NEAR_LIMIT - quote('').length
  let text = ''
  for (const line of lines) {
    const next = text ? `${text}\n${line}` : clipLine(line, room)
    if (next.length > room) break
    text = next
  }
  return text && quote(text)
}

/** Baton itself, about a work that is in the folder now. */
export const acceptedText = (title: string, files: string[], common: string[]): string =>
  clipLine(`Принята работа «${clipLine(redact(title), 100)}». Изменились ${listed([...common, ...files.filter(file => !common.includes(file))], COMMON_MOST)}`, LONGEST)

const listed = (files: string[], most: number): string => `${files.slice(0, most).join(', ')}${files.length > most ? ` и ещё ${files.length - most}` : ''}`
