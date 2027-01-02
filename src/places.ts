import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { projectFor } from './config.ts'
import { inGit } from './git.ts'
import { samePlace } from './guard.ts'
import { expandHome } from './paths.ts'
import { redact } from './secrets.ts'
import { foundChecks } from './settings.ts'
import type { Clone, Config, Place } from './types.ts'
import { accessOf } from './work.ts'

// Folders that the owner names on the page. The page is a browser tab, so nothing it says about the disk is taken on trust.

const run = promisify(execFile)
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/
const LONGEST = { path: 1000, name: 100, url: 500 }
const GIT_MS = 20_000
const DIALOG_MS = 10 * 60_000

const homeOf = (): string => realpathSync.native(homedir())
/** As people read it: ~/Desktop/shop. */
export const shortPath = (path: string): string => {
  const inside = relative(homeOf(), path)
  return !inside ? '~' : inside.startsWith('..') ? path : `~/${inside}`
}

/** The real path of a folder of the owner's own: inside his home, not hidden and not of the system. `around`: only something new goes into it, so the home itself will do. */
export function ownFolder(value: unknown, around = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > LONGEST.path || CONTROL.test(value)) throw new Error('Нужна папка на этом Маке')
  const path = expandHome(value)
  if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Такой папки нет')
  // Whatever links and dots the name has, only the place it leads to counts.
  const real = realpathSync.native(path)
  const inside = relative(homeOf(), real)
  if (!inside) {
    if (around) return real
    throw new Error('Это не папка проекта, а вся домашняя папка. Выберите папку проекта')
  }
  const parts = inside.split(sep)
  if (parts[0] === '..' || isAbsolute(inside)) throw new Error('Можно взять только папку внутри вашей домашней папки')
  if (parts[0] === 'Library' || parts.some(part => part.startsWith('.'))) throw new Error('Это скрытая или служебная папка, проекты в ней не ведут')
  return real
}

/** The name of a folder that is not there yet. */
function newName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name) throw new Error('Назовите папку')
  if (name.length > LONGEST.name || Buffer.byteLength(name) > 255) throw new Error('Слишком длинное имя папки')
  if (CONTROL.test(name) || /[/\\:]/.test(name)) throw new Error('В имени папки не может быть косых черт и двоеточий')
  if (/^[.-]/.test(name)) throw new Error('Имя папки не может начинаться с точки или дефиса')
  return name
}

// Made by us and by nobody else, so it may be taken away again.
function makeFolder(where: unknown, value: unknown): string {
  const path = join(ownFolder(where, true), newName(value))
  try {
    mkdirSync(path)
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    throw new Error(code === 'EEXIST' ? `Папка ${shortPath(path)} уже есть. Назовите иначе или выберите её как готовую` : `Не получилось создать папку ${shortPath(path)}: ${code}`)
  }
  return path
}

/** What is known of a folder before a crew is made for it. */
export function placeOf(config: Config, path: string): Place {
  const access = accessOf(config, path)
  const check = projectFor(config, path).check
  return {
    path, name: basename(path), where: shortPath(dirname(path)), git: inGit(path), checks: foundChecks(path), ...(check && { check }),
    crews: Object.values(config.crews).filter(crew => samePlace(crew.project, path)).map(({ name }) => name),
    ...(access?.closed && { closed: access.closed }), ...(access?.refused && { refused: true }),
  }
}

export async function newFolder(where: unknown, name: unknown): Promise<string> {
  const path = makeFolder(where, name)
  try {
    await run('git', ['init', '-q'], { cwd: path, timeout: GIT_MS })
    return path
  } catch (error) {
    rmSync(path, { recursive: true, force: true })
    throw new Error(`Не получилось завести git: ${redact((error as { stderr?: string }).stderr?.trim().split('\n')[0] || (error as Error).message)}`)
  }
}

// ---------- the programs of macOS ----------

const DIALOG = ['on run argv', 'tell me to activate', 'return POSIX path of (choose folder with prompt (item 1 of argv) default location (path to home folder))', 'end run'].flatMap(line => ['-e', line])

/** The own dialog of macOS. Undefined when the owner has closed it. */
export async function askFolder(prompt: string, signal: AbortSignal, program = '/usr/bin/osascript'): Promise<string | undefined> {
  try {
    const { stdout } = await run(program, [...DIALOG, prompt], { signal, timeout: DIALOG_MS })
    return stdout.replace(/\n$/, '') || undefined
  } catch (error) {
    const { stderr = '', killed, code, message } = error as { stderr?: string, killed?: boolean, code?: unknown, message: string }
    if (/-128/.test(stderr) || killed || signal.aborted) return undefined
    throw new Error(`Окно выбора папки не открылось: ${redact(stderr.trim().split('\n')[0] || (code === 'ENOENT' ? 'оно есть только на Маке' : message)).slice(0, 200)}`)
  }
}

/** Shows the folder in Finder. One with an ending in its name may be a program, so it is only pointed at and never opened. */
export async function showFolder(path: string, program = '/usr/bin/open'): Promise<void> {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Этой папки больше нет')
  await run(program, extname(path) ? ['-R', path] : ['-a', 'Finder', path], { timeout: GIT_MS })
}

/** Opens a page in the browser of the owner. */
export const openPage = async (url: string): Promise<void> => { await run('/usr/bin/open', [url], { timeout: GIT_MS }) }

// ---------- git clone ----------

export const CLONE_GB = { usual: 2, min: 1, max: 50 }
const STILL_MS = 3 * 60_000 // git has said nothing for so long, and nothing new lies on the disk
const LOOK_MS = 500
const KILL_MS = 2000
const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i
const STAGES: [RegExp, string][] = [[/^(?:remote: )?(?:Enumerating|Counting|Compressing)/, 'Сервис собирает файлы'], [/^Receiving/, 'Скачиваю'], [/^Resolving/, 'Собираю историю'], [/^(?:Updating|Checking|Filtering)/, 'Раскладываю файлы']]
const SIZES: Record<string, number> = { KiB: 1 / 1024 ** 2, MiB: 1 / 1024, GiB: 1 }

/** The address git may be given, and the name of the folder. */
export function repository(value: unknown): { url: string, name: string } {
  const given = typeof value === 'string' ? value.trim() : ''
  if (!given) throw new Error('Вставьте ссылку на репозиторий')
  if (given.length > LONGEST.url || CONTROL.test(given) || /\s/.test(given)) throw new Error('Это не похоже на ссылку на репозиторий')
  const scp = /^(?:([\w][\w.-]*)@)([^/:]+):(?!\/\/)(.+)$/.exec(given)
  let host: string, path: string, url = given
  if (scp) {
    [, , host, path] = scp as unknown as [string, string, string, string]
  } else {
    // People copy the address without the beginning.
    const full = /^[a-z0-9][a-z0-9-]*\.[a-z0-9.-]+(?::\d+)?\//i.test(given) ? `https://${given}` : given
    if (!/^(?:https|ssh):\/\//i.test(full) || !URL.canParse(full)) throw new Error('Подойдёт только ссылка https или ssh')
    const parsed = new URL(full)
    if (parsed.password || (parsed.protocol === 'https:' && parsed.username)) throw new Error('В ссылке есть ключ или пароль. Уберите его: git возьмёт вход, который уже есть на Маке')
    if (parsed.username && !/^\w[\w.-]*$/.test(parsed.username)) throw new Error('Это не похоже на ссылку на репозиторий')
    parsed.search = parsed.hash = ''
    // The address of a page inside the repository leads to the repository.
    if (/^(?:www\.)?github\.com$/i.test(parsed.hostname)) parsed.pathname = parsed.pathname.split('/').slice(0, 3).join('/')
    ;({ hostname: host, pathname: path } = parsed)
    url = parsed.href.replace(/\/+$/, '')
  }
  const name = path.replace(/\/+$/, '').split('/').at(-1)!.replace(/\.git$/i, '')
  if (!HOST.test(host) || path.startsWith('-') || !name) throw new Error('Это не похоже на ссылку на репозиторий')
  let plain = name
  try { plain = decodeURIComponent(name) } catch { /* as it is */ }
  return { url, name: plain }
}

// The owner may go to his servers in his own way, and a variable is stronger than his settings.
function sshCommand(): string {
  if (process.env.GIT_SSH_COMMAND) return process.env.GIT_SSH_COMMAND
  const { stdout } = spawnSync('git', ['config', '--global', '--get', 'core.sshCommand'], { encoding: 'utf8', timeout: GIT_MS })
  return stdout?.trim() || 'ssh'
}

function whyFailed(said: string, url: string): string {
  const host = repositoryHost(url)
  if (/could not read Username|terminal prompts disabled|Authentication failed|Permission denied|HTTP Basic|403/i.test(said)) return `${host} не пустил: нужен вход или такого репозитория у вас нет. Войдите в git на этом Маке и попробуйте ещё раз`
  if (/not found|does not exist|does not appear to be a git repository|404/i.test(said)) return 'Такого репозитория нет, или он закрыт для вас. Проверьте ссылку'
  if (/Host key verification failed/i.test(said)) return `Этот Мак ещё не знает ${host}. Подключитесь к нему один раз по ssh или возьмите ссылку https`
  if (/Could not resolve|unable to access|Connection|timed out|Operation timed/i.test(said)) return `Нет связи с ${host}. Попробуйте ещё раз`
  if (/No space left/i.test(said)) return 'На диске кончилось место'
  const line = said.split('\n').findLast(line => /^(?:fatal|error):/.test(line)) ?? 'git остановился без объяснений'
  return `Не скачалось: ${redact(line.replace(/^\w+: /, '')).slice(0, 200)}`
}
const repositoryHost = (url: string): string => /^[^/]*@([^:/]+):/.exec(url)?.[1] ?? new URL(url).hostname

/** How much a folder takes on the disk, in gigabytes. */
const sizeOf = (path: string): Promise<number> => run('/usr/bin/du', ['-sk', path], { timeout: GIT_MS }).then(({ stdout }) => stdout, error => String((error as { stdout?: string }).stdout ?? ''))
  .then(text => (parseInt(text) || 0) / 1024 ** 2) // files come and go while it counts

interface Job extends Clone { path: string, stop(): void, over: Promise<void> }

/** One download at a time. It is remembered only while the service lives. */
export class Clones {
  private job?: Job
  private weigh: (path: string) => Promise<number>
  constructor(weigh = sizeOf) { this.weigh = weigh }

  busy(): boolean { return this.job?.state === 'running' }
  get(id: string): Clone | undefined {
    if (this.job?.id !== id) return undefined
    const { path: _, stop: __, over: ___, ...clone } = this.job
    return clone
  }
  /** The one that goes on now: a page that was opened again has to find it. */
  now(): Clone | undefined { return this.busy() ? this.get(this.job!.id) : undefined }

  start({ url: link, where, name, gb = CLONE_GB.usual }: { url?: unknown, where?: unknown, name?: unknown, gb?: unknown }, placeAt: (path: string) => Place): Clone {
    if (this.busy()) throw new Error('Уже скачивается другой проект. Дождитесь его или отмените')
    const { url, name: usual } = repository(link)
    if (typeof gb !== 'number' || !Number.isFinite(gb) || gb < CLONE_GB.min || gb > CLONE_GB.max) throw new Error(`Предел размера: можно от ${CLONE_GB.min} до ${CLONE_GB.max} ГБ`)
    const path = makeFolder(where, name || usual)

    // It may ask nobody for a password, and an address may not lead anywhere but to the two kinds of servers, whatever the settings of git say.
    const child = spawn('git', ['clone', '--progress', '--no-recurse-submodules', '--', url, '.'], {
      cwd: path, detached: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false', GCM_INTERACTIVE: 'never', GIT_ALLOW_PROTOCOL: 'https:ssh',
        GIT_SSH_COMMAND: `${sshCommand()} -oBatchMode=yes -oConnectTimeout=20`,
      },
    })
    let said = '', why: string | undefined, cancelled = false
    const signal = (name: NodeJS.Signals) => { try { process.kill(-child.pid!, name) } catch { /* it has ended by itself */ } }
    let last: NodeJS.Timeout
    const kill = () => {
      signal('SIGTERM')
      last = setTimeout(signal, KILL_MS, 'SIGKILL')
    }
    const give = (reason: string) => { if (why || cancelled) return; why = reason; kill() }
    const tooBig = `Проект больше ${gb} ГБ. Поднимите предел и попробуйте ещё раз`
    let still: NodeJS.Timeout
    const alive = () => { clearTimeout(still); still = setTimeout(give, STILL_MS, `${repositoryHost(url)} молчит три минуты. Попробуйте ещё раз`) }
    alive()
    const { promise: over, resolve: finished } = Promise.withResolvers<void>()
    const job: Job = this.job = { id: randomBytes(6).toString('hex'), url, state: 'running', stage: 'Подключаюсь', path, over, stop: () => { if (cancelled) return; cancelled = true; kill() } }
    // What git says of the size is of the packed part only, and some servers say nothing at all: what lies on the disk is what counts.
    let had = 0, ended = false, look: NodeJS.Timeout
    const watch = async () => {
      const size = await this.weigh(path)
      if (ended) return
      if (size > gb) give(tooBig)
      if (size > had) alive()
      if (size > had && job.stage === 'Подключаюсь') job.stage = 'Скачиваю'
      had = size
      look = setTimeout(watch, LOOK_MS)
    }
    look = setTimeout(watch, LOOK_MS)

    child.stderr.setEncoding('utf8').on('data', (piece: string) => {
      alive()
      said = (said + piece).slice(-8000)
      // git draws its progress over the same line again and again.
      const line = said.split(/[\r\n]/).findLast(line => STAGES.some(([begins]) => begins.test(line)))
      if (!line) return
      job.stage = STAGES.find(([begins]) => begins.test(line))![1]
      job.percent = /(\d+)%/.test(line) ? Number(/(\d+)%/.exec(line)![1]) : undefined
      const [, size, unit] = /, ([\d.]+) ([KMG]iB)/.exec(line) ?? []
      if (Number(size) * (SIZES[unit!] ?? 0) > gb) give(tooBig)
    })
    const end = async (code: number | null, error?: Error) => {
      if (ended) return
      ended = true
      clearTimeout(still)
      clearTimeout(last)
      clearTimeout(look)
      if (code === 0 && !why && await this.weigh(path) > gb) why = tooBig
      let place: Place | undefined
      if (code === 0 && !why && !cancelled) try { place = placeAt(path) } catch (thrown) { why = (thrown as Error).message }
      if (!place) rmSync(path, { recursive: true, force: true, maxRetries: 3 })
      Object.assign(job, { percent: undefined }, place ? { state: 'done', stage: 'Готово', place } : cancelled ? { state: 'failed', stage: 'Отменено' }
        : { state: 'failed', stage: 'Не скачалось', error: why ?? (error ? 'git не установлен на этом Маке' : whyFailed(said, url)) })
      finished()
    }
    child.once('error', error => end(null, error))
    child.once('close', code => end(code))
    return this.get(job.id)!
  }

  /** Resolves when git has ended and nothing of the unfinished is left. */
  async stop(): Promise<void> {
    if (!this.busy()) return
    this.job!.stop()
    await this.job!.over
  }
}
