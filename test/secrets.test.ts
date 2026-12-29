import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { paths } from '../src/paths.ts'
import { redact, redactAnswer, rememberSecrets, resolveSecret } from '../src/secrets.ts'

const home = mkdtempSync(join(tmpdir(), 'baton-secrets-'))
process.env.HOME = home

test('BATON_HOME moves everything and is read on every call', () => {
  delete process.env.BATON_HOME
  assert.equal(paths().config, join(home, '.config/baton/config.json'))
  assert.equal(paths().db, join(home, '.local/share/baton/baton.db'))
  process.env.BATON_HOME = join(home, 'b')
  assert.deepEqual([paths().config, paths().db, paths().keys], [join(home, 'b/config.json'), join(home, 'b/baton.db'), join(home, 'b/keys')])
})

test('a raw key is refused without being quoted', () => {
  assert.throws(() => resolveSecret('sk-raw-value-123456'), { message: 'unknown secret reference' })
})

test('env and file references', () => {
  process.env.BATON_TEST_KEY = 'env-value-1'
  assert.equal(resolveSecret('env:BATON_TEST_KEY'), 'env-value-1')
  assert.equal(resolveSecret('env:BATON_TEST_ABSENT'), undefined)
  writeFileSync(join(home, 'key'), 'file-value-1\n')
  assert.equal(resolveSecret('file:~/key'), 'file-value-1')
  writeFileSync(join(home, 'key'), 'file-value-2\n')
  assert.equal(resolveSecret(`file:${join(home, 'key')}`), 'file-value-2', 'a replaced key works at once')
  assert.equal(resolveSecret('file:~/absent'), undefined)
})

test('opencode references: both layouts, substitutions, a missing file, the last good version of a broken one', () => {
  assert.equal(resolveSecret('opencode:a'), undefined)
  mkdirSync(join(home, '.config/opencode'), { recursive: true })
  const file = join(home, '.config/opencode/opencode.json')
  writeFileSync(file, `{ // comment
    "providers": { "a": { "settings": { "apiKey": "value-of-a" } } },
    "provider": { "b": { "options": { "apiKey": "value-of-b" } }, "c": { "options": { "apiKey": "{env:BATON_TEST_KEY}" } } },
  }`)
  assert.equal(resolveSecret('opencode:a'), 'value-of-a')
  assert.equal(resolveSecret('opencode:b'), 'value-of-b')
  assert.equal(resolveSecret('opencode:c'), 'env-value-1')
  assert.equal(resolveSecret('opencode:d'), undefined)
  for (const broken of ['{ broken', '']) {
    writeFileSync(file, broken)
    assert.equal(resolveSecret('opencode:a'), 'value-of-a')
  }
  rmSync(file)
  assert.equal(resolveSecret('opencode:a'), 'value-of-a')
  writeFileSync(file, '{ "provider": { "a": { "options": { "apiKey": "replaced-1" } } } }')
  assert.equal(resolveSecret('opencode:a'), 'replaced-1')
  assert.equal(resolveSecret('opencode:b'), undefined)
})

test('keys nobody has used yet are hidden too', () => {
  const file = join(home, '.config/opencode/opencode.json')
  writeFileSync(file, '{ "providers": { "a": { "settings": { "apiKey": "rare-value-1" } }, "b": { "settings": { "apiKey": "other-value-2" } }, "c": { "settings": { "apiKey": "ollama" } } } }')
  writeFileSync(join(home, 'hub'), 'hub-value-3\n')
  const text = 'rare-value-1 hub-value-3 other-value-2 ollama'
  assert.equal(redact(text), text)
  const provider = { type: 'openai' as const, baseUrl: 'http://x', models: {} }
  rememberSecrets({ providers: { a: { ...provider, key: 'opencode:a' }, d: provider }, hub: { url: 'http://x', token: 'file:~/hub' } } as any)
  assert.equal(redact(text), '[скрыто] [скрыто] [скрыто] ollama')
})

test('redact hides issued and key-like values and keeps prose', () => {
  process.env.BATON_TEST_KEY = 'plain.looking+value'
  resolveSecret('env:BATON_TEST_KEY')
  for (const secret of ['plain.looking+value', 'sk-ant-api03-abcdefgh', 'ghp_abcdefghijklmnop', 'eyJhbGciOiJI.eyJzdWIiOiIx.c2ln', 'Bearer abc123def456ghi']) {
    assert.ok(!redact(`x ${secret} y`).includes(secret.split(' ').at(-1)!), secret)
  }
  const prose = 'Missing bearer authentication in the task-1234567890 header'
  assert.equal(redact(prose), prose)
})

test('a mail is hidden in an answer of a service, an address of a repository is not', () => {
  assert.doesNotMatch(redactAnswer('No access for ivan.p+x@mail.example.com (ask <a@b.co>)'), /@/)
  assert.equal(redactAnswer('git@github.com:o/r.git, @types/node, a @ b'), 'git@github.com:o/r.git, @types/node, a @ b')
})
