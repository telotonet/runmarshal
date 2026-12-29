import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach } from 'node:test'
import { Health } from '../src/health.ts'
import { Live } from '../src/live.ts'
import { Runner } from '../src/runner.ts'
import { openStore } from '../src/store.ts'
import type { Store } from '../src/store.ts'
import type { AgentDriver, AgentEvent, AgentType, Failure, RunRequest, Task, TaskState } from '../src/types.ts'

// A runner with made-up agents and a clock of its own. Used by the tests of the runner and of the crews.

export const temp = realpathSync(mkdtempSync(join(tmpdir(), 'baton-runner-')))
process.env.BATON_HOME = temp
process.env.HOME = join(temp, 'home') // the skills of whoever runs the tests are none of their business
mkdirSync(process.env.HOME)
process.env.GIT_CONFIG_GLOBAL = join(temp, 'gitconfig')
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Owner\n email = owner@example.com\n')

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const failed = (kind: Failure['kind'], message: string = kind, patch: Partial<Failure> = {}): AgentEvent =>
  ({ type: 'end', failure: { kind, message, scope: 'provider', ...patch } })
export const say = (text: string): AgentEvent => ({ type: 'text', text })
export const end: AgentEvent = { type: 'end' }
export const DONE = [say('Сделал.\nBATON: DONE'), end]
export const sleep = (ms: number) => new Promise(done => setTimeout(done, ms))

export type Script = (request: RunRequest, call: number) => Iterable<AgentEvent> | AsyncIterable<AgentEvent>
interface Call extends RunRequest { agent: string }

export const hang = async function* (request: RunRequest): AsyncGenerator<AgentEvent> {
  yield { type: 'session', id: 'h' }
  yield { type: 'tool', name: 'Bash', summary: 'sleep' }
  yield { type: 'tool_end', ok: true }
  await new Promise(done => request.signal.addEventListener('abort', done))
  yield failed('crash', 'killed')
}

/** Waits until the copies of this project are gone, and says how many worktrees are left with the project itself. */
export async function worktrees(dir: string): Promise<number> {
  for (let i = 0, count = 0; ; i++) {
    // Git trips over a copy that goes away while it looks.
    try { count = execFileSync('git', ['worktree', 'list'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').length } catch {}
    if (count === 1 || i > 600) return count
    await sleep(5)
  }
}

export const worlds: { runner: Runner, store: Store }[] = []
let dirs = 0

export function folder(git = true): string {
  const dir = join(temp, `project${++dirs}`)
  mkdirSync(dir)
  if (!git) return dir
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  run('init', '-q')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  run('add', '.')
  run('commit', '-qm', 'first')
  return dir
}

export function world(scripts: Record<string, Script>, config: Record<string, unknown> = {}, reuse?: { store: Store }, minute = 20) {
  const names = Object.keys(scripts)
  writeFileSync(join(temp, 'config.json'), JSON.stringify({
    agents: Object.fromEntries(names.map(name => [name, { type: 'command', command: ['x'], account: name }])),
    teams: { default: names }, idleMinutes: 10, ...config,
  }))
  const clock = { skew: 0 }
  const now = () => Date.now() + clock.skew
  const store = reuse?.store ?? openStore(':memory:')
  const health = new Health(store, now)
  const live = new Live(store, now)
  const calls: Call[] = []
  const notes: string[] = []
  const driver: AgentDriver = {
    async *run(agent, _config, request) {
      calls.push({ ...request, agent })
      yield* scripts[agent](request, calls.filter(call => call.agent === agent).length)
    },
  }
  const drivers = { claude: driver, codex: driver, opencode: { ...driver, quiet: true }, command: driver } satisfies Record<AgentType, AgentDriver>
  // One minute of the runner lasts 20 ms unless said otherwise, an idle limit of 10 minutes lasts 200 ms.
  const runner = new Runner(store, health, { drivers, live, now, timeScale: minute / MINUTE, notify: text => notes.push(text) })
  worlds.push({ runner, store })
  const until = async (id: string, ...states: TaskState[]): Promise<Task> => {
    for (let i = 0; i < 6000; i++) { // a busy Mac is slow, and a crew may be running these very tests
      const task = store.getTask(id)!
      if (states.includes(task.state)) return task
      await sleep(5)
    }
    assert.fail(`task is ${store.getTask(id)!.state} (${store.getTask(id)!.note}), expected ${states}`)
  }
  const seen = async (count: number) => {
    for (let i = 0; i < 1000 && calls.length < count; i++) await sleep(5)
    assert.equal(calls.length, count)
  }
  const switches = () => store.events(100).filter(event => event.kind === 'switch').map(event => event.text).reverse()
  return { runner, store, health, live, clock, calls, notes, until, seen, switches }
}

// The clock jumps only while the task waits, so a slow machine does not change the order of legs.
export function skipWaiting({ store, clock }: Pick<ReturnType<typeof world>, 'store' | 'clock'>, id: string) {
  const timer = setInterval(() => {
    const { state, wakeAt } = store.getTask(id)!
    if (state === 'waiting' && wakeAt) clock.skew = Math.max(clock.skew, wakeAt - Date.now() + 1)
  }, 5)
  timers.push(timer)
  return timer
}
// A test that fails does not come to its own clearInterval, and the whole file would hang.
const timers: NodeJS.Timeout[] = []

afterEach(async () => {
  timers.splice(0).forEach(clearInterval)
  for (const { runner } of worlds.splice(0)) await runner.close()
})
after(() => rmSync(temp, { recursive: true, force: true }))
