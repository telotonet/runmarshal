import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { text as readStream } from 'node:stream/consumers'
import { expandHome, paths } from './paths.ts'

// Keeps an outer agent from changing a project that belongs to a crew. It stops an agent that forgot, not one that wants to get around it.
// Node is started by bin/guard, and only when a managed folder is involved. Claude Code, Codex and the opencode plugin send the same JSON.

export interface HookInput {
  hook_event_name: string
  cwd: string
  session_id: string
  prompt?: string
  tool_name?: string
  tool_input?: any
}

type Leave = 'free' | 'git' | undefined // what the owner allowed until his next message

const home = () => dirname(paths().config)
export const managedFile = () => join(home(), 'managed')
const leaveFile = (session: string) => join(home(), 'guard', session.replace(/[^\w-]/g, '_'))

function read(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

// ---------- folders ----------

// Links and letter case lead to the same folder, and a new file has no real path yet, only its folder has.
function real(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(real(parent), path.slice(parent.length))
  }
}

const canonical = (path: string) => real(path).normalize('NFC').toLowerCase()

export function owner(projects: string[], path: string): string | undefined {
  const target = `${canonical(path)}/`
  return projects.find(project => target.startsWith(`${canonical(project)}/`))
}

export const samePlace = (a: string, b: string) => canonical(expandHome(a)) === canonical(expandHome(b))
/** The same folder, or one inside the other. */
export const oneProject = (a: string, b: string) => owner([expandHome(a)], expandHome(b)) !== undefined || owner([expandHome(b)], expandHome(a)) !== undefined

const locate = (path: string, base: string) => resolve(base, expandHome(path.replace(/^\$\{?HOME\}?(?=\/|$)/, homedir())))

// ---------- shell ----------

// Simple commands of a line, or undefined when it does something that cannot be judged by its words.
function commands(line: string): string[][] | undefined {
  const all: string[][] = [[]]
  let word: string | undefined
  const push = () => {
    if (word !== undefined) all.at(-1)!.push(word)
    word = undefined
  }
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '`' || (char === '$' && line[i + 1] === '(')) return undefined
    if (char === "'") {
      const end = line.indexOf("'", i + 1)
      if (end < 0) return undefined
      word = (word ?? '') + line.slice(i + 1, end)
      i = end
    } else if (char === '"') {
      const [quoted, body] = /^"((?:[^"\\]|\\[^])*)"/.exec(line.slice(i)) ?? []
      if (quoted === undefined || /(?<!\\)(?:`|\$\()/.test(body)) return undefined
      word = (word ?? '') + body.replace(/\\(["\\$`])/g, '$1')
      i += quoted.length - 1
    } else if (char === '\\') {
      if (line[++i] !== '\n') word = (word ?? '') + (line[i] ?? '')
    } else if (char === '#' && word === undefined) {
      i = (line.indexOf('\n', i) + 1 || line.length + 1) - 2
    } else if (char === '>' || char === '&') {
      const [silent] = /^>\s*\/dev\/null(?![^\s;|&)])|^>&[12](?!\d)|^&>\s*\/dev\/null(?![^\s;|&)])/.exec(line.slice(i)) ?? []
      if (silent) {
        if (word && /^[12]$/.test(word)) word = undefined
        push()
        i += silent.length - 1
      } else if (char === '&' && line[i + 1] === '&') {
        push()
        all.push([])
        i++
      } else return undefined
    } else if ('<()'.includes(char)) return undefined
    else if (';|\n'.includes(char)) {
      push()
      all.push([])
    } else if (/\s/.test(char)) push()
    else word = (word ?? '') + char
  }
  push()
  return all.filter(words => words.length)
}

const READERS = new Set(('cat head tail wc ls pwd cd echo printf grep egrep fgrep rg find sort uniq cut tr nl stat file du tree diff cmp jq which ' +
  'basename dirname realpath readlink date sleep test [ true sed git baton').split(' '))
// What turns a reader into a writer or runs another program.
const TRAPS: Record<string, RegExp> = {
  find: /^-(?:exec|ok|delete|fprint|fls)/,
  sort: /^-[a-zA-Z]*o|^--(?:output|compress)/,
  tree: /^-[a-zA-Z]*o/,
  rg: /^--(?:pre|hostname-bin)/,
  uniq: /^[^-]/,
  git: /^--(?:output|ext-diff|textconv|open-files|upload-pack|receive-pack|exec)|^-O/,
}
const BATON = /^(?:status|up|run|tasks|show|log|say|stop|resume|switch|connect|install|update|uninstall|models|start|submit|goal|result|undo|accept|exclude|settings|registry|context|connect_provider|link|source|order|chart|mission|canvas|open|off)$/
const GIT_READ = /^(?:(?:status|log|show|diff|blame|ls-files|ls-tree|rev-parse|describe|shortlog|grep)(?: .*)?|branch(?: (?:-a|-r|-vv?|--list|--all|--show-current))*|remote(?: -v)?|stash list|tag(?: -l)?)$/s
const GIT_WRITE = /^(?:(?:add|commit|push|fetch|tag|branch)(?: .*)?|(?:switch -c|checkout -b) \S+)$/s

// Only the folders of the system: a project may have a test or a find of its own.
const plainName = (name: string) => name.replace(/^(?:\/usr(?:\/local)?|\/opt\/homebrew)?\/bin\//, '').replace(/^.*\/bin\/baton$/, 'baton')

function harmless([program, ...args]: string[], leave: Leave): boolean {
  const name = plainName(program)
  if (leave === 'git' && /^(?:gh|glab)$/.test(name)) return !args.includes('checkout')
  if (!READERS.has(name) || args.some(arg => TRAPS[name]?.test(arg))) return false
  if (name === 'baton') return !args.length || BATON.test(args[0])
  if (name === 'sed') return /^-(?:n|nE|En|nr)$/.test(args[0]) && /^(?:[\d$,;+=p\s]|\/[^/]*\/)+$/.test(args[1] ?? '') && !args.slice(2).some(arg => arg.startsWith('-'))
  if (name !== 'git') return true
  while (args[0] === '-C' || args[0] === '--no-pager') args.splice(0, args[0] === '-C' ? 2 : 1)
  const line = args.join(' ')
  return GIT_READ.test(line) || (leave === 'git' && GIT_WRITE.test(line))
}

function mentioned(projects: string[], line: string, cwd: string): string | undefined {
  const seen = new Set<string>() // a long text repeats its words, and every look at the disk costs time
  // Quoted names with spaces come from the first list, options like --out=dir from the second.
  for (const pieces of [commands(line)?.flat() ?? [], line.split(/[\s'"`=;&|<>(),]+/).filter(Boolean)]) {
    let base = cwd
    for (const [i, piece] of pieces.entries()) {
      if (piece.length > 1024) continue
      const path = locate(piece, base)
      const found = seen.has(path) ? undefined : owner(projects, path)
      if (found) return found
      seen.add(path)
      if (pieces[i - 1] === 'cd') base = path
    }
  }
  const flat = line.replaceAll('\\', '').normalize('NFC').toLowerCase()
  // "app-copy" is not "app".
  return projects.find(project => flat.split(canonical(project)).slice(1).some(rest => !/^[\p{L}\p{N}_.-]/u.test(rest)))
}

// ---------- tools ----------

const WRITES = /edit|write|patch|create|delete|remove|move|rename|copy|replace|insert|append|save|update|(?:^|_)add_/i
const PATH_KEYS = /^(?:file_?path|notebook_path|path)$/i
const TEXT_KEYS = /str|text|content|body|description|comment|message|title|summary/i // may begin with a path, but change nothing there

function targets(name: string, input: any): string[] {
  if (/^(?:apply_)?patch$/.test(name)) {
    const patch = String(input.command ?? input.patchText ?? input.patch ?? input.input ?? '')
    return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map(match => match[1].trim())
  }
  return Object.entries(input).filter(([key]) => !TEXT_KEYS.test(key)).flatMap(([key, value]) => (Array.isArray(value) ? value : [value])
    .filter(item => typeof item === 'string' && item.length < 1024 && !item.includes('\n') && (PATH_KEYS.test(key) || /^[/~]/.test(item))) as string[])
}

// The project that the call would change, if the guard has to stop it.
function touched(projects: string[], input: HookInput, leave: Leave): string | undefined {
  const name = input.tool_name ?? ''
  const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}
  if (leave === 'free' || /^(?:mcp__baton__|baton_)/.test(name)) return undefined
  const patch = /^(?:apply_)?patch$/.test(name)
  const command = args.command ?? args.cmd
  if (command !== undefined && !patch) {
    const line = [command].flat().join(' ')
    const base = locate(String(args.workdir ?? args.cwd ?? '.'), input.cwd)
    if (commands(line)?.every(words => harmless(words, leave))) return undefined
    return owner(projects, base) ?? mentioned(projects, line, base)
  }
  if (!patch && !WRITES.test(name.split('__').at(-1)!)) return undefined
  for (const target of targets(name, args)) {
    const project = owner(projects, locate(target, input.cwd))
    if (project) return project
  }
}

// ---------- the owner's words ----------

const DO = '(?:сделай|делай|исправь|поправь|почини|напиши|пиши|правь|допиши|доделай|поменяй|фикси|пофикси|ебаш)'
const FREE = new RegExp(`(?<![а-яё])(?<!не )(?:${DO} (?:(?:ты|это|вс[её]) )*сама?|сама? (?:это |вс[её] )?${DO})(?![а-яё])`, 'i')
const GIT = /(?<![а-яёa-z])(?<!не )(?:(?:за)?ком+ит(?:ь|ьте|ни)|(?:за)?пуш(?:ь|ни)?|commit|push|(?:сделай|создай|открой|оформи|заведи) (?:\S+ )?(?:коммит|пуш|mr|pr|мр|пр|merge request|pull request)|(?:залей|отправь|сохрани) (?:\S+ )?в (?:гит|git)[а-яёa-z]*)(?![а-яёa-z])/i

// Pasted text, quotes, reports of subagents and messages of other sessions are not his words.
// An unmarked paste cannot be told apart, but the request itself stands before or after it.
export function ownWords(prompt: string): string {
  const lines = prompt
    .replace(/<([a-z][\w-]*)\b[^>]*>[^]*?<\/\1\b[^>]*>/gi, '')
    .replace(/```[^]*?(?:```|$)/g, '')
    .replace(/^\s*>.*$/gm, '')
    .replace(/«[^»]*»|"[^"\n]*"|“[^”]*”/g, '')
    .split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean)
  return [...new Set([lines[0], lines.at(-1)])].join('\n')
}

export const leaveOf = (words: string): Leave => FREE.test(words) ? 'free' : GIT.test(words) ? 'git' : undefined

// ---------- answers ----------

const RULE = (project: string) => `Папку ${project} ведёт команда baton. Сам здесь ничего не меняй.
- Просьба что-то сделать или исправить: вызови baton_submit, передай папку и просьбу владельца целиком, потом baton_result. Коротко скажи владельцу, что задача у команды.
- Вопрос о проекте: ответь сам, читая файлы.
- Править самому можно, только если владелец сам написал «сделай сам». Коммит и отправка: только по его прямой просьбе.`

const DENIED = (project: string) => `Здесь работает команда baton, сам папку ${project} не меняй.
Нужна правка или запуск: вызови baton_submit с этой папкой и просьбой владельца целиком, потом baton_result. Если инструментов baton не видно: baton submit --project ПАПКА --task 'просьба', потом baton result НОМЕР. Не ищи обходных путей.
Читать можно: файлы и простые команды вроде ls, cat, rg, git diff, без записи в файлы и вложенных команд.
Коммит и отправка открываются, когда владелец прямо о них просит: простыми командами git, текст сразу в -m "…".
Править самому можно, только когда владелец сам написал «сделай сам». Не предлагай ему это вместо передачи задачи.`

const FREED = () => 'Владелец разрешил тебе сделать это самому. Разрешение действует до его следующего сообщения.'

// The word may stand in a question, so the text only says what is open and does not call for a commit.
const GIT_OPEN = (project: string) => `${RULE(project)}
До следующего сообщения владельца открыты git add, commit, push, а также gh и glab. Используй их, только если он просит именно об этом. Текст пиши сразу в -m "…", без вложенных команд.`

// Codex takes any extra field for a broken hook and lets the call through, so there is nothing but hookSpecificOutput.
export function answer(input: HookInput): object | undefined {
  const projects = read(managedFile()).split('\n').filter(Boolean)
  const event = input.hook_event_name
  const here = owner(projects, input.cwd)
  const tell = (text: (project: string) => string) => here === undefined ? undefined : { hookSpecificOutput: { hookEventName: event, additionalContext: text(here) } }
  const file = leaveFile(input.session_id)
  if (event === 'SessionStart') return tell(RULE)
  if (event === 'UserPromptSubmit') {
    const words = ownWords(input.prompt ?? '')
    if (!words) return tell(RULE)
    const leave = leaveOf(words)
    if (leave) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, leave, { mode: 0o600 })
    } else rmSync(file, { force: true })
    return tell(leave === 'free' ? FREED : leave ? GIT_OPEN : RULE)
  }
  const project = touched(projects, input, (read(file) || undefined) as Leave)
  if (project) return { hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: DENIED(project) } }
}

export async function runGuard(): Promise<void> {
  const result = answer(JSON.parse(await readStream(process.stdin)))
  if (result) console.log(JSON.stringify(result))
}

if (process.argv[1]?.endsWith('/guard.ts')) await runGuard()
