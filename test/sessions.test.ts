import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { latestSession } from '../src/agents/sessions.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'baton-sessions-')))
const dir = join(root, 'my.project')
mkdirSync(dir)
process.env.BATON_HOME = root
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude')
process.env.CODEX_HOME = join(root, 'codex')
after(() => rmSync(root, { recursive: true, force: true }))

const at = '2026-12-24T10:00:00.000Z'
const jsonl = (...lines: object[]) => lines.map(line => JSON.stringify(line)).join('\n') + '\n'
function write(path: string, text: string, age = 0) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
  const time = new Date(Date.now() - age * 1000)
  utimesSync(path, time, time)
}

test('nothing to read', () => {
  assert.equal(latestSession('claude', dir), undefined)
  assert.equal(latestSession('codex', dir), undefined)
  assert.equal(latestSession('claude', dir, '../../x'), undefined)
})

test('claude: the latest interactive session, without noise', () => {
  const folder = join(root, 'claude/projects', dir.replace(/[^a-zA-Z0-9]/g, '-'))
  const line = (type: string, content: unknown, extra: object = {}) => ({ type, timestamp: at, entrypoint: 'cli', message: { content }, ...extra })
  write(join(folder, 'mine.jsonl'), jsonl(
    line('user', 'first'),
    line('user', '<system-reminder>\nnoise\n</system-reminder>fix the bug'),
    line('assistant', [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'looking' }]),
    line('assistant', [{ type: 'tool_use', name: 'Read', input: { file_path: '/a.ts' } }]),
    line('user', [{ type: 'tool_result', content: 'no such file', is_error: true }]),
    line('user', '<command-name>/clear</command-name>'),
    line('user', 'meta', { isMeta: true }),
    line('user', 'side', { isSidechain: true }),
    line('user', 'from a task', { origin: { kind: 'task-notification' } }),
  ) + '{"type":"user","broken', 100)
  write(join(folder, 'headless.jsonl'), jsonl(line('user', 'baton leg', { entrypoint: 'sdk-cli' })))

  const found = latestSession('claude', dir)!
  assert.equal(found.id, 'mine')
  assert.equal(found.prompt, 'fix the bug')
  assert.deepEqual(found.entries.map(entry => [entry.kind, entry.text]), [
    ['user', 'first'], ['user', 'fix the bug'], ['text', 'looking'], ['tool', 'Read: /a.ts'], ['tool_end', 'ошибка: no such file'],
  ])
  assert.equal(found.entries[0].at, Date.parse(at))
  assert.equal(latestSession('claude', dir, 'headless')!.prompt, 'baton leg')
})

test('claude: a huge file is read from the end and the prompt is still found', () => {
  const folder = join(root, 'claude/projects', dir.replace(/[^a-zA-Z0-9]/g, '-'))
  const reply = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  write(join(folder, 'big.jsonl'), jsonl(
    { type: 'user', message: { content: 'the task' } },
    reply('я'.repeat(400_000)),
    ...Array.from({ length: 300 }, (_, index) => reply(`step ${index}`)),
  ))
  const found = latestSession('claude', dir, 'big')!
  assert.equal(found.prompt, 'the task')
  assert.equal(found.entries.length, 200)
  assert.equal(found.entries.at(-1)!.text, 'step 299')
})

test('codex: interactive session of this folder', () => {
  const folder = join(root, 'codex/sessions/2026/12/24')
  const line = (type: string, payload: object) => ({ type, timestamp: at, payload })
  const message = (role: string, text: string) => line('response_item', { type: 'message', role, content: [{ text }] })
  const meta = (id: string, cwd: string, originator = 'codex-tui') => line('session_meta', { id, cwd, originator, thread_source: 'user' })
  write(join(folder, 'rollout-a-own.jsonl'), jsonl(
    meta('own', dir),
    message('developer', 'rules'),
    message('user', '# AGENTS.md instructions'),
    message('user', 'add a test'),
    line('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'add a test' }] } }),
    line('response_item', { type: 'function_call', name: 'shell', arguments: '{"command":["ls","-a"]}' }),
    line('response_item', { type: 'function_call_output', output: 'a\nb' }),
    line('response_item', { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch' }),
    message('assistant', 'done'),
  ), 100)
  write(join(folder, 'rollout-b-exec.jsonl'), jsonl(meta('exec', dir, 'codex_exec'), message('user', 'leg')), 50)
  write(join(folder, 'rollout-c-other.jsonl'), jsonl(meta('other', root), message('user', 'elsewhere')))

  const found = latestSession('codex', dir)!
  assert.equal(found.id, 'own')
  assert.equal(found.prompt, 'add a test')
  assert.deepEqual(found.entries.map(entry => [entry.kind, entry.text]), [
    ['user', 'add a test'], ['tool', 'shell: ls -a'], ['tool_end', 'a\nb'], ['tool', 'apply_patch: *** Begin Patch'], ['text', 'done'],
  ])
  assert.equal(latestSession('codex', dir, 'exec')!.prompt, 'leg')
})

test('opencode: list and export of the CLI', () => {
  const bin = join(root, 'opencode')
  const listed = [{ id: 'ses_other', directory: root, updated: 3 }, { id: 'ses_mine', directory: dir, updated: 2 }]
  const exported = { messages: [
    { type: 'user', time: { created: 5 }, text: 'do the thing' },
    { type: 'assistant', time: { created: 6 }, content: [
      { type: 'reasoning', text: 'hm' },
      { type: 'tool', name: 'grep', state: { status: 'completed', input: { pattern: 'x', path: 'src' }, content: [{ type: 'text', text: 'found' }] } },
      { type: 'text', text: 'ok' },
    ] },
    { type: 'idle' },
  ] }
  writeFileSync(bin, `#!${process.execPath}
process.stdout.write(JSON.stringify(process.argv[3] === 'list' ? ${JSON.stringify(listed)} : ${JSON.stringify(exported)}))
`)
  chmodSync(bin, 0o755)
  process.env.BATON_BIN_OPENCODE = bin
  const found = latestSession('opencode', dir)!
  assert.equal(found.id, 'ses_mine')
  assert.equal(found.prompt, 'do the thing')
  assert.deepEqual(found.entries.map(entry => [entry.kind, entry.text]), [['user', 'do the thing'], ['tool', 'grep: x'], ['tool_end', 'found'], ['text', 'ok']])
  process.env.BATON_BIN_OPENCODE = join(root, 'absent')
  assert.equal(latestSession('opencode', dir), undefined)
})
