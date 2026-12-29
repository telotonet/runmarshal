import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { getConfig } from '../src/config.ts'
import { start } from '../src/server.ts'
import type { Server } from '../src/server.ts'
import type { Task, TaskState } from '../src/types.ts'

// The whole daemon: real runner, gateway and drivers, with shell scripts for agents.

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'baton-daemon-')))
process.env.HOME = temp
process.env.GIT_CONFIG_GLOBAL = join(temp, 'gitconfig')

let home: string
let dir: string
let server: Server | undefined
let count = 0
beforeEach(async () => {
  await stop()
  home = process.env.BATON_HOME = join(temp, `home${++count}`)
  dir = join(temp, `project${count}`)
  mkdirSync(home)
  mkdirSync(dir)
})
after(() => stop())

async function stop(): Promise<void> {
  await server?.close()
  server = undefined
}
const run = async () => { server = await start({ port: 0 }) }
const write = (value: object | string) => writeFileSync(join(home, 'config.json'), typeof value === 'string' ? value : JSON.stringify(value))
const sh = (script: string) => ({ type: 'command', command: ['sh', '-c', script] })
const DONE = 'echo "BATON: DONE"'

async function call(method: string, path: string, body?: object): Promise<{ status: number, body: any }> {
  const response = await fetch(`http://127.0.0.1:${server!.port}${path}`, {
    method, headers: { authorization: `Bearer ${readFileSync(join(home, 'token'), 'utf8')}` }, body: body && JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

async function until<T>(what: string, probe: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let i = 0; i < 1200; i++) {
    const found = await probe()
    if (found) return found
    await new Promise(done => setTimeout(done, 25))
  }
  assert.fail(`never happened: ${what}`)
}
const submit = async (): Promise<string> => (await call('POST', '/api/tasks', { dir, prompt: 'почини' })).body.id
const becomes = (id: string, state: TaskState) => until(`${id} is ${state}`, async () => {
  const task: Task = (await call('GET', `/api/tasks/${id}`)).body.task
  return task.state === state && task
})

test('a task is handed over, the owner is told, and what was not used yet stays secret', async () => {
  process.env.BATON_TEST_RARE = 'rare.value.one'
  process.env.BATON_TEST_LATER = 'later.value.two'
  const provider = (key: string) => ({ type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', key, models: {} })
  const said = join(home, 'said')
  const config = {
    providers: { a: provider('env:BATON_TEST_RARE') },
    agents: {
      limited: sh('echo "usage limit reached, try again in 2h" >&2; exit 1'),
      worker: sh(`echo "ключи rare.value.one, later.value.two и $(cat "$BATON_HOME/token")"; ${DONE}`),
    },
    teams: { default: ['limited', 'worker'] },
    notify: { command: ['sh', '-c', 'printf %s "$1" > "$0.new" && mv "$0.new" "$0"', said] },
  }
  write(config)
  await run()
  write({ ...config, providers: { ...config.providers, b: provider('env:BATON_TEST_LATER') } })
  const id = await submit()
  await becomes(id, 'done')
  const { legs, journal } = (await call('GET', `/api/tasks/${id}`)).body
  assert.deepEqual(legs.map((leg: any) => [leg.agent, leg.outcome]), [['limited', 'failed'], ['worker', 'done']])
  assert.match(JSON.stringify(journal), /ключи \[скрыто\], \[скрыто\] и \[скрыто\]/)
  await until('a notification', () => existsSync(said))
  assert.match(readFileSync(said, 'utf8'), /почини/)
})

test('a restart with a broken config loses no task and kills abandoned agents', async t => {
  const config = { agents: { worker: sh(`touch started; while [ ! -e gate ]; do sleep 0.05; done; ${DONE}`) }, teams: { default: ['worker'] } }
  write(config)
  await run()
  const id = await submit()
  await until('the agent works', () => existsSync(join(dir, 'started')))
  await stop()

  const orphan = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
  t.after(() => orphan.kill())
  const killed = once(orphan, 'exit')
  mkdirSync(join(home, 'run'), { recursive: true })
  writeFileSync(join(home, 'run', String(orphan.pid)), String(Date.now()))
  write('{ "agents": oops')
  // A daemon killed the hard way leaves these.
  for (const name of ['skills/t1/skills/fox', 'files']) mkdirSync(join(home, name), { recursive: true })
  writeFileSync(join(home, 'files/a.json'), 'key')
  chmodSync(join(home, 'skills/t1/skills/fox'), 0o555)
  // Another home makes this process forget the config, as a real restart does.
  process.env.BATON_HOME = dir
  getConfig()
  process.env.BATON_HOME = home
  await run()
  assert.equal((await killed)[1], 'SIGKILL')
  assert.deepEqual(['skills', 'files'].map(name => existsSync(join(home, name))), [false, false])
  const state = (await call('GET', '/api/state')).body
  assert.match(state.warnings[0], /config\.json: ошибка в JSON/)
  assert.deepEqual(Object.keys(state.teams), ['default'])

  writeFileSync(join(dir, 'gate'), '')
  await becomes(id, 'done')
})

test('a crew does a task from the plan to the review, and the graph shows it', async () => {
  const say = (value: object) => `printf '%s\\n' '\`\`\`json' '${JSON.stringify(value)}' '\`\`\`'`
  const worker = sh(`case "$(cat)" in
    *"Ты ведущий"*) ${say({ steps: [{ who: 'Мастер', title: 'Файл', text: 'создай файл' }], done: ['файл есть'] })};;
    *"Ты проверяющий"*) ${say({ criteria: [{ n: 1, met: 'yes', how: 'открыл файл' }], findings: [] })};;
    *) touch made; echo "Создал файл.";;
  esac; ${DONE}`)
  write({ agents: { worker }, teams: { default: ['worker'] } })
  await run()
  const managed = () => readFileSync(join(home, 'managed'), 'utf8')
  const { body: crew } = await call('POST', '/api/crews', { project: dir, name: 'Считалка', check: 'test -e made' })
  assert.equal(managed(), `${dir}\n`)
  const { body: root } = await call('POST', '/api/tasks', { dir, prompt: 'сделай файл' })
  assert.equal(root.crew, crew.id)
  const result = await until('the result', async () => {
    const { body } = await call('GET', `/api/tasks/${root.id}/result?wait=5`)
    return body.state === 'done' && body
  })
  assert.deepEqual([result.check, result.steps.map((step: any) => step.who)], ['прошла', ['Ведущий', 'Мастер', 'Проверяющий']])
  // The only agent has looked at its own work.
  assert.deepEqual([result.confirmed, result.criteria], [false, [{ text: 'файл есть', met: 'yes', how: 'открыл файл' }]])
  const [view] = (await call('GET', '/api/graph')).body.crews
  assert.deepEqual([view.state, view.task.step, view.task.unproven], ['done', 'Готово', true])
  assert.deepEqual(view.members.map((member: any) => [member.title, member.state, member.result]), [
    ['Ведущий', 'done', 'План готов, шагов: 1'], ['Мастер', 'done', 'Создал файл.'], ['Проверка', 'done', 'Всё прошло'], ['Проверяющий', 'done', 'Замечаний нет'],
  ])
  assert.deepEqual(view.edges.map((edge: any) => [edge.kind, edge.count, typeof edge.at]), Array(3).fill(['flow', 1, 'number']))

  assert.equal((await call('DELETE', `/api/crews/${crew.id}`)).status, 200)
  assert.equal(managed(), '')
})

test('a healed agent wakes the task that waits for it', async () => {
  write({ agents: { worker: sh(`[ -e fixed ] || { echo "not logged in" >&2; exit 1; }; ${DONE}`) }, teams: { default: ['worker'] } })
  await run()
  const id = await submit()
  await becomes(id, 'waiting')
  writeFileSync(join(dir, 'fixed'), '')
  assert.equal((await call('POST', '/api/heal', { key: 'worker' })).status, 200)
  await becomes(id, 'done')
})

test('a new key brings the provider back at once', async () => {
  const upstream = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer good-key-1') return void res.writeHead(401).end('{"error":{"message":"invalid api key"}}')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: 'ок' }, finish_reason: 'stop' }] }))
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  try {
    const provider = { id: 'a', baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`, models: ['m'] }
    write({ chains: { best: ['a/m'] } })
    await run()
    const ask = () => call('POST', '/v1/chat/completions', { model: 'best', messages: [{ role: 'user', content: 'hi' }] })
    await call('POST', '/api/providers', { ...provider, key: 'expired-key-1' })
    assert.notEqual((await ask()).status, 200)
    assert.equal((await call('POST', '/api/providers', { ...provider, key: 'good-key-1' })).status, 200)
    const answer = await ask()
    assert.deepEqual([answer.status, answer.body.choices?.[0].message.content], [200, 'ок'])
  } finally {
    upstream.close()
  }
})
