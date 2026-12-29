import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { codexToml } from '../src/setup/agents.ts'

const CLI = join(import.meta.dirname, '../src/cli.ts')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-agents-')))
after(() => rmSync(root, { recursive: true, force: true }))

// Stands in for "claude mcp": the real one changes the same file under its own lock.
const CLAUDE = `#!${process.execPath}
const fs = require('fs'), file = process.env.HOME + '/.claude.json'
const [, verb, , , name, value] = process.argv.slice(2)
const all = JSON.parse(fs.readFileSync(file, 'utf8'))
if (verb === 'remove') delete all.mcpServers[name]
else (all.mcpServers ??= {})[name] = JSON.parse(value)
fs.writeFileSync(file, JSON.stringify(all))
`

const FILES = {
  '.claude/settings.json': '{"model":"haiku","hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"mine"}]}]}}',
  '.claude.json': '{"mcpServers":{"x":{"command":"y"}}}',
  '.codex/hooks.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"mine"}]}]}}',
  '.codex/config.toml': '# мои настройки\nmodel = "m"\n\n[mcp_servers.old]\ncommand = "x"\n',
  '.config/opencode/opencode.json': '{"mcp":{"old":{"type":"local","command":["true"]}}}',
}

function sandbox(files: Partial<typeof FILES> = FILES) {
  const home = mkdtempSync(join(root, "it's-"))
  mkdirSync(join(home, 'bin'))
  writeFileSync(join(home, 'bin/claude'), CLAUDE)
  chmodSync(join(home, 'bin/claude'), 0o755)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(home, name, '..'), { recursive: true })
    writeFileSync(join(home, name), text)
  }
  const setup = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'setup', 'agents', ...args], { encoding: 'utf8', env: { PATH: `${home}/bin:/usr/bin:/bin`, HOME: home } })
    return { status, output: stdout + stderr }
  }
  const read = (name: string) => readFileSync(join(home, name), 'utf8')
  return { home, setup, read, json: (name: string) => JSON.parse(read(name)) }
}

test('all three clients get the tools, the skill and the guard, and lose only them on removal', () => {
  const { home, setup, read, json } = sandbox()
  const first = setup()
  assert.equal(first.status, 0, first.output)
  assert.match(first.output, /\/hooks/)

  const { hooks } = json('.claude/settings.json')
  assert.equal(hooks.PreToolUse[0].hooks[0].command, 'mine')
  assert.deepEqual(Object.keys(hooks).sort(), ['PreSkillShellCommand', 'PreToolUse', 'SessionStart', 'UserPromptSubmit'])
  // A failure may stop an action, but never the conversation.
  assert.deepEqual([hooks.PreToolUse[1].matcher, hooks.PreToolUse[1].hooks[0].onFailure, hooks.PreSkillShellCommand[0].hooks[0].onFailure], ['*', 'block', 'block'])
  assert.deepEqual([hooks.UserPromptSubmit[0].hooks[0].onFailure, hooks.SessionStart[0].hooks[0].onFailure], [undefined, undefined])
  const { baton, x } = json('.claude.json').mcpServers
  assert.deepEqual([baton.args, baton.alwaysLoad, x], [['mcp'], true, { command: 'y' }])

  const codex = json('.codex/hooks.json').hooks
  assert.deepEqual(Object.keys(codex).sort(), ['PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit'])
  assert.deepEqual([codex.PreToolUse[0].matcher, codex.PreToolUse[0].hooks[0].onFailure], ['*', undefined])
  assert.match(read('.codex/config.toml'), /^# мои настройки\nmodel = "m"\n\n\[mcp_servers\.old\]\ncommand = "x"\n\n\[mcp_servers\.baton\]\n/)

  const { mcp } = json('.config/opencode/opencode.json')
  assert.deepEqual([mcp.servers.baton.codemode, mcp.old.type], [false, 'local'])
  assert.equal(realpathSync(join(home, '.claude/skills/baton')), join(home, '.agents/skills/baton'))
  assert.match(read('.claude/skills/baton/SKILL.md'), /^---\nname: baton\n/)

  assert.match(setup().output, /Всё уже подключено/)

  const removed = setup('--remove')
  assert.equal(removed.status, 0, removed.output)
  for (const name of ['.claude/settings.json', '.claude.json', '.codex/hooks.json', '.config/opencode/opencode.json'] as const) assert.deepEqual(json(name), JSON.parse(FILES[name]), name)
  assert.equal(read('.codex/config.toml'), FILES['.codex/config.toml'])
  for (const name of ['.claude/skills/baton', '.agents/skills/baton', '.config/baton/guard.sh', '.config/opencode/plugins/baton-guard.js']) {
    assert.equal(lstatSync(join(home, name), { throwIfNoEntry: false }), undefined, name)
  }
  assert.ok(readdirSync(join(home, '.codex')).some(name => name.startsWith('config.toml.bak-baton-')))
})

test('removal leaves nothing of ours, also after an update, and does not touch what was never connected', () => {
  const files = { '.claude/settings.json': '{"model":"x"}', '.codex/config.toml': 'a = """\nA\n\n\n\nB"""\n' }
  const { home, setup, read, json } = sandbox(files)
  assert.match(setup('--remove').output, /Убирать нечего/)
  assert.equal(read('.claude/settings.json'), files['.claude/settings.json'])
  setup()
  const ours = ['.agents/skills/baton/SKILL.md', '.config/baton/guard.sh']
  for (const name of ours) writeFileSync(join(home, name), 'старая версия')
  setup()
  setup('--remove')
  assert.deepEqual(json('.claude/settings.json'), { model: 'x' })
  assert.equal(read('.codex/config.toml'), files['.codex/config.toml'])
  assert.ok(!existsSync(join(home, '.codex/hooks.json')))
  assert.ok(!existsSync(join(home, '.agents/skills/baton')))
  assert.deepEqual(readdirSync(join(home, '.config/baton')), [])
})

test('the guard is not put where the tools could not be', () => {
  const { home, setup, read } = sandbox({ '.codex/config.toml': 'mcp_servers = { x = { command = "y" } }\n' })
  for (let i = 0; i < 2; i++) assert.match(setup().output, /codex: .*mcp_servers/)
  assert.equal(read('.codex/config.toml'), 'mcp_servers = { x = { command = "y" } }\n')
  assert.ok(!existsSync(join(home, '.codex/hooks.json')))
  assert.ok(!existsSync(join(home, '.claude')), 'a client that is not installed gets no folder')
})

test('the installed hook works from any folder and survives the loss of its script', () => {
  const { home, setup, json } = sandbox()
  setup()
  const app = join(home, 'app')
  mkdirSync(app)
  writeFileSync(join(home, '.config/baton/managed'), `${app}\n`)
  const { command } = json('.codex/hooks.json').hooks.PreToolUse[0].hooks[0]
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd: app, tool_name: 'Bash', tool_input: { command: 'npm test' } })
  const run = () => spawnSync('/bin/sh', ['-c', command], { input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home } })
  assert.match(run().stdout, /"deny"/)
  rmSync(join(home, '.config/baton/guard.sh'))
  const { status, stdout } = run()
  assert.deepEqual([status, stdout], [0, ''])
})

test('a client that is not installed is skipped, and a broken file of one does not stop the others', () => {
  const { home, setup, json } = sandbox({ '.codex/hooks.json': '{ broken', '.config/opencode/opencode.json': '{}' })
  const { status, output } = setup()
  assert.equal(status, 1)
  assert.match(output, /codex: /)
  assert.ok(!existsSync(join(home, '.claude/settings.json')))
  assert.ok(json('.config/opencode/opencode.json').mcp.servers.baton)
})

test('codex: only our table is cut out, whatever Codex has put around it', () => {
  const text = '[a]\nx = 1\n\n[mcp_servers.baton]\ncommand = "old"\n\n[mcp_servers.baton.tools.baton_stop]\napproval_mode = "approve"\n[projects."/x"]\ntrust_level = "trusted"\n'
  assert.equal(codexToml(text, undefined), '[a]\nx = 1\n\n[projects."/x"]\ntrust_level = "trusted"\n')
  const mixed = '[a]\nx = 1\n\n[mcp_servers.baton]\ncommand = "old"\n\nstartup_timeout_sec = 5\n\n# про проект\n[b]\ny = """\n\n\n\n"""\n'
  assert.equal(codexToml(mixed, undefined), '[a]\nx = 1\n\n# про проект\n[b]\ny = """\n\n\n\n"""\n')
  assert.equal(codexToml('', '[mcp_servers.baton]\nx = 1'), '[mcp_servers.baton]\nx = 1\n')
})

test('opencode: the plugin refuses an edit, frees the owner\'s "сделай сам" and does not trust the words of a subagent', async () => {
  const { home, setup } = sandbox()
  setup()
  const app = join(home, 'app')
  mkdirSync(app)
  writeFileSync(join(home, '.config/baton/managed'), `${app}\n`)
  const { default: plugin } = await import(pathToFileURL(join(home, '.config/opencode/plugins/baton-guard.js')).href)
  const hooks: Record<string, (event: any) => Promise<void>> = {}
  const hook = async (name: string, run: (event: any) => Promise<void>) => { hooks[name] = run }
  const sessions: Record<string, object> = { main: { id: 'main', location: { directory: app } }, child: { id: 'child', parentID: 'main', location: { directory: app } } }
  await plugin.setup({ session: { hook, get: async ({ sessionID }: { sessionID: string }) => sessions[sessionID] }, tool: { hook } })

  const say = (sessionID: string, text: string) => hooks.prompt({ sessionID, prompt: { text } })
  const edit = (sessionID: string) => hooks['execute.before']({ sessionID, tool: 'edit', input: { path: 'a.ts' } })
  const task = process.env.BATON_TASK
  delete process.env.BATON_TASK
  try {
    await say('main', 'почини')
    await assert.rejects(edit('main'), /baton_submit/)
    const event = { sessionID: 'main', system: [] as { text: string }[] }
    await hooks.context(event)
    assert.match(event.system[0].text, /baton_submit/)
    await say('child', 'сделай сам')
    await assert.rejects(edit('child'), /baton_submit/)
    await say('main', 'сделай сам')
    await edit('main')
    await say('child', 'поправь файл')
    await edit('child')
    await hooks['execute.before']({ sessionID: 'unknown', tool: 'edit', input: { path: join(home, 'other/a.ts') } })
    process.env.BATON_TASK = 't1'
    await say('main', 'почини')
    await edit('main')
  } finally {
    if (task === undefined) delete process.env.BATON_TASK
    else process.env.BATON_TASK = task
  }
})
