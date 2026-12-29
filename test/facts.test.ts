import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { changesOf, testFiles, warnings } from '../src/facts.ts'
import { snapshot } from '../src/git.ts'
import { folder } from './world.ts'

test('tests are known by their folder, name and settings', () => {
  const tests = ['test/a.js', 'web/__tests__/x.tsx', 'src/cart.test.ts', 'src/cart.spec.js', 'pkg/cart_test.go', 'test_cart.py', 'app/conftest.py', 'src/CartTest.java', 'AppTests/Cart.swift/CartTests.swift', 'vitest.config.ts', 'ui/__snapshots__/a.snap']
  assert.deepEqual(testFiles(tests), tests)
  assert.deepEqual(testFiles(['src/latest.ts', 'src/contest.js', 'docs/spec.md', 'specs/plan.md', 'src/testimonials/a.ts', 'attest.py', 'a.txt']), [])
})

async function changes(check: string, before: Record<string, unknown>, after: Record<string, unknown>, sub = '.') {
  const dir = folder()
  const put = (files: Record<string, unknown>) => {
    for (const [name, value] of Object.entries(files)) {
      const path = join(dir, name)
      mkdirSync(dirname(path), { recursive: true })
      if (value === null) rmSync(path)
      else writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
    }
  }
  put(before)
  const from = await snapshot(dir, 'refs/baton/t/0', '0')
  put(after)
  const to = await snapshot(dir, 'refs/baton/t/1', '1')
  return changesOf(join(dir, sub), from!, to!, check)
}
const scripts = (all: Record<string, string>) => ({ scripts: all })

test('only what the check really runs counts as a change of the check', async () => {
  const pack = scripts({ test: 'npm run -s unit', unit: 'node --test', dev: 'vite' })
  assert.deepEqual(await changes('npm test', { 'package.json': pack }, { 'package.json': { ...pack, version: '2', scripts: { ...pack.scripts, dev: 'vite --open' } } }), { files: 1, tests: [], check: [] })
  assert.deepEqual((await changes('npm test', { 'package.json': pack }, { 'package.json': scripts({ ...pack.scripts, unit: 'true' }) })).check, ['package.json'], 'through another script')
  assert.deepEqual((await changes('npm test', { 'package.json': pack }, { 'package.json': scripts({ ...pack.scripts, pretest: 'exit 0' }) })).check, ['package.json'])
  assert.deepEqual((await changes('npm test', { 'package.json': scripts({ test: 'sh tools/check.sh' }), 'tools/check.sh': 'exit 1' }, { 'tools/check.sh': 'exit 0' })).program, ['tools/check.sh'])
  assert.deepEqual((await changes('make check', { Makefile: 'check:\n\tfalse' }, { Makefile: 'check:\n\ttrue' })).check, ['Makefile'])
  assert.deepEqual((await changes('./check.sh', { 'app/check.sh': '1' }, { 'app/check.sh': '2' }, 'app')).program, ['app/check.sh'])
  assert.equal((await changes('npm test', { 'package.json': scripts({ test: 'node --check cart.js' }), 'cart.js': '1' }, { 'cart.js': '2' })).program, undefined, 'it is what is checked')
  assert.deepEqual((await changes('test -f a.txt', {}, { 'a.txt': 'two' })).check, [], 'what is looked at is not what looks')
  assert.deepEqual((await changes('npm test', {}, { 'package.json': pack })).check, [], 'a new check has replaced nothing')
})

test('a new test is not a changed one, a deleted one is', async () => {
  const found = await changes('npm test', { 'test/a.js': '1', 'test/b.js': '1' }, { 'test/a.js': null, 'test/b.js': '2', 'test/c.js': '1' })
  assert.deepEqual(found, { files: 3, tests: ['test/a.js', 'test/b.js'], check: [] })
  assert.deepEqual(warnings({ files: 5, tests: ['1', '2', '3', '4', '5'], check: [] }), ['Менялись тесты: 1, 2, 3 и ещё 2'])
  assert.deepEqual(warnings({ files: 1, tests: [], check: [], program: ['check.sh'] }), ['Менялся файл, который запускает проверка: check.sh'])
})

test('settings of the package manager change what the check runs, new ones too', async () => {
  const pack = { 'package.json': scripts({ test: 'node --test' }) }
  for (const name of ['.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml', 'pnpm-workspace.yaml', 'app/.npmrc']) {
    assert.deepEqual((await changes('npm test', pack, { [name]: 'ignore-scripts=true' })).check, [name], name)
  }
  assert.deepEqual((await changes('make check', { Makefile: 'check:\n\tfalse' }, { GNUmakefile: 'check:\n\ttrue' })).check, ['GNUmakefile'], 'make reads this one first')
  assert.deepEqual((await changes('node check.js', {}, { '.npmrc': 'x=1' })).check, [], 'nobody reads it')
})
