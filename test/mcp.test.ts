import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'
import { signCommand, signWords } from '../src/handoff.ts'
import { INSTRUCTIONS, TOOLS } from '../src/mcp.ts'
import type { AgentConfig, Graph } from '../src/types.ts'
import { demo, demoAis, demoSettings, demoSources, demoThrough, demoTicket, demoTrackers } from '../web/demo.ts'

const CLI = join(import.meta.dirname, '../src/cli.ts')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-mcp-')))
after(() => rmSync(root, { recursive: true, force: true }))

type Answer = (body: any) => unknown
const AIS = demoAis(demoSettings(demo(1))())

// The real server process against a fake daemon.
async function sandbox(routes: Record<string, Answer> = {}, { env = {}, down = false } = {}) {
  const home = mkdtempSync(join(root, 'home-'))
  const app = join(home, 'app')
  const back = join(home, 'back')
  for (const dir of [app, back]) mkdirSync(dir)
  const calls: [string, any][] = []
  const daemon = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const name = `${req.method} ${req.url!.replace('/api/', '')}`
    const body = text ? JSON.parse(text) : undefined
    calls.push([name, body])
    const answer = routes[name]?.(body)
    if (answer instanceof Error) res.writeHead(409).end(JSON.stringify({ error: { message: answer.message } }))
    else res.writeHead(answer ? 200 : 404).end(JSON.stringify(answer ?? { error: { message: 'нет такого' } }))
  })
  await new Promise<void>(done => daemon.listen(0, '127.0.0.1', done))
  const { port } = daemon.address() as AddressInfo
  if (down) await new Promise(done => daemon.close(done))
  const crews = { c1: { name: 'Фронт', project: app }, c2: { name: 'Бэк', project: back }, c3: { name: 'Тесты', project: back } }
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, crews }))
  writeFileSync(join(home, 'token'), 'secret-token')
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'mcp'], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { PATH: `${home}:/usr/bin:/bin`, HOME: home, BATON_HOME: home, ...env },
  })
  const waiting = new Map<unknown, (message: any) => void>()
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line)
    waiting.get(message.id)?.(message)
  })
  let id = 0
  const send = (method: string, params?: object) => new Promise<any>(done => {
    waiting.set(++id, done)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  const use = async (name: string, args: object = {}) => {
    const { result } = await send('tools/call', { name, arguments: args })
    return { text: result.content[0].text as string, failed: !!result.isError }
  }
  const close = async () => {
    const gone = new Promise(done => child.once('exit', done))
    child.stdin.end()
    await gone
    daemon.close()
    daemon.closeAllConnections()
  }
  return { home, app, back, calls, child, send, use, close }
}

test('the handshake: a known version is kept, an unknown method is refused, notifications get no answer', async () => {
  const box = await sandbox()
  try {
    const { result } = await box.send('initialize', { protocolVersion: '2025-06-18' })
    assert.equal(result.protocolVersion, '2025-06-18')
    assert.match(result.instructions, /baton_submit/)
    assert.equal((await box.send('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25')
    box.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    assert.equal((await box.send('server/discover')).error.code, -32601)
    assert.deepEqual((await box.send('ping')).result, {})
    const { tools } = (await box.send('tools/list')).result
    assert.deepEqual(tools.map((tool: any) => tool.name).sort(), ['baton_accept', 'baton_canvas', 'baton_chart', 'baton_connect_provider', 'baton_context', 'baton_exclude', 'baton_goal', 'baton_link', 'baton_mission', 'baton_models', 'baton_off', 'baton_open', 'baton_order', 'baton_registry', 'baton_result', 'baton_say', 'baton_settings', 'baton_source', 'baton_start', 'baton_status', 'baton_stop', 'baton_submit', 'baton_undo'])
    for (const { inputSchema } of tools) for (const key of inputSchema.required) assert.ok(inputSchema.properties[key])
  } finally {
    await box.close()
  }
})

test('the table of AIs, the advice and the knob', async () => {
  const box = await sandbox({
    'GET ais?crew=c1': () => AIS, [`GET ais?project=${encodeURIComponent('/Users/x/new')}`]: () => AIS,
    'POST crews': () => ({ id: 'c1', message: 'Запретов нет.', ais: AIS, lost: ['жираф'] }), 'POST tasks': () => ({ id: 't1' }),
  })
  try {
    const { text } = await box.use('baton_models', { project: box.app })
    assert.match(text, /Подбор: разумно/)
    assert.match(text, /Исполнитель, простое: Flash \(Cloptima\) \[cloptima\/flash\], оценка 48, \$0\.03\. Часть простая/)
    assert.match(text, /cloptima\/kimi-k3 \| Kimi K3 \(Cloptima\) \| 61 \| 57 \| около \$0\.44 \| 256k \| да \| свободен/)
    assert.match(text, /Artificial Analysis, через OpenRouter/)
    assert.match((await box.use('baton_models', { project: '/Users/x/new' })).text, /Flash/, 'before there is a crew')
    const advice = { builder: { ai: 'жираф', why: 'высокий' } }
    const started = await box.use('baton_start', { project: box.app, advice, choice: 'save', money: 2 })
    assert.match(started.text, /Совет не принят[^]*жираф[^]*Ведущий: Codex[^]*кто будет работать и почему/)
    await box.use('baton_submit', { project: box.app, task: 'почини', first: 'codex' })
    assert.deepEqual(box.calls.slice(-2), [
      ['POST crews', { project: box.app, advice, choice: 'save', money: 2 }], ['POST tasks', { dir: box.app, prompt: 'почини', crew: 'c1', first: 'codex' }],
    ])
  } finally {
    await box.close()
  }
})

test('baton_goal creates a common goal for several crews and asks for crews', async () => {
  const box = await sandbox({
    'POST goals': (body: any) => ({ id: 'g1', mode: 'goal', crews: body.crews, prompt: body.goal }),
  })
  try {
    const answer = await box.use('baton_goal', { crews: ['c1', 'Бэк'], goal: 'Сайт показывает людей' })
    assert.equal(answer.failed, false)
    assert.match(answer.text, /g1/)
    assert.match(answer.text, /baton_result/)
    assert.deepEqual(box.calls, [['POST goals', { crews: ['c1', 'c2'], goal: 'Сайт показывает людей' }]])
    const missing = await box.use('baton_goal', { crews: [], goal: 'Сайт показывает людей' })
    assert.equal(missing.failed, true)
    assert.match(missing.text, /Не хватает: crews/)
    const oneLine = await box.use('baton_goal', { crews: 'Фронт, Бэк', goal: 'Сайт показывает людей' })
    assert.equal(oneLine.failed, false)
    assert.deepEqual(box.calls.at(-1), ['POST goals', { crews: ['c1', 'c2'], goal: 'Сайт показывает людей' }])
    const unknown = await box.use('baton_goal', { crews: ['c1', 'нет такой'], goal: 'Сайт показывает людей' })
    assert.equal(unknown.failed, true)
    assert.match(unknown.text, /Нет команды/)
  } finally {
    await box.close()
  }
})

test('start, submit and result pass the words of the owner on and say what to do next', async () => {
  const box = await sandbox({
    'POST crews': () => ({ id: 'c1', message: 'Запрещено: агенты Claude.', ais: AIS }),
    'POST tasks': () => ({ id: 't1', state: 'queued' }),
    'GET tasks/t1/result?wait=45': () => ({ state: 'running' }),
    'GET tasks/t1/result?wait=0': () => ({ state: 'done', note: 'всё хорошо' }),
    'GET tasks/t1/result?wait=1': () => ({ state: 'done', confirmed: false, note: 'Не проверено: письмо' }),
  })
  try {
    const started = await box.use('baton_start', { project: box.app, exclude: ['claude', 'расцензуренные'] })
    assert.match(started.text, /Запрещено: агенты Claude/)
    assert.match((await box.use('baton_submit', { project: box.app, task: 'почини', exclude: 'codex' })).text, /t1.*baton_result/)
    await box.use('baton_submit', { project: box.back, crew: 'тесты', task: 'проверь' })
    assert.match((await box.use('baton_result', { task: 't1' })).text, /Работа идёт/)
    assert.match((await box.use('baton_result', { task: 't1', wait: 0 })).text, /всё хорошо[^]*Готово/)
    assert.match((await box.use('baton_result', { task: 't1', wait: 1 })).text, /Не говори, что всё готово/)
    assert.deepEqual(box.calls.slice(0, 3), [
      ['POST crews', { project: box.app, exclude: ['claude', 'расцензуренные'] }],
      ['POST tasks', { dir: box.app, prompt: 'почини', crew: 'c1', exclude: ['codex'] }],
      ['POST tasks', { dir: box.back, prompt: 'проверь', crew: 'c3' }],
    ])
  } finally {
    await box.close()
  }
})

test('start says with which crews of the same project the new one is linked', async () => {
  const mates = 'Это один проект с «Тексты»: команды в курсе дел друг друга.'
  let locked = false
  const box = await sandbox({ 'POST crews': () => ({ id: 'c1', message: 'Команда «Сайт».', ais: AIS, mates, ...(locked && { locked }) }) })
  try {
    assert.ok((await box.use('baton_start', { project: box.app })).text.includes(mates))
    locked = true
    assert.ok((await box.use('baton_start', { project: box.app })).text.includes(mates))
  } finally {
    await box.close()
  }
})

test('a work in a copy waits for the word of the owner, and the agent says where it went', async () => {
  let copy: object = { to: 'folder' }
  const box = await sandbox({
    'GET tasks/t1/result?wait=0': () => ({ state: 'done', confirmed: false, awaits: 'accept', note: 'Сделано' }),
    'POST tasks/t1/accept': () => ({ task: { id: 't1', copy } }),
    'POST tasks/t1/reject': () => ({ task: { id: 't1', copy } }),
    'POST tasks/g1/accept': () => ({ task: { id: 'g1', mode: 'goal' } }),
    'POST tasks/g1/reject': () => ({ task: { id: 'g1', mode: 'goal' } }),
  })
  try {
    assert.match((await box.use('baton_accept', { task: 'g1' })).text, /Общее дело принято/)
    assert.match((await box.use('baton_accept', { task: 'g1', reject: true })).text, /Общее дело отклонено/)
    assert.match((await box.use('baton_result', { task: 't1', wait: 0 })).text, /ещё ничего не изменилось[^]*Сам не принимай/)
    assert.match((await box.use('baton_accept', { task: 't1' })).text, /теперь в папке проекта/)
    copy = { to: 'branch', branch: 'AD-12' }
    assert.match((await box.use('baton_accept', { task: 't1', agreed: ['.env'] })).text, /в ветке AD-12/)
    assert.deepEqual(box.calls.at(-1)![1], { agreed: ['.env'] })
    assert.match((await box.use('baton_accept', { task: 't1', reject: true })).text, /отклонена/)
    assert.deepEqual(box.calls.map(([path]) => path).slice(-3), ['POST tasks/t1/accept', 'POST tasks/t1/accept', 'POST tasks/t1/reject'])
  } finally {
    await box.close()
  }
})

test('whatever the owner is told to say, his agent knows one command for it', () => {
  for (const agent of [{ type: 'claude' }, { type: 'codex' }, { type: 'opencode', model: 'openai/x' }, { type: 'opencode', model: 'github-copilot/x' }, { type: 'opencode', model: 'claude-agent/x' }] as AgentConfig[]) {
    assert.ok(INSTRUCTIONS.includes(`«${signWords(agent)}»: ${signCommand(agent)}\n`), signWords(agent))
  }
})

test('a service of opencode is connected by its name, and the agent picks the model', async () => {
  let answer: object = { status: 'choose', message: 'Нужно выбрать модель для ChatGPT', models: ['gpt-6-sol', 'gpt-6-luna', 'new'], marks: { 'gpt-6-sol': { code: 52.4, in: 2, out: 10 }, 'gpt-6-luna': { code: 26 } } }
  const box = await sandbox({ 'GET through': () => demoThrough()(), 'POST through': () => answer })
  try {
    const list = (await box.use('baton_connect_provider', { through: '' })).text
    assert.match(list, /ChatGPT \(through: openai\): вход есть, можно подключить\nGitHub Copilot \(through: github-copilot\): подключён, claude-opus-5\.5, отдыхает до 1 января в 03:00\nClaude Agent.*«войди в Claude».*\ninferray.*входа не видно\nУже работают по ключу: Cloptima, SubQ/)
    assert.equal((await box.use('baton_connect_provider')).text, list)
    assert.match((await box.use('baton_connect_provider', { through: 'chatgpt' })).text, /gpt-6-sol: оценка за код 52, \$2 и \$10 за [^\n]*\ngpt-6-luna: оценка за код 26\nБез оценки: new\nЕсли владелец не назвал свою, выбери сам[^\n]*Artificial Analysis/)
    answer = { status: 'failed', message: 'Не подключено. ChatGPT: входа нет, нужно войти' }
    assert.match((await box.use('baton_connect_provider', { through: 'chatgpt', model: 'gpt-6-luna' })).text, /нужно войти\nПередай владельцу причину/)
    answer = { status: 'ok', message: 'ChatGPT подключён, gpt-6-luna ответила' }
    assert.match((await box.use('baton_connect_provider', { through: 'chatgpt', model: 'gpt-6-luna' })).text, /ответила\nОн стоит на графе/)
    assert.deepEqual(box.calls.slice(2), [['POST through', { service: 'chatgpt' }], ...Array(2).fill(['POST through', { service: 'chatgpt', model: 'gpt-6-luna' }])])
  } finally {
    await box.close()
  }
})

test('a provider needs only a link and a key, and the key never comes back', async () => {
  let answer: object = { status: 'ok', id: 'x', message: 'x: моделей 2, проверено 2, работает 1', tests: [{ model: 'a', ok: true }, { model: 'b', ok: false, error: { message: 'нет денег' } }], models: ['a', 'b'] }
  const box = await sandbox({ 'POST connect': () => answer })
  try {
    const args = { url: 'https://app.example.ai/settings', key: 'clop-key-123' }
    const good = await box.use('baton_connect_provider', args)
    assert.deepEqual(box.calls, [['POST connect', { ...args, chain: 'best' }]])
    assert.match(good.text, /работает 1\nНе ответила b: нет денег/)
    assert.doesNotMatch(good.text, /clop-key/)
    answer = { status: 'bad_key', message: 'сервис не принял ключ' }
    assert.match((await box.use('baton_connect_provider', args)).text, /не принял ключ\nНе добавлено. Передай/)
    answer = { status: 'not_found', message: 'адрес не найден' }
    assert.match((await box.use('baton_connect_provider', args)).text, /Найди недостающее сам/)
  } finally {
    await box.close()
  }
})

const graph: Graph = {
  v: 1, at: 1, links: [{ id: 'l1', from: 'c1', to: 'c2' }, { id: 'l2', from: 'c2', to: 'c1' }, { id: 'l3', from: 'c2', to: 'c3' }], attention: [{ text: 'Codex: войдите снова' }], resources: [], spare: { ais: [], relays: [] }, exclude: [],
  crews: [
    {
      id: 'c1', name: 'Фронт', project: 'app', duty: '', exclude: ['агенты Claude'], agents: [], state: 'working', queued: 0, edges: [],
      task: { id: 't1', title: 'почини тесты', state: 'running', step: 'правка', startedAt: 1 },
      recent: [], inbox: [], members: [{ id: 'b', role: 'builder', title: 'Тестировщик', duty: '', state: 'working', doing: 'правит a.ts' }, { id: 'reviewer', role: 'reviewer', title: 'Проверяющий', duty: '', state: 'idle' }],
    },
    { id: 'c2', name: 'Бэк', project: 'back', duty: '', exclude: [], agents: [], state: 'idle', queued: 0, edges: [], recent: [], inbox: [], members: [] },
  ],
}

test('status is plain text, about one folder or about all', async () => {
  const box = await sandbox({ 'GET graph': () => graph, 'GET external': () => ({ busy: 3 }) })
  try {
    const all = (await box.use('baton_status')).text
    assert.match(all, /Команда Фронт[^]*не используются: агенты Claude[^]*t1 «почини тесты»: в работе[^]*Тестировщик: работает, правит a\.ts[^]*Команда Бэк[^]*Codex: войдите снова/)
    assert.doesNotMatch(all, /Проверяющий|Агенты вне/)
    assert.match((await box.use('baton_status', { external: true })).text, /Агенты вне baton.*"busy":3/)
    assert.doesNotMatch((await box.use('baton_status', { project: box.app })).text, /Бэк/)
  } finally {
    await box.close()
  }
})

test('status tells about common goals and their parts, and filters them by project', async () => {
  const withGoal: Graph = {
    ...graph,
    goals: [{
      id: 'g1', text: 'Свяжи команды', crews: ['c1', 'c2'], phase: 'accept', state: 'done',
      line: 'Все части готовы, общая проверка прошла. Ждёт приёмки владельца', agreement: { text: 'Сайт берёт людей с сервера', done: ['Сайт показывает людей'] },
      parts: [
        { crew: 'c1', crewName: 'Фронт', task: 't1', title: 'Страница', state: 'done', line: 'готово' },
        { crew: 'c2', crewName: 'Бэк', task: 't2', title: 'Сервер', state: 'done', line: 'готово' },
      ],
      awaits: 'accept', round: 1, at: 1,
    }],
  }
  const box = await sandbox({ 'GET graph': () => withGoal })
  try {
    const all = (await box.use('baton_status')).text
    assert.match(all, /Общее дело g1 «Свяжи команды»: Все части готовы, общая проверка прошла\. Ждёт приёмки владельца\. Ждёт вашей приёмки/)
    assert.match(all, /часть «Фронт»: Страница — готово \(задача t1\)/)
    assert.match(all, /часть «Бэк»: Сервер — готово \(задача t2\)/)
    const front = (await box.use('baton_status', { project: box.app })).text
    assert.match(front, /часть «Фронт»: Страница/)
    assert.doesNotMatch(front, /часть «Бэк»: Сервер/)
  } finally {
    await box.close()
  }
})

test('crews are found by folder and by name, and a doubt is a question', async () => {
  const box = await sandbox({
    'PUT crews/c1/exclude': () => ({ message: 'ok' }), 'PUT exclude': () => ({ message: 'везде' }), 'POST links': () => ({ message: 'знают друг о друге' }), 'GET graph': () => graph,
    'DELETE links/l1': () => ({}), 'DELETE links/l2': () => ({}), 'DELETE crews/c1': () => ({}), 'POST tasks/t1/undo': () => new Error('папку с тех пор меняли'),
  })
  try {
    await box.use('baton_exclude', { project: box.app, add: ['codex'] })
    assert.match((await box.use('baton_exclude', { remove: ['codex'] })).text, /везде/)
    assert.match((await box.use('baton_link', { from: 'фронт', to: 'Бэк', note: 'формат ответа' })).text, /^знают друг о друге\n/)
    await box.use('baton_link', { from: 'фронт', to: 'Бэк', one_way: true })
    await box.use('baton_link', { from: box.app, to: 'Бэк', remove: true })
    await box.use('baton_off', { project: join(box.app, 'src/deep') })
    assert.deepEqual(box.calls, [
      ['PUT crews/c1/exclude', { add: ['codex'] }], ['PUT exclude', { remove: ['codex'] }], ['POST links', { from: 'c1', to: 'c2', note: 'формат ответа', both: true }],
      ['POST links', { from: 'c1', to: 'c2', both: false }],
      ['GET graph', undefined], ['DELETE links/l1', undefined], ['DELETE links/l2', undefined], ['DELETE crews/c1', undefined],
    ])
    assert.deepEqual(await box.use('baton_off', { project: box.back }), { text: 'Укажи crew, команды этой папки: Бэк, Тесты', failed: true })
    assert.match((await box.use('baton_exclude', { project: root, add: ['x'] })).text, /нет команды/)
    assert.deepEqual(await box.use('baton_undo', { task: 't1' }), { text: 'папку с тех пор меняли', failed: true })
    assert.match((await box.use('baton_submit', { project: root, task: 'x' })).text, /нет команды[^]*делай сам/)
    assert.match((await box.use('baton_submit', { project: 'app', task: 'x' })).text, /полный путь/)
    assert.match((await box.use('baton_submit', { project: box.app })).text, /Не хватает: task/)
  } finally {
    await box.close()
  }
})

test('one word goes to several crews by their names, and two crews are told to be silent', async () => {
  const box = await sandbox({ 'GET graph': () => graph, 'POST say': () => ({ message: 'Услышат: «Фронт».' }), 'POST tasks/a2b3/say': () => ({}), 'PATCH links/l1': () => ({}), 'PATCH links/l2': () => ({}) })
  try {
    assert.equal((await box.use('baton_say', { task: 'фронт, Бэк', text: 'поле теперь sum' })).text, 'Услышат: «Фронт».')
    await box.use('baton_say', { task: 'a2b3', text: 'и кнопку' })
    assert.match((await box.use('baton_say', { task: 'фронт, Почта', text: 'x' })).text, /Нет команды Почта/)
    assert.match((await box.use('baton_link', { from: 'фронт', to: 'Бэк', talk: false })).text, /больше не пишут/)
    assert.match((await box.use('baton_link', { from: 'фронт', to: 'Бэк', talk: true })).text, /снова/)
    assert.deepEqual(box.calls, [
      ['POST say', { crews: ['c1', 'c2'], text: 'поле теперь sum' }], ['POST tasks/a2b3/say', { text: 'и кнопку' }],
      ['GET graph', undefined], ['PATCH links/l1', { talk: false }], ['PATCH links/l2', { talk: false }],
      ['GET graph', undefined], ['PATCH links/l1', { talk: true }], ['PATCH links/l2', { talk: true }],
    ])
  } finally {
    await box.close()
  }
})

test('settings are told in words and changed by the names the owner uses', async () => {
  const box = await sandbox({
    'GET settings': () => demoSettings(demo(1))(), 'GET settings?crew=c1': () => demoSettings(demo(1))('shop'),
    'PATCH settings': () => ({ settings: demoSettings(demo(1))(undefined, { maxParallel: 5 }) }),
    'PATCH crews/c1': () => ({ settings: demoSettings(demo(1))('shop', { limits: { fixes: 1, tell: { done: false } } }) }),
  })
  try {
    const shown = await box.use('baton_settings')
    assert.match(shown.text, /сообщений связанным командам \d+/)
    assert.match(shown.text, /Сколько дней хранить прошлые задачи и журналы: 30/)
    assert.match(shown.text, /^Для всех команд[^]*Исправлять по замечаниям: до 3 раз[^]*Агентов сразу во всех командах: 3[^]*Сколько дней хранить прошлые задачи и журналы: 30[^]*Проверяющий: Codex, Opus$/)
    assert.equal(box.calls.length, 1, 'nothing is changed by a look')
    const changed = await box.use('baton_settings', { project: box.app, change: { fixes: 1, tellDone: false, reviewer: 'codex', lead: ['OPUS', 'Kimi'], builder: null, check: 'npm test' } })
    assert.match(changed.text, /^Сохранено[^]*Писать, когда готово: нет/)
    assert.deepEqual(box.calls.at(-1), ['PATCH crews/c1', {
      limits: { fixes: 1, tell: { done: false } }, check: 'npm test',
      roles: { reviewer: { agents: ['codex'] }, lead: { agents: ['opus', 'kimi'] }, builder: { agents: null } },
    }])
    assert.match((await box.use('baton_settings', { change: { maxParallel: 5 } })).text, /Агентов сразу во всех командах: 5/)
    assert.match((await box.use('baton_settings', { change: { keepDays: 31 } })).text, /Сохранено/)
    assert.deepEqual(box.calls.at(-1), ['PATCH settings', { keepDays: 31 }])
    const crewKeep = await box.use('baton_settings', { project: box.app, change: { keepDays: 31 } })
    assert.deepEqual([crewKeep.failed, /keepDays бывает только общим/.test(crewKeep.text)], [true, true])
    const [alone, shared] = [await box.use('baton_settings', { change: { check: 'x' } }), await box.use('baton_settings', { project: box.app, change: { reserve: 5 } })]
    assert.deepEqual([alone.failed, shared.failed], [true, true])
    assert.match(alone.text + shared.text, /укажи project.*вызови без project/)
  } finally { await box.close() }
})

test('a schedule is made, changed, paused and removed by the words of the owner', async () => {
  const graph = demo(1), sources = demoSources(graph)
  graph.crews[0]!.id = 'c1'
  for (const id of ['deps', 'links']) sources('PATCH', id, undefined, { crew: 'c1' })
  const box = await sandbox({
    'GET graph': () => graph, 'GET settings': () => demoSettings(demo(1))(), 'PATCH settings': () => ({}), 'POST sources': body => sources('POST', undefined, undefined, body),
    ...Object.fromEntries(['deps', 'links'].flatMap(id => ['GET', 'PATCH', 'DELETE'].map(method => [`${method} sources/${id}`, (body: any) => sources(method, id, undefined, body)]))),
    'POST sources/deps/check': () => sources('POST', 'deps', 'check'),
  })
  const project = box.app
  const sent = () => box.calls.filter(([name]) => !name.startsWith('GET')).splice(0).map(([name, body]) => [name, body])
  const say = async (args: object) => { box.calls.length = 0; const answer = await box.use('baton_source', args); return { ...answer, sent: sent() } }
  try {
    const shown = await say({ project })
    assert.match(shown.text, /^«Зависимости», дело ведущего: [^]*делает: Проверь, не устарели ли зависимости\n[^]*не больше 3 в день[^]*«Битые ссылки»[^]*Сейчас: на паузе/)
    assert.deepEqual(shown.sent, [], 'a look changes nothing')
    // "Every 20 minutes" of one that is there keeps its hours and days.
    assert.deepEqual((await say({ project, name: 'битые ссылки', every_minutes: 20, days: ['1', '2'] })).sent, [['PATCH sources/links', { when: { every: 20, from: '09:00', to: '18:00', days: [1, 2] } }]])
    assert.deepEqual((await say({ project, name: 'Зависимости', at: '08:30' })).sent, [['PATCH sources/deps', { when: { at: ['08:30'], days: [1, 2, 3, 4, 5] } }]])
    assert.deepEqual((await say({ project, name: 'Зависимости', days: [1, 2, 3, 4, 5, 6, 7], per_day: 1 })).sent, [['PATCH sources/deps', { when: { at: ['08:30'] }, perDay: 1 }]])
    assert.deepEqual((await say({ project, name: 'Зависимости', action: 'pause' })).sent, [['PATCH sources/deps', { enabled: false }]])
    assert.deepEqual((await say({ project, action: 'resume' })).sent, [['PATCH sources/deps', { enabled: true }], ['PATCH sources/links', { enabled: true }]])
    assert.match((await say({ project, name: 'Зависимости', action: 'check' })).text, /^Команда занята\. Скажи это владельцу/)
    assert.deepEqual((await say({ action: 'pause' })).sent, [['PATCH settings', { sourcesPaused: true }]])
    assert.deepEqual((await say({ action: 'resume' })).sent, [['PATCH settings', { sourcesPaused: null }]])
    // What is not clear is asked, and nothing is sent.
    for (const [args, words] of [
      [{ project, action: 'remove' }, /Укажи name\. Есть: «Зависимости», «Битые ссылки»/], [{ project, action: 'check', name: 'нет такого' }, /нет/], [{ project, every_minutes: 5 }, /Укажи name/],
      [{ project, name: 'Новое', task: 'Проверь' }, /как часто/], [{ name: 'Новое', task: 'Проверь', at: ['09:00'] }, /Укажи project/], [{ project, name: 'Зависимости', at: ['09:00'], every_minutes: 5 }, /что-то одно/],
      [{ project, name: 'Новое', at: ['09:00'] }, /Такого дела нет/], [{ project, name: 'Зависимости', at: ['09:00'], from: '10:00' }, /только вместе с every_minutes/],
    ] as const) {
      const answer = await say(args)
      assert.deepEqual([answer.failed, answer.sent], [true, []], JSON.stringify(args))
      assert.match(answer.text, words)
    }
    assert.deepEqual((await say({ project, name: 'Зависимости', action: 'remove' })).sent, [['DELETE sources/deps', undefined]])
    assert.deepEqual((await say({ project, name: 'Утро', task: 'Проверь зависимости', at: ['09:00'], after: 'branch' })).sent,
      [['POST sources', { crew: 'c1', name: 'Утро', task: 'Проверь зависимости', when: { at: ['09:00'] }, after: 'branch' }]])
  } finally { await box.close() }
})

test('Jira by the words of the owner: watch it, look now, take, do not take, pause', async () => {
  const graph = demo(1), sources = demoSources(graph)
  graph.crews[0]!.id = 'c1'
  for (const id of ['deps', 'links']) sources('DELETE', id)
  const trackers = demoTrackers()
  let connected = false, asks: object = { asks: 'start' }, check: object = { why: 'Тикет DEMO-40 назначен не на вас' }
  const made = (body: any) => sources('POST', undefined, undefined, body)
  const box = await sandbox({
    'GET graph': () => ({ ...graph, crews: graph.crews.map(crew => ({ ...crew, inbox: crew.inbox.map(item => ({ ...item, title: item.key ?? item.title })) })) }),
    'GET settings': () => demoSettings(demo(1))(), 'GET trackers': () => { if (connected) trackers('POST'); return trackers('GET') },
    'POST sources': made,
    ...Object.fromEntries(['GET', 'PATCH'].map(method => [`${method} sources/s0`, (body: any) => sources(method, 's0', undefined, body)])),
    'POST sources/s0/check': body => ({ ...sources('GET', 's0'), message: 'Нашёл DEMO-12. Решите, брать ли', check: body.ticket ? check : { task: { id: 't12', title: 'DEMO-12', ...asks } } }),
    'POST tasks/t12/resume': () => ({}), 'POST tasks/t12/say': () => ({}), 'POST tasks/t12/reject': () => ({}), 'POST tasks/t40/resume': () => ({}),
  })
  const project = box.app
  const say = async (args: object) => {
    box.calls.length = 0
    const answer = await box.use('baton_source', { project, ...args })
    return { ...answer, sent: box.calls.filter(([name]) => !name.startsWith('GET')) }
  }
  try {
    const first = await say({ jira: '', every_minutes: 20 })
    assert.deepEqual([first.sent, first.failed], [[], false])
    assert.match(first.text, /Jira ещё не подключена.*только владелец.*baton_open.*Ключ не спрашивай/)
    connected = true
    assert.match((await say({ action: 'take', ticket: 'DEMO-40' })).text, /ещё не берёт задачи из Jira/)
    const added = await say({ jira: 'demo', every_minutes: 20 })
    assert.deepEqual(added.sent, [['POST sources', { crew: 'c1', when: { every: 20 }, type: 'jira', tracker: 'jira', project: 'demo' }]])
    assert.match(added.text, /дело ведущего[^]*ищет: Открытые задачи на мне, проект DEMO[^]*найденное: сначала показать владельцу/)
    assert.deepEqual((await say({ jira: '', every_minutes: 5, label: 'срочно' })).sent, [['PATCH sources/s0', { when: { every: 5 }, label: 'срочно' }]], 'the one that is there')
    assert.deepEqual((await say({ jira: '', action: 'pause' })).sent, [['PATCH sources/s0', { enabled: false }]])
    assert.deepEqual((await say({ project: undefined, jira: '', action: 'pause' })).sent, [['PATCH sources/s0', { enabled: false }]], 'only Jira, not the schedules')
    assert.deepEqual((await say({ jira: '', task: 'сделай' })).failed, true)

    const looked = await say({ jira: '', action: 'check' })
    assert.deepEqual(looked.sent, [['POST sources/s0/check', {}]])
    assert.match(looked.text, /Нашёл DEMO-12[^]*Сам не бери/)
    asks = {}
    assert.doesNotMatch((await say({ jira: '', action: 'check' })).text, /Сам не бери/, 'it goes to work by itself')
    assert.match((await say({ action: 'drop' })).text, /ни один тикет не ждёт/)

    demoTicket(graph)
    assert.match((await box.use('baton_status', { project })).text, /ждёт, брать ли в работу: DEMO-12, задача t12/)
    assert.deepEqual((await say({ action: 'take', ticket: 'demo-12' })).sent, [['POST tasks/t12/resume', {}]], 'the text the owner has seen')
    assert.deepEqual((await say({ action: 'take', ticket: 'DEMO-12', task: 'Только телефон' })).sent, [['POST tasks/t12/say', { text: 'Только телефон' }]])
    assert.deepEqual((await say({ action: 'drop' })).sent, [['POST tasks/t12/reject', {}]], 'there is only one')
    const other = await say({ action: 'take', ticket: 'DEMO-40' })
    assert.deepEqual(other.sent, [['POST sources/s0/check', { ticket: 'DEMO-40' }]])
    assert.match(other.text, /Не взял DEMO-40: Тикет DEMO-40 назначен не на вас/)
    check = { task: { id: 't40', title: 'DEMO-40' } }
    assert.deepEqual((await say({ action: 'take', ticket: 'DEMO-40' })).sent.map(([name]) => name), ['POST sources/s0/check'], 'it goes to work by itself')
    check = { task: { id: 't40', title: 'DEMO-40', asks: 'start' } }
    assert.deepEqual((await say({ action: 'take', ticket: 'DEMO-40' })).sent.map(([name]) => name), ['POST sources/s0/check', 'POST tasks/t40/resume'])
    assert.match((await say({ action: 'take', ticket: 'OTHER-1' })).text, /из других проектов Jira: DEMO/)
    assert.doesNotMatch((await box.use('baton_status', { project })).text, /Повторить/, 'an agent does not hear what others have written')
  } finally { await box.close() }
})

test('one phrase gives an agent his standing work: whose tasks, how often and what to do with them', async () => {
  const graph = demo(1), sources = demoSources(graph)
  graph.crews[0]!.id = 'c1'
  for (const id of ['deps', 'links']) sources('DELETE', id)
  const box = await sandbox({
    'GET graph': () => graph, 'GET settings': () => demoSettings(demo(1))(), 'GET trackers': () => demoTrackers(true)('GET'), 'POST sources': body => sources('POST', undefined, undefined, body),
    ...Object.fromEntries(['s0', 's1'].flatMap(id => ['GET', 'PATCH'].map(method => [`${method} sources/${id}`, (body: any) => sources(method, id, undefined, body)]))),
  })
  const say = async (args: object) => {
    box.calls.length = 0
    const answer = await box.use('baton_source', { project: box.app, ...args })
    return { ...answer, sent: box.calls.filter(([name]) => !name.startsWith('GET')) }
  }
  try {
    const made = await say({ jira: '', every_minutes: 5, assignee: 'i.petrov', who: 'lead', start: 'now' })
    assert.deepEqual(made.sent, [['POST sources', { crew: 'c1', who: 'lead', start: 'now', assignee: 'i.petrov', when: { every: 5 }, type: 'jira', tracker: 'jira' }]], 'nothing else has to be asked')
    assert.match(made.text, /ищет: Открытые задачи на @i\.petrov[^]*сразу в работу, по одной[^]*Принимает: владелец/)
    assert.match(made.text, /«Jira @i\.petrov»/)
    assert.deepEqual((await say({ jira: '', assignee: '@I.Petrov', every_minutes: 10 })).sent, [['PATCH sources/s0', { assignee: '@I.Petrov', when: { every: 10 } }]], 'it is about the same person')
    assert.deepEqual((await say({ jira: '', start: 'ask' })).sent, [['PATCH sources/s0', { start: 'ask' }]], 'nobody else is named')
    const mail = await say({ watch: 'письма, где что-то сломалось', every_minutes: 60, who: 'reviewer' })
    assert.deepEqual(mail.sent, [['POST sources', { crew: 'c1', task: 'письма, где что-то сломалось', who: 'reviewer', when: { every: 60 }, type: 'watch' }]])
    assert.match(mail.text, /дело проверяющего[^]*каждая проверка запускает ИИ, в день их 24, сейчас это Flash \(Cloptima\), примерно \$0\.14 в день/)
    assert.deepEqual((await say({ watch: 'x', task: 'y', every_minutes: 60 })).failed, true)
    assert.deepEqual((await say({ watch: 'x', jira: '', every_minutes: 60 })).failed, true)
  } finally { await box.close() }
})

test('a word about another person or project does not rewrite the first standing work', async () => {
  const graph = demo(1), sources = demoSources(graph)
  graph.crews[0]!.id = 'c1'
  for (const id of ['deps', 'links']) sources('DELETE', id)
  const checked: string[] = [], refused = new Set(['s0', 's1'])
  let tasks: object[] = []
  const box = await sandbox({
    'GET graph': () => graph, 'GET settings': () => demoSettings(demo(1))(), 'GET trackers': () => demoTrackers(true)('GET'), 'GET tasks?limit=1000': () => tasks, 'POST sources': body => sources('POST', undefined, undefined, body),
    ...Object.fromEntries(['s0', 's1'].flatMap(id => [
      ...['GET', 'PATCH'].map(method => [`${method} sources/${id}`, (body: any) => sources(method, id, undefined, body)]),
      [`POST sources/${id}/check`, () => { checked.push(id); return { ...sources('GET', id), check: refused.has(id) ? { why: `не подошёл ${id}` } : { task: { id: 't4', title: 'DEMO-4' } } } }],
    ])),
  })
  const say = async (args: object) => {
    box.calls.length = 0
    const answer = await box.use('baton_source', { project: box.app, ...args })
    return { ...answer, sent: box.calls.filter(([name]) => !name.startsWith('GET')) }
  }
  try {
    await say({ jira: 'DEMO', assignee: 'i.petrov', every_minutes: 5, start: 'now' })
    const unclear = await say({ jira: '', assignee: 'a.ivanov' })
    assert.deepEqual([unclear.sent, unclear.failed], [[], true])
    assert.match(unclear.text, /Уже есть: «Jira @i\.petrov DEMO»\. Поменять: повтори с этим name\. Добавить ещё одно: .* новым name\. .*спроси его/)
    assert.deepEqual((await say({ jira: 'SITE', accept: 'auto' })).sent, [], 'another project is not a change either')

    const second = await say({ jira: '', assignee: 'a.ivanov', every_minutes: 20 })
    assert.deepEqual(second.sent, [['POST sources', { crew: 'c1', assignee: 'a.ivanov', when: { every: 20 }, type: 'jira', tracker: 'jira' }]], 'it does not begin by itself: nobody has said so')
    assert.match(second.text, /Прежние дела работают как раньше: «Jira @i\.petrov DEMO»\./)
    assert.deepEqual((await say({ jira: '', assignee: 'i.petrov', per_day: 5 })).sent, [['PATCH sources/s0', { assignee: 'i.petrov', perDay: 5 }]], 'found by its person')
    assert.deepEqual((await say({ jira: '*', name: 'jira @i.petrov demo' })).sent, [['PATCH sources/s0', { project: null }]], 'all the projects again')

    // The one that looks for somebody else's says no, and the next one is asked.
    refused.delete('s1')
    assert.match((await say({ action: 'take', ticket: 'DEMO-4' })).text, /Взял DEMO-4, задача t4/)
    assert.deepEqual(checked.splice(0), ['s0', 's1'])
    tasks = [{ ticket: { key: 'DEMO-4' }, source: 's1' }]
    await say({ action: 'take', ticket: 'DEMO-4' })
    assert.deepEqual(checked.splice(0), ['s1'], 'it has shown this one before')
    refused.add('s1')
    assert.match((await say({ action: 'take', ticket: 'DEMO-4' })).text, /Не взял DEMO-4: не подошёл s1\. не подошёл s0\./)

    // Two with one name are told apart by the time and the id.
    sources('PATCH', 's1', undefined, { name: 'Jira @i.petrov DEMO' })
    const twins = await say({ jira: '', name: 'Jira @i.petrov DEMO', per_day: 2 })
    assert.match(twins.text, /«Jira @i\.petrov DEMO» \([^)]*5 мин, name: s0\), «Jira @i\.petrov DEMO» \([^)]*20 мин, name: s1\)/)
    assert.deepEqual((await say({ jira: '', name: 's1', per_day: 2 })).sent, [['PATCH sources/s1', { perDay: 2 }]])
  } finally { await box.close() }
})

test('about a schedule it is said that the crew begins by itself, not that something will be found', async () => {
  const graph = demo(1), sources = demoSources(graph)
  graph.crews[0]!.id = 'c1'
  const box = await sandbox({ 'GET graph': () => graph, 'GET settings': () => demoSettings(demo(1))(), 'POST sources': body => sources('POST', undefined, undefined, body) })
  try {
    const { text } = await box.use('baton_source', { project: box.app, name: 'Утро', task: 'Проверь зависимости', at: ['09:00'] })
    assert.match(text, /в это время команда начнёт сама, без его слова[^]*готовое ждёт его приёмки/)
    assert.doesNotMatch(text.split('\n')[0]!, /найденн/)
  } finally { await box.close() }
})

test('the marshal or the graph opens in the browser without showing its one-time link', async () => {
  const asked: unknown[] = []
  const box = await sandbox({ 'POST ui': body => { asked.push(body); return { url: 'http://127.0.0.1:1/ui#code' } } })
  try {
    writeFileSync(join(box.home, 'open'), `#!/bin/sh\nprintf %s "$1" > ${box.home}/opened\n`)
    chmodSync(join(box.home, 'open'), 0o755)
    assert.equal((await box.use('baton_open')).text, 'Маршал открыт в браузере.')
    assert.deepEqual(asked.at(-1), { marshal: true })
    assert.equal((await box.use('baton_open', { page: 'graph' })).text, 'Граф открыт в браузере.')
    assert.deepEqual(asked.at(-1), { desk: true })
    assert.equal(readFileSync(join(box.home, 'opened'), 'utf8'), 'http://127.0.0.1:1/ui#code')
    writeFileSync(join(box.home, 'open'), '#!/bin/sh\nexit 1\n')
    assert.match((await box.use('baton_open')).text, /ui#code/)
  } finally {
    await box.close()
  }
})

test('without the daemon every tool answers with what to do', async () => {
  const box = await sandbox({}, { down: true })
  try {
    assert.equal((await box.send('tools/list')).result.tools.length, Object.keys(TOOLS).length)
    const { text, failed } = await box.use('baton_submit', { project: box.app, task: 'почини' })
    assert.ok(failed)
    assert.match(text, /baton up/)
  } finally {
    await box.close()
  }
})

test('a step of a crew sees no tools and cannot start another task', async () => {
  const box = await sandbox({ 'POST tasks': () => ({ id: 't2' }) }, { env: { BATON_TASK: 't1' } })
  try {
    assert.deepEqual((await box.send('tools/list')).result.tools, [])
    assert.ok((await box.use('baton_submit', { project: box.app, task: 'x' })).failed)
    assert.deepEqual(box.calls, [])
  } finally {
    await box.close()
  }
})

test('a slow result does not hold other calls, and the process leaves with its client', async () => {
  let release!: () => void
  const held = new Promise<void>(done => release = done)
  const box = await sandbox({ 'GET graph': () => graph })
  const slow = createServer(async (_req, res) => { await held; res.end('{"state":"done"}') })
  await new Promise<void>(done => slow.listen(0, '127.0.0.1', done))
  writeFileSync(join(box.home, 'config.json'), JSON.stringify({ port: (slow.address() as AddressInfo).port }))
  const waiting = box.use('baton_result', { task: 't1' })
  assert.deepEqual((await box.send('ping')).result, {})
  release()
  assert.match((await waiting).text, /Готово/)
  await box.close()
  slow.close()
  slow.closeAllConnections()
})

test('only the free models: the agent is told what to do when the service names no prices', async () => {
  let answer: object = { status: 'no_prices', message: 'цен нет', models: ['stone', 'sand'] }
  const box = await sandbox({ 'POST connect': () => answer })
  try {
    const args = { url: 'https://app.example.ai', key: 'clop-key-123', free: true }
    const { text } = await box.use('baton_connect_provider', args)
    assert.match(text, /Модели сервиса: stone, sand\..*tokens_per_minute/)
    answer = { status: 'ok', message: 'добавлено', tests: [{ model: 'stone', ok: true }] }
    assert.match((await box.use('baton_connect_provider', { ...args, models: ['stone'], tokens_per_minute: 8000, trains: true })).text, /В общую очередь они не поставлены.*freeFirst/)
    assert.deepEqual(box.calls.map(([, body]) => body), [{ ...args, chain: 'best' }, { ...args, models: ['stone'], tokensPerMinute: 8000, trains: true }], 'whoever learns from the requests is not put into the common queue')
    const told = async (more: object) => { answer = { ...answer, ...more }; return (await box.use('baton_connect_provider', args)).text }
    assert.match(await told({ chain: 'best' }), /Они стоят в конце очереди и включатся, когда остальные заняты\. Чтобы команды/)
    assert.match(await told({ apart: ['x/sand'] }), /Они стоят в конце очереди.*Кроме тех, чей сервис учится на запросах/)
    const stays = await told({ chain: undefined, apart: undefined, stays: ['x/stone'] })
    assert.match(stays, /уже стоят в очереди.*скажи об этом владельцу/)
    assert.doesNotMatch(stays, /не поставлены/)
  } finally {
    await box.close()
  }
})

test('rules and materials of a crew are shown and changed by baton_settings, and only with a crew', async () => {
  const base = demoSettings(demo(1))('shop')
  const withRules = {
    ...base,
    crew: {
      ...base.crew!,
      rules: ['Не трогай legacy'],
      knowledge: [
        { name: 'Документы', where: '/tmp/docs', when: 'описание API' },
        { name: 'Пропал', where: '/tmp/nope.md', missing: true as const },
        { name: 'Секрет', where: '/secret/a.md', forbidden: 'проект закрыт' },
      ],
    },
  }
  const box = await sandbox({ 'GET settings?crew=c1': () => withRules, 'GET settings': () => demoSettings(demo(1))(), 'PATCH crews/c1': () => ({ settings: withRules }) })
  try {
    const shown = await box.use('baton_settings', { project: box.app })
    assert.match(shown.text, /Правила команды:\n- Не трогай legacy/)
    assert.match(shown.text, /Что команда знает:\n- Документы: \/tmp\/docs — описание API\n- Пропал: \/tmp\/nope\.md \(нет на диске\)\n- Секрет: \/secret\/a\.md \(нельзя: проект закрыт\)/)
    const rules = ['Первое правило', 'Второе правило']
    const knowledge = [{ name: 'Регламент', where: '/tmp/reglament.md' }]
    assert.match((await box.use('baton_settings', { project: box.app, change: { rules, knowledge } })).text, /Сохранено/)
    assert.deepEqual(box.calls.at(-1), ['PATCH crews/c1', { rules, knowledge }])
    await box.use('baton_settings', { project: box.app, change: { rules: null, knowledge: null } })
    assert.deepEqual(box.calls.at(-1), ['PATCH crews/c1', { rules: null, knowledge: null }])
    const denied = await box.use('baton_settings', { change: { rules: ['x'] } })
    assert.equal(denied.failed, true)
    assert.match(denied.text, /укажи project/)
    assert.match((await box.use('baton_settings', { change: { knowledge: [] } })).text, /укажи project/)
  } finally {
    await box.close()
  }
})

test('a role of the owner is made, changed and removed by its name', async () => {
  const settings = () => demoSettings(demo(1))('shop')
  const made = { ...settings(), made: [{ id: 'tester', title: 'Тестировщик', duty: 'пишет тесты', after: true as const }] }
  const box = await sandbox({ 'GET settings?crew=c1': () => made, 'GET settings': () => demoSettings(demo(1))(), 'PATCH crews/c1': () => ({ settings: made }), 'POST crews/c1/roles': () => ({ settings: made, role: 'x' }) })
  const change = async (change: object) => { const { text, failed } = await box.use('baton_settings', { project: box.app, change }); return failed ? text : box.calls.at(-1) }
  try {
    assert.match((await box.use('baton_settings', { project: box.app })).text, /Одновременно: до 3[^]*Тестировщик, своя роль: пишет тесты\. Меняет файлы, работает после каждой работы/)
    assert.deepEqual(await change({ role: { name: 'Дизайнер', duty: 'вид', ais: ['OPUS'], looks: true, when: 'after' } }), ['POST crews/c1/roles', { title: 'Дизайнер', duty: 'вид', agents: ['opus'], looks: true, after: true }])
    assert.deepEqual(await change({ role: { name: 'тестировщик', when: 'called' }, parallel: 1 }), ['PATCH crews/c1', { limits: { parallel: 1 }, roles: { tester: { after: false } } }])
    assert.deepEqual(await change({ role: { name: 'ТЕСТИРОВЩИК', remove: true } }), ['PATCH crews/c1', { roles: { tester: null } }])
    const before = box.calls.filter(([call]) => !call.startsWith('GET')).length
    assert.equal(await change({ role: { name: 'Проверяющий', remove: true } }), 'Эту роль убрать нельзя. Проверку можно выключить')
    assert.match(String(await change({ role: { name: 'Никто', remove: true } })), /нет\. Есть: Тестировщик/)
    assert.match((await box.use('baton_settings', { change: { role: { name: 'X' } } })).text, /укажи project/)
    assert.equal(box.calls.filter(([call]) => !call.startsWith('GET')).length, before, 'a refusal changes nothing')
  } finally { await box.close() }
})
