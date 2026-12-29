import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { getConfig } from '../src/config.ts'
import { buildGraph } from '../src/graph.ts'
import { openStore } from '../src/store.ts'
import { DONE, end, failed, folder, say, temp, world } from './world.ts'
import type { Script } from './world.ts'

// What goes one after another is the same as before anything could go side by side: rows, prompts, notes and the graph.
// The fixture was written by the code from before it (commit b0786fd): copy this file there and run it with MAKE=1.
const FILE = join(import.meta.dirname, 'fixtures/one-by-one.json'), MAKE = process.env.MAKE === '1'
const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'
const review = (serious: boolean) => json({ criteria: [{ n: 1, met: 'yes', how: 'смотрел' }], findings: serious ? [{ serious, file: 'work', text: 'Сумма неверна' }] : [] })
const plan = (parts: number, more = {}) => json({ steps: Array.from({ length: parts }, (_, i) => ({ who: `Мастер ${i + 1}`, duty: 'дело', title: `Часть ${i + 1}`, text: `сделай часть ${i + 1}` })), done: ['готово'], ...more })
const TIMES = new Set(['at', 'since', 'startedAt', 'endedAt', 'createdAt', 'updatedAt', 'signalAt', 'made', 'ms', 'tookMs', 'until', 'wakeAt', 'heardAt', 'took'])

type Case = [name: string, crew: object, plan: string, git: boolean, submit: object, broken: string[]]
const CASES: Case[] = [
  ['parallel 1', { limits: { parallel: 1 }, check: 'true' }, plan(3), true, {}, []],
  ['no order in the plan', {}, plan(2, { check: 'test -e work' }), true, {}, []],
  ['one part, in a copy', { copy: 'folder', check: 'true' }, plan(1), true, {}, []],
  ['without git', {}, plan(2), false, {}, []],
  ['a trifle', { check: 'true' }, '', true, { mode: 'solo' }, []],
  ['another AI goes on', { check: 'true' }, plan(2), true, {}, ['quota']],
]

async function walk([, crew, planned, git, submit, broken]: Case) {
  const { limits, ...rest } = crew as { limits?: object }
  const dir = folder(git), seen: unknown[] = [], reviews = [review(true), review(false)], falls = [...broken]
  let root = ''
  const clean = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, item) => TIMES.has(key) ? undefined : item)
    .replaceAll(root || '-', 'TASK').replaceAll(dir, 'DIR').replaceAll(temp, 'TEMP').replaceAll(dir.split('/').at(-1)!, 'NAME').replace(/\b[0-9a-f]{40}\b/g, 'HASH').replace(/\b[0-9a-f]{7,12}\b(?=\.\.|\s)/g, 'HASH').replace(/за \d+ сек|\d\d:\d\d/g, 'TIME'))
  const script: Script = async function* ({ prompt, dir: at }) {
    const what = prompt.startsWith('Ты ведущий') ? 'plan' : prompt.startsWith('Ты проверяющий') ? 'review' : 'build'
    // The lead is told now that parts may go at the same time.
    seen.push(clean({ prompt: what === 'plan' && !limits ? 'plan' : prompt, graph: buildGraph(getConfig(), w.store, w.health).crews }))
    if (what === 'plan') { yield say(planned); yield end; return }
    if (what === 'review') { yield say(reviews.shift()!); yield end; return }
    if (falls.shift()) { yield failed('quota', 'лимит'); return }
    writeFileSync(join(at, 'work'), `${existsSync(join(at, 'work')) ? readFileSync(join(at, 'work'), 'utf8') : ''}x\n`); yield* DONE
  }
  const w = world({ one: script, two: script }, { idleMinutes: 2000, crews: { site: { name: 'Сайт', project: dir, duty: 'Витрина', ...rest, ...(limits && !MAKE && { limits }) } } }, undefined, 1000)
  root = w.runner.submit({ dir, prompt: 'Сделай как надо', ...submit }).id; w.runner.start()
  await w.until(root, 'done', 'stopped', 'failed')
  const rows = [w.store.getTask(root)!, ...w.store.steps(root)]
  return { seen, rows: clean(rows), legs: clean(rows.map(({ id }) => w.store.legs(id))), notes: clean(w.notes), graph: clean(buildGraph(getConfig(), w.store, w.health).crews), changes: await w.runner.changes(root) }
}

for (const item of CASES) test(`one after another it is as it was: ${item[0]}`, async () => {
  const now = JSON.parse(JSON.stringify(await walk(item)))
  const kept = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {}
  if (MAKE) return writeFileSync(FILE, JSON.stringify({ ...kept, [item[0]]: now }, null, 1) + '\n')
  assert.deepEqual(now, kept[item[0]])
})

test('a task from before in the middle of its parts goes on, and gets no new fields', async () => {
  const dir = folder(), db = join(temp, 'old.db'), crews = { crews: { site: { name: 'Сайт', project: dir } }, idleMinutes: 2000 }
  const store = openStore(db), at = Date.now(), base = { dir, project: dir, team: 'default', crew: 'site', createdAt: at, updatedAt: at }
  store.createTask({ ...base, id: 'old', title: 'Старая', prompt: 'Старая', state: 'running' })
  const row = (n: number, patch: object) => store.createTask({ ...base, id: `old-${n}`, parent: 'old', title: `Часть ${n}`, prompt: '', state: 'queued', role: 'builder', who: `М${n}`, ...patch })
  row(1, { step: 'plan', role: 'lead', who: 'Ведущий', state: 'done', answer: plan(2, { review: false }) }); row(2, { step: 'build', state: 'done', answer: 'Сделал.' }); row(3, { step: 'build', state: 'running' })
  let asked = 0
  const w = world({ one: () => { asked++; return DONE } }, crews, { store: openStore(db) }); w.runner.start()
  assert.equal((await w.until('old', 'done', 'failed', 'stopped')).state, 'done')
  assert.equal(asked, 1)
  for (const row of [w.store.getTask('old')!, ...w.store.steps('old')]) for (const key of ['after', 'joined', 'writing', 'inRow', 'copy', 'looks']) assert.ok(!(key in row), `${row.id} ${key}`)
  rmSync(db, { force: true })
})
