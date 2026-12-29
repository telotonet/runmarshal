import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..')

test('the Telegram page gets the graph of the browser page as plain code that can stand inside a page', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'hub-graph-'))
  t.after(() => rmSync(folder, { recursive: true }))
  execFileSync(process.execPath, ['--no-warnings', join(root, 'scripts/hub-graph.ts'), folder])
  for (const [source, target] of [['graph.ts', 'graph.js'], ['graph.css', 'graph.css']] as const) {
    const made = readFileSync(join(folder, target), 'utf8')
    const digest = createHash('sha256').update(readFileSync(join(root, 'web', source))).digest('hex')
    assert.ok(made.split('\n')[0]!.includes(digest))
    assert.doesNotMatch(made, /<\/(script|style)|<!--/i)
  }
  const code = readFileSync(join(folder, 'graph.js'), 'utf8')
  assert.doesNotMatch(code, /^\s*import\b/m)
  const graph = await import(`data:text/javascript,${encodeURIComponent(code)}`)
  // What the script of the Telegram page calls.
  for (const name of ['mountGraph', 'split', 'stateLine', 'doingLine', 'moment', 'span']) assert.equal(typeof graph[name], 'function', name)
})
