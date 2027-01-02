import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { Chat } from '../src/digest.ts'
import { checkSteps, Flows } from '../src/flow.ts'
import type { Flow, Run } from '../src/flow.ts'
import { Outbox } from '../src/outbox.ts'
import { deployedAt } from '../src/services.ts'
import type { Service } from '../src/services.ts'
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

test('the owner reads the code before the merge request and sends it back to the crew', async () => {
  const w = await office(), { co } = w, { flows, outbox } = w.at
  co.tickets = { 'APP-1': { summary: 'Починить', status: 'To Do' } }
  const { id } = await flows.begin(flows.save({ template: 'merge', crew: 'app', tracker: 'jira' }).id, { ticket: 'APP-1' })
  const first = await w.on(id, 'Открыть MR', 'you'), [old] = outbox.waiting()
  await flows.decide(id, { word: 'say', text: 'проверь ещё отрицательную сумму' })
  assert.equal(outbox.get(old.id)!.state, 'refused', 'the old code can not be sent any more')
  await w.until(id, run => run.state === 'you' && run.commit !== first.commit, 'made anew')
  assert.match(w.built()[1].prompt, /отрицательную сумму/)
  assert.deepEqual((await flows.changes(id))[0].added, 2)
  assert.equal(outbox.waiting().length, 1)
  await w.yes(id)
  await w.on(id, 'Пройти ревью', 'waits')
  assert.equal(co.merges.length, 1)
})

test('a rollout that has failed is told once, and then the run waits for a good one or the crew mends it', async () => {
  const w = await office(), { co } = w, { flows } = w.at
  co.tickets = { 'APP-1': { summary: 'Починить', status: 'To Do' } }
  const { id } = await flows.begin(flows.save({ template: 'prod', crew: 'app', tracker: 'jira' }).id, { ticket: 'APP-1' })
  await w.on(id, 'Открыть MR', 'you')
  await w.yes(id)
  await w.on(id, 'Пройти ревью', 'waits')
  merged(co)
  await w.later(6 * 60_000)
  await w.on(id, 'Выкатка на dev', 'waits')
  co.deployed.push({ env: 'dev', iid: 1, status: 'failed' })
  await w.later(6 * 60_000)
  const fell = await w.on(id, 'Выкатка на dev', 'you')
  assert.match(fell.by[fell.steps[fell.at].id].note!, /выкатка на dev упала: http.*job\/5/)
  await flows.decide(id, { word: 'retry' })
  await w.on(id, 'Выкатка на dev', 'waits')
  await w.later(6 * 60_000)
  await w.on(id, 'Выкатка на dev', 'waits')
  co.deployed.push({ env: 'dev', iid: 1, status: 'failed' })
  await w.later(6 * 60_000)
  await w.on(id, 'Выкатка на dev', 'you')
  await flows.decide(id, { word: 'fix' })
  await w.until(id, run => run.state === 'you' && run.steps[run.at].type === 'merge', 'a new merge request')
  assert.match(w.built()[1].prompt, /выкатка на dev упала[\s\S]*сломан тест оплаты/)
})

test('a run that stood because of a key goes on when a new one is put in', async () => {
  const w = await office(), { co } = w, { flows } = w.at
  co.tickets = { 'APP-1': { summary: 'Починить', status: 'To Do' } }
  const flow = flows.save({ template: 'merge', crew: 'app', tracker: 'jira' }), { id } = await flows.begin(flow.id, { ticket: 'APP-1' })
  await w.on(id, 'Открыть MR', 'you')
  await w.yes(id)
  await w.on(id, 'Пройти ревью', 'waits')
  co.refused = ['company-key-0123456789']
  await w.later(6 * 60_000)
  assert.match((await w.on(id, 'Пройти ревью', 'you')).log.at(-1)!.text, /не принял ключ/)
  co.refused = []
  flows.unlocked()
  await w.on(id, 'Пройти ревью', 'waits')
  merged(co)
  await w.later(6 * 60_000)
  await w.until(id, ({ state }) => state === 'done', 'done')
  flows.unlocked()
})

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
  const lines = async () => (await flows.changes(id)).map(({ path, lines }) => [path, ...lines!.filter(line => /^[+-]/.test(line))])
  assert.deepEqual(await lines(), [['a.txt', '+правка 1']], 'the code is seen before the yes')
  assert.equal(readFileSync(join(w.dir, 'a.txt'), 'utf8'), 'one\n', 'the folder of the owner is not touched')

  // The lead writes, the crew mends, the same merge request grows without another question.
  co.merges[0].notes.push({ id: 11, who: 'lead', text: 'переименуй переменную' })
  await w.later(6 * 60_000)
  await w.until(id, run => run.rounds === 1 && run.steps[run.at].type === 'review' && run.state === 'waits', 'mended')
  git(w.dir, 'update-ref', 'refs/remotes/origin/main', flows.run(id).commit!)
  assert.deepEqual(await lines(), [['a.txt', '+правка 1', '+правка 2']], 'all of it, after the merge too')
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

/** A job whose merge request is open and under review. */
async function inReview(more: Parameters<typeof office>[0] = {}) {
  const w = await office({ judge: () => true, ...more }), flow = w.at.flows.save({ template: 'merge', crew: 'app' }), { id } = await w.at.flows.begin(flow.id, { text: 'Починить оплату' })
  await w.on(id, 'Открыть MR', 'you')
  await w.yes(id)
  await w.on(id, 'Пройти ревью', 'waits')
  return { ...w, id, remark: (text: string) => w.co.merges[0].notes.push({ id: 11, who: 'lead', text }), heard: (text: string) => w.until(id, () => w.built().some(({ prompt }) => prompt.includes(text)), `the crew hears «${text}»`) }
}
async function serving(listener: RequestListener) {
  process.env.COMPANY_KEY = 'company-key-0123456789'
  const server = createServer(listener)
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.close(); server.closeAllConnections() } }
}

test('a merge request merged while the crew mends does not turn his yes into another one', async () => {
  let go = () => {}
  const hold = new Promise<void>(done => { go = done })
  const w = await inReview({ work: async function* ({ dir }, call) { appendFileSync(join(dir, 'a.txt'), `правка ${call}\n`); if (call > 1) await hold; yield* DONE } })
  w.remark('переименуй')
  await w.later(6 * 60_000)
  await w.on(w.id, 'Сделать', 'waits')
  merged(w.co)
  go()
  await w.on(w.id, 'Открыть MR', 'you')
  assert.equal(w.co.merges.length, 1)
  await w.yes(w.id)
  await w.until(w.id, run => run.merge?.iid === 2, 'the new one is opened after a new yes')
  assert.match(w.co.merges[1].branch, /-fix1$/)
})

test('a remark after the last round, or one the crew could not be told, is not lost', async () => {
  const w = await inReview(), { flows } = w.at
  w.store.putDoc('run', w.id, { ...flows.run(w.id), rounds: 8 })
  w.remark('закрой утечку')
  await w.later(6 * 60_000)
  const run = await w.on(w.id, 'Пройти ревью', 'you')
  assert.match(run.by[run.steps[run.at].id].note!, /8 кругов.*закрой утечку/s)
  const say = w.runner.say.bind(w.runner)
  let busy = true
  w.runner.say = (...words) => { if (busy) { busy = false; throw new Error('занято') } return say(...words) }
  await flows.decide(w.id, { word: 'retry' })
  await w.on(w.id, 'Сделать', 'you')
  await flows.decide(w.id, { word: 'retry' })
  await w.heard('закрой утечку')
  await w.on(w.id, 'Пройти ревью', 'waits')
})

test('a word of the owner said during a look is kept', async () => {
  const w = await inReview(), { flows } = w.at
  w.clock.skew += 6 * 60_000
  flows.tick()
  flows.hear(w.id, { id: 'm1', who: 'ann', text: 'и проверь ноль', at: Date.now(), room: 'бэкенд' })
  await flows.decide(w.id, { word: 'say', text: 'добавь тест' })
  await w.heard('добавь тест')
})

test('one ticket is one job, whoever finds it', async () => {
  const w = await office(), { flows } = w.at
  w.co.tickets = { 'APP-1': { summary: 'Оплата', description: 'Падает', status: 'To Do' } }
  for (const template of ['merge', 'answer']) { const flow = flows.save({ template, crew: 'app', tracker: 'jira' }); w.store.putDoc('flow', flow.id, { ...flow, auto: true }) }
  flows.tick()
  await flows.settled()
  assert.deepEqual(flows.runs().map(({ ticket }) => ticket.key), ['APP-1'])
})

test('a dead service is noticed while its logs are out of reach, and blind looks call the owner too', async () => {
  const w = await office(), { flows } = w.at
  w.store.putDoc('service', 'loki', { id: 'loki', type: 'loki', name: 'Loki', url: 'http://127.0.0.1:9', token: 'env:COMPANY_KEY', at: 1 })
  const flow = flows.save({ crew: 'app', steps: [{ type: 'watch', env: 'prod', hours: 4, every: 10, probes: [...probe(w.co), { kind: 'loki', service: 'loki', query: '{a="b"}' }] }] })
  const note = (run: Run) => run.by[run.steps[0].id].note!
  w.co.health = 500
  const one = await flows.begin(flow.id, { text: 'Первая' })
  await w.later(0)
  await w.later(61_000) // a trouble is looked at again in a minute
  assert.match(note(await w.until(one.id, ({ state }) => state === 'you', 'the dead one')), /отвечает 500/)
  w.co.health = 200
  const two = await flows.begin(flow.id, { text: 'Вторая' })
  for (let i = 0; i < 4; i++) await w.later(11 * 60_000)
  assert.match(note(await w.until(two.id, ({ state }) => state === 'you', 'the blind one')), /не могу проверить prod: Loki/)
})

test('a letter about what is over is withdrawn', async () => {
  const w = await office(), { co } = w, { flows } = w.at
  co.tickets = { 'APP-1': { summary: 'Оплата', description: 'Падает', status: 'To Do' } }
  const flow = flows.save({ crew: 'app', tracker: 'jira', steps: [{ type: 'work' }, { type: 'merge', free: true }, { type: 'review' }, { type: 'comment', text: 'Проверено' }] })
  const { id } = await flows.begin(flow.id, { ticket: 'APP-1' })
  await w.on(id, 'Пройти ревью', 'waits')
  merged(co)
  await w.later(6 * 60_000)
  await w.on(id, 'Написать в тикет', 'you')
  await flows.decide(id, { word: 'fix', text: 'сломано' })
  await w.until(id, run => run.merge?.iid === 2, 'the fix')
  assert.deepEqual(w.at.outbox.waiting(), [])
  merged(co, 2)
  await w.later(6 * 60_000)
  await w.on(id, 'Написать в тикет', 'you')
  await flows.decide(id, { word: 'next' })
  await w.until(id, ({ state }) => state === 'done', 'the end')
  assert.deepEqual([w.at.outbox.waiting(), co.comments], [[], []])
})

test('a rollout is found in a busy project, and no deployment is looked at for nothing', async () => {
  const all = Array.from({ length: 70 }, (_, at) => ({ id: at + 1, created_at: new Date(at * 60_000).toISOString(), deployable: { finished_at: new Date(at * 60_000).toISOString() } }))
  const { url, close } = await serving((req, res) => {
    const { pathname, searchParams: query } = new URL(req.url!, 'http://x'), one = /deployments\/(\d+)\/merge/.exec(pathname)?.[1], per = Number(query.get('per_page'))
    res.end(JSON.stringify(one ? [{ iid: Number(one) }] : all.filter(({ created_at }) => created_at > query.get('finished_after')!).slice((Number(query.get('page')) - 1) * per, Number(query.get('page')) * per)))
  })
  const service = { id: 'g', type: 'gitlab', name: 'GitLab', url, token: 'env:COMPANY_KEY', at: 1 } as Service
  try {
    assert.deepEqual(await deployedAt(service, 'a/b', 'production', 60, 0), { here: true })
    assert.deepEqual(await deployedAt(service, 'a/b', 'production', 99, 0), { here: false, upTo: 69 * 60_000 })
  } finally { close() }
})

test('silence after a letter was taken is not called a letter that did not go', async () => {
  const w = await office(), { url, close } = await serving(req => req.socket.destroy())
  w.store.putDoc('service', 'rocketchat', { id: 'rocketchat', type: 'rocketchat', name: 'RC', url, token: 'env:COMPANY_KEY', user: 'u', at: 1 })
  try {
    const { id } = w.at.outbox.add({ title: 't', text: 'привет', post: { kind: 'chat', to: '#x' } })
    assert.match((await w.at.outbox.send(id)).error!, /Проверьте, не ушло ли уже/)
  } finally { close() }
})
