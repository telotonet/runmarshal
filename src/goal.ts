import { courseOf, placesOf } from './course.ts'
import { clipLine } from './handoff.ts'
import { USUAL } from './limits.ts'
import type { AllLimits, Criterion, FileDiff, Handover, JournalEntry, Leg, OwnRole, Spent, Stop, Task, TaskState } from './types.ts'

// A common goal of several crews. Pure rules and data shapes only: no database writes, no processes. See "Общая цель" in docs/FACTORY.md.

export const GOAL_CREWS_MIN = 2
export const GOAL_CREWS_MAX = 4
export const GOAL_TEXT_MAX = 4000 // of the agreement and of every part of it
export const GOAL_TITLE_MAX = 200
export const GOAL_DONE_MAX = 500 // one point of what has to come out
export const GOAL_DONE_COUNT = 20
export const GOAL_ROUNDS_MAX = 2
export const GOAL_AGREEMENT_MAX = 2
export const GOAL_QUESTIONS_MAX = 3

export const GOAL_FROM_LEAD = 'Общий ведущий передал'

/** The root of a common goal: it never runs an agent itself and is shown apart from the crews. */
export const isGoalRoot = (task: Pick<Task, 'mode' | 'parent'>): boolean => task.mode === 'goal' && task.parent === undefined
/** A step of the common lead of a goal root: the agreement or the joint check. */
export const isGoalStep = (task: Pick<Task, 'parent' | 'step'>): boolean => task.parent !== undefined && (task.step === 'agree' || task.step === 'joint')
/** Either the root of a goal or its common lead step. Not a task in a folder of a crew. */
export const isGoalLead = (task: Pick<Task, 'mode' | 'parent' | 'step'>): boolean => isGoalRoot(task) || isGoalStep(task)
export const isGoalOver = ({ goalState }: Pick<Task, 'goalState'>): boolean => goalState?.phase === 'accepted' || goalState?.phase === 'rejected'
/** The goal is not over and holds this crew. One for which a single crew was enough holds nobody: that crew has an ordinary task. */
export const inGoal = (root: Task, crew: string): boolean => isGoalRoot(root) && !isGoalOver(root) && !root.goalState?.one && (root.crews ?? []).includes(crew)
/** A note of the common lead to a part, never the words of the owner. */
export const isGoalNote = (entry: Pick<JournalEntry, 'kind' | 'agent' | 'text'>): boolean =>
  (entry.kind === 'user' && entry.agent === 'goal') || (entry.kind === 'note' && entry.agent === 'baton' && entry.text.startsWith(GOAL_FROM_LEAD))

export interface GoalPart {
  crew: string
  title: string
  text: string
  after?: number[]
  task?: string
}

export interface GoalAgreement {
  text: string
  examples?: string[]
  parts: GoalPart[]
  done: string[]
}

export interface GoalFinding {
  crew: string
  serious: boolean
  file?: string
  text: string
}

export interface GoalState {
  phase: 'agree' | 'parts' | 'joint' | 'accept' | 'accepted' | 'rejected'
  version: number
  agreement?: GoalAgreement
  rounds: number
  findings?: GoalFinding[]
  one?: { crew: string, task: string }
  accept?: {
    agreed: string[]
    parts: GoalAcceptPart[]
    error?: string
  }
  error?: string
  anyway?: true            // with `error`: the check has said its word, and the owner may take the work as it is
  since?: number           // so many first checks of this version do not count any more: the owner has gone on after them
  reason?: string
}

export interface GoalAcceptPart {
  task: string
  before?: string
  applied?: string
  along?: string[]         // what git does not keep and baton takes to the folder itself
  state: 'pending' | 'applied' | 'accepted' // applied: it lies in the project folder, until it is really back
}

export interface GoalPartView {
  crew: string
  crewName?: string
  task?: string            // unset: not begun yet
  title: string
  state: TaskState
  asks?: 'answer'          // its crew waits for an answer of the owner
  line?: string
  stops?: Stop[]
}

/** What the owner sees of a goal. The page and its demo use this very type, see web/goal.ts. */
export interface GoalView {
  id: string
  text: string
  crews: string[]
  phase: GoalState['phase'] // where it is; one that has stopped keeps the phase it was in
  state: TaskState         // of its root; stopped: it waits for the owner, `question` or `error` says why
  line: string
  agreement?: Pick<GoalAgreement, 'text' | 'examples' | 'done'>
  fix?: true               // a word of the owner still makes a new version of the agreement
  parts: GoalPartView[]
  one?: string             // one crew was enough: its id, and the only part is its ordinary task
  joint?: { round: number, state: TaskState, line?: string, findings?: GoalFinding[], outcome?: 'passed' | 'partly' | 'failed' } // partly: something could not be checked
  accept?: { ready: boolean, error?: string } // error: why the last acceptance has not worked out, it may be repeated
  awaits?: 'accept'
  asks?: 'answer'
  question?: string        // of the common lead, whole
  error?: string           // why it has stopped
  round?: number
  at: number
}

export interface GoalHandoverPart {
  task: string
  crew: string
  crewName: string
  project: string
  to: 'folder' | 'branch'
  branch?: string
  files?: FileDiff[]
  along: string[]
  lost: { path: string, why: string }[] // `path` is "<task>:<path>", the key of the owner's consent
  facts?: Handover['facts']
  unknown?: string
}

export interface GoalHandover {
  parts: GoalHandoverPart[]
}

export type GoalAnswer = GoalAgreement | { one: string } | { questions: string[] }
export type GoalNames = Record<string, string | undefined>

export interface JointReview {
  criteria: { n: number, met: Criterion['met'], how?: string }[]
  findings: GoalFinding[]
}

export interface GoalNote {
  crew: string
  task: string
  text: string
  by: 'goal'
}

export type GoalNext =
  | { act: 'agree', why?: string, blocked?: string }
  | { act: 'save', agreement: GoalAgreement, version: number }
  | { act: 'one', crew: string, text: string, task?: string }
  | { act: 'ask', questions: string[] }
  | { act: 'part', index: number, part: GoalPart, after: string[] }
  | { act: 'joint', round: number }
  | { act: 'findings', round: number, findings: GoalFinding[], notes: GoalNote[] }
  | { act: 'stop', note: string, round?: number, findings?: GoalFinding[], anyway?: true }
  | { act: 'finish', note: string, awaits?: 'accept', round?: number, findings?: GoalFinding[] }
  | { act: 'wait', why: string }

export interface GoalViewLook {
  stepsOf?: (task: string) => Task[]
  limitsOf?: (crew: string) => AllLimits
  ownOf?: (crew: string) => OwnRole[]
  legsOf?: (task: string) => Leg[]
  spent?: (task: string) => Spent | undefined
  ai?: (leg: Leg) => string
  asks?: (task: Task) => boolean // whether it waits for the words of the owner, see waitsAnswer()
}

export interface GoalHandoverInput {
  task: Task
  files?: FileDiff[]
  along?: string[]
  lost?: { path: string, why: string }[]
  facts?: Handover['facts']
  unknown?: string
}

// ---------- reading answers ----------

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const line = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined
const lines = (value: unknown): string[] => (Array.isArray(value) ? value : [value]).map(line).filter((item): item is string => item !== undefined)

// A line break inside a JSON string is always escaped, so a fence at the start of a line is never a part of the JSON.
const FENCED = /^[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)\n[ \t]*```/gim

// The last block that makes sense wins: agents like to repeat the example first.
function readLast<T>(text: string, read: (value: Record<string, unknown>) => T): T {
  const fenced = [...text.matchAll(FENCED)].map(found => found[1]).reverse()
  const from = text.indexOf('{'), to = text.lastIndexOf('}')
  const bare = from < 0 || to < from ? '' : text.slice(from, to + 1)
  let problem: string | undefined
  for (const [index, block] of [...fenced, bare].entries()) {
    let value: unknown
    try {
      value = JSON.parse(block)
    } catch {
      if (index < fenced.length) problem ??= 'блок ```json записан с ошибкой'
      continue
    }
    if (!isObject(value)) continue
    try {
      return read(value)
    } catch (error) {
      problem ??= (error as Error).message
    }
  }
  throw new Error(problem ?? 'в ответе нет блока ```json')
}

const nameOf = (crew: string | undefined, names: GoalNames): string => (crew && names[crew]) || crew || ''
const knownText = (crews: string[], names: GoalNames): string => crews.map(id => names[id] ? `«${names[id]}» (${id})` : id).join(', ')

function checkCrews(crews: string[], names: GoalNames): string[] {
  if (!Array.isArray(crews) || crews.length < GOAL_CREWS_MIN || crews.length > GOAL_CREWS_MAX) {
    throw new Error(`в общем деле нужно от ${GOAL_CREWS_MIN} до ${GOAL_CREWS_MAX} команд, а передано ${Array.isArray(crews) ? crews.length : 0}`)
  }
  const seen = new Set<string>()
  for (const id of crews) {
    if (!line(id)) throw new Error('в списке команд пустой id')
    if (seen.has(id)) throw new Error(`команда «${nameOf(id, names)}» указана дважды`)
    seen.add(id)
  }
  return crews
}

/** Validates the list of crews of a goal: 2..4 distinct ids. Returns the same list. */
export function checkGoalCrews(crews: string[], names: GoalNames = {}): string[] {
  return checkCrews(crews, names)
}

/** Finds a crew by id or by its exact name, case-insensitive. Returns its id. */
export function crewFrom(value: unknown, crews: string[], names: GoalNames = {}, place = 'команда'): string {
  const raw = line(value)
  if (!raw) throw new Error(`${place}: укажите id или имя команды`)
  if (crews.includes(raw)) return raw
  const lower = raw.toLowerCase()
  const byId = crews.filter(id => id.toLowerCase() === lower)
  if (byId.length === 1) return byId[0]
  const byName = crews.filter(id => (names[id] ?? '').toLowerCase() === lower)
  if (byName.length === 1) return byName[0]
  // As baton itself writes it in the prompt: «Имя» (id).
  const both = /^«?(.*?)»?\s*\(([^()]+)\)$/.exec(raw), named = both && crews.find(id => id.toLowerCase() === both[2]!.trim().toLowerCase())
  if (named && [named, names[named] ?? ''].some(name => name.toLowerCase() === both[1]!.trim().toLowerCase())) return named
  if (byName.length > 1) throw new Error(`${place} «${raw}» подходит нескольким командам: ${byName.map(id => `${nameOf(id, names)} (${id})`).join(', ')}. Укажите id`)
  throw new Error(`неизвестная ${place} «${raw}». В общем деле: ${knownText(crews, names) || 'ни одной'}`)
}

/** Last valid ```json block: an agreement, one crew, or questions to the owner. */
export function readAgreement(text: string, crews: string[], names: GoalNames = {}): GoalAnswer {
  checkCrews(crews, names)
  return readLast(text, value => {
    const hasParts = value.parts !== undefined, hasOne = value.one !== undefined, hasQuestions = value.questions !== undefined
    const kinds = Number(hasParts) + Number(hasOne) + Number(hasQuestions)
    if (kinds > 1) throw new Error('нужно что-то одно: части (parts), одна команда (one) или вопросы владельцу (questions)')
    if (!kinds) throw new Error('в договорённости нет ни parts, ни one, ни questions')

    if (hasOne) {
      if (typeof value.one !== 'string') throw new Error('one: нужно имя или id одной из команд')
      const crew = crewFrom(value.one, crews, names)
      return { one: crew }
    }

    if (hasQuestions) {
      if (!Array.isArray(value.questions)) throw new Error('questions: нужен список вопросов владельцу')
      if (value.questions.length > GOAL_QUESTIONS_MAX) throw new Error(`вопросов ${value.questions.length}, а можно не больше ${GOAL_QUESTIONS_MAX}`)
      const questions = value.questions.map((item, index) => {
        const question = line(item)
        if (!question) throw new Error(`вопрос ${index + 1} пустой`)
        return question
      })
      if (!questions.length) throw new Error('в questions нет ни одного вопроса владельцу')
      return { questions }
    }

    const agreementText = line(value.text)
    if (!agreementText) throw new Error('в договорённости нет текста: нужно непустое поле text')
    if (agreementText.length > GOAL_TEXT_MAX) throw new Error(`текст договорённости длиннее ${GOAL_TEXT_MAX} знаков: ${agreementText.length}`)
    if (!Array.isArray(value.parts)) throw new Error('в договорённости нет частей: нужен список parts')

    const seen = new Set<string>()
    const parts: GoalPart[] = value.parts.map((item, index) => {
      if (!isObject(item)) throw new Error(`часть ${index + 1}: нужен объект с полями crew, title, text`)
      const crew = crewFrom(item.crew, crews, names)
      if (seen.has(crew)) throw new Error(`команда «${nameOf(crew, names)}» названа в частях дважды`)
      seen.add(crew)
      const title = line(item.title)
      if (!title) throw new Error(`в части ${index + 1} нет названия: нужно непустое поле title`)
      if (title.length > GOAL_TITLE_MAX) throw new Error(`название части ${index + 1} длиннее ${GOAL_TITLE_MAX} знаков: ${title.length}`)
      const partText = line(item.text)
      if (!partText) throw new Error(`в части ${index + 1} нет текста: нужно непустое поле text`)
      if (partText.length > GOAL_TEXT_MAX) throw new Error(`текст части ${index + 1} длиннее ${GOAL_TEXT_MAX} знаков: ${partText.length}`)
      let after: number[] | undefined
      if (item.after !== undefined) {
        if (!Array.isArray(item.after)) throw new Error(`в части ${index + 1} after: нужен список номеров более ранних частей`)
        const numbers = item.after.map(Number)
        const wrong = numbers.find(n => !Number.isInteger(n) || n < 1 || n >= index + 1)
        if (wrong !== undefined) throw new Error(`в части ${index + 1} неверный after: ${item.after.map(String).join(', ')}. Можно только номера более ранних частей: от 1 до ${index}`)
        after = [...new Set(numbers)]
      }
      return { crew, title, text: partText, ...(after !== undefined && { after }) }
    })
    const missing = crews.find(id => !seen.has(id))
    if (missing) throw new Error(`нет части для команды «${nameOf(missing, names)}» (${missing})`)
    if (value.parts.length !== crews.length) throw new Error(`в договорённости должно быть ровно по одной части на каждую из ${crews.length} команд, а частей ${value.parts.length}`)

    const done = lines(value.done)
    if (!done.length) throw new Error('в договорённости нет критериев готовности: нужен непустой список done')
    if (done.length > GOAL_DONE_COUNT) throw new Error(`в done пунктов ${done.length}, а можно не больше ${GOAL_DONE_COUNT}`)
    const long = done.findIndex(item => item.length > GOAL_DONE_MAX)
    if (long >= 0) throw new Error(`пункт ${long + 1} в done длиннее ${GOAL_DONE_MAX} знаков: ${done[long].length}`)
    const examples = lines(value.examples)
    return { text: agreementText, ...(examples.length && { examples }), parts, done }
  })
}

/** Same agreement, ignoring the task ids that baton adds to its parts. */
export function agreementKey(agreement: GoalAgreement): string {
  return JSON.stringify({
    text: agreement.text,
    examples: agreement.examples ?? [],
    parts: agreement.parts.map(({ crew, title, text, after }) => ({ crew, title, text, after: after ?? [] })),
    done: agreement.done,
  })
}

/**
 * One stable text of the agreement: whole for the joint review, and for the crew of the part `mine` with its own duty alone.
 * A lead who reads in detail what the others do plans that too, and builds their project inside his own.
 */
export function goalAgreementText(agreement: GoalAgreement, names: GoalNames = {}, mine?: number): string {
  const out: string[] = [`Договорённость о стыке: ${agreement.text}`]
  if (agreement.examples?.length) out.push('', 'Примеры:', ...agreement.examples.map(example => `- ${example}`))
  out.push('', 'Части:')
  agreement.parts.forEach((part, index) => {
    const crewName = nameOf(part.crew, names)
    const order = part.after?.length ? `после частей ${part.after.join(', ')}` : 'можно начинать сразу'
    out.push(`${index + 1}. Команда «${crewName}»${part.crew !== crewName ? ` (${part.crew})` : ''}: ${part.title}${mine === undefined ? '' : mine === index ? ' (это ваша часть)' : ' (не ваша)'}`)
    if (mine === undefined) out.push(`   ${part.text}`)
    out.push(`   Порядок: ${order}`)
  })
  out.push('', mine === undefined ? 'Готово, когда:' : 'Всё дело готово, когда (это после всех частей проверит общий ведущий):', ...agreement.done.map(item => `- ${item}`))
  if (mine !== undefined) out.push('', 'Делайте только свою часть и только в своём проекте. Чужие части делают их команды в своих проектах: не планируйте их, не проверяйте вместо них и не создавайте у себя копии чужих файлов. Чтобы проверить стык, хватит примеров из договорённости.')
  return out.join('\n')
}

const MET: Record<string, Criterion['met']> = { yes: 'yes', true: 'yes', no: 'no', false: 'no', unknown: 'unknown' }

/** Last valid ```json block of the joint review. Throws with the reason when it has to be written again. */
export function readJoint(text: string, done: string[], crews: string[], names: GoalNames = {}): JointReview {
  checkCrews(crews, names)
  return readLast(text, value => {
    if (!Array.isArray(value.criteria)) throw new Error('в общей проверке нет списка criteria')
    if (value.findings !== undefined && !Array.isArray(value.findings)) throw new Error('findings: нужен список замечаний')
    const problems: string[] = []
    const answers = value.criteria.map((item, index) => {
      if (!isObject(item)) {
        problems.push(`критерий ${index + 1}: нужен объект с n, met и how`)
        return undefined
      }
      const n = Number(item.n)
      if (!Number.isInteger(n) || n < 1 || n > done.length) {
        problems.push(`критерий с номером ${String(item.n)} не из списка done (1..${done.length})`)
        return undefined
      }
      const met = MET[String(item.met).trim().toLowerCase()]
      if (!met) {
        problems.push(`у критерия ${n} неверное значение met: нужно yes, no или unknown`)
        return undefined
      }
      const how = line(item.how)
      if (met === 'yes' && !how) problems.push(`у критерия ${n} ответ yes, но не написано how: что проверено`)
      return { n, met, ...(how && { how }) }
    }).filter((item): item is { n: number, met: Criterion['met'], how?: string } => item !== undefined)
    const missing = done.map((_, index) => index + 1).filter(n => !answers.some(answer => answer.n === n))
    if (missing.length) problems.unshift(`нет ответа у критериев: ${missing.map(n => `${n} («${clipLine(done[n - 1], 80)}»)`).join(', ')}`)
    if (problems.length) throw new Error(problems.join('; '))

    const findings: GoalFinding[] = (Array.isArray(value.findings) ? value.findings : []).map((item, index) => {
      if (!isObject(item)) throw new Error(`замечание ${index + 1}: нужен объект с crew, serious и text`)
      if (item.crew === undefined || item.crew === null || item.crew === '') throw new Error(`в замечании ${index + 1} не указана команда: нужно поле crew`)
      const crew = crewFrom(item.crew, crews, names)
      const findingText = line(item.text)
      if (!findingText) throw new Error(`в замечании ${index + 1} нет текста: нужно непустое поле text`)
      const file = line(item.file)
      return { crew, serious: item.serious === true, ...(file && { file }), text: findingText }
    })
    return { criteria: answers.sort((a, b) => a.n - b.n), findings }
  })
}

// ---------- what the common lead is told ----------

function agreeVoice(): string {
  return `Ты общий ведущий общего дела нескольких команд. Твоя работа — договорённость о стыке между командами, а не работа в проектах.
Как работать:
1. Только читай указанные папки проектов. Ничего не меняй и не создавай, commit не делай. Ты не пишешь код и не делаешь задачи команд.
2. Сначала пойми, чего хочет владелец, и посмотри каждый проект. Договорённость — только о стыке: что одна команда отдаёт другой, в каком виде, по каким адресам и полям, кто что ждёт.
3. В договорённости должна быть ровно одна задача на каждую команду и порядок, если он нужен: after у части — номера более ранних частей (часть 2 с after [1] начинается после части 1). Пустой after или без after — можно начинать сразу.
4. Если работа нужна только одной команде, верни {"one": "имя или id команды"}. Тогда общее дело станет обычной задачей этой команды.
5. Если для договорённости не хватает сведений от владельца, верни {"questions": ["вопрос"]} — не больше трёх вопросов.
6. Договорённость о стыке (text) и текст каждой части — до ${GOAL_TEXT_MAX} знаков, название части — до ${GOAL_TITLE_MAX}. done — список того, что проверит общая проверка: от 1 до ${GOAL_DONE_COUNT} пунктов, каждый до ${GOAL_DONE_MAX} знаков.

В конце ответа пришли ровно один блок json:
\`\`\`json
{
  "text": "Что именно должно сходиться на стыке: форматы, адреса, поля, кто что отдаёт и кто что ждёт",
  "examples": ["Короткий пример запроса и ответа на стыке"],
  "parts": [
    { "crew": "id или имя первой команды", "title": "Короткое название её части", "text": "Что сделать этой команде, в каких файлах и что не трогать", "after": [] },
    { "crew": "id или имя второй команды", "title": "Короткое название её части", "text": "Что сделать этой команде", "after": [1] }
  ],
  "done": ["Что можно проверить целиком: сайт показывает людей с сервера при запуске обоих проектов"]
}
\`\`\`
Если хватает одной команды:
\`\`\`json
{ "one": "имя или id команды" }
\`\`\`
Если нужен ответ владельца:
\`\`\`json
{ "questions": ["Какой адрес сервера использовать?"] }
\`\`\`
После блока json последней строкой напиши BATON: DONE.`
}

function jointVoice(): string {
  return `Ты общий ведущий общего дела. Все части команд сделаны, и теперь ты проверяешь их вместе.
Как работать:
1. Только читай все копии частей вместе. Ничего не меняй и не создавай, commit не делай. Файлы и команды проверяй только чтением и безопасными командами.
2. Сверь получившееся со списком done из договорённости. Для каждого пункта ответь: met — yes, no или unknown; если yes, в how напиши, что именно проверил и что увидел.
3. Замеченное складывай в findings: у каждого замечания обязательно укажи crew — id или имя команды из согласованного списка, serious — true только для того, с чем отдавать нельзя, в том числе для лишнего в проекте: файлов чужого проекта, черновиков, временных файлов. file — путь к файлу, если он есть, и text — что не так и почему.
4. Если замечаний нет, findings — пустой список.
5. В конце ответа пришли ровно один блок json:
\`\`\`json
{
  "criteria": [
    { "n": 1, "met": "yes", "how": "Что проверил и что увидел" },
    { "n": 2, "met": "no", "how": "Почему не выполнено" }
  ],
  "findings": [
    { "crew": "id или имя команды", "serious": true, "file": "путь/к/файлу", "text": "Что не так и почему" }
  ]
}
\`\`\`
После блока json последней строкой напиши BATON: DONE.`
}

/** Russian instructions for the common lead, with exact JSON examples. */
export function goalVoice(kind: 'agree' | 'joint'): string {
  return kind === 'agree' ? agreeVoice() : jointVoice()
}

// ---------- what is next ----------

function goalStateOf(root: Pick<Task, 'goalState'>): GoalState {
  return root.goalState ?? { phase: 'agree', version: 0, rounds: 0 }
}

// A joint check belongs to the agreement version it was made for: old rounds of a previous version do not count.
function split(root: Task, related: Task[]): { agree: Task[], joint: Task[], parts: Task[] } {
  const all = related.filter(task => task.id !== root.id)
  const agree = all.filter(task => task.parent === root.id && task.step === 'agree')
  const since = agree.at(-1)?.createdAt ?? 0, version = root.goalState?.version
  return {
    agree,
    joint: all.filter(task => task.parent === root.id && task.step === 'joint'
      && (task.goalVersion !== undefined ? version === undefined || task.goalVersion === version : task.createdAt >= since)).slice(root.goalState?.since ?? 0),
    parts: all.filter(task => task.goal === root.id),
  }
}


function findParts(root: Task, parts: GoalPart[], pool: Task[]): (Task | undefined)[] {
  const used = new Set<string>()
  return parts.map(part => {
    let task = part.task ? pool.find(one => one.id === part.task && !used.has(one.id)) : undefined
    if (!task) task = pool.find(one => one.crew === part.crew && !used.has(one.id))
    if (task) used.add(task.id)
    return task
  })
}

function partWords(parts: GoalPart[], tasks: (Task | undefined)[], names: GoalNames): string {
  return parts.map((part, index) => {
    const task = tasks[index]
    const state = task ? wordOf(task) : 'ещё не начата'
    return `«${nameOf(part.crew, names)}»: ${state}`
  }).join(', ')
}

const TASK_WORD: Record<TaskState, string> = {
  queued: 'в очереди', running: 'в работе', waiting: 'ждёт', done: 'готова', failed: 'не получилось', stopped: 'остановлена',
}

function agreementBlocked(task: Task): boolean {
  return (task.state === 'failed' || task.state === 'stopped') && /договор[её]нност/i.test(task.note ?? '')
}

const wordOf = ({ state, asks }: Task): string => asks === 'answer' ? 'ждёт вашего ответа' : TASK_WORD[state]

// Its crew waits for the owner. The others go on, and so does the goal as soon as he has answered or told it to go on.
const isStanding = ({ state }: Task): boolean => state === 'failed' || state === 'stopped'
/** Its transfer has begun, and it still lies in the folder of the project. */
export const isApplied = (state: GoalState | undefined): boolean => state?.accept?.parts.some(part => part.state === 'applied') ?? false
/** Checked and ready, or the checks are over and only the word of the owner is left. */
export const mayTake = (state: GoalState | undefined): boolean => state !== undefined && (state.phase === 'accept' || (state.error !== undefined && state.anyway === true))
/** Why it stands when the owner has stopped it himself: nobody waits for him then. */
export const GOAL_HALTED = 'дело остановил владелец'
/** Whether only the owner can move it on: a question, a check that has not worked out or the acceptance. */
export const goalWaits = ({ phase, one, asks, awaits, error }: Pick<GoalView, 'phase' | 'one' | 'asks' | 'awaits' | 'error'>): boolean =>
  phase !== 'accepted' && phase !== 'rejected' && one === undefined && (asks !== undefined || awaits !== undefined || (error !== undefined && error !== GOAL_HALTED))
// What was wrong with the answer is for the lead himself, he has been told it, see Runner.leg().
const UNFIT = 'ответил не по форме и во второй раз. Нажмите «Продолжить», чтобы он попробовал снова'

function noteOfFindings(findings: GoalFinding[], round: number): string {
  return `${GOAL_FROM_LEAD}: общая проверка, круг ${round}. ${findings.map(finding =>
    `${finding.serious ? 'серьёзное замечание. ' : ''}${finding.file ? `${finding.file}: ` : ''}${finding.text}`).join('; ')}`
}

/** Decides from the saved data what to do next. Does not write anything and launches nothing. */
export function goalNext(root: Task, related: Task[] = [], journal: JournalEntry[] = [], names: GoalNames = {}): GoalNext {
  const state = goalStateOf(root)
  const crews = root.crews ?? []
  const { agree, joint, parts: partPool } = split(root, related)
  const allRelated = related.filter(task => task.id !== root.id)
  const lastAgree = agree.at(-1), lastJoint = joint.at(-1)

  if (state.phase === 'accepted') return { act: 'wait', why: 'Дело принято' }
  if (state.phase === 'rejected') return { act: 'wait', why: 'Дело отклонено' }
  if (state.one) {
    const one = allRelated.find(task => task.id === state.one!.task)
      ?? allRelated.find(task => task.parent === undefined && task.crew === state.one!.crew && task.goal === undefined && task.mode !== 'goal')
    if (!one) {
      // Its row goes with the old history, and nothing is left to wait for.
      if (state.one.task) return { act: 'finish', note: `Одной команды достаточно: «${nameOf(state.one.crew, names)}». Задача ${state.one.task} давно закончена` }
      return { act: 'one', crew: state.one.crew, text: root.prompt }
    }
    if (one.state === 'done') return { act: 'finish', note: `Одной команды достаточно: «${nameOf(state.one.crew, names)}». Задача ${one.id} готова` }
    // It lives by itself: what it asks and why it has stopped its own crew says, and the owner may go on with it.
    return { act: 'wait', why: 'Обычная задача одной команды ещё не закончена' }
  }
  if (state.error) return { act: 'wait', why: state.error }

  if (lastAgree && (lastAgree.state === 'queued' || lastAgree.state === 'running' || lastAgree.state === 'waiting')) {
    return { act: 'wait', why: 'Общий ведущий пишет договорённость' }
  }

  const ownerAt = Math.max(0, ...journal.filter(entry => entry.kind === 'user').map(entry => entry.at))
  const wordWaiting = ownerAt > 0 && !agree.some(step => step.createdAt >= ownerAt)
  const savedVersions = agree.filter(step => {
    if (step.state !== 'done') return false
    try {
      const parsed = readAgreement(step.answer ?? '', crews, names)
      return 'parts' in parsed
    } catch {
      return false
    }
  }).length

  // A new word of the owner after an agreement asks for a new version, at most GOAL_AGREEMENT_MAX.
  if (wordWaiting && (state.agreement || state.phase !== 'agree')) {
    if (state.version >= GOAL_AGREEMENT_MAX) return { act: 'stop', note: `Договорённость уже менялась ${GOAL_AGREEMENT_MAX} раза. Дальше решает владелец: поставьте новую задачу` }
    return { act: 'agree', why: 'правка договорённости владельцем' }
  }

  // Nothing has been agreed yet, and the owner has said something since: an answer, or a hint after a failure.
  if (lastAgree && wordWaiting && !state.agreement) return { act: 'agree', why: 'слова владельца' }

  if (lastAgree?.state === 'done') {
    let parsed: GoalAnswer
    try {
      parsed = readAgreement(lastAgree.answer ?? '', crews, names)
    } catch {
      return { act: 'stop', note: `Общий ведущий не написал договорённость: ${UNFIT} или подскажите ему` }
    }
    if ('one' in parsed) {
      const existing = partPool.find(task => task.crew === parsed.one)
      return { act: 'one', crew: parsed.one, text: root.prompt, ...(existing && { task: existing.id }) }
    }
    if ('questions' in parsed) {
      if (root.asks === 'answer' && root.state === 'stopped') return { act: 'wait', why: 'Ждём ответа владельца на вопросы' }
      return { act: 'ask', questions: parsed.questions }
    }
    const pending = !state.agreement || agreementKey(state.agreement) !== agreementKey(parsed)
    if (pending || savedVersions > state.version) {
      const version = Math.max(state.version + 1, savedVersions)
      if (version > GOAL_AGREEMENT_MAX) return { act: 'stop', note: `Договорённость уже менялась ${GOAL_AGREEMENT_MAX} раза. Дальше решает владелец: поставьте новую задачу` }
      return { act: 'save', agreement: parsed, version }
    }
  } else if (lastAgree && (lastAgree.state === 'failed' || lastAgree.state === 'stopped')) {
    if (root.asks === 'answer' && root.state === 'stopped') return { act: 'wait', why: 'Ждём ответа владельца на вопросы' }
    return { act: 'stop', note: `Договорённость не написана: ${lastAgree.note ?? TASK_WORD[lastAgree.state]}` }
  }

  const agreement = state.agreement
  if (!agreement) {
    if (!agree.length) return { act: 'agree' }
    return { act: 'wait', why: 'Ждём общего ведущего' }
  }

  if (state.phase === 'accept') {
    if (state.accept?.error) return { act: 'wait', why: state.accept.error }
    return root.state === 'done' ? { act: 'wait', why: 'Дело ждёт приёмки владельца' } : { act: 'finish', note: 'Все части готовы, общая проверка прошла. Дело ждёт приёмки владельца', awaits: 'accept', round: Math.max(1, joint.length) }
  }

  const tasks = findParts(root, agreement.parts, partPool)
  // A part that does not fit the agreement may ask for another version of it, at most two.
  const blocked = tasks.findIndex(task => task !== undefined && agreementBlocked(task))
  if (blocked >= 0) {
    const task = tasks[blocked]!, part = agreement.parts[blocked]
    if (state.version >= GOAL_AGREEMENT_MAX) return { act: 'stop', note: `Часть «${part.title}» команды «${nameOf(part.crew, names)}» не закончена: ${task.note ?? TASK_WORD[task.state]}` }
    return {
      act: 'agree', why: `часть команды «${nameOf(agreement.parts[blocked].crew, names)}» не приняла договорённость`,
      blocked: task.note?.trim() || task.state,
    }
  }

  for (let index = 0; index < agreement.parts.length; index++) {
    const part = agreement.parts[index], task = tasks[index]
    const deps = part.after ?? []
    if (!task && deps.every(n => tasks[n - 1]?.state === 'done')) return { act: 'part', index, part, after: deps.map(n => tasks[n - 1]!.id) }
  }

  const allDone = tasks.length === agreement.parts.length && tasks.every(task => task?.state === 'done')
  if (!allDone) {
    // A finished joint check still hands its findings to the parts, even if one of them has already been woken up by its note.
    if (joint.length <= state.rounds) return { act: 'wait', why: `Части: ${partWords(agreement.parts, tasks, names)}` }
  }

  if (joint.length > state.rounds) {
    const round = joint.length
    if (lastJoint && (lastJoint.state === 'queued' || lastJoint.state === 'running' || lastJoint.state === 'waiting')) {
      return { act: 'wait', why: `Идёт общая проверка, круг ${round}` }
    }
    if (lastJoint && lastJoint.state === 'done') {
      let review: JointReview
      try {
        review = readJoint(lastJoint.answer ?? '', agreement.done, crews, names)
      } catch {
        return { act: 'stop', note: `Общая проверка не удалась: общий ведущий ${UNFIT}`, round }
      }
      const { findings } = review, failed = review.criteria.filter(({ met }) => met === 'no')
      // A trifle is shown to the owner with the work and does not hold it.
      if (!failed.length && !findings.some(({ serious }) => serious)) {
        return { act: 'finish', note: `Все части готовы, общая проверка прошла${findings.length ? ', есть мелкие замечания' : ''}. Дело ждёт приёмки владельца`, awaits: 'accept', round, ...(findings.length && { findings }) }
      }
      if (!findings.length) {
        return { act: 'stop', note: `Общая проверка не пройдена. Не выполнено: ${failed.map(({ n, how }) => `«${agreement.done[n - 1]}»${how ? ` (${how})` : ''}`).join('; ')}`, round, anyway: true }
      }
      if (round >= GOAL_ROUNDS_MAX) {
        return { act: 'stop', note: `Общая проверка нашла замечания и во втором круге: ${findings.map(({ crew, text }) => `${nameOf(crew, names)}: ${text}`).join('; ')}`, round, findings, anyway: true }
      }
      const notes: GoalNote[] = []
      const byCrew = new Map<string, GoalFinding[]>()
      for (const finding of review.findings) byCrew.set(finding.crew, [...byCrew.get(finding.crew) ?? [], finding])
      for (const [crew, list] of byCrew) {
        const index = agreement.parts.findIndex(part => part.crew === crew)
        const task = index >= 0 ? tasks[index] : undefined
        if (!task) return { act: 'stop', note: `В общей проверке замечание команде «${nameOf(crew, names)}», а её части нет`, round, findings: review.findings }
        // Already said to this part: its task changed after the check.
        if (task.updatedAt > lastJoint.updatedAt || task.state !== 'done') continue
        notes.push({ crew, task: task.id, text: noteOfFindings(list, round), by: 'goal' })
      }
      return { act: 'findings', round, findings: review.findings, notes }
    }
    if (lastJoint && (lastJoint.state === 'failed' || lastJoint.state === 'stopped')) {
      return { act: 'stop', note: `Общая проверка не закончена: ${lastJoint.note ?? TASK_WORD[lastJoint.state]}`, round }
    }
  }

  if (state.rounds >= GOAL_ROUNDS_MAX) {
    return { act: 'stop', note: `Общая проверка уже была ${GOAL_ROUNDS_MAX} раза, дальше решает владелец`, round: state.rounds, ...(state.findings?.length ? { findings: state.findings } : {}) }
  }
  return { act: 'joint', round: state.rounds + 1 }
}

// ---------- what the page, the result and the handover show ----------

const partStops = (root: Task, task: Task, related: Task[], look?: GoalViewLook): Stop[] | undefined => {
  if (look?.stepsOf) {
    const steps = look.stepsOf(task.id)
    if (!steps.length) return undefined
    const limits = look.limitsOf?.(task.crew ?? root.crew ?? '') ?? USUAL
    const own = look.ownOf?.(task.crew ?? root.crew ?? '') ?? []
    const legs = look.legsOf ?? (() => [])
    const spent = look.spent
    const course = courseOf({
      root: task, steps, limits, own, checking: false, place: placesOf(steps), legs,
      spent: id => spent?.(id), ai: look.ai ?? (leg => leg.agent),
    })
    return ownStops(course.stops)
  }
  const steps = related.filter(one => one.parent === task.id)
  if (!steps.length) return undefined
  const course = courseOf({
    root: task, steps, limits: USUAL, own: [], checking: false, place: placesOf(steps), legs: () => [], spent: () => undefined, ai: leg => leg.agent,
  })
  return ownStops(course.stops)
}
// What the crew does itself: it is all accepted together.
const ownStops = (stops: Stop[]): Stop[] | undefined => {
  const own = stops.filter(({ kind }) => kind !== 'accept')
  return own.length ? own : undefined
}

/** The view of a goal for Graph.goals. `related` may hold the root's child steps and its part tasks. */
export function goalView(root: Task, related: Task[] = [], names: GoalNames = {}, look?: GoalViewLook): GoalView {
  const state = goalStateOf(root), asksOwner = (task: Task) => task.asks === 'answer' || look?.asks?.(task) === true
  const { agree, joint, parts: partPool } = split(root, related)
  const crews = root.crews ?? []
  const lastJoint = joint.at(-1)
  const found = state.agreement ? findParts(root, state.agreement.parts, partPool) : []
  const currentRound = Math.max(state.rounds, joint.length)
  const allRelated = related.filter(task => task.id !== root.id)
  const own = state.one && (allRelated.find(one => one.id === state.one!.task)
    ?? allRelated.find(one => one.parent === undefined && one.crew === state.one!.crew && one.goal === undefined && one.mode !== 'goal'))

  const parts: GoalPartView[] = state.agreement ? state.agreement.parts.map((part, index) => {
    const task = found[index]
    const title = part.title
    if (!task) return { crew: part.crew, crewName: nameOf(part.crew, names), title, state: 'queued', line: 'Ещё не начата' }
    const stops = partStops(root, task, related, look)
    const line = task.note?.trim() ? clipLine(task.note, 160) : TASK_WORD[task.state]
    return {
      crew: part.crew, crewName: nameOf(part.crew, names), task: task.id, title, state: task.state, ...(asksOwner(task) && { asks: 'answer' as const }), line,
      ...(stops && { stops }),
    }
  }) : state.one ? (() => {
    const task = own
    if (!task) {
      const gone = Boolean(state.one!.task)
      return [{ crew: state.one!.crew, crewName: nameOf(state.one!.crew, names), title: root.title, state: gone ? 'done' : 'queued' as TaskState, line: gone ? 'Давно закончена' : 'Ещё не начата' }]
    }
    const stops = partStops(root, task, related, look)
    return [{
      crew: state.one!.crew, crewName: nameOf(state.one!.crew, names), task: task.id, title: root.title, state: task.state, ...(asksOwner(task) && { asks: 'answer' as const }),
      line: task.note?.trim() ? clipLine(task.note, 160) : TASK_WORD[task.state], ...(stops && { stops }),
    }]
  })() : []

  let line = goalLine(root, state, crews, names, found, joint, own, asksOwner)

  let jointView: GoalView['joint']
  if (lastJoint || state.rounds || state.findings || state.phase === 'joint') {
    const round = Math.max(1, currentRound)
    const findings = state.findings
    jointView = {
      round,
      state: lastJoint?.state ?? (state.phase === 'accept' || state.phase === 'accepted' ? 'done' : 'queued'),
      ...(lastJoint?.note?.trim() && { line: clipLine(lastJoint.note, 160) }),
      ...(findings !== undefined && { findings }),
      ...(outcomeOf(state, lastJoint, crews, names)),
    }
  }

  const over = state.phase === 'accepted' || state.phase === 'rejected', asks = root.asks === 'answer'
  // An acceptance that has not worked out may be repeated as soon as the owner has removed what was in its way.
  const ready = mayTake(state) && parts.every(one => one.state === 'done')
  const reason = state.phase === 'agree' ? state.reason : undefined
  const accept = mayTake(state) ? { ready, ...(state.accept?.error && { error: state.accept.error }) } : undefined

  if (reason) line = `${line}: ${clipLine(reason, 160)}`
  return {
    // One crew was enough: the goal is where its task is.
    id: root.id, text: root.prompt, crews, phase: state.phase, state: over ? root.state : own?.state ?? root.state, line,
    ...(state.agreement && { agreement: { text: state.agreement.text, ...(state.agreement.examples?.length && { examples: state.agreement.examples }), done: state.agreement.done } }),
    ...(!over && !state.one && state.version < GOAL_AGREEMENT_MAX && { fix: true as const }),
    parts,
    ...(state.one && { one: state.one.crew }),
    ...(jointView && { joint: jointView }),
    ...(accept && { accept }),
    ...(ready && { awaits: 'accept' as const }),
    ...(asks && { asks: 'answer' as const, ...(root.note && { question: root.note }) }),
    ...(!over && !state.one && state.error && { error: state.error }),
    ...(currentRound > 0 && { round: currentRound }),
    at: root.updatedAt,
  }
}

// Of a check that is over: what it has shown, as goalNext() has decided.
function outcomeOf(state: GoalState, joint: Task | undefined, crews: string[], names: GoalNames): Pick<NonNullable<GoalView['joint']>, 'outcome'> {
  if (!joint || joint.state === 'queued' || joint.state === 'running' || joint.state === 'waiting') return {}
  if (state.phase === 'joint') return state.error === undefined || joint.state === 'stopped' ? {} : { outcome: 'failed' }
  if (state.phase !== 'accept' && state.phase !== 'accepted') return {}
  try {
    return { outcome: readJoint(joint.answer ?? '', state.agreement?.done ?? [], crews, names).criteria.some(({ met }) => met === 'unknown') ? 'partly' : 'passed' }
  } catch {
    return {}
  }
}

function goalLine(root: Task, state: GoalState, crews: string[], names: GoalNames, found: (Task | undefined)[], joint: Task[], one: Task | undefined, asksOwner: (task: Task) => boolean): string {
  if (state.phase === 'rejected') return 'Дело отклонено: копии частей удалены, проекты не изменены'
  if (state.one) return `Одной команды достаточно: «${nameOf(state.one.crew, names)}»${one ? `, задача ${one.id}: ${wordOf(one)}` : ''}`
  if (state.phase === 'accepted') return 'Дело принято: все части перенесены в проекты'
  if (state.error) return `Остановлено: ${state.error}`
  if (state.phase === 'accept' && state.accept?.error) return `Приёмка не прошла: ${state.accept.error}`
  if (root.asks === 'answer') return root.note ? `Ждёт ответа владельца: ${clipLine(root.note, 600)}` : 'Ждёт ответа владельца'
  if (state.phase === 'accept') return `Все части готовы, общая проверка прошла${state.findings?.length ? ', есть мелкие замечания' : ''}. Ждёт приёмки владельца`
  const agreement = state.agreement
  if (!agreement) return root.state === 'queued' || root.state === 'running' ? 'Общий ведущий пишет договорённость' : (root.note || 'Общий ведущий пишет договорённость')
  if (state.phase === 'agree') return 'Общий ведущий переписывает договорённость, потом команды начнут свои части заново'
  const tasks = found.filter(task => task !== undefined), done = tasks.filter(task => task.state === 'done').length
  const asking = tasks.filter(asksOwner).map(task => `«${nameOf(task.crew, names)}»`)
  if (asking.length) return `Ждёт вашего ответа команда ${asking.join(', ')}`
  const standing = tasks.find(isStanding)
  if (standing) return `Часть команды «${nameOf(standing.crew, names)}» стоит: ${clipLine(standing.note ?? TASK_WORD[standing.state], 160)}. Продолжите её, и дело пойдёт дальше`
  if (state.findings?.length) return `Общая проверка, круг ${Math.max(1, joint.length)}: замечаний ${state.findings.length}, команды исправляют`
  const check = joint.at(-1)
  if (state.phase === 'joint' && check?.state === 'waiting') return `Все части готовы (${done} из ${agreement.parts.length}), общая проверка ждёт${check.note ? `: ${clipLine(check.note, 160)}` : ''}`
  if (done === agreement.parts.length) return `Все части готовы (${done} из ${agreement.parts.length}), идёт общая проверка`
  return `Части: готово ${done} из ${agreement.parts.length}${crews.length ? ` (${crews.map(id => nameOf(id, names)).join(', ')})` : ''}`
}

/** A short text of the progress or of the whole outcome of a goal, by its parts. */
export function goalResult(root: Task, related: Task[] = [], names: GoalNames = {}): string {
  const view = goalView(root, related, names)
  if (root.state === 'done' && view.awaits === 'accept') {
    return [view.line, ...view.parts.map(part => `- «${part.crewName ?? part.crew}»: ${part.line ?? TASK_WORD[part.state]}`)].join('\n')
  }
  if (root.state === 'done' || root.state === 'failed' || root.state === 'stopped') return view.line
  return view.line
}

/** The goal part of a Handover: one entry per crew, lost paths and agreed keys prefixed with the part id. */
export function goalHandover(root: Task, parts: GoalHandoverInput[], names: GoalNames = {}): GoalHandover {
  return {
    parts: parts.map(({ task, files, along = [], lost = [], facts, unknown }) => {
      const crew = task.crew ?? root.crew ?? ''
      const branch = task.copy?.branch
      return {
        task: task.id, crew, crewName: nameOf(crew, names), project: task.project,
        to: task.copy?.to ?? 'folder',
        ...(branch && { branch }),
        ...(files !== undefined && { files }),
        along: [...along],
        lost: lost.map(item => ({ ...item, path: `${task.id}:${item.path}` })),
        ...(facts?.length && { facts }),
        ...(unknown !== undefined && { unknown }),
      }
    }),
  }
}
