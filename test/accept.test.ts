import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { getConfig, updateConfig } from '../src/config.ts'
import { buildGraph } from '../src/graph.ts'
import type { Store } from '../src/store.ts'
import type { AgentEvent, CrewConfig, Task } from '../src/types.ts'
import { openStore } from '../src/store.ts'
import { DONE, end, failed, folder, hang, say, sleep, temp, world } from './world.ts'
import type { Script } from './world.ts'

const answer = (value: unknown): AgentEvent[] => [say(`\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`), end]
const PLAN = { steps: [{ who: 'Мастер', title: 'Всё', text: 'Сделай всё' }], done: ['Работает'] }
const FINE = { criteria: [{ n: 1, met: 'yes', how: 'запустил' }], findings: [] }
const LINES = Array.from({ length: 30 }, (_, index) => `строка ${index + 1}`)

const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const read = (...path: string[]) => readFileSync(join(...path), 'utf8')
const put = (text: string | Buffer, ...path: string[]) => {
  mkdirSync(join(...path, '..'), { recursive: true })
  writeFileSync(join(...path), text)
}

// A project with one long file, so that edits may be far from each other.
function project(fill: (dir: string) => void = () => {}): string {
  const dir = folder()
  put(`${LINES.join('\n')}\n`, dir, 'long.txt')
  put('node_modules\nout.log\n.DS_Store\n', dir, '.gitignore')
  fill(dir)
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'long')
  git(dir, 'branch', '-M', 'main')
  return dir
}
const line = (dir: string, number: number, text: string) =>
  put(read(dir, 'long.txt').split('\n').map((old, index) => index === number - 1 ? text : old).join('\n'), dir, 'long.txt')

function copying(dir: string, builder: Script, crew: Partial<CrewConfig> = {}, reuse?: { store: Store }) {
  const w = world({ lead: () => answer(PLAN), builder, reviewer: () => answer(FINE) }, {
    roles: { lead: { agents: ['lead'] }, builder: { agents: ['builder'] }, reviewer: { agents: ['reviewer'] } },
    crews: { site: { name: 'Сайт', project: dir, copy: 'folder', ...crew } },
  }, reuse, 1000)
  if (!reuse) w.runner.start()
  const work = (prompt: string, ...states: Task['state'][]) => w.until(w.runner.submit({ dir, prompt }).id, ...states.length ? states : ['done' as const])
  // The copy goes away after the answer.
  const gone = async (task: Task) => { for (let i = 0; i < 400 && (existsSync(task.dir) || refs(dir).includes(`baton/${task.id}`)); i++) await sleep(5) }
  const again = async (id: string, text: string) => {
    w.runner.say(id, text)
    await sleep(20)
    return w.until(id, 'done', 'stopped', 'failed')
  }
  const graph = (at?: number) => buildGraph(getConfig(), w.store, w.health, at)
  return { ...w, work, again, gone, graph }
}
const edits = (edit: (dir: string, call: number) => void): Script => function* ({ dir }, call) {
  edit(dir, call)
  yield* DONE
}
const refs = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')

test('the work waits in a copy, and what the owner has not committed is in it, whole and not a part of the difference', async () => {
  const dir = project()
  line(dir, 1, 'моё')
  put('ещё не в git\n', dir, 'new.txt')
  put('секрет\n', dir, '.env')
  mkdirSync(join(dir, 'node_modules/left-pad'), { recursive: true })
  put('module.exports = 1\n', dir, 'node_modules/left-pad/index.js')
  const w = copying(dir, edits(copy => {
    assert.equal(read(copy, 'long.txt').split('\n')[0], 'моё')
    assert.equal(read(copy, 'new.txt'), 'ещё не в git\n')
    assert.ok(existsSync(join(copy, 'node_modules/left-pad/index.js')) && !existsSync(join(copy, '.env')))
    line(copy, 30, 'работа')
    put('ключ\n', copy, 'server.key')
  }))
  const before = git(dir, 'status', '--porcelain')
  const task = await w.work('Сделай')

  assert.equal(git(dir, 'status', '--porcelain'), before, 'the folder is as it was')
  assert.match(w.notes.at(-1)!, /^Ждёт приёмки: Сделай/)
  assert.match(w.calls[1].prompt, new RegExp(`отдельная копия проекта: ${task.dir}`))
  const card = await w.runner.handover(task.id)
  assert.deepEqual(card.files!.map(({ path, kind, added, removed }) => [path, kind, added, removed]), [['long.txt', 'changed', 1, 1]])
  assert.deepEqual(card.files![0].lines!.slice(-2), ['-строка 30', '+работа'])
  assert.deepEqual([card.asked, card.along, card.lost, card.facts], ['Сделай', ['server.key'], [], [{ text: 'Проверки не было' }, { text: 'Git этого не хранит: server.key' }]])
  const [crew] = w.graph().crews
  assert.deepEqual([crew.state, crew.task!.step, crew.inbox.map(({ id }) => id), crew.recent], ['you', 'Ждёт приёмки', [task.id], []])

  const accepted = await w.runner.accept(task.id)
  assert.deepEqual([accepted.state, accepted.copy!.end], ['done', 'accepted'])
  assert.deepEqual([read(dir, 'long.txt').split('\n')[0], read(dir, 'long.txt').split('\n')[29], read(dir, '.env')], ['моё', 'работа', 'секрет\n'])
  assert.equal(git(dir, 'log', '--oneline').split('\n').length, 2, 'no commit')
  assert.deepEqual([w.graph().attention, w.graph().crews[0].task!.accepted, w.graph().crews[0].inbox], [[], 'folder', []])
  await w.gone(task)
  assert.deepEqual([existsSync(task.dir), refs(dir), git(dir, 'worktree', 'list').split('\n').length], [false, 'main', 1])
  await assert.rejects(w.runner.accept(task.id), /работа уже принята/)
  assert.throws(() => w.runner.say(task.id, 'ещё'), /уже принята\. Поставьте новую задачу/)
  assert.throws(() => w.runner.resume(task.id), /уже принята/)
})

test('one work is accepted and another is not: only the first gets into the folder', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => put(`${call}\n`, copy, `file${call}.txt`)))
  const [first, second] = [await w.work('Первая'), await w.work('Вторая')]
  const later = Date.now() + 4 * 24 * 60 * 60_000
  assert.deepEqual(w.graph(later).attention.map(({ text, action, task }) => [text, action, task]),
    [['Ждёт приёмки: Вторая', 'accept', second.id], ['Ждёт приёмки: Первая', 'accept', first.id]], 'nothing is forgotten in four days')

  const rejected = await w.runner.reject(second.id)
  assert.equal(rejected.state, 'stopped')
  await w.runner.accept(first.id)
  await Promise.all([first, second].map(w.gone))
  assert.deepEqual([existsSync(join(dir, 'file1.txt')), existsSync(join(dir, 'file2.txt')), existsSync(second.dir), refs(dir)], [true, false, false, 'main'])
  assert.equal(git(dir, 'show', `refs/baton/${second.id}-2/1:file2.txt`), '2', 'the snapshots stay')
  assert.deepEqual([w.graph().attention, w.graph().crews[0].inbox, w.graph().crews[0].task!.undone], [[], [], true])
  assert.throws(() => w.runner.say(second.id, 'передумал'), /уже отклонена/)
  await assert.rejects(w.runner.undo(second.id), /ничего не меняла/)
})

test('the same places: nothing is touched, and the crew puts both edits together', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => {
    if (call === 1) line(copy, 5, 'работа')
    else put(read(copy, 'long.txt').replace(/<<<<<<<[^\n]*\n([^]*?)=======\n([^]*?)>>>>>>>[^\n]*\n/, '$1$2'), copy, 'long.txt')
  }))
  const task = await w.work('Сделай')
  line(dir, 5, 'моё')
  line(dir, 25, 'тоже моё')
  const mine = read(dir, 'long.txt')
  await assert.rejects(w.runner.accept(task.id), /меняли те же места: long\.txt\. Ничего не тронуто/)
  assert.equal(read(dir, 'long.txt'), mine)
  assert.equal((await w.runner.handover(task.id)).behind, true)

  w.runner.say(task.id, 'Соедини правки')
  await sleep(20)
  await w.until(task.id, 'done')
  assert.match(w.calls[3].prompt, /В файлах long\.txt обе правки стоят рядом между метками/)
  assert.match(w.calls[4].prompt, /-моё|моё\n\+работа/, 'the reviewer sees only the difference with the folder of today')
  assert.doesNotMatch(w.calls[4].prompt, /\+тоже моё/)
  await w.runner.accept(task.id)
  assert.deepEqual([4, 5, 25].map(index => read(dir, 'long.txt').split('\n')[index]), ['моё', 'работа', 'тоже моё'])
})

test('marks of a conflict never get into the folder', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => { if (call === 1) line(copy, 5, 'работа') }))
  const task = await w.work('Сделай')
  line(dir, 5, 'моё')
  await assert.rejects(w.runner.accept(task.id), /те же места/)
  w.runner.say(task.id, 'Соедини')
  await sleep(20)
  await w.until(task.id, 'done')
  await assert.rejects(w.runner.accept(task.id), /ещё не соединены: long\.txt/)
  assert.equal(read(dir, 'long.txt').split('\n')[4], 'моё')
})

test('edits of the owner in other places stay, and a file git does not see is not written over', async () => {
  const dir = project()
  const w = copying(dir, edits(copy => {
    line(copy, 5, 'работа')
    put('*.tmp\n', copy, '.gitignore')
    put('новый\n', copy, 'out.log')
  }))
  const task = await w.work('Сделай')
  line(dir, 25, 'моё')
  put('мой журнал\n', dir, 'out.log')
  await assert.rejects(w.runner.accept(task.id), /уже лежит в папке: out\.log\. Ничего не тронуто/)
  assert.deepEqual([read(dir, 'out.log'), read(dir, 'long.txt').split('\n')[4]], ['мой журнал\n', 'строка 5'])
  rmSync(join(dir, 'out.log'))
  await w.runner.accept(task.id)
  assert.deepEqual([4, 24].map(index => read(dir, 'long.txt').split('\n')[index]), ['работа', 'моё'])
})

test('an acceptance cut off in the middle is repeated without doing anything twice', async () => {
  const dir = project()
  const w = copying(dir, edits(copy => {
    appendFileSync(join(copy, 'long.txt'), 'строка 30\n')
    put('x\n', copy, 'other.txt')
  }))
  const task = await w.work('Сделай')
  // One file was written before the daemon went down.
  appendFileSync(join(dir, 'long.txt'), 'строка 30\n')
  await w.runner.accept(task.id)
  assert.equal(read(dir, 'long.txt'), `${[...LINES, 'строка 30'].join('\n')}\n`)
  assert.equal(read(dir, 'other.txt'), 'x\n')
})

test('an accepted work can be taken back, though others have worked in the folder meanwhile', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => call === 1 ? line(copy, 5, 'работа') : line(copy, 20, 'другая')))
  const [first, second] = [await w.work('Первая'), await w.work('Вторая')]
  await w.runner.accept(first.id)
  await w.runner.accept(second.id)
  assert.deepEqual(w.graph().crews[0].recent.map(({ id, accepted }) => [id, accepted]), [[first.id, 'folder']])
  const back = await w.runner.undo(first.id)
  assert.equal(back.note, 'изменения отменены')
  assert.deepEqual([4, 19].map(index => read(dir, 'long.txt').split('\n')[index]), ['строка 5', 'другая'])
  assert.equal(w.graph().crews[0].recent.find(({ id }) => id === first.id)!.state, 'stopped')
})

test('an accepted copy is still taken back by a merge, keeping the owner\'s edit in the same file', async () => {
  const dir = project()
  const w = copying(dir, edits(copy => line(copy, 5, 'работа')))
  const task = await w.work('Сделай')
  await w.runner.accept(task.id)
  line(dir, 25, 'моё')
  await w.runner.undo(task.id)
  assert.deepEqual([4, 24].map(index => read(dir, 'long.txt').split('\n')[index]), ['строка 5', 'моё'])
})

test('a work accepted while another task stood is not taken back together with it', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => line(copy, call === 2 ? 5 : 20, `работа ${call}`)))
  // A crew without a copy, stopped halfway.
  updateConfig(raw => { raw.crews.plain = { name: 'Прямо', project: dir } })
  const stood = w.runner.submit({ dir, prompt: 'Стоит', crew: 'plain', mode: 'solo' })
  await w.until(stood.id, 'done')
  const task = await w.until(w.runner.submit({ dir, prompt: 'Сделай', crew: 'site' }).id, 'done')
  await w.runner.accept(task.id)
  w.runner.say(stood.id, 'ещё')
  await sleep(20)
  await w.until(stood.id, 'done')
  await assert.rejects(w.runner.undo(stood.id), /работала другая.*Ничего не тронуто/)
  assert.equal(read(dir, 'long.txt').split('\n')[4], 'работа 2')
})

test('into a branch: one commit of the owner on the main branch, the folder is not touched', async () => {
  const dir = project()
  git(dir, 'checkout', '-qb', 'draft')
  put('черновик\n', dir, 'draft.txt')
  const main = git(dir, 'rev-parse', 'main')
  const w = copying(dir, edits((copy, call) => {
    assert.ok(!existsSync(join(copy, 'draft.txt')), 'made from the main branch, not from the folder')
    put(`работа ${call}\n`, copy, 'done.txt')
    git(copy, 'add', '.')
    git(copy, 'commit', '-qm', 'агент закоммитил сам')
  }), { copy: 'branch' })
  const before = git(dir, 'status', '--porcelain')
  const [first, second, plain] = [await w.work('AD-12 Поправить форму'), await w.work('AD-12 Поправить форму'), await w.work('Без номера')]
  assert.equal((await w.runner.handover(first.id)).base!.name, 'main')
  assert.equal((await w.runner.accept(first.id)).copy!.branch, 'AD-12')
  assert.equal((await w.runner.accept(second.id)).copy!.branch, 'AD-12-2')
  assert.equal((await w.runner.accept(plain.id)).copy!.branch, `task-${plain.id}`)
  assert.equal(git(dir, 'log', '--format=%an <%ae>|%cn|%B|%P', 'main..AD-12'), `Owner <owner@example.com>|Owner|AD-12 Поправить форму\n|${main}`)
  assert.equal(git(dir, 'show', 'AD-12:done.txt'), 'работа 1')
  assert.deepEqual([git(dir, 'status', '--porcelain'), git(dir, 'branch', '--show-current'), git(dir, 'rev-parse', 'main')], [before, 'draft', main])
  await assert.rejects(w.runner.undo(first.id), /лежит в ветке AD-12/)

  const lost = folder()
  git(lost, 'branch', '-M', 'trunk')
  const other = copying(lost, () => DONE, { copy: 'branch' })
  assert.match((await other.work('x', 'failed')).note!, /не нашлась основная ветка/)
})

test('a note of the owner: the same copy, a correction, a review, and it waits again', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => call === 1 ? line(copy, 5, 'раз') : line(copy, 6, `после «${read(copy, 'long.txt').split('\n')[4]}»`)))
  const task = await w.work('Сделай')
  w.runner.say(task.id, 'Ещё строку')
  assert.deepEqual([w.graph().crews[0].inbox, w.graph().attention], [[], []])
  await sleep(20)
  await w.until(task.id, 'done')
  assert.deepEqual(w.store.steps(task.id).map(({ step }) => step), ['plan', 'build', 'review', 'fix', 'review'])
  assert.equal(w.graph().crews[0].inbox.length, 1)
  await w.runner.accept(task.id)
  assert.deepEqual(read(dir, 'long.txt').split('\n').slice(4, 6), ['раз', 'после «раз»'])
})

test('nothing was changed: nothing to accept, and more can be asked for', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => { if (call === 2) line(copy, 5, `видит ${read(copy, 'long.txt').split('\n')[0]}`) }))
  const task = await w.work('Посмотри')
  assert.match(w.notes.at(-1)!, /^(Готово|Проверьте результат): /)
  assert.deepEqual([w.graph().crews[0].inbox, w.graph().attention], [[], []])
  await w.gone(task)
  assert.ok(!existsSync(task.dir))
  await assert.rejects(w.runner.accept(task.id), /принимать нечего/)

  line(dir, 1, 'моё')
  w.runner.say(task.id, 'А теперь сделай')
  await sleep(20)
  await w.until(task.id, 'done')
  assert.deepEqual((await w.runner.handover(task.id)).files!.map(({ added }) => added), [1], 'the edit of the owner is not a part of it')
  await w.runner.accept(task.id)
  assert.equal(read(dir, 'long.txt').split('\n')[4], 'видит моё')
})

test('the copy is prepared, and a red check before the work is a question to the owner', async () => {
  const dir = project()
  const w = copying(dir, edits(copy => put('готово\n', copy, 'ready.txt')), { prepare: 'echo lib > lib.txt', check: 'cat lib.txt && test -f ready.txt' })
  const task = await w.work('Сделай', 'stopped')
  assert.match(task.note!, /в чистой копии проверка .* не проходит/)
  assert.deepEqual(w.calls.map(({ agent }) => agent), ['lead'], 'nobody has worked for nothing')
  w.runner.resume(task.id)
  await sleep(20)
  await w.until(task.id, 'done')
  assert.deepEqual((await w.runner.handover(task.id)).files!.map(({ path }) => path), ['ready.txt'], 'what the preparation has made is not the work')

  const bad = copying(project(), () => DONE, { prepare: 'echo нет сети; exit 3' })
  const stopped = await bad.work('Сделай', 'stopped')
  assert.match(stopped.note!, /копия не подготовилась, команда «echo нет сети; exit 3»: нет сети/)
  assert.equal(bad.calls.length, 0)
  bad.runner.resume(stopped.id)
  await sleep(20)
  await bad.until(stopped.id, 'done')
})

test('one crew does one thing at a time, and another one works in the folder meanwhile', async () => {
  const dir = project()
  const w = copying(dir, hang)
  updateConfig(raw => { raw.crews.plain = { name: 'Прямо', project: dir } })
  const first = w.runner.submit({ dir, prompt: 'Первая', crew: 'site' })
  const second = w.runner.submit({ dir, prompt: 'Вторая', crew: 'site' })
  await w.seen(2)
  const plain = w.runner.submit({ dir, prompt: 'Прямо', crew: 'plain', mode: 'solo' })
  assert.deepEqual([first, second, plain].map(({ id }) => w.store.getTask(id)!.state), ['running', 'queued', 'running'])
  await assert.rejects(w.runner.accept(first.id), /ещё работает/)
  await w.runner.reject(first.id)
  await w.gone(first)
  assert.ok(!existsSync(first.dir), 'a task in work can be given up at once')
})

test('nothing is accepted while somebody works in the folder', async () => {
  const dir = project()
  const w = copying(dir, (request, call) => call === 1 ? edits(copy => line(copy, 5, 'работа'))(request, call) : hang(request))
  const task = await w.work('Сделай')
  updateConfig(raw => { raw.crews.plain = { name: 'Прямо', project: dir } })
  const other = w.runner.submit({ dir, prompt: 'Прямо', crew: 'plain', mode: 'solo' })
  await w.seen(4)
  await assert.rejects(w.runner.accept(task.id), /работает другая задача/)
  w.runner.stop(other.id)
  for (let i = 0; i < 1000 && w.store.steps(other.id).some(({ id }) => w.store.legs(id).some(({ endedAt }) => !endedAt)); i++) await sleep(5)
  await sleep(20)
  const twice = await Promise.allSettled([w.runner.accept(task.id), w.runner.accept(task.id)])
  assert.deepEqual(twice.map(({ status }) => status), ['fulfilled', 'rejected'])
  assert.equal(read(dir, 'long.txt').split('\n')[4], 'работа')
})

test('a restart: a waiting work waits on, a copy made halfway is made anew, and what is left behind goes', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => put(`${call}\n`, copy, 'x.txt')))
  const kept = await w.work('Ждёт')
  const broken = w.runner.submit({ dir, prompt: 'Прервана' })
  w.runner.stop(broken.id)
  await w.runner.close()
  // The daemon went down between the folder of the copy and its record.
  mkdirSync(join(broken.dir, 'мусор'), { recursive: true })
  const done = await w.runner.accept(kept.id)
  await w.gone(kept)
  git(dir, 'worktree', 'add', '-q', '-B', `baton/${kept.id}`, done.dir)

  const again = copying(dir, edits(copy => {
    assert.ok(!existsSync(join(copy, 'мусор')))
    put('2\n', copy, 'y.txt')
  }), {}, { store: w.store })
  again.runner.start()
  again.runner.resume(broken.id)
  await sleep(20)
  await again.until(broken.id, 'done')
  await again.gone(kept)
  assert.deepEqual([existsSync(kept.dir), again.graph().crews[0].inbox.map(({ id }) => id)], [false, [broken.id]])
})

test('a project inside a repository, and a folder without git', async () => {
  const root = project()
  mkdirSync(join(root, 'web'))
  put('a\n', root, 'web/page.txt')
  const dir = join(root, 'web')
  const w = copying(dir, edits(copy => {
    put('b\n', copy, 'page.txt')
    line(join(copy, '..'), 5, 'работа')
  }))
  const task = await w.work('Сделай')
  assert.ok(task.dir.endsWith('/web'))
  await w.runner.accept(task.id)
  assert.deepEqual([read(dir, 'page.txt'), read(root, 'long.txt').split('\n')[4]], ['b\n', 'работа'])
  await w.gone(task)
  assert.ok(!existsSync(join(task.dir, '..')))

  const plain = folder(false)
  assert.throws(() => copying(plain, () => DONE).runner.submit({ dir: plain, prompt: 'x' }), /не git-репозиторий/)
})

test('a stopped work can be taken as it is, and linked crews hear only of what was accepted', async () => {
  const dir = project()
  const w = copying(dir, function* ({ dir: copy }, call) {
    if (existsSync(join(copy, 'long.txt'))) line(copy, 5, `половина ${call}`)
    yield* call === 1 ? [say('BATON: BLOCKED какой цвет?'), end] : DONE
  })
  const task = await w.work('Сделай', 'stopped')
  assert.deepEqual(w.graph().attention.map(({ action }) => action), ['say'], 'a question stays a question')
  assert.equal(w.graph().crews[0].inbox.length, 1)
  assert.match((await w.runner.handover(task.id)).why!, /какой цвет/)

  updateConfig(raw => { raw.crews.other = { name: 'Другая', project: folder() } })
  w.store.addLink({ id: 'l', from: 'site', to: 'other', createdAt: 1 })
  const told = async () => {
    const from = w.calls.length
    await w.until(w.runner.submit({ dir: getConfig().crews.other.project, prompt: 'y' }).id, 'done', 'failed')
    return /закончила задачу/.test(w.calls[from].prompt)
  }
  const done = await w.work('Вторая')
  assert.equal(await told(), false)
  await w.runner.accept(done.id)
  assert.equal(await told(), true)
  await w.runner.undo(done.id)
  assert.equal((await w.runner.accept(task.id)).state, 'done', 'half of a work may be enough for the owner')
  assert.equal(read(dir, 'long.txt').split('\n')[4], 'половина 1')
})

// ---------- nothing is lost without a word ----------

test('a folder that does not let the work in stays as it was, to the last byte', async () => {
  const dir = project(dir => {
    put('a\n', dir, 'aaa.txt')
    put('r\n', dir, 'closed/file.txt')
    put('z\n', dir, 'zeta.txt')
  })
  put('z\nмоя строка\n', dir, 'zeta.txt')
  chmodSync(join(dir, 'closed'), 0o555)
  const w = copying(dir, edits(copy => {
    put('a2\n', copy, 'aaa.txt')
    chmodSync(join(copy, 'closed'), 0o755)
    put('r2\n', copy, 'closed/file.txt')
    put('new\n', copy, 'fresh/new.txt')
    put(`сверху\n${read(copy, 'zeta.txt')}`, copy, 'zeta.txt')
  }))
  const task = await w.work('Сделай')
  await assert.rejects(w.runner.accept(task.id), /папка не дала записать изменения: .*Всё в ней осталось как было/)
  assert.deepEqual([read(dir, 'aaa.txt'), read(dir, 'closed/file.txt'), read(dir, 'zeta.txt'), existsSync(join(dir, 'fresh'))], ['a\n', 'r\n', 'z\nмоя строка\n', false])
  chmodSync(join(dir, 'closed'), 0o755)
  await w.runner.accept(task.id)
  assert.deepEqual([read(dir, 'aaa.txt'), read(dir, 'closed/file.txt'), read(dir, 'zeta.txt')], ['a2\n', 'r2\n', 'сверху\nz\nмоя строка\n'])
})

test('a file takes the place of a folder: what Finder has left there is no hindrance, a file of the owner is', async () => {
  const dir = project(dir => put('a\n', dir, 'utils/index.js'))
  put('мусор', dir, 'utils/.DS_Store')
  put('моё\n', dir, 'utils/out.log')
  const w = copying(dir, edits(copy => {
    rmSync(join(copy, 'utils'), { recursive: true })
    put('файл\n', copy, 'utils')
  }))
  const task = await w.work('Сделай')
  await assert.rejects(w.runner.accept(task.id), /уже лежит в папке: utils\/out\.log\. Ничего не тронуто/)
  assert.equal(read(dir, 'utils/index.js'), 'a\n')
  rmSync(join(dir, 'utils/out.log'))
  await w.runner.accept(task.id)
  assert.equal(read(dir, 'utils'), 'файл\n')
})

test('a file becomes a folder, a folder a link, and a link another one, there and back', async () => {
  const dir = project(dir => {
    put('x\n', dir, 'flat')
    put('y\n', dir, 'papers/in.txt')
    symlinkSync('flat', join(dir, 'link'))
  })
  const w = copying(dir, edits(copy => {
    for (const path of ['link', 'papers', 'flat']) rmSync(join(copy, path), { recursive: true })
    put('x\n', copy, 'flat/x.txt')
    symlinkSync('flat', join(copy, 'papers'))
    symlinkSync('long.txt', join(copy, 'link'))
  }))
  const task = await w.work('Сделай')
  await w.runner.accept(task.id)
  assert.deepEqual([read(dir, 'papers/x.txt'), readlinkSync(join(dir, 'link'))], ['x\n', 'long.txt'])
  await w.runner.undo(task.id)
  assert.deepEqual([git(dir, 'status', '--porcelain'), read(dir, 'link')], ['', 'x\n'])
})

test('what git does not keep goes to the folder too, and is never deleted without a word', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => {
    if (call === 1) put('KEY=1\n', copy, '.env')
    else if (call === 2) {
      line(copy, 5, 'работа')
      put('main\n', copy, 'app/main.go')
      git(join(copy, 'app'), 'init', '-q')
      put('KEY=2\n', copy, '.env')
      put('x\n', copy, 'node_modules/x/index.js')
    }
  }))
  const env = await w.work('Создай .env')
  assert.match(w.notes.at(-1)!, /^Ждёт приёмки: .*Git этого не хранит: \.env/s)
  assert.deepEqual((({ files, along }) => ({ files, along }))(await w.runner.handover(env.id)), { files: [], along: ['.env'] })
  await w.runner.accept(env.id)
  assert.equal(read(dir, '.env'), 'KEY=1\n')

  const app = await w.work('Создай приложение')
  const card = await w.runner.handover(app.id)
  assert.deepEqual([card.along, card.lost], [['app/'], [{ path: '.env', why: 'в папке уже есть своё, оно и останется' }]])
  await assert.rejects(w.runner.accept(app.id), /нужно ваше согласие: \.env \(в папке уже есть своё.*Ничего не тронуто/)
  assert.ok(existsSync(join(app.dir, '.env')) && !existsSync(join(dir, 'app')))
  await w.runner.accept(app.id, ['.env'])
  assert.deepEqual([read(dir, 'app/main.go'), read(dir, '.env'), read(dir, 'long.txt').split('\n')[4]], ['main\n', 'KEY=1\n', 'работа'])
})

test('into a branch git takes only what it keeps, and what the preparation has made is nobody\'s loss', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => {
    if (call === 2) line(copy, 5, 'работа')
    put('отчёт\n', copy, 'out.log')
  }), { copy: 'branch' })
  const report = await w.work('Напиши отчёт')
  await assert.rejects(w.runner.accept(report.id, ['out.log']), new RegExp(`git не хранит out\\.log\\. Всё это лежит в копии ${report.dir}`))
  const task = await w.work('Сделай')
  await assert.rejects(w.runner.accept(task.id), /out\.log \(git это не хранит, в ветку не попадёт\)/)
  assert.ok((await w.runner.accept(task.id, ['out.log'])).copy!.branch)

  const other = copying(project(), edits(copy => line(copy, 5, 'работа')), { prepare: 'echo KEY=1 > .env; echo x > out.log' })
  const card = await other.runner.handover((await other.work('Сделай')).id)
  assert.deepEqual([card.along, card.lost], [[], []])
})

test('stopped and accepted at once: the last step has its say in the files first, a restart does not lose it either', async () => {
  const slow = (last: () => Promise<unknown>): Script => async function* ({ dir: copy, signal }, call) {
    put(`${call}\n`, copy, `file${call}.txt`)
    if (call === 1) return yield* [say('BATON: CONTINUE'), end]
    yield { type: 'tool', name: 'Edit', summary: 'x' }
    await new Promise(done => signal.addEventListener('abort', done))
    await last()
    put('дописал\n', copy, 'late.txt')
    yield failed('crash', 'killed')
  }
  const until = async (file: string) => { for (let i = 0; i < 1000 && !existsSync(file); i++) await sleep(5) }
  const dir = project()
  const w = copying(dir, slow(() => sleep(100)))
  const task = w.runner.submit({ dir, prompt: 'Сделай' })
  await until(join(task.dir, 'file2.txt'))
  w.runner.stop(task.id)
  await w.runner.accept(task.id)
  assert.deepEqual(['file1.txt', 'file2.txt', 'late.txt'].map(file => existsSync(join(dir, file))), [true, true, true])

  const other = project()
  const killed = copying(other, slow(() => new Promise(() => {})))
  const cut = killed.runner.submit({ dir: other, prompt: 'Сделай' })
  await until(join(cut.dir, 'file2.txt'))
  killed.runner.stop(cut.id)
  // The daemon goes down before the step is closed.
  const next = copying(other, () => DONE, {}, { store: killed.store })
  next.runner.start()
  await next.runner.accept(cut.id)
  assert.ok(existsSync(join(other, 'file2.txt')))
})

test('a picture and a deleted file cannot be joined by lines: the crew hears the truth, and the owner says what stays', async () => {
  const dir = project(dir => {
    put(Buffer.from([0, 1]), dir, 'logo.png')
    put('one\ntwo\n', dir, 'gone.txt')
  })
  const w = copying(dir, edits((copy, call) => {
    if (call > 1) return put('one\nрешено\n', copy, 'gone.txt')
    put(Buffer.from([0, 9]), copy, 'logo.png')
    put('one\nработа\n', copy, 'gone.txt')
  }))
  const task = await w.work('Сделай')
  put(Buffer.from([0, 5]), dir, 'logo.png')
  rmSync(join(dir, 'gone.txt'))
  await assert.rejects(w.runner.accept(task.id), /те же места: gone\.txt, logo\.png/)
  await w.again(task.id, 'Соедини')
  const { prompt } = w.calls.findLast(({ agent }) => agent === 'builder')!
  assert.match(prompt, /gone\.txt, logo\.png: здесь менялось и у владельца, и в этой работе/)
  assert.doesNotMatch(prompt, /<<<<<<</)
  assert.deepEqual(readFileSync(join(task.dir, 'logo.png')), Buffer.from([0, 9]))
  const mine = /git show (\w+):ПУТЬ/.exec(prompt)![1]
  assert.deepEqual(execFileSync('git', ['show', `${mine}:logo.png`], { cwd: dir }), Buffer.from([0, 5]))

  const { lost } = await w.runner.handover(task.id)
  assert.deepEqual(lost.map(({ path }) => path), ['gone.txt', 'logo.png'])
  assert.match(lost[1].why, /Останется как у команды, ваша правка пропадёт/)
  await assert.rejects(w.runner.accept(task.id), /нужно ваше согласие/)
  await w.runner.accept(task.id, ['gone.txt', 'logo.png'])
  assert.deepEqual([readFileSync(join(dir, 'logo.png')), read(dir, 'gone.txt')], [Buffer.from([0, 9]), 'one\nрешено\n'])
})

test('the preparation and the work change the same file: it is accepted whole', async () => {
  const prepare = "sed -i '' 's/^строка 5$/подготовка/' long.txt; echo порт > local.txt; echo x > made.txt"
  const work = edits(copy => {
    line(copy, 6, 'работа')
    put('порт 2\n', copy, 'local.txt')
  })
  for (const copy of ['folder', 'branch'] as const) {
    const dir = project()
    const w = copying(dir, work, { copy, prepare })
    const task = await w.work('Сделай')
    assert.deepEqual((await w.runner.handover(task.id)).files!.map(({ path }) => path), ['local.txt', 'long.txt'])
    const { branch } = (await w.runner.accept(task.id)).copy!
    if (branch) git(dir, 'checkout', '-q', branch)
    assert.deepEqual([read(dir, 'long.txt').split('\n').slice(4, 6), read(dir, 'local.txt'), existsSync(join(dir, 'made.txt'))], [['подготовка', 'работа'], 'порт 2\n', false])
  }
})

test('a name that differs only in the size of its letters is changed on the disk of a Mac, there and back', async () => {
  const dir = project(dir => {
    put('b\n', dir, 'src/button.txt')
    put('c\n', dir, 'src/card.txt')
    put('d\n', dir, 'Lib/deep/one.txt')
  })
  const recase = (copy: string) => {
    git(copy, 'mv', 'src/button.txt', 'src/Button.txt')
    git(copy, 'mv', 'src/card.txt', 'src/Card.txt')
    put('c2\n', copy, 'src/Card.txt')
    git(copy, 'mv', 'Lib', 'tmp')
    git(copy, 'mv', 'tmp', 'lib')
  }
  const names = () => [readdirSync(join(dir, 'src')).sort(), readdirSync(dir).filter(name => /^lib$/i.test(name)), read(dir, 'src/card.txt')]
  const w = copying(dir, edits(recase))
  const task = await w.work('Переименуй')
  await w.runner.accept(task.id)
  assert.deepEqual(names(), [['Button.txt', 'Card.txt'], ['lib'], 'c2\n'])
  await w.runner.undo(task.id)
  assert.deepEqual(names(), [['button.txt', 'card.txt'], ['Lib'], 'c\n'])

  updateConfig(raw => { raw.crews.plain = { name: 'Прямо', project: dir } })
  const plain = await w.until(w.runner.submit({ dir, prompt: 'Переименуй', crew: 'plain', mode: 'solo' }).id, 'done')
  await w.runner.undo(plain.id)
  assert.deepEqual(names(), [['button.txt', 'card.txt'], ['Lib'], 'c\n'])
})

test('no copy is made that would lack what the folder has', async () => {
  const root = project(dir => put('apps/\n', dir, '.gitignore'))
  put('моё\n', root, 'apps/site/index.js')
  const inside = join(root, 'apps/site')
  const w = copying(inside, () => DONE)
  const task = await w.until(w.runner.submit({ dir: inside, prompt: 'x' }).id, 'failed')
  assert.match(task.note!, /копию здесь сделать нельзя: git не хранит эту папку/)
  assert.ok(!existsSync(task.dir))

  const library = folder()
  const dir = project(dir => git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'lib'))
  assert.match((await copying(dir, () => DONE).work('x', 'failed')).note!, /другие репозитории \(lib\)/)
})

test('a work that cannot be remembered: the crew is told why, and the owner too', async () => {
  const dir = project()
  const w = copying(dir, edits((copy, call) => {
    line(copy, 5, `работа ${call}`)
    if (call === 1) git(copy, 'config', 'filter.broken.clean', 'false')
    if (call === 1) git(copy, 'config', 'filter.broken.required', 'true')
    put('*.bad filter=broken\n', copy, '.gitattributes')
    put('x\n', copy, 'x.bad')
  }))
  const task = await w.work('Сделай')
  const told = w.calls.filter(({ agent }) => agent === 'builder')
  assert.equal(told.length, 2)
  assert.match(told[1].prompt, /Работу нельзя взять из копии: .*x\.bad/)
  const card = await w.runner.handover(task.id)
  assert.equal(card.files, undefined)
  assert.match(card.unknown!, new RegExp(`x\\.bad.*Копия лежит в ${task.dir}`))
  await assert.rejects(w.runner.accept(task.id), /точно не известно/)
  // Whatever was in the way has gone.
  git(dir, 'config', '--unset', 'filter.broken.required')
  await w.runner.accept(task.id)
  assert.equal(read(dir, 'long.txt').split('\n')[4], 'работа 2')
})

test('a project that keeps its own side in every merge loses no work', async () => {
  const dir = project(dir => {
    put('long.txt merge=ours\n', dir, '.gitattributes')
    git(dir, 'config', 'merge.ours.driver', 'true')
  })
  const w = copying(dir, edits(copy => line(copy, 5, 'работа')))
  const task = await w.work('Сделай')
  line(dir, 25, 'моё')
  await w.runner.accept(task.id)
  assert.deepEqual([4, 24].map(index => read(dir, 'long.txt').split('\n')[index]), ['работа', 'моё'])
})

test('hidden parts of a project and thousands of files are accepted too', async () => {
  const dir = project(dir => {
    put('a\n', dir, 'keep/a.txt')
    put('h\n', dir, 'hidden/h.txt')
  })
  git(dir, 'sparse-checkout', 'set', 'keep')
  const w = copying(dir, edits(copy => put('new\n', copy, 'hidden/new.txt')))
  await w.runner.accept((await w.work('Сделай')).id)
  assert.equal(read(dir, 'hidden/new.txt'), 'new\n')

  const wide = project(), long = `${'d'.repeat(90)}/${'e'.repeat(90)}`
  const many = copying(wide, edits(copy => { for (let i = 0; i < 6000; i++) put('x', copy, `${long}/file${i}.txt`) }), { copy: 'branch' })
  assert.ok((await many.runner.accept((await many.work('Сделай')).id)).copy!.branch)
})

test('a copy stopped halfway is gone at once, and words about a waiting work are kept for longer than a month', async () => {
  const dir = project()
  const file = join(temp, 'waits.db')
  const w = copying(dir, edits(copy => line(copy, 5, 'работа')), {}, { store: openStore(file) })
  w.runner.start()
  const task = await w.work('Сделай')
  await w.again(task.id, 'ОБЯЗАТЕЛЬНО СИНИЙ')
  const old = Date.now() - 31 * 24 * 60 * 60_000
  for (const { id } of [task, ...w.store.steps(task.id)]) w.store.updateTask(id, { updatedAt: old })
  const words = () => openStore(file).journal(task.id).some(({ text }) => /СИНИЙ/.test(text))
  assert.equal(words(), true)
  await w.runner.accept(task.id)
  w.store.updateTask(task.id, { updatedAt: old })
  assert.equal(words(), false)

  const other = copying(project(), () => DONE, { prepare: 'sleep 5' })
  const half = other.runner.submit({ dir: getConfig().crews.site.project, prompt: 'x' })
  for (let i = 0; i < 1000 && !existsSync(half.dir); i++) await sleep(5)
  other.runner.stop(half.id)
  await other.gone(half)
  assert.ok(!existsSync(half.dir))
})
