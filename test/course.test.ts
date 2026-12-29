import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { courseOf, handOvers, passText, placesOf, spentOf, spentWith } from '../src/course.ts'
import { BY_OWNER, expectsReview, isWork, nextStep, UNDONE } from '../src/crew.ts'
import { limitsOf } from '../src/limits.ts'
import type { AllLimits, Config, Course, Leg, Stop, Task } from '../src/types.ts'

process.env.BATON_HOME = mkdtempSync(join(tmpdir(), 'baton-course-'))

const MIN = 60_000
const usual = limitsOf({ crews: {}, maxLegs: 40 } as unknown as Config)
const answer = (value: object) => `Вот.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`
const planned = (parts: number, more: object = {}) => answer({ steps: Array.from({ length: parts }, (_, i) => ({ who: `Мастер ${i + 1}`, title: `Часть ${i + 1}`, text: 'x' })), done: ['Готово'], ...more })
const GOOD = answer({ criteria: [{ n: 1, met: 'yes', how: 'посмотрел' }], findings: [] })
const BAD = answer({ criteria: [{ n: 1, met: 'yes', how: 'посмотрел' }], findings: [{ serious: true, text: 'Сумма неверна.' }, { serious: false, text: 'Опечатка' }] })

/** A task by its steps. `legs` are minutes: from, to, who; without the end it goes on. */
type Part = Partial<Task> & { legs?: [from: number, to?: number, agent?: string, more?: Partial<Leg>][] }
function look(root: Partial<Task>, parts: Part[], limits: Partial<AllLimits> = {}, spent: (step: string) => { tokens: number } | undefined = () => undefined) {
  const base = { dir: '/w', project: '/w', prompt: '', team: 'default', crew: 'c', createdAt: 0, updatedAt: 0 }
  let last = 0
  const legs = new Map<string, Leg[]>()
  const steps = parts.map(({ legs: mine = [], ...part }, i): Task => {
    const id = `s${i + 1}`
    legs.set(id, mine.map(([from, to, agent = 'Opus', more]) => ({ id: ++last, task: id, agent, startedAt: from * MIN, ...(to !== undefined && { endedAt: to * MIN, outcome: 'done' as const }), ...more })))
    return { ...base, id, parent: 'root', title: `Часть ${i + 1}`, state: 'done', role: part.step === 'plan' ? 'lead' : part.step === 'review' ? 'reviewer' : 'builder', ...part }
  })
  const task: Task = { ...base, id: 'root', title: 'Скидки', state: 'running', ...root }
  const run = task.checks?.at(-1)
  return { root: task, steps, limits: { ...usual, ...limits }, checking: task.state === 'running' && run !== undefined && run.ok === undefined, place: placesOf(steps), legs: (id: string) => legs.get(id) ?? [], spent, ai: ({ agent }: Leg) => agent }
}
const states = ({ stops }: Course) => stops.map(({ kind, state }) => `${kind} ${state}`)
const stop = ({ stops }: Course, kind: Stop['kind']) => stops.find(item => item.kind === kind)!
const plan = (parts: number, more?: object): Part => ({ step: 'plan', who: 'Ведущий', answer: planned(parts, more), legs: [[0, 3]] })
const build = (part: Part = {}): Part => ({ step: 'build', who: 'Мастер', answer: 'Сделал.\nBATON: DONE', ...part })

type Case = [name: string, root: Partial<Task>, parts: Part[], at: number | undefined, states: string[], limits?: Partial<AllLimits>]
const CASES: Case[] = [
  ['before the plan', { check: 'npm test', copy: { to: 'folder' } }, [{ step: 'plan', state: 'running', legs: [[0]] }], 1, ['plan working']],
  ['the lead asks', { state: 'stopped', asks: 'answer', note: 'Вопрос:\nКуда?', ticket: { key: 'A-1', url: 'u', title: 't', text: '', version: '' } }, [{ step: 'plan', answer: answer({ questions: ['Куда?'] }) }], 1, ['plan you']],
  ['one part at work', {}, [plan(1), build({ state: 'running', legs: [[3]] })], 2, ['plan done', 'build working', 'review next']],
  ['eight parts', { check: 't' }, [plan(8), ...Array.from({ length: 8 }, (_, i) => build({ state: i < 2 ? 'done' : i === 2 ? 'running' : 'queued' }))], 4,
    ['plan done', 'build done', 'build done', 'build working', ...Array(5).fill('build next'), 'check next', 'review next']],
  ['between two parts', {}, [plan(2), build(), build({ state: 'queued' })], 3, ['plan done', 'build done', 'build next', 'review next']],
  ['how it was before the work', { check: 't', checks: [{ at: 9, step: 's2', before: true }] }, [plan(1), build({ state: 'running' })], 2, ['plan done', 'build checking', 'check next', 'review next']],
  ['the check runs', { check: 't', checks: [{ at: 7 * MIN, step: 's2', leg: 2 }] }, [plan(1), build({ state: 'running', legs: [[3, 7]] })], 3, ['plan done', 'build done', 'check checking', 'review next']],
  ['the check is red', { check: 't', checks: [{ at: 8 * MIN, step: 's2', leg: 2, ok: false }] }, [plan(1), build({ state: 'running', legs: [[3, 7], [8]] })], 2, ['plan done', 'build working', 'check next', 'review next']],
  ['red too many times', { state: 'stopped', note: 'не прошла 4 раза', check: 't', checks: [{ at: 8 * MIN, step: 's2', ok: false }] }, [plan(1), build({ state: 'stopped', note: 'не прошла 4 раза' })], 2, ['plan done', 'build you', 'check failed', 'review next']],
  ['the reviewer looks', { check: 't', checks: [{ at: 1, step: 's2', ok: true }] }, [plan(1), build(), { step: 'review', state: 'running' }], 4, ['plan done', 'build done', 'check done', 'review working']],
  ['corrections', { check: 't', checks: [{ at: 1, step: 's2', ok: true }] }, [plan(1), build(), { step: 'review', answer: BAD }, { step: 'fix', state: 'running' }], 4, ['plan done', 'build done', 'check next', 'review working']],
  ['corrections are checked', { check: 't', checks: [{ at: 1, step: 's4' }] }, [plan(1), build(), { step: 'review', answer: BAD }, { step: 'fix', state: 'running' }], 3, ['plan done', 'build done', 'check checking', 'review next']],
  ['still not right', { state: 'stopped', note: 'всё ещё видит ошибки' }, [plan(1), build(), { step: 'review', answer: BAD }], 3, ['plan done', 'build done', 'review you']],
  ['the owner wants more', { check: 't', checks: [{ at: 1, step: 's2', ok: true }] }, [plan(1), build(), { step: 'review', answer: GOOD }, { step: 'fix', prompt: 'и красный', title: 'и красный', state: 'running' }], 3,
    ['plan done', 'build done', 'wish working', 'check next', 'review next']],
  ['news of a linked crew', { check: 't', checks: [{ at: 1, step: 's2', ok: true }] }, [plan(1), build(), { step: 'review', answer: GOOD }, { step: 'fix', news: 'new', title: 'Новости', state: 'running' }], 3,
    ['plan done', 'build done', 'wish working', 'check next', 'review next']],
  ['news that have changed nothing', { state: 'done', check: 't', checks: [{ at: 1, step: 's2', ok: true }] }, [plan(1), build(), { step: 'review', answer: GOOD }, { step: 'fix', news: 'still', title: 'Новости' }], undefined,
    ['plan done', 'build done', 'wish done', 'check done', 'review done']],
  ['without a check, over', { state: 'done' }, [plan(1), build(), { step: 'review', answer: GOOD }], undefined, ['plan done', 'build done', 'review done']],
  ['the reviewer has fallen down', { state: 'done' }, [plan(1), build(), { step: 'review', state: 'failed' }], undefined, ['plan done', 'build done', 'review failed']],
  ['the lead wants no review', {}, [plan(1, { review: false }), build({ state: 'running' })], 2, ['plan done', 'build working']],
  ['the owner wants no review', {}, [plan(1), build({ state: 'running' })], 2, ['plan done', 'build working'], { review: 'never' }],
  ['the owner always wants it', {}, [plan(1, { review: false }), build({ state: 'running' })], 2, ['plan done', 'build working', 'review next'], { review: 'always' }],
  ['a ticket is always looked at', { ticket: { key: 'A-1', url: 'u', title: 't', text: '', version: '' } }, [plan(1, { review: false }), build({ state: 'running' })], 2, ['plan done', 'build working', 'review next'], { review: 'never' }],
  ['a trifle', { mode: 'solo', check: 't' }, [build({ title: 'Скидки', state: 'running' })], 1, ['build working', 'check next']],
  ['a pause', { state: 'waiting' }, [plan(1), build({ state: 'waiting', wakeAt: 99, note: 'все заняты' })], 2, ['plan done', 'build waiting', 'review next']],
  ['stopped by the owner', { state: 'stopped', note: BY_OWNER }, [plan(2), build({ state: 'stopped', note: BY_OWNER }), build({ state: 'queued' })], 2, ['plan done', 'build idle', 'build idle', 'review idle']],
  ['taken back', { state: 'stopped', note: UNDONE }, [plan(1), build()], undefined, ['plan idle', 'build idle', 'review idle']],
  ['in a copy', { copy: { to: 'folder', made: 0 } }, [plan(1), build({ state: 'running' })], 2, ['plan done', 'build working', 'review next', 'accept next']],
  ['waits for the acceptance', { state: 'done', copy: { to: 'folder', made: 0 } }, [plan(1), build(), { step: 'review', answer: GOOD }], 4, ['plan done', 'build done', 'review done', 'accept you']],
  ['accepted', { state: 'done', copy: { to: 'folder', made: 0, end: 'accepted' } }, [plan(1), build(), { step: 'review', answer: GOOD }], undefined, ['plan done', 'build done', 'review done', 'accept done']],
  ['a part of a common goal is accepted with all of it', { state: 'done', goal: 'g', copy: { to: 'folder', made: 0 } }, [plan(1), build()], undefined, ['plan done', 'build done', 'accept next']],
  ['nothing to accept', { state: 'done', copy: { to: 'folder' } }, [plan(1), build(), { step: 'review', answer: GOOD }], undefined, ['plan done', 'build done', 'review done', 'accept done']],
  ['not wanted', { state: 'stopped', note: 'отклонена владельцем', copy: { to: 'folder', made: 0, end: 'rejected' } }, [plan(1), build()], undefined, ['plan idle', 'build idle', 'review idle', 'accept idle']],
]

for (const [name, root, parts, at, expected, limits] of CASES) test(`the course: ${name}`, () => {
  const all = look(root, parts, limits), course = courseOf(all)
  assert.deepEqual([states(course), course.at], [expected, at])
  assert.deepEqual(course.stops.map(({ n }) => n), course.stops.map((_, i) => i + 1))
  // What the course promises is what the crew does when the last part is over.
  const steps = all.steps.map(step => ({ ...step, state: 'done' as const })), last = steps.at(-1)!
  if (!isWork(last)) return
  const next = nextStep({ ...all.root, state: 'running' }, steps, [], all.limits)
  assert.equal(expectsReview(all.root, steps, all.limits), 'add' in next && next.add[0].step === 'review')
})

test('before the plan nobody promises how many steps there will be', () => {
  assert.equal(courseOf(look({}, [{ step: 'plan', state: 'running' }])).open, true)
  assert.equal(courseOf(look({}, [plan(1), build()])).open, undefined)
  assert.deepEqual(courseOf(look({}, [])), { stops: [] })
})

test('another AI goes on with the same step: the time and the tokens are of both', () => {
  const used = (input: number, more = {}) => ({ usage: { input, output: 10, cached: 5 }, ...more })
  const course = courseOf(look({}, [plan(1), build({ state: 'running', legs: [[3, 5, 'Opus', used(105)], [6, 8, 'Kimi K3', used(205, { about: true })], [9, undefined, 'Opus', used(1)]] })], {}, step => step === 's2' ? { tokens: 7 } : undefined))
  const { ais, ms, since, spent, member, who, title } = stop(course, 'build')
  assert.deepEqual({ ais, ms, since, spent, member, who, title }, { ais: ['Kimi K3', 'Opus'], ms: 4 * MIN, since: 9 * MIN, spent: { tokens: 110 + 210 + 7, about: true }, member: 'builder:s2', who: 'Мастер', title: 'Часть 2' })
})

test('rounds of corrections stay in one stop', () => {
  const parts: Part[] = [plan(1), build(), { step: 'review', answer: BAD, legs: [[1, 2]] }, { step: 'fix', who: 'Мастер', state: 'running', legs: [[2, 5], [6]] }]
  const { round, fixing, member, ms, line } = stop(courseOf(look({}, parts)), 'review')
  assert.deepEqual({ round, fixing, member, ms, line }, { round: 2, fixing: true, member: 'builder:s2', ms: 4 * MIN, line: 'Замечаний: 2' })
  const again = [...parts.slice(0, 3), { ...parts[3], state: 'done' as const }, { step: 'review' as const, state: 'running' as const }]
  assert.deepEqual([stop(courseOf(look({}, again)), 'review').round, stop(courseOf(look({}, again)), 'review').fixing], [2, undefined])
  const wish = [...again.slice(0, 4), { step: 'review' as const, answer: GOOD }, { step: 'fix' as const, prompt: 'ещё', state: 'running' as const }]
  assert.equal(stop(courseOf(look({}, wish)), 'review').round, undefined, 'a wish is a new work')
})

test('the check knows how long it took and whose work it is', () => {
  const at = (checks: Task['checks'], state: Task['state'] = 'running') => stop(courseOf(look({ check: 't', checks }, [plan(1), build({ state, legs: [[3, 7], [8, 9]] })])), 'check')
  assert.deepEqual(at([{ at: 8 * MIN, step: 's2', leg: 2, ok: false }]), { n: 3, id: 'check', kind: 'check', title: 'Проверка', state: 'next', member: 'builder:s2', ms: MIN, line: 'не прошла' })
  const { ms, line, state } = at([{ at: 8 * MIN, step: 's2', leg: 2, ok: false }, { at: 20 * MIN, step: 's2', leg: 3, ok: true, ms: 2 * MIN }], 'done')
  assert.deepEqual({ ms, line, state }, { ms: 3 * MIN, line: 'всё прошло', state: 'done' })
  assert.equal(at([{ at: 9 * MIN, step: 's2', leg: 3 }]).since, 9 * MIN)
})

test('a part that is the whole task does not repeat its name, and a key is not shown', () => {
  assert.equal(stop(courseOf(look({ mode: 'solo' }, [build({ title: 'Скидки' })])), 'build').title, 'Работа')
  const course = courseOf(look({}, [plan(1), build({ title: 'Ключ sk-abcdefgh12345678', state: 'failed', note: 'sk-abcdefgh12345678' })]))
  assert.doesNotMatch(JSON.stringify(course), /abcdefgh/)
})

test('tokens: without the cached ones, and "not less" when somebody has left no number', () => {
  const leg = (more: Partial<Leg>): Leg => ({ id: 1, task: 's', agent: 'a', startedAt: 1, endedAt: 2, outcome: 'done', ...more })
  const usage = { input: 100, cached: 90, output: 5 }
  assert.equal(spentOf([]), undefined)
  assert.equal(spentOf([leg({})]), undefined, 'nothing is known, so there is no number')
  assert.deepEqual(spentOf([leg({ usage }), leg({ outcome: 'failed' })]), { tokens: 15 })
  assert.deepEqual(spentOf([leg({ usage }), leg({ outcome: 'stopped' })]), { tokens: 15, partial: true })
  assert.deepEqual(spentOf([leg({ usage, about: true }), leg({ usage, endedAt: undefined })], { tokens: 1, partial: true }), { tokens: 16, about: true, partial: true })
  const { steps } = look({}, [plan(1), build(), { step: 'review' }, { step: 'fix', who: 'Мастер' }])
  assert.deepEqual(spentWith(steps, 's4', id => id === 's1' ? [] : [leg({ usage, ...(id === 's4' && { endedAt: undefined }) })], id => id === 's4' ? { tokens: 7 } : undefined), { tokens: 22 }, 'the corrections are added to the work')
})

test('what is handed over, in a few words and in full', () => {
  const { steps: [lead, first, second, review, fix] } = look({}, [plan(4), build({ answer: 'Правила лежат в discounts.ts, сумма до рубля.\nBATON: DONE' }), build(), { step: 'review', answer: BAD }, { step: 'fix' }])
  assert.deepEqual(passText(lead, first), { text: 'План: 4 части', whole: 'Часть 1; Часть 2; Часть 3; Часть 4' })
  assert.deepEqual(passText({ ...lead, answer: 'не вышло' }, first), { text: 'Вся задача' })
  const next = passText(first, second)
  assert.deepEqual([next.text.length, next.whole], [28, 'Правила лежат в discounts.ts, сумма до рубля.'])
  assert.deepEqual(passText(second, review, undefined, 3), { text: 'Работа готова', whole: 'Сделал. Изменено файлов: 3' })
  assert.equal(passText(second, second, { at: 1, step: 's3' }).text, 'Работа готова')
  assert.deepEqual(passText(review, fix), { text: '2 замечания', whole: 'Сумма неверна; Опечатка' })
  const red = passText(undefined, second, { at: 1, step: 's3', ok: false, output: `код 1\n${'x '.repeat(400)}упал тест корзины sk-abcdefgh12345678` })
  assert.deepEqual([red.text, red.whole!.length <= 300], ['Проверка не прошла', true])
  assert.match(red.whole!, /упал тест корзины/)
  assert.doesNotMatch(red.whole!, /abcdefgh/)
  assert.deepEqual(passText(undefined, second), { text: '' })
})

test('a wish of the owner does not come from the reviewer who has found nothing', () => {
  const over = (found: string) => handOvers(look({}, [plan(1), build({ legs: [[1, 2]] }), { step: 'review', answer: found, legs: [[2, 3]] }, { step: 'fix', prompt: 'ещё', legs: [[4]] }])).map(({ from, to, text }) => [from, to, text])
  const before = [['lead', 'builder:s2', 'План: 1 часть'], ['builder:s2', 'reviewer', 'Работа готова']]
  assert.deepEqual(over(GOOD), before)
  assert.deepEqual(over(BAD), [...before, ['reviewer', 'builder:s2', '2 замечания']])
})

const LOOKS: Part = { step: 'review', role: 'sec', who: 'Безопасность', looks: true }
const OWN = [{ id: 'sec', title: 'Безопасность', duty: 'дыры', looks: true as const, after: true as const }]

test('news of a linked crew is no round of corrections and does not come from the reviewer', () => {
  const steps: Part[] = [plan(1), build({ legs: [[3, 4]] }), { step: 'review', answer: BAD, legs: [[4, 5]] }, { step: 'fix', who: 'Мастер', legs: [[5, 6]] }, { step: 'review', answer: GOOD, legs: [[6, 7]] }, { step: 'fix', who: 'Мастер', news: 'still', title: 'Новости', legs: [[7, 8]] }]
  const all = look({}, steps)
  assert.equal(stop(courseOf(all), 'review').round, 2)
  assert.equal(all.place.get('s6'), all.place.get('s2'), 'the same member reads it')
  assert.deepEqual(handOvers(all).filter(({ kind }) => kind === 'back').map(({ step }) => step), ['s4'])
})

test('side by side: whom a part stands on, and all the current stops', () => {
  const all = look({ check: 't' }, [plan(4), build({ after: [], state: 'running' }), build({ after: [], state: 'done' }), build({ after: [], state: 'running' }), build({ after: ['s2', 's3'], state: 'queued' })])
  const course = courseOf(all)
  assert.deepEqual(course.stops.map(({ after }) => after), [undefined, [], [], [], [2, 3], undefined, undefined])
  assert.deepEqual([course.at, course.now], [2, [2, 4]])
  assert.deepEqual(states(course), ['plan done', 'build working', 'build done', 'build working', 'build next', 'check next', 'review next'])
  const one = courseOf(look({}, [plan(2), build({ after: [] }), build({ after: [], state: 'running' })]))
  assert.deepEqual([one.at, one.now], [3, undefined], 'one works: there is nothing to add')
  const held = courseOf(look({}, [plan(2), build({ after: [], state: 'stopped', note: 'какой цвет' }), build({ after: [], state: 'running' })]))
  assert.deepEqual([held.at, held.now], [2, [2, 3]])
})

test('a clash is said at the part that joins', () => {
  const stopOf = (part: Part) => courseOf(look({}, [plan(2), build({ after: [], state: 'running', ...part }), build({ after: [], state: 'running' })])).stops[1].line
  assert.equal(stopOf({ copy: { to: 'folder', made: 1, moved: { before: 'a', after: 'b', whole: [] } } }), 'Соединяет свою правку с чужой')
  assert.equal(stopOf({ copy: { to: 'folder', made: 1 } }), undefined)
})

test('the check stays valid when parts above and below it were joined before it, and falls with any new work', () => {
  const root: Partial<Task> = { check: 't', checks: [{ at: 9, step: 's2', leg: 1, ok: true }] }
  const parts = [plan(2), build({ after: [] }), build({ after: [] })]
  assert.equal(stop(courseOf(look(root, parts)), 'check').state, 'done')
  assert.equal(stop(courseOf(look(root, [...parts, { step: 'review', answer: BAD }, { step: 'fix', state: 'running' }])), 'check').state, 'next')
})

test('everybody who looks at the end has one stop', () => {
  const at = (...looks: Part[]) => { const all = look({}, [plan(1), build(), ...looks]); return stop(courseOf({ ...all, own: OWN }), 'review') }
  const both = at({ ...LOOKS, state: 'done', answer: BAD }, { step: 'review', who: 'Проверяющий', state: 'running', after: ['s2'] })
  assert.deepEqual([both.member, both.who, both.state], ['reviewer', 'Проверяющий', 'working'])
  const first = at({ ...LOOKS, state: 'running' }, { step: 'review', who: 'Проверяющий', state: 'running', after: ['s2'] })
  assert.deepEqual([first.member, first.who], ['role:sec', 'Безопасность'])
  assert.equal(at({ ...LOOKS, answer: BAD }, { step: 'review', answer: BAD, after: ['s2'] }).line, 'Замечаний: 4')
  assert.equal(at({ ...LOOKS, answer: answer({ findings: [] }) }, { step: 'review', answer: GOOD, after: ['s2'] }).line, 'Замечаний нет')
  assert.deepEqual([at().state, at().member], ['next', 'role:sec'])
})

test('without a check everybody on whose work nobody has built hands it to the reviewer himself', () => {
  const parts = [plan(3), build({ after: [] }), build({ after: [] }), build({ after: ['s2'] }), { step: 'review', who: 'Проверяющий', answer: GOOD, legs: [[9, 10]] } as Part]
  const given = (root: Partial<Task>) => { const { steps, ...rest } = look(root, parts); return handOvers({ steps, ...rest }).filter(({ to }) => to === 'reviewer').map(({ from }) => from) }
  assert.deepEqual(given({}), ['builder:s3', 'builder:s4']); assert.deepEqual(given({ check: 't' }), ['check'])
})
