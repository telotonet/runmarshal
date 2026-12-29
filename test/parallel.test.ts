import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Task } from '../src/types.ts'
import { DONE, end, folder, say, sleep, temp, world, worktrees } from './world.ts'

const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'
const FINE = json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: [] })
const plan = (after: (number[] | undefined)[], more = {}) => json({ steps: after.map((after, i) => ({ who: `М${i + 1}`, title: `Ч${i + 1}`, text: `сделай часть ${i + 1}`, after })), done: ['готово'], ...more })
const put = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text)
const get = (dir: string, name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : undefined
const kind = (prompt: string) => prompt.startsWith('Ты ведущий') ? 'plan' : prompt.startsWith('Ты проверяющий') ? 'review' : /сделай часть (\d)/.exec(prompt)?.[1] ?? 'go on'
const crew = (dir: string, more = {}, common = {}) => ({ crews: { site: { name: 'Сайт', project: dir, ...more } }, idleMinutes: 2000, ...common })
const copies = () => existsSync(join(temp, 'data/worktrees')) ? readdirSync(join(temp, 'data/worktrees')) : []
const quiet = async (dir: string) => await worktrees(dir) === 1

test('three parts at once: own folders, joined, one check, one review', async () => {
  const dir = folder(); put(dir, 'owner.txt', 'dirty\n')
  let now = 0, most = 0; const seen: string[] = [], dirs = new Set<string>()
  const w = world({ one: async function* ({ prompt, dir: at }) {
    const what = kind(prompt); seen.push(what)
    if (what === 'plan') { yield say(plan([[], [], [1, 2]], { check: `echo x >> ${temp}/checks; ls p1 p2 p3` })); yield end; return }
    if (what === 'review') { yield say(FINE); yield end; return }
    dirs.add(at); most = Math.max(most, ++now); assert.equal(get(at, 'owner.txt'), 'dirty\n')
    if (what === '3') assert.ok(get(at, 'p1') && get(at, 'p2'), 'the third sees both')
    await sleep(1500); put(at, `p${what}`, 'x'); now--; yield* DONE
  } }, crew(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  const task = await w.until(id, 'done', 'stopped', 'failed')
  assert.equal(task.state, 'done', task.note); assert.equal(most, 2); assert.equal(dirs.size, 3); assert.ok(dirs.has(dir), 'the third works in the folder')
  assert.deepEqual((await w.runner.changes(id))!.sort(), ['p1', 'p2', 'p3']); assert.ok(await quiet(dir))
  assert.equal(seen.at(-1), 'review'); assert.equal(task.checks!.filter(({ before }) => !before).length, 1)
  await w.runner.undo(id); assert.equal(get(dir, 'p1'), undefined); assert.equal(get(dir, 'owner.txt'), 'dirty\n')
})

test('a clash goes to the one who came second, both edits live, the check runs once when all is joined', async () => {
  const dir = folder(); const calls: string[] = []
  const w = world({ one: async function* ({ prompt, dir: at }) {
    const what = kind(prompt); calls.push(what)
    if (what === 'plan') { yield say(plan([[], []], { review: false, check: 'grep one a.txt && grep two a.txt && ! grep "<<<" a.txt' })); yield end; return }
    const text = get(at, 'a.txt')!
    if (text.includes('<<<<<<<')) { assert.match(prompt, /другая часть/); put(at, 'a.txt', 'one\ntwo\n') } else { await sleep(what === '1' ? 50 : 300); put(at, 'a.txt', what === '1' ? 'one of 1\n' : 'two of 2\n') }
    yield* DONE
  } }, crew(dir, {}))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  const task = await w.until(id, 'done', 'stopped', 'failed')
  assert.equal(task.state, 'done', task.note); assert.equal(get(dir, 'a.txt'), 'one\ntwo\n'); assert.equal(calls.length, 4)
  assert.equal(task.checks!.filter(({ before }) => !before).length, 1); assert.ok(await quiet(dir))
})

test('red after joining: the last one mends it in the common folder', async () => {
  const dir = folder(); const last: string[] = []
  const w = world({ one: async function* ({ prompt, dir: at }) {
    const what = kind(prompt)
    if (what === 'plan') { yield say(plan([[], []], { review: false, check: 'test -e a.txt && { ! test -e p1 || test -e both; }' })); yield end; return }
    if (get(at, 'p1') && get(at, 'p2')) { last.push(at); assert.match(prompt, /не прошла/); put(at, 'both', 'x') } else put(at, `p${what}`, 'x')
    yield* DONE
  } }, crew(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  const task = await w.until(id, 'done', 'stopped', 'failed')
  assert.equal(task.state, 'done', task.note); assert.deepEqual(last, [dir])
  assert.deepEqual((await w.runner.changes(id))!.sort(), ['both', 'p1', 'p2'])
})

test('joining parts skips their service frames, brings real ignored files, and names a clash and a key separately', async () => {
  const dir = folder()
  put(dir, '.gitignore', 'frames/\nout.log\n.env\n')
  execFileSync('git', ['add', '.gitignore'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'ignore'], { cwd: dir })
  const git = (at: string, ...args: string[]) => execFileSync('git', args, { cwd: at, stdio: 'ignore' })
  const w = world({ one: async function* ({ prompt, dir: at }) {
    const what = kind(prompt)
    if (what === 'plan') { yield say(plan([[], []], { review: false })); yield end; return }
    mkdirSync(join(at, 'frames'), { recursive: true })
    put(join(at, 'frames'), `frame-${what}.png`, `снимок ${what}`)
    if (what === '1') {
      await sleep(50)
      put(at, 'out.log', 'журнал части 1\n')
      mkdirSync(join(at, 'app'), { recursive: true })
      git(join(at, 'app'), 'init', '-q')
      put(join(at, 'app'), 'main.go', 'package main\n')
    } else {
      put(at, 'out.log', 'журнал части 2\n')
      put(at, '.env', 'KEY=2\n')
      await sleep(300)
    }
    yield* DONE
  } }, crew(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  const task = await w.until(id, 'done', 'stopped', 'failed')
  assert.equal(task.state, 'done', task.note)
  assert.deepEqual([existsSync(join(dir, 'frames')), existsSync(join(dir, '.env'))], [false, false])
  assert.deepEqual([get(dir, 'out.log'), get(dir, 'app/main.go')], ['журнал части 1\n', 'package main\n'])
  const notes = w.store.journal(id).filter(({ kind, agent }) => kind === 'note' && agent === 'baton').map(({ text }) => text)
  const all = notes.join('\n')
  assert.doesNotMatch(all, /frames/)
  assert.doesNotMatch(all, /или это файл с ключами/)
  assert.ok(notes.some(text => /в папке уже есть своё/.test(text) && text.includes('out.log')), all)
  assert.ok(notes.some(text => /файл(?:ы)? с ключами/.test(text) && text.includes('.env') && !text.includes('out.log')), all)
  assert.ok(await quiet(dir))
})

test('limit 1, no git: in a row in the folder', async () => {
  for (const [git, limits] of [[true, { parallel: 1 }], [false, {}]] as const) {
    const dir = folder(git); let now = 0, most = 0; const dirs = new Set<string>()
    const w = world({ one: async function* ({ prompt, dir: at }) {
      if (kind(prompt) === 'plan') { assert.equal(prompt.includes('одновременно'), false); yield say(plan([[], []], { review: false })); yield end; return }
      dirs.add(at); most = Math.max(most, ++now); await sleep(60); now--; yield* DONE
    } }, crew(dir, { limits }))
    const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
    const task = await w.until(id, 'done', 'stopped', 'failed')
    assert.equal(task.state, 'done', task.note); assert.equal(most, 1); assert.deepEqual([...dirs], [dir]); assert.equal(task.inRow, git ? undefined : 'папка не в git')
  }
})

test('stop keeps the unfinished copies, go on finishes them; undo throws them away', async () => {
  for (const how of ['resume', 'undo'] as const) {
    const dir = folder(); let hold = true
    const w = world({ one: async function* ({ prompt, dir: at, signal }) {
      const what = kind(prompt)
      if (what === 'plan') { yield say(plan([[], []], { review: false })); yield end; return }
      put(at, `p${what === 'go on' ? 'x' : what}`, 'x'); yield { type: 'tool', name: 'Bash', summary: 'x' }
      if (hold && what !== '1') await new Promise(done => signal.addEventListener('abort', done))
      yield* DONE
    } }, crew(dir))
    const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
    while (!w.store.getTask(`${id}-3`)) await sleep(5); await w.until(`${id}-2`, 'done'); await sleep(100)
    assert.ok(get(dir, 'p1')); assert.equal(get(dir, 'p2'), undefined)
    w.runner.stop(id); hold = false
    if (how === 'undo') { await w.runner.undo(id); assert.equal(get(dir, 'p1'), undefined); assert.ok(await quiet(dir)); continue }
    w.runner.resume(id); const task = await w.until(id, 'done', 'failed')
    assert.equal(task.state, 'done', task.note); assert.ok(get(dir, 'p1') && get(dir, 'p2')); assert.ok(await quiet(dir))
  }
})

test('one part cannot go on: the others finish, the word of the owner brings it back, nothing is done twice', async () => {
  const dir = folder(); const told: string[] = []
  const w = world({ one: async function* ({ prompt, dir: at }) {
    const what = kind(prompt)
    if (what === 'plan') { yield say(plan([[], []], { review: false })); yield end; return }
    told.push(what)
    if (what === '2' && !prompt.includes('синий')) { yield say('BATON: BLOCKED какой цвет'); yield end; return }
    await sleep(what === '1' ? 2500 : 0); put(at, `p${what}`, 'x'); yield* DONE
  } }, crew(dir))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  while (!w.store.getTask(`${id}-3`)) await sleep(5); await w.until(`${id}-3`, 'stopped'); assert.equal(w.store.getTask(id)!.state, 'running')
  w.runner.say(`${id}-3`, 'синий')
  const task = await w.until(id, 'done', 'stopped', 'failed')
  assert.equal(task.state, 'done', task.note); assert.deepEqual(told.sort(), ['1', '2', '2']); assert.ok(get(dir, 'p1') && get(dir, 'p2'))
})

test('killed at any moment: every part is there once and no copy is left', async () => {
  for (const pause of [30, 90, 160, 230, 300, 380, 460, 560, 700]) for (const copy of [undefined, 'folder']) {
    const dir = folder(); writeFileSync(join(dir, 'a.txt'), Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n') + '\n'); execFileSync('git', ['commit', '-qam', 'x'], { cwd: dir })
    const script = async function* ({ prompt, dir: at }: { prompt: string, dir: string }) {
      const what = kind(prompt)
      if (what === 'plan') { yield say(plan([[], [], []], { review: false, check: 'test -e a.txt' })); yield end; return }
      yield { type: 'tool', name: 'Bash', summary: 'x' } as const
      await sleep(40)
      const n = Number(what) * 8, text = get(at, 'a.txt')!
      if (n && !text.includes(`!${n}!`)) put(at, 'a.txt', text.replace(new RegExp(`^l${n}$`, 'm'), `l${n} !${n}!`))
      if (n) put(at, `p${what}`, 'x')
      yield* DONE
    }
    const first = world({ one: script }, crew(dir, { copy }))
    const { id } = first.runner.submit({ dir, prompt: 'Сделай' }); first.runner.start()
    await sleep(pause); await first.runner.close()
    const second = world({ one: script }, crew(dir, { copy }), { store: first.store }); second.runner.start()
    const task: Task = await second.until(id, 'done', 'stopped', 'failed')
    assert.equal(task.state, 'done', `${pause} ${copy}: ${task.note}`)
    if (copy) await second.runner.accept(id)
    for (const n of [1, 2, 3]) { assert.ok(get(dir, `p${n}`), `${pause} ${copy} p${n}`); assert.equal(get(dir, 'a.txt')!.split(`!${n * 8}!`).length, 2) }
    assert.ok(await quiet(dir), `${pause} ${copy} left`)
  }
})
