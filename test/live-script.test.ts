import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// The first thing a new person runs, so it has to end with a page that opens.
test('the quick start gives a link, and the link lets in', { timeout: 30_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'baton-live-'))
  const port = await new Promise<number>(done => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)) }) })
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port }))
  // Of the programs on this Mac only one is signed in.
  mkdirSync(join(home, 'bin'))
  for (const [name, code] of [['claude', 1], ['codex', 0], ['opencode', 1]] as const) writeFileSync(join(home, 'bin', name), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 })
  const child = spawn(process.execPath, [join(import.meta.dirname, '../scripts/live.ts')], { env: { ...process.env, HOME: home, BATON_HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(async () => { if (child.exitCode === null) { child.kill(); await new Promise(done => child.once('exit', done)) }; rmSync(home, { recursive: true, force: true }) })
  let said = ''
  const url = await new Promise<string>((done, fail) => {
    for (const stream of [child.stdout, child.stderr]) stream.on('data', part => { said += part; const found = /http:\/\/127\.0\.0\.1:\d+\/ui\S*#\S+/.exec(said); if (found) done(found[0]) })
    child.once('exit', () => fail(new Error(said)))
  })
  const { origin, pathname, hash } = new URL(url)
  assert.match(await (await fetch(origin + pathname)).text(), /marshal\.ts/)
  const login = await fetch(`${origin}/ui/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: hash.slice(1) }) })
  assert.equal(login.status, 200)
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).agents, { codex: { type: 'codex', name: 'Codex' } }, 'there is somebody to answer')
})
