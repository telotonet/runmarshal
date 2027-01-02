import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AllLimits, Config, Leg, Task } from '../src/types.ts'

// The results and stops of a task are for the owner, so they follow the language even without RUNMARSHAL_LANG.
delete process.env.RUNMARSHAL_LANG
const { courseOf, placesOf } = await import('../src/course.ts')
const { doubts, nextStep, resultOf } = await import('../src/crew.ts')
const { limitsOf } = await import('../src/limits.ts')

const MIN = 60_000
const usual = limitsOf({ crews: {}, maxLegs: 40 } as unknown as Config)
const answer = (value: object) => `Вот.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`
const planned = (parts: number, more: object = {}) => answer({ steps: Array.from({ length: parts }, (_, i) => ({ who: `Мастер ${i + 1}`, title: `Часть ${i + 1}`, text: 'x' })), done: ['Работает'], ...more })
const GOOD = answer({ criteria: [{ n: 1, met: 'yes', how: 'посмотрел' }], findings: [] })
const BAD = answer({ criteria: [{ n: 1, met: 'yes', how: 'посмотрел' }], findings: [{ serious: true, text: 'Сумма неверна.' }, { serious: false, text: 'Опечатка' }] })
const UNSURE = answer({ criteria: [{ n: 1, met: 'yes', how: 'посмотрел' }, { n: 2, met: 'unknown', how: 'нет доступа' }], findings: [{ serious: false, text: 'Опечатка' }] })

const step = (one: Partial<Task>): Task =>
  ({ id: 's', parent: 'root', title: 'Шаг', dir: '/w', project: '/w', prompt: '', team: 'default', crew: 'c', createdAt: 0, updatedAt: 0, state: 'done', ...one }) as Task

test('the results of the steps are English', () => {
  assert.equal(resultOf(step({ step: 'review', answer: BAD })), 'Issues: 2')
  assert.equal(resultOf(step({ step: 'review', answer: GOOD })), 'No issues')
  assert.equal(resultOf(step({ step: 'review', answer: UNSURE })), 'Issues: 1, not checked: 1')
  assert.equal(resultOf(step({ step: 'plan', answer: answer({ questions: ['Куда?'] }) })), 'Questions for you: 1')
  assert.equal(resultOf(step({ step: 'plan', answer: planned(2) })), 'The plan is ready, steps: 2')
  assert.equal(resultOf(step({ step: 'plan', answer: answer({}) })), "The plan didn't work out, one worker will do the work")
  assert.equal(resultOf(step({ step: 'look', answer: answer({ found: [{ key: 'a', title: 'А', text: 'x' }, { key: 'b', title: 'Б', text: 'y' }] }) })), 'Found: 2')
  assert.equal(resultOf(step({ step: 'agree', answer: '{"one": true}' })), 'One team is enough')
  assert.equal(resultOf(step({ step: 'joint', answer: '{}' })), 'The shared check is finished')
  assert.equal(resultOf(step({ step: 'build', answer: '' })), 'Done')
})

/** A task by its steps. `legs` are minutes: from, to, who; without the end it goes on. */
type Part = Partial<Task> & { legs?: [from: number, to?: number, agent?: string, more?: Partial<Leg>][] }
function look(root: Partial<Task>, parts: Part[], limits: Partial<AllLimits> = {}) {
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
  return { root: task, steps, limits: { ...usual, ...limits }, checking: task.state === 'running' && run !== undefined && run.ok === undefined, place: placesOf(steps), legs: (id: string) => legs.get(id) ?? [], spent: () => undefined, ai: ({ agent }: Leg) => agent }
}
const plan = (parts: number, more?: object): Part => ({ step: 'plan', who: 'Ведущий', answer: planned(parts, more), legs: [[0, 3]] })
const build = (part: Part = {}): Part => ({ step: 'build', who: 'Мастер', answer: 'Сделал.\nBATON: DONE', ...part })
const stopOf = (course: ReturnType<typeof courseOf>, kind: string) => course.stops.find(stop => stop.kind === kind)!

test('the stops of the course are English', () => {
  const red = courseOf(look({ check: 't', checks: [{ at: 8 * MIN, step: 's2', leg: 2, ok: false }] }, [plan(1), build({ state: 'running', legs: [[3, 7], [8]] })]))
  assert.equal(red.stops[0].title, 'Plan')
  assert.deepEqual({ title: stopOf(red, 'check').title, line: stopOf(red, 'check').line }, { title: 'Checks', line: 'failed' })
  const green = courseOf(look({ check: 't', checks: [{ at: 8 * MIN, step: 's2', leg: 2, ok: true }] }, [plan(1), build({ state: 'running', legs: [[3, 7], [8]] })]))
  assert.equal(stopOf(green, 'check').line, 'everything passed')

  const reviewed = courseOf(look({ state: 'done' }, [plan(1), build(), { step: 'review', answer: BAD }]))
  assert.deepEqual({ title: stopOf(reviewed, 'review').title, line: stopOf(reviewed, 'review').line }, { title: 'Review', line: 'Issues: 2' })
  assert.equal(stopOf(courseOf(look({ state: 'done' }, [plan(1), build(), { step: 'review', answer: GOOD }])), 'review').line, 'No issues')
  const rounds = courseOf(look({}, [plan(1), build(), { step: 'review', answer: UNSURE }, { step: 'review', answer: UNSURE, after: ['s2'] }]))
  assert.equal(stopOf(rounds, 'review').line, 'Issues: 2, not checked: 1', 'the unchecked tail stays at the end')

  const kept = courseOf(look({ state: 'done', copy: { to: 'folder', made: 0, end: 'accepted' } }, [plan(1), build(), { step: 'review', answer: GOOD }]))
  assert.deepEqual({ title: stopOf(kept, 'accept').title, line: stopOf(kept, 'accept').line }, { title: 'Approval', line: 'The work is in the project folder' })
  const branch = courseOf(look({ state: 'done', copy: { to: 'branch', made: 0, end: 'accepted', branch: 'fix-1' } }, [plan(1), build(), { step: 'review', answer: GOOD }]))
  assert.equal(stopOf(branch, 'accept').line, 'The work is in branch fix-1')
  const nothing = courseOf(look({ state: 'done', copy: { to: 'folder' } }, [plan(1), build(), { step: 'review', answer: GOOD }]))
  assert.equal(stopOf(nothing, 'accept').line, 'No files changed, nothing to accept')

  const joining = courseOf(look({}, [plan(2), build({ after: [], state: 'running', copy: { to: 'folder', made: 1, moved: { before: 'a', after: 'b', whole: [] } } }), build({ after: [], state: 'running' })]))
  assert.equal(joining.stops[1].line, "Joins its edit with someone else's")
  const early = courseOf(look({ check: 't', checks: [{ at: 9, step: 's2', before: true }] }, [plan(1), build({ state: 'running' })]))
  assert.equal(stopOf(early, 'build').line, 'First looks at how things were before the work')
  assert.equal(courseOf(look({ mode: 'solo' }, [build({ title: 'Скидки' })])).stops[0].title, 'Work')
})

test('the outcome of the task is English', () => {
  const all = look({ state: 'running', check: 't', checks: [{ at: 10 * MIN, step: 's2', ok: true }] }, [plan(2, { review: false }), build(), build(), { step: 'review', answer: GOOD }])
  const next = nextStep(all.root, all.steps.map(one => ({ ...one, state: 'done' as const })), [], all.limits)
  if (!('finish' in next) || next.finish !== 'done') return assert.fail('the task is over')
  assert.equal(next.note, 'Done, all parts: Часть 2; Часть 3. The project checks passed. Conditions met: 1 of 1')
})

test('the doubts are English', () => {
  const parts: Part[] = [
    { step: 'plan', who: 'Ведущий', answer: answer({ steps: [{ who: 'Мастер', title: 'Часть', text: 'x' }] }) },
    build(),
    { step: 'review', state: 'failed' },
  ]
  const { root, steps } = look({ changes: { files: 0, tests: ['a.test.ts', 'b.test.ts'], check: [] } }, parts)
  assert.deepEqual(doubts(root, steps), [
    "No review: the reviewer couldn't work",
    'There were no criteria',
    'There was no check',
    'No file changes are visible',
    'Tests changed: a.test.ts, b.test.ts',
  ])
  const more = look({ changes: { files: 1, tests: ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'], check: [] } }, parts)
  assert.equal(doubts(more.root, more.steps).at(-1), 'Tests changed: a.test.ts, b.test.ts, c.test.ts and 1')
})
