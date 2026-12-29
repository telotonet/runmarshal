import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { TOOLS } from '../src/mcp.ts'

const CLI = join(import.meta.dirname, '../src/cli.ts')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-cli-')))
after(() => rmSync(root, { recursive: true, force: true }))

type Routes = Record<string, (res: ServerResponse, body: any, req: IncomingMessage) => unknown>

// A fake daemon and a private home: the real CLI runs against them as a child process.
async function sandbox(routes: Routes, config: object = {}) {
  const home = mkdtempSync(join(root, 'home-'))
  const calls: string[] = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const name = `${req.method} ${req.url}`
    calls.push(text ? `${name} ${text}` : name)
    const answer = routes[name]?.(res, text ? JSON.parse(text) : undefined, req)
    if (!routes[name]) res.writeHead(404).end('{}')
    else if (answer !== undefined) res.end(JSON.stringify(answer))
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, ...config }))
  const run = (args: string[], { cwd = home, input = '', env = {}, node = [] as string[] } = {}) =>
    new Promise<{ code: number | null, output: string }>(done => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...node, CLI, ...args], {
        cwd, env: { PATH: process.env.PATH, HOME: home, BATON_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex'), ...env },
      })
      let output = ''
      child.stdout.on('data', data => output += data)
      child.stderr.on('data', data => output += data)
      child.once('close', code => done({ code, output }))
      child.stdin.end(input)
    })
  return { home, port, calls, run, close: () => { server.close(); server.closeAllConnections() } }
}

const node = (script: string) => [process.execPath, '-e', script]
const at = 1766600000000
const task = { id: 't1', dir: '/x', project: '/x', prompt: 'p', title: 'задача', state: 'running', createdAt: at, updatedAt: at }

// The child never opens a connection: with a broken config it would go to the default port.
const fakeFetch = (body: string) => ['--import', `data:text/javascript,${encodeURIComponent(`globalThis.fetch = async () => { ${body} }`)}`]

test('a broken config is named instead of a missing daemon or a wrong token', async () => {
  const box = await sandbox({})
  writeFileSync(join(box.home, 'config.json'), '{ "port": 4952, ')
  const refused = fakeFetch(`throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })`)
  const foreign = fakeFetch(`return new Response('{"error":{"message":"Нужен токен baton"}}', { status: 401 })`)
  try {
    for (const node of [refused, foreign]) {
      const { code, output } = await box.run(['tasks'], { node })
      assert.equal(code, 1)
      assert.match(output, /config\.json: .*JSON/)
      assert.doesNotMatch(output, /не запущен|токен/)
    }
    const { code, output } = await box.run(['doctor'], { node: foreign })
    assert.equal(code, 1)
    assert.match(output, /нет {2}нет связи с демоном/)
  } finally {
    box.close()
  }
})

test('a step of baton cannot give a new task to its own folder', async () => {
  const box = await sandbox({ 'POST /api/tasks': () => task })
  try {
    const { code, output } = await box.run(['run', 'почини', '-d'], { env: { BATON_TASK: 'a1b2-1' } })
    assert.deepEqual([code, box.calls], [1, []])
    assert.match(output, /Вы сами выполняете шаг baton/)
  } finally {
    box.close()
  }
})

test('without a daemon the owner is told how to start it', async () => {
  const box = await sandbox({})
  box.close()
  const { code, output } = await box.run(['tasks'])
  assert.deepEqual([code, output.trim()], [1, 'Демон baton не запущен. Запустите: baton up'])
})

test('log -f explains how to come back when the daemon dies', async () => {
  let stream: ServerResponse
  const box = await sandbox({
    'GET /api/events?task=t1': res => { (stream = res).writeHead(200, { 'content-type': 'text/event-stream' }).write(': ok\n\n') },
    'GET /api/tasks/t1': res => {
      res.end(JSON.stringify({ task, journal: [], legs: [] }))
      res.once('close', () => stream.destroy())
      return undefined
    },
  })
  try {
    const { code, output } = await box.run(['log', 't1', '-f'])
    assert.equal(code, 1)
    assert.match(output, /Связь с демоном оборвалась\. Вернуться: baton log t1 -f/)
    assert.doesNotMatch(output, /terminated/)
  } finally {
    box.close()
  }
})

test('provider test exits with 1 when a model fails', async () => {
  let ok = false
  const box = await sandbox({
    'POST /api/providers/p/test': () => ({ results: [{ model: 'm', ok, ms: 1, error: { message: 'Invalid API key' } }], skipped: 0 }),
  })
  try {
    assert.equal((await box.run(['provider', 'test', 'p'])).code, 1)
    ok = true
    assert.equal((await box.run(['provider', 'test', 'p'])).code, 0)
  } finally {
    box.close()
  }
})

test('agent test lifts the pause of a working agent and tells the daemon about a broken one', async () => {
  const agents = {
    // An unknown task id would make the gateway refuse an agent that works through it.
    good: { type: 'command', command: node('process.exit(process.env.BATON_TASK ? 1 : 0)') },
    bad: { type: 'command', command: node('process.exit(1)') },
  }
  const box = await sandbox({ 'POST /api/heal': () => ({ ok: true }), 'POST /api/agents/bad/failed': () => ({}), 'GET /api/providers': () => [] }, { agents })
  const heal = 'POST /api/heal {"key":"agent:good"}'
  const failed = 'POST /api/agents/bad/failed {"failure":{"kind":"crash","message":"Агент не закончил работу (код 1)","scope":"model"}}'
  try {
    assert.equal((await box.run(['agent', 'test', 'bad'])).code, 1)
    assert.deepEqual(box.calls.splice(0), [failed])
    assert.equal((await box.run(['agent', 'test', 'good'])).code, 0)
    assert.deepEqual(box.calls, [heal])
    const { code, output } = await box.run(['doctor'])
    assert.equal(code, 1)
    assert.match(output, /ok {2}демон на порту/)
    assert.match(output, /ошибка {2}bad/)
    assert.deepEqual(box.calls, [heal, 'GET /api/providers', heal, failed])
  } finally {
    box.close()
  }
  const { code, output } = await box.run(['agent', 'test', 'good'])
  assert.equal(code, 0)
  assert.doesNotMatch(output, /Пауза/)
})

test('baton claude names the folder it runs in, so that the allow list applies', async () => {
  const box = await sandbox({ 'GET /healthz': () => ({ ok: true }) })
  const bin = join(box.home, 'bin')
  const folder = join(box.home, 'Проект')
  mkdirSync(bin)
  mkdirSync(folder)
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nprintf "%s" "$ANTHROPIC_CUSTOM_HEADERS"\n')
  chmodSync(join(bin, 'claude'), 0o755)
  try {
    const { output } = await box.run(['claude'], { cwd: folder, env: { PATH: `${bin}:/usr/bin:/bin`, ANTHROPIC_CUSTOM_HEADERS: 'x-mine: 1' } })
    const [mine, project] = output.split('\n')
    assert.equal(mine, 'x-mine: 1')
    assert.equal(Buffer.from(project, 'latin1').toString(), `x-baton-project: ${folder}/`)
  } finally {
    box.close()
  }
})

test('take and the takeover hook hand the interactive session to a new task', async () => {
  const submitted: any[] = []
  const box = await sandbox({
    'GET /healthz': () => ({ ok: true }),
    'GET /api/tasks?limit=200': () => [],
    'POST /api/tasks': (_, body) => (submitted.push(body), task),
  })
  const folder = join(box.home, 'app')
  mkdirSync(folder)
  writeFileSync(join(box.home, 'config.json'), JSON.stringify({ port: box.port, projects: { [folder]: { autoTakeover: true } } }))
  const sessions = join(box.home, 'claude/projects', folder.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, 's1.jsonl'), JSON.stringify({ type: 'user', timestamp: '2026-12-24T10:00:00.000Z', entrypoint: 'cli', message: { content: 'почини тесты' } }) + '\n')
  try {
    const taken = await box.run(['take', 'claude', 'и проверь', '-C', folder, '-d'])
    assert.match(taken.output, /Задача t1 продолжает сессию s1/)
    const input = JSON.stringify({ cwd: folder, session_id: 's1', error: 'rate_limit' })
    const hooked = await box.run(['take', 'claude', '--hook'], { input })
    assert.match(hooked.output, /baton продолжает работу: задача t1/)
    assert.match(submitted[0].prompt, /^и проверь\n[^]*> почини тесты$/)
    assert.deepEqual([submitted[1].dir, submitted[1].prompt, submitted[1].seed[0].text], [folder, 'почини тесты', 'почини тесты'])
  } finally {
    box.close()
  }
})

test('the tools work as commands, for an agent that was opened before baton came', async () => {
  const box = await sandbox({
    'POST /api/crews': () => ({ id: 'c1', message: 'Запретов нет.', ais: { choice: 'wise', money: 0, source: '', who: [], offers: [] } }),
    'POST /api/tasks': () => ({ id: 't1' }),
    'GET /api/tasks/t1/result?wait=0': () => ({ state: 'done', note: 'кнопка есть' }),
    'PUT /api/exclude': () => ({ message: 'ok' }),
    'POST /api/tasks/t1/accept': res => { res.writeHead(409); return { error: { message: 'Нужно ваше согласие, потом повтори baton_accept' } } },
  })
  const app = join(box.home, 'мой проект')
  mkdirSync(app)
  try {
    const started = await box.run(['start', '-C', 'мой проект', '--exclude', 'claude', '--exclude', 'codex, расцензуренные'])
    assert.equal(started.code, 0, started.output)
    assert.match(started.output, /сразу вызови baton submit/)
    writeFileSync(join(box.home, 'config.json'), JSON.stringify({ port: box.port, crews: { c1: { name: 'Я', project: app } } }))
    assert.match((await box.run(['submit', '--project', app, 'добавь', 'кнопку "да"'])).output, /t1 принята.*baton result/)
    assert.match((await box.run(['result', 't1', '--wait', '0'])).output, /кнопка есть[^]*Готово/)
    assert.deepEqual(box.calls, [
      `POST /api/crews ${JSON.stringify({ project: app, exclude: ['claude', 'codex, расцензуренные'] })}`,
      `POST /api/tasks ${JSON.stringify({ dir: app, prompt: 'добавь кнопку "да"', crew: 'c1' })}`,
      'GET /api/tasks/t1/result?wait=0',
    ])
    box.calls.length = 0
    for (const args of [['exclude', 'gpt', 'claude'], ['exclude', '--remove', 'gpt']]) assert.equal((await box.run(args)).code, 0)
    assert.deepEqual(box.calls, [`PUT /api/exclude ${JSON.stringify({ add: ['gpt', 'claude'] })}`, `PUT /api/exclude ${JSON.stringify({ remove: ['gpt'] })}`])
    for (const [args, message] of [
      [['exclude', '--remove', 'gpt', 'claude'], /Лишнее: claude/],
      [['accept', 't1'], /согласие, потом повтори baton accept/], [['submit', '--task', 'x'], /Не хватает: project/], [['submit', '-C', app], /Не хватает: task/],
      [['start', '--folder', app], /Есть: --project/], [['off', '-C', app, 'лишнее'], /Лишнее: лишнее/], [['settings', '--change', 'три'], /нужен JSON/],
    ] as const) {
      const { code, output } = await box.run([...args])
      assert.equal(code, 1, args.join(' '))
      assert.match(output, message)
    }
    // status, say and stop have commands of their own.
    const rest = Object.keys(TOOLS).map(name => name.slice('baton_'.length)).filter(name => !['status', 'say', 'stop'].includes(name))
    for (const { output } of await Promise.all(rest.map(name => box.run([name, '--нет'])))) assert.match(output, /Есть:/)
    assert.match((await box.run(['submit', '-C', app, 'x'], { env: { BATON_TASK: 't-1' } })).output, /сам выполняешь шаг/)
  } finally {
    box.close()
  }
})

test('pair gives the one-time page link on the tunnel port and refuses bad arguments', async () => {
  const secret = 'T9kQ_z-mV1xR7pL'
  let url = `http://127.0.0.1:4952/ui#${secret}`
  const box = await sandbox({ 'POST /api/ui': () => ({ url }) })
  try {
    const ok = await box.run(['pair', '8080'])
    assert.deepEqual([ok.code, ok.output.trim()], [0, `http://127.0.0.1:8080/ui#${secret}`])
    assert.deepEqual(box.calls.splice(0), ['POST /api/ui {}'])
    for (const args of [['pair'], ['pair', '8080', '9090'], ['pair', '80'], ['pair', '1023'], ['pair', '65536'],
      ['pair', '+8080'], ['pair', '8080.5'], ['pair', '0x1f90'], ['pair', 'http://127.0.0.1:12/ui']]) {
      const { code, output } = await box.run(args)
      assert.equal(code, 1, args.join(' '))
      assert.match(output, /baton pair ПОРТ/)
    }
    assert.deepEqual(box.calls, [])
    const inStep = await box.run(['pair', '8080'], { env: { BATON_TASK: 't-1' } })
    assert.equal(inStep.code, 1)
    assert.match(inStep.output, /Вы сами выполняете шаг baton/)
    assert.deepEqual(box.calls, [])
    url = 'не ссылка'
    const broken = await box.run(['pair', '8080'])
    assert.equal(broken.code, 1)
    assert.doesNotMatch(broken.output, new RegExp(secret))
  } finally {
    box.close()
  }
})
