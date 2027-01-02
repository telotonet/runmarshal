import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { TEMPLATES } from '../src/flow.ts'
import type { Flow, Step } from '../src/flow.ts'
import { examine, hints, lacks } from '../src/ready.ts'
import type { Check } from '../src/ready.ts'
import { company } from './company.ts'
import { world } from './world.ts'

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'baton-ready-')))
after(() => rmSync(temp, { recursive: true, force: true }))
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', ...args], { cwd: dir, stdio: 'pipe' })
const flowOf = (steps: Omit<Step, 'id'>[], more: Partial<Flow> = {}): Flow => ({ id: 'f', name: 'П', crew: 'app', steps: steps.map((step, index) => ({ ...step, id: `s${index}` })), auto: false, take: 'ask', most: 3, at: 1, ...more })
const bad = (checks: Check[]) => checks.filter(({ state }) => state !== 'good').map(({ text }) => text)

test('what is missing is seen without asking anybody', () => {
  const prod = flowOf(TEMPLATES[0].steps, { tracker: 'jira' })
  const none = lacks(prod, [], [])
  assert.deepEqual(none.map(({ keys, step }) => keys ?? step), ['jira', 'gitlab', 's5', 's8'])
  assert.match(none[1].text, /«Открыть MR», «Пройти ревью», «Выкатка на dev», «Выкатка на прод»/)
  const ready = flowOf(TEMPLATES[0].steps.map(step => step.type === 'watch' ? { ...step, probes: [{ kind: 'http', url: 'https://a.b/' }] } : step), { tracker: 'jira' })
  assert.deepEqual(lacks(ready, [{ id: 'g', type: 'gitlab' }], ['jira']), [])
  // A step that is passed over needs nothing.
  assert.deepEqual(lacks(flowOf([{ type: 'work', title: 'а' }, { type: 'chat', title: 'б', off: true }, { type: 'request', title: 'в', off: true }]), [], []), [])
  const people = lacks(flowOf([{ type: 'chat', title: 'Сказать' }, { type: 'request', title: 'Завести' }]), [{ id: 'd', type: 'desk' }], [])
  assert.deepEqual(people.map(({ keys, step }) => keys ?? step), ['rocketchat', 's0', 'desk'])
})

test('the services are asked about everything a flow will need, and nothing is written', async t => {
  process.env.COMPANY_KEY = 'company-key-0123456789'
  const co = await company(), dir = join(temp, 'app'), bare = join(temp, 'bare.git')
  t.after(() => co.close())
  mkdirSync(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'a')
  git(temp, 'init', '-q', '--bare', bare)
  git(dir, 'remote', 'add', 'origin', `${co.url}/group/app.git`)
  git(dir, 'config', 'remote.origin.pushurl', bare)
  const { store } = world({}, { crews: { app: { name: 'Приложение', project: dir } }, trackers: { jira: { type: 'jira', url: co.url, token: 'env:COMPANY_KEY' } } })
  for (const type of ['gitlab', 'rocketchat', 'loki']) store.putDoc('service', type, { id: type, type, name: type, url: co.url, token: 'env:COMPANY_KEY', at: 1, me: 'me' })
  const steps = TEMPLATES[0].steps.map(step => step.type === 'watch' ? { ...step, probes: [{ kind: 'http' as const, url: `${co.url}/health` }, { kind: 'loki' as const, service: 'loki', query: '{app="a"}', most: 0 }] } : step)
  const flow = flowOf([...steps, { type: 'chat', title: 'Сказать', to: '@ivan' }], { tracker: 'jira', project: 'APP', target: 'main' })

  const fine = await examine(store, flow)
  assert.deepEqual(bad(fine), [])
  assert.ok(fine.length >= 9, fine.map(({ text }) => text).join('\n'))
  assert.equal(execFileSync('git', ['for-each-ref'], { cwd: bare, encoding: 'utf8' }), '', 'the push was only tried')
  assert.deepEqual([co.comments, co.posted, co.merges], [[], [], []])

  co.rooms = [{ _id: 'r', t: 'p', name: 'backend', lm: new Date().toISOString() }, { _id: 'd', t: 'd', usernames: ['me', 'ivan'], lm: new Date(Date.now() - 60_000).toISOString() }]
  assert.deepEqual(await hints(store, flow), { envs: ['dev', 'production'], statuses: ['To Do', 'In Progress', 'Done'], people: ['#backend', '@ivan'] })

  // Everything that could go wrong on the way is told at once, with what there is instead.
  Object.assign(co, { envs: ['develop', 'production'], level: 20, people: [], forbidden: ['ADD_COMMENTS'], health: 500, logs: ['ERROR: нет места'] })
  git(dir, 'config', 'remote.origin.pushurl', join(temp, 'nothing.git'))
  const worse = await examine(store, { ...flow, target: 'release', steps: flow.steps.map(step => step.type === 'move' ? { ...step, status: 'Готово' } : step) }, 'Команде некому')
  const said = bad(worse).join('\n')
  for (const words of ['Команде некому', 'нельзя писать комментарии', 'статуса «Готово» нет. Есть: To Do, In Progress, Done', 'нужна роль Developer', 'нет ветки «release»', 'среды «dev» нет. Есть: develop, production', 'git не даёт отправить ветку', '@ivan в чате не нашёлся', 'отвечает 500', 'нет места']) assert.ok(said.includes(words), `${words}\n---\n${said}`)
  assert.equal(worse.find(({ text }) => text.includes('среды «dev»'))!.step, 's4')
  assert.doesNotMatch(said, /Command failed|company-key/)

  // No answer at all is not a fault of the flow.
  co.down = true
  const silent = await examine(store, flow)
  assert.ok(silent.some(({ state, text }) => state === 'unsure' && text.includes('не справляется')))
  assert.ok((await examine(store, { ...flow, project: 'NOPE' })).length)
  co.down = false
  assert.ok(bad(await examine(store, { ...flow, project: 'NOPE' })).some(text => text.includes('нет проекта «NOPE»')))
})
