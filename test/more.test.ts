import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { failuresIn } from '../src/choice.ts'
import type { Leg, Task } from '../src/types.ts'
import { DONE, end, failed, folder, HOUR, say, skipWaiting, sleep, temp, world, worktrees } from './world.ts'
import type { Script } from './world.ts'
const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'
const two = json({ steps: [1, 2].map(n => ({ who: `М${n}`, title: `Ч${n}`, text: `сделай часть ${n}`, after: [] })), done: ['а'], review: false })
const crews = (dir: string, more = {}) => ({ idleMinutes: 2000, crews: { site: { name: 'С', project: dir, ...more } } })
const born = async (w: ReturnType<typeof world>, id: string) => { while (!w.store.getTask(id)) await sleep(5) }

test('accept with an unfinished part asks for consent', async () => {
  const dir = folder()
  const w = world({ one: async function* ({ prompt, dir: at, signal }) {
    if (prompt.startsWith('Ты ведущий')) { yield say(two); yield end; return }
    const n = /сделай часть (\d)/.exec(prompt)![1]; writeFileSync(join(at, `p${n}`), 'x')
    if (n === '2') await new Promise(done => signal.addEventListener('abort', done))
    yield* DONE
  } }, crews(dir, { copy: 'folder' }))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  await born(w, `${id}-3`); await w.until(`${id}-2`, 'done'); await sleep(300); w.runner.stop(id)
  const { lost, files } = await w.runner.handover(id)
  assert.deepEqual(files!.map(({ path }) => path), ['p1']); assert.match(lost[0].path, /Ч2/)
  await assert.rejects(w.runner.accept(id), /согласие/)
  await w.runner.accept(id, lost.map(({ path }) => path)); assert.ok(existsSync(join(dir, 'p1')) && !existsSync(join(dir, 'p2')))
})

test('"waits" is said once and only when everybody waits', async () => {
  const dir = folder(); let tired = true
  const w = world({ one: async function* ({ prompt, dir: at }) {
    if (prompt.startsWith('Ты ведущий')) { yield say(two); yield end; return }
    const n = /сделай часть (\d)/.exec(prompt)?.[1]
    if (n === '2' && tired) { tired = false; yield failed('quota', 'limit', { resetAt: Date.now() + HOUR, scope: 'provider' }); return }
    if (n === '1') await sleep(1500)
    writeFileSync(join(at, `p${n}`), 'x'); yield* DONE
  } }, crews(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  await born(w, `${id}-3`); await w.until(`${id}-3`, 'waiting')
  assert.equal(w.store.getTask(id)!.state, 'running'); assert.equal(w.notes.length, 0)
  await w.until(id, 'waiting'); assert.equal(w.store.getTask(`${id}-2`)!.state, 'done'); await sleep(200)
  assert.equal(w.notes.filter(note => note.startsWith('Ждёт')).length, 1)
  skipWaiting(w, id); assert.equal((await w.until(id, 'done', 'failed', 'stopped')).state, 'done'); assert.ok(existsSync(join(dir, 'p2')))
})

const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
const read = (dir: string, name: string) => readFileSync(join(dir, name), 'utf8')
const partOf = (prompt: string) => prompt.startsWith('Ты ведущий') ? 'plan' : prompt.startsWith('Ты проверяющий') ? 'review' : /сделай часть (\d)/.exec(prompt)?.[1] ?? 'other'
const many = (after: number[][], more = {}) => json({ steps: after.map((after, i) => ({ who: `М${i + 1}`, title: `Ч${i + 1}`, text: `сделай часть ${i + 1}`, after })), done: ['а'], review: false, ...more })
type Work = (request: Parameters<Script>[0], part: string) => Promise<unknown> | unknown
/** A lead who has divided the work so, and builders who do this. */
const workers = (plan: string, work: Work): Script => async function* (request) {
  const part = partOf(request.prompt)
  if (part === 'plan') { yield say(plan); yield end; return }
  const answer = await work(request, part)
  if (typeof answer === 'string') { yield say(answer); yield end } else yield* DONE
}
const over = async (w: ReturnType<typeof world>, id: string) => { const task = await w.until(id, 'done', 'stopped', 'failed'); assert.equal(task.state, 'done', task.note); return task }
const held = (signal: AbortSignal, free: () => boolean) => new Promise<void>(done => { const timer = setInterval(() => { if (free() || signal.aborted) { clearInterval(timer); done() } }, 5) })

test('the limits hold at any moment: of the crew, of all crews; lowering cuts nobody off, and no crew keeps the others waiting', async () => {
  const [a, b] = [folder(), folder()], now = new Map<string, number>(), most = new Map<string, number>(), order: string[] = []
  let cut = 0, stay = true
  const step = (key: string, by: number) => { now.set(key, (now.get(key) ?? 0) + by); most.set(key, Math.max(most.get(key) ?? 0, now.get(key)!)) }
  const work: Work = async ({ dir, signal }, part) => {
    const crew = dir.includes(a.split('/').at(-1)!) ? 'a' : 'b'
    order.push(crew + part); step(crew, 1); step('all', 1)
    await held(signal, () => !stay); if (signal.aborted) cut++
    step(crew, -1); step('all', -1); writeFileSync(join(dir, `p${part}`), 'x')
  }
  const free = many([[], [], [], []]), setup = (limit: number) => ({ idleMinutes: 2000, maxParallel: 3, crews: { a: { name: 'А', project: a, limits: { parallel: limit } }, b: { name: 'Б', project: b, limits: { parallel: limit } } } })
  const w = world({ one: workers(free, work) }, setup(2))
  const ids = [w.runner.submit({ dir: a, crew: 'a', prompt: 'А' }).id, w.runner.submit({ dir: b, crew: 'b', prompt: 'Б' }).id]; w.runner.start()
  for (let i = 0; i < 2000 && order.length < 3; i++) await sleep(5)
  assert.equal(order.length, 3); assert.ok(order.includes('a1') && order.includes('b1'), order.join())
  await sleep(150); assert.equal(order.length, 3, 'no fourth')
  writeFileSync(join(temp, 'config.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(temp, 'config.json'), 'utf8')), ...setup(1) })); w.runner.tick()
  await sleep(150); assert.equal(cut, 0)
  stay = false; for (const id of ids) await over(w, id)
  assert.equal(cut, 0); assert.equal(most.get('a')! <= 2 && most.get('b')! <= 2 && most.get('all'), 3)
  for (const dir of [a, b]) for (const n of [1, 2, 3, 4]) assert.ok(existsSync(join(dir, `p${n}`)))
})

test('what the owner has not saved is in every copy, and stays as he left it', async () => {
  const dir = folder(); writeFileSync(join(dir, 'a.txt'), 'правка владельца\n'); writeFileSync(join(dir, 'new.txt'), 'черновик\n'); const seen: string[] = []
  const w = world({ one: workers(many([[], []]), ({ dir: at }, part) => { seen.push(read(at, 'a.txt') + read(at, 'new.txt')); writeFileSync(join(at, `p${part}`), 'x') }) }, crews(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); await over(w, id)
  assert.deepEqual(seen, Array(2).fill('правка владельца\nчерновик\n'))
  assert.equal(read(dir, 'a.txt') + read(dir, 'new.txt'), 'правка владельца\nчерновик\n')
  assert.deepEqual((await w.runner.changes(id))!.sort(), ['p1', 'p2'], 'his edits are not a part of the work')
})

test('a picture changed by both, and a file that one deletes and another changes: nothing is lost without a word', async () => {
  const dir = folder(); writeFileSync(join(dir, 'pic.png'), Buffer.from([0, 1, 2, 3])); writeFileSync(join(dir, 'old.txt'), 'old\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'x')
  const prompts: string[] = []; let first = false
  const w = world({ one: workers(many([[], []]), async ({ dir: at, prompt, signal }, part) => {
    prompts.push(prompt)
    if (prompts.length > 2) return
    if (part === '1') { writeFileSync(join(at, 'pic.png'), Buffer.from([0, 9, 9])); rmSync(join(at, 'old.txt')); first = true }
    else { await held(signal, () => w.store.getTask(`${id}-2`)!.state === 'done'); writeFileSync(join(at, 'pic.png'), Buffer.from([0, 7, 7, 7])); writeFileSync(join(at, 'old.txt'), 'old и новое\n') }
  }) }, crews(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); await over(w, id)
  assert.ok(first); assert.equal(prompts.length, 3, 'only the second is asked')
  assert.match(prompts[2], /pic\.png/); assert.match(prompts[2], /old\.txt/)
  assert.ok(existsSync(join(dir, 'pic.png')))
})

test('a repository inside, and a git that is busy: one after another, and the reason is said once', async () => {
  for (const what of ['nested', 'busy']) {
    const dir = folder(); let now = 0, most = 0
    if (what === 'nested') { const inside = join(dir, 'lib'); mkdirSync(inside); git(inside, 'init', '-q'); writeFileSync(join(inside, 'f'), 'x'); git(inside, 'add', '.'); git(inside, 'commit', '-qm', 'x'); git(dir, '-c', 'advice.addEmbeddedRepo=false', 'add', 'lib'); git(dir, 'commit', '-qm', 'lib') }
    const w = world({ one: workers(many([[], []]), async () => { most = Math.max(most, ++now); await sleep(50); now-- }) }, crews(dir))
    const { id } = w.runner.submit({ dir, prompt: 'Сделай' })
    if (what === 'busy') { rmSync(join(dir, '.git/objects'), { recursive: true }); writeFileSync(join(dir, '.git/objects'), 'сломано') }
    w.runner.start(); const task = await w.until(id, 'done', 'stopped', 'failed')
    assert.equal(most, 1, what); assert.equal(task.state, 'done', task.note)
    assert.match(task.inRow!, what === 'nested' ? /^внутри есть другие репозитории \(lib\)/ : /git/)
    const said = [id, ...w.store.steps(id).map(({ id }) => id)].flatMap(id => w.store.journal(id)).filter(({ kind, text }) => kind === 'note' && text.startsWith('Части делаются по очереди: '))
    assert.equal(said.length, 1, what)
  }
})

test('stop with three at work, go on: everybody in his own copy and his own session', async () => {
  const dir = folder(), dirs: Record<string, string[]> = {}, sessions: (string | undefined)[] = []; let stay = true
  const script: Script = async function* (request) {
    const part = partOf(request.prompt)
    if (part === 'plan') { yield say(many([[], [], []])); yield end; return }
    const name = request.dir.split('/').at(-1)!
    ;(dirs[name] ??= []).push(existsSync(join(request.dir, `half-${name}`)) ? 'half' : 'new'); if (!stay) sessions.push(request.resume)
    yield { type: 'session', id: `s-${name}` }; yield { type: 'tool', name: 'Bash', summary: 'x' }
    writeFileSync(join(request.dir, `half-${name}`), 'x')
    if (stay) await held(request.signal, () => false)
    yield* DONE
  }
  const w = world({ one: script }, crews(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  for (let i = 0; i < 2000 && (Object.keys(dirs).length < 3 || w.calls.length < 4 || w.store.steps(id).slice(1).some(({ id }) => !w.store.legs(id)[0]?.session)); i++) await sleep(5)
  await sleep(100); w.runner.stop(id); assert.deepEqual(w.store.steps(id).slice(1).map(({ state }) => state), ['stopped', 'stopped', 'stopped'])
  await sleep(100); assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('half')), [], 'nothing unfinished in the folder')
  stay = false; w.runner.resume(id); await over(w, id)
  assert.deepEqual(Object.values(dirs), Array(3).fill(['new', 'half'])); assert.deepEqual(sessions.sort(), Object.keys(dirs).map(name => `s-${name}`).sort())
  assert.equal(readdirSync(dir).filter(name => name.startsWith('half')).length, 3)
})

test('words: to the task everybody at work and the later ones hear them, to a part only that part and those who build on it', async () => {
  const dir = folder(); let stay = true
  const w = world({ one: workers(many([[], [], [1, 2]]), async ({ signal, dir: at }, part) => {
    if (part !== '3') await held(signal, () => !stay)
    writeFileSync(join(at, `p${part}`), 'x')
  }) }, crews(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); await w.seen(3)
  const dirs = [2, 3, 4].map(n => w.store.getTask(`${id}-${n}`)!.dir) // joined, it is the common one
  w.runner.say(id, 'всем синий'); w.runner.say(`${id}-3`, 'только тебе круглый')
  const said = (n: number) => w.store.journal(`${id}-${n}`).filter(({ kind }) => kind === 'user').map(({ text }) => text)
  assert.deepEqual([said(2), said(3)], [['всем синий'], ['всем синий', 'только тебе круглый']])
  stay = false; await over(w, id)
  const told = (n: number) => w.calls.filter(call => call.dir === dirs[n - 2] && partOf(call.prompt) !== 'plan').map(({ prompt }) => prompt).join()
  assert.match(told(2), /всем синий/); assert.match(told(3), /всем синий[^]*только тебе круглый/); assert.match(told(4), /всем синий/)
  assert.doesNotMatch(told(2), /круглый/, 'whoever works beside him does not hear it')
  assert.match(told(4), /круглый/, 'whoever builds on his work does')
})

test('"change him" needs a name while several work', async () => {
  const dir = folder(); let stay = true
  const script = workers(many([[], []]), async ({ signal, dir: at }, part) => { await held(signal, () => !stay); if (!signal.aborted) writeFileSync(join(at, `p${part}`), 'x') })
  const w = world({ one: script, two: script }, crews(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); await w.seen(3)
  assert.throws(() => w.runner.switch(id, 'two'), { message: `Сейчас работают несколько: М1 (${id}-2), М2 (${id}-3). Скажите, кого сменить` })
  w.runner.switch(`${id}-3`, 'two'); await w.seen(4)
  assert.deepEqual([w.calls.at(-1)!.agent, w.store.legs(`${id}-2`).length, w.store.legs(`${id}-3`).length], ['two', 1, 2], 'only he is changed')
  stay = false; await over(w, id)
})

test('a red check after a join is not the fault of whoever has not worked since', () => {
  const step = { id: 's', copy: { to: 'folder', end: 'accepted' } } as Task, legs = [{ id: 3, task: 's', agent: 'one', startedAt: 0, outcome: 'done' }] as Leg[]
  const checks = [1, 2].map(at => ({ at, step: 's', leg: 3, ok: false }))
  assert.equal(failuresIn(step, { checks, joined: { leg: 3, after: 'x' } }, legs).size, 0)
  assert.equal(failuresIn({ ...step, copy: undefined }, { checks }, legs).size, 1)
  assert.equal(failuresIn(step, { checks: checks.map(check => ({ ...check, leg: 4 })), joined: { leg: 3, after: 'x' } }, [...legs, { ...legs[0], id: 4 }]).size, 1)
})

test('a task with a copy: the parts come together there, and the folder of the owner waits for his word', async () => {
  for (const copy of ['folder', 'branch'] as const) {
    const dir = folder(), dirs = new Set<string>()
    writeFileSync(join(dir, '.gitignore'), '.env\n'); writeFileSync(join(dir, '.env'), 'KEY=1'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'x'); const main = git(dir, 'branch', '--show-current')
    const w = world({ one: workers(many([[], [], [1, 2]]), ({ dir: at }, part) => { dirs.add(at); assert.ok(!existsSync(join(at, '.env'))); writeFileSync(join(at, `p${part}`), 'x'); if (part === '1') writeFileSync(join(at, 'id_rsa'), 'ключ') }) }, crews(dir, { copy }))
    const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); const task = await over(w, id)
    assert.ok(dirs.size === 3 && !dirs.has(dir) && dirs.has(task.dir)); assert.deepEqual(readdirSync(dir).filter(name => /^p\d/.test(name)), [])
    assert.ok(!existsSync(join(task.dir, 'id_rsa')), 'a key does not go from copy to copy')
    await w.runner.accept(id)
    if (copy === 'folder') assert.deepEqual(readdirSync(dir).filter(name => /^p\d/.test(name)), ['p1', 'p2', 'p3'])
    else assert.match(git(dir, 'ls-tree', '--name-only', w.store.getTask(id)!.copy!.branch!), /p1\np2\np3/)
    assert.equal(git(dir, 'branch', '--show-current'), main); assert.ok(!git(dir, 'ls-files').includes('id_rsa'))
    assert.equal(await worktrees(dir), 1)
  }
})

test('one asks the owner: one message at once, and the answer goes to him alone', async () => {
  const dir = folder(); let stay = true
  const w = world({ one: workers(many([[], []]), async ({ prompt, signal, dir: at }, part) => {
    if (part === '2' && !prompt.includes('синий')) return 'BATON: BLOCKED какой цвет?'
    if (part === '1') await held(signal, () => !stay)
    writeFileSync(join(at, `p${part}`), 'x')
  }) }, crews(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); await born(w, `${id}-3`); await w.until(`${id}-3`, 'stopped')
  assert.equal(w.notes.length, 1); assert.match(w.notes[0], /Часть «Ч2» остановилась: какой цвет\? Остальные работают/)
  assert.equal(w.store.getTask(id)!.state, 'running')
  w.runner.say(`${id}-3`, 'синий'); await w.until(`${id}-3`, 'done')
  assert.ok(!w.store.journal(`${id}-2`).some(({ kind }) => kind === 'user')); stay = false; await over(w, id)
  assert.equal(w.notes.filter(note => note.includes('остановилась')).length, 1)
  assert.equal(w.store.legs(`${id}-2`).length, 1)
})

test('words that come at the very moment of a join are not lost', async () => {
  for (const which of ['first', 'last']) {
    const dir = folder(); let told = '', joins = 0
    const w = world({ one: workers(many([[], []]), async ({ prompt, signal, dir: at }, part) => {
      if (prompt.includes('ещё кнопку')) { writeFileSync(join(at, 'button'), 'x'); return }
      if (part === '2') await held(signal, () => w.store.getTask(`${id}-2`)!.state === 'done')
      writeFileSync(join(at, `p${part}`), 'x')
    }) }, crews(dir))
    const change = w.store.updateTask.bind(w.store)
    w.store.updateTask = (task, patch) => {
      const done = change(task, patch)
      if (patch.writing && ++joins === (which === 'first' ? 1 : 2) && !told) w.runner.say(told = `${id}-${which === 'first' ? 2 : 3}`, 'и ещё кнопку')
      return done
    }
    const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); await over(w, id)
    assert.ok(told); assert.deepEqual(readdirSync(dir).filter(name => /^(p\d|button)$/.test(name)), ['button', 'p1', 'p2'], which)
    assert.equal(w.calls.filter(({ prompt }) => prompt.includes('ещё кнопку')).length, 1)
  }
})

test('the check is red in a clean copy: nobody begins before the owner has decided, and then all of them do', async () => {
  const dir = folder(); let now = 0
  const w = world({ one: workers(many([[], [], []], { check: 'sleep 0.1; test -e p1' }), async ({ dir: at, signal }, part) => { now++; await held(signal, () => now === 3); writeFileSync(join(at, `p${part}`), 'x') }) }, crews(dir, { copy: 'folder' }), undefined, 1000)
  const begun: string[] = [], change = w.store.updateTask.bind(w.store)
  w.store.updateTask = (task, patch) => { if (patch.state === 'running') begun.push(task); return change(task, patch) }
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); const task = await w.until(id, 'stopped', 'done', 'failed')
  assert.match(task.note!, /в чистой копии проверка/); await sleep(300)
  assert.equal(w.calls.length, 1, 'only the lead has worked'); assert.ok(!begun.includes(`${id}-3`) && !begun.includes(`${id}-4`), 'and nobody looked as if he did')
  assert.deepEqual(w.store.steps(id).slice(1).map(({ id }) => w.store.legs(id).length), [0, 0, 0]); assert.equal(w.notes.length, 1)
  w.runner.resume(id); await over(w, id) // each waits until all three are at work
})

test('tokens and attempts are counted over all parts, and no more than those at work go over the limit', async () => {
  const dir = folder()
  const w = world({ one: async function* ({ prompt, dir: at }) {
    const part = partOf(prompt)
    if (part === 'plan') { yield say(many([[], [], [], [], []])); yield end; return }
    await sleep(60); writeFileSync(join(at, `p${part}`), 'x')
    yield { type: 'usage', usage: { input: 600_000, output: 0 } }; yield* DONE
  } }, { ...crews(dir, { limits: { parallel: 2, tokens: 1 } }), maxParallel: 5 })
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  const task = await w.until(id, 'stopped', 'done', 'failed'); assert.equal(task.state, 'stopped')
  const legs = w.store.steps(id).slice(1).flatMap(({ id }) => w.store.legs(id)).length
  assert.ok(legs >= 2 && legs <= 3, `${legs} legs of 0.6 with a limit of 1 and two at once`); assert.match(task.note!, /токен/)

  const other = folder(), v = world({ one: workers(many([[], [], [], [], []]), ({ dir: at }, part) => { writeFileSync(join(at, `p${part}`), 'x') }) }, crews(other, { limits: { legs: 5, parallel: 2 } }))
  const { id: tried } = v.runner.submit({ dir: other, prompt: 'Сделай' }); v.runner.start()
  const over_ = await v.until(tried, 'stopped', 'done', 'failed'); assert.equal(over_.state, 'stopped', over_.note)
  const all = v.store.steps(tried).flatMap(({ id }) => v.store.legs(id)).length; assert.ok(all >= 5 && all <= 6, `${all}`)
})

test('not wanted while a part is unfinished: nothing is left of it, and the folder is untouched', async () => {
  const dir = folder()
  const w = world({ one: workers(many([[], []]), async ({ dir: at, signal }, part) => { writeFileSync(join(at, `p${part}`), 'x'); if (part === '2') await held(signal, () => false) }) }, crews(dir, { copy: 'folder' }))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); await born(w, `${id}-3`); await w.until(`${id}-2`, 'done')
  await w.runner.reject(id); assert.equal(w.store.getTask(id)!.state, 'stopped')
  assert.equal(await worktrees(dir), 1); assert.equal(git(dir, 'branch').split('\n').length, 1); assert.deepEqual(readdirSync(dir).filter(name => name !== '.git'), ['a.txt'])
})

test('an agent that writes his own again after a clash is asked once, and what is lost all the same is written down', async () => {
  for (const stubborn of [false, true]) {
    const dir = folder(), told: string[] = []
    const w = world({ one: workers(many([[], []]), async ({ dir: at, prompt, signal }) => {
      const mine = at.endsWith('-2') ? 'первая\n' : 'вторая\n'
      if (prompt.includes('правка другой части пропала')) { told.push(prompt); if (!stubborn) { assert.equal(git(at, 'show', `${/git show (\w+):ПУТЬ/.exec(prompt)![1]}:a.txt`), 'первая'); writeFileSync(join(at, 'a.txt'), 'первая\nвторая\n') } return }
      if (mine === 'вторая\n') await held(signal, () => w.store.getTask(`${id}-2`)!.state === 'done')
      writeFileSync(join(at, 'a.txt'), mine)
    }) }, crews(dir))
    const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); await over(w, id)
    assert.equal(told.length, 1); assert.match(told[0], /В a\.txt осталась только твоя правка/)
    assert.equal(read(dir, 'a.txt'), stubborn ? 'вторая\n' : 'первая\nвторая\n')
    assert.equal(w.store.journal(id).some(({ text }) => text.includes('правка другой части не вошла')), stubborn)
  }
})

test('the owner has changed the same places before the last part was ready: it is he who joins them, not the reviewer', async () => {
  const dir = folder(), marks: string[] = []; let stay = true
  const w = world({ one: workers(many([[], []], { review: true }), async ({ dir: at, signal }, part) => {
    if (read(at, 'a.txt').includes('<<<<<<<')) { marks.push(part); if (part !== 'review') writeFileSync(join(at, 'a.txt'), 'владелец и команда\n') }
    if (part === 'review') return json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })
    if (at.endsWith('-2')) writeFileSync(join(at, 'a.txt'), 'команда\n')
    else if (at.endsWith('-3')) { writeFileSync(join(at, 'p2'), 'x'); if (stay) await held(signal, () => false) }
  }) }, crews(dir, { copy: 'folder' }))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  await born(w, `${id}-3`); await w.until(`${id}-2`, 'done'); await sleep(300); w.runner.stop(id); stay = false
  writeFileSync(join(dir, 'a.txt'), 'владелец\n')
  await assert.rejects(w.runner.accept(id, (await w.runner.handover(id)).lost.map(({ path }) => path)), /те же места/)
  w.runner.resume(id); await over(w, id)
  assert.equal(marks.length, 1); assert.notEqual(marks[0], 'review')
  await w.runner.accept(id); assert.equal(read(dir, 'a.txt'), 'владелец и команда\n'); assert.ok(existsSync(join(dir, 'p2')))
})

test('the edits of the owner could not be brought over: the last part says why, and going on brings them', async () => {
  const dir = folder(); let stay = true
  const w = world({ one: workers(many([[], []]), async ({ dir: at, signal }) => {
    if (read(at, 'a.txt').includes('<<<<<<<')) writeFileSync(join(at, 'a.txt'), 'владелец и команда\n')
    else if (at.endsWith('-2')) writeFileSync(join(at, 'a.txt'), 'команда\n')
    else if (at.endsWith('-3')) { writeFileSync(join(at, 'p2'), 'x'); if (stay) await held(signal, () => false) }
  }) }, crews(dir, { copy: 'folder' }))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  await born(w, `${id}-3`); await w.until(`${id}-2`, 'done'); await sleep(300); w.runner.stop(id); stay = false
  writeFileSync(join(dir, 'a.txt'), 'владелец\n')
  await assert.rejects(w.runner.accept(id, (await w.runner.handover(id)).lost.map(({ path }) => path)), /те же места/)
  const runner = w.runner as any, real = runner.catchUp
  runner.catchUp = async () => { throw new Error('диск полон') }
  w.runner.resume(id)
  const part = await w.until(`${id}-3`, 'stopped', 'failed', 'done'); assert.deepEqual([part.state, part.note], ['stopped', 'диск полон'])
  runner.catchUp = real
  w.runner.resume(id); assert.equal((await over(w, id)).state, 'done')
  await w.runner.accept(id); assert.equal(read(dir, 'a.txt'), 'владелец и команда\n'); assert.ok(existsSync(join(dir, 'p2')))
})

test('the copies of the parts were deleted by somebody: they come back with what was done there', async () => {
  const dir = folder(); let stay = true
  const w = world({ one: async function* (request) {
    if (partOf(request.prompt) === 'plan') { yield say(many([[], []])); yield end; return }
    yield { type: 'tool', name: 'Bash', summary: 'x' }
    if (stay) { writeFileSync(join(request.dir, `half-${request.dir.at(-1)}`), 'x'); await held(request.signal, () => false) }
    yield* DONE
  } }, crews(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  await born(w, `${id}-3`); const parts = w.store.steps(id).slice(1)
  for (let i = 0; i < 2000 && !parts.every(({ dir: at }) => existsSync(join(at, `half-${at.at(-1)}`))); i++) await sleep(5)
  w.runner.stop(id); for (let i = 0; i < 2000 && !parts.every(({ id }) => w.store.legs(id).at(-1)?.snapshot); i++) await sleep(5)
  await sleep(100); for (const { dir: at } of parts) rmSync(at, { recursive: true })
  stay = false; w.runner.resume(id); await over(w, id)
  assert.ok(existsSync(join(dir, 'half-2')) && existsSync(join(dir, 'half-3'))); assert.equal(await worktrees(dir), 1)
})

test('a limit of the whole task that stops the parts one by one is told once before the end', async () => {
  const dir = folder(); let stay = true
  const w = world({ one: workers(many([[], [], []]), async ({ dir: at, signal }, part) => { await held(signal, () => !stay); writeFileSync(join(at, `p${part}`), String(Math.random())); return 'BATON: CONTINUE' }) }, crews(dir, { limits: { legs: 5 } }))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  for (let i = 0; i < 2000 && w.calls.length < 4; i++) await sleep(5)
  stay = false; await w.until(id, 'stopped'); await sleep(100)
  assert.ok(w.notes.filter(note => note.startsWith('Часть')).length <= 1, w.notes.join('\n')); assert.equal(w.notes.filter(note => note.startsWith('Нужно ваше решение')).length, 1)
})
