import { changedFiles, fileAt } from './git.ts'
import type { Changes } from './types.ts'
import { tr } from '../web/language.ts'

// What a task has done to the files, counted by the code instead of being told by an agent. See "Итог" in docs/FACTORY.md.

const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__|__snapshots__|specs?|e2e)\/.*(?<!\.(?:md|rst))$/i
const TEST_NAME = /[._-](?:test|spec)s?\.\w+$|(?:^|\/)(?:test_[^/]*|tests|conftest)\.py$|(?:Test|Tests|Spec)\.(?:java|kt|cs|swift|scala|php)$/
const TEST_SETTINGS = /(?:^|\/)(?:(?:jest|vitest|playwright|cypress|karma|ava)\.config\.\w+|\.mocharc\.\w+|pytest\.ini)$/

export const testFiles = (files: string[]): string[] =>
  files.filter(file => [TEST_FOLDER, TEST_NAME, TEST_SETTINGS].some(kind => kind.test(file)))

const SCRIPT = /\b(?:npm|pnpm|yarn|bun)(?:\s+-\S+)*\s+(?:run(?:-script)?\s+)?(?:-\S+\s+)*([\w:.-]+)/g
const PROGRAM = /(?:^|[;&|(\n])\s*(?:(?:sh|bash|zsh|node|bun|tsx|python3?|ruby)\s+(?:-\S+\s+)*([^\s;&|()]+)|([^\s;&|()]*\/[^\s;&|()]+))/g
// Such a file is what is checked, not what checks.
const ONLY_READS = /\s(?:--check|-c|-n)\s/
// How a manager of packages starts a script: with another shell, for example. A new one of these changes the check as well as an edited one.
const MANAGER = /\b(?:npm|npx|pnpm|yarn|bun)\b/, MANAGER_SETTINGS = /(?:^|\/)(?:\.npmrc|\.yarnrc(?:\.yml)?|pnpm-workspace\.yaml|bunfig\.toml)$/
const MAKE = /(?:^|[;&|(\n])\s*make\b/, MAKEFILE = /(?:^|\/)(?:GNUm|M|m)akefile$/

type Scripts = Record<string, unknown>

/** The command with the text of every script of package.json that it starts. */
function unfolded(command: string, scripts: Scripts, seen = new Set<string>()): string {
  const names = [...command.matchAll(SCRIPT)].map(([, name]) => name === 't' ? 'test' : name).flatMap(name => [`pre${name}`, name, `post${name}`])
  return [command, ...names.map(name => {
    const script = scripts[name]
    if (typeof script !== 'string' || seen.has(name)) return ''
    seen.add(name)
    return unfolded(script, scripts, seen)
  })].filter(Boolean).join('\n')
}

async function scriptsAt(dir: string, commit: string, file: string): Promise<Scripts> {
  try {
    return JSON.parse(await fileAt(dir, commit, file)).scripts ?? {}
  } catch {
    return {}
  }
}

/** Files in which the command of the check has become another one, and files that it starts. */
async function checkFiles(command: string, dir: string, before: string, after: string, edited: string[], all: string[]): Promise<Pick<Changes, 'check' | 'program'>> {
  const whole = unfolded(command, await scriptsAt(dir, before, './package.json'))
  const programs = [...whole.matchAll(PROGRAM)].filter(([run]) => !ONLY_READS.test(run)).map(([, script, path]) => (script ?? path).replace(/^\.\//, ''))
  const check = all.filter(file => (MAKE.test(whole) && MAKEFILE.test(file)) || (MANAGER.test(whole) && MANAGER_SETTINGS.test(file)))
  for (const file of edited) {
    if (/(?:^|\/)package\.json$/.test(file) && unfolded(command, await scriptsAt(dir, before, file)) !== unfolded(command, await scriptsAt(dir, after, file))) check.push(file)
  }
  const program = edited.filter(file => programs.some(path => file === path || file.endsWith(`/${path}`)))
  return { check, ...(program.length && { program }) }
}

/** A new test weakens nothing, so only those are named that were there before. */
export async function changesOf(dir: string, before: string, after: string, check?: string): Promise<Changes> {
  const all = await changedFiles(dir, before, after)
  const edited = all.length ? await changedFiles(dir, before, after, { added: false }) : []
  const tests = testFiles(edited)
  return { files: all.length, tests, check: [], ...(check && await checkFiles(check, dir, before, after, edited.filter(file => !tests.includes(file)), all)) }
}

const names = (files: string[]): string => `${files.slice(0, 3).join(', ')}${files.length > 3 ? tr` и ещё ${files.length - 3}` : ''}`

/** What nobody should have to find out by himself. */
export const warnings = ({ tests, check, program = [] }: Changes): string[] => [
  ...(tests.length ? [tr`Менялись тесты: ${names(tests)}`] : []),
  ...(check.length ? [tr`Менялась команда проверки: ${names(check)}`] : []),
  ...(program.length ? [tr`Менялся файл, который запускает проверка: ${names(program)}`] : []),
]
