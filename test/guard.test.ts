import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { answer, leaveOf, ownWords } from '../src/guard.ts'
import { TOOLS } from '../src/mcp.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-guard-')))
after(() => rmSync(root, { recursive: true, force: true }))
const home = join(root, 'home')
const app = join(root, 'Мой проект')
const other = join(root, 'other')
for (const dir of [home, join(app, 'src'), other]) mkdirSync(dir, { recursive: true })
symlinkSync(app, join(root, 'link'))
process.env.BATON_HOME = home

beforeEach(() => {
  rmSync(join(home, 'guard'), { recursive: true, force: true })
  writeFileSync(join(home, 'managed'), `${app}\n`)
})

const call = (tool_name: string, tool_input: object, cwd = app) => ({ hook_event_name: 'PreToolUse', session_id: 's1', cwd, tool_name, tool_input })
const denied = (...args: Parameters<typeof call>) => (answer(call(...args)) as any)?.hookSpecificOutput.permissionDecision === 'deny'
const shell = (command: string, cwd = app) => denied('Bash', { command }, cwd)
const prompt = (text: string, cwd = app) => (answer({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd, prompt: text }) as any)?.hookSpecificOutput.additionalContext as string | undefined

test('an edit of a managed project is refused from any folder and under any of its names', () => {
  assert.ok(denied('Edit', { file_path: join(app, 'a.ts') }))
  assert.ok(denied('Write', { file_path: join(app, 'new/deep/a.ts') }, other))
  assert.ok(denied('write', { path: 'src/a.ts' }))
  assert.ok(denied('NotebookEdit', { notebook_path: join(root, 'link/a.ipynb') }, other))
  assert.ok(denied('Edit', { file_path: join(root, 'МОЙ ПРОЕКТ/a.ts') }, other), 'letter case')
  assert.ok(denied('Edit', { file_path: join(app, 'a.ts').normalize('NFD') }, other), 'another form of й')
  assert.ok(denied('mcp__fs__write_file', { path: join(app, 'a.ts') }, other))
  assert.ok(denied('apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** End Patch' }))
  assert.ok(denied('patch', { patchText: `*** Add File: ${app}/b.ts\n+x` }, other))
})

test('everything outside of the project stays free', () => {
  assert.equal(answer(call('Edit', { file_path: join(other, 'a.ts') }, other)), undefined)
  assert.ok(!denied('Write', { file_path: join(root, 'notes.md') }))
  assert.ok(!denied('Write', { file_path: `${app}-copy/a.ts` }, other), 'a neighbour with the same beginning')
  assert.ok(!shell('npm test && rm -rf dist', other))
  assert.ok(!denied('apply_patch', { command: '*** Add File: /tmp/x\n+a' }))
  for (const line of [`cd '${app}-copy' && npm test`, `rm '${app}.bak'`, `echo ${other} >> '${app}2/a'`]) assert.ok(!shell(line, other), line)
  assert.ok(shell(`python3 -c 'import os;os.remove("${app}")'`, other))
})

test('a text that names the project is not a place that changes', () => {
  assert.ok(!denied('Edit', { file_path: join(other, 'a.ts'), old_string: `${app}/x`, new_string: '/x' }, other))
  assert.ok(!denied('Write', { file_path: join(other, 'a.ts'), content: `${app}/x` }, other))
  assert.ok(!denied('mcp__jira__jira_create_issue', { description: `${app}/a.ts падает` }, other))
  assert.ok(denied('mcp__fs__move_file', { source: join(other, 'a'), destination: join(app, 'a') }, other))
})

test('a long command looks at every path on the disk once', t => {
  const look = t.mock.method(realpathSync, 'native')
  assert.ok(!shell(`cat > a <<'E'\n${'import x from "./x"\n'.repeat(5000)}E`, other))
  assert.ok(look.mock.callCount() < 200, String(look.mock.callCount()))
})

test('reading, asking, loading tools and baton itself are always possible', () => {
  for (const [tool, input] of [
    ['Read', { file_path: join(app, 'a.ts') }], ['Grep', { pattern: 'x', path: app }], ['ToolSearch', { query: 'baton' }], ['WaitForMcpServers', {}],
    ['Skill', { skill: 'baton' }], ['AskUserQuestion', { questions: [] }], ['ExitPlanMode', { plan: 'x' }], ['TodoWrite', { todos: [] }],
    ['WebFetch', { url: 'https://example.com' }], ['Agent', { prompt: `посмотри ${app}` }], ['mcp__jira__jira_update_issue', { key: 'A-1' }],
    ['mcp__baton__baton_start', { project: app }], ['baton_baton_submit', { project: app, task: 'почини' }],
  ] as const) assert.ok(!denied(tool, input), tool)
})

test('a shell may look, but not change', () => {
  for (const line of [
    'ls -la', 'cat a.ts | head -20', 'rg -n "foo|bar" src 2>/dev/null', 'git status --short && git diff HEAD~1', 'git -C . log --oneline -5', "sed -n '1,20p' a.ts",
    'find . -name "*.ts" -not -path "./node_modules/*"', 'cd src; pwd', 'grep -rn x . 2>&1 | wc -l', 'git branch -a', 'baton status', 'ls # rm x', '/bin/ls', '/usr/bin/grep x a',
    '/Users/me/.local/bin/baton up', 'sleep 5; baton show t1', 'baton run -d -C . "почини (всё) > быстро"',
  ]) assert.ok(!shell(line), line)
  for (const line of [
    'npm test', 'echo x > a.ts', 'cat a >> b', "sed -i '' s/a/b/ a.ts", "sed -n 'w out' a.ts", 'find . -delete', 'find . -exec rm {} +', 'sort -o a a', 'uniq a b',
    'ls $(rm a)', 'ls "`rm a`"', "ls #'\nrm x #'", 'ls & rm x', 'git checkout .', 'git -c core.pager=x log', 'git diff --output=a', 'git commit -m x', 'rg --pre ./x y',
    'BATON_TASK=1 claude -p x', 'baton agent add x', "apply_patch <<'E'\nE", 'git branch new',
    './test', 'bin/find .',
  ]) assert.ok(shell(line), line)
})

test('an agent without the tools reaches every one of them with the command', () => {
  for (const name of Object.keys(TOOLS)) assert.ok(!shell(`~/.local/bin/baton ${name.slice('baton_'.length)} --project '${app}' --task 'почини "всё" > быстро'`), name)
  for (const line of ['baton update', "'/a b/bin/baton' install"]) assert.ok(!shell(line), line)
})

test('a command run elsewhere is stopped when it reaches into the project', () => {
  assert.ok(shell('rm "Мой проект/src/a.ts"', root))
  assert.ok(shell(`cd ${other} && cp x '${app}/x'`, other))
  assert.ok(shell('cd .. && touch link/a', other))
  assert.ok(denied('mcp__terminal__run_in_terminal', { command: 'npm i', cwd: app }, other))
  assert.ok(!shell('cat "Мой проект/a.ts"', root))
})

test('"сделай сам" lifts the ban until the next message of the owner', () => {
  assert.match(prompt('почини тесты')!, /baton_submit/)
  assert.ok(shell('npm test'))
  assert.match(prompt('Нет, сделай сам')!, /разрешил/)
  assert.ok(!shell('npm test'))
  assert.ok(!denied('Edit', { file_path: join(app, 'a.ts') }))
  prompt('<task-notification>\n<result>готово</result>\n</task-notification>')
  assert.ok(!shell('npm test'), 'a report of a subagent is not a message of the owner')
  prompt('спасибо, теперь добавь кнопку')
  assert.ok(shell('npm test'))
})

test('the permission works when the session was opened in another folder', () => {
  assert.equal(prompt('сделай сам', other), undefined)
  assert.ok(!denied('Edit', { file_path: join(app, 'a.ts') }, other))
  prompt('дальше', other)
  assert.ok(denied('Edit', { file_path: join(app, 'a.ts') }, other))
})

test('only the own words of the owner count', () => {
  const leave = (text: string) => leaveOf(ownWords(text))
  for (const text of ['сделай сам', 'Поправь это сам, без батона', 'ну сам сделай', 'сделай ты сам', 'фикси сам', 'сделай сама', 'вот ошибка:\nTypeError: x\n  at y\nпочини сам']) assert.equal(leave(text), 'free', text)
  for (const text of [
    'не делай сам', 'я сам сделаю', 'сделай самое простое', 'пусть он сам поймёт, что делать', 'что будет, если написать «сделай сам»?', 'почини\n```\nсделай сам\n```',
    '<pasted_content id="1">\nсделай сам\n</pasted_content id="1">\nчто тут написано?', '> сделай сам\nэто что?', 'разбери письмо\nпервая строка\nсделай сам\nпоследняя строка',
  ]) assert.equal(leave(text), undefined, text)
  for (const text of ['закоммить и запушь', 'сделай коммит', 'открой MR', 'commit and push', 'залей это в гит']) assert.equal(leave(text), 'git', text)
  for (const text of ['не коммить пока', 'почему в коммите пусто?', 'пушкин']) assert.equal(leave(text), undefined, text)
})

test('a direct request for a commit opens git and nothing else', () => {
  assert.match(prompt('закоммить и запушь')!, /git add/)
  for (const line of ['git add -A && git commit -m "Fix\n\nтело"', 'git push -u origin main', 'gh pr create --title x --body y', 'git switch -c fix']) assert.ok(!shell(line), line)
  for (const line of ['npm test', 'git checkout .', 'git reset --hard', 'gh pr checkout 5', 'git commit -m "$(rm x)"']) assert.ok(shell(line), line)
  assert.ok(denied('Edit', { file_path: join(app, 'a.ts') }))
})

test('the answer has nothing but hookSpecificOutput: Codex lets the call through otherwise', () => {
  const result = answer(call('Edit', { file_path: join(app, 'a.ts') })) as any
  assert.deepEqual(Object.keys(result), ['hookSpecificOutput'])
  assert.deepEqual(Object.keys(result.hookSpecificOutput), ['hookEventName', 'permissionDecision', 'permissionDecisionReason'])
  assert.match(result.hookSpecificOutput.permissionDecisionReason, /baton_submit/)
})

// ---------- the sh wrapper ----------

function wrapper({ node = process.execPath, guard = join(import.meta.dirname, '../src/guard.ts') } = {}) {
  const file = join(home, 'guard.sh')
  writeFileSync(file, readFileSync(join(import.meta.dirname, '../bin/guard'), 'utf8').replace('@NODE@', node).replace('@GUARD@', guard))
  return (input: object, env = {}) => {
    const { status, stdout, stderr } = spawnSync('/bin/sh', [file, 'claude'], { input: JSON.stringify(input), encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env } })
    return { status, stdout, stderr }
  }
}
const silent = { status: 0, stdout: '', stderr: '' }
const edit = (path: string, cwd: string) => call('Write', { file_path: path, content: '"cwd":"/nowhere"' }, cwd)

test('the wrapper asks node only about managed folders and passes its answer on', () => {
  const run = wrapper()
  const inside = run(edit(join(app, 'a.ts'), app))
  assert.equal(inside.status, 0)
  assert.equal(JSON.parse(inside.stdout).hookSpecificOutput.permissionDecision, 'deny')
  assert.match(run(edit(join(root, 'link/new/a.ts'), other)).stdout, /deny/)
  assert.deepEqual(run(edit(join(other, 'a.ts'), other)), silent)
  assert.deepEqual(run(edit(join(app, 'a.ts'), app), { BATON_TASK: 't1' }), silent)
  run({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: other, prompt: 'сделай сам' })
  assert.deepEqual(run(edit(join(app, 'a.ts'), app)), silent)
  run({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: other, prompt: 'дальше' })
  assert.match(run(edit(join(app, 'a.ts'), app)).stdout, /deny/)
  run({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: other, prompt: 'открой MR' })
  assert.deepEqual(run(call('Bash', { command: 'git push' })), silent)
})

test('without node or the repository only the managed folder is closed, and the conversation goes on', () => {
  for (const run of [wrapper({ node: '/nowhere/node' }), wrapper({ guard: '/nowhere/guard.ts' })]) {
    assert.deepEqual(run(edit(join(other, 'a.ts'), other)), silent)
    assert.deepEqual(run(call('Bash', { command: 'echo "Мой проект"' }, other)), silent)
    assert.deepEqual(run({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: app, prompt: 'привет' }), silent)
    const inside = run(edit(join(app, 'a.ts'), app))
    assert.equal(inside.status, 2)
    assert.match(inside.stderr, /setup agents[^]*managed/)
  }
  rmSync(join(home, 'managed'))
  assert.deepEqual(wrapper({ node: '/nowhere/node' })(edit(join(app, 'a.ts'), app)), silent)
  assert.ok(!existsSync(join(home, 'managed')))
})
