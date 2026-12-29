import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canvas, changeCanvas, direct } from '../src/studio.ts'
import type { Deps } from '../src/server.ts'
import { world, folder, DONE } from './world.ts'

function office() {
  const crews = { front: { name: 'Сайт', project: folder() }, api: { name: 'Сервер', project: folder() } }
  const w = world({ dev: () => DONE }, { crews })
  return { ...w, deps: w as unknown as Deps }
}

test('planning is read-only and the edited parts become the tasks of the stated crews', async () => {
  const { deps, store, runner } = office()
  const input = { goal: 'Сайт обновить; Сервер проверить', crews: ['front','api'], budget: 4 }
  const draft = await direct(deps, input)
  assert.equal(draft.parts.length, 2)
  assert.equal(store.listTasks().length, 0)
  draft.parts[0].task = 'Проверить страницу'
  const start = await direct(deps, { ...draft, crews: input.crews, run: true })
  assert.ok('id' in start && start.id)
  const root = store.getTask(start.id)!
  assert.equal(root.goalState?.phase, 'parts')
  const parts = store.goalParts(root.id)
  assert.deepEqual(parts.map(p => p.prompt).sort(), draft.parts.map(p => p.task).sort())
  const step = store.steps(parts[0].id)[0]
  assert.equal(runner.mayPay(step.id), true)
  store.startLeg({ task: step.id, agent: 'dev', startedAt: Date.now(), cost: { usd: 2 } })
  assert.equal(runner.mayPay(step.id), false)
  const second = store.steps(parts[1].id)[0]
  assert.equal(runner.mayPay(second.id), true)
  store.startLeg({ task: step.id, agent: 'dev', startedAt: Date.now(), cost: { usd: 2 } })
  assert.equal(runner.mayPay(second.id), false)
})
test('an oversized share or unknown team never starts even one task', async () => {
  const { deps, store } = office()
  const input = { goal: 'Обновить', crews: ['front'], budget: 3, run: true }
  for (const part of [{ crew: 'front', budget: 4 }, { crew: 'api', budget: 2 }, { crew: 'front', budget: -1 }]) {
    await assert.rejects(direct(deps, { ...input, parts: [{ ...part, task: 'Задача' }] }))
  }
  assert.equal(store.listTasks().length, 0)
  const single = await direct(deps, input)
  assert.equal(store.listTasks({ top: true }).length, 1)
  assert.ok('id' in single && single.id)
  assert.equal(store.getTask(single.id)?.mission?.budget, 3)
})
test('documents, edits and positions are scoped to a crew and stale moves are rejected', () => {
  const { store } = office()
  const crew = 'front'
  const note = changeCanvas(store, { crew, title: 'Вопрос', text: 'Проверить оплату' })
  assert.ok('id' in note)
  changeCanvas(store, { crew, id: note.id, x: -442, y: 58, updatedAt: note.updatedAt })
  assert.throws(() => changeCanvas(store, { ...note, text: 'Старый текст' }))
  assert.throws(() => changeCanvas(store, { crew: 'api', id: note.id, text: 'Другая команда' }))
  assert.equal(canvas(store, crew)[0].x, -442)
  assert.equal(canvas(store, crew)[0].text, 'Проверить оплату')
  assert.equal(canvas(store, 'api').length, 0)
  assert.throws(() => changeCanvas(store, { crew, id: 'crew:api', x: 9 }))
  assert.throws(() => changeCanvas(store, { crew, id: 'crew:front', x: Infinity }))
  changeCanvas(store, {}, note.id)
  assert.equal(canvas(store).length, 0)
})
