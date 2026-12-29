import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { apartOf, nextStep, readPlan } from '../src/crew.ts'
import { getConfig } from '../src/config.ts'
import { buildGraph } from '../src/graph.ts'
import { USUAL } from '../src/limits.ts'
import type { OwnRole, Task } from '../src/types.ts'
import { DONE, end, failed, folder, say, skipWaiting, sleep, temp, world } from './world.ts'
import type { Script } from './world.ts'
const json = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\nBATON: DONE'

test('the rule: rounds, readiness, copies', () => {
  const root = { id: 'r', title: 'Т', dir: '/', project: '/', prompt: 'Т', team: 'default', state: 'running', crew: 's', check: 'true', createdAt: 0, updatedAt: 0 } as Task
  let n = 0
  const step = (kind: Task['step'], answer: unknown = 'ok', patch: Partial<Task> = {}): Task => ({ ...root, id: `r-${++n}`, parent: 'r', step: kind, who: 'К', role: kind === 'review' ? 'reviewer' : 'builder', state: 'done', answer: json(answer), updatedAt: n, ...patch })
  const own: OwnRole[] = [{ id: 'sec', title: 'Безопасность', duty: 'дыры', looks: true, after: true }, { id: 'test', title: 'Тестировщик', duty: 'тесты', after: true }, { id: 'des', title: 'Дизайнер', duty: 'вид' }, { id: 'ana', title: 'Аналитик', duty: 'цифры', looks: true }]
  const next = (steps: Task[], limits = {}, patch = {}) => nextStep({ ...root, ...patch }, steps, [], { ...USUAL, ...limits }, own)
  const adds = (steps: Task[], limits = {}, patch = {}) => { const it = next(steps, limits, patch); assert.ok('add' in it); return it.add.map(({ role, needs, apart, looks, check }) => [role, needs, apart, looks, check]) }
  const part = (who: string, after?: number[]) => ({ who, title: who, text: who, after })
  const planned = (...steps: object[]) => step('plan', { steps, done: ['a'] })
  assert.deepEqual(apartOf([{ after: [] }, { after: [] }, { after: [1, 2] }]), [true, true, false])
  assert.deepEqual(apartOf([{ after: [] }, {}, {}]), [false, false, false])
  assert.deepEqual(apartOf([{ after: [] }, { after: [1] }, { after: [1] }, { after: [2, 3] }]), [false, true, true, false])
  assert.deepEqual(adds([planned(part('А', []), part('Б', []))]), [['builder', [], true, undefined, undefined], ['builder', [], true, undefined, undefined]])
  assert.deepEqual(adds([planned(part('дизайнер', []), part('Аналитик', []))]), [['des', [], undefined, undefined, 'true'], ['ana', [], true, true, undefined]], 'one who only looks does not push the writer out of the folder')
  assert.deepEqual(adds([planned(part('А', []), part('Б', []))], { parallel: 1 }), [['builder', undefined, undefined, undefined, undefined], ['builder', undefined, undefined, undefined, 'true']])
  assert.deepEqual(adds([planned(part('А'), part('Б'))], {}, { inRow: 'x' }).map(([, needs, apart]) => [needs, apart]), [[undefined, undefined], [undefined, undefined]])
  assert.throws(() => readPlan(json({ steps: [part('А', [2]), part('Б')], done: ['a'] }), 5), /after/)
  assert.equal(readPlan(json({ steps: [part('А', [2]), part('Б')], done: ['a'] })).steps[0].after, undefined)
  const work = [planned(part('А')), step('build')]
  assert.deepEqual(adds(work), [['test', undefined, undefined, undefined, 'true'], ['sec', [0], undefined, true, undefined], ['reviewer', [0], undefined, undefined, undefined]])
  assert.deepEqual(adds(work, { review: 'never' }).map(([role]) => role), ['test', 'sec'])
  const no = { findings: [] }, bad = { findings: [{ serious: true, text: 'дыра' }] }, fine = { criteria: [{ n: 1, met: 'yes', how: 'x' }], findings: [] }
  const round = (sec: unknown, patch = {}) => [step('review', no, { role: 'test' }), step('review', sec, { role: 'sec', looks: true, who: 'Безопасность', ...patch }), step('review', fine)]
  assert.equal('add' in next([...work, ...round(bad)]) && adds([...work, ...round(bad)])[0][0], 'builder')
  assert.ok('finish' in next([...work, ...round(no)]))
  const fell = next([...work, ...round(no, { state: 'failed', answer: '' })]); assert.ok('finish' in fell && fell.finish === 'done' && fell.note.includes('Безопасность: не получилось'))
  const tester = next([...work, step('review', no, { role: 'test', state: 'failed' })]); assert.ok('finish' in tester && tester.finish === 'failed')
})

test('a whole way with roles of the owner', async () => {
  const dir = folder(); const seen: [string, boolean | undefined][] = []; let rounds = 0, now = 0, most = 0
  const w = world({ one: async function* ({ prompt, dir: at, readonly }) {
    const name = prompt.startsWith('Ты ведущий') ? 'lead' : prompt.startsWith('Ты проверяющий') ? 'reviewer' : /Тебя зовут «(.+?)»/.exec(prompt)?.[1] ?? /## Твоя роль\n([^.]+)/.exec(prompt)![1]
    seen.push([name, readonly])
    if (name === 'lead') { assert.match(prompt, /Аналитик: цифры\. Только смотрит/); assert.match(prompt, /сами придут: Тестировщик, Безопасность/); yield say(json({ steps: [{ who: 'Аналитик', title: 'Узнать', text: 'узнай', after: [] }, { who: 'Маша', title: 'Сделать', text: 'сделай', after: [1] }], done: ['a'], check: 'true' })); yield end; return }
    if (name === 'Аналитик') { yield say('Цвет синий.\nBATON: DONE'); yield end; return }
    if (name === 'Маша') { if (!rounds) assert.match(prompt, /Цвет синий/); else assert.match(prompt, /дыра \(нашёл: Безопасность\)/); writeFileSync(join(at, 'work'), String(rounds)); yield* DONE; return }
    if (name === 'Тестировщик') { writeFileSync(join(at, 'work.test'), String(++rounds)); yield say(json({ findings: [] })); yield end; return }
    most = Math.max(most, ++now); await sleep(500); now--
    if (name === 'reviewer') { yield say(json({ criteria: [{ n: 1, met: 'yes', how: 'x' }], findings: [] })); yield end; return }
    yield say(json({ findings: rounds === 1 ? [{ serious: true, text: 'дыра' }] : [] })); yield end
  } }, { idleMinutes: 2000, crews: { site: { name: 'С', project: dir, roles: { ana: { title: 'Аналитик', duty: 'цифры', looks: true }, test: { title: 'Тестировщик', duty: 'тесты', after: true }, sec: { title: 'Безопасность', duty: 'дыры', looks: true, after: true } } } } })
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start()
  const task = await w.until(id, 'done', 'stopped', 'failed')
  assert.equal(task.state, 'done', task.note); assert.equal(most, 2)
  assert.deepEqual(seen.map(([name]) => name).filter(name => !['reviewer', 'Безопасность'].includes(name)), ['lead', 'Аналитик', 'Маша', 'Тестировщик', 'Маша', 'Тестировщик'])
  assert.deepEqual(Object.fromEntries(seen), { lead: true, Аналитик: true, Маша: false, Тестировщик: false, reviewer: true, Безопасность: true })
  assert.ok(existsSync(join(dir, 'work.test')) && readFileSync(join(dir, 'work'), 'utf8') === '1')
})

const FINE = json({ criteria: [{ n: 1, met: 'yes', how: 'x' }], findings: [] })
/** Whose turn it is, by the words an agent gets. */
const turn = (prompt: string) => prompt.startsWith('Ты ведущий') ? 'lead' : prompt.startsWith('Ты проверяющий') ? 'reviewer' : /Тебя зовут «(.+?)»/.exec(prompt)?.[1] ?? /## Твоя роль\n([^.]+)/.exec(prompt)?.[1] ?? '?'
const setup = (dir: string, roles: object, more = {}) => ({ idleMinutes: 2000, crews: { site: { name: 'С', project: dir, roles, ...more } } })

test('a part goes to a role by its name whatever its letters, an unknown name to a builder, and only he has his queue and his words', async () => {
  const dir = folder(), seen: [string, string, boolean][] = []
  const script = (agent: string): Script => function* ({ prompt }) {
    const who = turn(prompt); seen.push([who, agent, prompt.includes('Любит синий')])
    if (who === 'lead') { yield say(json({ steps: [{ who: 'ДИЗАЙНЕР', title: 'А', text: 'а', after: [] }, { who: 'Кто-то', title: 'Б', text: 'б', after: [] }], done: ['a'], review: false })); yield end } else yield* DONE
  }
  const w = world({ one: script('one'), two: script('two') }, setup(dir, { des: { title: 'Дизайнер', duty: 'вид', agents: ['two'], prompt: 'Любит синий' }, lead: { agents: ['one'] }, builder: { agents: ['one'] } }))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); assert.equal((await w.until(id, 'done', 'stopped', 'failed')).state, 'done')
  assert.deepEqual(seen.sort(), [['lead', 'one', false], ['Дизайнер', 'two', true], ['Кто-то', 'one', false]])
  assert.deepEqual(w.store.steps(id).map(({ role, who }) => [role, who]), [['lead', 'Ведущий'], ['des', 'Дизайнер'], ['builder', 'Кто-то']])
})

test('a skill given to an own role is his alone', async () => {
  const dir = folder(), skills: Record<string, string> = {}; const home = join(process.env.HOME!, '.claude/skills/colors'); mkdirSync(home, { recursive: true }); writeFileSync(join(home, 'SKILL.md'), '---\nname: colors\ndescription: Цвета сайта\n---\nx')
  const w = world({ one: function* (request) {
    const who = turn(request.prompt); skills[who] = JSON.stringify(request.skills?.given ?? null)
    if (who === 'lead') { yield say(json({ steps: [{ who: 'Дизайнер', title: 'А', text: 'а' }, { who: 'Кто-то', title: 'Б', text: 'б' }], done: ['a'], review: false })); yield end } else yield* DONE
  } }, { ...setup(dir, { des: { title: 'Дизайнер', skills: ['colors'] } }), skills: { colors: { mark: 'plain' } } })
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); assert.equal((await w.until(id, 'done', 'stopped', 'failed')).state, 'done')
  assert.match(skills['Дизайнер'], /colors/); assert.doesNotMatch(skills['Кто-то'], /colors/)
})

test('a role removed, renamed or changed to "only looks" while it works: the step ends as it began', async () => {
  for (const change of [{}, { des: { title: 'Художник' } }, { des: { title: 'Дизайнер', looks: true } }]) {
    const dir = folder(); let free = false
    const w = world({ one: async function* ({ prompt, dir: at }) {
      const who = turn(prompt)
      if (who === 'lead') { yield say(json({ steps: [{ who: 'Дизайнер', title: 'А', text: 'а' }, { who: 'Маша', title: 'Б', text: 'б' }], done: ['a'], review: false })); yield end; return }
      if (who === 'Дизайнер') { while (!free) await sleep(5); writeFileSync(join(at, 'look'), 'x') }
      yield* DONE
    } }, setup(dir, { des: { title: 'Дизайнер' } }))
    const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); await w.seen(2)
    const file = join(temp, 'config.json'); writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...setup(dir, change) })); w.runner.tick(); free = true
    const task = await w.until(id, 'done', 'stopped', 'failed'); assert.equal(task.state, 'done', task.note)
    assert.deepEqual(w.store.steps(id).map(({ who }) => who), ['Ведущий', 'Дизайнер', 'Маша']); assert.ok(existsSync(join(dir, 'look')))
    const [crew] = buildGraph(getConfig(), w.store, w.health).crews
    assert.ok(crew.members.some(({ id, title }) => id === 'role:des' && title === 'Дизайнер'))
    assert.equal(crew.members.find(({ id }) => id === 'role:des')!.own, change.des ? 'des' : undefined, 'the settings of a role that is gone cannot be opened')
  }
})

test('"the check: never" leaves the roles of the owner at work, and one that fell down does not hold the work', async () => {
  const dir = folder(), seen: string[] = []
  const w = world({ one: function* ({ prompt }) {
    const who = turn(prompt); seen.push(who)
    if (who === 'lead') { yield say(json({ steps: [{ who: 'Маша', title: 'Б', text: 'б' }], done: ['a'] })); yield end } else if (who === 'Безопасность') yield failed('unknown', 'упал'); else if (who === 'reviewer') { yield say(FINE); yield end } else yield* DONE
  } }, setup(dir, { sec: { title: 'Безопасность', looks: true, after: true } }, { limits: { review: 'never', legs: 5 } }))
  const { id } = w.runner.submit({ dir, prompt: 'Сделай' }); w.runner.start(); skipWaiting(w, id)
  const task = await w.until(id, 'done', 'stopped', 'failed')
  assert.equal(task.state, 'done', task.note); assert.ok(seen.includes('Безопасность') && !seen.includes('reviewer')); assert.match(task.note!, /Безопасность/)
})
