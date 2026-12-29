import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Rollouts } from '../src/agents/rollout.ts'
import type { AgentEvent } from '../src/types.ts'

const root = mkdtempSync(join(tmpdir(), 'baton-rollout-'))
after(() => rmSync(root, { recursive: true, force: true }))

const HOST = '01a2b0d2-83de-7e53-aaba-86dbba3462a0', HELPER = '01a2b0d2-8679-7770-b2c5-40ab2b1f00e4'
const HOST2 = '01a2b0d2-8e91-7593-9910-6b578f1dbe91', HELPER2 = '01a2b0d2-8fea-7173-bd44-0a2a8c0aa004'
const BEGUN = Date.parse('2026-12-26T05:28:36Z'), AGAIN = Date.parse('2026-12-26T05:29:39Z')
const recorded = (name: string) => readFileSync(new URL(`fixtures/${name}.jsonl`, import.meta.url), 'utf8')
let homes = 0

/** A home of Codex with these sessions, in the folder of the day of the recording. */
function home(files: Record<string, string>) {
  const day = new Date(BEGUN), dir = join(root, `home${++homes}`)
  const folder = join(dir, 'sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'))
  mkdirSync(folder, { recursive: true })
  const path = (thread: string) => join(folder, `rollout-2026-12-26T12-28-36-${thread}.jsonl`)
  for (const [thread, text] of Object.entries(files)) writeFileSync(path(thread), text)
  return { dir, path }
}
// Codex keeps its instructions in the first line, so it is longer than one read.
const long = (text: string) => text.replace('"payload":{', `"payload":{"base_instructions":"${'я'.repeat(200_000)}",`)
const of = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) => events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type)
const states = (events: AgentEvent[]) => of(events, 'helper').flatMap(({ patch }) => patch.state ?? [])

test('a session that goes on is counted from where this run began, and its helpers are added', () => {
  const { dir } = home({ [HOST]: recorded('rollout-host'), [HELPER]: long(recorded('rollout-helper')) })
  const first = new Rollouts(dir, HOST, BEGUN), both = first.poll()
  // The file already holds both runs, so the words of Codex tell where the first one has ended.
  assert.deepEqual(first.usage({ input: 400, output: 80, cached: 0 }), { input: 600, output: 120, cached: 0 }, '400 of its own and 200 of the helper')
  assert.deepEqual(of(both, 'spent').filter(({ helper }) => helper).map(({ spent }) => spent.tokens), [120, 240])

  const second = new Rollouts(dir, HOST, AGAIN), events = second.poll()
  assert.deepEqual(second.usage({ input: 500, output: 100, cached: 0 }), { input: 100, output: 20, cached: 0 })
  assert.deepEqual(second.usage(), { input: 100, output: 20, cached: 0 }, 'the file alone is enough')
  assert.deepEqual(events, [{ type: 'spent', spent: { tokens: 120 } }], 'the helper of the first run is not called again')
  assert.deepEqual(second.poll(), [], 'nothing new, nothing said')
})

test('what a helper does is read from its own file', () => {
  const { dir } = home({ [HOST]: recorded('rollout-host'), [HELPER]: long(recorded('rollout-helper')) })
  const events = new Rollouts(dir, HOST, BEGUN).poll().filter(event => event.type === 'helper' || 'helper' in event)
  assert.deepEqual(events[0], { type: 'helper', id: HELPER, patch: { name: 'Turing', state: 'working', since: Date.parse('2026-12-26T05:28:36.731Z'), mute: undefined } })
  assert.deepEqual(events[1], { type: 'helper', id: HELPER, patch: { asked: 'CHILDPROMPT say hello' } })
  assert.deepEqual(of(events, 'thought').map(({ text }) => text), ['child thinks about step 1', 'child thinks about step 2'])
  assert.deepEqual(of(events, 'tool').map(({ name, summary, helper }) => [name, summary, helper]), [['shell', '/bin/zsh -lc echo hello-from-child', HELPER]])
  assert.equal(of(events, 'tool_end')[0]!.output, 'hello-from-child\n')
  assert.deepEqual(of(events, 'text').map(({ text }) => text), ['child report: hello'])
  assert.deepEqual(events.at(-1), { type: 'helper', id: HELPER, patch: { state: 'done', ended: Date.parse('2026-12-26T05:28:37.399Z'), result: 'child report: hello' } })
})

test('a helper that begins with the history of its host is not taken for the host', () => {
  // The host had already spent something and thought of something when it called the helper.
  const inherited = [
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 7000, output_tokens: 70 }, last_token_usage: { input_tokens: 10, output_tokens: 1 } } } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: HOST2, item: { type: 'CommandExecution', id: 'x', command: ['rm', 'host'] } } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'host' } },
  ].map(row => JSON.stringify({ timestamp: '2026-12-26T05:28:39.148Z', ...row }))
  const lines = recorded('rollout-helper-v2').trim().split('\n')
  assert.equal(lines.filter(line => line.includes('"session_meta"')).length, 2)
  const { dir } = home({ [HOST2]: recorded('rollout-host-v2'), [HELPER2]: [...lines.slice(0, 2), ...inherited, ...lines.slice(2)].join('\n') + '\n' })
  const rollouts = new Rollouts(dir, HOST2, BEGUN), events = rollouts.poll()
  assert.ok(rollouts.knows(HELPER2))
  assert.deepEqual(of(events, 'helper').map(({ id, patch }) => [id, patch.name, patch.state]), [[HELPER2, 'helper', 'working'], [HELPER2, undefined, 'done']])
  assert.deepEqual([of(events, 'tool'), of(events, 'text').map(({ text, helper }) => [text, helper])], [[], [['main final: all done', HELPER2]]])
  assert.deepEqual(rollouts.usage(), { input: 400, output: 80, cached: 0 }, '300 of the host and 100 of the helper')
})

test('a helper that goes on counting from the total of its host has spent only its own', () => {
  const count = (total: number, last: number) => JSON.stringify({ timestamp: '2026-12-26T05:28:40Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: total }, last_token_usage: { input_tokens: last } } } })
  const lines = recorded('rollout-helper-v2').trim().split('\n').filter(line => !line.includes('"token_count"')), own = lines.findIndex(line => line.includes('thread_settings_applied'))
  const { dir } = home({ [HOST2]: recorded('rollout-host-v2'), [HELPER2]: [...lines.slice(0, own), count(5000, 40), ...lines.slice(own), count(5000, 40), count(5100, 100), count(5250, 150)].join('\n') + '\n' })
  const rollouts = new Rollouts(dir, HOST2, BEGUN)
  assert.deepEqual(of(rollouts.poll(), 'spent').filter(({ helper }) => helper).map(({ spent }) => spent.tokens), [0, 100, 250])
})

test('files grow: a half of a line waits for its end, and a helper of a helper is found', () => {
  const text = recorded('rollout-helper'), cut = text.indexOf('child thinks about step 2')
  const { dir, path } = home({ [HOST]: recorded('rollout-host') })
  const rollouts = new Rollouts(dir, HOST, BEGUN)
  rollouts.poll()
  writeFileSync(path(HELPER), text.slice(0, 100))
  assert.deepEqual([rollouts.poll(), rollouts.knows(HELPER)], [[], false], 'half of the first line')
  writeFileSync(path(HELPER), text.slice(0, cut))
  assert.deepEqual(states(rollouts.poll()), ['working'])
  assert.deepEqual(rollouts.poll(), [])
  const grand = '01a2b0d2-9999-7770-b2c5-40ab2b1f00e4'
  writeFileSync(path(grand), text.replaceAll(HOST, '@').replaceAll(HELPER, grand).replaceAll('@', HELPER))
  appendFileSync(path(HELPER), text.slice(cut))
  const events = rollouts.poll()
  assert.deepEqual(states(events), ['done', 'working', 'done'])
  assert.equal(of(events, 'helper').find(({ id, patch }) => id === grand && patch.name)!.patch.parent, HELPER)
  assert.deepEqual(of(events, 'thought').filter(({ helper }) => helper === HELPER).map(({ text }) => text), ['child thinks about step 2'])
  assert.deepEqual(rollouts.usage({ input: 400, output: 80 }), { input: 800, output: 160, cached: 0 })
})

test('no file, no number and no noise', () => {
  const rollouts = new Rollouts(join(root, 'nowhere'), HOST, BEGUN)
  assert.deepEqual([rollouts.poll(), rollouts.usage({ input: 5, output: 1 }), rollouts.knows(HELPER)], [[], undefined, false])
  const { dir } = home({ [HOST]: '{"timestamp":"2026-12-26T05:28:36.1Z","type":"session_meta","payload":{}}\n{"broken\n' })
  const broken = new Rollouts(dir, HOST, BEGUN)
  assert.deepEqual([broken.poll(), broken.usage()], [[], undefined])
})
