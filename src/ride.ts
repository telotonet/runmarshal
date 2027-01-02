import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { paths } from './paths.ts'
import { claudeHome, editJson, putFile, shellQuote } from './setup/agents.ts'
import type { Done } from './setup/agents.ts'
import { readText } from './setup/files.ts'

// News for a session of Claude Code goes along with the owner's next message to it: to wake the session for it would cost its whole story.
// The service lays the news into a folder of that session, and a hook (bin/news) hands it over and takes it away.

/** Claude Code cuts what a hook says at ten thousand characters. */
export const ROOM = 9000

const home = () => dirname(paths().config)
const script = () => join(home(), 'news.sh')
const settings = () => join(claudeHome(), 'settings.json')
const place = (session: string, letter: string) => join(home(), 'news', session, letter)

const putScript = () => putFile(script(), readFileSync(join(import.meta.dirname, '../bin/news'), 'utf8'))

/** Does news go along with his messages. Undefined: there is no Claude Code on this Mac. */
export function riding(): boolean | undefined {
  if (!existsSync(claudeHome())) return undefined
  return existsSync(script()) && readText(settings())?.includes(JSON.stringify(shellQuote(script())).slice(1, -1)) === true
}

/** One hook in the owner's settings of Claude Code. Everything else there stays as it is. */
export function setRide(on: boolean): (Done | undefined)[] {
  // The hook is never left pointing at nothing.
  const first = on ? putScript() : undefined
  const edited = editJson(settings(), !on, raw => {
    const others = (raw.hooks?.UserPromptSubmit ?? [])
      .map((group: any) => ({ ...group, hooks: (group.hooks ?? []).filter((hook: any) => !String(hook.command).includes(shellQuote(script()))) }))
      .filter((group: any) => group.hooks.length)
    if (on) others.push({ hooks: [{ type: 'command', command: `[ ! -f ${shellQuote(script())} ] || /bin/sh ${shellQuote(script())}`, timeout: 5 }] })
    if (others.length) (raw.hooks ??= {}).UserPromptSubmit = others
    else if (raw.hooks) {
      delete raw.hooks.UserPromptSubmit
      if (!Object.keys(raw.hooks).length) delete raw.hooks
    }
  })
  return [first, edited, on ? undefined : putFile(script(), undefined)]
}

/** After an update the copy is renewed. */
export function refreshRide(): void { if (riding()) putScript() }

export function lay(session: string, letter: string, text: string): void {
  const file = place(session, letter), ready = join(dirname(file), `.${letter}`) // the hook does not see it until it is whole
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(ready, `${text}\n\n`, { mode: 0o600 })
  renameSync(ready, file)
}
export const lies = (session: string, letter: string): boolean => existsSync(place(session, letter))
/** False: the session has got it already. */
export function take(session: string, letter: string): boolean {
  const there = lies(session, letter)
  rmSync(place(session, letter), { force: true })
  return there
}
