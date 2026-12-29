import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { drivers } from '../agents/index.ts'
import { childEnv } from '../agents/process.ts'
import { api, ClientError, NOT_RUNNING } from '../client.ts'
import { configError, getConfig, updateConfig } from '../config.ts'
import { COPIED, signCommand } from '../handoff.ts'
import { paths } from '../paths.ts'
import { factsOf, throughOf } from '../through.ts'
import type { Task, ThroughItem } from '../types.ts'
import { setupAgents } from './agents.ts'
import { setupClaudeTakeover } from './claude.ts'
import { setupCodex } from './codex.ts'
import { readText } from './files.ts'
import { importOpencode, opencodeConfigPath } from './import.ts'
import * as launchd from './launchd.ts'
import { setupOpencode } from './opencode.ts'

// Installs baton from a clone that an agent has just made. The clone may lie anywhere and disappear,
// so the service runs from a copy of its own, and there is one such copy on a Mac.

// The name as it is on the disk: the same letter may be written in two ways.
const real = realpathSync.native
const HERE = real(join(import.meta.dirname, '../..'))
const appDir = () => join(paths().data, 'app')
const linkPath = () => join(homedir(), '.local/bin/baton')
const cliIn = (root: string) => join(root, 'src/cli.ts')
const quote = (path: string) => /^[\w./~-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`
const say = (line: string) => console.log(line)

/** The copy that this Mac already uses: the service knows it best, then the command. */
export function installed(): string | undefined {
  const service = /<string>([^<]*)\/src\/cli\.ts<\/string>/.exec(readText(launchd.plistPath()) ?? '')?.[1]
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  const command = existsSync(linkPath()) ? join(real(linkPath()), '../..') : undefined
  const root = [service, command, appDir()].find(root => root && existsSync(cliIn(root)))
  return root && real(root)
}

// ---------- git ----------

function git(root: string, ...args: string[]): { ok: boolean, out: string, error: string } {
  const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...env } = process.env
  // Nobody is there to type a password, so git has to fail instead of waiting for one.
  const { status, stdout, stderr, error } = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8', timeout: 180_000, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes', LC_ALL: 'C' },
  })
  return { ok: status === 0, out: (stdout ?? '').trim(), error: error?.message ?? stderr.trim() }
}

const hasGh = () => spawnSync('gh', ['--version'], { stdio: 'ignore' }).status === 0

function fetchNew(root: string): void {
  const from = git(root, 'remote', 'get-url', 'origin').out
  const github = /github\.com[/:]/.test(from)
  const gh = github && hasGh()
  // A private fork may need the GitHub CLI credentials.
  const login = gh ? ['-c', 'credential.https://github.com.helper=', '-c', 'credential.https://github.com.helper=!gh auth git-credential'] : []
  const { ok, error } = git(root, ...login, 'fetch', '--quiet', 'origin')
  if (ok) return
  if (/could not resolve host|could not connect|failed to connect|timed out|network is/i.test(error)) throw new ClientError(`Нет связи с ${from}. Повторите позже`)
  if (/not found|authentication|permission denied|could not read username|access denied|\b40[13]\b/i.test(error)) {
    throw new ClientError(`Нет доступа к ${from}. Он закрытый. ${!github ? 'Попросите владельца открыть доступ'
      : gh ? 'Попросите владельца войти командой gh auth login под учётной записью, которой он открыт' : 'Попросите владельца поставить gh (brew install gh) и войти: gh auth login'}`)
  }
  throw new ClientError(`Не скачать обновление из ${from}: ${error.split('\n').at(-1)}`)
}

function copyTo(target: string): void {
  if (existsSync(target)) throw new ClientError(`Папка ${target} занята, но baton в ней не работает. Переименуйте её и повторите`)
  const top = git(HERE, 'rev-parse', '--show-prefix')
  if (!top.ok || top.out) throw new ClientError('Это не копия репозитория, а просто файлы: обновлять их будет неоткуда. Скачайте baton через gh repo clone или git clone и повторите')
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  // An interrupted copy must not look like an installed baton.
  const temp = `${target}.${process.pid}.tmp`
  try {
    const { ok, error } = git(HERE, 'clone', '--quiet', HERE, temp)
    if (!ok) throw new ClientError(`Не скопировать baton в ${target}: ${error}`)
    const from = git(HERE, 'remote', 'get-url', 'origin').out
    // The address may carry somebody's token, and it must not stay on the disk.
    if (from) git(temp, 'remote', 'set-url', 'origin', from.replace(/^(https?:\/\/)[^/@]*@/, '$1'))
    renameSync(temp, target)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

// ---------- update ----------

async function atWork(): Promise<Task[]> {
  try {
    return await api<Task[]>('GET', 'tasks?state=running')
  } catch (error) {
    const { message, status } = error as ClientError
    if (message === NOT_RUNNING || status === 401) return [] // our service is not there at all
    throw error
  }
}

async function idle(what: string): Promise<void> {
  const [task] = await atWork()
  if (task) throw new ClientError(`Сейчас команда работает: «${task.title}». ${what}, когда она закончит`)
}

const run = (root: string, args: string[], quiet = false) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliIn(root), ...args], { encoding: 'utf8', stdio: quiet ? 'pipe' : 'inherit' })

/** Only forward and only over a clean copy. Returns false when there is nothing new. */
async function pull(root: string): Promise<boolean> {
  if (git(root, 'status', '--porcelain').out) throw new ClientError(`В ${root} есть незакоммиченные правки. Обновление их не трогает и ждёт, пока их сохранят`)
  if (!git(root, 'rev-parse', '--verify', '@{upstream}').ok) throw new ClientError(`Копия ${root} не связана с репозиторием, обновлять её неоткуда`)
  fetchNew(root)
  if (git(root, 'merge-base', '--is-ancestor', '@{upstream}', 'HEAD').ok) return false
  if (!git(root, 'merge-base', '--is-ancestor', 'HEAD', '@{upstream}').ok) throw new ClientError(`В ${root} есть свои коммиты, которых нет в репозитории. Обновление их не трогает`)
  await idle('Обновлю')
  const before = git(root, 'rev-parse', 'HEAD').out
  const { ok, error } = git(root, 'merge', '--quiet', '--ff-only', '@{upstream}')
  if (!ok) throw new ClientError(`Обновление не легло на ${root}: ${error}`)
  const broken = restart(root)
  if (broken === undefined) return true
  // The copy was clean, and --keep refuses to touch what somebody has edited since.
  const back = git(root, 'reset', '--quiet', '--keep', before)
  if (!back.ok) throw new ClientError(`Новая версия не запустилась, и вернуть прежнюю не вышло: ${back.error}. Причина: ${broken}`)
  const old = restart(root)
  throw new ClientError(`Новая версия не запустилась, ${old === undefined ? 'поэтому вернулась и работает прежняя' : `и прежняя тоже: ${old}`}. Причина: ${broken}`)
}

/** Why the service has not started. */
function restart(root: string): string | undefined {
  const { status, stdout, stderr } = run(root, ['restart'], true)
  return status === 0 ? undefined : (stderr || stdout).trim() || 'неизвестна'
}

export async function update(): Promise<void> {
  const root = installed()
  if (!root) throw new ClientError(`baton ещё не установлен. Установка: ${quote(join(HERE, 'bin/baton'))} install`)
  if (!await pull(root)) {
    if (await api('GET', 'providers').then(() => true, () => false)) return say(`Стоит последняя версия: ${root}`)
    const broken = restart(root)
    if (broken !== undefined) throw new ClientError(`Стоит последняя версия, но служба не запускается: ${broken}`)
    return say(`Стоит последняя версия: ${root}. Служба не отвечала, теперь работает`)
  }
  say('baton обновлён.')
  // The new version knows better what else it needs.
  process.exitCode = run(root, ['install']).status ?? 1
}

// ---------- install ----------

export async function install(): Promise<void> {
  if (process.platform !== 'darwin') throw new ClientError('baton работает только на Mac: его служба живёт в launchd')
  const root = installed()
  if (root === HERE) return finish()
  if (root) {
    say(`baton на этом Маке уже есть: ${root}. Второй не ставлю.`)
    try {
      say(await pull(root) ? 'Он обновлён.' : 'Версия последняя.')
    } catch (error) {
      say(`Обновить не вышло. ${(error as Error).message}.`)
    }
  } else copyTo(appDir())
  const target = root ?? appDir()
  // A version that is older than this command, with the owner's edits on top.
  if (!existsSync(join(target, 'src/setup/install.ts'))) {
    const { status, stdout, stderr } = run(target, ['up'], true)
    return say(status === 0 ? 'Служба работает, настраивать больше нечего. Работай инструментами baton_….' : `Служба не запустилась: ${(stderr || stdout).trim()}`)
  }
  process.exitCode = run(target, ['install']).status ?? 1
  say(`Папка ${HERE} больше не нужна, если ты скачал её только для установки.`)
}

const TITLES = { claude: 'Claude Code', codex: 'Codex', opencode: 'opencode' }

const answers = (command: string, ...args: string[]) =>
  spawnSync(command, args, { encoding: 'utf8', timeout: 20_000, env: childEnv({ type: 'command' }, { dir: homedir() }) })

// Whoever is signed in may work at once. A list of models proves nothing, so the programs themselves are asked.
function workers(): Record<string, object> {
  const { chains, defaultChain } = getConfig()
  let claude = false
  try {
    claude = JSON.parse(answers('claude', 'auth', 'status').stdout).loggedIn === true
  } catch {}
  return {
    ...(claude && { claude: { type: 'claude', name: TITLES.claude } }),
    ...(answers('codex', 'login', 'status').status === 0 && { codex: { type: 'codex', name: TITLES.codex } }),
    ...(chains[defaultChain]?.length && answers('opencode', '--version').status === 0 && { pool: { type: 'opencode', name: 'opencode, модели по ключам', model: `baton/${defaultChain}` } }),
  }
}

// The settings of a baton that already works are the owner's, so only an empty one is filled.
async function fill(): Promise<string[]> {
  const notes: string[] = []
  if (!Object.keys(getConfig().providers).length && existsSync(opencodeConfigPath())) {
    const { providers, skipped } = await importOpencode()
    if (providers.length) notes.push(`Сервисы с моделями взяты из opencode: ${providers.map(({ id }) => id).join(', ')}`)
    if (skipped.length) notes.push(`Не взяты из opencode: ${skipped.map(({ id, reason }) => `${id} (${reason})`).join('; ')}`)
  }
  if (Object.keys(getConfig().agents).length) return notes
  const found = workers()
  if (found.pool) setupOpencode(opencodeConfigPath(), { config: getConfig(), port: getConfig().port, tokenFile: paths().token })
  updateConfig(raw => {
    raw.agents = found
    ;(raw.teams ??= {})[raw.defaultTeam ?? 'default'] ??= Object.keys(found)
  })
  return notes
}

// Whoever is switched on may still be signed out, and then he would only wait.
async function signedOut(): Promise<{ out: Set<string>, needs: string[] }> {
  const asked = await Promise.all(Object.entries(getConfig().agents).filter(([, agent]) => agent.enabled !== false).map(async ([id, agent]) => {
    const state = await drivers[agent.type].login?.(agent).catch(() => undefined)
    const need = state === 'missing' ? `программа ${agent.type} не установлена` : state === 'copied' ? COPIED
      : state === 'out' ? `нужен вход. Предложи и запусти сам в фоне ${signCommand(agent)}, владелец подтвердит в браузере` : undefined
    return { id, name: agent.name ?? id, need }
  }))
  const out = asked.filter(({ need }) => need)
  return { out: new Set(out.map(({ id }) => id)), needs: Object.entries(Object.groupBy(out, ({ need }) => need!)).map(([need, who]) => `${who!.map(({ name }) => name).join(', ')}: ${need}`) }
}

/** Subscriptions that opencode is signed in to and that nobody works through yet. */
const spare = async (): Promise<ThroughItem[]> =>
  factsOf(true).then(facts => throughOf(getConfig(), facts).items.filter(({ state, on }) => state === 'signed' && !on), () => [])

function link(): string | undefined {
  const file = linkPath()
  const launcher = join(HERE, 'bin/baton')
  if (existsSync(file)) return real(file) === launcher ? undefined : `${file} занят другой программой, поэтому зови baton полным путём: ${quote(launcher)}`
  if (lstatSync(file, { throwIfNoEntry: false })) rmSync(file) // it led to a baton that is gone
  mkdirSync(dirname(file), { recursive: true })
  symlinkSync(launcher, file)
}

async function finish(): Promise<void> {
  const broken = configError()
  if (broken) throw new ClientError(`В настройках baton ошибка, сначала исправьте её: ${broken}`)
  const taken = link()
  const problems = taken ? [taken] : []
  const notes = await fill().catch(error => [`Сервисы из opencode взять не вышло: ${error.message}`])
  await launchd.up()
  await alive()
  const { done, problems: failed, clients } = setupAgents()
  problems.push(...failed)

  const { agents, port } = getConfig()
  const connected = clients.filter(client => !failed.some(problem => problem.startsWith(`${client}:`)))
  const [{ out, needs: logins }, plans] = await Promise.all([signedOut(), spare()])
  const names = Object.entries(agents).filter(([id, agent]) => agent.enabled !== false && !out.has(id)).map(([id, agent]) => agent.name ?? id)
  const backups = done.flatMap(({ backup }) => backup ?? [])
  const known = !taken && (process.env.PATH ?? '').split(delimiter).includes(dirname(linkPath()))
  const command = known ? 'baton' : quote(taken ? join(HERE, 'bin/baton') : linkPath())

  const needs = [
    ...logins,
    ...(names.length || logins.length || plans.length ? [] : [`Некому работать. Пусть владелец войдёт в Claude Code (claude auth login) или Codex (codex login) либо даст ссылку и ключ сервиса с моделями: ${command} connect ССЫЛКА, ключ подай на вход. Потом повтори ${command} install`]),
    ...(done.length && connected.includes('codex') ? ['В Codex один раз одобрить хуки: команда /hooks в терминале или Settings, Hooks в приложении'] : []),
    ...(done.length ? ['Позже перезапустить открытых агентов, чтобы у них появились инструменты baton'] : []),
  ]
  const lines = [
    `ГОТОВО. baton стоит в ${HERE}, служба работает на 127.0.0.1:${port}.`,
    ...(connected.length ? [`Подключены: ${connected.map(client => TITLES[client]).join(', ')}.`] : []),
    names.length ? `Работать в командах могут: ${names.join(', ')}.` : 'Работать в командах пока некому.',
    ...(plans.length ? [`opencode вошёл ещё сюда: ${plans.map(({ name }) => name).join(', ')}. ${names.length ? 'Попросит владелец, подключи' : 'Подключи, и будет кому работать'}: ${plans.map(({ id }) => `${command} connect_provider --through ${id}`).join(' или ')}. Ответ назовёт модели, повтори с --model.`] : []),
    ...notes.map(note => `${note}.`),
    ...(backups.length ? ['Прежние настройки сохранены рядом:', ...backups.map(file => `  ${file}`)] : []),
    ...(problems.length ? ['Не вышло:', ...problems.map(problem => `  ${problem}`)] : []),
    '',
    'ДАЛЬШЕ, в этом же разговоре. Инструменты baton_… обычно видны только после перезапуска: ничего не жди, есть такие же команды. ПАПКА: полный путь проекта владельца, а не папка baton.',
    `1. Включить команду: ${command} start --project ПАПКА`,
    '   Если владелец кого-то исключил, добавь: --exclude "claude, codex"',
    `2. Отдать задачу, если он её назвал: ${command} submit --project ПАПКА --task 'просьба владельца целиком'`,
    `3. Узнать итог: ${command} result НОМЕР`,
    ...(needs.length ? ['', 'НУЖНО ОТ ВЛАДЕЛЬЦА:', ...needs.map(need => `- ${need}`)] : []),
    '',
    'СКАЖИ ВЛАДЕЛЬЦУ коротко: baton стоит, кто будет работать, что нужно от него. Дальше он пишет обычными словами: «запусти батон на этом проекте», «почини…», «что там с задачей», «покажи граф».',
  ]
  say(lines.join('\n'))
  if (failed.length && !connected.length) process.exitCode = 1
}

// Asked with the token: another program or another baton may hold the port.
async function alive(): Promise<void> {
  const { log, config } = paths()
  for (let i = 0; i < 100; i++) {
    try {
      await api('GET', 'providers')
      return
    } catch (error) {
      if ((error as ClientError).status) {
        await launchd.down() // it would only start and fail over and over
        throw new ClientError(`На порту ${getConfig().port} отвечает не этот baton. Впишите свободный порт в ${config}, например {"port": 4242}, и повторите`)
      }
      await new Promise(done => setTimeout(done, 100))
    }
  }
  throw new ClientError(`Служба baton не запустилась, причина в журнале: ${log}`)
}

// ---------- uninstall ----------

export async function uninstall(): Promise<void> {
  const root = installed()
  await idle('Удалить можно')
  // The programs of the owner come first: they must not point at what is gone.
  const { problems } = setupAgents({ remove: true })
  if (problems.length) throw new ClientError(`Не вышло отключить baton, поэтому он остался на месте. ${problems.join('. ')}`)
  const options = { config: getConfig(), port: getConfig().port, tokenFile: paths().token, remove: true }
  setupOpencode(opencodeConfigPath(), options)
  try {
    setupCodex(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'baton.config.toml'), options)
  } catch {} // the file is not ours
  const claude = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json')
  if (readText(claude)?.includes('take claude --hook')) setupClaudeTakeover(claude, { launcher: '', remove: true })
  await launchd.down()
  rmSync(launchd.plistPath(), { force: true })
  if (root && existsSync(linkPath()) && real(linkPath()) === join(root, 'bin/baton')) rmSync(linkPath())
  const ours = root !== undefined && root === (existsSync(appDir()) && real(appDir()))
  const edited = ours && git(root, 'status', '--porcelain').out !== ''
  const { config, data } = paths()
  if (ours && !edited) rmSync(root, { recursive: true, force: true })
  say('baton удалён: служба остановлена, агенты отключены.')
  if (root && (!ours || edited)) say(`Папка ${root} осталась${edited ? ', в ней есть незакоммиченные правки' : ': её ставили не этой командой'}.`)
  say(`Настройки, ключи и история сохранены: ${[...new Set([dirname(config), data])].join(' и ')}. Новая установка их подхватит. Насовсем их может удалить только владелец.`)
}
