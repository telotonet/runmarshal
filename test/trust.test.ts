import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { trustSystem } from '../src/trust.ts'

test('a server signed by an authority the Mac trusts is trusted, and a stranger is not', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-trust-'))
  const pair = (name: string) => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.pem`)], { stdio: 'ignore' })
    return { key: readFileSync(join(dir, `${name}.key`), 'utf8'), cert: readFileSync(join(dir, `${name}.pem`), 'utf8') }
  }
  const serve = async (keys: { key: string, cert: string }) => {
    const server = createServer(keys, (_, res) => res.end('ok'))
    await new Promise<void>(done => server.listen(0, done))
    t.after(() => { server.close(); server.closeAllConnections() })
    return `https://localhost:${(server.address() as AddressInfo).port}`
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ours = pair('company'), company = await serve(ours), stranger = await serve(pair('stranger'))
  await assert.rejects(fetch(company))
  trustSystem(() => [ours.cert])
  assert.equal(await (await fetch(company)).text(), 'ok')
  await assert.rejects(fetch(stranger))
  trustSystem(() => { throw new Error('старый Node') }) // it starts all the same
})
