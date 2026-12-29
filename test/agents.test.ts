import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { drivers, sessionOf } from '../src/agents/index.ts'
import { childEnv, PRIVATE_BOUNDS, reapOrphans, startProcess } from '../src/agents/process.ts'
import { settledPath } from '../src/permit.ts'
import type { AgentConfig, AgentEvent, RunRequest } from '../src/types.ts'

const root = mkdtempSync(join(tmpdir(), 'baton-agents-'))
process.env.BATON_HOME = join(root, 'service')
process.env.CODEX_HOME = join(root, 'codex')
after(() => rmSync(root, { recursive: true, force: true }))

const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}.jsonl`, import.meta.url), 'utf8')
const noPlugins = ['--disable', 'apps', '--disable', 'plugins']
let made = 0

// A fake CLI: records how it was called, prints `out`, then runs `then`.
function fake(out: string, then = '') {
  const base = join(root, `fake${made++}`)
  writeFileSync(`${base}.out`, out)
  writeFileSync(base, `#!${process.execPath}
const fs = require('node:fs')
let input = ''
process.stdin.on('data', chunk => input += chunk).on('end', () => {
  if (/ (mcp list|debug config|auth list) /.test(process.argv.join(' ') + ' ')) return console.log('[]')
  fs.writeFileSync('${base}.call', JSON.stringify({ argv: process.argv.slice(2), env: process.env, input }))
  process.stdout.write(fs.readFileSync('${base}.out'), () => { ${then} })
})
`)
  chmodSync(base, 0o755)
  return { bin: base, call: () => JSON.parse(readFileSync(`${base}.call`, 'utf8').replace(/(permissions(?:\.|=\\"))baton-[0-9a-f]{8}/g, '$1baton')) }
}

async function run(type: AgentConfig['type'], bin: string, request: Partial<RunRequest> = {}, config: Partial<AgentConfig> = {}) {
  const events: AgentEvent[] = []
  const env = bin ? { [`BATON_BIN_${type.toUpperCase()}`]: bin } : {}
  const all = { dir: root, prompt: 'do it', signal: new AbortController().signal, ...request }
  for await (const event of drivers[type].run('a', { type, ...config, env: { ...env, ...config.env } }, all)) events.push(event)
  const ends = events.filter(event => event.type === 'end')
  assert.equal(ends.length, 1)
  assert.equal(events.at(-1), ends[0])
  return { events, failure: events.at(-1)!.type === 'end' ? (events.at(-1) as Extract<AgentEvent, { type: 'end' }>).failure : undefined }
}

const of = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) => events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type)
const jsonl = (...lines: object[]) => lines.map(line => JSON.stringify(line)).join('\n') + '\n'

test('a missing binary and a missing folder', async () => {
  for (const type of ['claude', 'codex', 'opencode'] as const) {
    const { failure } = await run(type, join(root, 'nothing'))
    assert.equal(failure?.kind, 'auth')
    assert.equal(failure?.scope, 'model')
    assert.match(failure!.message, /не установлен: .*nothing/)
  }
  const { failure } = await run('codex', 'codex', { dir: join(root, 'gone') })
  assert.match(failure!.message, /Нет папки/)
})

test('claude: not logged in', async () => {
  const cli = fake(fixture('claude-not-logged-in'), 'process.exit(1)')
  const { events, failure } = await run('claude', cli.bin, { resume: 'old' }, { model: 'haiku', args: ['--x'] })
  assert.equal(failure?.kind, 'auth')
  assert.equal(of(events, 'text').length, 0)
  assert.equal(of(events, 'session')[0].id, '44e00342-b8fb-4b9a-8684-8e49a760cf30')
  const argv = cli.call().argv
  assert.deepEqual(argv.slice(0, 10), ['-p', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--model', 'haiku', '--resume', 'old', '--x'])
  assert.deepEqual(argv.slice(10, 11), ['--settings'])
  assert.match(argv[11], /\/files\/[\w-]+\.json$/)
  assert.equal(cli.call().input, 'do it')
})

test('claude: a rejected window gives quota with the reset time', async () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600
  const cli = fake(jsonl(
    { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour', utilization: 1 } },
    { type: 'result', subtype: 'success', is_error: true, result: 'You have hit your limit' },
  ))
  const { events, failure } = await run('claude', cli.bin)
  assert.deepEqual([failure?.kind, failure?.resetAt, failure?.scope], ['quota', resetsAt * 1000, 'provider'])
  assert.deepEqual(of(events, 'limits')[0], { type: 'limits', account: 'claude', windows: [{ name: '5h', used: 1, resetAt: resetsAt * 1000 }] })
})

test('claude: gives up after the fifth retry without waiting for the agent', async () => {
  const retry = (attempt: number) => ({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, error: 'server_error', error_status: 529 })
  const cli = fake(jsonl(retry(4), retry(5)), 'setTimeout(() => {}, 60000)')
  const { failure } = await run('claude', cli.bin)
  assert.equal(failure?.kind, 'overloaded')
})

test('claude: tools, subagent noise, usage', async () => {
  const cli = fake(jsonl(
    { type: 'assistant', parent_tool_use_id: 't0', message: { content: [{ type: 'text', text: 'subagent chatter' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls\n-la', description: 'x' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'x'.repeat(9000) }] } },
    { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.5, usage: { input_tokens: 1, cache_read_input_tokens: 10, output_tokens: 2 } },
  ))
  const { events, failure } = await run('claude', cli.bin)
  assert.equal(failure, undefined)
  assert.deepEqual(of(events, 'text').map(({ text, helper }) => [text, helper]), [['subagent chatter', 't0'], ['hi', undefined]])
  assert.equal(of(events, 'tool')[0].summary, 'ls -la')
  assert.equal(of(events, 'tool_end')[0].ok, false)
  assert.ok(of(events, 'tool_end')[0].output!.length <= 2000)
  assert.deepEqual(of(events, 'usage')[0], { type: 'usage', usage: { input: 11, output: 2, cached: 10 }, cost: 0.5, partial: true }, 'an older version does not count the helpers')
})

test('claude: dies without a result', async () => {
  const { failure } = await run('claude', fake('', 'process.exit(3)').bin)
  assert.equal(failure?.kind, 'crash')
})

test('the environment of an enclosing Claude session is dropped', () => {
  Object.assign(process.env, { CLAUDECODE: '1', CLAUDE_CODE_X: '1', ANTHROPIC_BASE_URL: 'x', AI_AGENT: '1' })
  const env = childEnv({ type: 'claude', env: { ANTHROPIC_MODEL: 'mine' } }, { dir: '/w', env: { EXTRA: '1' } })
  assert.deepEqual(Object.keys(env).filter(name => /^(CLAUDE|ANTHROPIC|AI_AGENT)/.test(name)), ['ANTHROPIC_MODEL'])
  assert.equal(env.EXTRA, '1')
  assert.match(env.PATH!, /\/opt\/homebrew\/bin/)
})

test('codex: unsupported model; item errors are only warnings', async () => {
  const bad = await run('codex', fake(fixture('codex-model'), 'process.exit(1)').bin)
  assert.equal(bad.failure?.kind, 'model')
  const cli = fake(fixture('codex-tools'))
  const good = await run('codex', cli.bin, {}, { model: 'm' })
  assert.equal(good.failure, undefined)
  assert.deepEqual(of(good.events, 'tool').map(event => event.summary), ["/bin/zsh -lc 'cat a.txt'", `/bin/zsh -lc "printf 'yo' > b.txt"`])
  assert.deepEqual(of(good.events, 'tool_end').map(event => event.ok), [true, true])
  assert.equal(of(good.events, 'text').length, 2)
  const argv: string[] = cli.call().argv
  assert.deepEqual(argv.slice(0, 6), ['exec', '--json', '--skip-git-repo-check', '-m', 'm', '-c'])
  assert.deepEqual(argv.slice(6, 8), ['default_permissions="baton"', '-c'])
  assert.match(argv[8], /^permissions\.baton\.filesystem=\{/)
  assert.deepEqual(argv.slice(-5), [...noPlugins, '-'])
  assert.ok(!argv.includes('-s') && !argv.some(arg => arg.includes('sandbox_mode')))
})

test('a read-only run cannot be opened up by the flags of the owner', async () => {
  const argv = async (type: 'claude' | 'codex' | 'opencode', args: string[], resume?: string) => {
    const cli = fake('')
    await run(type, cli.bin, { readonly: true, resume }, { args })
    return cli.call().argv as string[]
  }
  assert.match((await argv('claude', ['--dangerously-skip-permissions'])).join(' '), /--dangerously-skip-permissions --settings \S+ --disallowedTools Edit,Write,NotebookEdit$/)
  const profile = (list: string[]) => list.find(arg => arg.startsWith('permissions.baton.filesystem={'))!
  const codex = await argv('codex', ['--yolo', '-c', 'x=1', '-c', 'sandbox_mode="danger-full-access"'])
  assert.deepEqual(codex.slice(0, 3), ['exec', '--json', '--skip-git-repo-check'])
  assert.ok(codex.includes('x=1') && codex.includes('default_permissions="baton"'))
  assert.ok(!codex.includes('--yolo') && !codex.includes('danger-full-access') && !codex.some((arg: string) => arg.includes('sandbox_mode')))
  assert.ok(profile(codex).includes(`"${realpathSync(root)}"="read"`))
  assert.deepEqual(codex.slice(-5), [...noPlugins, '-'])
  const resumed = await argv('codex', ['-s', 'danger-full-access', '--full-auto'], 'sid')
  assert.deepEqual(resumed.slice(0, 4), ['exec', '--json', '--skip-git-repo-check', 'resume'])
  assert.ok(resumed.includes('sid') && resumed.includes('default_permissions="baton"'))
  assert.ok(resumed.indexOf('resume') < resumed.indexOf('default_permissions="baton"'))
  assert.ok(!resumed.includes('danger-full-access') && !resumed.includes('--full-auto') && !resumed.some((arg: string) => arg.includes('sandbox_mode')))
  assert.ok(profile(resumed).includes(`"${realpathSync(root)}"="read"`))
  assert.equal((await argv('opencode', ['--agent', 'build', '--x'])).join(' '), 'run --standalone --format json --auto --thinking --title baton --x --agent plan')
})

test('extra folders for reading are opened read-only by every driver', async () => {
  const extra = [join(root, 'one'), join(root, 'two')]
  const note = `Только для чтения, ничего в этих папках не меняй:\n- ${extra[0]}\n- ${extra[1]}`
  const claude = fake('')
  await run('claude', claude.bin, { readonly: true, reads: extra }, { args: ['--dangerously-skip-permissions'] })
  const claudeArgv = claude.call().argv
  assert.deepEqual(claudeArgv.slice(claudeArgv.indexOf('--add-dir'), claudeArgv.indexOf('--add-dir') + 4), ['--add-dir', extra[0], '--add-dir', extra[1]])
  assert.match(claudeArgv.join(' '), /--disallowedTools Edit,Write,NotebookEdit$/)
  const codex = fake('')
  await run('codex', codex.bin, { readonly: true, reads: extra })
  const codexArgv = codex.call().argv
  assert.deepEqual(codexArgv.slice(0, 7), ['exec', '--json', '--skip-git-repo-check', '--add-dir', extra[0], '--add-dir', extra[1]])
  const codexProfile = codexArgv.find((arg: string) => arg.startsWith('permissions.baton.filesystem={'))!
  assert.ok(codexArgv.includes('default_permissions="baton"') && codexProfile.includes(`"${realpathSync(root)}"="read"`))
  assert.ok(extra.every(dir => codexProfile.includes(`"${settledPath(dir)}"="read"`)))
  assert.deepEqual(codexArgv.slice(-5), [...noPlugins, '-'])
  await run('codex', codex.bin, { readonly: true, reads: extra, resume: 'sid' })
  const again = codex.call().argv
  assert.ok(again.lastIndexOf('--add-dir') < again.indexOf('resume'), 'exec resume does not know --add-dir')
  assert.ok(again.includes('default_permissions="baton"') && again.includes('sid'))
  const opencode = fake('')
  await run('opencode', opencode.bin, { readonly: true, reads: extra })
  const oc = opencode.call()
  assert.equal(JSON.parse(oc.env.OPENCODE_CONFIG_CONTENT).permission.external_directory, 'allow')
  assert.match(oc.argv.join(' '), /--agent plan$/)
  assert.equal(oc.input, `do it\n\n${note}`)
  const command = await run('command', '', { prompt: `do it in ${extra[0]}`, reads: extra }, { command: [process.execPath, '-e', 'process.stdin.pipe(process.stdout)'] })
  assert.equal(of(command.events, 'text').map(({ text }) => text).join('\n'), `do it in ${extra[0]}\nТолько для чтения, ничего в этих папках не меняй:\n- ${extra[1]}\n${PRIVATE_BOUNDS}`)
})

test('codex: resume and a sandbox chosen by the owner', async () => {
  const cli = fake(fixture('codex-ok'))
  await run('codex', cli.bin, { resume: 'sid' })
  const again = cli.call().argv
  assert.deepEqual(again.slice(0, 4), ['exec', '--json', '--skip-git-repo-check', 'resume'])
  assert.ok(again.includes('default_permissions="baton"') && again.slice(-3).join(' ') === 'plugins sid -')
  const profile = (list: string[]) => list.find(arg => arg.startsWith('permissions.baton.filesystem={'))!
  assert.ok(profile(again).includes(`"${realpathSync(root)}"="write"`))
  await run('codex', cli.bin, { resume: 'sid' }, { args: ['-s', 'read-only'] })
  const owner = cli.call().argv
  assert.deepEqual(owner.slice(0, 4), ['exec', '--json', '--skip-git-repo-check', 'resume'])
  assert.ok(owner.includes('default_permissions="baton"') && owner.includes('sid'))
  assert.ok(profile(owner).includes(`"${realpathSync(root)}"="read"`), 'the owner made it stricter')
  assert.ok(!owner.includes('-s') && !owner.some((arg: string) => arg.includes('sandbox_mode')))
})

test('codex: limits from the rollout give the reset time of a quota failure', async () => {
  const resets = Math.floor(Date.now() / 1000) + 7200
  const folder = join(root, 'codex/sessions/2026/12/24')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'rollout-2026-12-24T10-00-00-th1.jsonl'), jsonl({ type: 'event_msg', payload: { type: 'token_count', rate_limits: {
    primary: { used_percent: 100, window_minutes: 300, resets_at: resets }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: resets + 9 },
  } } }))
  const cli = fake(jsonl({ type: 'thread.started', thread_id: 'th1' }, { type: 'turn.failed', error: { message: "You've hit your usage limit." } }))
  const { events, failure } = await run('codex', cli.bin)
  assert.deepEqual([failure?.kind, failure?.resetAt], ['quota', resets * 1000])
  assert.deepEqual(of(events, 'limits')[0].windows.map(window => [window.name, window.used]), [['5h', 1], ['week', 0.2]])
})

test('opencode: failures despite exit code 0', async () => {
  const quota = await run('opencode', fake(fixture('opencode-quota')).bin)
  assert.equal(quota.failure?.kind, 'quota')
  assert.ok(quota.failure!.resetAt! > Date.now() + 86_400_000)
  const billing = await run('opencode', fake(fixture('opencode-billing')).bin)
  assert.equal(billing.failure?.kind, 'billing')
  const route = await run('opencode', fake(jsonl({ type: 'error', error: { type: 'provider.no-route', message: 'Model unavailable: a/b' } })).bin)
  assert.equal(route.failure?.kind, 'model')
})

test('opencode: broken lines, unfinished runs, a normal run', async () => {
  const lines = fixture('opencode-ok').trim().split('\n')
  const cut = await run('opencode', fake(`${lines[0]}\n${lines[1].slice(0, 400)}\n${lines[2]}\n`).bin)
  assert.equal(cut.failure?.kind, 'crash')
  assert.equal((await run('opencode', fake('').bin)).failure?.kind, 'crash')

  const cli = fake(lines.join('\n'))
  const prompt = 'п'.repeat(30_000)
  const good = await run('opencode', cli.bin, { prompt, resume: 'ses_1' }, { model: 'p/m' })
  assert.equal(good.failure, undefined)
  assert.deepEqual(of(good.events, 'text').map(event => event.text), ['hi'])
  assert.equal(of(good.events, 'tool')[0].summary, 'a.txt')
  assert.deepEqual(of(good.events, 'usage')[0].usage, { input: 29106, output: 83, cached: 14336 })
  assert.equal(cli.call().input, prompt)
  assert.equal(cli.call().env.PWD, root)
  assert.deepEqual(cli.call().argv, ['run', '--standalone', '--format', 'json', '--auto', '--thinking', '--title', 'baton', '-m', 'p/m', '-s', 'ses_1'])
})

test('command: substitution, stdin, exit codes', async () => {
  const script = (code: string) => ({ command: [process.execPath, '-e', code, '{dir}'] })
  const echo = await run('command', '', {}, script('process.stdin.pipe(process.stdout)'))
  assert.deepEqual(of(echo.events, 'text').map(event => event.text), ['do it', PRIVATE_BOUNDS])
  const args = await run('command', '', { prompt: '$& {dir}' }, { command: [process.execPath, '-e', 'console.log(process.argv.slice(1).join("|"))', '{prompt}', '{dir}'] })
  assert.equal(of(args.events, 'text').map(event => event.text).join('\n'), `$& {dir}\n${PRIVATE_BOUNDS}|${root}`)
  const plan = await run('command', '', {}, script('console.log("Готово.\\n```json\\n{\\n  \\"a\\": 1\\n}\\n```\\nBATON: DONE\\n```\\nне закрыт")'))
  assert.deepEqual(of(plan.events, 'text').map(event => event.text), ['Готово.', '```json\n{\n  "a": 1\n}\n```', 'BATON: DONE', '```\nне закрыт'], 'a block of code is one piece')
  assert.deepEqual(plan.events.map(({ type }) => type), ['text', ...Array(4).fill('thought'), 'text', 'text', 'thought', 'thought', 'text', 'end'], 'inside of a block it is alive too')
  const listed = await run('command', '', {}, script('console.log("- ```js\\n  код\\n  ```\\nСлово.\\n```\\n```js\\nкод\\n```\\n```код``` тоже\\nКонец.")'))
  assert.deepEqual(of(listed.events, 'text').map(event => event.text), ['- ```js\n  код\n  ```', 'Слово.', '```\n```js\nкод\n```', '```код``` тоже', 'Конец.'], 'in a list too, and only a bare mark ends it')
  const long = of((await run('command', '', {}, script('console.log("```\\n" + "строка\\n".repeat(5000) + "```\\nГотово.")'))).events, 'text')
  assert.deepEqual([long.length > 4000, long.every(({ text }) => text.length < 2000), long.at(-1)!.text], [true, true, 'Готово.'], 'a block without an end is not kept for ever')
  const limited = await run('command', '', {}, script('console.error("429 Too Many Requests"); process.exit(1)'))
  assert.equal(limited.failure?.kind, 'rate')
  const broken = await run('command', '', {}, script('process.exit(2)'))
  assert.equal(broken.failure?.kind, 'crash')
  assert.equal((await run('command', '')).failure?.kind, 'crash')
})

test('abort kills the whole group', async () => {
  const marker = join(root, 'survived')
  const abort = new AbortController()
  const code = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").writeFileSync(${JSON.stringify(marker)}, ""), 800)'], { stdio: 'inherit' }); console.log('up'); setTimeout(() => {}, 60000)`
  const events: AgentEvent[] = []
  for await (const event of drivers.command.run('a', { type: 'command', command: [process.execPath, '-e', code] }, { dir: root, prompt: '', signal: abort.signal })) {
    events.push(event)
    if (event.type === 'text') setTimeout(() => abort.abort(), 100)
  }
  assert.equal(events.at(-1)?.type === 'end' && (events.at(-1) as any).failure.message, 'Остановлено')
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(existsSync(marker), false)
})

test('process: SIGKILL when SIGTERM is ignored; long split lines; leftovers', async () => {
  const start = (code: string) => startProcess([process.execPath, '-e', code], { cwd: root, env: process.env, killAfterMs: 100 })
  const stubborn = start(`process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)`)
  await stubborn.lines.next()
  stubborn.kill()
  const step = await stubborn.lines.next()
  assert.equal(step.done && step.value.signal, 'SIGKILL')

  const big = start(`const b = Buffer.from('я'.repeat(5_000_000) + '\\ntail'); process.stdout.write(b.subarray(0, 1001)); setTimeout(() => process.stdout.write(b.subarray(1001)), 50)`)
  const lines: string[] = []
  for await (const line of big.lines) lines.push(line)
  assert.deepEqual([lines[0].length, lines[0] === 'я'.repeat(5_000_000), lines[1]], [5_000_000, true, 'tail'])

  const leftover = start(`require('node:child_process').spawn('sleep', ['30'], { stdio: 'inherit' }).unref(); console.log('done')`)
  const began = Date.now()
  for await (const _ of leftover.lines);
  assert.ok(Date.now() - began < 3000)
})

test('agents that outlived the daemon are killed, strangers with a reused pid are not', async () => {
  const home = root
  const orphan = startProcess(['sleep', '30'], { cwd: home, env: process.env, tracked: true })
  const stranger = startProcess(['sleep', '30'], { cwd: home, env: process.env, tracked: true })
  writeFileSync(join(root, 'service', 'run', String(stranger.pid)), String(Date.now() - 60_000))
  assert.equal(reapOrphans(), 1)
  assert.equal(((await orphan.lines.next()).value as { signal: string }).signal, 'SIGKILL')
  assert.doesNotThrow(() => process.kill(stranger.pid!, 0))
  stranger.kill()
  await stranger.lines.next()
  assert.deepEqual(readdirSync(join(root, 'service', 'run')), [])
})

test('opencode: a long retry-after ends the run at once, short retries go on', async () => {
  const wait = 3 * 86_400_000
  const retry = (attempt: number, ms: number) => ({ type: 'retry', attempt, nextRetryAt: Date.now() + ms, error: { type: 'provider.rate-limit', status: 429, message: 'You exceeded your monthly quota', retryAfterMs: ms } })
  const long = await run('opencode', fake(jsonl(retry(2, wait)), 'setTimeout(() => {}, 60000)').bin)
  assert.equal(long.failure?.kind, 'quota')
  assert.ok(Math.abs(long.failure!.resetAt! - Date.now() - wait) < 60_000)
  const stubborn = await run('opencode', fake(jsonl(retry(6, 1000)), 'setTimeout(() => {}, 60000)').bin)
  assert.notEqual(stubborn.failure?.message, 'Остановлено')
  const short = await run('opencode', fake(jsonl(retry(2, 1000), { type: 'step_finish', part: { reason: 'stop' } })).bin)
  assert.equal(short.failure, undefined)
})

test('what a broken-off agent was reading is not its diagnosis', async () => {
  const words = ['throw new Error("401 Unauthorized")', 'weekly limit reached, resets Jan 20 at 3pm']
  for (const output of words) {
    const lines = {
      claude: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: output }] } },
      codex: { type: 'item.completed', item: { id: 'i', type: 'command_execution', command: 'cat x', aggregated_output: output } },
      opencode: { type: 'tool_use', part: { id: 'p', tool: 'read', state: { status: 'completed', input: {}, output } } },
    }
    for (const type of ['claude', 'codex', 'opencode'] as const) {
      for (const then of ['process.stderr.write("GET /x: 401 Unauthorized\\n"); process.kill(process.pid, "SIGKILL")', '']) {
        const { failure } = await run(type, fake(jsonl(lines[type]), then).bin)
        assert.equal(failure?.kind, 'crash', `${type} ${then}: ${failure?.message}`)
      }
    }
  }
  const plain = await run('claude', fake('Not logged in. Please run /login\n', 'process.exit(1)').bin)
  assert.equal(plain.failure?.kind, 'auth')
})

// ---------- commands in groups of their own ----------

// Runs like the shells of codex and claude: outside of the agent's group, deaf to SIGTERM.
const command = `const command = require('node:child_process').spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("up"); setInterval(() => {}, 1000)'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
command.stdout.once('data', () => PRINT); setInterval(() => {}, 1000)`
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
async function eventually(what: () => boolean) {
  for (let i = 0; i < 1000 && !what(); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(what())
}

test('abort also kills commands that left the group', async () => {
  const abort = new AbortController()
  let pid = 0
  const argv = [process.execPath, '-e', command.replace('PRINT', 'console.log(command.pid)')]
  for await (const event of drivers.command.run('a', { type: 'command', command: argv }, { dir: root, prompt: '', signal: abort.signal })) {
    if (event.type !== 'text') continue
    pid = Number(event.text)
    assert.ok(alive(pid))
    abort.abort()
  }
  assert.ok(pid)
  await eventually(() => !alive(pid))
})

test('the commands of an agent that was killed from outside die with it', async () => {
  const tool = `console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: process.pid + ' ' + command.pid } }] } }))`
  const cli = fake('', command.replace('PRINT', tool))
  let pid = 0
  const env = { BATON_BIN_CLAUDE: cli.bin }
  for await (const event of drivers.claude.run('a', { type: 'claude', env }, { dir: root, prompt: '', env: { BATON_TASK: 't' }, signal: new AbortController().signal })) {
    if (event.type !== 'tool') continue
    const [agent, child] = event.summary.split(' ').map(Number)
    pid = child
    void eventually(() => readFileSync(join(root, 'service', 'run', String(agent)), 'utf8').includes(`\n${child} `)).then(() => process.kill(agent, 'SIGKILL'))
  }
  assert.ok(pid)
  await eventually(() => !alive(pid))
})

test('an agent is still ours after the time zone has changed', async () => {
  const zone = process.env.TZ
  process.env.TZ = 'Asia/Tokyo'
  try {
    const agent = startProcess(['sh', '-c', 'trap "" TERM; echo up; sleep 30'], { cwd: root, env: process.env, killAfterMs: 100, tracked: true })
    await agent.lines.next()
    agent.watch()
    await eventually(() => readFileSync(join(root, 'service', 'run', String(agent.pid)), 'utf8').includes(`\n${agent.pid} `))
    process.env.TZ = 'America/New_York'
    agent.kill()
    assert.equal(((await agent.lines.next()).value as { signal: string }).signal, 'SIGKILL')
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
})

test('orphans are killed together with their commands, even when the agent itself is gone', async () => {
  const orphan = startProcess([process.execPath, '-e', command.replace('PRINT', 'console.log(command.pid)')], { cwd: root, env: process.env, tracked: true })
  const child = Number((await orphan.lines.next()).value)
  assert.ok(alive(child))
  assert.equal(reapOrphans(), 1)
  await eventually(() => !alive(child))
  await orphan.lines.next()

  const left = () => spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
  const [mine, stranger, old] = [left(), left(), left()]
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  const started = (pid: number) => spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).stdout.trim().replace(/\s+/g, ' ') + ' UTC'
  writeFileSync(join(root, 'service', 'run', String(gone)), `${Date.now()}\n${mine.pid} ${started(mine.pid!)}\n${stranger.pid} Thu Jan 1 00:00:00 2026 UTC`)
  writeFileSync(join(root, 'service', 'run', '1'), `1000\n${old.pid} ${started(old.pid!)}`)
  try {
    assert.equal(reapOrphans(), 1)
    await eventually(() => !alive(mine.pid!))
    assert.ok(alive(stranger.pid!) && alive(old.pid!))
    assert.deepEqual(readdirSync(join(root, 'service', 'run')), [])
  } finally {
    stranger.kill()
    old.kill()
  }
})

test('who of a program asks the gateway is known by its own headers', () => {
  assert.deepEqual(sessionOf({ 'x-opencode-session-id': 's2', 'x-opencode-parent-session-id': 's1', 'x-session-id': 's1' }), { id: 's2', parent: 's1' })
  assert.deepEqual(sessionOf({ 'x-opencode-session-id': 's1' }), { id: 's1' })
  assert.deepEqual([sessionOf({ 'x-session-id': 's1' }), sessionOf({})], [{}, {}], 'an unknown program is the agent itself')
})

// ---------- helpers and counting, on the recorded streams ----------

const patches = (events: AgentEvent[]) => of(events, 'helper').map(({ id, patch }) => ({ id, ...patch }))
const ofHelper = (events: AgentEvent[]) => events.flatMap(event => 'helper' in event && event.helper !== undefined && event.type !== 'spent' ? [[event.type, 'text' in event ? event.text : 'summary' in event ? event.summary : event.output, event.helper]] : [])

test('claude: a helper in the background, two results and one exact number', async () => {
  const cli = fake(fixture('claude-helper')), { events, failure } = await run('claude', cli.bin), id = 'aefcaa95f5007ad86'
  assert.equal(failure, undefined)
  assert.equal(cli.call().env.CLAUDE_CODE_FORWARD_SUBAGENT_TEXT, '1')
  assert.deepEqual(of(events, 'usage'), [{ type: 'usage', usage: { input: 500, output: 100, cached: 0 }, cost: 0.002 }])
  assert.deepEqual(patches(events).map(({ id, name, asked, state, result }) => [id, name, asked, state, result]), [
    [id, 'say hello', 'CHILDPROMPT say hello', 'working', undefined], [id, undefined, undefined, 'done', undefined], [id, undefined, undefined, 'done', 'child report: hello'],
  ])
  assert.deepEqual(ofHelper(events), [
    ['thought', 'child thinks about step 1 ', id], ['tool', 'echo hello-from-child', id], ['tool_end', 'hello-from-child', id],
    ['thought', 'child thinks about step 2 ', id], ['text', 'child report: hello', id],
  ])
  assert.deepEqual(of(events, 'text').filter(({ helper }) => !helper).map(({ text }) => text), ['main final: all done', 'main final: all done'])
  assert.equal(of(events, 'waits').length, 0, 'nobody waits for a helper in the background')
  const last = (helper?: string) => of(events, 'spent').findLast(event => event.helper === helper)!.spent
  assert.ok(last().about && last().tokens > 300 && last().tokens < 400, 'three answers of its own')
  assert.ok(last(id).tokens > 200 && last(id).tokens < 250, 'two answers of the helper, each read once')
})

test('claude: a session that goes on costs what this run has cost', async () => {
  const { events } = await run('claude', fake(fixture('claude-resumed')).bin, { resume: 'x' })
  assert.deepEqual(of(events, 'usage'), [{ type: 'usage', usage: { input: 100, output: 20, cached: 0 }, cost: 0.0004 }])
  const old = fixture('claude-resumed').replace(/,"model_usage_since_last_result":.*?\}\}/, '')
  assert.doesNotMatch(old, /since_last/)
  const usage = { type: 'usage', usage: { input: 100, output: 20, cached: 0 } }
  assert.deepEqual(of((await run('claude', fake(old).bin, { resume: 'x' })).events, 'usage'), [usage], 'the price of an older version is of the whole session')
  assert.deepEqual(of((await run('claude', fake(old).bin)).events, 'usage'), [{ ...usage, cost: 0.0024000000000000002 }])
})

test('claude: a helper that is waited for, a command in the background, a run cut off', async () => {
  const system = (subtype: string, more: object) => ({ type: 'system', subtype, ...more })
  const result = (id: string, content: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
  const { events, failure } = await run('claude', fake(jsonl(
    { type: 'assistant', message: { id: 'm', usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 99 }, content: [{ type: 'tool_use', id: 'c1', name: 'Agent', input: {} }] } },
    system('task_started', { task_id: 'h1', tool_use_id: 'c1', description: 'Поиск', subagent_type: 'Explore', task_type: 'local_agent' }),
    system('task_started', { task_id: 'b1', tool_use_id: 'c9', description: 'npm start', task_type: 'local_bash' }),
    system('task_notification', { task_id: 'b1', status: 'completed', summary: 'x' }),
    system('task_progress', { task_id: 'h1', last_tool_name: 'Read', description: 'Reading cart.ts' }),
    { type: 'assistant', parent_tool_use_id: 'c1', agent_id: 'h1', message: { content: [{ type: 'tool_use', id: 'c2', name: 'Agent', input: {} }] } },
    system('task_progress', { task_id: 'h1', last_tool_name: 'Read', description: 'Reading twice' }),
    system('task_started', { task_id: 'h2', tool_use_id: 'c2', description: 'Глубже', subagent_type: 'Explore', is_backgrounded: true }),
    { type: 'assistant', parent_tool_use_id: 'c2', agent_id: 'h2', is_api_error_message: true, message: { content: [{ type: 'text', text: 'API Error: 401 Unauthorized' }] } },
    system('task_notification', { task_id: 'h2', status: 'failed', summary: 'нет доступа' }),
    result('c1', 'Нашёл'),
  ), 'setTimeout(() => process.exit(1), 0)').bin)
  assert.deepEqual(patches(events).map(({ id, name, state, parent, result }) => [id, name, state, parent, result]), [
    ['h1', 'Поиск', 'working', undefined, undefined], ['h2', 'Глубже', 'working', 'h1', undefined], ['h2', undefined, 'failed', undefined, 'нет доступа'], ['h1', undefined, 'done', undefined, 'Нашёл'],
  ])
  assert.deepEqual(of(events, 'waits'), [{ type: 'waits', on: 'helpers', count: 1 }])
  assert.equal(failure?.kind, 'crash', 'the trouble of a helper is not that of the agent')
  assert.deepEqual(ofHelper(events).map(row => row.slice(0, 2)), [['tool', 'cart.ts'], ['tool_end', undefined], ['tool', '{}'], ['text', 'API Error: 401 Unauthorized']], 'its own words are better than the notes about it')
  assert.deepEqual([of(events, 'usage'), of(events, 'spent')[0]!.spent], [[], { tokens: 16, about: true }])
})

// Writes the recorded files of Codex as if they were written during this run.
const written = (home: string, ...files: [name: string, thread: string, from?: string][]) => {
  const now = new Date(), folder = join(home, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'))
  mkdirSync(folder, { recursive: true })
  const lines = files.map(([name, thread, from = '']) => [join(folder, `rollout-x-${thread}.jsonl`), fixture(name).split('\n').filter(line => line && line.slice(14, 38) >= from)])
  return `for (const [path, lines] of ${JSON.stringify(lines)}) fs.appendFileSync(path, lines.map(line => line.replace(/^\\{"timestamp":"[^"]+"/, '{"timestamp":"' + new Date().toISOString() + '"') + '\\n').join(''))`
}
const HOST = '01a2b0d2-83de-7e53-aaba-86dbba3462a0', HELPER = '01a2b0d2-8679-7770-b2c5-40ab2b1f00e4', HOST2 = '01a2b0d2-8e91-7593-9910-6b578f1dbe91', HELPER2 = '01a2b0d2-8fea-7173-bd44-0a2a8c0aa004'

test('codex: the helpers are counted, and a session that goes on is not counted twice', async () => {
  const CODEX_HOME = join(root, 'codex-files'), env = { CODEX_HOME }
  // Both runs of the agent are in one file; the first one ends with its fourth answer.
  const all = fixture('rollout-host').split('\n'), again = all.findIndex(line => line.includes('2026-12-26T05:29:39'))
  assert.ok(again > 0)
  const bare = await run('codex', fake(fixture('codex-helper')).bin, {}, { env })
  assert.deepEqual(of(bare.events, 'usage'), [{ type: 'usage', usage: { input: 400, output: 80, cached: 0 }, about: true, partial: true }], 'without files nobody knows what was before and what the helper has spent')
  assert.deepEqual(of(bare.events, 'waits'), [{ type: 'waits', on: 'helpers', count: 1 }])
  assert.deepEqual(patches(bare.events), [{ id: HELPER, mute: true, asked: 'CHILDPROMPT say hello', state: 'working' }, { id: HELPER, mute: true, state: 'done', result: 'child report: hello' }])
  assert.deepEqual(of(bare.events, 'thought').map(({ text }) => text).slice(0, 2), ['main thinks about step 1', 'main thinks about step 1'])

  const first = await run('codex', fake(fixture('codex-helper'), written(CODEX_HOME, ['rollout-helper', HELPER])).bin, {}, { env })
  const seen = patches(first.events)
  assert.deepEqual([seen.flatMap(({ state }) => state ?? []).at(-1), seen.some(({ name }) => name === 'Turing')], ['done', true], 'the file may come before the words of Codex or after them')

  rmSync(CODEX_HOME, { recursive: true, force: true })
  const day = written(CODEX_HOME)
  assert.ok(day)
  const now = new Date(), folder = join(CODEX_HOME, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'))
  writeFileSync(join(folder, `rollout-x-${HOST}.jsonl`), all.slice(0, again).map(line => line.replace(/"timestamp":"[^"]+"/, '"timestamp":"2020-01-01T00:00:00.000Z"')).join('\n') + '\n')
  const second = await run('codex', fake(fixture('codex-resumed'), written(CODEX_HOME, ['rollout-host', HOST, '2026-12-26T05:29:39'], ['rollout-helper', HELPER])).bin, { resume: HOST }, { env })
  assert.deepEqual(of(second.events, 'usage'), [{ type: 'usage', usage: { input: 300, output: 60, cached: 0 } }], '100 of its own and 200 of the helper')
})

test('codex: in the mode that says nothing of helpers they are found by the files', async () => {
  const CODEX_HOME = join(root, 'codex-silent')
  const files = written(CODEX_HOME, ['rollout-host-v2', HOST2], ['rollout-helper-v2', HELPER2])
  const { events } = await run('codex', fake(fixture('codex-helper-v2'), `${files}; setTimeout(() => {}, 1500)`).bin, {}, { env: { CODEX_HOME } })
  assert.deepEqual(patches(events).map(({ id, name, state, mute }) => [id, name, state, mute]), [[HELPER2, 'helper', 'working', undefined], [HELPER2, undefined, 'done', undefined]])
  assert.deepEqual(of(events, 'usage'), [{ type: 'usage', usage: { input: 400, output: 80, cached: 0 } }])
  assert.ok(of(events, 'spent').length)
})

test('opencode: helpers past the gateway are silent, and the sum is not the whole', async () => {
  const id = 'ses_d4f2e7f47ffeV5V9feZonq0UMF', cli = fake(fixture('opencode-helper'))
  const { events, failure } = await run('opencode', cli.bin)
  assert.equal(failure, undefined)
  assert.deepEqual(patches(events), [{ id, state: 'working', name: 'say hello', asked: 'CHILDPROMPT say hello', mute: true }, { id, state: 'done' }])
  assert.ok(events.findIndex(({ type }) => type === 'waits') < events.findIndex(event => event.type === 'helper' && event.patch.state === 'done'), 'it is ready when the agent goes on')
  assert.deepEqual(of(events, 'thought').length, 3)
  assert.deepEqual(of(events, 'spent').map(({ spent }) => spent), [120, 240, 360].map(tokens => ({ tokens, partial: true })))
  assert.deepEqual(of(events, 'usage'), [{ type: 'usage', usage: { input: 300, output: 60, cached: 0 }, cost: 0, partial: true }])
})

test('opencode: of several helpers the one that is not waited for any more has finished', async () => {
  const call = (id: string, output = `The subagent is working in the background (sessionID: ${id}).`) => ({ type: 'tool_use', part: { id: `c${id}`, tool: 'subagent', state: { status: 'completed', input: { description: id }, output } } })
  const wait = (...ids: string[]) => ({ type: 'background_wait', jobs: ids.map(id => ({ id, kind: 'subagent', title: id })) }), wake = { type: 'step_start', part: {} }
  const { events } = await run('opencode', fake(jsonl(call('ses_a'), call('ses_b'), wait('ses_a', 'ses_b'), wake, wait('ses_b'), call('ses_c', 'ses_c: готово'), { type: 'step_finish', part: { reason: 'stop', tokens: { input: 1 } } })).bin, {}, { model: 'baton/fast' })
  assert.deepEqual(patches(events).map(({ id, state, mute }) => [id, state, mute]), [
    ['ses_a', 'working', undefined], ['ses_b', 'working', undefined], ['ses_a', 'done', undefined], ['ses_c', 'working', undefined], ['ses_c', 'done', undefined], ['ses_b', 'done', undefined],
  ])
  assert.deepEqual(of(events, 'usage')[0]!.partial, undefined, 'the gateway counts them')
})

test('the tick comes while the program is silent, and loses no line', async () => {
  const { drive } = await import('../src/agents/process.ts')
  const code = `let i = 0; const next = () => { console.log(i); if (++i < 5) setTimeout(next, 60) }; next()`
  let ticks = 0
  const events: AgentEvent[] = []
  for await (const event of drive(() => ({ argv: [process.execPath, '-e', code] }), { type: 'command' }, { dir: root, prompt: '', signal: new AbortController().signal }, '', {
    line: text => ({ events: [{ type: 'text', text }] }), end: () => ({}),
    tick: { ms: 20, run: () => ++ticks === 1 ? [{ type: 'thought', text: '' }] : [] },
  })) events.push(event)
  assert.deepEqual(of(events, 'text').map(({ text }) => text), ['0', '1', '2', '3', '4'])
  assert.ok(ticks > 1)
  assert.equal(of(events, 'thought').length, 1, 'a tick without news says nothing')
})

test('claude: several helpers are waited for, and the number goes down with each that is ready', async () => {
  const call = (id: string, parent?: string) => [
    { type: 'assistant', ...(parent && { parent_tool_use_id: parent }), message: { content: [{ type: 'tool_use', id: `c${id}`, name: 'Agent', input: {} }] } },
    { type: 'system', subtype: 'task_started', task_id: id, tool_use_id: `c${id}`, description: id, subagent_type: 'Explore', task_type: 'local_agent' },
  ]
  const ready = (id: string) => [
    { type: 'system', subtype: 'task_notification', task_id: id, status: 'completed' },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `c${id}`, content: 'x' }] } },
  ]
  const { events } = await run('claude', fake(jsonl(...call('a'), ...call('b'), ...call('c'), ...call('deep', 'ca'), ...ready('deep'), ...ready('a'), ...ready('b'), ...ready('c'))).bin)
  assert.deepEqual(of(events, 'waits').map(({ count }) => count), [1, 2, 3, 2, 1])
})

test('claude: what was spent after the last exact number is counted when the run is cut off', async () => {
  const words = (id: string, tokens: number) => ({ type: 'assistant', message: { id, usage: { input_tokens: tokens }, content: [{ type: 'text', text: '' }] } })
  const result = { type: 'result', subtype: 'success', result: 'x', usage: { input_tokens: 100, output_tokens: 20 } }
  const usage = async (...lines: object[]) => of((await run('claude', fake(jsonl(...lines), 'setTimeout(() => process.exit(1), 0)').bin)).events, 'usage')[0]!
  const whole = await usage(words('m1', 90), result), cut = await usage(words('m1', 90), result, words('m2', 500))
  assert.deepEqual([whole.usage.input + whole.usage.output, whole.about], [120, undefined])
  assert.deepEqual([cut.usage.input + cut.usage.output, cut.about], [620, true])
})

test('opencode: a helper that has failed is not lost from sight, and its answer may speak of the background', async () => {
  const call = (id: string, state: object) => ({ type: 'tool_use', part: { id: `c${id}`, tool: 'subagent', state: { input: { description: id }, ...state } } })
  const { events } = await run('opencode', fake(jsonl(
    call('ses_a', { status: 'error', error: 'нет доступа', metadata: { metadata: { sessionID: 'ses_a' } } }),
    call('ses_b', { status: 'completed', output: 'ses_b: The job runs in the background now' }),
    call('ses_c', { status: 'completed', output: 'It is in the background', metadata: { metadata: { sessionID: 'ses_c', status: 'completed' } } }),
    call('ses_d', { status: 'completed', output: 'x', metadata: { metadata: { sessionID: 'ses_d', status: 'running' } } }),
    call('none', { status: 'error', error: 'bad arguments' }), { type: 'text', part: { text: 'ok' } },
  )).bin, {}, { model: 'baton/fast' })
  const seen = patches(events).map(({ id, state, result }) => [id, state, result])
  assert.deepEqual(seen.slice(0, 7), [
    ['ses_a', 'working', undefined], ['ses_a', 'failed', 'нет доступа'], ['ses_b', 'working', undefined], ['ses_b', 'done', 'ses_b: The job runs in the background now'],
    ['ses_c', 'working', undefined], ['ses_c', 'done', 'It is in the background'], ['ses_d', 'working', undefined],
  ])
  assert.ok(!seen.some(([id]) => id === undefined || id === 'none'))
})
