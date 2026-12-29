import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  agreementKey, checkGoalCrews, crewFrom, GOAL_AGREEMENT_MAX, GOAL_CREWS_MAX, GOAL_CREWS_MIN, GOAL_FROM_LEAD,
  GOAL_ROUNDS_MAX, GOAL_TEXT_MAX, goalAgreementText, goalHandover, goalNext, goalResult, goalView, goalVoice,
  readAgreement, readJoint,
} from '../src/goal.ts'
import type { GoalAgreement, GoalState } from '../src/goal.ts'
import { USUAL } from '../src/limits.ts'
import type { JournalEntry, RunRequest, Task } from '../src/types.ts'

const NAMES = { front: 'Фронт', back: 'Бэк', ops: 'Проверка', data: 'Данные' }

const json = (value: unknown, after = ''): string => '```json\n' + JSON.stringify(value) + '\n```' + after

let clock = 1000
function task(patch: Partial<Task> & Pick<Task, 'id'>): Task {
  const { id, ...rest } = patch
  const at = patch.createdAt ?? ++clock
  return {
    id, title: `Задача ${id}`, dir: `/tmp/${id}`, project: `/tmp/${id}`,
    prompt: 'Сделай', team: 'default', state: 'queued', createdAt: at, updatedAt: patch.updatedAt ?? at,
    ...rest,
  }
}

function goalRoot(patch: Partial<Task> = {}): Task {
  return task({
    id: 'g1', mode: 'goal', crews: ['front', 'back'], crew: 'front', title: 'Общее дело',
    prompt: 'Сайт должен показывать людей с сервера', goalState: { phase: 'agree', version: 0, rounds: 0 }, ...patch,
  })
}

const AGREEMENT: GoalAgreement = {
  text: 'Сайт берёт список людей у сервера по GET /people.',
  examples: ['GET /people -> [{"name":"Аня"}]'],
  parts: [
    { crew: 'front', title: 'Страница людей', text: 'Покажи людей с сервера.', after: [] },
    { crew: 'back', title: 'Сервер людей', text: 'Отдай список людей по GET /people.', after: [1] },
  ],
  done: ['Сайт показывает людей с сервера'],
}

const AGREEMENT_2: GoalAgreement = {
  ...AGREEMENT,
  text: 'Сайт берёт список людей у сервера по GET /api/people.',
  parts: [
    { crew: 'front', title: 'Страница людей', text: 'Покажи людей с GET /api/people.', after: [] },
    { crew: 'back', title: 'Сервер людей', text: 'Отдай список людей по GET /api/people.', after: [1] },
  ],
}

const ownerWord = (at: number, text = 'Поправь договорённость'): JournalEntry => ({ at, leg: 0, agent: 'user', kind: 'user', text })

// ---------- readAgreement ----------

test('readAgreement reads an agreement for 2, 3 and 4 crews and finds crews by id and exact name', () => {
  for (const crews of [['front', 'back'], ['front', 'back', 'ops'], ['front', 'back', 'ops', 'data']]) {
    const parts = crews.map((crew, index) => ({
      crew: index === 0 ? crew : NAMES[crew as keyof typeof NAMES].toUpperCase(),
      title: `Часть ${index + 1}`, text: `Сделай часть ${index + 1}`,
      ...(index ? { after: [1] } : { after: [] }),
    }))
    const read = readAgreement(json({ text: 'Стык', examples: ['пример'], parts, done: ['Работает'] }), crews, NAMES)
    assert.ok('parts' in read)
    assert.deepEqual(read.parts.map(part => part.crew), crews)
    assert.equal(read.parts[0].text, 'Сделай часть 1')
    assert.deepEqual(read.parts[0].after, [])
    assert.deepEqual(read.parts[1].after, [1])
    assert.deepEqual(read.done, ['Работает'])
    assert.deepEqual(read.examples, ['пример'])
  }
})

test('readAgreement takes the last valid block and ignores the example before it', () => {
  const text = `${json({ one: 'front' })}\nВот настоящий ответ:\n${json(AGREEMENT)}\nBATON: DONE`
  const read = readAgreement(text, ['front', 'back'], NAMES)
  assert.ok('parts' in read)
  assert.equal(read.text, AGREEMENT.text)
  assert.deepEqual(read.parts.map(part => part.crew), ['front', 'back'])
  const one = readAgreement(`${json(AGREEMENT)}\n${json({ one: 'back' })}`, ['front', 'back'], NAMES)
  assert.ok('one' in one && one.one === 'back')
})

test('readAgreement and checkGoalCrews reject 0, 1 and 5 crews, duplicates and unknown crews', () => {
  assert.equal(GOAL_CREWS_MIN, 2)
  assert.equal(GOAL_CREWS_MAX, 4)
  assert.throws(() => checkGoalCrews([], NAMES), /от 2 до 4 команд/)
  assert.throws(() => checkGoalCrews(['front'], NAMES), /от 2 до 4 команд/)
  assert.throws(() => checkGoalCrews(['front', 'back', 'ops', 'data', 'front'], NAMES), /от 2 до 4 команд/)
  assert.throws(() => checkGoalCrews(['front', 'front'], NAMES), /дважды/)
  const parts = [{ crew: 'front', title: 'А', text: 'Б' }]
  assert.throws(() => readAgreement(json({ text: 'Стык', parts, done: ['Готово'] }), ['front'], NAMES), /от 2 до 4 команд/)
  assert.throws(() => readAgreement(json({ text: 'Стык', parts, done: ['Готово'] }), ['front', 'back'], NAMES), /нет части для команды «Бэк»/)
  const wrong = [
    { crew: 'front', title: 'А', text: 'Б' }, { crew: 'unknown', title: 'В', text: 'Г' },
  ]
  assert.throws(() => readAgreement(json({ text: 'Стык', parts: wrong, done: ['Готово'] }), ['front', 'back'], NAMES), /неизвестная команда «unknown»/)
  const twice = [
    { crew: 'front', title: 'А', text: 'Б' }, { crew: 'Фронт', title: 'В', text: 'Г' },
  ]
  assert.throws(() => readAgreement(json({ text: 'Стык', parts: twice, done: ['Готово'] }), ['front', 'back'], NAMES), /дважды/)
  const missing = [
    { crew: 'front', title: 'А', text: 'Б' }, { crew: 'back', title: 'В', text: 'Г' },
  ]
  assert.throws(() => readAgreement(json({ text: 'Стык', parts: missing, done: ['Готово'] }), ['front', 'back', 'ops'], NAMES), /нет части для команды «Проверка»/)
})

test('readAgreement rejects empty fields, a long text and a wrong after', () => {
  const base = AGREEMENT
  assert.throws(() => readAgreement(json({ ...base, text: '' }), ['front', 'back'], NAMES), /нет текста/)
  assert.throws(() => readAgreement(json({ ...base, done: [] }), ['front', 'back'], NAMES), /нет критериев готовности/)
  assert.throws(() => readAgreement(json({ ...base, parts: [{ ...base.parts[0], title: '' }, base.parts[1]] }), ['front', 'back'], NAMES), /нет названия/)
  assert.throws(() => readAgreement(json({ ...base, parts: [{ ...base.parts[0], text: '  ' }, base.parts[1]] }), ['front', 'back'], NAMES), /нет текста/)
  assert.throws(() => readAgreement(json({ ...base, parts: [base.parts[0], { ...base.parts[1], after: [2] }] }), ['front', 'back'], NAMES), /неверный after/)
  assert.throws(() => readAgreement(json({ ...base, parts: [base.parts[0], { ...base.parts[1], after: [0] }] }), ['front', 'back'], NAMES), /неверный after/)
  const longest = readAgreement(json({ ...base, text: 'я'.repeat(GOAL_TEXT_MAX) }), ['front', 'back'], NAMES)
  assert.ok('text' in longest && longest.text.length === GOAL_TEXT_MAX)
  assert.throws(() => readAgreement(json({ ...base, text: 'я'.repeat(GOAL_TEXT_MAX + 1) }), ['front', 'back'], NAMES), /длиннее 4000/)
  assert.throws(() => readAgreement('ничего похожего', ['front', 'back'], NAMES), /нет блока/)
})

test('readAgreement has a limit of its own for a title, a part and a point of what has to come out', () => {
  const with_ = (patch: object, part: object = {}) => () => readAgreement(json({ ...AGREEMENT, ...patch, parts: [{ ...AGREEMENT.parts[0], ...part }, AGREEMENT.parts[1]] }), ['front', 'back'], NAMES)
  assert.doesNotThrow(with_({ done: Array(20).fill('х'.repeat(500)) }, { text: 'х'.repeat(GOAL_TEXT_MAX), title: 'х'.repeat(200) }))
  assert.throws(with_({}, { text: 'х'.repeat(GOAL_TEXT_MAX + 1) }), /текст части 1 длиннее 4000/)
  assert.throws(with_({}, { title: 'х'.repeat(201) }), /название части 1 длиннее 200/)
  assert.throws(with_({ done: ['а', 'х'.repeat(501)] }), /пункт 2 в done длиннее 500/)
  assert.throws(with_({ done: Array(21).fill('а') }), /не больше 20/)
})

test('goalView says what the common check has shown, and what a new agreement means for the parts', () => {
  const parts = ['front', 'back'].map((crew, i) => task({ id: `p${i}`, crew, goal: 'g1', state: 'done' }))
  const agreement = { ...AGREEMENT, parts: AGREEMENT.parts.map((part, i) => ({ ...part, task: `p${i}` })) }
  const view = (state: Partial<GoalState>, met: string, joint: Partial<Task> = {}) => goalView(
    goalRoot({ goalState: { phase: 'accept', version: 1, rounds: 0, agreement, ...state }, state: 'done' }),
    [...parts, task({ id: 'j', parent: 'g1', step: 'joint', goalVersion: 1, state: 'done', answer: json({ criteria: [{ n: 1, met, how: 'смотрел' }], findings: [] }), ...joint })], NAMES)
  assert.equal(view({}, 'yes').joint?.outcome, 'passed')
  assert.equal(view({}, 'unknown').joint?.outcome, 'partly')
  assert.equal(view({ phase: 'joint', error: 'не вышло' }, 'no').joint?.outcome, 'failed')
  assert.equal(view({ phase: 'joint', error: 'дело остановил владелец' }, 'yes', { state: 'stopped' }).joint?.outcome, undefined, 'it was not over')
  assert.match(view({ phase: 'agree' }, 'yes').line, /переписывает договорённость/)
  // A criterion that is not met is named by its words, not by its number.
  const next = goalNext(goalRoot({ goalState: { phase: 'joint', version: 1, rounds: 0, agreement } }), [...parts, task({ id: 'j', parent: 'g1', step: 'joint', goalVersion: 1, state: 'done', answer: json({ criteria: [{ n: 1, met: 'no', how: 'пусто' }], findings: [] }) })], [], NAMES)
  assert.deepEqual([next.act, next.act === 'stop' && next.anyway], ['stop', true])
  assert.match(next.act === 'stop' ? next.note : '', /«Сайт показывает людей с сервера» \(пусто\)/)
})

test('readAgreement reads one crew and questions, and they do not mix', () => {
  assert.equal(GOAL_CREWS_MAX, 4)
  assert.deepEqual(readAgreement(json({ one: 'БЭК' }), ['front', 'back'], NAMES), { one: 'back' })
  assert.deepEqual(readAgreement(json({ one: 'front' }), ['front', 'back'], NAMES), { one: 'front' })
  assert.throws(() => readAgreement(json({ one: 'ops' }), ['front', 'back'], NAMES), /неизвестная команда/)
  assert.throws(() => readAgreement(json({ one: 'front', questions: ['Что?'] }), ['front', 'back'], NAMES), /нужно что-то одно/)
  assert.deepEqual(readAgreement(json({ questions: ['Какой адрес?', 'Какой порт?'] }), ['front', 'back'], NAMES), { questions: ['Какой адрес?', 'Какой порт?'] })
  assert.throws(() => readAgreement(json({ questions: ['1', '2', '3', '4'] }), ['front', 'back'], NAMES), /не больше 3/)
  assert.throws(() => readAgreement(json({ questions: ['  '] }), ['front', 'back'], NAMES), /пустой/)
  assert.throws(() => readAgreement(json({ questions: [] }), ['front', 'back'], NAMES), /нет ни одного вопроса/)
})

test('crewFrom knows ids and exact names without case, and refuses an ambiguous name', () => {
  assert.equal(crewFrom('front', ['front', 'back'], NAMES), 'front')
  assert.equal(crewFrom('бэк', ['front', 'back'], NAMES), 'back')
  for (const both of ['Бэк (back)', '«Бэк» (back)', 'back (back)']) assert.equal(crewFrom(both, ['front', 'back'], NAMES), 'back')
  assert.throws(() => crewFrom('Фронт (back)', ['front', 'back'], NAMES), /неизвестная команда/)
  assert.throws(() => crewFrom('Фронт', ['front', 'back'], { front: 'Фронт', back: 'фронт' }), /нескольким командам/)
})

// ---------- texts and voice ----------

test('goalAgreementText is stable and has the joint, examples, all parts with names, order and done', () => {
  const first = goalAgreementText(AGREEMENT, NAMES), second = goalAgreementText(AGREEMENT, NAMES)
  assert.equal(first, second)
  for (const bit of [AGREEMENT.text, AGREEMENT.examples![0], 'Фронт', 'Бэк', 'Страница людей', 'Сервер людей', 'Покажи людей с сервера.', 'Отдай список людей по GET /people.', 'после частей 1', 'можно начинать сразу', AGREEMENT.done[0]]) {
    assert.ok(first.includes(bit), bit)
  }
})

test('a crew hears in detail of its own part alone and is told to keep out of the others', () => {
  const text = goalAgreementText(AGREEMENT, NAMES, 1)
  for (const bit of [AGREEMENT.text, AGREEMENT.examples![0], 'Страница людей (не ваша)', 'Сервер людей (это ваша часть)', AGREEMENT.done[0], 'только в своём проекте']) assert.ok(text.includes(bit), bit)
  assert.ok(!text.includes('Покажи людей с сервера.'))
})

test('goalVoice gives Russian instructions and parseable JSON examples for agree and joint', () => {
  const agree = goalVoice('agree')
  for (const bit of ['Только читай', 'Ничего не меняй', 'одна задача на каждую команду', '"one"', '"questions"', 'after', 'BATON: DONE']) assert.ok(agree.includes(bit), bit)
  const blocks = [...agree.matchAll(/```json\n([\s\S]*?)\n```/g)].map(found => JSON.parse(found[1]))
  assert.equal(blocks.length, 3)
  assert.ok(Array.isArray(blocks[0].parts) && Array.isArray(blocks[0].done))
  assert.ok(blocks[1].one)
  assert.ok(Array.isArray(blocks[2].questions))
  const joint = goalVoice('joint')
  for (const bit of ['читай все копии', 'criteria', 'findings', 'crew', 'serious', 'file', 'BATON: DONE']) assert.ok(joint.includes(bit), bit)
  const review = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(joint)![1])
  assert.ok(Array.isArray(review.criteria) && Array.isArray(review.findings))
})

test('constants have the agreed values', () => {
  assert.deepEqual([GOAL_CREWS_MIN, GOAL_CREWS_MAX, GOAL_TEXT_MAX, GOAL_ROUNDS_MAX, GOAL_AGREEMENT_MAX], [2, 4, 4000, 2, 2])
  assert.ok(agreementKey(AGREEMENT) === agreementKey({ ...AGREEMENT, parts: AGREEMENT.parts.map(part => ({ ...part, task: 't1' })) }))
})

// ---------- readJoint ----------

test('readJoint checks every done, requires how for yes and knows finding crews by name', () => {
  const done = ['Сайт показывает людей', 'Сервер отдаёт людей']
  const text = `Проверил:\n${json({
    criteria: [{ n: 1, met: 'yes', how: 'Открыл страницу, люди видны' }, { n: 2, met: 'no', how: 'GET /people не отвечает' }],
    findings: [{ crew: 'БЭК', serious: true, file: 'server.ts', text: 'Нет маршрута /people' }, { crew: 'front', serious: false, text: 'Мелкая опечатка' }],
  })}\nBATON: DONE`
  const review = readJoint(text, done, ['front', 'back'], NAMES)
  assert.deepEqual(review.criteria, [{ n: 1, met: 'yes', how: 'Открыл страницу, люди видны' }, { n: 2, met: 'no', how: 'GET /people не отвечает' }])
  assert.deepEqual(review.findings, [
    { crew: 'back', serious: true, file: 'server.ts', text: 'Нет маршрута /people' },
    { crew: 'front', serious: false, text: 'Мелкая опечатка' },
  ])
})

test('readJoint rejects incomplete criteria, yes without how, unknown crews and empty findings', () => {
  const done = ['Первый', 'Второй']
  const crews = ['front', 'back']
  assert.throws(() => readJoint(json({ findings: [] }), done, crews, NAMES), /нет списка criteria/)
  assert.throws(() => readJoint(json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] }), done, crews, NAMES), /нет ответа у критериев: 2/)
  assert.throws(() => readJoint(json({ criteria: [{ n: 1, met: 'yes' }, { n: 2, met: 'unknown' }], findings: [] }), done, crews, NAMES), /не написано how/)
  assert.throws(() => readJoint(json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }, { n: 2, met: 'может' }], findings: [] }), done, crews, NAMES), /неверное значение met/)
  assert.throws(() => readJoint(json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }, { n: 2, met: 'unknown' }], findings: [{ serious: true, text: 'Нет команды' }] }), done, crews, NAMES), /не указана команда/)
  assert.throws(() => readJoint(json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }, { n: 2, met: 'unknown' }], findings: [{ crew: 'ops', serious: true, text: 'Чужая' }] }), done, crews, NAMES), /неизвестная команда «ops»/)
  assert.throws(() => readJoint(json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }, { n: 2, met: 'unknown' }], findings: [{ crew: 'front', serious: true, text: '' }] }), done, crews, NAMES), /нет текста/)
})

// ---------- goalNext ----------

test('goalNext: agreement, ordered parts, joint, acceptance and repeats at every step', () => {
  const r0 = goalRoot()
  assert.deepEqual(goalNext(r0, []), { act: 'agree' })

  const agreeRun = task({ id: 'g1-1', parent: 'g1', step: 'agree', state: 'running', crew: 'front' })
  assert.equal(goalNext(r0, [agreeRun]).act, 'wait')

  const agreeDone = task({ id: 'g1-1', parent: 'g1', step: 'agree', state: 'done', crew: 'front', answer: json(AGREEMENT) })
  const saved = goalNext(r0, [agreeDone])
  assert.equal(saved.act, 'save')
  assert.equal(saved.act === 'save' && saved.version, 1)
  assert.deepEqual(saved.act === 'save' && saved.agreement, AGREEMENT)
  // Already saved: it does not save again.
  const r1 = goalRoot({ goalState: { phase: 'parts', version: 1, agreement: AGREEMENT, rounds: 0 } })
  assert.equal(goalNext(r1, [agreeDone]).act, 'part')
  assert.equal((goalNext(r1, [agreeDone]) as { index?: number }).index, 0)

  const front = task({ id: 't1', goal: 'g1', crew: 'front', state: 'queued' })
  const waitingOrder = goalNext(r1, [agreeDone, front], [], NAMES)
  assert.equal(waitingOrder.act, 'wait')
  assert.match(waitingOrder.act === 'wait' ? waitingOrder.why : '', /Фронт.*в очереди/)

  const frontDone = { ...front, state: 'done' as const }
  const backNext = goalNext(r1, [agreeDone, frontDone], [], NAMES)
  assert.equal(backNext.act, 'part')
  assert.ok(backNext.act === 'part' && backNext.index === 1 && backNext.part.crew === 'back')
  assert.deepEqual(backNext.act === 'part' && backNext.after, ['t1'])

  const back = task({ id: 't2', goal: 'g1', crew: 'back', state: 'queued' })
  assert.equal(goalNext(r1, [agreeDone, frontDone, back], [], NAMES).act, 'wait')
  const backDone = { ...back, state: 'done' as const }
  const joint1 = goalNext(r1, [agreeDone, frontDone, backDone], [], NAMES)
  assert.deepEqual(joint1, { act: 'joint', round: 1 })

  const jointRun = task({ id: 'g1-2', parent: 'g1', step: 'joint', state: 'running', crew: 'front' })
  assert.equal(goalNext(r1, [agreeDone, frontDone, backDone, jointRun], [], NAMES).act, 'wait')

  const jointClean = task({ id: 'g1-2', parent: 'g1', step: 'joint', state: 'done', crew: 'front', answer: json({ criteria: [{ n: 1, met: 'yes', how: 'всё видно' }], findings: [] }) })
  const ready = goalNext(r1, [agreeDone, frontDone, backDone, jointClean], [], NAMES)
  assert.equal(ready.act, 'finish')
  assert.equal(ready.act === 'finish' && ready.awaits, 'accept')

  const rAccept = goalRoot({ state: 'done', goalState: { phase: 'accept', version: 1, agreement: AGREEMENT, rounds: 1 } })
  assert.equal(goalNext(rAccept, [agreeDone, frontDone, backDone, jointClean]).act, 'wait')
  const rAccepted = goalRoot({ state: 'done', goalState: { phase: 'accepted', version: 1, agreement: AGREEMENT, rounds: 1 } })
  assert.equal(goalNext(rAccepted, [agreeDone, frontDone, backDone, jointClean]).act, 'wait')
})

test('goalNext binds an existing part task instead of creating a duplicate after a restart', () => {
  const r1 = goalRoot({ goalState: { phase: 'parts', version: 1, agreement: AGREEMENT, rounds: 0 } })
  // The agreement has no task id, but the task of the first crew is already made.
  const existing = task({ id: 'made', goal: 'g1', crew: 'front', state: 'done' })
  const next = goalNext(r1, [existing])
  assert.equal(next.act, 'part')
  assert.ok(next.act === 'part' && next.index === 1)
})

test('goalNext turns {one} into an ordinary task of one crew, and {questions} asks the owner', () => {
  const oneStep = task({ id: 'g1-1', parent: 'g1', step: 'agree', state: 'done', crew: 'front', answer: json({ one: 'Бэк' }) })
  const one = goalNext(goalRoot(), [oneStep], [], NAMES)
  assert.deepEqual(one, { act: 'one', crew: 'back', text: 'Сайт должен показывать людей с сервера' })

  const oneTask = task({ id: 't9', goal: 'g1', crew: 'back', state: 'running' })
  const rOne = goalRoot({ goalState: { phase: 'agree', version: 0, rounds: 0, one: { crew: 'back', task: 't9' } } })
  assert.equal(goalNext(rOne, [oneTask], [], NAMES).act, 'wait')
  assert.equal(goalNext(rOne, [{ ...oneTask, state: 'done' }], [], NAMES).act, 'finish')
  assert.equal(goalNext(rOne, [{ ...oneTask, state: 'failed', note: 'не вышло' }], [], NAMES).act, 'wait', 'its own crew says why, and the owner may go on with it')

  const askStep = task({ id: 'g1-1', parent: 'g1', step: 'agree', state: 'done', crew: 'front', answer: json({ questions: ['Какой адрес сервера?'] }) })
  const ask = goalNext(goalRoot(), [askStep], [], NAMES)
  assert.deepEqual(ask, { act: 'ask', questions: ['Какой адрес сервера?'] })
  const rAsked = goalRoot({ state: 'stopped', asks: 'answer', goalState: { phase: 'agree', version: 0, rounds: 0 } })
  assert.equal(goalNext(rAsked, [askStep], [], NAMES).act, 'wait')
  const answered = goalNext(goalRoot(), [askStep], [ownerWord(askStep.createdAt + 1, 'http://localhost:8080')], NAMES)
  assert.equal(answered.act, 'agree')
})

test('goalNext passes first-round findings to their crews with the common lead signature, and repeats safely', () => {
  const r1 = goalRoot({ goalState: { phase: 'parts', version: 1, agreement: AGREEMENT, rounds: 0 } })
  const front = task({ id: 't1', goal: 'g1', crew: 'front', state: 'done', updatedAt: 100 })
  const back = task({ id: 't2', goal: 'g1', crew: 'back', state: 'done', updatedAt: 100 })
  const review = { criteria: [{ n: 1, met: 'no', how: 'людей не видно' }], findings: [{ crew: 'front', serious: true, file: 'site/people.ts', text: 'Нет запроса к серверу' }] }
  const joint1 = task({ id: 'g1-2', parent: 'g1', step: 'joint', state: 'done', crew: 'front', answer: json(review), updatedAt: 200 })
  const first = goalNext(r1, [front, back, joint1])
  assert.equal(first.act, 'findings')
  assert.ok(first.act === 'findings' && first.round === 1 && first.notes.length === 1)
  const note = first.act === 'findings' ? first.notes[0] : undefined
  assert.equal(note?.crew, 'front')
  assert.equal(note?.task, 't1')
  assert.equal(note?.by, 'goal')
  assert.ok(note?.text.includes(GOAL_FROM_LEAD))
  assert.match(note?.text ?? '', /site\/people\.ts/)
  assert.match(note?.text ?? '', /Нет запроса к серверу/)
  // Before the message is delivered the same answer repeats: nobody is lost.
  assert.deepEqual(goalNext(r1, [front, back, joint1]), first)
  // Already said to the part: its task changed after the check, so it is not said twice.
  const told = { ...front, updatedAt: 300, state: 'running' as const }
  const second = goalNext(r1, [told, back, joint1])
  assert.ok(second.act === 'findings' && second.notes.length === 0)
})

test('goalNext makes a second joint round after fixes and stops on its findings without a third round', () => {
  const r2 = goalRoot({ goalState: { phase: 'parts', version: 1, agreement: AGREEMENT, rounds: 1, findings: [{ crew: 'front', serious: true, text: 'Нет запроса' }] } })
  const front = task({ id: 't1', goal: 'g1', crew: 'front', state: 'done', updatedAt: 400 })
  const back = task({ id: 't2', goal: 'g1', crew: 'back', state: 'done', updatedAt: 100 })
  const oldJoint = task({ id: 'g1-2', parent: 'g1', step: 'joint', state: 'done', crew: 'front', updatedAt: 200, answer: json({ criteria: [{ n: 1, met: 'no', how: 'нет' }], findings: [{ crew: 'front', serious: true, text: 'Нет запроса' }] }) })
  const round2 = goalNext(r2, [front, back, oldJoint])
  assert.deepEqual(round2, { act: 'joint', round: 2 })

  const joint2Run = task({ id: 'g1-3', parent: 'g1', step: 'joint', state: 'running', crew: 'front' })
  assert.equal(goalNext(r2, [front, back, oldJoint, joint2Run]).act, 'wait')

  const joint2Bad = task({ id: 'g1-3', parent: 'g1', step: 'joint', state: 'done', crew: 'front', updatedAt: 500, answer: json({ criteria: [{ n: 1, met: 'no', how: 'всё ещё нет' }], findings: [{ crew: 'front', serious: true, text: 'Всё ещё нет запроса' }] }) })
  const stopped = goalNext(r2, [front, back, oldJoint, joint2Bad])
  assert.equal(stopped.act, 'stop')
  assert.ok(stopped.act === 'stop' && stopped.round === 2)
  assert.match(stopped.act === 'stop' ? stopped.note : '', /втором круге/)
  assert.equal(stopped.act === 'stop' ? stopped.findings?.length : 0, 1)

  const joint2Clean = task({ id: 'g1-3', parent: 'g1', step: 'joint', state: 'done', crew: 'front', answer: json({ criteria: [{ n: 1, met: 'yes', how: 'видно' }], findings: [] }) })
  const done = goalNext(r2, [front, back, oldJoint, joint2Clean])
  assert.equal(done.act, 'finish')
  assert.equal(done.act === 'finish' && done.round, 2)
  assert.equal(GOAL_ROUNDS_MAX, 2)
})

test('goalNext allows at most two versions of the agreement, also after owner say and a crew block', () => {
  const agree1 = task({ id: 'g1-1', parent: 'g1', step: 'agree', state: 'done', crew: 'front', answer: json(AGREEMENT), createdAt: 100, updatedAt: 100 })
  const r1 = goalRoot({ goalState: { phase: 'parts', version: 1, agreement: AGREEMENT, rounds: 0 } })
  const edit = goalNext(r1, [agree1], [ownerWord(200)])
  assert.equal(edit.act, 'agree')
  assert.match(edit.act === 'agree' ? edit.why ?? '' : '', /владельцем/)

  const agree2 = task({ id: 'g1-2', parent: 'g1', step: 'agree', state: 'done', crew: 'front', answer: json(AGREEMENT_2), createdAt: 300, updatedAt: 300 })
  const save2 = goalNext(r1, [agree1, agree2], [ownerWord(200)])
  assert.equal(save2.act, 'save')
  assert.equal(save2.act === 'save' && save2.version, GOAL_AGREEMENT_MAX)
  assert.equal(save2.act === 'save' && save2.agreement.text, AGREEMENT_2.text)

  const r2 = goalRoot({ goalState: { phase: 'parts', version: 2, agreement: AGREEMENT_2, rounds: 0 } })
  const third = goalNext(r2, [agree1, agree2], [ownerWord(400)])
  assert.equal(third.act, 'stop')
  assert.match(third.act === 'stop' ? third.note : '', /2 раза/)

  // A crew says BLOCKED about the agreement: one more version, then stop.
  const stoppedPart = task({ id: 't1', goal: 'g1', crew: 'front', state: 'stopped', note: 'Договорённость: не понятно, какой адрес сервера' })
  const retry = goalNext(r1, [agree1, stoppedPart])
  assert.equal(retry.act, 'agree')
  assert.match(retry.act === 'agree' ? retry.why ?? '' : '', /не приняла договорённость/)
  const noMore = goalNext(r2, [agree1, agree2, stoppedPart])
  assert.equal(noMore.act, 'stop')
})

// ---------- goalView, goalResult, goalHandover ----------

test('goalView has exactly the agreed shape, with parts, lines and course stops', () => {
  const root = goalRoot({ state: 'running', updatedAt: 111, goalState: { phase: 'parts', version: 1, agreement: AGREEMENT, rounds: 0 } })
  const front = task({ id: 't1', goal: 'g1', crew: 'front', state: 'running', note: 'делает запрос', updatedAt: 100 })
  const back = task({ id: 't2', goal: 'g1', crew: 'back', state: 'queued', updatedAt: 100 })
  const build = task({ id: 't1-1', parent: 't1', step: 'build', crew: 'front', state: 'running', role: 'builder', who: 'Мастер' })
  const view = goalView(root, [front, back, build], NAMES, {
    stepsOf: id => id === 't1' ? [build] : [], limitsOf: () => USUAL, ownOf: () => [], legsOf: () => [], spent: () => undefined, ai: leg => leg.agent,
  })
  assert.equal(view.id, 'g1')
  assert.equal(view.text, 'Сайт должен показывать людей с сервера')
  assert.deepEqual(view.crews, ['front', 'back'])
  assert.equal(view.state, 'running')
  assert.equal(typeof view.line, 'string')
  assert.ok(view.line.includes('готово 0 из 2'))
  assert.equal(view.phase, 'parts')
  assert.deepEqual(view.agreement, { text: AGREEMENT.text, examples: AGREEMENT.examples, done: AGREEMENT.done })
  assert.equal(view.fix, true)
  assert.equal(view.parts.length, 2)
  assert.deepEqual(view.parts[0], {
    crew: 'front', crewName: 'Фронт', task: 't1', title: 'Страница людей', state: 'running', line: 'делает запрос',
    stops: view.parts[0].stops,
  })
  assert.ok((view.parts[0].stops ?? []).length > 0)
  assert.equal(view.parts[1].task, 't2')
  assert.equal(view.parts[1].state, 'queued')
  assert.equal(view.at, 111)
  assert.ok(!('awaits' in view) && !('asks' in view) && !('accept' in view) && !('joint' in view))
})

test('goalView shows joint, acceptance, asking and one-crew mode', () => {
  const joint = task({ id: 'g1-2', parent: 'g1', step: 'joint', state: 'running', note: 'смотрит всё вместе', crew: 'front' })
  const front = task({ id: 't1', goal: 'g1', crew: 'front', state: 'done' })
  const back = task({ id: 't2', goal: 'g1', crew: 'back', state: 'done' })
  const rJoint = goalRoot({ state: 'running', goalState: { phase: 'joint', version: 1, agreement: AGREEMENT, rounds: 0 } })
  const jointView = goalView(rJoint, [front, back, joint], NAMES)
  assert.deepEqual(jointView.joint, { round: 1, state: 'running', line: 'смотрит всё вместе' })
  assert.equal(jointView.round, 1)

  const rAccept = goalRoot({ state: 'done', goalState: { phase: 'accept', version: 1, agreement: AGREEMENT, rounds: 1 } })
  const accepted = goalView(rAccept, [front, back], NAMES)
  assert.deepEqual(accepted.accept, { ready: true })
  assert.equal(accepted.awaits, 'accept')
  assert.equal(accepted.phase, 'accept')

  // One that has not worked out may be repeated, and it is said why.
  const refused = goalView(goalRoot({ state: 'done', goalState: { ...rAccept.goalState!, accept: { agreed: [], parts: [], error: 'папку меняли' } } }), [front, back], NAMES)
  assert.deepEqual(refused.accept, { ready: true, error: 'папку меняли' })
  assert.equal(refused.awaits, 'accept')
  assert.equal(refused.error, undefined)

  const over = goalView(goalRoot({ state: 'done', goalState: { ...rAccept.goalState!, phase: 'accepted' } }), [front, back], NAMES)
  assert.deepEqual([over.phase, over.accept, over.awaits, over.fix], ['accepted', undefined, undefined, undefined])

  const stopped = goalView(goalRoot({ state: 'stopped', goalState: { phase: 'parts', version: 2, agreement: AGREEMENT, rounds: 2, error: 'замечания остались' } }), [front, back], NAMES)
  assert.deepEqual([stopped.phase, stopped.error, stopped.accept, stopped.fix], ['parts', 'замечания остались', undefined, undefined])

  const rAsks = goalRoot({ state: 'stopped', asks: 'answer', note: 'Какой адрес?', goalState: { phase: 'agree', version: 0, rounds: 0 } })
  const asking = goalView(rAsks, [], NAMES)
  assert.deepEqual([asking.asks, asking.question, asking.error], ['answer', 'Какой адрес?', undefined])

  const oneTask = task({ id: 't9', goal: 'g1', crew: 'back', state: 'running' })
  const rOne = goalRoot({ goalState: { phase: 'agree', version: 0, rounds: 0, one: { crew: 'back', task: 't9' } } })
  const oneView = goalView(rOne, [oneTask], NAMES)
  assert.equal(oneView.parts.length, 1)
  assert.equal(oneView.parts[0].crew, 'back')
  assert.equal(oneView.parts[0].task, 't9')
  assert.equal(oneView.one, 'back')
  assert.equal(oneView.fix, undefined)
  assert.match(oneView.line, /Одной команды достаточно/)
  const oneOver = goalView(goalRoot({ state: 'done', goalState: { ...rOne.goalState!, phase: 'accepted' } }), [{ ...oneTask, state: 'done' }], NAMES)
  assert.match(oneOver.line, /Одной команды достаточно/, 'nothing has been moved anywhere yet')

  // A crew that asks does not end the goal.
  const askingPart = { ...back, state: 'stopped' as const, asks: 'answer' as const, note: 'Вопрос:\nКакой порт?' }
  const rPart = goalRoot({ state: 'queued', goalState: { phase: 'parts', version: 1, agreement: AGREEMENT, rounds: 0 } })
  const partView = goalView(rPart, [front, askingPart], NAMES)
  assert.equal(partView.parts[1].asks, 'answer')
  assert.match(partView.line, /Ждёт вашего ответа команда «Бэк»/)
  const agreed = task({ id: 'g1-1', parent: 'g1', step: 'agree', state: 'done', crew: 'front', answer: json(AGREEMENT) })
  assert.equal(goalNext(rPart, [agreed, front, askingPart], [], NAMES).act, 'wait')
})

test('goalResult tells progress and the outcome by parts', () => {
  const front = task({ id: 't1', goal: 'g1', crew: 'front', state: 'done' })
  const back = task({ id: 't2', goal: 'g1', crew: 'back', state: 'running' })
  const r = goalRoot({ state: 'running', goalState: { phase: 'parts', version: 1, agreement: AGREEMENT, rounds: 0 } })
  const progress = goalResult(r, [front, back], NAMES)
  assert.match(progress, /готово 1 из 2/)
  assert.match(progress, /Фронт, Бэк/)
  const accepted = goalResult(goalRoot({ state: 'done', goalState: { phase: 'accepted', version: 1, agreement: AGREEMENT, rounds: 1 } }), [front, back], NAMES)
  assert.match(accepted, /Дело принято/)
  const waiting = goalResult(goalRoot({ state: 'done', goalState: { phase: 'accept', version: 1, agreement: AGREEMENT, rounds: 1 } }), [front, { ...back, state: 'done' }], NAMES)
  assert.match(waiting, /Ждёт приёмки/)
  assert.match(waiting, /«Фронт»: готова/)
})

test('goalHandover lists each part with its crew, project, copy place and prefixed lost paths', () => {
  const p1 = task({ id: 'p1', crew: 'front', project: '/work/site', copy: { to: 'branch', branch: 'task-p1' } })
  const p2 = task({ id: 'p2', crew: 'back', project: '/work/api', copy: { to: 'folder' } })
  const files = [{ path: 'site/people.ts', kind: 'changed' as const, added: 12, removed: 2 }]
  const result = goalHandover(goalRoot(), [
    { task: p1, files, along: ['.env'], lost: [{ path: 'out.log', why: 'в папке уже есть своё' }], unknown: undefined },
    { task: p2, lost: [{ path: 'data/users.json', why: 'git это не хранит' }] },
  ], NAMES)
  assert.deepEqual(result, {
    parts: [
      {
        task: 'p1', crew: 'front', crewName: 'Фронт', project: '/work/site', to: 'branch', branch: 'task-p1',
        files, along: ['.env'], lost: [{ path: 'p1:out.log', why: 'в папке уже есть своё' }],
      },
      {
        task: 'p2', crew: 'back', crewName: 'Бэк', project: '/work/api', to: 'folder',
        along: [], lost: [{ path: 'p2:data/users.json', why: 'git это не хранит' }],
      },
    ],
  })
})

test('Task and RunRequest accept the optional goal fields without changing ordinary tasks', () => {
  const state: GoalState = { phase: 'agree', version: 0, rounds: 0 }
  const goal = task({ id: 'g2', mode: 'goal', crews: ['front', 'back'], goalState: state })
  const part = task({ id: 'g2-p', goal: 'g2', agreed: 'Договорённость', step: 'agree' })
  const request: Pick<RunRequest, 'reads'> = { reads: ['/work/one', '/work/two'] }
  assert.deepEqual([goal.mode, goal.crews, goal.goalState], ['goal', ['front', 'back'], state])
  assert.deepEqual([part.goal, part.agreed, part.step], ['g2', 'Договорённость', 'agree'])
  assert.equal(request.reads?.length, 2)
  assert.equal('goal' in task({ id: 'plain' }), false)
})
