import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { GOAL_KILLED: killing, GOAL_HOME: childHome } = process.env

const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'
const AGREEMENT = {
  text: 'Сайт берёт людей у сервера по GET /people.',
  parts: [
    { crew: 'front', title: 'Страница', text: 'Покажи людей', after: [] },
    { crew: 'back', title: 'Сервер', text: 'Отдай людей', after: [1] },
  ],
  done: ['Сайт показывает людей'],
}
const PLAN = json({ steps: [{ who: 'Мастер', title: 'Сделай', text: 'Сделай часть', after: [] }], done: ['Часть сделана'], review: false })
const FINE = json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })

if (killing) await child(killing, childHome!)
else await tests()

// ---------- in-process restarts and real kill -9 in a child ----------

async function tests(): Promise<void> {
  const { test } = await import('node:test')
  const { world, folder, end, say, sleep, DONE } = await import('./world.ts')
  type Script = import('./world.ts').Script
  type Store = import('../src/store.ts').Store

  const configOf = (dirA: string, dirB: string) => ({
    teams: { default: ['ai'] },
    roles: { lead: { agents: ['ai'] }, builder: { agents: ['ai'] }, reviewer: { agents: ['ai'] } },
    crews: {
      front: { name: 'Фронт', project: dirA, copy: 'folder', limits: { review: 'never' } },
      back: { name: 'Бэк', project: dirB, copy: 'folder', limits: { review: 'never' } },
    },
  })

  const normal = (hooks: { onAgree?: (signal: AbortSignal) => Promise<boolean>, onBuild?: (dir: string, signal: AbortSignal) => Promise<boolean>, onJoint?: (call: number, signal: AbortSignal) => Promise<object | undefined> } = {}): Script => {
    let joints = 0
    return async function* (request) {
      const prompt = request.prompt, dir = request.dir
      if (prompt.includes('Прочитай все проекты и напиши договорённость')) {
        if (await hooks.onAgree?.(request.signal)) return
        yield say(json(AGREEMENT)); yield { type: 'end' }; return
      }
      if (prompt.includes('Проверь все части вместе')) {
        joints++
        const answer = await hooks.onJoint?.(joints, request.signal)
        if (answer === undefined && hooks.onJoint) return
        yield say(json(answer ?? { criteria: [{ n: 1, met: 'yes', how: 'проверил' }], findings: [] })); yield { type: 'end' }; return
      }
      if (prompt.startsWith('Ты ведущий команды')) { yield say(PLAN); yield { type: 'end' }; return }
      if (prompt.startsWith('Ты проверяющий')) { yield say(FINE); yield { type: 'end' }; return }
      if (await hooks.onBuild?.(dir, request.signal)) return
      writeFileSync(join(dir, 'result.txt'), 'сделано\n')
      yield* DONE
    }
  }
  const hold = (signal: AbortSignal) => new Promise<boolean>(done => {
    if (signal.aborted) return done(true)
    signal.addEventListener('abort', () => done(true), { once: true })
  })

  async function waitFor<T>(what: () => T | undefined, timeout = 20_000): Promise<T> {
    for (const until = Date.now() + timeout; Date.now() < until;) {
      const value = what()
      if (value !== undefined) return value
      await sleep(5)
    }
    assert.fail('did not wait')
  }

  test('restart during agreement: no second agree step and no duplicate parts', async () => {
    const dirA = folder(), dirB = folder()
    const first = world({ ai: normal({ onAgree: hold }) }, configOf(dirA, dirB), undefined, 1000)
    first.runner.start()
    const goal = first.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
    await waitFor(() => first.store.steps(goal.id).some(step => step.step === 'agree' && step.state === 'running') ? true : undefined)
    await first.runner.close()

    const second = world({ ai: normal() }, configOf(dirA, dirB), { store: first.store }, 1000)
    second.runner.start()
    const ready = await waitFor(() => { const one = second.store.getTask(goal.id); return one?.state === 'done' && one.goalState?.phase === 'accept' ? one : undefined })
    assert.equal(ready.goalState?.phase, 'accept')
    assert.equal(second.store.steps(goal.id).filter(step => step.step === 'agree').length, 1)
    assert.equal(second.store.goalParts(goal.id).length, 2)
  })

  test('restart after the agreement was saved but before any part was made', async () => {
    const dirA = folder(), dirB = folder()
    const w = world({ ai: normal() }, configOf(dirA, dirB), undefined, 1000)
    const at = Date.now()
    w.store.createTask({
      id: 'saved-goal', title: 'Общее дело', dir: dirA, project: dirA, prompt: 'Сайт показывает людей', team: 'default', crew: 'front',
      mode: 'goal', crews: ['front', 'back'], goalState: { phase: 'parts', version: 1, agreement: AGREEMENT, rounds: 0 },
      state: 'queued', createdAt: at, updatedAt: at,
    })
    w.runner.start()
    const ready = await waitFor(() => { const one = w.store.getTask('saved-goal'); return one?.state === 'done' && one.goalState?.phase === 'accept' ? one : undefined })
    assert.equal(ready.goalState?.phase, 'accept')
    const parts = w.store.goalParts('saved-goal')
    assert.equal(parts.length, 2)
    assert.deepEqual(parts.map(part => part.crew), ['front', 'back'])
  })

  test('restart during the work of a part: the same part goes on and no second part is made', async () => {
    const dirA = folder(), dirB = folder()
    const first = world({ ai: normal({ onBuild: (_dir, signal) => hold(signal) }) }, configOf(dirA, dirB), undefined, 1000)
    first.runner.start()
    const goal = first.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
    await waitFor(() => first.store.goalParts(goal.id).length && first.store.steps(first.store.goalParts(goal.id)[0].id).some(step => step.step === 'build' && step.state === 'running') ? true : undefined)
    await first.runner.close()
    assert.equal(first.store.goalParts(goal.id).length, 1)

    const second = world({ ai: normal() }, configOf(dirA, dirB), { store: first.store }, 1000)
    second.runner.start()
    const ready = await waitFor(() => { const one = second.store.getTask(goal.id); return one?.state === 'done' && one.goalState?.phase === 'accept' ? one : undefined })
    assert.equal(ready.goalState?.phase, 'accept')
    const parts = second.store.goalParts(goal.id)
    assert.equal(parts.length, 2)
    assert.equal(parts.filter(part => part.crew === 'front').length, 1)
    assert.equal(parts.filter(part => part.crew === 'back').length, 1)
  })

  test('restart during the joint check: the same joint step finishes, without a duplicate', async () => {
    const dirA = folder(), dirB = folder()
    const first = world({ ai: normal({ onJoint: async (_call, signal) => { await hold(signal); return undefined } }) }, configOf(dirA, dirB), undefined, 1000)
    first.runner.start()
    const goal = first.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
    await waitFor(() => first.store.steps(goal.id).some(step => step.step === 'joint' && step.state === 'running') ? true : undefined)
    await first.runner.close()
    const second = world({ ai: normal() }, configOf(dirA, dirB), { store: first.store }, 1000)
    second.runner.start()
    const ready = await waitFor(() => { const one = second.store.getTask(goal.id); return one?.state === 'done' && one.goalState?.phase === 'accept' ? one : undefined })
    assert.equal(ready.goalState?.phase, 'accept')
    assert.equal(second.store.steps(goal.id).filter(step => step.step === 'joint').length, 1)
  })

  test('restart during the second joint round: no third round, the second one finishes', async () => {
    const dirA = folder(), dirB = folder()
    const findings = { criteria: [{ n: 1, met: 'no', how: 'нет' }], findings: [{ crew: 'front', serious: true, text: 'Нет запроса' }] }
    const first = world({ ai: normal({
      onJoint: async (call, signal) => call === 1 ? findings : (await hold(signal), undefined),
    }) }, configOf(dirA, dirB), undefined, 1000)
    first.runner.start()
    const goal = first.runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
    await waitFor(() => first.store.steps(goal.id).filter(step => step.step === 'joint').length === 2
      && first.store.steps(goal.id).filter(step => step.step === 'joint')[1].state === 'running' ? true : undefined)
    await first.runner.close()
    const second = world({ ai: normal() }, configOf(dirA, dirB), { store: first.store }, 1000)
    second.runner.start()
    const ready = await waitFor(() => { const one = second.store.getTask(goal.id); return one?.state === 'done' && one.goalState?.phase === 'accept' ? one : undefined })
    assert.equal(ready.goalState?.phase, 'accept')
    assert.equal(second.store.steps(goal.id).filter(step => step.step === 'joint').length, 2)
  })

  // ----- real kill -9 with a store on disk -----

  function place(): { home: string, a: string, b: string } {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'baton-goal-killed-')))
    mkdirSync(join(home, 'home'))
    writeFileSync(join(home, 'gitconfig'), '[user]\n name = Owner\n email = owner@example.com\n')
    const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: join(home, 'gitconfig') }, stdio: 'ignore' })
    const make = () => {
      const dir = join(home, `p${Math.random().toString(36).slice(2, 8)}`)
      mkdirSync(dir)
      writeFileSync(join(dir, 'a.txt'), 'one\n')
      git(dir, 'init', '-q'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'first')
      return dir
    }
    const a = make(), b = make()
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      agents: { one: { type: 'command', command: ['x'] } }, teams: { default: ['one'] },
      crews: {
        front: { name: 'Фронт', project: a, copy: 'folder', limits: { review: 'never' } },
        back: { name: 'Бэк', project: b, copy: 'folder', limits: { review: 'never' } },
      },
    }))
    return { home, a, b }
  }

  function runChild(doing: string, home: string): Promise<{ code: number | null, signal: string | null, out: string, err: string }> {
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [import.meta.filename], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GOAL_KILLED: doing, GOAL_HOME: home, NODE_TEST_CONTEXT: undefined },
      })
      let out = '', err = ''
      child.stdout.on('data', chunk => { out += chunk })
      child.stderr.on('data', chunk => { err += chunk })
      child.on('error', fail)
      child.on('close', (code, signal) => done({ code, signal, out: out.trim(), err: err.trim() }))
    })
  }

  for (const at of ['accept-1', 'accept-between', 'accept-after'] as const) test(`kill -9 during acceptance (${at}): repeat accept finishes once, projects get every part`, async () => {
    const { home, a, b } = place()
    const killed = await runChild(at, home)
    assert.equal(killed.signal, 'SIGKILL', killed.err)
    if (at !== 'accept-after') assert.ok(!existsSync(join(a, 'result.txt')) || !existsSync(join(b, 'result.txt')))
    const resumed = await runChild('resume-accept', home)
    assert.equal(resumed.code, 0, resumed.err)
    assert.match(resumed.out, /ACCEPTED accepted done/)
    assert.equal(readFileSync(join(a, 'result.txt'), 'utf8'), 'сделано\n')
    assert.equal(readFileSync(join(b, 'result.txt'), 'utf8'), 'сделано\n')
  })

  test('kill -9 while a rejection takes a part back out of its folder: the next one does it', async () => {
    const { home, a, b } = place()
    assert.equal((await runChild('accept-between', home)).signal, 'SIGKILL')
    assert.ok(existsSync(join(a, 'result.txt')), 'the first part is in its folder')
    const killed = await runChild('reject-write', home)
    assert.equal(killed.signal, 'SIGKILL', killed.err)
    const resumed = await runChild('resume-reject', home)
    assert.match(resumed.out, /REJECTED rejected stopped/, resumed.err)
    assert.deepEqual([a, b].map(dir => existsSync(join(dir, 'result.txt'))), [false, false])
  })

  test('kill -9 during reject: repeat reject removes the copies and changes no project', async () => {
    const { home, a, b } = place()
    const killed = await runChild('reject-1', home)
    assert.equal(killed.signal, 'SIGKILL', killed.err)
    const resumed = await runChild('resume-reject', home)
    assert.equal(resumed.code, 0, resumed.err)
    assert.match(resumed.out, /REJECTED rejected stopped/)
    assert.equal(existsSync(join(a, 'result.txt')), false)
    assert.equal(existsSync(join(b, 'result.txt')), false)
  })
}

async function child(doing: string, home: string): Promise<never> {
  process.env.BATON_HOME = home
  process.env.HOME = join(home, 'home')
  process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig')
  const writeFileSync = (await import('node:fs')).writeFileSync
  const { join: joinPath } = await import('node:path')
  const { openStore } = await import('../src/store.ts')
  const { Health } = await import('../src/health.ts')
  const { Runner } = await import('../src/runner.ts')
  const store = openStore(join(home, 'baton.db'))
  const driver = {
    async *run(_agent: string, _config: unknown, request: { prompt: string, dir: string }) {
      const prompt = request.prompt, dir = request.dir
      if (prompt.includes('Прочитай все проекты и напиши договорённость')) yield { type: 'text', text: json(AGREEMENT) }
      else if (prompt.includes('Проверь все части вместе')) yield { type: 'text', text: json({ criteria: [{ n: 1, met: 'yes', how: 'проверил' }], findings: [] }) }
      else if (prompt.startsWith('Ты ведущий команды')) yield { type: 'text', text: PLAN }
      else if (prompt.startsWith('Ты проверяющий')) yield { type: 'text', text: FINE }
      else {
        writeFileSync(joinPath(dir, 'result.txt'), 'сделано\n')
        yield { type: 'text', text: 'Сделал.\nBATON: DONE' }
      }
      yield { type: 'end' }
    },
  }
  const runner = new Runner(store, new Health(store), {
    drivers: { claude: driver, codex: driver, opencode: driver, command: driver } as never,
    notify: () => {},
  })
  const goalOf = () => store.listTasks({ top: true, looks: true }).find(task => task.mode === 'goal')!
  const wait = async (what: () => boolean, timeout = 30_000) => {
    for (const until = Date.now() + timeout; Date.now() < until;) {
      if (what()) return
      await new Promise(done => setTimeout(done, 10))
    }
    throw new Error('child did not wait')
  }
  runner.start()
  if (!goalOf()) runner.submitGoal({ crews: ['front', 'back'], goal: 'Сайт показывает людей' })
  const goal = goalOf()

  if (doing === 'resume-accept') {
    await wait(() => store.getTask(goal.id)?.goalState?.phase === 'accept')
    const done = await runner.accept(goal.id)
    console.log(`ACCEPTED ${done.goalState?.phase} ${done.state}`)
    await runner.close(); store.close(); process.exit(0)
  }
  if (doing === 'resume-reject') {
    const done = await runner.reject(goal.id)
    console.log(`REJECTED ${done.goalState?.phase} ${done.state}`)
    await runner.close(); store.close(); process.exit(0)
  }

  await wait(() => { const one = store.getTask(goal.id); return one?.state === 'done' && one.goalState?.phase === 'accept' })

  if (doing === 'reject-write') {
    ;(runner as any).write = async () => { process.kill(process.pid, 'SIGKILL') }
    await runner.reject(goal.id)
  } else if (doing === 'reject-1') {
    ;(runner as any).discard = async () => { process.kill(process.pid, 'SIGKILL') }
    await runner.reject(goal.id)
  } else {
    const real = (runner as any).updateGoalAcceptPart.bind(runner)
    let calls = 0
    ;(runner as any).updateGoalAcceptPart = async (rootId: string, taskId: string, patch: object) => {
      calls++
      if (doing === 'accept-1' && calls === 2) process.kill(process.pid, 'SIGKILL')
      if (doing === 'accept-between' && calls === 3) process.kill(process.pid, 'SIGKILL')
      if (doing === 'accept-after' && calls === 4) {
        await real(rootId, taskId, patch)
        process.kill(process.pid, 'SIGKILL')
      }
      return real(rootId, taskId, patch)
    }
    await runner.accept(goal.id)
  }
  await runner.close(); store.close()
  process.exit(0)
}
