import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ensureToken, startServer } from '../src/server.ts'
import type { Deps } from '../src/server.ts'
import { DONE, end, folder, say, sleep, world } from './world.ts'
import type { Script } from './world.ts'
import type { Task } from '../src/types.ts'

const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'

const AGREEMENT = {
  text: 'Сайт берёт людей у сервера по GET /people.',
  examples: ['GET /people -> []'],
  parts: [
    { crew: 'front', title: 'Страница', text: 'Покажи людей', after: [] },
    { crew: 'back', title: 'Сервер', text: 'Отдай людей', after: [1] },
  ],
  done: ['Сайт показывает людей с сервера'],
}
const AGREEMENT_2 = { ...AGREEMENT, text: 'Сайт берёт людей у сервера по GET /api/people.' }
const PLAN = json({ steps: [{ who: 'Мастер', title: 'Сделай', text: 'Сделай часть', after: [] }], done: ['Часть сделана'], review: false })
const FINE = json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })

const unused = async function* () { yield* [] }

function goalScript(onAgree?: (call: number) => object): Script {
  let agree = 0
  return function* (request) {
    const prompt = request.prompt, dir = request.dir
    if (prompt.includes('Прочитай все проекты и напиши договорённость')) {
      agree++
      yield say(json((onAgree ?? (() => AGREEMENT))(agree)))
      yield end
      return
    }
    if (prompt.includes('Проверь все части вместе')) { yield say(json({ criteria: [{ n: 1, met: 'yes', how: 'проверил' }], findings: [] })); yield end; return }
    if (prompt.startsWith('Ты ведущий команды')) { yield say(PLAN); yield end; return }
    if (prompt.startsWith('Ты проверяющий')) { yield say(FINE); yield end; return }
    writeFileSync(join(dir, 'result.txt'), 'сделано\n')
    yield* DONE
  }
}

function serverOf(w: ReturnType<typeof world>) {
  return startServer({ store: w.store, health: w.health, runner: w.runner, engine: { run: unused }, protocols: { chat: {}, responses: {}, messages: {} }, callUpstream: unused } as unknown as Deps, { port: 0 })
}

function caller(port: number) {
  const token = ensureToken()
  return async (method: string, path: string, body?: unknown, key = token) => {
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { ...(key && { authorization: `Bearer ${key}` }), ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    return { status: answer.status, body: await answer.json() as any }
  }
}

async function waitFor<T>(what: () => T | undefined, timeout = 20_000): Promise<T> {
  for (const until = Date.now() + timeout; Date.now() < until;) {
    const value = what()
    if (value !== undefined) return value
    await sleep(5)
  }
  assert.fail('did not wait')
}

test('POST /api/goals rejects bad crews with plain Russian errors and creates nothing', async t => {
  const dirA = folder(), dirB = folder(), dirNoGit = folder(false), dirWork = folder()
  const dirNested = join(dirA, 'inside')
  mkdirSync(dirNested)
  const w = world({ ai: goalScript() }, {
    teams: { default: ['ai'] },
    roles: { lead: { agents: ['ai'] }, builder: { agents: ['ai'] }, reviewer: { agents: ['ai'] } },
    projects: { [dirWork]: { work: true } },
    crews: {
      front: { name: 'Фронт', project: dirA }, back: { name: 'Бэк', project: dirB },
      twin: { name: 'Двойник', project: dirA }, plain: { name: 'Без git', project: dirNoGit }, secret: { name: 'Рабочая', project: dirWork },
      nested: { name: 'Вложенная', project: dirNested },
    },
  })
  w.runner.start()
  const server = await serverOf(w)
  t.after(() => server.close())
  const call = caller(server.port)
  const goal = 'Сделай общее дело'
  const cases: [unknown, RegExp][] = [
    [[], /от 2 до 4/], [['front'], /от 2 до 4/], [['front', 'back', 'twin', 'plain', 'secret'], /от 2 до 4/],
    [['front', 'Фронт'], /дважды/], [['front', 'нет такой'], /неизвестная команда/],
    [['front', 'twin'], /одной папке/], [['front', 'plain'], /без git/], [['front', 'secret'], /рабочем проекте/], [['front', 'nested'], /вложены друг в друга/],
  ]
  for (const [crews, expected] of cases) {
    const answer = await call('POST', '/api/goals', { crews, goal })
    assert.equal(answer.status, 400, JSON.stringify(crews))
    assert.match(answer.body.error.message, expected)
  }
  const empty = await call('POST', '/api/goals', { crews: ['front', 'back'], goal: '   ' })
  assert.equal(empty.status, 400)
  assert.match(empty.body.error.message, /пустое/)
  assert.equal(w.store.listTasks({ top: true }).length, 0)
})

test('a goal over HTTP is on Graph.goals and on the board, not a task of a crew, and is edited, read and accepted by id', async t => {
  const dirA = folder(), dirB = folder()
  const w = world({ ai: goalScript(call => call === 1 ? AGREEMENT : AGREEMENT_2) }, {
    teams: { default: ['ai'] },
    roles: { lead: { agents: ['ai'] }, builder: { agents: ['ai'] }, reviewer: { agents: ['ai'] } },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
    },
  })
  w.runner.start()
  const server = await serverOf(w)
  t.after(() => server.close())
  const call = caller(server.port)

  const created = await call('POST', '/api/goals', { crews: ['Фронт', 'back'], goal: 'Сайт должен показывать людей с сервера' })
  assert.equal(created.status, 200)
  const id = created.body.id as string
  await waitFor(() => { const task = w.store.getTask(id); return task?.state === 'done' && task.goalState?.phase === 'accept' ? task : undefined })

  const graph = (await call('GET', '/api/graph')).body
  const view = graph.goals.find((item: any) => item.id === id)
  assert.ok(view)
  for (const key of ['id', 'text', 'crews', 'state', 'line', 'agreement', 'parts', 'joint', 'accept', 'awaits', 'round', 'at']) assert.ok(key in view, key)
  assert.deepEqual(view.crews, ['front', 'back'])
  assert.equal(view.parts.length, 2)
  assert.ok(graph.crews.every((crew: any) => crew.task?.id !== id && crew.inbox.every((one: any) => one.id !== id)))
  assert.ok(graph.attention.every((item: any) => item.task !== id))

  const pageUrl = (await call('POST', '/api/ui', {})).body.url as string
  const pageToken = (await call('POST', '/ui/login', { code: pageUrl.split('#')[1] }, '')).body.token as string
  const board = (await call('GET', '/api/board', undefined, pageToken)).body.rows as { id: string, goal?: true }[]
  const parts = w.store.goalParts(id)
  assert.equal(board.find(row => row.id === id)?.goal, true, 'the goal has a row of its own on the board')
  assert.ok(parts.every(part => board.some(row => row.id === part.id)), 'parts are ordinary tasks of their crews')

  const one = (await call('GET', `/api/tasks/${id}`)).body.task
  assert.equal(one.mode, 'goal')
  assert.equal(one.goalState.phase, 'accept')
  const result = (await call('GET', `/api/tasks/${id}/result`)).body
  assert.equal(result.awaits, 'accept')
  assert.match(result.note, /приёмки/)
  assert.equal(result.goal.id, id)
  assert.equal(result.steps.length, 2)
  assert.ok(result.steps.every((step: any) => parts.some(part => part.id === step.id)))
  for (const step of result.steps) {
    for (const key of ['id', 'who', 'crew', 'title', 'state', 'result']) assert.ok(key in step, key)
  }
  assert.deepEqual(result.steps.map((step: any) => step.crew).sort(), ['back', 'front'])

  const card = (await call('GET', `/api/tasks/${id}/handover`)).body
  assert.equal(card.goal.parts.length, 2)
  for (const part of card.goal.parts) {
    for (const key of ['task', 'crew', 'crewName', 'project', 'to', 'files', 'along', 'lost']) assert.ok(key in part, key)
  }

  // Owner edits the agreement through say: it becomes version 2, then accept works.
  const said = await call('POST', `/api/tasks/${id}/say`, { text: 'Теперь адрес GET /api/people' })
  assert.equal(said.status, 200)
  const edited = await waitFor(() => { const task = w.store.getTask(id); return task?.goalState?.version === 2 && task.goalState.phase === 'accept' && task.state === 'done' ? task : undefined })
  assert.equal(edited.goalState?.agreement?.text, AGREEMENT_2.text)

  const accepted = await call('POST', `/api/tasks/${id}/accept`, { agreed: [] })
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  assert.equal(accepted.body.task.goalState.phase, 'accepted')
  assert.equal(existsSync(join(dirA, 'result.txt')) && existsSync(join(dirB, 'result.txt')), true)
  const rejected = await call('POST', `/api/tasks/${id}/reject`, {})
  assert.equal(rejected.status, 409)
  assert.match(rejected.body.error.message, /принято/)
})

test('the page may create a goal: POST /api/goals is not forbidden for its token', async t => {
  const dirA = folder(), dirB = folder()
  const w = world({ ai: goalScript() }, {
    teams: { default: ['ai'] },
    roles: { lead: { agents: ['ai'] }, builder: { agents: ['ai'] }, reviewer: { agents: ['ai'] } },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
    },
  })
  const server = await serverOf(w)
  t.after(() => server.close())
  const call = caller(server.port)
  const pageUrl = (await call('POST', '/api/ui', {})).body.url as string
  const pageToken = (await call('POST', '/ui/login', { code: pageUrl.split('#')[1] }, '')).body.token as string
  const refused = await call('POST', '/api/goals', { crews: ['front'], goal: 'Сайт показывает людей' }, pageToken)
  assert.equal(refused.status, 400, JSON.stringify(refused.body))
  assert.match(refused.body.error.message, /от 2 до 4/)
  const created = await call('POST', '/api/goals', { crews: ['front', 'back'], goal: 'Сайт показывает людей' }, pageToken)
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(created.body.mode, 'goal')
})

test('POST /api/tasks/:id/reject over HTTP rejects the whole goal and leaves projects as they were', async t => {
  const dirA = folder(), dirB = folder()
  const w = world({ ai: goalScript() }, {
    teams: { default: ['ai'] },
    roles: { lead: { agents: ['ai'] }, builder: { agents: ['ai'] }, reviewer: { agents: ['ai'] } },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
    },
  })
  w.runner.start()
  const server = await serverOf(w)
  t.after(() => server.close())
  const call = caller(server.port)
  const { body } = await call('POST', '/api/goals', { crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const id = body.id as string
  await waitFor(() => { const task = w.store.getTask(id); return task?.state === 'done' && task.goalState?.phase === 'accept' ? task : undefined })
  const rejected = await call('POST', `/api/tasks/${id}/reject`, {})
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body))
  assert.equal(rejected.body.task.goalState.phase, 'rejected')
  assert.equal(rejected.body.task.state, 'stopped')
  assert.equal(existsSync(join(dirA, 'result.txt')) || existsSync(join(dirB, 'result.txt')), false)
})
