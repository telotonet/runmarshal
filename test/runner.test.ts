import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { classifyText } from '../src/classify.ts'
import { updateConfig } from '../src/config.ts'
import { buildPrompt } from '../src/handoff.ts'
import { Runner } from '../src/runner.ts'
import type { AgentEvent, RunRequest, TaskState } from '../src/types.ts'
import { DONE, end, failed, folder, hang, HOUR, MINUTE, say, skipWaiting, sleep, temp, world, worlds } from './world.ts'
import type { Script } from './world.ts'

test('quota on the first agent: the second one gets the journal and finishes', async () => {
  const dir = folder()
  const w = world({
    opus: function* () {
      yield { type: 'session', id: 's1' }
      yield say('Нашёл причину: опечатка в a.txt')
      yield { type: 'tool', id: '1', name: 'Bash', summary: 'npm test' }
      writeFileSync(join(dir, 'a.txt'), 'half done\n')
      yield { type: 'tool_end', id: '1', ok: false, output: '3 failed sk-abcdefgh12345678' }
      yield failed('quota', '5-hour limit reached', { resetAt: Date.now() + 2 * HOUR })
    },
    codex: () => DONE,
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'Исправить опечатку' })
  const task = await w.until(id, 'done')
  assert.equal(task.note, 'Сделал.')
  assert.deepEqual(w.calls.map(call => call.agent), ['opus', 'codex'])
  for (const part of ['Исправить опечатку', 'Нашёл причину', 'npm test', '3 failed', '+half done', 'кончился лимит 5 часов']) {
    assert.ok(w.calls[1].prompt.includes(part), part)
  }
  assert.doesNotMatch(w.calls[1].prompt, /sk-abc/)
  assert.match(w.switches()[0], /^opus → codex: кончился лимит 5 часов, сброс /)
  assert.equal(w.store.getHealth('account:opus')!.state, 'down')
  assert.equal(w.store.getHealth('agent:opus'), undefined)
  const legs = w.store.legs(id)
  assert.deepEqual(legs.map(leg => leg.outcome), ['failed', 'done'])
  assert.ok(legs[0].snapshot)
  assert.equal(legs[1].snapshot, legs[0].snapshot)
  assert.equal(w.notes.length, 1)
  assert.match(w.notes[0], /^Готово: /)
})

test('a note about a pause calls an AI by its name', async () => {
  const w = world({ opus: () => [failed('quota', 'weekly limit', { resetAt: Date.now() + 3 * HOUR })] }, { agents: { opus: { type: 'claude', name: 'Опус' } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  assert.match((await w.until(id, 'waiting')).note!, /первым вернётся Опус/)
})

test('everybody is down: one notification, then the task wakes up by itself', async () => {
  const w = world({
    opus: (_, call) => call === 1 ? [failed('quota', 'weekly limit', { resetAt: Date.now() + 3 * HOUR })] : DONE,
    codex: () => [failed('billing', 'no credits', { resetAt: Date.now() + 9 * HOUR })],
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  const task = await w.until(id, 'waiting')
  assert.match(task.note!, /первым вернётся opus .*кончился недельный лимит/)
  assert.ok(Math.abs(task.wakeAt! - Date.now() - 3 * HOUR) < 10_000)
  await sleep(100)
  assert.equal(w.calls.length, 2)
  assert.equal(w.notes.length, 1)
  assert.match(w.notes[0], /^Ждёт: /)
  w.clock.skew = 3 * HOUR + MINUTE
  await w.until(id, 'done')
  assert.equal(w.calls[2].agent, 'opus')
  assert.ok(w.store.events(50).some(event => event.kind === 'up'))
})

test('a waiting task survives a restart of the daemon', async () => {
  const first = world({ opus: () => [failed('quota', 'limit', { resetAt: Date.now() + HOUR })] })
  first.runner.start()
  const { id } = first.runner.submit({ dir: folder(), prompt: 'x' })
  await first.until(id, 'waiting')
  await first.runner.close()
  const second = world({ opus: () => DONE }, {}, first)
  second.runner.start()
  await sleep(60)
  assert.equal(second.store.getTask(id)!.state, 'waiting')
  second.clock.skew = 2 * HOUR
  await second.until(id, 'done')
})

test('a failed check sends the same agent back with the output', async () => {
  const dir = folder()
  const w = world({
    opus: function* (_, call) {
      yield { type: 'session', id: 's1' }
      if (call === 2) writeFileSync(join(dir, 'ready'), '')
      yield* DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x', check: 'echo looking; test -f ready' })
  await w.until(id, 'done')
  assert.equal(w.calls.length, 2)
  assert.equal(w.calls[1].resume, 's1')
  assert.match(w.calls[1].prompt, /Проверка «echo looking; test -f ready» не прошла: код 1\nlooking/)
})

test('a check that never passes ends with the owner, not with success', async () => {
  const w = world({ opus: () => DONE })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x', check: 'false' })
  const task = await w.until(id, 'stopped')
  assert.match(task.note!, /не проходит/)
  assert.equal(w.calls.length, 5)
})

test('a silent agent is replaced, an open tool call gets more patience', async () => {
  const w = world({
    opus: hang,
    codex: async function* () {
      yield { type: 'tool', id: 't', name: 'Bash', summary: 'long build' }
      await sleep(400)
      yield { type: 'tool_end', id: 't', ok: true }
      yield* DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.until(id, 'done')
  assert.deepEqual(w.calls.map(call => call.agent), ['opus', 'codex'])
  assert.equal(w.store.legs(id)[0].failure!.kind, 'timeout')
  assert.equal(w.store.getHealth('agent:opus')!.state, 'down')
})

test('an agent that returns resumes its own session with the news only', async () => {
  const w = world({
    opus: function* (_, call) {
      yield { type: 'session', id: 'own' }
      yield { type: 'tool', id: '1', name: 'Read', summary: 'a.txt' }
      yield* call === 1 ? [failed('rate', 'slow down', { scope: 'model' })] : DONE
    },
    codex: function* () {
      yield { type: 'tool', id: '1', name: 'shell', summary: 'make world' }
      yield say('Починил половину')
      w.clock.skew = HOUR
      yield failed('crash', 'exit 1')
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'Большая задача' })
  await w.until(id, 'done')
  assert.deepEqual(w.calls.map(call => [call.agent, call.resume]), [['opus', undefined], ['codex', undefined], ['opus', 'own']])
  assert.match(w.calls[2].prompt, /Починил половину/)
  assert.match(w.calls[2].prompt, /make world/)
  assert.doesNotMatch(w.calls[2].prompt, /Большая задача|a\.txt/)
})

test('a request over the allowance of a minute is taken by another agent, and the session stays', async () => {
  const text = 'API Error: 413 Request too large for model `stone` on tokens per minute (TPM): Limit 8000, Requested 18119'
  const w = world({
    opus: (_, call) => call === 1 ? [{ type: 'session', id: 'own' }, say('вроде всё'), end] : [{ type: 'end', failure: classifyText(text) }],
    codex: () => DONE,
  })
  w.runner.start()
  const { id } = await w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.until(id, 'done')
  assert.deepEqual(w.store.legs(id).map(({ agent }) => agent), ['opus', 'opus', 'codex'])
  assert.equal(w.store.legs(id)[0].session, 'own')
  assert.equal(w.health.until(['agent:opus', 'account:opus']), undefined)
})

test('a lost session means a fresh start of the same agent, without punishment', async () => {
  const w = world({
    opus: function* (request, call) {
      if (request.resume) return yield failed('unknown', 'No conversation found with session ID: s1', { scope: 'model' })
      yield { type: 'session', id: `s${call}` }
      yield* call === 1 ? [say('ещё не всё\nBATON: CONTINUE'), end] : DONE
    },
    codex: () => DONE,
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'Большая задача' })
  await w.until(id, 'done')
  assert.deepEqual(w.calls.map(call => [call.agent, call.resume]), [['opus', undefined], ['opus', 's1'], ['opus', undefined]])
  assert.match(w.calls[2].prompt, /Большая задача[\s\S]*ещё не всё/)
  assert.notEqual(w.store.getHealth('agent:opus')?.state, 'down')
})

test('an agent that never confirms is nudged three times', async () => {
  const w = world({ opus: () => [{ type: 'session', id: 's' }, say('вроде всё'), end] })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  const task = await w.until(id, 'done')
  assert.equal(task.note, 'агент не подтвердил завершение')
  assert.match(w.notes[0], /^Проверьте результат: /)
  assert.equal(w.calls.length, 4)
})

test('progress resets the nudges, maxLegs stops the task, resume gives a new allowance', async () => {
  const dir = folder()
  let finish = false
  const w = world({
    opus: function* (_, call) {
      writeFileSync(join(dir, 'a.txt'), `step ${call}\n`)
      yield* finish ? DONE : [say('BATON: CONTINUE'), end]
    },
  }, { maxLegs: 6 })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  assert.match((await w.until(id, 'stopped')).note!, /предел: попыток на задачу 6/)
  assert.equal(w.calls.length, 6)
  finish = true
  w.runner.resume(id)
  await w.until(id, 'done')
  assert.equal(w.calls.length, 7)
})

test('three crashes of every agent fail the task', async () => {
  const w = world({ opus: () => [failed('crash', 'boom')], codex: () => [failed('request', 'bad', { scope: 'none' })] })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  const ticking = skipWaiting(w, id)
  const task = await w.until(id, 'failed')
  clearInterval(ticking)
  assert.match(task.note!, /все агенты падают/)
  for (const agent of ['opus', 'codex']) assert.ok(w.calls.filter(call => call.agent === agent).length >= 3)
  assert.equal(w.store.getHealth('agent:codex'), undefined)
})

test('crashes of one agent and refusals of another do not kill the task', async () => {
  const w = world({
    opus: (_, call) => call < 9 ? [failed('network', 'offline')] : DONE,
    codex: () => [failed('crash', 'boom')],
  }, { maxLegs: 5 })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  const ticking = skipWaiting(w, id)
  await w.until(id, 'done').finally(() => clearInterval(ticking))
  assert.ok(w.calls.filter(call => call.agent === 'codex').length >= 3)
})

test('blocked stops the task with the reason, an answer continues it', async () => {
  const w = world({ opus: (_, call) => call === 1 ? [say('BATON: BLOCKED нужен доступ к базе'), end] : DONE })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  assert.equal((await w.until(id, 'stopped')).note, 'нужен доступ к базе')
  assert.match(w.notes[0], /^Нужно ваше решение: .*\nнужен доступ к базе/)
  w.runner.say(id, 'доступ выдал')
  await w.until(id, 'done')
  assert.match(w.calls[1].prompt, /доступ выдал/)
})

test('a message during the leg does not interrupt it and gets one more leg', async () => {
  const w = world({
    opus: function* (_, call) {
      if (call === 1) w.runner.say(id, 'и добавь тест')
      yield* DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.until(id, 'done')
  assert.equal(w.calls.length, 2)
  assert.match(w.calls[1].prompt, /и добавь тест/)
})

test('switch hands the task over without punishing the agent', async () => {
  const w = world({ opus: hang, codex: hang, glm: () => DONE })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.seen(1)
  w.runner.switch(id)
  await w.seen(2)
  w.runner.switch(id, 'glm')
  await w.until(id, 'done')
  assert.deepEqual(w.calls.map(call => call.agent), ['opus', 'codex', 'glm'])
  assert.deepEqual(w.switches(), ['opus → codex: по просьбе владельца', 'codex → glm: по просьбе владельца'])
  assert.equal(w.store.getHealth('agent:opus'), undefined)
  assert.throws(() => w.runner.switch(id, 'nobody'), /нет агента nobody/)
})

test('stop aborts the agent and frees the folder, resume goes on', async () => {
  const dir = folder()
  const w = world({ opus: (request, call) => call === 1 ? hang(request) : DONE })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  await w.seen(1)
  assert.equal(w.runner.stop(id).state, 'stopped')
  assert.equal(w.calls[0].signal.aborted, true)
  while (!w.store.legs(id)[0].outcome) await sleep(5)
  assert.equal(w.store.legs(id)[0].outcome, 'stopped')
  assert.equal(w.store.getTask(id)!.state, 'stopped')
  w.runner.resume(id)
  await w.until(id, 'done')
  assert.equal(w.notes.length, 1)
})

test('one folder is worked on by one task at a time, maxParallel holds for the rest', async () => {
  let now = 0
  let most = 0
  const busy = new Set<string>()
  const w = world({
    opus: async function* (request) {
      assert.ok(!busy.has(request.dir))
      busy.add(request.dir)
      most = Math.max(most, ++now)
      await sleep(40)
      now--
      busy.delete(request.dir)
      yield* DONE
    },
  }, { maxParallel: 2 })
  w.runner.start()
  const [a, b, c] = [folder(), folder(), folder()]
  const ids = [a, a, b, c].map(dir => w.runner.submit({ dir, prompt: 'x' }).id)
  assert.deepEqual(ids.map(id => w.store.getTask(id)!.state), ['running', 'queued', 'running', 'queued'])
  for (const id of ids) await w.until(id, 'done')
  assert.equal(most, 2)
})

test('a restart closes the interrupted leg and continues the same session', async () => {
  const first = world({ opus: hang })
  first.runner.start()
  const { id } = first.runner.submit({ dir: folder(), prompt: 'x' })
  await first.seen(1)
  await sleep(20)
  await first.runner.close()
  assert.equal(first.store.getTask(id)!.state, 'running')

  const second = world({ opus: () => DONE }, {}, first)
  second.runner.start()
  await second.until(id, 'done')
  const [leg] = second.store.legs(id)
  assert.deepEqual([leg.outcome, leg.failure!.kind, leg.failure!.message], ['failed', 'crash', 'baton перезапущен'])
  assert.equal(second.calls[0].resume, 'h')
  assert.equal(second.store.getHealth('agent:opus')?.state, 'ok')
})

test('a service that always says "in a second" is asked less and less often', async () => {
  const dir = folder()
  const refused: number[] = []
  const w = world({
    opus: (_, call) => {
      refused.push(Date.now() + w.clock.skew)
      return call > 12 ? DONE : [failed('rate', 'Try again in 1s', { resetAt: Date.now() + w.clock.skew + 1000 })]
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir, prompt: 'x' })
  const skipping = skipWaiting(w, id)
  const ticking = setInterval(() => w.runner.tick(), 5)
  try {
    await w.until(id, 'done')
  } finally {
    clearInterval(skipping)
    clearInterval(ticking)
  }
  const pauses = refused.slice(1).map((at, index) => at - refused[index])
  assert.ok(pauses[0] < MINUTE && pauses.at(-1)! >= 10 * MINUTE, pauses.join())
})

test('login is asked for once per outage', async () => {
  const w = world({ opus: () => [failed('auth', 'Not logged in')], codex: () => DONE })
  w.runner.start()
  for (let i = 0; i < 2; i++) {
    await w.until(w.runner.submit({ dir: folder(), prompt: 'x' }).id, 'done')
    w.clock.skew += HOUR
  }
  assert.equal(w.calls.filter(call => call.agent === 'opus').length, 2)
  assert.deepEqual(w.notes.filter(text => text.startsWith('Нужно войти')), ['Нужно войти заново: opus. Затем: baton heal opus'])
})

test('one wallet: a limit stops both programs, a sign-in only its own', async () => {
  const agents = { codex: { type: 'codex' }, gpt: { type: 'opencode', model: 'openai/gpt-6-luna' }, last: { type: 'command', command: ['x'] } }
  const go = async (failure: AgentEvent) => {
    const w = world({ codex: () => [failure], gpt: () => DONE, last: () => DONE }, { agents })
    w.runner.start()
    await w.until(w.runner.submit({ dir: folder(), prompt: 'x' }).id, 'done')
    return w
  }
  assert.deepEqual((await go(failed('quota', 'weekly limit', { resetAt: Date.now() + HOUR }))).calls.map(call => call.agent), ['codex', 'last'])
  const w = await go(failed('auth', 'Not logged in'))
  assert.deepEqual(w.calls.map(call => call.agent), ['codex', 'gpt'])
  assert.deepEqual(w.notes.slice(0, 1), ['codex: Нужен вход. Скажите своему агенту «войди в Codex» и подтвердите в браузере. Дальше baton продолжит сам'])
  assert.equal(w.health.available(['login:codex']), false)
  w.runner.heal('agent:codex')
  assert.equal(w.health.available(['login:codex']), true)
})

test('nobody waits for a sign-in while somebody else will be back by himself', async () => {
  const w = world({ opus: () => DONE, codex: () => DONE })
  w.health.mark('login:opus', 'Нужен вход', 10 * MINUTE)
  w.health.fail('account:codex', { kind: 'quota', message: 'limit', scope: 'provider', resetAt: Date.now() + 2 * HOUR })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  const task = await w.until(id, 'waiting')
  assert.match(task.note!, /первым вернётся codex/)
  assert.ok(task.wakeAt! > Date.now() + HOUR)
  w.health.heal('login:opus')
  w.runner.tick()
  await w.until(id, 'done')
  assert.deepEqual(w.calls.map(call => call.agent), ['opus'])

  const all = world({ opus: () => DONE }, { agents: { opus: { type: 'claude', name: 'Opus' } } })
  all.health.mark('login:claude', 'Нужен вход', 10 * MINUTE)
  all.runner.start()
  const waiting = await all.until(all.runner.submit({ dir: folder(), prompt: 'x' }).id, 'waiting')
  assert.match(waiting.note!, /недоступны\. Opus: Нужен вход\. Скажите своему агенту «войди в Claude»/)
})

test('order: the asked agent first, nearly used limits last, foreign agents never', async () => {
  const dir = folder()
  const scripts = { opus: () => DONE, codex: () => DONE, glm: () => DONE, off: () => DONE }
  const w = world(scripts, {
    agents: Object.fromEntries(Object.keys(scripts).map(name => [name, { type: 'command', command: ['x'], account: name, enabled: name !== 'off' }])),
    teams: { default: ['off', 'ghost', 'glm', 'opus', 'codex'] }, projects: { [dir]: { allow: ['opus', 'codex'] } },
  })
  w.runner.start()
  const work = async (first?: string) => {
    await w.until(w.runner.submit({ dir, prompt: 'x', first }).id, 'done')
    return w.calls.at(-1)!.agent
  }
  assert.equal(await work(), 'opus')
  assert.equal(await work('codex'), 'codex')
  w.store.putLimits('opus', [{ name: '5h', used: 0.99, resetAt: Date.now() + HOUR }])
  assert.equal(await work(), 'codex')
  w.store.putLimits('codex', [{ name: '5h', used: 1, resetAt: Date.now() + HOUR }])
  assert.equal(await work(), 'opus')
  assert.throws(() => w.runner.submit({ dir, prompt: 'x', first: 'glm' }), /нельзя работать с этим проектом/)
})

test('a worktree task leaves the project folder alone, a plain folder works without git', async () => {
  const dir = folder()
  const w = world({
    opus: function* (request) {
      writeFileSync(join(request.dir, 'result'), 'x')
      yield* DONE
    },
  })
  w.runner.start()
  const task = await w.until(w.runner.submit({ dir, prompt: 'x', worktree: true }).id, 'done')
  assert.notEqual(task.dir, dir)
  assert.ok(existsSync(join(task.dir, 'result')) && !existsSync(join(dir, 'result')))
  assert.equal(readFileSync(join(task.dir, 'a.txt'), 'utf8'), 'one\n')

  const plain = folder(false)
  const other = await w.until(w.runner.submit({ dir: plain, prompt: 'x' }).id, 'done')
  assert.equal(w.store.legs(other.id)[0].snapshot, undefined)
  assert.throws(() => w.runner.submit({ dir: plain, prompt: 'x', worktree: true }), /не git-репозиторий/)
  assert.throws(() => w.runner.submit({ dir: join(temp, 'nowhere'), prompt: 'x' }), /нет папки/)
  const count = w.store.listTasks().length
  assert.throws(() => w.runner.submit({ dir, prompt: 'x', seed: null as any }))
  assert.equal(w.store.listTasks().length, count, 'a refused request leaves no task')
})

test('an interactive session is handed to the first agent', async () => {
  const w = world({ opus: () => DONE })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'Продолжить', seed: [{ at: 1, leg: 0, agent: 'claude', kind: 'text', text: 'успел сделать форму' }] })
  await w.until(id, 'done')
  assert.match(w.calls[0].prompt, /начатую в другой сессии[\s\S]*успел сделать форму/)
})

test('without git the word of the agent counts, with git a standstill goes to the owner', async () => {
  const steps: Script = (_, call) => call < 8 ? [say('BATON: CONTINUE'), end] : DONE
  const w = world({ opus: steps, codex: steps })
  w.runner.start()
  const plain = w.runner.submit({ dir: folder(false), prompt: 'x' })
  await w.until(plain.id, 'done')
  assert.equal(w.calls.length, 8)
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x', first: 'codex' })
  assert.match((await w.until(id, 'stopped')).note!, /работа не закончена, а файлы не меняются/)
  assert.equal(w.calls.length, 12)
  assert.match(w.notes.at(-1)!, /^Нужно ваше решение: /)
})

test('an agent that reports tools only when they end is not taken for a hung one', async () => {
  const w = world({
    opus: async function* () {
      await sleep(400)
      yield* DONE
    },
  }, { agents: { opus: { type: 'opencode' } } })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.until(id, 'done')
  assert.equal(w.calls.length, 1)
})

test('tasks in one repository take turns, whatever folder they were started from', async () => {
  const dir = folder()
  for (const name of ['a', 'b']) mkdirSync(join(dir, name))
  const plain = folder(false)
  mkdirSync(join(plain, 'sub'))
  const w = world({ opus: hang }, { maxParallel: 9 })
  w.runner.start()
  const states = [join(dir, 'a'), join(dir, 'b'), dir, join(plain, 'sub'), plain, folder()].map(dir => w.runner.submit({ dir, prompt: 'x' }).state)
  assert.deepEqual(states, ['running', 'queued', 'queued', 'running', 'queued', 'running'])
  assert.equal(w.runner.submit({ dir, prompt: 'x', worktree: true }).state, 'running')
})

test('a worktree that is not made yet does not count as a part of the folder around it', async () => {
  execFileSync('git', ['init', '-q'], { cwd: temp })
  try {
    const dir = folder()
    const w = world({ opus: hang })
    w.runner.start()
    const states = [true, true, false].map(worktree => w.runner.submit({ dir, prompt: 'x', worktree }).state)
    assert.deepEqual(states, ['running', 'running', 'running'])
  } finally {
    rmSync(join(temp, '.git'), { recursive: true })
  }
})

test('a leg that began before the account met its limit does not lift the pause', async () => {
  const w = world({
    opus: function* () {
      w.clock.skew += 1000
      w.health.fail('account:opus', { kind: 'quota', message: 'limit', scope: 'provider', resetAt: Date.now() + HOUR })
      yield* DONE
    },
  })
  w.runner.start()
  await w.until(w.runner.submit({ dir: folder(), prompt: 'x' }).id, 'done')
  assert.equal(w.store.getHealth('account:opus')!.state, 'down')
  assert.equal(w.store.getHealth('agent:opus')!.state, 'ok')
})

test('when the rest crash, the owner still learns what blocks the first agent', async () => {
  const w = world({ codex: () => [say('BATON: BLOCKED нет сети'), end], opus: () => [failed('crash', 'boom')] })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  const ticking = skipWaiting(w, id)
  const task = await w.until(id, 'failed').finally(() => clearInterval(ticking))
  assert.match(task.note!, /codex \(нет сети\)\. Остальные агенты падают на этой задаче/)
})

test('what blocks one agent goes to the next one with the reason', async () => {
  const w = world({ codex: () => [say('BATON: BLOCKED нет доступа к сети'), end], opus: () => DONE })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.until(id, 'done')
  assert.deepEqual(w.calls.map(call => call.agent), ['codex', 'opus'])
  assert.match(w.calls[1].prompt, /codex, .*: не смог продолжить сам \(нет доступа к сети\)/)
  assert.doesNotMatch(w.calls[1].prompt, /Проверка после/)
  assert.ok(w.store.journal(id).some(entry => entry.kind === 'note' && entry.text === 'нет доступа к сети'))
  assert.equal(w.notes.length, 1)
})

test('the owner is told at once when nobody can take over from a blocked agent, all blocked stop the task', async () => {
  const w = world({
    opus: (_, call) => call === 1 ? [failed('quota', 'limit', { resetAt: Date.now() + HOUR })] : [say('BATON: BLOCKED нужен пароль'), end],
    codex: () => [say('BATON: BLOCKED нет сети'), end],
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  const task = await w.until(id, 'waiting')
  assert.match(task.note!, /codex \(нет сети\)\. Остальные агенты недоступны, первым вернётся opus/)
  assert.deepEqual([w.notes.length, w.notes[0].includes('нет сети')], [1, true])
  w.clock.skew = 2 * HOUR
  const stopped = await w.until(id, 'stopped')
  assert.deepEqual(w.calls.map(call => call.agent), ['opus', 'codex', 'opus'])
  assert.match(stopped.note!, /codex \(нет сети\), opus \(нужен пароль\)/)
  assert.match(w.notes.at(-1)!, /^Нужно ваше решение: /)
})

test('an answer gives a blocked agent another try while the task waits', async () => {
  const w = world({
    opus: () => [failed('quota', 'limit', { resetAt: Date.now() + HOUR })],
    codex: (_, call) => call === 1 ? [say('BATON: BLOCKED нужен адрес'), end] : DONE,
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.until(id, 'waiting')
  w.runner.say(id, 'адрес в README')
  await w.until(id, 'done')
  assert.match(w.calls.at(-1)!.prompt, /адрес в README/)
})

test('a blocked agent gets another try after progress of the others or by the wish of the owner', async () => {
  const blocked = [say('BATON: BLOCKED нет сети'), end]
  const once: Script = (_, call) => call === 1 ? blocked : DONE
  const edit = (last: AgentEvent[]): Script => function* (request) {
    writeFileSync(join(request.dir, 'a.txt'), 'better\n')
    yield* last
  }
  const run = async (opus: Script, state: TaskState) => {
    const w = world({ codex: once, opus })
    w.runner.start()
    const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
    if (opus === hang) {
      await w.seen(2)
      w.runner.switch(id, 'codex')
    }
    await w.until(id, state)
    return w.calls.map(call => call.agent)
  }
  assert.deepEqual(await run(edit([failed('quota')]), 'done'), ['codex', 'opus', 'codex'])
  assert.deepEqual(await run(hang, 'done'), ['codex', 'opus', 'codex'])
  assert.deepEqual(await run(edit(blocked), 'stopped'), ['codex', 'opus'])
})

test('switch to a paused agent is refused and the working one goes on', async () => {
  const w = world({ opus: hang, codex: () => DONE })
  w.health.fail('account:codex', { kind: 'quota', message: 'weekly limit', scope: 'provider', resetAt: Date.now() + HOUR })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.seen(1)
  assert.throws(() => w.runner.switch(id, 'codex'), /codex на паузе, вернётся .*кончился недельный лимит.*baton heal codex/)
  assert.equal(w.calls[0].signal.aborted, false)
  assert.equal(w.store.getTask(id)!.first, undefined)
  w.runner.heal('codex')
  w.runner.switch(id, 'codex')
  await w.until(id, 'done')
  assert.deepEqual(w.calls.map(call => call.agent), ['opus', 'codex'])
})

test('healing a service helps its models, healing a model helps only it', () => {
  const model = { m: { id: 'm' }, n: { id: 'n' } }
  const w = world({ opus: () => DONE }, { providers: { a: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models: model } }, chains: { best: ['a/m'] } })
  const keys = ['provider:a', 'model:a/m', 'model:a/n']
  for (const key of keys) w.health.fail(key, { kind: 'billing', message: 'x', scope: 'model' })
  w.runner.heal('model:a/m')
  assert.deepEqual(keys.map(key => w.health.available([key])), [false, true, false])
  w.runner.heal('model:a/m')
  w.runner.heal('provider:a')
  assert.equal(w.health.available(keys), true)
  assert.throws(() => w.runner.heal('model:ghost/m'), /нет агента или провайдера/)
})

test('a missing program is not called a login problem', async () => {
  const w = world({ opus: () => [failed('auth', 'не установлен: claude', { scope: 'model' })], codex: () => DONE })
  w.runner.start()
  await w.until(w.runner.submit({ dir: folder(), prompt: 'x' }).id, 'done')
  assert.equal(w.notes[0], 'Не найдена программа: opus (не установлен: claude). Когда исправите: baton heal opus')
  assert.deepEqual(w.switches(), ['opus → codex: не установлен: claude'])
  assert.equal(w.store.getHealth('account:opus'), undefined)
})

test('a stopped check does not leave its commands behind', async () => {
  const dir = folder()
  const file = join(dir, 'pid')
  const code = `require("fs").writeFileSync("pid.tmp", String(require("child_process").spawn("sleep", ["60"], { detached: true, stdio: "ignore" }).pid)); require("fs").renameSync("pid.tmp", "pid"); setInterval(() => {}, 1000)`
  const w = world({ opus: () => DONE })
  // A real minute instead of the scaled one: the check must be stopped by the owner, not by its time limit.
  const runner = new Runner(w.store, w.health, { drivers: (w.runner as any).drivers, notify: () => {} })
  worlds.push({ runner, store: w.store })
  runner.start()
  const { id } = runner.submit({ dir, prompt: 'x', check: `"${process.execPath}" -e '${code}'` })
  for (let i = 0; i < 2000 && !existsSync(file); i++) await sleep(5)
  const pid = Number(readFileSync(file, 'utf8'))
  runner.stop(id)
  await runner.close()
  for (let i = 0; i < 1000; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await sleep(5)
  }
  assert.fail('the command of the check is still running')
})

test('with a broken config and no agents the tasks wait for the owner', async () => {
  const w = world({ opus: () => DONE })
  const config = readFileSync(join(temp, 'config.json'), 'utf8')
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  const home = mkdtempSync(join(temp, 'broken-'))
  writeFileSync(join(home, 'config.json'), '{ "agents": ')
  process.env.BATON_HOME = home
  try {
    // A process of its own, because this one remembers the last good config.
    const code = `
      const { openStore } = await import(${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)})
      const { Health } = await import(${JSON.stringify(new URL('../src/health.ts', import.meta.url).href)})
      const { Runner } = await import(${JSON.stringify(new URL('../src/runner.ts', import.meta.url).href)})
      const store = openStore(':memory:')
      const task = { title: 'x', dir: '/', project: '/', prompt: 'x', team: 'default', createdAt: 1, updatedAt: 1 }
      for (const state of ['queued', 'waiting', 'running']) store.createTask({ ...task, id: state, state })
      const runner = new Runner(store, new Health(store), { notify: () => {} })
      runner.start()
      await runner.close()
      console.log(store.listTasks().map(task => task.state).sort().join())`
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', cwd: temp, stdio: ['ignore', 'pipe', 'ignore'] })
    assert.equal(output.trim(), 'queued,queued,waiting')
  } finally {
    process.env.BATON_HOME = temp
  }
  writeFileSync(join(temp, 'config.json'), config)
  w.runner.start()
  await w.until(id, 'done')
})

test('everything an agent tells is heard as it happens, between the beginning and the end of its run', async t => {
  const w = world({ opus: () => [say('Сделал.\nBATON: DONE'), failed('network')], codex: () => DONE }), heard: unknown[] = []
  t.mock.method(w.live, 'begin', (_step: string, leg: number, gateway: boolean) => { heard.push(['begin', leg, gateway]) })
  t.mock.method(w.live, 'hear', (_step: string, { type }: AgentEvent) => { heard.push(type) })
  t.mock.method(w.live, 'end', () => { heard.push('end'); return {} })
  w.store.createTask({ id: 'old', title: '', dir: temp, project: temp, prompt: '', team: '', state: 'done', createdAt: 1, updatedAt: 1 })
  w.store.putHelper('old', 1, { id: 'h', name: 'Поиск', state: 'working', since: 1 })
  w.runner.start()
  assert.equal(w.store.helpers('old')[0]!.state, 'lost', 'nobody works when baton has just begun')
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.until(id, 'done')
  const [first, second] = w.store.legs(id).map(({ id }) => id)
  assert.deepEqual(heard, [['begin', first, false], 'text', 'end', 'end', ['begin', second, false], 'text', 'end', 'end'])
  assert.deepEqual(w.calls.map(({ skills }) => skills), [{ given: [], hide: [] }, { given: [], hide: [] }])
})

test('which skills go along is decided anew for each AI of a step, and the copies do not outlive its run', async () => {
  const dir = folder(), place = join(process.env.HOME!, '.agents/skills/fox')
  mkdirSync(place, { recursive: true })
  writeFileSync(join(place, 'SKILL.md'), '---\nname: fox\ndescription: Лиса\n---\n')
  try {
    let copied = false
    const w = world({
      opus: function* ({ skills }) {
        copied = existsSync(join(skills!.dir!, 'skills/fox/SKILL.md'))
        updateConfig(raw => { raw.skills.fox.mark = 'own' })
        yield failed('network')
      },
      codex: () => DONE,
    }, { skills: { fox: { mark: 'plain' } }, crews: { shop: { name: 'Магазин', project: dir, skills: ['fox'] } } })
    w.runner.start()
    w.runner.submit({ dir, prompt: 'x', crew: 'shop' })
    while (w.calls.length < 2) await sleep(10)
    const [first, second] = w.calls
    assert.deepEqual([first.dir, first.agent, second.dir, second.agent], [dir, 'opus', dir, 'codex'])
    assert.deepEqual([copied, first.skills!.given.length, existsSync(first.skills!.dir!)], [true, 1, false])
    assert.deepEqual([second.skills!.given, second.skills!.hide.map(({ id }) => id)], [[], ['fox']])
  } finally { rmSync(place, { recursive: true }) }
})

test('what a helper says and does stays out of the answer, the journal and the task of the next agent', async () => {
  const w = world({
    opus: () => [
      { type: 'tool', id: 'c', name: 'Agent', summary: 'find' }, { type: 'helper', id: 'h', patch: { name: 'Поиск', asked: 'просьба-метка', state: 'working' } }, { type: 'tool_end', id: 'c', ok: true },
      say('Сделал.\nBATON: DONE'),
      { type: 'thought', text: 'мысль-метка' }, { type: 'thought', text: 'мысль-метка', helper: 'h' }, { type: 'tool', id: 't', name: 'Bash', summary: 'дело-метка', helper: 'h' },
      { type: 'tool_end', id: 't', ok: false, output: 'вывод-метка', helper: 'h' }, { type: 'text', text: 'слово-метка', helper: 'h' }, { type: 'helper', id: 'h', patch: { state: 'done' } }, end,
    ],
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  assert.equal((await w.until(id, 'done')).note, 'Сделал.', 'the last word of the agent is still its answer')
  assert.equal(w.calls.length, 1)
  assert.doesNotMatch(JSON.stringify(w.store.journal(id)), /метка/)
  assert.deepEqual(w.store.talk([id], 50).filter(({ from }) => from === 'trace').map(({ kind, text }) => `${kind} ${text}`), ['thinks мысль-метка', 'thinks мысль-метка', 'does Bash: дело-метка', 'says слово-метка'])
  assert.deepEqual(w.store.helpers(id).map(({ name, state, result }) => [name, state, result]), [['Поиск', 'done', 'слово-метка']])
  const { journal, legs } = { journal: w.store.journal(id), legs: w.store.legs(id) }
  assert.doesNotMatch(buildPrompt({ task: w.store.getTask(id)!, agent: 'codex', journal, legs }), /метка/)
})

test('while a helper works the silence of its host is not a hang, and when it has finished it is', async () => {
  const script = (last: AgentEvent[]): Script => async function* (request) {
    yield { type: 'helper', id: 'h', patch: { name: 'Поиск', state: 'working' } }
    yield { type: 'tool', id: 't', name: 'Bash', summary: 'npm test', helper: 'h' }
    yield* last
    await Promise.race([sleep(320), new Promise(done => request.signal.addEventListener('abort', done))])
    yield* DONE
  }
  const busy = world({ opus: script([]) })
  busy.runner.start()
  const { id } = busy.runner.submit({ dir: folder(), prompt: 'x' })
  await busy.until(id, 'done')
  assert.equal(busy.calls.length, 1)
  const idle = world({ opus: script([{ type: 'helper', id: 'h', patch: { state: 'done' } }]), codex: () => DONE })
  idle.runner.start()
  const other = idle.runner.submit({ dir: folder(), prompt: 'x' })
  await idle.until(other.id, 'done')
  assert.equal(idle.store.legs(other.id)[0]!.failure?.kind, 'timeout', 'a deed it has not ended is over with it')
})

test('what a run has spent is known however it ends', async () => {
  const spending = async function* (request: RunRequest): AsyncGenerator<AgentEvent> {
    yield { type: 'spent', spent: { tokens: 700, about: true } }
    yield { type: 'helper', id: 'h', patch: { name: 'Поиск', state: 'working' } }
    yield { type: 'spent', spent: { tokens: 50, about: true }, helper: 'h' }
    await new Promise(done => request.signal.addEventListener('abort', done))
    yield failed('crash', 'killed')
  }
  const w = world({ opus: spending }), begun = async (id: string) => { for (let i = 0; i < 400 && w.live.of(id)?.spent?.tokens !== 750; i++) await sleep(5) }
  w.runner.start()
  const known = (id: string) => { const { usage, about } = w.store.legs(id).at(-1)!; return [usage, about] }
  const stopped = w.runner.submit({ dir: folder(), prompt: 'x' })
  await begun(stopped.id)
  w.runner.stop(stopped.id)
  for (let i = 0; i < 400 && !w.store.legs(stopped.id)[0]!.outcome; i++) await sleep(5)
  assert.deepEqual(known(stopped.id), [{ input: 750, output: 0 }, true])
  assert.equal(w.store.helpers(stopped.id)[0]!.state, 'lost')
  const closed = w.runner.submit({ dir: folder(), prompt: 'x' })
  await begun(closed.id)
  await w.runner.close()
  assert.deepEqual(known(closed.id), [{ input: 750, output: 0 }, true], 'the daemon went down in the middle')
})

test('the exact number replaces the estimate, and helpers of the gateway are paid there but counted here', async () => {
  const w: ReturnType<typeof world> = world({
    opus: function* (request) {
      const id = request.env!.BATON_TASK!
      yield { type: 'session', id: 'main' }
      yield { type: 'spent', spent: { tokens: 9, about: true } }
      w.live.tap(id, { id: 'h', parent: 'main' }, { type: 'usage', usage: { input: 60, output: 10, cached: 20 } })
      yield { type: 'usage', usage: { input: 100, output: 20, cached: 40 } }
      yield* DONE
    },
  }, { agents: { opus: { type: 'opencode', model: 'baton/fast' } }, providers: { p: { type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models: { m: { id: 'm' } } } }, chains: { fast: ['p/m'] } })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.until(id, 'done')
  const { usage, about, partial } = w.store.legs(id)[0]!
  assert.deepEqual([usage, about, partial], [{ input: 160, output: 30, cached: 60 }, undefined, undefined])
  assert.deepEqual(w.store.usageSince(0).map(({ input, output }) => [input, output]), [[100, 20]])
})

test('the notes about what a helper does do not end the patience for it', async () => {
  const w = world({
    opus: async function* (request) {
      yield { type: 'helper', id: 'h', patch: { name: 'Поиск', state: 'working' } }
      yield { type: 'tool', name: 'Read', summary: 'a.ts', helper: 'h' }
      yield { type: 'tool_end', ok: true, helper: 'h' }
      await Promise.race([sleep(320), new Promise(done => request.signal.addEventListener('abort', done))])
      yield* DONE
    },
  })
  w.runner.start()
  const { id } = w.runner.submit({ dir: folder(), prompt: 'x' })
  await w.until(id, 'done')
  assert.equal(w.calls.length, 1)
})

test('the hours when baton was off are nobody’s work', async () => {
  const w = world({ opus: () => DONE })
  w.store.createTask({ id: 'old', title: 'x', dir: temp, project: temp, prompt: 'x', team: 'default', state: 'running', createdAt: 1, updatedAt: 1 })
  const cut = w.store.startLeg({ task: 'old', agent: 'opus', startedAt: 1000 }), dumb = w.store.startLeg({ task: 'old', agent: 'opus', startedAt: 3000 })
  w.store.addJournal('old', { at: 1500, leg: cut, agent: 'opus', kind: 'text', text: 'x' })
  w.store.addTrace({ task: 'old', at: 2000, leg: cut, kind: 'thinks', text: 'x' })
  w.runner.start()
  const ends = new Map(w.store.legs('old').map(({ id, endedAt }) => [id, endedAt]))
  assert.deepEqual([ends.get(cut), ends.get(dumb)], [2000, 3000])
})
