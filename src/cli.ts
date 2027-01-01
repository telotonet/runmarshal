import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { text as readStream } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import type { Session } from './agents/sessions.ts'
import { api, ClientError, NOT_RUNNING, request } from './client.ts'
import { configError, getConfig, projectFor, updateConfig } from './config.ts'
import { reasonText } from './handoff.ts'
import { paths, expandHome } from './paths.ts'
import { redact } from './secrets.ts'
import { setupAgents } from './setup/agents.ts'
import { claudeEnv, setupClaudeTakeover, takeoverFromHook } from './setup/claude.ts'
import { setupCodex } from './setup/codex.ts'
import { importOpencode, opencodeConfigPath } from './setup/import.ts'
import * as launchd from './setup/launchd.ts'
import { setupOpencode } from './setup/opencode.ts'
import { PRESETS } from './setup/presets.ts'
import type { AgentConfig, Failure, JournalEntry, Leg, Task, TaskState } from './types.ts'

const HELP = `baton: эстафета между ИИ-агентами

  baton install                       поставить baton на этот Мак или починить установку
  baton update | uninstall            обновить; убрать, сохранив настройки и историю
  baton [status]                      что происходит
  baton up | down | restart | logs    служба
  baton serve                         демон в этом терминале

  baton models --project ПАПКА                          кто что делает, почему и сколько стоит
  baton start --project ПАПКА [--exclude "claude, codex"]   включить команду на проекте
  baton submit --project ПАПКА --task 'просьба'            отдать ей задачу
  baton order -C ПАПКА 'по будням в 9 проверяй сборку'     поручение словами владельца
  baton chart -C ПАПКА --chart JSON                       опубликовать диаграмму
  baton result НОМЕР                  итог; ещё undo, accept, exclude, settings, link, source, open, off
  baton pair ПОРТ                     одноразовая ссылка на страницу для другой машины через SSH-туннель, живёт 2 мин

  baton run "задача" [-C папка] [--agent X] [--team T] [--check CMD] [--worktree] [-d]
  baton take [claude|codex|opencode] [--session ID] [-C папка] ["что дальше"]
  baton tasks | show ID | log ID [-f]
  baton say ID "текст" | stop ID | resume ID | switch ID [агент]

  baton connect ССЫЛКА [--chain best] [--model M]   сам найдёт API и модели, ключ из stdin
                [--free] [--tpm N] [--trains]       только бесплатные; токенов в минуту; учится на запросах
  baton provider add ID [--url U] [--type openai|anthropic]   ключ из stdin или скрытый ввод
  baton provider list | test ID | rm ID
  baton chain [ИМЯ [провайдер/модель ...]]
  baton agent add ID --type claude|codex|opencode|command [--model M] [--account A] [-- аргументы]
  baton agent list | test ID | rm ID
  baton team [ИМЯ [агент ...]]
  baton project ПАПКА [--allow a,b] [--team T] [--check CMD] [--takeover on|off]

  baton import opencode
  baton setup agents [--remove]       научить Claude Code, Codex и opencode отдавать работу команде
  baton setup opencode | codex | claude [--remove] [--takeover]
  baton claude [аргументы claude]     Claude Code через шлюз baton
  baton heal [ключ]                   снять паузы
  baton doctor                        проверить всё`

const STATES: Record<TaskState, string> = {
  queued: 'в очереди', running: 'в работе', waiting: 'ждёт', done: 'готово', failed: 'не получилось', stopped: 'остановлена',
}
const FINAL: TaskState[] = ['done', 'failed', 'stopped']

const colored = process.stdout.isTTY && !process.env.NO_COLOR
const paint = (code: number) => (text: string) => colored ? `\x1b[${code}m${text}\x1b[0m` : text
const [bold, dim, red, green, yellow] = [1, 2, 31, 32, 33].map(paint)
const print = (line = '') => console.log(line)
// Agent output must not drive the terminal with escape sequences.
const plain = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
const oneLine = (text: string, length = 100) => plain(text).replace(/\s+/g, ' ').slice(0, length)
const time = (ms: number) => new Date(ms).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

const seg = encodeURIComponent
// The daemon is a lot of code, and most commands only talk to it.
const daemon = () => import('./server.ts')
const quote = (text: string) => text.replace(/^/gm, '> ')

// ---------- journal ----------

function printEntry(entry: JournalEntry): void {
  const who = dim(entry.agent)
  const text = plain(entry.text)
  if (entry.kind === 'text') print(`${who} ${text}`)
  else if (entry.kind === 'tool') print(`${who} ${dim('> ' + oneLine(text, 160))}`)
  else if (entry.kind === 'tool_end') return
  else if (entry.kind === 'user') print(bold(`вы: ${text}`))
  else print(yellow(`* ${text}`))
}

const OUTCOMES: Record<NonNullable<Leg['outcome']>, string> = {
  done: 'закончил', continue: 'сделал часть', blocked: 'нужен человек', failed: 'выбыл', stopped: 'остановлен',
}

// Hand-overs live in the legs, so they are woven into the journal by time.
function printJournal(journal: JournalEntry[], legs: Leg[]): void {
  const handovers = legs.flatMap((leg, i) => leg.endedAt && legs[i + 1] && legs[i + 1].agent !== leg.agent
    ? [{ at: leg.endedAt, leg: leg.id, agent: '', kind: 'note' as const, text: handover(leg, legs[i + 1].agent) }] : [])
  for (const entry of [...journal, ...handovers].sort((a, b) => a.at - b.at || a.leg - b.leg)) printEntry(entry)
}

const handover = (leg: Leg, next: string) => `${leg.agent} → ${next}: ${leg.failure ? reasonText(leg.failure) : OUTCOMES[leg.outcome!]}`

function taskLine(task: Task): string {
  const paintState = task.state === 'done' ? green : task.state === 'failed' ? red : task.state === 'running' ? bold : yellow
  const note = task.note ? dim(` (${oneLine(task.note, 80)})`) : ''
  return `${bold(task.id)}  ${paintState(STATES[task.state])}  ${task.agent ?? ''}  ${oneLine(task.title, 70)}${note}`
}

// A killed daemon breaks the stream with an error; for the reader that is just the end of it.
async function* chunks(response: Response): AsyncGenerator<Uint8Array> {
  try {
    yield* response.body!
  } catch {}
}

async function* sse(response: Response): AsyncGenerator<{ event: string, data: any }> {
  let buffer = ''
  const decoder = new TextDecoder()
  for await (const chunk of chunks(response)) {
    buffer += decoder.decode(chunk, { stream: true })
    const blocks = buffer.split('\n\n')
    buffer = blocks.pop()!
    for (const block of blocks) {
      const event = /^event: (.*)$/m.exec(block)?.[1]
      const data = /^data: (.*)$/m.exec(block)?.[1]
      if (event && data) yield { event, data: JSON.parse(data) }
    }
  }
}

async function follow(id: string): Promise<void> {
  const stop = new AbortController()
  const detach = () => {
    print(`\nЗадача продолжает работать. Вернуться: baton log ${id} -f. Остановить: baton stop ${id}`)
    process.exit(0)
  }
  process.once('SIGINT', detach)
  try {
    // Subscribe before reading the journal so that nothing falls between the two.
    const stream = await request('GET', `/api/events?task=${seg(id)}`, undefined, stop.signal)
    const { task, journal, legs } = await api<{ task: Task, journal: JournalEntry[], legs: Leg[] }>('GET', `tasks/${seg(id)}`)
    const key = (entry: JournalEntry) => `${entry.at}|${entry.leg}|${entry.kind}|${entry.text}`
    const seen = new Set(journal.map(key))
    printJournal(journal, legs)

    let shown = ''
    const finished = (current: Task) => {
      const line = taskLine(current)
      if (current.state !== 'running' && line !== shown) print(shown = line)
      if (current.state === 'failed') process.exitCode = 1
      return FINAL.includes(current.state)
    }
    if (finished(task)) return
    for await (const { event, data } of sse(stream)) {
      if (event === 'journal' && !seen.has(key(data))) printEntry(data)
      if (event === 'event' && data.kind === 'switch') print(yellow(`* ${plain(data.text)}`))
      if (event === 'task' && finished(data)) return
    }
    throw new ClientError(`Связь с демоном оборвалась. Вернуться: baton log ${id} -f`)
  } finally {
    stop.abort()
    process.off('SIGINT', detach)
  }
}

// ---------- commands ----------

async function status(): Promise<void> {
  const state = await api('GET', 'state')
  for (const warning of state.warnings) print(yellow(`! ${warning}`))
  print(bold('Задачи'))
  if (!state.tasks.length) print(dim('  пока нет'))
  for (const task of state.tasks.slice(0, 10)) print(`  ${taskLine(task)}`)
  print(bold('Агенты'))
  if (!state.agents.length) print(dim('  не добавлены: baton agent add claude --type claude'))
  for (const agent of state.agents) print(`  ${agent.id}  ${stateText(agent)}${windowsText(agent.windows)}`)
  print(bold('Цепочки'))
  if (!state.chains.length) print(dim('  не заданы: baton chain best провайдер/модель'))
  for (const chain of state.chains) {
    print(`  ${chain.id}${chain.default ? dim(' (по умолчанию)') : ''}: ${chain.now ?? red('сейчас нет доступных моделей')}`)
    for (const model of chain.models) if (model.state !== 'ok') print(`    ${model.id}  ${stateText(model)}`)
  }
  if (state.usage.length) {
    print(bold('Расход за сегодня'))
    for (const row of state.usage) {
      print(`  ${row.provider}/${row.model}: запросов ${row.requests}, ошибок ${row.errors}, токенов ${row.input}+${row.output}${row.cost ? `, $${row.cost.toFixed(2)}` : ''}`)
    }
  }
}

function stateText(item: { state: string, why?: string, kind?: string, until?: number }): string {
  if (item.state === 'ok') return green('свободен')
  if (item.state === 'busy') return bold('работает')
  if (item.state === 'off') return dim('выключен')
  return red(`пауза${item.until ? ` до ${time(item.until)}` : ''}: ${oneLine(item.why || item.kind || '', 80)}`)
}

function windowsText(windows: { name: string, used?: number, resetAt?: number }[]): string {
  return windows.filter(window => window.used !== undefined)
    .map(window => dim(`  ${window.name} ${Math.round(window.used! * 100)}%`)).join('')
}

const directory = (dir: string | undefined) => {
  const full = resolve(expandHome(dir ?? '.'))
  if (!statSync(full, { throwIfNoEntry: false })?.isDirectory()) throw new ClientError(`Нет папки ${full}`)
  return full
}

// A step that waits for a new task in its own folder would wait for itself.
const notInStep = () => {
  if (process.env.BATON_TASK) throw new ClientError('Вы сами выполняете шаг baton. Сделайте его в этой папке, новые задачи отсюда ставить нельзя')
}

// The service that runs this very step: stopping it or putting another version in its place would cut the step off.
const notService = () => {
  if (process.env.BATON_TASK && launchd.label() === 'com.baton.daemon') throw new ClientError('Вы сами выполняете шаг baton. Службу, которая его ведёт, отсюда трогать нельзя')
}

const need = (value: string | undefined, usage: string): string => {
  if (!value) throw new ClientError(`Нужно: baton ${usage}`)
  return value
}

async function latest(source: string | undefined, dir: string, id?: string): Promise<Session | undefined> {
  const { latestSession } = await import('./agents/sessions.ts')
  const sources = source ? [source] : ['claude', 'codex', 'opencode']
  const found: Session[] = []
  for (const name of sources) {
    const session = await latestSession(name as 'claude' | 'codex' | 'opencode', dir, id)
    if (session) found.push(session)
  }
  return found.sort((a, b) => (b.entries.at(-1)?.at ?? 0) - (a.entries.at(-1)?.at ?? 0))[0]
}

async function takeHook(): Promise<void> {
  const input = await readStream(process.stdin)
  const { latestSession } = await import('./agents/sessions.ts')
  let found: Session | undefined
  try {
    const { cwd, session_id } = JSON.parse(input)
    found = await latestSession('claude', cwd, session_id)
  } catch {}
  const task = await takeoverFromHook(input, {
    config: getConfig(),
    tasks: () => api<Task[]>('GET', 'tasks?limit=200'),
    session: () => found,
    submit: body => api<Task>('POST', 'tasks', body),
  })
  if (task) print(`baton продолжает работу: задача ${task.id}`)
}

async function readKey(id: string): Promise<string> {
  if (!process.stdin.isTTY) return (await readStream(process.stdin)).trim()
  process.stdout.write(`Ключ для ${id} (не показывается): `)
  const input = createInterface({ input: process.stdin, terminal: true })
  const answer = await new Promise<string>(done => input.once('line', done))
  input.close()
  print()
  return answer.trim()
}

async function provider([action, id]: string[], flags: Flags): Promise<void> {
  if (action === 'list' || !action) {
    const list = await api<any[]>('GET', 'providers')
    if (!list.length) print('Провайдеров нет: baton provider add ID')
    for (const item of list) {
      print(`${bold(item.id)}  ${item.type}  ${item.baseUrl}  моделей: ${item.models.length}${item.enabled ? '' : dim('  выключен')}`)
      for (const row of item.health) if (row.state === 'down') print(`  ${row.key}: ${red(oneLine(row.message ?? row.kind, 80))}`)
    }
    return
  }
  need(id, `provider ${action} ID`)
  if (action === 'add') {
    // The daemon is checked first, so that a key is not typed in vain.
    const known = (await api<any[]>('GET', 'providers')).find(item => item.id === id)
    const preset = Object.hasOwn(PRESETS, id) ? PRESETS[id] : undefined
    if (!preset && !known && !flags.url) throw new ClientError(`Для ${id} нужен адрес: baton provider add ${id} --url https://…/v1`)
    const key = preset?.keyless ? '' : await readKey(id)
    const added = await api('POST', 'providers', { id, type: flags.type, baseUrl: flags.url, key })
    print(green(`Провайдер ${added.id} добавлен, моделей: ${added.models.length}`))
    for (const model of added.models.slice(0, 20)) print(`  ${added.id}/${model}`)
    if (added.models.length > 20) print(dim(`  и ещё ${added.models.length - 20}`))
    print(`Добавьте в цепочку: baton chain best ${added.id}/${added.models[0]}`)
  } else if (action === 'rm') {
    await api('DELETE', `providers/${seg(id)}`)
    print(`Провайдер ${id} удалён`)
  } else if (action === 'test') {
    if (!await testProvider(id)) process.exitCode = 1
  } else throw new ClientError('Нужно: baton provider add|list|test|rm')
}

async function connect([url]: string[], flags: Flags): Promise<void> {
  need(url, 'connect ССЫЛКА')
  await api('GET', 'providers') // the daemon is checked first, so that a key is not typed in vain
  const key = await readKey(url)
  const result = await api('POST', 'connect', { url, key, type: flags.type, chain: flags.chain, models: flags.model?.split(',').map(name => name.trim()),
    free: flags.free, trains: flags.trains, tokensPerMinute: flags.tpm === undefined ? undefined : Number(flags.tpm) })
  print((result.status === 'ok' || result.tests ? green : red)(result.message))
  if (result.baseUrl) print(dim(`  ${result.type}  ${result.baseUrl}`))
  for (const test of result.tests ?? []) print(`  ${test.ok ? green('ok') : red('ошибка')}  ${result.id}/${test.model}  ${test.ms} мс${test.ok ? '' : `  ${oneLine(test.error.message)}`}`)
  if (!result.tests) {
    if (result.status === 'no_prices') print(dim(`  baton connect ${url} --free --model ИМЯ,ИМЯ --tpm ЧИСЛО`))
    for (const address of result.tried) print(dim(`  проверен ${address}`))
    process.exitCode = 1
  }
}

async function testProvider(id: string, one?: true): Promise<boolean> {
  const { results, skipped } = await api('POST', `providers/${seg(id)}/test`, { one })
  for (const result of results) {
    print(`  ${result.ok ? green('ok') : red('ошибка')}  ${id}/${result.model}  ${result.ms} мс${result.ok ? '' : `  ${oneLine(result.error.message)}`}`)
  }
  if (skipped) print(dim(`  не проверено моделей: ${skipped}`))
  return results.every((result: any) => result.ok)
}

async function testAgent(id: string, agent: AgentConfig): Promise<boolean> {
  const { drivers } = await import('./agents/index.ts')
  const dir = mkdtempSync(join(tmpdir(), 'baton-test-'))
  const started = Date.now()
  let failure: Failure | undefined = { kind: 'unknown', message: 'агент не сообщил о завершении', scope: 'model' }
  try {
    const run = drivers[agent.type].run(id, agent, { dir, prompt: 'Ответь одним словом: ok', env: { BATON_TASK: '' }, signal: AbortSignal.timeout(120_000) })
    for await (const event of run) if (event.type === 'end') failure = event.failure
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  print(`  ${failure ? red('ошибка') : green('ok')}  ${id}  ${Date.now() - started} мс${failure ? `  ${oneLine(redact(failure.message))}` : ''}`)
  // The daemon learns what the check has shown: a working agent has its pause lifted, the other one is not given work.
  await (failure ? api('POST', `agents/${seg(id)}/failed`, { failure }) : api('POST', 'heal', { key: `agent:${id}` })).catch(error => {
    if (error.message !== NOT_RUNNING) print(yellow(failure ? `! ${id} не отмечен: ${error.message}` : `! Пауза ${id} не снята: ${error.message}`))
  })
  return !failure
}

async function agent([action, id]: string[], flags: Flags, extra: string[]): Promise<void> {
  if (action === 'list' || !action) {
    const { agents } = await api('GET', 'state')
    if (!agents.length) print('Агентов нет: baton agent add ID --type claude')
    for (const item of agents) print(`${bold(item.id)}  ${item.type}${item.model ? `  ${item.model}` : ''}  ${stateText(item)}`)
    return
  }
  need(id, `agent ${action} ID`)
  if (action === 'add') {
    const type = need(flags.type, 'agent add ID --type claude|codex|opencode|command')
    // For a command agent everything after "--" is the command itself.
    const rest = type === 'command' ? { command: extra.length ? extra : undefined } : { args: extra.length ? extra : undefined }
    await api('POST', 'agents', { id, type, model: flags.model, account: flags.account, ...rest })
    print(green(`Агент ${id} добавлен в команду по умолчанию`))
  } else if (action === 'rm') {
    await api('DELETE', `agents/${seg(id)}`)
    print(`Агент ${id} удалён`)
  } else if (action === 'test') {
    const config = getConfig().agents[id]
    if (!config) throw new ClientError(`Нет агента ${id}`)
    if (!await testAgent(id, config)) process.exitCode = 1
  } else throw new ClientError('Нужно: baton agent add|list|test|rm')
}

async function group(kind: 'chain' | 'team', [name, ...items]: string[]): Promise<void> {
  if (items.length) {
    await api('PUT', `${kind}s/${seg(name)}`, kind === 'chain' ? { items } : { agents: items })
    print(green(`${name}: ${items.join(', ')}`))
    return
  }
  const all: Record<string, string[]> = getConfig()[`${kind}s`]
  const names = name ? [name] : Object.keys(all)
  if (!names.length) print('Пока пусто')
  for (const key of names) print(`${bold(key)}: ${all[key]?.join(', ') ?? 'нет такой'}`)
}

function project(dir: string, flags: Flags): void {
  const full = directory(dir)
  if (flags.takeover !== undefined && !['on', 'off'].includes(flags.takeover)) throw new ClientError('--takeover: on или off')
  if (flags.team && !getConfig().teams[flags.team]) throw new ClientError(`Нет команды ${flags.team}`)
  const patch = {
    ...(flags.allow !== undefined && { allow: flags.allow.split(',').map(name => name.trim()).filter(Boolean) }),
    ...(flags.team && { team: flags.team }),
    ...(flags.check !== undefined && { check: flags.check || undefined }),
    ...(flags.takeover && { autoTakeover: flags.takeover === 'on' }),
  }
  if (Object.keys(patch).length) {
    updateConfig(raw => {
      const projects = raw.projects ??= {}
      const key = Object.keys(projects).find(key => resolve(expandHome(key)) === full) ?? full
      projects[key] = { ...projects[key], ...patch }
    })
  }
  const { path, ...settings } = projectFor(getConfig(), full)
  print(path ? `${path}: ${JSON.stringify(settings)}` : `${full}: настроек нет`)
}

async function setup(target: string | undefined, flags: Flags): Promise<void> {
  if (target === 'agents') return agentsSetup(!!flags.remove)
  const config = getConfig()
  const options = { config, port: config.port, tokenFile: paths().token, remove: flags.remove }
  ;(await daemon()).ensureToken()
  let file: string
  let backup: string | undefined
  if (target === 'opencode') {
    file = opencodeConfigPath()
    backup = setupOpencode(file, options).backup
  } else if (target === 'codex') {
    file = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'baton.config.toml')
    backup = setupCodex(file, options).backup
  } else if (target === 'claude') {
    if (!flags.takeover && !flags.remove) {
      print('Глобально ничего не меняю. Запуск Claude Code через baton: baton claude')
      print('Подхват сессии при исчерпанном лимите: baton setup claude --takeover')
      return
    }
    file = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json')
    const launcher = join(import.meta.dirname, '../bin/baton')
    backup = setupClaudeTakeover(file, { launcher, remove: flags.remove }).backup
    if (!flags.remove) print('Подхват работает только в проектах с разрешением: baton project ПАПКА --takeover on')
  } else throw new ClientError('Нужно: baton setup agents|opencode|codex|claude')
  print(green(flags.remove ? `Подключение убрано: ${file}` : `Готово: ${file}`))
  if (backup) print(`Копия прежнего файла: ${backup}`)
  if (target === 'codex' && !flags.remove) print('Запуск: codex -p baton')
}

function agentsSetup(remove: boolean): void {
  const { done, problems, clients } = setupAgents({ remove })
  if (!done.length && !problems.length) return print(remove ? 'Убирать нечего' : 'Всё уже подключено')
  for (const { file, backup } of done) print(`${green('ok')}  ${file}${backup ? dim(`  прежний: ${backup}`) : ''}`)
  for (const problem of problems) print(red(`нет  ${problem}`))
  if (problems.length) process.exitCode = 1
  if (remove) return
  print('Перезапустите открытых агентов. Дальше им можно просто писать: «запусти батон на этом проекте»')
  if (clients.includes('codex')) print(yellow('! Codex попросит один раз одобрить хуки: в терминале команда /hooks, в приложении Settings, раздел Hooks. До этого он не удержан от правок'))
}

async function importCommand(source: string | undefined): Promise<void> {
  if (source !== 'opencode') throw new ClientError('Нужно: baton import opencode')
  const result = await importOpencode()
  for (const item of result.providers) print(`${green(item.id)}: моделей ${item.models}${item.hasKey ? '' : ', без ключа'}`)
  for (const item of result.skipped) print(dim(`${item.id}: пропущен, ${item.reason}`))
  for (const warning of result.warnings) print(yellow(`! ${warning}`))
  if (result.chain) print(`Создана цепочка ${getConfig().defaultChain}, порядок поправьте командой baton chain`)
}

// The page link from `POST ui` is one-time and lives two minutes: for another machine only the port changes, to the local end of an SSH tunnel.
async function pair(args: string[]): Promise<void> {
  notInStep()
  const given = need(args.length === 1 ? args[0] : undefined, 'pair ПОРТ')
  if (!/^\d+$/.test(given) || +given < 1024 || +given > 65535) throw new ClientError('Нужен целый порт от 1024 до 65535: baton pair ПОРТ')
  const { url } = await api<{ url?: string }>('POST', 'ui', {})
  let page: URL
  try {
    page = new URL(url!)
    page.port = String(+given)
  } catch {
    // The link carries its one-time code, so it must not end up in the error text.
    throw new ClientError('Демон вернул ссылку, которую не понять')
  }
  print(page.href)
}

async function waitHealthy(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    try {
      await request('GET', '/healthz')
      return
    } catch {
      await new Promise(done => setTimeout(done, 100))
    }
  }
  throw new ClientError(`Служба не отвечает, смотрите журнал: ${paths().log}`)
}

async function doctor(): Promise<void> {
  let good = true
  const check = (ok: boolean, text: string) => {
    good &&= ok
    print(`${ok ? green('ok') : red('нет')}  ${text}`)
  }
  check(Number(process.versions.node.split('.')[0]) >= 24, `Node ${process.versions.node} (нужен 24+)`)
  const broken = configError()
  check(!broken, broken ?? `конфиг ${paths().config}`)
  // Asked with the token: with a broken config the port may belong to another baton.
  const problem = await request('GET', '/api/providers').then(() => undefined, error => (error as Error).message)
  const running = problem === undefined
  check(running, running ? `демон на порту ${getConfig().port}` : problem === broken ? `нет связи с демоном на порту ${getConfig().port}` : problem)

  const config = getConfig()
  print(bold('Агенты'))
  for (const [id, settings] of Object.entries(config.agents)) {
    if (settings.enabled !== false) good = await testAgent(id, settings) && good
  }
  if (running) {
    print(bold('Провайдеры (по одной модели)'))
    for (const [id, settings] of Object.entries(config.providers)) {
      if (settings.enabled !== false) good = await testProvider(id, true) && good
    }
  }
  if (!good) process.exitCode = 1
}

const OPTIONS = {
  dir: { type: 'string', short: 'C' }, agent: { type: 'string' }, team: { type: 'string' }, check: { type: 'string' },
  worktree: { type: 'boolean' }, detach: { type: 'boolean', short: 'd' }, follow: { type: 'boolean', short: 'f' },
  session: { type: 'string' }, hook: { type: 'boolean' }, url: { type: 'string' }, type: { type: 'string' },
  model: { type: 'string' }, chain: { type: 'string' }, account: { type: 'string' }, allow: { type: 'string' }, takeover: { type: 'string' },
  free: { type: 'boolean' }, tpm: { type: 'string' }, trains: { type: 'boolean' },
  remove: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
} as const

// The same words as the tools of the MCP server; status, say and stop have commands of their own.
const TOOL = /^(?:models|start|submit|goal|result|undo|accept|exclude|settings|registry|context|connect_provider|link|source|order|chart|mission|canvas|open|off)$/

type Flags = { [K in keyof typeof OPTIONS]?: (typeof OPTIONS)[K]['type'] extends 'string' ? string : boolean }

async function main(argv: string[]): Promise<void> {
  if (argv[0] === 'claude') {
    const config = getConfig()
    await request('GET', '/healthz')
    const child = spawn('claude', argv.slice(1), { stdio: 'inherit', env: claudeEnv(config, config.port, (await daemon()).ensureToken(), process.cwd()) })
    // The terminal sends Ctrl-C to claude as well; it decides when to exit.
    process.on('SIGINT', () => {})
    process.exitCode = await new Promise<number>((done, fail) => child.once('error', fail).once('exit', code => done(code ?? 1)))
    return
  }

  if (TOOL.test(argv[0]) && !argv.some(arg => arg === '--help' || arg === '-h')) return (await import('./tools.ts')).runTool(argv[0], argv.slice(1))

  const split = argv.indexOf('--')
  const extra = split < 0 ? [] : argv.slice(split + 1)
  // "setup claude --takeover" is a switch, while "project --takeover on|off" takes a value.
  const args = (split < 0 ? argv : argv.slice(0, split)).map(arg => argv[0] === 'setup' && arg === '--takeover' ? '--takeover=on' : arg)
  let parsed
  try {
    parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true })
  } catch (error) {
    throw new ClientError(`Непонятные параметры: ${(error as Error).message}. Справка: baton --help`)
  }
  const flags: Flags = parsed.values
  const [command = 'status', ...rest] = parsed.positionals
  const [first, second] = rest
  if (flags.help || command === 'help') return print(HELP)

  switch (command) {
    case 'status': return status()
    case 'serve': {
      ;(await import('./trust.ts')).trustSystem()
      const server = await (await daemon()).start()
      console.log(`baton listening on 127.0.0.1:${server.port}`)
      const shutdown = () => void server.close().then(() => process.exit(0))
      process.once('SIGINT', shutdown).once('SIGTERM', shutdown)
      return
    }
    case 'install':
    case 'update':
    case 'uninstall':
      notInStep()
      return (await import('./setup/install.ts'))[command]()
    case 'up':
    case 'restart':
      notService()
      await (command === 'up' ? launchd.up() : launchd.restart())
      await waitHealthy()
      return print(green(`baton работает на 127.0.0.1:${getConfig().port}`))
    case 'down':
      notService()
      return print(await launchd.down() ? 'baton остановлен (после входа в систему запустится снова)' : 'Служба не была запущена')
    case 'logs':
      spawn('tail', ['-n', '100', '-f', paths().log], { stdio: 'inherit' })
      return
    case 'run': {
      notInStep()
      const prompt = need(rest.join(' '), 'run "задача"')
      const task = await api<Task>('POST', 'tasks', {
        dir: directory(flags.dir), prompt, team: flags.team, first: flags.agent, check: flags.check, worktree: flags.worktree,
      })
      print(`Задача ${bold(task.id)} принята`)
      if (flags.detach) return print(`Следить: baton log ${task.id} -f`)
      return follow(task.id)
    }
    case 'take': {
      if (flags.hook) return takeHook()
      notInStep()
      const source = ['claude', 'codex', 'opencode'].includes(first) ? first : undefined
      const next = rest.slice(source ? 1 : 0).join(' ')
      const dir = directory(flags.dir)
      await request('GET', '/healthz')
      const session = await latest(source, dir, flags.session)
      if (!session) throw new ClientError(`Не нашёл сессию ${source ?? ''} в ${dir}`)
      // The old request may say "stop here", so with a new one it is only context.
      const prompt = next ? `${next}\n\nЭто новая просьба владельца, она главнее всего, что было раньше. Прошлая просьба, для понимания:\n${quote(session.prompt)}` : session.prompt
      const task = await api<Task>('POST', 'tasks', { dir, prompt, seed: session.entries, team: flags.team, first: flags.agent })
      print(`Задача ${bold(task.id)} продолжает сессию ${session.id}`)
      if (flags.detach) return
      return follow(task.id)
    }
    case 'tasks': {
      const tasks = await api<Task[]>('GET', 'tasks')
      if (!tasks.length) return print('Задач нет')
      for (const task of tasks) print(`${dim(time(task.createdAt))}  ${taskLine(task)}`)
      return
    }
    case 'show': {
      const { task, legs } = await api<{ task: Task, legs: Leg[] }>('GET', `tasks/${seg(need(first, 'show ID'))}`)
      print(taskLine(task))
      print(`папка: ${task.dir}`)
      print(plain(task.prompt))
      for (const leg of legs) {
        const why = leg.failure ? `  ${oneLine(leg.failure.message)}` : ''
        print(`  ${time(leg.startedAt)}  ${leg.agent}  ${leg.outcome ? OUTCOMES[leg.outcome] : 'идёт'}${why}`)
      }
      return
    }
    case 'log': {
      const id = need(first, 'log ID [-f]')
      if (flags.follow) return follow(id)
      const { journal, legs } = await api<{ journal: JournalEntry[], legs: Leg[] }>('GET', `tasks/${seg(id)}`)
      printJournal(journal, legs)
      return
    }
    case 'say':
    case 'stop':
    case 'resume':
    case 'switch': {
      const id = need(first, `${command} ID`)
      const body = command === 'say' ? { text: need(rest.slice(1).join(' '), 'say ID "текст"') } : command === 'switch' ? { agent: second } : {}
      const { task } = await api<{ task: Task }>('POST', `tasks/${seg(id)}/${command}`, body)
      return print(taskLine(task))
    }
    case 'mcp': return (await import('./mcp.ts')).serveMcp()
    case 'guard': return (await import('./guard.ts')).runGuard()
    case 'connect': return connect(rest, flags)
    case 'pair': return pair(rest)
    case 'provider': return provider(rest, flags)
    case 'agent': return agent(rest, flags, extra)
    case 'chain':
    case 'team': return group(command, rest)
    case 'project': return project(need(first, 'project ПАПКА'), flags)
    case 'import': return importCommand(first)
    case 'setup': return setup(first, flags)
    case 'heal':
      await api('POST', 'heal', { key: first })
      return print(first ? `Пауза снята: ${first}` : 'Все паузы сняты')
    case 'doctor': return doctor()
    default: throw new ClientError(`Нет команды ${command}. Справка: baton --help`)
  }
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(red(redact((error as Error).message)))
  process.exitCode = 1
}
