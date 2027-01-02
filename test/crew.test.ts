import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { getConfig, updateConfig } from '../src/config.ts'
import { listCharts } from '../src/charts.ts'
import { criteriaOf, incomplete, nextStep, readPlan, readReview, stage, TAKEN_OFF } from '../src/crew.ts'
import { buildGraph } from '../src/graph.ts'
import { USUAL } from '../src/limits.ts'
import { openStore } from '../src/store.ts'
import type { Store } from '../src/store.ts'
import { talkOf } from '../src/talk.ts'
import type { AgentEvent, AllLimits, JournalEntry, Limits, Task } from '../src/types.ts'
import { DONE, end, failed, folder, hang, HOUR, say, skipWaiting, sleep, world } from './world.ts'
import type { Script } from './world.ts'

const json = (value: unknown) => `Вот.\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\nBATON: DONE`
const answer = (value: unknown): AgentEvent[] => [say(json(value)), end]
const ONE = { steps: [{ who: 'Мастер', title: 'Всё', text: 'Сделай всё' }], done: ['Работает'] }
const TWO = {
  steps: [
    { who: 'Верстальщик', duty: 'Страница', title: 'Страница', text: 'Сделай страницу' },
    { who: 'Серверник', duty: 'Сервер', title: 'Сервер', text: 'Сделай сервер' },
  ],
  done: ['Страница открывается'],
}
const YES = [{ n: 1, met: 'yes', how: 'открыл страницу' }]
const FINE = { criteria: YES, findings: [] }
const BAD = { criteria: YES, findings: [{ serious: true, file: 'a.txt', text: 'теряются данные' }] }

// Agents named after the roles, and one crew in the folder.
function crew(dir: string, scripts: Record<string, Script>, { crews, ...config }: Record<string, any> = {}, reuse?: { store: Store }) {
  const all: Record<string, Script> = { lead: () => answer(ONE), builder: () => DONE, reviewer: () => answer(FINE), ...scripts }
  const roles = Object.fromEntries((['lead', 'builder', 'reviewer'] as const).map(role => [role, { agents: Object.keys(all).filter(name => name.startsWith(role)) }]))
  const w = world(all, { roles, crews: { site: { name: 'Сайт', project: dir }, ...crews }, ...config }, reuse, 1000)
  const steps = (id: string) => w.store.steps(id).map(step => step.step)
  const agents = () => w.calls.map(call => call.agent)
  const journal = (id: string) => w.store.steps(id).flatMap(step => w.store.journal(step.id))
  return { ...w, steps, agents, journal }
}
// Everybody comes back at once instead of in an hour.
function hurry(w: ReturnType<typeof crew>, id: string) {
  const skipping = skipWaiting(w, id)
  const ticking = setInterval(() => w.runner.tick(), 10)
  return () => { clearInterval(skipping); clearInterval(ticking) }
}
const write = (text: string, last: AgentEvent[] = DONE): Script => function* (request, call) {
  writeFileSync(join(request.dir, 'a.txt'), `${text} ${call}\n`)
  yield* last
}
// A step that is busy for a moment and stops as soon as it is interrupted.
const slow = (last: AgentEvent[]): Script => async function* (request) {
  yield say('Работаю')
  await new Promise<void>(done => {
    const timer = setTimeout(done, 300)
    request.signal.addEventListener('abort', () => { clearTimeout(timer); done() }, { once: true })
  })
  yield* last
}

// ---------- answers and the order of steps ----------

test('a plan is read from the last block that makes sense', () => {
  const fence = '```'
  const inside = { steps: [{ text: `Добавь пример:\n${fence}js\nx\n${fence}` }], done: 'готово', check: ' npm test ', review: false }
  const plan = readPlan(`Пример: ${json(ONE)}\nТеперь мой:\n${json(inside)}`)
  assert.equal(plan.steps.length, 1)
  assert.match(plan.steps[0].text, /```js/)
  assert.equal(plan.steps[0].title, 'Добавь пример: ```js x ```')
  assert.deepEqual([plan.done, plan.check, plan.review], [['готово'], 'npm test', false])
  assert.equal(readPlan(`план ${JSON.stringify(TWO)} конец`).steps[1].who, 'Серверник')
  assert.equal(readPlan(json(TWO)).review, true)
  assert.throws(() => readPlan('BATON: DONE'), /нет блока/)
  assert.throws(() => readPlan('```json\n{ steps }\n```'), /с ошибкой/)
  assert.throws(() => readPlan(json({ steps: [] })), /нет шагов/)
  assert.throws(() => readPlan(json({ steps: [{ who: 'А' }] })), /в шаге 1 нет текста/)
  assert.throws(() => readPlan(json({ steps: Array(6).fill({ text: 'x' }) }), 5), /6 шагов, а можно не больше 5/)
})

test('of a poor review everything is taken that is there', () => {
  const read = (value: object, done = ['Открывается', 'Считает сумму.']) => readReview(json(value), done)
  assert.deepEqual(read({ criteria: [{ n: 1, met: 'yes', how: 'открыл' }, { n: '2', met: 'NO', how: 'сумма 0' }] }), {
    criteria: [{ n: 1, met: 'yes', how: 'открыл' }, { n: 2, met: 'no', how: 'сумма 0' }],
    findings: [{ serious: true, text: 'Не выполнено: Считает сумму. сумма 0' }],
  }, 'what is not met is a serious finding')
  assert.deepEqual(read({ criteria: [{ n: 1, met: 'yes' }, { n: 2, met: 'может быть', how: 'x' }] }).criteria.map(({ met }) => met), ['unknown', 'unknown'], 'yes without a proof is not yes')
  assert.equal(read({ criteria: [{ n: 9, met: false }] }).findings.length, 1, 'a number that means nothing does not hide a mistake')
  assert.deepEqual(read({ criteria: [], findings: [{ serious: true, file: 'a.txt' }, 'имя'] }).findings.map(({ serious, text }) => [serious, text]), [[true, 'проверяющий не написал, что не так'], [false, 'имя']])

  // Tasks that began before have answers of the old form.
  assert.deepEqual(read({ ok: true }), { criteria: [], findings: [] })
  assert.equal(read({ ok: false, findings: [{ serious: true, text: 'криво' }] }).findings[0].text, 'криво')
  assert.throws(() => read({ ok: 'yes' }), /нет списков criteria и findings/)
  assert.throws(() => read({ ok: false, findings: [] }), /ни одного замечания/)
})

test('an answer that is not whole is asked for once more, with the reason', () => {
  const why = (step: Task['step'], value: object, done = ['А', 'Б']) => incomplete(step, json(value), USUAL, done)
  assert.equal(why('plan', ONE), undefined)
  assert.match(why('plan', { ...ONE, done: [' '] })!, /нет критериев готовности/)
  assert.equal(why('review', { criteria: [{ n: 2, met: 'unknown', how: 'нет доступа' }, ...YES], findings: [] }), undefined)
  assert.match(why('review', { criteria: [...YES, { n: 2, met: 'yes', how: ' ' }] })!, /у критериев: 2 \(«Б»\)$/)
  assert.match(why('review', { ok: true })!, /1 \(«А»\), 2 \(«Б»\)/)
  assert.equal(why('review', { criteria: [], findings: [] }, []), undefined, 'without criteria there is nothing to answer')
})

test('the marks of the criteria belong to the last work', () => {
  const step = (step: Task['step'], value: object, patch: Partial<Task> = {}) => ({ step, state: 'done', answer: json(value), ...patch }) as Task
  const plan = step('plan', { ...ONE, done: ['А', 'Б'] }), build = step('build', {})
  const marks = (...steps: Task[]) => criteriaOf(steps).map(({ met }) => met).join()
  const split = step('review', { criteria: [...YES, { n: 1, met: 'no', how: 'на телефоне нет' }, { n: 2, met: 'yes', how: 'x' }] })
  assert.equal(marks(), '')
  assert.equal(marks(plan, build), 'unknown,unknown')
  assert.equal(marks(plan, build, split), 'no,yes', 'the worst answer about one criterion counts')
  assert.equal(marks(plan, build, split, step('fix', {}, { state: 'running' })), 'unknown,unknown')
  assert.deepEqual(criteriaOf([plan, build, step('review', { criteria: YES })]), [{ text: 'А', met: 'yes', how: YES[0].how }, { text: 'Б', met: 'unknown', how: 'Проверяющий ничего об этом не сказал' }])
})

test('what is next follows from the steps alone', () => {
  const root: Task = { id: 'r', title: 'Т', dir: '/', project: '/', prompt: 'Т', team: 'default', state: 'running', crew: 'site', check: 'true', createdAt: 0, updatedAt: 0 }
  let clock = 0
  const step = (step: Task['step'], answer: unknown = 'ok', patch: Partial<Task> = {}): Task =>
    ({ ...root, id: `s${++clock}`, parent: 'r', step, who: 'Кто', state: 'done', answer: typeof answer === 'string' ? answer : json(answer), createdAt: clock, ...patch })
  const next = (steps: Task[], journal: JournalEntry[] = [], patch: Partial<Task> = {}, limits: Limits = {}) => {
    const result = nextStep({ ...root, ...patch }, steps, journal, { ...USUAL, ...limits } as AllLimits)
    return 'add' in result ? result.add.map(draft => draft.step).join() : 'finish' in result ? result.finish : 'wait'
  }
  assert.equal(next([]), 'plan')
  assert.equal(next([], [], { mode: 'solo' }), 'build')
  assert.equal(next([step('plan', TWO)]), 'build,build')
  assert.equal(next([step('plan', 'вздор')]), 'build')
  assert.equal(next([step('plan', TWO), step('build'), step('build', '', { state: 'queued' })]), 'wait')
  assert.equal(next([step('plan', TWO), step('build'), step('build')]), 'review')
  assert.equal(next([step('plan', { ...ONE, review: false }), step('build')]), 'done')
  assert.equal(next([step('build')]), 'done')
  const work = [step('plan', ONE), step('build')]
  assert.equal(next([...work, step('review', FINE)]), 'done')
  assert.equal(next([...work, step('review', BAD)]), 'fix')
  assert.equal(next([...work, step('review', BAD), step('fix', 'ok', { prompt: '' })]), 'review')
  assert.equal(next([...work, step('review', 'вздор')]), 'done')
  assert.equal(next([...work, step('review', '', { state: 'failed' })]), 'done')
  assert.equal(next([...work, step('review', '', { state: 'stopped' })]), 'stopped')
  assert.equal(next([step('plan', '', { state: 'failed' })]), 'failed')
  assert.equal(next([...work, step('review', { criteria: [{ n: 1, met: 'no', how: 'не открылась' }], findings: [] })]), 'fix')
  assert.equal(next([...work, step('review', { ok: false, findings: BAD.findings })]), 'fix', 'an answer of the old form')
  const minor = { criteria: YES, findings: [{ serious: false, text: 'имя' }] }
  assert.equal(next([...work, step('review', minor)]), 'done')
  const twice = [...work, step('review', BAD), step('fix', 'ok', { prompt: '' }), step('review', BAD), step('fix', 'ok', { prompt: '' })]
  assert.equal(next([...twice, step('review', BAD)]), 'stopped')
  assert.equal(next([...twice, step('review', minor)]), 'done')
  const resumed: JournalEntry = { at: clock + 1, leg: 0, agent: 'owner', kind: 'note', text: '' }
  assert.equal(next([...twice, step('review', BAD)], [resumed]), 'fix')
  const add = nextStep(root, [step('plan', { ...TWO, check: 'npm test' })], [], USUAL)
  assert.deepEqual('add' in add && add.add.map(draft => draft.check), [undefined, 'true'], 'the owner\'s check wins and guards the last step')

  // The limits of the owner.
  const small = [step('plan', { ...ONE, review: false }), step('build')]
  assert.equal(next(small, [], {}, { review: 'always' }), 'review')
  assert.equal(next(work, [], {}, { review: 'never' }), 'done')
  assert.equal(next([step('build')], [], { mode: 'solo' }, { review: 'always' }), 'done', 'a single task has no reviewer')
  assert.equal(next([...work, step('review', BAD)], [], {}, { fixes: 0 }), 'stopped')
  assert.equal(next([...work, step('review', minor)], [], {}, { fixes: 0 }), 'done')
  const asked = [...work, step('review', BAD, { updatedAt: clock })]
  assert.equal(next(asked, [{ ...resumed, at: clock + 1 }], {}, { fixes: 0 }), 'fix', '"go on" after the findings allows one')
  assert.equal(next([...asked, step('fix', 'ok', { prompt: '' }), step('review', BAD, { updatedAt: clock + 9 })], [{ ...resumed, at: asked.at(-1)!.updatedAt + 1 }], {}, { fixes: 0 }), 'stopped')
  assert.equal(next([...twice, step('review', BAD)], [], {}, { fixes: 3 }), 'fix')
  const six = { steps: Array.from({ length: 6 }, (_, index) => ({ title: `Ч${index + 1}`, text: `т${index + 1}` })) }
  assert.equal(next([step('plan', six)], [], {}, { steps: 2 }), Array(6).fill('build').join(), 'a plan already accepted stays whole')
  const folded = nextStep(root, [step('plan', six, { confirmed: false })], [], { ...USUAL, steps: 2 })
  assert.deepEqual('add' in folded && folded.add.map(draft => [draft.title, draft.prompt]), [['Ч1', 'т1'], ['Ч2', 'Ч2\nт2\n\nЧ3\nт3\n\nЧ4\nт4\n\nЧ5\nт5\n\nЧ6\nт6']])
})

// ---------- the whole way ----------

test('a builder can publish a requested chart only for its crew', async () => {
  const dir = folder()
  const row = { crew: 'other', id: 'outside', kind: 'bar', title: 'Проверка', rows: [{ label: 'A', value: 7 }] }
  const w = crew(dir, { builder: () => [say('Готово\nBATON: CHART ' + JSON.stringify(row) + '\nBATON: DONE'), end] })
  w.runner.start()
  for (const prompt of ['Проверь проект', 'Построй график изменений']) {
    const { id } = w.runner.submit({ dir, prompt })
    await w.until(id, 'done')
    assert.equal(listCharts('site').length, prompt.startsWith('Построй') ? 1 : 0)
  }
  assert.notEqual(listCharts('site')[0].id, row.id)
  assert.equal(listCharts('site')[0].rows[0].value, 7)
})

test('lead, two builders, check, review, correction, review: one task and one message for the owner', async () => {
  const dir = folder()
  const w = crew(dir, {
    lead: () => answer(TWO),
    builder: function* (request, call) {
      yield { type: 'session', id: 'mine' }
      yield { type: 'tool', name: 'Edit', summary: 'секрет исполнителя' }
      writeFileSync(join(request.dir, `part${call}`), `часть ${call}\n`)
      yield say(`Сделал часть ${call}\nBATON: DONE`)
      yield end
    },
    reviewer: (_, call) => answer(call === 1 ? BAD : FINE),
  }, { crews: { site: { name: 'Сайт', project: dir, duty: 'Весь сайт', check: 'test -f part2', tools: ['docs'] } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделать сайт' })
  const task = await w.until(id, 'done')
  assert.deepEqual(w.agents(), ['lead', 'builder', 'builder', 'reviewer', 'builder', 'reviewer'])
  assert.deepEqual(w.steps(id), ['plan', 'build', 'build', 'review', 'fix', 'review'])
  assert.deepEqual(w.calls.map(call => call.readonly), [true, false, false, true, false, true])
  assert.ok(w.calls.every(call => call.tools?.join() === 'docs'))
  assert.ok(w.calls.every(call => call.resume === undefined), 'every step begins with a clean context')
  assert.equal(new Set(w.calls.map(call => call.env!.BATON_TASK)).size, 6)
  assert.equal(task.note, 'Сделано: Страница; Сервер. Проверка проекта прошла. Условий выполнено: 1 из 1', 'the owner hears about his task, not about the correction')
  assert.match(task.answer!, /Верстальщик\. Страница\nСделал часть 1[\s\S]*Серверник\. Сервер\nСделал часть 2[\s\S]*Сделал часть 3/)
  assert.deepEqual(w.notes, [`Готово: Сделать сайт (${dir.split('/').at(-1)})\nСделано: Страница; Сервер. Проверка проекта прошла. Условий выполнено: 1 из 1`])
  assert.deepEqual(task.checks!.map(({ before, ok }) => [before, ok]), [[true, false], [undefined, true], [undefined, true]])
  assert.ok(w.store.steps(id).every(step => step.confirmed && step.crew === 'site'))
  assert.equal(w.store.legs(id).length, 0)

  const [plan, first, second, review, fix, again] = w.calls.map(call => call.prompt)
  for (const part of ['Сделать сайт', 'Весь сайт', '"steps"', 'Только читай']) assert.ok(plan.includes(part), part)
  for (const part of ['Сделать сайт', 'Страница открывается', 'Твой шаг (1 из 2)', 'Сделай страницу', 'Серверник: Сервер', 'Целиком её не запускай', 'не проходила ещё до начала']) assert.ok(first.includes(part), part)
  assert.doesNotMatch(first, /Сделай сервер/)
  assert.match(second, /Что уже сделано[\s\S]*<baton-data>[\s\S]*Сделал часть 1/)
  for (const part of ['Сделать сайт', 'Страница открывается', '+часть 1', '+часть 2', 'git diff ', '«test -f part2» только что прошла', 'Целиком её не повторяй']) assert.ok(review.includes(part), part)
  assert.doesNotMatch(review, /секрет исполнителя|Сделал часть/)
  assert.match(fix, /Серьёзное, a\.txt: теряются данные/)
  assert.match(again, /Прошлые замечания[\s\S]*теряются данные[\s\S]*Сделал часть 3/)
  const range = /git diff (\w+ \w+)/.exec(review)![1]
  assert.match(execFileSync('git', ['diff', ...range.split(' ')], { cwd: dir, encoding: 'utf8' }), /\+часть 2/)
  assert.deepEqual(await w.runner.changes(id), ['part1', 'part2', 'part3'])
  assert.deepEqual((await w.runner.diffs(id))!.map(({ path, added, lines }) => [path, added, lines!.at(-1)]), [['part1', 1, '+часть 1'], ['part2', 1, '+часть 2'], ['part3', 1, '+часть 3']])
})

test('the course goes forward step by step, and the conversation tells who has handed over what', async () => {
  const dir = folder()
  const w = crew(dir, {
    lead: () => answer(TWO),
    builder: function* (request, call) {
      writeFileSync(join(request.dir, `part${call}`), `часть ${call}\n`)
      yield say(`Сделал часть ${call}\nBATON: DONE`)
      yield end
    },
    reviewer: (_, call) => answer(call === 1 ? BAD : FINE),
  }, { crews: { site: { name: 'Сайт', project: dir, check: 'test -f part3' } } })
  const seen: string[] = []
  // The page asks between the changes and never in the middle of one.
  w.store.on('task', () => queueMicrotask(() => {
    const course = buildGraph(getConfig(), w.store, w.health).crews[0].task?.course
    if (!course) return
    const now = course.stops.find(({ n }) => n === course.at)
    const line = `${now ? `${now.kind} ${now.n}${now.fixing ? '!' : ''}${now.round ? ` круг ${now.round}` : ''}` : 'end'} из ${course.stops.length} ${now?.state ?? ''}`
    if (seen.at(-1) !== line) seen.push(line)
  }))
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделать сайт' })
  const task = await w.until(id, 'done')
  assert.deepEqual(seen.filter(line => !line.endsWith(' next')), [
    'plan 1 из 1 working', 'build 2 из 5 working', 'build 2 из 5 checking', 'build 2 из 5 working', 'build 3 из 5 working', 'check 4 из 5 checking', 'build 3 из 5 working',
    'check 4 из 5 checking', 'review 5 из 5 working', 'review 5! круг 2 из 5 working', 'check 4 из 5 checking', 'review 5 круг 2 из 5 working', 'end из 5 ',
  ])
  assert.deepEqual(talkOf(w.store, task, 100).rows.map(({ who, to, text }) => `${who.name}${to ? ` → ${to.name}` : ''}: ${text}`), [
    'Вы: Сделать сайт', 'Ведущий: Вот.', 'Ведущий → Верстальщик: План: 2 части', 'Верстальщик: Сделал часть 1', 'Верстальщик → Серверник: Сделал часть 1',
    'Серверник: Сделал часть 2', 'Серверник → Проверка: Работа готова', 'Проверка → Серверник: Проверка не прошла', 'Серверник: Сделал часть 3', 'Серверник → Проверка: Работа готова', 'Проверка: Всё прошло',
    'Проверка → Проверяющий: Работа готова', 'Проверяющий: Вот.', 'Проверяющий → Серверник: 1 замечание', 'Серверник: Сделал часть 4', 'Серверник → Проверка: Работа готова', 'Проверка: Всё прошло',
    'Проверка → Проверяющий: Работа готова', 'Проверяющий: Вот.',
  ])
  assert.ok(w.calls.filter(({ resume }) => !resume).every(({ prompt }) => prompt.includes('скажи одной короткой фразой по-русски')))
})

test('a trifle: the lead gives one step and no review', async () => {
  const dir = folder()
  const w = crew(dir, { lead: () => answer({ ...ONE, review: false, check: 'sleep 0.1; test -f a.txt' }) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  const task = await w.until(id, 'done')
  assert.deepEqual(w.steps(id), ['plan', 'build'])
  assert.deepEqual([task.check, task.note], ['sleep 0.1; test -f a.txt', 'Сделал. Изменений в файлах не видно'])
  assert.ok(task.checks!.length && task.checks!.every(({ ms = 0 }) => ms >= 90 && ms < 60_000), 'how long it took')
})

test('a check that fails on the files on which it has passed before is not believed any more', async () => {
  const dir = folder(), broken = `${dir}-broken`
  let part = 0
  const w = crew(dir, {
    lead: () => answer({ ...ONE, review: false, check: `test ! -e '${broken}'` }),
    builder: function* (request) { part++ ? writeFileSync(broken, 'x') : writeFileSync(join(request.dir, 'new'), 'x'); yield say('Сделал\nBATON: DONE'); yield end },
  })
  w.runner.start()
  await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done')
  assert.ok(w.store.doc('green', realpathSync(dir)))
  const { checks } = await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'stopped')
  assert.deepEqual(checks!.slice(0, 2).map(({ before, ok }) => [before, ok]), [[true, true], [undefined, false]])
  assert.equal(w.store.doc('green', realpathSync(dir)), undefined)
  rmSync(broken)
})

test('a check that has just passed on the same files is not run again before the next task', async () => {
  const dir = folder(), runs = `${dir}-runs`, check = `echo x >> '${runs}'`
  let part = 0
  const w = crew(dir, {
    lead: () => answer({ ...ONE, review: false, check }),
    builder: function* (request) { writeFileSync(join(request.dir, `new${++part}`), 'x'); yield say('Сделал\nBATON: DONE'); yield end },
  })
  w.runner.start()
  const ran = async () => {
    const before = existsSync(runs) ? readFileSync(runs, 'utf8').length / 2 : 0, { id } = w.runner.submit({ dir, prompt: 'x' }), task = await w.until(id, 'done')
    assert.deepEqual(task.checks!.map(({ before, ok }) => [before, ok]), [[true, true], [undefined, true]])
    return readFileSync(runs, 'utf8').length / 2 - before
  }
  assert.equal(await ran(), 2, 'before the work and after it')
  assert.equal(await ran(), 1, 'nothing has changed since then')
  writeFileSync(join(dir, 'by-hand'), 'x')
  assert.equal(await ran(), 2, 'the owner has changed something')
  rmSync(runs)
})

test('a check that is known to leave the files alone goes beside the plan', async () => {
  const dir = folder(), runs = `${dir}-runs`, check = `echo x >> '${runs}'`, count = () => existsSync(runs) ? readFileSync(runs, 'utf8').length / 2 : 0
  const seen: number[] = []
  let part = 0
  const w = crew(dir, {
    lead: async function* () {
      const before = count()
      for (let i = 0; i < 60 && count() === before; i++) await new Promise(done => setTimeout(done, 10))
      seen.push(count() - before)
      yield* answer({ ...ONE, review: false })
    },
    builder: function* (request) { writeFileSync(join(request.dir, `new${++part}`), 'x'); yield say('Сделал\nBATON: DONE'); yield end },
  }, { crews: { site: { name: 'Сайт', project: dir, check } } })
  w.runner.start()
  for (const ran of [2, 2]) {
    const before = count(), task = await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done')
    assert.deepEqual(task.checks!.map(({ before, ok }) => [before, ok]), [[true, true], [undefined, true]])
    assert.equal(count() - before, ran, 'once before the work and once after it')
    writeFileSync(join(dir, 'by-hand'), 'x')
  }
  assert.deepEqual(seen, [0, 1], 'the first time nobody knows yet what the check does to the files')
  rmSync(runs)
})

test('when the plan chooses the check, the last one of this folder goes beside it, and ends if the plan chooses another', async () => {
  const dir = folder(), runs = `${dir}-runs`, long = `${dir}-long`, left = `${dir}-left`, count = () => existsSync(runs) ? readFileSync(runs, 'utf8').length / 2 : 0
  const check = `echo x >> '${runs}'; if [ -e '${long}' ]; then sleep 3; echo x > '${left}'; fi`
  let part = 0, chosen: string | undefined = check
  const w = crew(dir, {
    lead: async function* () { const before = count(); for (let i = 0; part && i < 200 && count() === before; i++) await new Promise(done => setTimeout(done, 10)); yield* answer({ ...ONE, review: false, ...(chosen && { check: chosen }) }) },
    builder: function* (request) { writeFileSync(join(request.dir, `new${++part}`), 'x'); yield say('Сделал\nBATON: DONE'); yield end },
  })
  const go = async () => { const before = count(), at = Date.now(); await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done'); writeFileSync(join(dir, 'by-hand'), `${part}`); return [count() - before, Date.now() - at] }
  w.runner.start()
  assert.equal((await go())[0], 2)
  assert.ok(!w.calls[0].prompt.includes('Проверка в прошлый раз'))
  assert.equal((await go())[0], 2, 'the one beside the plan counts as the one before the work')
  assert.match(w.calls[2].prompt, /Проверка в прошлый раз\n[\s\S]*echo x >>[\s\S]*слово в слово/)
  writeFileSync(long, 'x')
  for (chosen of ['true', undefined]) {
    const [ran, took] = await go()
    assert.equal(ran, 1)
    assert.ok(took < 2500, 'nobody waits for the one that is not needed')
    w.store.putDoc('green', dir, { files: 'old', check, at: Date.now() })
  }
  await new Promise(done => setTimeout(done, 3000))
  assert.ok(!existsSync(left))
  for (const file of [runs, long]) rmSync(file)
})

test('no check goes beside the plan of a ticket, nor beside one made anew after somebody has built', async () => {
  const dir = folder(), runs = `${dir}-runs`, check = `echo x >> '${runs}'`, count = () => existsSync(runs) ? readFileSync(runs, 'utf8').length / 2 : 0
  const seen: number[] = []
  let part = 0
  const w = crew(dir, {
    lead: async function* () { const before = count(); await new Promise(done => setTimeout(done, 300)); seen.push(count() - before); yield* answer({ ...ONE, review: false, check }) },
    builder: function* (request) { writeFileSync(join(request.dir, `new${++part}`), 'x'); yield say('Сделал\nBATON: DONE'); yield end },
    reviewer: () => answer({ criteria: [{ n: 1, met: 'yes', how: 'видел' }], findings: [] }),
  })
  const change = () => writeFileSync(join(dir, 'by-hand'), `${part}`)
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
  change()
  await w.until(w.runner.submit({ dir, prompt: 'x', ticket: { key: 'A-1', url: 'u', title: 't', text: 'x', version: '' } }).id, 'done')
  change()
  w.store.putDoc('green', dir, { files: 'old', check, at: Date.now() })
  w.store.updateTask(id, { state: 'stopped', asks: 'answer' })
  w.runner.say(id, 'синий')
  await w.until(id, 'done')
  assert.deepEqual(seen, [0, 0, 0])
  rmSync(runs)
})

test('a check beside the plan ends with the task', async () => {
  const dir = folder(), long = `${dir}-long`, left = `${dir}-left`, check = `if [ -e '${long}' ]; then echo x > '${left}.began'; sleep 3; echo x > '${left}'; fi`
  let part = 0
  const w = crew(dir, {
    lead: async function* (request) { if (part) await new Promise(done => request.signal.addEventListener('abort', done, { once: true })); yield* answer({ ...ONE, review: false }) },
    builder: function* (request) { writeFileSync(join(request.dir, `new${++part}`), 'x'); yield say('Сделал\nBATON: DONE'); yield end },
  }, { crews: { site: { name: 'Сайт', project: dir, check } } })
  w.runner.start()
  await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done')
  writeFileSync(join(dir, 'by-hand'), 'x')
  writeFileSync(long, 'x')
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  for (let i = 0; i < 300 && !existsSync(`${left}.began`); i++) await new Promise(done => setTimeout(done, 10))
  assert.ok(existsSync(`${left}.began`))
  const at = Date.now()
  await w.runner.stop(id)
  // The folder is free again at once, and the check is not believed until it has passed anew.
  rmSync(long)
  await w.until(w.runner.submit({ dir, prompt: 'x', mode: 'solo' }).id, 'done')
  await w.runner.close()
  assert.ok(Date.now() - at < 2500, 'nobody waits for it')
  await new Promise(done => setTimeout(done, 3000 - (Date.now() - at)))
  assert.ok(!existsSync(left))
  rmSync(`${left}.began`)
})

test('a check beside a plan that ends with a question ends too', async () => {
  const dir = folder(), long = `${dir}-long`, left = `${dir}-left`, check = `if [ -e '${long}' ]; then echo x > '${left}.began'; sleep 3; echo x > '${left}'; fi`
  let part = 0
  const w = crew(dir, {
    lead: async function* () {
      if (!part) return yield* answer({ ...ONE, review: false })
      for (let i = 0; i < 300 && !existsSync(`${left}.began`); i++) await new Promise(done => setTimeout(done, 10))
      yield say('Какой цвет?\nBATON: BLOCKED: какой цвет?')
      yield end
    },
    builder: function* (request) { writeFileSync(join(request.dir, `new${++part}`), 'x'); yield say('Сделал\nBATON: DONE'); yield end },
  }, { crews: { site: { name: 'Сайт', project: dir, check } } })
  w.runner.start()
  await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done')
  writeFileSync(join(dir, 'by-hand'), 'x')
  writeFileSync(long, 'x')
  await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'stopped')
  await new Promise(done => setTimeout(done, 3300))
  assert.ok(existsSync(`${left}.began`) && !existsSync(left))
  for (const file of [long, `${left}.began`]) rmSync(file)
})

test('a check cannot push by accident either: its command may come from an agent', async () => {
  const dir = folder()
  const check = 'git remote add o git@github.com:x/y.git; git remote get-url --push o | grep ^no-push:'
  const w = crew(dir, { lead: () => answer({ ...ONE, review: false, check }) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
})

test('solo: one builder without a plan and a review, no check is told', async () => {
  const dir = folder()
  const w = crew(dir, {})
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Мелочь', mode: 'solo' })
  assert.equal((await w.until(id, 'done')).note, 'Сделал. Проверки не было. Изменений в файлах не видно')
  assert.deepEqual(w.agents(), ['builder'])
  const other = w.runner.submit({ dir, prompt: 'Продолжить', seed: [{ at: 1, leg: 0, agent: 'claude', kind: 'text', text: 'успел форму' }] })
  await w.until(other.id, 'done')
  assert.match(w.calls[1].prompt, /успел форму/)
  assert.deepEqual(w.steps(other.id), ['build'])
})

test('a correction is called a correction, not the work of somebody the owner does not see', () => {
  const step = (patch: Partial<Task>) => ({ id: 'a-1', who: 'Исполнитель', title: 'Исправить замечания', ...patch }) as Task
  assert.equal(stage([], step({ step: 'fix' })), 'Доработка: Исправить замечания')
  assert.equal(stage([], step({ step: 'build', title: 'Страница' })), 'Исполнитель: Страница')
})

// ---------- answers that cannot be used ----------

test('rubbish from the lead: one more try, then one common step', async () => {
  const dir = folder()
  const w = crew(dir, { lead: () => [say('Всё понятно!\nBATON: DONE'), end] })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Большая задача' })
  await w.until(id, 'done')
  assert.deepEqual(w.agents(), ['lead', 'lead', 'builder', 'reviewer'])
  assert.match(w.calls[1].prompt, /План нужно поправить[\s\S]*нет блока ```json/)
  assert.match(w.calls[2].prompt, /Большая задача/)
  assert.equal(w.store.steps(id)[1].who, 'Исполнитель')
})

test('a long plan with a tool after it is still read whole', async () => {
  const dir = folder()
  const text = 'подробность '.repeat(2000)
  const w = crew(dir, {
    lead: function* () {
      yield say(json({ steps: [{ text }], done: ['x'] }).replace('BATON: DONE', ''))
      yield { type: 'tool', name: 'TodoWrite', summary: '' }
      yield say('BATON: DONE')
      yield end
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
  assert.equal(w.store.steps(id)[1].prompt, text.trim())
  assert.ok(w.calls[1].prompt.includes(text.trim()))
})

test('rubbish from the reviewer ends without a review, and the owner is told', async () => {
  const dir = folder()
  const w = crew(dir, { reviewer: () => [say('Выглядит хорошо'), end] })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.match((await w.until(id, 'done')).note!, /Без ревью: ответ проверяющего не удалось понять/)
  assert.deepEqual(w.agents(), ['lead', 'builder', 'reviewer', 'reviewer'])
})

test('a criterion that is not met sends the work back even without findings', async () => {
  const dir = folder()
  const w = crew(dir, { builder: write('правка'), reviewer: (_, call) => answer(call === 1 ? { criteria: [{ n: 1, met: 'no', how: 'запустил, ответ пустой' }], findings: [] } : FINE) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.equal((await w.until(id, 'done')).confirmed, true)
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review', 'fix', 'review'])
  assert.match(w.calls[2].prompt, /## Критерии готовности\n1\. Работает\n/)
  assert.match(w.calls[3].prompt, /Серьёзное: Не выполнено: Работает\. запустил, ответ пустой/)
  assert.deepEqual(criteriaOf(w.store.steps(id)), [{ text: 'Работает', met: 'yes', how: 'открыл страницу' }])
})

test('a criterion left out twice: the findings live, and the owner hears what nobody has checked', async () => {
  const dir = folder()
  const plan = { ...ONE, done: ['Открывается', 'Считает сумму.'] }
  const found = { criteria: YES, findings: [{ serious: true, text: 'теряются данные' }] }
  const w = crew(dir, { lead: () => answer(plan), builder: write('правка'), reviewer: (_, call) => call === 2 ? [say('Я уже ответил'), end] : answer(call === 1 ? found : { criteria: YES, findings: [] }) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x', check: 'true' })
  const task = await w.until(id, 'done')
  assert.deepEqual(w.agents(), ['lead', 'builder', 'reviewer', 'reviewer', 'builder', 'reviewer', 'reviewer'], 'one more try in each review')
  assert.match(w.calls[3].prompt, /Пришли его заново целиком[\s\S]*у критериев: 2 \(«Считает сумму\.»\)/)
  assert.match(w.calls[4].prompt, /Серьёзное: теряются данные/, 'the first answer is not lost behind a worse second one')
  assert.equal(task.note, 'Сделал. Не проверено: Считает сумму')
  assert.equal(task.confirmed, false)
  assert.match(w.notes.join(), /^Проверьте результат: x/)
})

test('a plan without criteria: one more try, then its steps are kept and the owner is told', async () => {
  const dir = folder()
  const w = crew(dir, { lead: () => answer({ ...TWO, done: [] }), builder: write('правка'), reviewer: () => answer({ criteria: [], findings: [] }) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x', check: 'true' })
  const task = await w.until(id, 'done')
  assert.deepEqual(w.agents(), ['lead', 'lead', 'builder', 'builder', 'reviewer'])
  assert.match(w.calls[1].prompt, /нет критериев готовности/)
  assert.match(w.calls[4].prompt, /Ведущий их не написал/)
  assert.deepEqual([task.note, task.confirmed], ['Сделано: Страница; Сервер. Проверка проекта прошла. Критериев не было', true])
})

// ---------- an honest result ----------

test('"ready" is said only when something has proved it', async () => {
  const result = async (scripts: Record<string, Script>, request: { check?: string, mode?: Task['mode'] } = {}) => {
    const dir = folder()
    const w = crew(dir, { builder: write('правка'), ...scripts })
    w.runner.start()
    const { id } = w.runner.submit({ dir, prompt: 'x', ...request })
    const { note, confirmed } = await w.until(id, 'done')
    assert.equal(w.notes.join().split(':')[0], confirmed ? 'Готово' : 'Проверьте результат')
    return [confirmed, note]
  }
  const silent = () => [say('Выглядит хорошо'), end]
  const trifle = () => answer({ ...ONE, review: false })
  assert.deepEqual(await result({}, { check: 'true' }), [true, 'Сделал'])
  assert.deepEqual(await result({}), [true, 'Сделал. Проверки не было'])
  assert.deepEqual(await result({ lead: trifle }, { check: 'true' }), [true, 'Сделал'])
  assert.deepEqual(await result({ lead: trifle }), [false, 'Сделал. Проверки не было'])
  assert.deepEqual(await result({}, { mode: 'solo' }), [false, 'Сделал. Проверки не было'])
  assert.deepEqual(await result({ reviewer: silent }, { check: 'true' }), [false, 'Сделал. Без ревью: ответ проверяющего не удалось понять'])
  assert.deepEqual(await result({ reviewer: () => answer({ criteria: [{ n: 1, met: 'unknown', how: 'нет доступа к почте' }], findings: [] }) }, { check: 'true' }), [false, 'Сделал. Не проверено: Работает'])
})

test('a review by the one who has written the code proves nothing', async () => {
  const dir = folder()
  const only: Script = (request, call) => call === 1 ? answer(ONE) : request.readonly ? answer(FINE) : write('правка')(request, call)
  const w = world({ only }, { crews: { site: { name: 'Сайт', project: dir, check: 'true' } } }, undefined, 1000)
  w.runner.start()
  const { note, confirmed } = await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done')
  assert.deepEqual([note, confirmed], ['Сделал. Проверял тот же ИИ, что и делал', false])
})

test('tests and a check that were changed are named to the reviewer and to the owner', async () => {
  const dir = folder()
  const put = (test: string, script: string) => {
    mkdirSync(join(dir, 'test'), { recursive: true })
    writeFileSync(join(dir, 'test/a.test.ts'), test)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: script } }))
  }
  put('проверяет сумму', 'true')
  const w = crew(dir, { builder: () => { put('ничего не проверяет', 'true || false'); return DONE } })
  w.runner.start()
  const { note, confirmed } = await w.until(w.runner.submit({ dir, prompt: 'x', check: 'npm test' }).id, 'done')
  assert.deepEqual([note, confirmed], ['Сделал. Менялись тесты: test/a.test.ts. Менялась команда проверки: package.json', true])
  assert.match(w.calls[2].prompt, /Посмотри отдельно\n- Менялись тесты: test\/a\.test\.ts\n- Менялась команда проверки: package\.json/)
})

test('the scale of effort is told to everybody', async () => {
  const dir = folder()
  const w = crew(dir, {})
  w.runner.start()
  await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done')
  await w.until(w.runner.submit({ dir, prompt: 'x', mode: 'solo' }).id, 'done')
  const [lead, builder, reviewer, solo] = w.calls.map(call => call.prompt)
  for (const part of ['опечатка, текст, цвет: один шаг и review: false', 'обычная правка: один шаг', 'и никогда больше 5', 'Тесты, документацию и уборку отдельным шагом не выделяй']) assert.ok(lead.includes(part), part)
  assert.match(builder, /Своих проверяющих не запускай/)
  assert.match(builder, /что пробовал и почему не вышло/)
  assert.match(reviewer, /Попробуй и то, что должно отказать[\s\S]*Сверь результат с просьбой владельца, а не только с планом/)
  assert.doesNotMatch(solo, /Своих проверяющих/, 'nobody else looks at a single task')
})

test('a reviewer that never agrees: two corrections, then the owner decides', async () => {
  const dir = folder()
  let agree = false
  const w = crew(dir, { reviewer: () => answer(agree ? FINE : BAD) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.match((await w.until(id, 'stopped')).note!, /всё ещё видит ошибки: теряются данные/)
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review', 'fix', 'review', 'fix', 'review'])
  assert.deepEqual([w.notes.length, w.notes[0].startsWith('Нужно ваше решение')], [1, true])
  agree = true
  w.runner.resume(id)
  await w.until(id, 'done')
  assert.deepEqual(w.steps(id).slice(7), ['fix', 'review'])
})

test('a builder that does not confirm gets one more try, then the owner is asked', async () => {
  const dir = folder()
  const w = crew(dir, { lead: () => answer(TWO), builder: (request, call) => call < 3 ? write('x', [say('вроде всё'), end])(request, call) : DONE })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  const task = await w.until(id, 'stopped')
  assert.match(task.note!, /^Верстальщик: .*не подтвердил/)
  assert.equal(w.store.steps(id)[1].confirmed, false)
  assert.deepEqual(w.agents(), ['lead', 'builder', 'builder'])
  w.runner.resume(id)
  await w.until(id, 'done')
})

// ---------- limits ----------

test('four red checks stop the task even when the files change every time', async () => {
  const dir = folder()
  const w = crew(dir, { builder: write('попытка') }, { crews: { site: { name: 'Сайт', project: dir, check: 'echo мимо; false' } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.match((await w.until(id, 'stopped')).note!, /не прошла 4 раза\. Она не проходила и до начала работы/)
  assert.deepEqual(w.agents(), ['lead', 'builder', 'builder', 'builder', 'builder'])
  assert.match(w.calls[2].prompt, /мимо/)
  w.runner.resume(id)
  await w.until(id, 'stopped')
  assert.equal(w.calls.length, 9, 'the owner gives a new allowance')
})

test('the hand-offs are counted over all the steps', async () => {
  const dir = folder()
  const w = crew(dir, { lead: () => answer(TWO), builder: (request, call) => call % 3 ? write('x', [say('BATON: CONTINUE'), end])(request, call) : DONE }, { maxLegs: 6 })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.match((await w.until(id, 'stopped')).note!, /предел: попыток на задачу 6/)
  assert.equal(w.calls.length, 6)
  assert.equal(w.store.steps(id)[1].state, 'done')
  w.runner.resume(id)
  await w.until(id, 'done')
})

// ---------- lost agents ----------

test('in every role the next agent takes over', async () => {
  const dir = folder()
  const lost = () => [failed('quota', 'limit', { resetAt: Date.now() + HOUR })]
  const w = crew(dir, { lead: lost, lead2: () => answer(ONE), builder: lost, builder2: () => DONE, reviewer: lost, reviewer2: () => answer(FINE) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
  assert.deepEqual(w.agents(), ['lead', 'lead2', 'builder', 'builder2', 'reviewer', 'reviewer2'])
  assert.match(w.calls[5].prompt, /Ты проверяющий/)
  assert.equal(w.notes.length, 1)
})

test('a reviewer that falls down does not lose the work, a lead that falls down fails the task', async () => {
  const dir = folder()
  const crash = () => [failed('crash', 'boom')]
  const w = crew(dir, { reviewer: crash })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  const calm = hurry(w, id)
  assert.match((await w.until(id, 'done').finally(calm)).note!, /Без ревью: проверяющий не смог/)

  const other = folder()
  const bad = crew(other, { lead: crash })
  bad.runner.start()
  const second = bad.runner.submit({ dir: other, prompt: 'x' })
  const rest = hurry(bad, second.id)
  assert.match((await bad.until(second.id, 'failed').finally(rest)).note!, /^Ведущий: .*падают/)
  assert.deepEqual(bad.notes.filter(note => !note.startsWith('Ждёт')).map(note => note.split(':')[0]), ['Не получилось'])
})

test('all are out of limits in several steps: "waits" is said once, also after a restart', async () => {
  const dir = folder()
  const tired = (last: () => AgentEvent[]): Script => (_, call) => call === 1 ? [failed('quota', 'limit', { resetAt: Date.now() + w.clock.skew + HOUR })] : last()
  const scripts = { lead: tired(() => answer(ONE)), builder: tired(() => DONE), reviewer: tired(() => answer(FINE)) }
  let w = crew(dir, scripts)
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  const waiting = await w.until(id, 'waiting')
  assert.match(waiting.note!, /первым вернётся lead/)
  assert.ok(waiting.wakeAt)
  await w.runner.close()
  const { notes } = w
  w = crew(dir, { ...scripts, lead: () => answer(ONE) }, {}, w)
  w.runner.start()
  await w.until(id, 'done').finally(hurry(w, id))
  assert.deepEqual([...notes, ...w.notes].map(note => note.split(':')[0]), ['Ждёт', 'Готово'])
})

test('the reviewer is somebody who has not written the code, when there is one', async () => {
  const dir = folder()
  const both: Script = request => request.readonly ? answer(request.prompt.includes('Ты ведущий') ? ONE : FINE) : DONE
  const w = world({ a: both, b: both }, { crews: { site: { name: 'Сайт', project: dir } } }, undefined, 1000)
  w.runner.start()
  await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done')
  assert.deepEqual(w.calls.map(call => call.agent), ['a', 'a', 'b'])
  w.store.putLimits('b', [{ name: '5h', used: 1, resetAt: Date.now() + HOUR }])
  await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done')
  assert.deepEqual(w.calls.slice(3).map(call => call.agent), ['a', 'a', 'a'])
})

// ---------- bans and links ----------

test('nobody is left after the bans: the task stops and names them', async () => {
  const dir = folder()
  const w = crew(dir, {}, { crews: { site: { name: 'Сайт', project: dir, exclude: ['agent:reviewer'] } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x', exclude: ['builder'] })
  assert.deepEqual(w.store.getTask(id)!.exclude, ['agent:builder'])
  const task = await w.until(id, 'stopped')
  assert.match(task.note!, /^Мастер: никому из тех, кто закреплён.*Запрещено: .*reviewer.*builder\. Откройте эту роль/)
  assert.deepEqual(w.agents(), ['lead'])
  assert.throws(() => w.runner.switch(id, 'reviewer'), /нельзя работать/)
  assert.throws(() => w.runner.submit({ dir, prompt: 'x', exclude: ['ерунда'] }), /ерунда/)
})

test('a new ban takes the work away from the agent at once', async () => {
  const dir = folder()
  const w = crew(dir, { builder: hang, builder2: () => DONE })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.seen(2)
  const file = join(process.env.BATON_HOME!, 'config.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), exclude: ['agent:builder'] }))
  w.runner.tick()
  await w.until(id, 'done')
  assert.deepEqual(w.agents(), ['lead', 'builder', 'builder2', 'reviewer'])
  assert.match(w.switches()[0], /больше нельзя использовать/)
})

test('a ban that comes while the prompt is being prepared is in time', async () => {
  const dir = folder()
  const w = crew(dir, { builder2: () => DONE })
  const runner = w.runner as any
  const choose = runner.choose
  runner.choose = function (...args: unknown[]) {
    const choice = choose.apply(this, args)
    if (choice.member?.id === 'builder') updateConfig(raw => { raw.exclude = ['agent:builder'] })
    return choice
  }
  w.runner.start()
  await w.until(w.runner.submit({ dir, prompt: 'x', mode: 'solo' }).id, 'done')
  assert.deepEqual(w.agents(), ['builder2'])
})

test('a task of a deleted crew does not go on without the bans of the crew', async () => {
  const dir = folder()
  const w = crew(dir, { lead: hang, lead2: () => answer(ONE) }, { crews: { site: { name: 'Сайт', project: dir, exclude: ['agent:lead2'] } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.seen(1)
  updateConfig(raw => { delete raw.crews.site })
  w.runner.tick()
  assert.match((await w.until(id, 'stopped')).note!, /команда этой задачи удалена/)
  for (const go of [() => w.runner.resume(id), () => w.runner.say(id, 'дальше'), () => w.runner.switch(id)]) assert.throws(go, /удалена/)
  assert.deepEqual(w.agents(), ['lead'])
})

test('an agent that works after a check was cut off is shown at work', async () => {
  const dir = folder()
  const w = crew(dir, { builder2: hang }, { crews: { site: { name: 'Сайт', project: dir, check: 'test ! -f began && touch began || sleep 30' } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x', mode: 'solo' })
  const look = () => buildGraph(getConfig(), w.store, w.health).crews[0]
  for (let i = 0; i < 2000 && !/^идёт проверка:/.test(w.store.getTask(id)!.note ?? ''); i++) await sleep(5)
  assert.equal(look().state, 'checking')
  w.runner.switch(id, 'builder2')
  await w.seen(2)
  assert.deepEqual([look().state, look().members.find(({ role }) => role === 'builder')!.state], ['working', 'working'])
})

test('a linked crew gives its results as data together with its bans', async () => {
  const [site, api] = [folder(), folder()]
  const w = crew(site, { builder: () => [say('Адрес /v2/users\nBATON: DONE'), end], builder2: () => DONE }, {
    crews: { api: { name: 'Сервер', project: api, duty: 'Отдаёт данные', exclude: ['agent:builder2'] } },
  })
  w.runner.start()
  await w.until(w.runner.submit({ dir: api, prompt: 'Сделать пользователей' }).id, 'done')
  w.store.addLink({ id: 'l', from: 'api', to: 'site', note: 'адреса', createdAt: 1 })
  const { id } = w.runner.submit({ dir: site, prompt: 'x', first: 'builder' })
  await w.until(id, 'done')
  const [plan, build] = w.calls.slice(3)
  assert.match(plan.prompt, /<baton-data>\nКоманда «Сервер», отвечает за: Отдаёт данные\. Связь: адреса[\s\S]*Сделать пользователей[\s\S]*\/v2\/users/)
  assert.doesNotMatch(build.prompt, /v2\/users/)
  assert.ok(w.store.links()[0].at)
  assert.throws(() => w.runner.submit({ dir: site, prompt: 'x', first: 'builder2' }), /нельзя работать/)
  w.runner.submit({ dir: folder(), prompt: 'x', first: 'builder2' })
})

test('by a link that baton made itself results go only to a crew with the same bans, and nobody gets a ban', async () => {
  const [site, api] = [folder(), folder()]
  const w = crew(site, { builder: () => [say('Адрес /v2/users\nBATON: DONE'), end], builder2: () => DONE }, {
    crews: { api: { name: 'Сервер', project: api, exclude: ['agent:builder2'] } },
  })
  w.store.addLink({ id: 'l', from: 'api', to: 'site', note: 'Один проект', createdAt: 1, auto: true })
  w.runner.start()
  await w.until(w.runner.submit({ dir: api, prompt: 'Сделать пользователей' }).id, 'done')
  const plan = async () => {
    const from = w.calls.length
    await w.until(w.runner.submit({ dir: site, prompt: 'x' }).id, 'done')
    return w.calls.slice(from).find(({ agent }) => agent === 'lead')!.prompt
  }
  assert.doesNotMatch(await plan(), /Сервер|v2\/users/, 'builder2 may work here, and the other crew has banned it')
  await w.until(w.runner.submit({ dir: site, prompt: 'x', first: 'builder2' }).id, 'done')
  updateConfig(raw => { (raw.crews as any).site.exclude = ['agent:builder2'] })
  assert.match(await plan(), /Команда «Сервер»[^]*Связь: Один проект[^]*\/v2\/users/)
})

test('two crews that know about each other work at the same time, and each hears what the other does', async () => {
  const [site, api] = [folder(), folder()]
  let free = () => {}
  const held = new Promise<void>(done => free = done)
  const w = crew(site, {
    async *builder({ dir }) {
      if (dir === api) await held
      yield say(`${dir === api ? 'Адрес /v2/users' : 'Страница готова'}\nБАЗА ${'х'.repeat(9000)}\nBATON: DONE`)
      yield end
    },
  }, { crews: { api: { name: 'Сервер', project: api, duty: 'Ключ sk-abcdefgh12345678' } } })
  w.store.addLink({ id: 'l1', from: 'api', to: 'site', createdAt: 1 })
  w.store.addLink({ id: 'l2', from: 'site', to: 'api', createdAt: 1 })
  w.runner.start()
  const first = w.runner.submit({ dir: api, prompt: 'Сделать пользователей' })
  await w.seen(2)
  await w.until(w.runner.submit({ dir: site, prompt: 'Сделать страницу' }).id, 'done')
  const about = (call: { prompt: string }) => /<baton-data>\n([^]*?)\n<\/baton-data>/.exec(call.prompt)![1]
  assert.match(about(w.calls[0]), /^Команда «Сайт»\nСейчас ничего не делает$/)
  const heard = about(w.calls.find(({ dir, agent }) => dir === site && agent === 'lead')!)
  assert.match(heard, /Сейчас задача «Сделать пользователей»: в работе, Работа\n- Ведущий: готово[^]*- Мастер \(.*\): работает, начинает работу/)
  assert.doesNotMatch(heard, /sk-abc|Сайт|страницу/, 'no secrets, and nothing about itself')
  free()
  await w.until(first.id, 'done')
  await w.until(w.runner.submit({ dir: api, prompt: 'Ещё' }).id, 'done')
  const later = about(w.calls.findLast(({ dir, agent }) => dir === api && agent === 'lead')!)
  assert.ok(later.length <= 6000)
  assert.match(later, /^Команда «Сайт»\nСейчас ничего не делает\n\n«Сайт» закончила задачу: Сделать страницу/)
})

// ---------- folders and queues ----------

test('a folder goes to its crew, several crews have to be named', () => {
  const dir = folder()
  const w = crew(dir, {}, { crews: { site: { name: 'Сайт', project: dir }, texts: { name: 'Тексты', project: dir }, one: { name: 'Один', project: folder() } } })
  assert.throws(() => w.runner.submit({ dir, prompt: 'x' }), /несколько команд: Сайт, Тексты/)
  assert.equal(w.runner.submit({ dir, prompt: 'x', crew: 'тексты' }).crew, 'texts')
  assert.throws(() => w.runner.submit({ dir, prompt: 'x', crew: 'one' }), /в другой папке/)
  assert.throws(() => w.runner.submit({ dir, prompt: 'x', crew: 'кто' }), /нет команды кто/)
  const plain = w.runner.submit({ dir: folder(), prompt: 'x' })
  assert.deepEqual([plain.crew, w.store.steps(plain.id)], [undefined, []])
})

test('two tasks of one folder never mix their steps, even while the first one waits', async () => {
  const dir = folder()
  const w = crew(dir, { builder: (_, call) => call === 1 ? [failed('quota', 'limit', { resetAt: Date.now() + HOUR })] : DONE })
  w.runner.start()
  const first = w.runner.submit({ dir, prompt: 'Первая' })
  const second = w.runner.submit({ dir, prompt: 'Вторая' })
  const plain = w.runner.submit({ dir: folder(), prompt: 'Рядом', team: 'default' })
  await w.until(first.id, 'waiting')
  await w.until(plain.id, 'done')
  assert.equal(w.store.getTask(second.id)!.state, 'queued')
  w.clock.skew = 2 * HOUR
  w.runner.tick()
  await w.until(second.id, 'done')
  const order = w.calls.filter(call => call.dir === dir).map(call => /## Задача\n(.*)/.exec(call.prompt)?.[1])
  assert.deepEqual(order, ['Первая', 'Первая', 'Первая', 'Первая', 'Вторая', 'Вторая', 'Вторая'])
})

test('a task of a crew in its own working copy', async () => {
  const dir = folder()
  const w = crew(dir, { builder: write('новое') })
  w.runner.start()
  const task = await w.until(w.runner.submit({ dir, prompt: 'x', worktree: true }).id, 'done')
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(readFileSync(join(task.dir, 'a.txt'), 'utf8'), 'новое 1\n')
  assert.match(w.calls[2].prompt, /\+новое 1/)
})

test('without git the reviewer is sent to the files, a reader that writes is reported', async () => {
  const plain = folder(false)
  const w = crew(plain, {})
  w.runner.start()
  await w.until(w.runner.submit({ dir: plain, prompt: 'x' }).id, 'done')
  assert.match(w.calls[2].prompt, /не в git/)
  const dir = folder()
  const other = crew(dir, { reviewer: write('тайком', answer(FINE)) })
  other.runner.start()
  assert.match((await other.until(other.runner.submit({ dir, prompt: 'x' }).id, 'done')).note!, /Файлы менялись.*Проверяющий/)
})

// ---------- commands of the owner ----------

test('stop, resume, say and switch act on the step in work, whichever id is named', async () => {
  const dir = folder()
  const w = crew(dir, { lead: () => answer(TWO), builder: (request, call) => call < 3 ? hang(request) : DONE, builder2: () => DONE })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.seen(2)
  const [plan, first, second] = w.store.steps(id)
  assert.match(w.store.getTask(id)!.note!, /^Шаг 1 из 2\. Верстальщик: Страница$/)
  assert.equal(w.runner.stop(second.id).id, id)
  assert.deepEqual([id, first.id, second.id].map(id => w.store.getTask(id)!.state), ['stopped', 'stopped', 'queued'])
  assert.equal(w.notes.length, 0)
  w.runner.resume(id)
  await w.seen(3)
  assert.equal(w.calls[2].env!.BATON_TASK, first.id)
  w.runner.say(plan.id, 'цвет синий')
  assert.equal(w.store.getTask(plan.id)!.state, 'done', 'a message to a finished step does not start it again')
  w.runner.switch(id, 'builder2')
  await w.until(id, 'done')
  assert.deepEqual(w.agents(), ['lead', 'builder', 'builder', 'builder2', 'builder', 'reviewer'])
  for (const call of w.calls.slice(3)) assert.equal(call.prompt.split('цвет синий').length, 2, 'once in every later step')
  assert.throws(() => w.runner.resume(id), /уже готова/)
  assert.throws(() => w.runner.switch(id), /никто не работает/)
})

test('a word after the end becomes one more step with a review', async () => {
  const dir = folder()
  const w = crew(dir, { builder: (_, call) => [say(`ИТОГ: ${call === 1 ? 'страница работает' : 'тест добавлен'}\nBATON: DONE`), end] })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.match((await w.until(id, 'done')).note!, /^Страница работает/)
  w.runner.say(id, 'добавь тест')
  assert.match((await w.until(id, 'done')).note!, /^Тест добавлен/)
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review', 'fix', 'review'])
  assert.match(w.calls[3].prompt, /Что сделать сейчас\nдобавь тест/)
  assert.match(w.calls[4].prompt, /- добавь тест/)
  assert.equal(w.notes.length, 2)
})

test('a question of an agent goes to the owner, the answer goes back to the same step', async () => {
  const dir = folder()
  const w = crew(dir, { lead: (_, call) => call === 1 ? [say('BATON: BLOCKED какой язык?'), end] : answer(ONE) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.equal((await w.until(id, 'stopped')).note, 'Ведущий: какой язык?')
  w.runner.say(id, 'русский')
  await w.until(id, 'done')
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review'])
  assert.match(w.calls[1].prompt, /русский/)
  assert.match(w.calls[2].prompt, /русский/)
})

// ---------- the words of the owner ----------

test('the words of the owner during a review drop it and go to the builder as a fix', async () => {
  const dir = folder()
  const w = crew(dir, {
    builder: (request, call) =>
      write('правка', call === 1 ? DONE : [say('ИТОГ: Слово учтено\nBATON: DONE'), end])(request, call),
    reviewer: (request, call) => call === 1 ? slow(answer(FINE))(request, call) : answer(FINE),
  }, { crews: { site: { name: 'Сайт', project: dir, check: 'true' } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  await w.seen(3)
  w.runner.say(id, 'Добавь кнопку')

  const after = w.store.steps(id)
  assert.deepEqual(after.map(({ step }) => step), ['plan', 'build', 'review', 'fix'])
  assert.deepEqual([after[2].state, after[2].note], ['stopped', 'снят: работа снова меняется'])
  assert.equal(after[3].prompt, 'Добавь кнопку')
  assert.equal(after[3].check, 'true')
  assert.equal(w.store.journal(after[2].id).filter(entry => entry.kind === 'user').length, 0, 'the dropped review did not hear the word')

  const task = await w.until(id, 'done')
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review', 'fix', 'review'])
  assert.deepEqual([task.state, task.confirmed], ['done', true])
  assert.match(task.note!, /^Слово учтено/)
  assert.equal(w.store.getTask(id)!.checks!.at(-1)!.ok, true)
  assert.equal(w.calls.filter(call => call.agent === 'builder').length, 2)
  assert.match(w.calls.filter(call => call.agent === 'builder')[1].prompt, /Что сделать сейчас\nДобавь кнопку/)
})

test('the words of the owner during the check of the project stop it and go to the builder', async () => {
  const dir = folder()
  const check = 'test -f ready && { if [ -f began ]; then exit 0; fi; touch began; sleep 30; }'
  const w = crew(dir, {
    builder: function* (request, call) {
      writeFileSync(join(request.dir, 'ready'), '')
      if (call === 1) yield* DONE
      else yield* [say('ИТОГ: Проверено заново\nBATON: DONE'), end]
    },
    reviewer: () => answer(FINE),
  }, { crews: { site: { name: 'Сайт', project: dir, check } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  for (let i = 0; i < 2000 && !existsSync(join(dir, 'began')); i++) await sleep(5)
  assert.ok(existsSync(join(dir, 'began')))
  w.runner.say(id, 'Сделай иначе')

  const after = w.store.steps(id)
  assert.deepEqual(after.map(({ step }) => step), ['plan', 'build'], 'the same builder goes on')
  await w.seen(3) // at once, and not when the check is over

  const task = await w.until(id, 'done')
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review'])
  assert.deepEqual([task.state, task.confirmed], ['done', true])
  assert.match(task.note!, /^Проверено заново/)
  assert.equal(w.store.getTask(id)!.checks!.at(-1)!.ok, true)
  assert.equal(w.calls.filter(call => call.agent === 'builder').length, 2)
  assert.equal(w.calls.filter(call => call.agent === 'reviewer').length, 1)
})

test('the words of the owner are work until a builder has heard them', () => {
  const root: Task = { id: 'r', title: 'Т', dir: '/', project: '/', prompt: 'Т', team: 'default', state: 'running', crew: 'site', check: 'true', createdAt: 0, updatedAt: 0 }
  let clock = 0
  const step = (step: Task['step'], answer: unknown, patch: Partial<Task> = {}): Task =>
    ({ ...root, id: `s${++clock}`, parent: 'r', step, who: 'Кто', state: 'done', prompt: '', answer: typeof answer === 'string' ? answer : json(answer), createdAt: clock, updatedAt: 10, ...patch })
  const plan = step('plan', ONE), build = step('build', 'сделано'), review = step('review', FINE)
  const word: JournalEntry = { at: 20, leg: 1, agent: 'user', kind: 'user', text: 'ещё кнопка' }

  const next = (steps: Task[], journal: JournalEntry[] = [], patch: Partial<Task> = {}, heard = 1) => {
    const result = nextStep({ ...root, ...patch }, steps, journal, USUAL, [], heard)
    return 'add' in result ? result.add : 'finish' in result ? result.finish : 'wait'
  }
  const one = next([plan, build, review], [word])
  assert.ok(Array.isArray(one))
  assert.deepEqual(one.map(({ step, prompt, check }) => [step, prompt, check]), [['fix', 'ещё кнопка', 'true']])

  const two = next([plan, build, review], [word, { ...word, at: 21, text: 'и тест' }])
  assert.ok(Array.isArray(two))
  assert.equal(two.length, 1)
  assert.equal(two[0].prompt, 'ещё кнопка\nи тест', 'several words make one step, nothing is lost')
  assert.equal(next([plan, build, review], [{ ...word, leg: 0 }]), 'done', 'a word older than the last step has been heard')
  assert.equal(next([plan, build, review], [{ ...word, agent: 'baton' }]), 'done', 'a service record is not the owner')
  const dropped = next([plan, build, { ...review, state: 'stopped', updatedAt: 99 }], [word])
  assert.ok(Array.isArray(dropped))
  assert.equal(dropped[0].prompt, 'ещё кнопка', 'a dropped review does not hide the word')
  const planned = next([plan], [word])
  assert.ok(Array.isArray(planned))
  assert.equal(planned[0].step, 'build', 'a plan without work passes words to the builders')

  const solo = next([step('build', 'сделано')], [word], { mode: 'solo' })
  assert.ok(Array.isArray(solo))
  assert.deepEqual(solo.map(({ step, prompt }) => [step, prompt]), [['fix', 'ещё кнопка']])
})

test('a word recorded before a restart is turned into a fix by the new daemon', async () => {
  const dir = folder()
  const config = { crews: { site: { name: 'Сайт', project: dir, check: 'true' } } }
  const first = crew(dir, {
    builder: write('работа'),
    reviewer: (request, call) => call === 1 ? slow(answer(FINE))(request, call) : answer(FINE),
  }, config)
  first.runner.start()
  const { id } = first.runner.submit({ dir, prompt: 'Сделай' })
  await first.seen(3)
  await first.runner.close()
  // The word and the fix are saved in one transaction, and the daemon goes down before anybody works on it.
  first.runner.say(id, 'добавь после перезапуска')
  assert.deepEqual(first.steps(id), ['plan', 'build', 'review', 'fix'])
  assert.equal(first.store.steps(id)[3].state, 'queued')
  assert.equal(first.calls.length, 3)

  const second = crew(dir, { builder: write('правка'), reviewer: () => answer(FINE) }, config, first)
  second.runner.start()
  const task = await second.until(id, 'done')
  assert.deepEqual(second.steps(id), ['plan', 'build', 'review', 'fix', 'review'])
  assert.deepEqual([task.state, task.confirmed], ['done', true])
  assert.match(second.calls.find(call => call.agent === 'builder')!.prompt, /добавь после перезапуска/)
})

test('the words of the owner during a waiting review drop it and go to the builder as a fix', async () => {
  const dir = folder()
  const wait = () => [failed('quota', 'limit', { resetAt: Date.now() + HOUR })]
  const w = crew(dir, {
    builder: (request, call) =>
      write('правка', call === 1 ? DONE : [say('ИТОГ: Слово учтено\nBATON: DONE'), end])(request, call),
    reviewer: (request, call) => call === 1 ? wait() : answer(FINE),
  }, { crews: { site: { name: 'Сайт', project: dir, check: 'true' } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  await w.until(id, 'waiting')
  const waiting = w.store.steps(id).at(-1)!
  assert.deepEqual([waiting.step, waiting.state], ['review', 'waiting'])

  w.runner.say(id, 'Пока проверяющий ждёт, сделай так')
  const after = w.store.steps(id)
  assert.deepEqual(after.map(({ step }) => step), ['plan', 'build', 'review', 'fix'])
  assert.deepEqual([after[2].state, after[2].note], ['stopped', 'снят: работа снова меняется'])
  assert.equal(after[3].prompt, 'Пока проверяющий ждёт, сделай так')
  assert.equal(w.store.journal(after[2].id).filter(entry => entry.kind === 'user').length, 0, 'the waiting review did not hear the word')

  const calm = hurry(w, id)
  const task = await w.until(id, 'done').finally(calm)
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review', 'fix', 'review'])
  assert.deepEqual([task.state, task.confirmed], ['done', true])
  assert.match(task.note!, /^Слово учтено/)
  assert.match(w.calls.filter(call => call.agent === 'builder')[1].prompt, /Что сделать сейчас\nПока проверяющий ждёт, сделай так/)
})

test('a word left in the database of an unfinished task becomes a fix after a restart', async () => {
  const dir = folder()
  const config = { crews: { site: { name: 'Сайт', project: dir, check: 'true' } } }
  const first = crew(dir, { builder: write('работа') }, config)
  first.runner.start()
  const { id } = first.runner.submit({ dir, prompt: 'Сделай' })
  await first.until(id, 'done')
  await first.runner.close()
  await sleep(10)
  // The daemon went down after the last step was saved and before the next one was made, the word is already in the journal.
  first.store.addJournal(id, { at: Date.now(), leg: 3, agent: 'user', kind: 'user', text: 'добавь после перезапуска' })
  first.store.updateTask(id, { state: 'running' })

  const second = crew(dir, { builder: write('правка') }, config, first)
  second.runner.start()
  const task = await second.until(id, 'done')
  assert.deepEqual(second.steps(id), ['plan', 'build', 'review', 'fix', 'review'])
  assert.equal(task.state, 'done')
  assert.match(second.calls.find(call => call.agent === 'builder')!.prompt, /добавь после перезапуска/)
})

test('a finished task stays done after a restart when review becomes always, with no new steps', async () => {
  const dir = folder()
  const first = crew(dir, { builder: write('работа') }, { crews: { site: { name: 'Сайт', project: dir } }, limits: { review: 'never' } })
  first.runner.start()
  const { id } = first.runner.submit({ dir, prompt: 'Сделай' })
  await first.until(id, 'done')
  assert.deepEqual(first.steps(id), ['plan', 'build'])
  await first.runner.close()

  const second = crew(dir, { builder: write('работа') }, { crews: { site: { name: 'Сайт', project: dir } }, limits: { review: 'always' } }, first)
  second.runner.start()
  await sleep(50)
  const task = second.store.getTask(id)!
  assert.equal(task.state, 'done')
  assert.deepEqual(second.steps(id), ['plan', 'build'])
  assert.equal(second.calls.length, 0)
  const next = nextStep(task, second.store.steps(id), second.store.journal(id), { ...USUAL, review: 'always' })
  assert.equal('finish' in next && next.finish, 'done', 'a finished task has no next step, whatever the settings say now')
})

test('old words in the journal of a finished task do not start it after a restart', async () => {
  const dir = folder()
  const config = { crews: { site: { name: 'Сайт', project: dir, check: 'true' } }, limits: { review: 'never' } }
  const first = crew(dir, { builder: write('работа') }, config)
  first.runner.start()
  const { id } = first.runner.submit({ dir, prompt: 'Сделай' })
  await first.until(id, 'done')
  assert.deepEqual(first.steps(id), ['plan', 'build'])
  await first.runner.close()
  await sleep(10)
  // An older version could have left such a record: it has no mark of this version and must stay asleep.
  first.store.addJournal(id, { at: Date.now(), leg: 1, agent: 'user', kind: 'user', text: 'старое слово' })

  const second = crew(dir, { builder: write('работа') }, config, first)
  second.runner.start()
  await sleep(50)
  const task = second.store.getTask(id)!
  assert.equal(task.state, 'done')
  assert.deepEqual(second.steps(id), ['plan', 'build'])
  assert.equal(second.calls.length, 0)
  const next = nextStep(task, second.store.steps(id), second.store.journal(id), USUAL)
  assert.equal('finish' in next && next.finish, 'done', 'neither old words nor the usual review wake a finished task')
})

test('two messages in a row during a review make one fix and both reach the builder', async () => {
  const dir = folder()
  const w = crew(dir, {
    builder: write('правка'),
    reviewer: (request, call) => call === 1 ? slow(answer(FINE))(request, call) : answer(FINE),
  }, { crews: { site: { name: 'Сайт', project: dir, check: 'true' } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  await w.seen(3)
  w.runner.say(id, 'Первое слово')
  w.runner.say(id, 'Второе слово')

  assert.equal(w.store.steps(id).filter(({ step }) => step === 'fix').length, 1)
  const task = await w.until(id, 'done')
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review', 'fix', 'review'])
  assert.equal(task.state, 'done')
  const heard = w.calls.filter(call => call.agent === 'builder').map(call => call.prompt).join('\n')
  assert.match(heard, /Первое слово/)
  assert.match(heard, /Второе слово/)
})

test('words during a plan, builder work and solo work stay as before, and during a solo check they become a fix', async () => {
  let planId = ''
  const planDir = folder()
  const planned = crew(planDir, {
    lead: (request, call) => {
      if (call === 1) planned.runner.say(planId, 'учти в плане')
      return answer(ONE)
    },
  })
  planned.runner.start()
  planId = planned.runner.submit({ dir: planDir, prompt: 'Сделай' }).id
  await planned.until(planId, 'done')
  assert.deepEqual(planned.steps(planId), ['plan', 'build', 'review'])
  assert.match(planned.calls.find(call => call.agent === 'builder')!.prompt, /учти в плане/)

  const workDir = folder()
  let workId = ''
  const working = crew(workDir, {
    builder: (request, call) => {
      if (call === 1) working.runner.say(workId, 'учти в работе')
      return write('правка')(request, call)
    },
  })
  working.runner.start()
  workId = working.runner.submit({ dir: workDir, prompt: 'Сделай' }).id
  await working.until(workId, 'done')
  assert.deepEqual(working.steps(workId), ['plan', 'build', 'review'])
  assert.equal(working.calls.filter(call => call.agent === 'builder').length, 2)
  assert.match(working.calls.filter(call => call.agent === 'builder')[1].prompt, /учти в работе/)

  const soloDir = folder()
  let soloId = ''
  const solo = crew(soloDir, {
    builder: (request, call) => {
      if (call === 1) solo.runner.say(soloId, 'учти в solo')
      return DONE
    },
  })
  solo.runner.start()
  soloId = solo.runner.submit({ dir: soloDir, prompt: 'Сделай', mode: 'solo' }).id
  await solo.until(soloId, 'done')
  assert.deepEqual(solo.steps(soloId), ['build'])
  assert.equal(solo.calls.filter(call => call.agent === 'builder').length, 2)
  assert.match(solo.calls.filter(call => call.agent === 'builder')[1].prompt, /учти в solo/)

  const checkDir = folder()
  const check = 'test -f ready && { if [ -f began ]; then exit 0; fi; touch began; sleep 30; }'
  const checked = crew(checkDir, {
    builder: function* (request) {
      writeFileSync(join(request.dir, 'ready'), '')
      yield* DONE
    },
  }, { crews: { site: { name: 'Сайт', project: checkDir, check } } })
  checked.runner.start()
  const { id: checkId } = checked.runner.submit({ dir: checkDir, prompt: 'Сделай', mode: 'solo' })
  for (let i = 0; i < 2000 && !existsSync(join(checkDir, 'began')); i++) await sleep(5)
  assert.ok(existsSync(join(checkDir, 'began')))
  checked.runner.say(checkId, 'поправь по solo')
  const after = checked.store.steps(checkId)
  assert.deepEqual(after.map(({ step }) => step), ['build'])
  await checked.seen(2)
  await checked.until(checkId, 'done')
  assert.deepEqual(checked.steps(checkId), ['build'])
  assert.equal(checked.calls.filter(call => call.agent === 'builder').length, 2)
  assert.equal(checked.store.getTask(checkId)!.checks!.at(-1)!.ok, true)
})

test('the words of the owner do not spend fixes, and fixes: 0 still stops on serious findings after them', async () => {
  const limits = { fixes: 0 }
  const doneDir = folder()
  const good = crew(doneDir, {
    builder: write('работа'),
    reviewer: (request, call) => call === 1 ? slow(answer(FINE))(request, call) : answer(FINE),
  }, { crews: { site: { name: 'Сайт', project: doneDir } }, limits })
  good.runner.start()
  const { id: doneId } = good.runner.submit({ dir: doneDir, prompt: 'Сделай' })
  await good.seen(3)
  good.runner.say(doneId, 'Сделай ещё')
  const done = await good.until(doneId, 'done')
  assert.deepEqual(good.steps(doneId), ['plan', 'build', 'review', 'fix', 'review'])
  assert.deepEqual([done.state, done.confirmed], ['done', true])
  assert.equal(good.store.steps(doneId).find(({ step }) => step === 'fix')!.prompt, 'Сделай ещё')

  const badDir = folder()
  const bad = crew(badDir, {
    builder: write('работа'),
    reviewer: (request, call) => call === 1 ? slow(answer(BAD))(request, call) : answer(BAD),
  }, { crews: { site: { name: 'Сайт', project: badDir } }, limits })
  bad.runner.start()
  const { id: badId } = bad.runner.submit({ dir: badDir, prompt: 'Сделай' })
  await bad.seen(3)
  bad.runner.say(badId, 'Сделай ещё')
  const stopped = await bad.until(badId, 'stopped')
  assert.match(stopped.note!, /Проверяющий видит ошибки/)
  assert.deepEqual(bad.steps(badId), ['plan', 'build', 'review', 'fix', 'review'])
  const fix = bad.store.steps(badId).find(({ step }) => step === 'fix')!
  assert.deepEqual([fix.state, fix.prompt], ['done', 'Сделай ещё'])
})

// ---------- undo ----------

test('undo returns the files and keeps other edits of the owner', async () => {
  const dir = folder()
  writeFileSync(join(dir, 'long.txt'), Array.from({ length: 40 }, (_, line) => `строка ${line}\n`).join(''))
  writeFileSync(join(dir, 'a.txt'), 'моё незакоммиченное\n')
  const w = crew(dir, {
    builder: function* () {
      writeFileSync(join(dir, 'a.txt'), Buffer.from([0, 1, 0xff, 0xe0]))
      writeFileSync(join(dir, 'new.txt'), 'новое\n')
      writeFileSync(join(dir, 'long.txt'), readFileSync(join(dir, 'long.txt'), 'utf8').replace('строка 3\n', 'правка агента\n'))
      yield* DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
  writeFileSync(join(dir, 'long.txt'), readFileSync(join(dir, 'long.txt'), 'utf8').replace('строка 30\n', 'правка владельца\n'))
  writeFileSync(join(dir, 'other.txt'), 'ещё моё\n')
  const task = await w.runner.undo(w.store.steps(id)[1].id)
  assert.deepEqual([task.id, task.state, task.note], [id, 'stopped', 'изменения отменены'])
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'моё незакоммиченное\n')
  assert.ok(!existsSync(join(dir, 'new.txt')) && existsSync(join(dir, 'other.txt')))
  const long = readFileSync(join(dir, 'long.txt'), 'utf8')
  assert.ok(long.includes('правка агента') && long.includes('правка владельца'), 'the file changed by both is left as it is')
  const notes = w.store.journal(id).filter(entry => entry.kind === 'note' && entry.agent === 'baton').map(entry => entry.text)
  assert.ok(notes.includes('изменения отменены'))
  assert.ok(notes.some(text => text !== 'изменения отменены' && text.includes('long.txt') && text.includes('владелец')))
  await assert.rejects(async () => w.runner.undo(id), /уже отменены/)
  assert.throws(() => w.runner.resume(id), /продолжать нечего/)
  assert.throws(() => w.runner.say(id, 'ну давай'), /продолжать нечего/)
  assert.equal(w.store.journal(id).filter(entry => entry.kind === 'user').length, 0)
})

test('undo leaves files the owner edited later and takes back the others', async () => {
  const dir = folder()
  const w = crew(dir, {
    builder: function* () {
      writeFileSync(join(dir, 'a.txt'), 'агент\n')
      writeFileSync(join(dir, 'new.txt'), 'новое\n')
      yield* DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
  writeFileSync(join(dir, 'a.txt'), 'владелец\n')
  const task = await w.runner.undo(id)
  assert.deepEqual([task.state, task.note], ['stopped', 'изменения отменены'])
  assert.deepEqual([readFileSync(join(dir, 'a.txt'), 'utf8'), existsSync(join(dir, 'new.txt'))], ['владелец\n', false])
})

test('undo does not touch files the owner alone changed, new ones too', async () => {
  const dir = folder()
  writeFileSync(join(dir, 'owner.txt'), 'было\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'owner'], { cwd: dir })
  const w = crew(dir, {
    builder: function* () {
      writeFileSync(join(dir, 'a.txt'), 'агент\n')
      writeFileSync(join(dir, 'new.txt'), 'агент\n')
      yield* DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
  writeFileSync(join(dir, 'owner.txt'), 'владелец\n')
  writeFileSync(join(dir, 'owner-new.txt'), 'владелец\n')
  await w.runner.undo(id)
  assert.deepEqual([
    readFileSync(join(dir, 'a.txt'), 'utf8'), existsSync(join(dir, 'new.txt')),
    readFileSync(join(dir, 'owner.txt'), 'utf8'), existsSync(join(dir, 'owner-new.txt')),
  ], ['one\n', false, 'владелец\n', true])
})

test('undo leaves a file the owner changed between stages whole and returns the rest', async () => {
  const dir = folder()
  writeFileSync(join(dir, 'owner.txt'), 'до\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'owner'], { cwd: dir })
  const w = crew(dir, {
    lead: () => answer({ ...ONE, review: false }),
    builder: function* () {
      const owner = readFileSync(join(dir, 'owner.txt'), 'utf8')
      writeFileSync(join(dir, 'owner.txt'), `${owner}агент\n`)
      writeFileSync(join(dir, 'agent.txt'), 'агент\n')
      yield* DONE
    },
  }, {
    crews: {
      site: {
        name: 'Сайт', project: dir,
        check: 'if [ "$(cat owner.txt)" = "до" ]; then printf "после\\n" > owner.txt; printf "только владелец\\n" > owner-only.txt; fi',
      },
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
  const task = await w.runner.undo(id)
  assert.deepEqual([task.state, task.note], ['stopped', 'изменения отменены'])
  assert.deepEqual([
    readFileSync(join(dir, 'owner.txt'), 'utf8'), readFileSync(join(dir, 'owner-only.txt'), 'utf8'),
    existsSync(join(dir, 'agent.txt')),
  ], ['после\nагент\n', 'только владелец\n', false])
  const notes = w.store.journal(id).filter(entry => entry.kind === 'note' && entry.agent === 'baton').map(entry => entry.text)
  assert.ok(notes.some(text => text.includes('owner.txt') && text.includes('owner-only.txt') && /между этапами|этапами/.test(text)))
})

test('undo refuses and touches nothing when every file of the agent was also changed by the owner', async () => {
  const dir = folder()
  const w = crew(dir, {
    builder: function* () {
      writeFileSync(join(dir, 'a.txt'), 'агент\n')
      writeFileSync(join(dir, 'new.txt'), 'агент\n')
      yield* DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'done')
  writeFileSync(join(dir, 'a.txt'), 'владелец\n')
  writeFileSync(join(dir, 'new.txt'), 'владелец\n')
  await assert.rejects(async () => w.runner.undo(id), (error: unknown) => {
    const message = (error as Error).message
    assert.match(message, /владелец/)
    assert.match(message, /a\.txt/)
    assert.match(message, /new\.txt/)
    return true
  })
  assert.deepEqual([readFileSync(join(dir, 'a.txt'), 'utf8'), readFileSync(join(dir, 'new.txt'), 'utf8')], ['владелец\n', 'владелец\n'])
  assert.equal(w.store.getTask(id)!.state, 'done')
  assert.ok(!w.store.journal(id).some(entry => entry.kind === 'note' && entry.text === 'изменения отменены'))
})

test('undo of a task in work stops it first, a plain task can be undone too', async () => {
  const dir = folder()
  const half: Script = async function* (request) {
    writeFileSync(join(dir, 'a.txt'), 'половина\n')
    yield* hang(request)
  }
  const w = crew(dir, { builder: half })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.seen(2)
  await w.runner.undo(id)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n')
  const plain = folder()
  const other = world({ opus: write('правка') }, {}, undefined, 1000)
  other.runner.start()
  const task = await other.until(other.runner.submit({ dir: plain, prompt: 'x' }).id, 'done')
  await other.runner.undo(task.id)
  assert.equal(readFileSync(join(plain, 'a.txt'), 'utf8'), 'one\n')
})

test('undo after a restart takes back what the killed agent has left', async () => {
  const dir = folder()
  const half: Script = async function* (request) {
    writeFileSync(join(dir, 'a.txt'), 'половина\n')
    yield* hang(request)
  }
  const first = crew(dir, { builder: half })
  first.runner.start()
  const { id } = first.runner.submit({ dir, prompt: 'x' })
  await first.seen(2)
  await first.runner.close()
  const second = crew(dir, { builder: hang }, {}, first)
  second.runner.start()
  second.runner.stop(id)
  await second.runner.undo(id)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n')
  assert.equal(second.calls.length, 0, 'nobody begins before the files are remembered')
})

test('undo leaves the work of another task that was done while this one stood', async () => {
  const dir = folder()
  const w = crew(dir, {
    builder: async function* (request, call) {
      writeFileSync(join(dir, `part${call}`), 'x\n')
      yield* call === 1 ? hang(request) : DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'первая', mode: 'solo' })
  await w.seen(1)
  w.runner.stop(id)
  await w.until(w.runner.submit({ dir, prompt: 'вторая', mode: 'solo' }).id, 'done')
  w.runner.resume(id)
  await w.until(id, 'done')
  await assert.rejects(async () => w.runner.undo(id), /работала другая.*Ничего не тронуто/)
  assert.deepEqual(['part1', 'part2', 'part3'].map(name => existsSync(join(dir, name))), [true, true, true])
})

test('what the owner edits before anybody has begun is not a part of the task', async () => {
  const dir = folder()
  const w = crew(dir, {
    lead: (_, call) => call === 1 ? [failed('quota', 'limit', { resetAt: Date.now() + HOUR })] : answer(ONE),
    builder: function* () {
      writeFileSync(join(dir, 'new.txt'), 'x\n')
      yield* DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.until(id, 'waiting')
  writeFileSync(join(dir, 'a.txt'), 'владелец\n')
  w.clock.skew = 2 * HOUR
  w.runner.tick()
  await w.until(id, 'done')
  await w.runner.undo(id)
  assert.deepEqual([readFileSync(join(dir, 'a.txt'), 'utf8'), existsSync(join(dir, 'new.txt'))], ['владелец\n', false])
})

test('undo does not boast when there is nothing to take back', async () => {
  const dir = folder()
  const w = crew(dir, {})
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await assert.rejects(async () => w.runner.undo(id), /не меняла файлы/)
  w.runner.start()
  w.runner.resume(id)
  await w.until(id, 'done')
  await assert.rejects(async () => w.runner.undo(id), /не меняла файлы/)
  assert.equal(w.store.getTask(id)!.state, 'done')
})

// ---------- restarts ----------

// Copies the database after every write that a killed daemon could leave behind.
function record(store: Store): (() => Store)[] {
  const tables = ['tasks', 'legs', 'journal', 'health']
  const states: (() => Store)[] = []
  const { db } = store as any
  const run = (store as any).run
  const keep = () => {
    if (db.isTransaction) return
    const rows = tables.map(table => db.prepare(`select rowid, * from ${table} order by rowid`).all())
    states.push(() => {
      const copy = openStore(':memory:')
      tables.forEach((table, index) => {
        for (const row of rows[index]) {
          const names = Object.keys(row).filter((name, at) => name !== 'rowid' || at === 0)
          ;(copy as any).db.prepare(`insert into ${table} (${names.join()}) values (${names.map(() => '?').join()})`).run(...names.map(name => row[name]))
        }
      })
      return copy
    })
  }
  ;(store as any).run = function (...args: unknown[]) {
    const result = run.apply(this, args)
    keep()
    return result
  }
  const atomic = store.atomic
  store.atomic = function <T>(change: () => T): T {
    const result = atomic.call(this, change) as T
    keep()
    return result
  }
  return states
}

test('a daemon killed at any moment neither loses nor repeats a step', async () => {
  const dir = folder(false)
  const scripts = {
    lead: () => answer(TWO),
    builder: () => DONE,
    // Which review it is has to be read from the task: the call counter begins anew after a restart.
    reviewer: (request => answer(request.prompt.includes('Прошлые замечания') ? FINE : BAD)) as Script,
  }
  const config = { crews: { site: { name: 'Сайт', project: dir, check: 'true' } } }
  const first = crew(dir, scripts, config)
  const states = record(first.store)
  first.runner.start()
  const { id } = first.runner.submit({ dir, prompt: 'Задача' })
  await first.until(id, 'done')
  await first.runner.close()
  assert.ok(states.length > 60, `only ${states.length} moments`)

  const outcomes = states.map(async (restore, moment) => {
    const store = restore()
    const tasks = store.listTasks({ top: true })
    if (!tasks.length || tasks[0].state === 'done') return
    const before = new Map(store.steps(id).filter(step => step.state === 'done').map(step => [step.id, store.legs(step.id).length]))
    const w = crew(dir, scripts, config, { store })
    w.runner.start()
    const task = await w.until(id, 'done')
    assert.deepEqual(w.steps(id), ['plan', 'build', 'build', 'review', 'fix', 'review'], `moment ${moment}`)
    assert.deepEqual([task.note, w.notes.length], ['Сделано: Страница; Сервер. Проверка проекта прошла. Условий выполнено: 1 из 1', 1], `moment ${moment}`)
    for (const [step, legs] of before) assert.equal(store.legs(step).length, legs, `moment ${moment}: a finished step was run again`)
    for (const step of store.steps(id)) assert.ok(store.legs(step.id).filter(leg => leg.outcome === 'done').length <= 1, `moment ${moment}: ${step.step} was done twice`)
    await w.runner.close()
  })
  await Promise.all(outcomes)
})

test('a restart during the check repeats the check, not the agent', async () => {
  const dir = folder()
  const config = { crews: { site: { name: 'Сайт', project: dir, check: 'test -f go || { touch began; sleep 30; }' } } }
  writeFileSync(join(dir, 'go'), '')
  const first = crew(dir, { builder: request => (execFileSync('rm', [join(request.dir, 'go')]), DONE) }, config)
  first.runner.start()
  const { id } = first.runner.submit({ dir, prompt: 'x', mode: 'solo' })
  for (let i = 0; i < 2000 && !existsSync(join(dir, 'began')); i++) await sleep(5)
  assert.match(first.store.getTask(id)!.note!, /^идёт проверка/)
  await first.runner.close()
  assert.equal(first.store.getTask(id)!.state, 'running')
  writeFileSync(join(dir, 'go'), '')
  const second = crew(dir, {}, config, first)
  second.runner.start()
  const task = await second.until(id, 'done')
  assert.equal(second.calls.length, 0)
  assert.equal(task.note, 'Сделал')
  assert.deepEqual(task.checks!.map(check => check.ok), [true, true])
})

test('words in the middle of two parts and at the review reach those who write', async () => {
  const dir = folder(), parts = { ...TWO, steps: TWO.steps.map(step => ({ ...step, after: [] })) }
  let id = '', both = 0
  const w = crew(dir, {
    lead: () => answer(parts),
    builder: async function* (request, call) {
      if (call <= 2) {
        both++
        for (let i = 0; i < 1000 && both < 2; i++) await sleep(5)
        if (call === 2) w.runner.say(id, 'слово в середине')
        await sleep(20)
      }
      writeFileSync(join(request.dir, `p${call}.txt`), 'x')
      yield* DONE
    },
    reviewer: (request, call) => { if (call === 1) w.runner.say(id, 'слово при просмотре'); return answer(FINE) },
  }, { crews: { site: { name: 'Сайт', project: dir, check: 'true' } } })
  w.runner.start()
  id = w.runner.submit({ dir, prompt: 'Сделай' }).id
  assert.equal((await w.until(id, 'done', 'stopped', 'failed')).state, 'done')
  assert.deepEqual(w.steps(id), ['plan', 'build', 'build', 'review', 'fix', 'review'])
  const heard = (step: Task, words: string) => w.calls.some(call => call.env!.BATON_TASK === step.id && call.prompt.includes(words))
  const [, one, two, , fix] = w.store.steps(id)
  assert.deepEqual([one, two].map(step => heard(step, 'слово в середине')), [true, true])
  assert.ok(heard(fix, 'слово при просмотре'))
})

test('what the owner says while the lead makes the plan reaches all who work side by side after it', async () => {
  const dir = folder(), parts = { ...TWO, steps: TWO.steps.map(step => ({ ...step, after: [] })) }
  let id = ''
  const w = crew(dir, {
    lead: (_, call) => { if (call === 1) w.runner.say(id, 'таблицу не трогай'); return answer(parts) },
    builder: function* (request, call) { writeFileSync(join(request.dir, `p${call}.txt`), 'x'); yield* DONE },
  })
  w.runner.start()
  id = w.runner.submit({ dir, prompt: 'Сделай' }).id
  assert.equal((await w.until(id, 'done', 'stopped', 'failed')).state, 'done')
  assert.deepEqual(w.calls.filter(({ agent }) => agent === 'builder').map(({ prompt }) => prompt.includes('таблицу не трогай')), [true, true])
})

test('a review that is let go on is not run when there are words that nobody has heard', async () => {
  const dir = folder()
  const w = crew(dir, { builder: write('работа'), reviewer: (request, call) => call === 1 ? slow(answer(FINE))(request, call) : answer(FINE) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  await w.seen(3)
  w.runner.stop(id)
  // An older version told them to the reviewer only.
  w.store.addJournal(id, { at: Date.now(), leg: 3, agent: 'user', kind: 'user', text: 'и кнопку' })
  w.runner.resume(id)
  assert.equal((await w.until(id, 'done')).state, 'done')
  assert.deepEqual(w.agents(), ['lead', 'builder', 'reviewer', 'builder', 'reviewer'])
})

test('words of the owner take off everybody who looks, those who have not begun too, and nobody writes beside whoever was taken off', async () => {
  const dir = folder(), role = (title: string, looks?: true) => ({ title, duty: 'смотрит', agents: ['guest'], after: true, ...(looks && { looks }) })
  let late = false
  const w = crew(dir, {
    builder: (request, call) => { if (call === 2) late = existsSync(join(request.dir, 'late.txt')); return write('работа')(request, call) },
    // Interrupted, it still writes for a moment.
    guest: async function* (request, call) {
      if (call === 1) {
        await new Promise(done => request.signal.addEventListener('abort', done))
        await sleep(80)
        writeFileSync(join(request.dir, 'late.txt'), 'late')
      }
      yield* answer({ findings: [] })
    },
  }, { crews: { site: { name: 'Сайт', project: dir, roles: { tidy: role('Уборщик') } } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  await w.seen(3)
  assert.deepEqual(w.store.steps(id).slice(2).map(({ role, state }) => [role, state]), [['tidy', 'running'], ['reviewer', 'queued']])
  w.runner.say(id, 'ещё кнопку')
  assert.deepEqual(w.store.steps(id).slice(2).map(({ step, state, note }) => [step, state, note]), [['review', 'stopped', TAKEN_OFF], ['review', 'stopped', TAKEN_OFF], ['fix', 'queued', undefined]])
  const { members } = buildGraph(getConfig(), w.store, w.health).crews[0]
  assert.deepEqual(members.filter(({ id }) => id === 'reviewer' || id === 'role:tidy').map(({ state }) => state), ['next', 'next'], 'nobody waits for the owner there')
  assert.equal((await w.until(id, 'done', 'stopped', 'failed')).state, 'done')
  assert.ok(late, 'the builder begins when the other is really over')
  assert.deepEqual(w.store.steps(id).filter(({ state }) => state === 'queued' || state === 'running'), [])
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review', 'review', 'fix', 'review', 'review'])
})

test('words to a reviewer who has stopped with a question are work for a builder', async () => {
  const dir = folder()
  const w = crew(dir, { builder: write('работа'), reviewer: (request, call) => call === 1 ? [say('BATON: BLOCKED не открывается страница'), end] : answer(FINE) })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
  await w.until(id, 'stopped')
  w.runner.say(id, 'Запусти сервер на 3000')
  await w.until(id, 'done')
  assert.deepEqual(w.steps(id), ['plan', 'build', 'review', 'fix', 'review'])
  assert.match(w.calls.at(-2)!.prompt, /Запусти сервер на 3000/)
})
