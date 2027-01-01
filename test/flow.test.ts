import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { Chat } from '../src/digest.ts'
import { checkSteps, Flows } from '../src/flow.ts'
import type { Flow, Run } from '../src/flow.ts'
import { Outbox } from '../src/outbox.ts'
import type { Store } from '../src/store.ts'
import { company } from './company.ts'
import type { Company } from './company.ts'
import type { RunRequest } from '../src/types.ts'
import { DONE, end, folder, say, sleep, temp, world } from './world.ts'
import type { Script } from './world.ts'

const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const HOUR = 3600_000
const open: { flows: Flows, co: Company }[] = []
afterEach(async () => { for (const { flows, co } of open.splice(0)) { await flows.close(); await co.close() } })

/** A project with a server of its own, and everybody around it. */
async function office({ judge, work = edits(), crew = {} }: { judge?: (words: string) => boolean, work?: Script, crew?: object } = {}) {
  process.env.COMPANY_KEY = 'company-key-0123456789'
  const co = await company(), dir = folder(), bare = join(temp, `bare-${co.url.split(':').at(-1)}.git`)
  git(dir, 'branch', '-M', 'main')
  git(temp, 'init', '-q', '--bare', bare)
  git(dir, 'remote', 'add', 'origin', `${co.url}/group/app.git`)
  git(dir, 'config', 'remote.origin.pushurl', bare)
  git(dir, 'push', '-q', 'origin', 'main')
  const clock = { skew: 0 }, now = () => Date.now() + clock.skew
  const plan = (request: RunRequest) => [say(`\`\`\`json\n${JSON.stringify({ steps: [{ who: 'Мастер', title: 'Всё', text: request.prompt }], done: ['Работает'] })}\n\`\`\`\nBATON: DONE`), end]
  const fine = () => [say('```json\n{"criteria":[{"n":1,"met":"yes","how":"запустил"}],"findings":[]}\n```\nBATON: DONE'), end]
  const w = world({ lead: plan, builder: work, reviewer: fine }, {
    roles: { lead: { agents: ['lead'] }, builder: { agents: ['builder'] }, reviewer: { agents: ['reviewer'] } },
    projects: { [dir]: { allow: ['lead', 'builder', 'reviewer'] } },
    crews: { app: { name: 'Приложение', project: dir, copy: 'branch', steps: false, ...crew } }, trackers: { jira: { type: 'jira', url: co.url, token: 'env:COMPANY_KEY' } },
  }, undefined, 1000)
  w.runner.start()
  const built = () => w.calls.filter(({ agent }) => agent === 'builder')
  for (const [type, more] of [['gitlab', { me: 'me' }], ['rocketchat', { me: 'me', user: 'u1' }]] as const) w.store.putDoc('service', type, { id: type, type, name: type, url: co.url, token: 'env:COMPANY_KEY', at: 1, ...more })
  const wiring = (store: Store) => {
    const outbox = new Outbox(store), flows = new Flows(store, w.runner, outbox, { now, ...(judge && { judge: async (_crew: string, words: string) => JSON.stringify({ changes: judge(words) }) }) })
    const made = { outbox, flows }
    open.push({ flows, co })
    return made
  }
  const parts = wiring(w.store), at = { ...parts }
  const until = async (id: string, test: (run: Run) => boolean, what: string) => {
    for (let i = 0; i < 600; i++) { const run = at.flows.run(id); if (test(run)) return run; await sleep(10) }
    const run = at.flows.run(id)
    assert.fail(`${what}: ${run.state} on ${run.steps[run.at]?.title}\n${run.log.map(({ text }) => text).join('\n')}`)
  }
  const on = (id: string, title: string, state: Run['state']) => until(id, run => run.steps[run.at]?.title === title && run.state === state, `${title} ${state}`)
  const yes = async (id: string) => { const [out] = at.outbox.waiting().filter(({ run }) => run === id); assert.ok(out, 'nothing waits for a yes'); return at.outbox.send(out.id) }
  const later = async (ms: number) => { clock.skew += ms; at.flows.tick(); await at.flows.settled() }
  return { ...w, built, co, dir, bare, clock, until, on, yes, later, at, rewire: () => Object.assign(at, wiring(w.store)) }
}
const edits = (): Script => function* ({ dir }, call) { appendFileSync(join(dir, 'a.txt'), `правка ${call}\n`); yield* DONE }
const merged = (co: Company, iid = 1) => Object.assign(co.merges[iid - 1], { state: 'merged', mergedAt: new Date().toISOString() })
const probe = (co: Company) => [{ kind: 'http', url: `${co.url}/health` }]
const withProbes = (flows: Flows, flow: Flow, probes: unknown[]) => flows.save({ id: flow.id, steps: flow.steps.map(step => step.type === 'watch' ? { ...step, probes } : step) })

test('a ticket goes all the way to production: merge request, review, dev, prod, comments, closed', async () => {
  const w = await office({ judge: words => words.includes('переименуй') }), { co } = w
  co.tickets = { 'APP-1': { summary: 'Починить оплату', description: 'Падает на нуле, см. APP-2', status: 'To Do', links: ['APP-2'] }, 'APP-2': { summary: 'Новый биллинг', status: 'In Progress' } }
  w.store.addChat({ id: 'old', service: 'rocketchat', room: 'бэкенд', who: 'ann', text: 'По APP-1: ноль это отмена, а не ошибка', at: Date.now() - 1000, mine: false })
  const { flows } = w.at
  const flow = withProbes(flows, flows.save({ template: 'prod', crew: 'app', tracker: 'jira' }), probe(co))
  const { id } = await flows.begin(flow.id, { ticket: 'APP-1' })

  const first = await w.on(id, 'Открыть MR', 'you')
  assert.match(w.built()[0].prompt, /блокирует: APP-2 «Новый биллинг»/)
  assert.match(w.built()[0].prompt, /ann: По APP-1: ноль это отмена/)
  assert.equal(co.merges.length, 0, 'nothing goes out before the owner agrees')
  assert.equal(git(w.bare, 'for-each-ref', '--format=%(refname:short)'), 'main')
  await w.yes(id)
  await w.on(id, 'Пройти ревью', 'waits')
  assert.equal(co.merges[0].title, 'APP-1 Починить оплату')
  assert.equal(git(w.bare, 'show', `${co.merges[0].branch}:a.txt`), 'one\nправка 1')
  assert.deepEqual(co.links, [{ key: 'APP-1', url: `${co.url}/group/app/-/merge_requests/1` }])
  assert.equal(first.branch, co.merges[0].branch)
  assert.equal(readFileSync(join(w.dir, 'a.txt'), 'utf8'), 'one\n', 'the folder of the owner is not touched')

  // The lead writes, the crew mends, the same merge request grows without another question.
  co.merges[0].notes.push({ id: 11, who: 'lead', text: 'переименуй переменную' })
  await w.later(6 * 60_000)
  await w.until(id, run => run.rounds === 1 && run.steps[run.at].type === 'review' && run.state === 'waits', 'mended')
  assert.match(w.built()[1].prompt, /lead: переименуй переменную/)
  assert.equal(git(w.bare, 'show', `${co.merges[0].branch}:a.txt`), 'one\nправка 1\nправка 2')
  assert.equal(git(w.bare, 'rev-list', '--count', `main..${co.merges[0].branch}`), '2')
  assert.equal(co.merges.length, 1)
  // Praise is no remark.
  co.merges[0].notes.push({ id: 12, who: 'lead', text: 'огонь, спасибо' })
  await w.later(6 * 60_000)
  assert.equal(w.built().length, 2)

  merged(co)
  await w.later(6 * 60_000)
  await w.on(id, 'Выкатка на dev', 'waits')
  co.deployed.push({ env: 'dev', iid: 1 })
  await w.later(6 * 60_000)
  await w.on(id, 'Наблюдать на dev', 'waits')
  for (let i = 0; i < 5; i++) await w.later(HOUR)
  const told = await w.on(id, 'Отписаться в тикете', 'you')
  assert.deepEqual(co.comments, [])
  const [letter] = w.at.outbox.waiting()
  assert.match(letter.text, /^Проверено на dev\. Наблюдали .*сбоев нет\.\nhttp:/)
  await w.at.outbox.send(letter.id, { text: 'Проверил на dev, всё хорошо' })
  assert.ok(told.by)
  await w.on(id, 'Выкатка на прод', 'waits')
  assert.deepEqual(co.comments, [{ key: 'APP-1', text: 'Проверил на dev, всё хорошо' }])
  co.deployed.push({ env: 'production', iid: 1 })
  await w.later(HOUR)
  for (let i = 0; i < 25; i++) await w.later(HOUR)
  await w.on(id, 'Итог в тикет', 'you')
  await w.yes(id)
  await w.on(id, 'Закрыть тикет', 'you')
  await w.yes(id)
  await w.until(id, ({ state }) => state === 'done', 'done')
  assert.equal(co.tickets['APP-1'].status, 'Done')
  assert.ok(co.keys.every(key => key === 'company-key-0123456789'))
})

test('a broken build and a word in the chat go back to the crew, and a remark is never answered twice', async () => {
  const w = await office({ judge: () => true }), { co } = w, { flows } = w.at
  const chat = new Chat(w.store, flows, async () => ({ text: '{}' }))
  const flow = flows.save({ template: 'merge', crew: 'app' })
  const { id } = await flows.begin(flow.id, { text: 'Починить оплату' })
  await w.on(id, 'Открыть MR', 'you')
  await w.yes(id)
  await w.on(id, 'Пройти ревью', 'waits')
  co.merges[0].pipeline = { id: 3, status: 'failed' }
  await w.later(6 * 60_000)
  await w.until(id, run => run.rounds === 1 && run.state === 'waits' && run.steps[run.at].type === 'review', 'build mended')
  assert.match(w.built()[1].prompt, /«test», конец журнала:\nError: сломан тест оплаты/)
  co.merges[0].pipeline = { id: 4, status: 'success' }
  // The lead is one of the reviewers, and there is only one merge request he may mean.
  co.say('@lead', 'lead', 'глянул твой мр, убери лишний лог')
  await chat.tick()
  await w.until(id, run => run.rounds === 2 && run.state === 'waits' && run.steps[run.at].type === 'review', 'chat heard')
  assert.match(w.built()[2].prompt, /lead \(чат «lead»\): глянул твой мр, убери лишний лог/)
  await chat.tick()
  await w.later(6 * 60_000)
  assert.equal(w.built().length, 3)
  assert.equal(flows.run(id).rounds, 2)
})

test('two works at once keep apart, and an unclear word waits for the owner', async () => {
  const w = await office({ judge: () => true }), { co } = w, { flows } = w.at
  const chat = new Chat(w.store, flows, async () => ({ text: '{}' })), flow = flows.save({ template: 'merge', crew: 'app' })
  const a = await flows.begin(flow.id, { text: 'Первая' }), b = await flows.begin(flow.id, { text: 'Вторая' })
  for (const { id } of [a, b]) { await w.on(id, 'Открыть MR', 'you'); await w.yes(id); await w.on(id, 'Пройти ревью', 'waits') }
  assert.equal(new Set(co.merges.map(({ branch }) => branch)).size, 2)
  co.say('@lead', 'lead', 'поправь отступы')
  await chat.tick()
  const [unclear] = w.store.docs<{ id: string, runs: string[] }>('unclear')
  assert.deepEqual(unclear.runs.sort(), [a.id, b.id].sort())
  const calls = w.built().length
  chat.settle(unclear.id, b.id)
  await w.until(b.id, run => run.rounds === 1 && run.state === 'waits' && run.steps[run.at].type === 'review', 'the second is mended')
  assert.equal(w.built().length, calls + 1)
  assert.equal(flows.run(a.id).rounds, 0)
  assert.match(w.built().at(-1)!.prompt, /поправь отступы/)
  // A link to the merge request says it all.
  co.say('бэкенд', 'ann', `а в ${co.url}/group/app/-/merge_requests/1 тест забыли`)
  await chat.tick()
  await w.until(a.id, run => run.rounds === 1 && run.state === 'waits' && run.steps[run.at].type === 'review', 'the first is mended')
  assert.equal(w.store.docs('unclear').length, 0)
})

test('what breaks after the rollout calls the owner, and a fix is a merge request of its own', async () => {
  const w = await office(), { co } = w, { flows } = w.at
  const flow = flows.save({ crew: 'app', steps: [{ type: 'work' }, { type: 'merge', free: true }, { type: 'review' }, { type: 'watch', env: 'dev', hours: 4, every: 10, probes: [...probe(co)] }] })
  const { id } = await flows.begin(flow.id, { text: 'Новая ручка' })
  await w.on(id, 'Пройти ревью', 'waits') // free: no question
  merged(co)
  await w.later(6 * 60_000)
  await w.on(id, 'Понаблюдать', 'waits')
  co.health = 500
  await w.later(11 * 60_000)
  assert.equal(flows.run(id).state, 'waits', 'one bad look is checked once more')
  await w.later(11 * 60_000)
  const sick = await w.on(id, 'Понаблюдать', 'you')
  assert.match(sick.by[sick.steps[sick.at].id].note!, /на dev неладно: .*отвечает 500, а нужно 200/)
  co.health = 200
  await flows.decide(id, { word: 'fix' })
  await w.until(id, run => run.steps[run.at].type === 'review' && run.merge?.iid === 2, 'the second merge request')
  assert.match(w.built().at(-1)!.prompt, /merge_requests\/1 уже слит[\s\S]*отвечает 500/)
  assert.equal(co.merges[1].branch, `${co.merges[0].branch}-fix1`)
})

test('a restart goes on from the same step and sends nothing twice', async () => {
  const w = await office(), { co } = w
  const flow = w.at.flows.save({ template: 'merge', crew: 'app' })
  const { id } = await w.at.flows.begin(flow.id, { text: 'Сделать' })
  await w.on(id, 'Открыть MR', 'you')
  await w.at.flows.close()
  const [out] = w.at.outbox.waiting()
  w.store.putDoc('out', out.id, { ...out, state: 'going' })
  w.rewire()
  w.at.flows.tick()
  assert.equal(w.at.outbox.get(out.id)!.state, 'failed')
  await w.at.flows.settled()
  assert.equal(co.merges.length, 0)
  await w.yes(id)
  await w.on(id, 'Пройти ревью', 'waits')
  assert.equal(co.merges.length, 1)
  // The network is gone: it tries again by itself and does not call the owner.
  co.down = true
  await w.later(6 * 60_000)
  const run = w.at.flows.run(id)
  assert.equal(run.state, 'waits')
  assert.match(run.by[run.steps[run.at].id].note!, /не справляется.*Попробую ещё/)
  co.down = false
  merged(co)
  await w.later(HOUR)
  await w.until(id, ({ state }) => state === 'done', 'done')
})

test('tickets come by themselves and wait for a word, no more at once than allowed', async () => {
  const w = await office({ work: async function* () { await sleep(150); yield* [say('Ответ: всё верно.\nBATON: DONE'), end] } }), { co } = w, { flows } = w.at
  co.tickets = Object.fromEntries([1, 2, 3].map(n => [`APP-${n}`, { summary: `Вопрос ${n}`, description: 'почему?', status: 'To Do' }]))
  const flow = flows.save({ template: 'answer', crew: 'app', tracker: 'jira', project: 'APP', auto: true, most: 1 })
  await flows.look(flow.id)
  await flows.look(flow.id)
  const runs = flows.runs()
  assert.deepEqual(runs.map(({ ticket, state }) => [ticket.key, state]), [['APP-1', 'asks'], ['APP-2', 'asks'], ['APP-3', 'asks']])
  await flows.decide(runs[0].id, { word: 'take' })
  await flows.decide(runs[1].id, { word: 'take' })
  await sleep(50)
  assert.deepEqual(flows.runs().map(({ state }) => state === 'asks' ? state : state === 'queued' ? state : 'on'), ['on', 'queued', 'asks'])
  await flows.decide(runs[2].id, { word: 'stop' })
  await w.on(runs[0].id, 'Ответить в тикете', 'you')
  const [letter] = w.at.outbox.waiting()
  assert.match(letter.text, /всё верно/)
  w.at.outbox.refuse(letter.id)
  await w.until(runs[0].id, ({ state }) => state === 'done', 'refused and over')
  await w.on(runs[1].id, 'Ответить в тикете', 'you')
  assert.deepEqual(co.comments, [])
  await assert.rejects(flows.begin(flow.id, { ticket: 'APP-2' }), /уже в работе/)
  assert.throws(() => flows.remove(flow.id), /ещё есть работа/)
})

test('the steps of a flow are checked', () => {
  assert.throws(() => checkSteps([]), /от 1 до 30/)
  assert.throws(() => checkSteps([{ type: 'merge' }]), /нужен раньше него шаг «Сделать»/)
  assert.throws(() => checkSteps([{ type: 'watch', probes: [{ kind: 'http', url: 'file:///etc/passwd' }] }]), /нужен адрес/)
  assert.throws(() => checkSteps([{ type: 'wait', hours: 9999 }]), /нужно число/)
  const [step] = checkSteps([{ type: 'work', free: true, title: ' ' }])
  assert.deepEqual([step.title, step.free], ['Сделать', undefined])
})
