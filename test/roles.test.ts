import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getConfig, updateConfig } from '../src/config.ts'
import { setCommon, setCrew, settingsOf } from '../src/settings.ts'
import type { AgentEvent } from '../src/types.ts'
import { DONE, end, folder, say, temp, world } from './world.ts'

const answer = (value: unknown): AgentEvent[] => [say(`\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\nBATON: DONE`), end]
const patch = (roles: object) => updateConfig(raw => setCrew(raw, getConfig(), 'site', { roles }, {}))
const common = (roles: object) => updateConfig(raw => setCommon(raw, getConfig(), { roles }))

test('the queue of a crew is stronger than the common one, null gives it back, the other roles stay', () => {
  world({ opus: () => DONE, codex: () => DONE }, { crews: { site: { name: 'Сайт', project: temp, roles: { lead: { prompt: 'Коротко' } } } } })
  common({ reviewer: { agents: ['opus'], prompt: 'Смотри тесты' } })
  patch({ reviewer: { agents: ['codex', 'opus', 'codex'] } })
  assert.deepEqual(getConfig().crews.site.roles, { lead: { prompt: 'Коротко' }, reviewer: { agents: ['codex', 'opus'] } })
  patch({ reviewer: { prompt: 'Смотри защиту', agents: null } })
  assert.deepEqual(getConfig().crews.site.roles, { lead: { prompt: 'Коротко' }, reviewer: { prompt: 'Смотри защиту' } })
  patch({ reviewer: { prompt: '' } })
  assert.deepEqual(getConfig().crews.site.roles, { lead: { prompt: 'Коротко' } })
  const { roles, team } = settingsOf(getConfig(), 'site')
  assert.deepEqual([roles.reviewer.common, roles.reviewer.own, roles.lead.own, team], [{ agents: ['opus'], prompt: 'Смотри тесты' }, {}, { prompt: 'Коротко' }, ['opus', 'codex']])
})

test('a queue in which nobody may work is refused, and the page knows why each one may not', () => {
  world({ opus: () => DONE, codex: () => DONE, kimi: () => DONE }, { exclude: ['agent:opus'], crews: { site: { name: 'Сайт', project: temp, exclude: ['agent:codex'] } } })
  assert.throws(() => patch({ lead: { agents: [] } }), /Оставьте хотя бы один ИИ/)
  assert.throws(() => patch({ lead: { agents: ['opus', 'codex'] } }), /запрещены или выключены/)
  assert.throws(() => patch({ lead: { agents: ['nobody'] } }), /Нет агента nobody/)
  assert.throws(() => patch({ boss: {} }), /нет настройки boss/)
  assert.throws(() => common({ lead: { agents: ['opus'] } }), /запрещены или выключены/)
  common({ lead: { agents: ['codex'] } })
  patch({ lead: { agents: ['opus', 'kimi'] } })
  assert.deepEqual(settingsOf(getConfig(), 'site').agents.map(({ id, why }) => [id, why]), [['opus', 'запрещён всем командам'], ['codex', 'запрещён этой команде'], ['kimi', undefined]])
})

test('another reviewer gets the next review, with the words of the owner', async () => {
  const dir = folder()
  const review = () => answer({ criteria: [{ n: 1, met: 'yes', how: 'открыл' }], findings: [] })
  const w = world({
    boss: () => answer({ steps: [{ title: 'Всё', text: 'Сделай' }], done: ['x'] }), opus: () => DONE, codex: review, kimi: review,
  }, {
    roles: { lead: { agents: ['boss'] }, builder: { agents: ['opus'] }, reviewer: { agents: ['codex'] } }, crews: { site: { name: 'Сайт', project: dir } },
  }, undefined, 1000)
  w.runner.start()
  await w.until(w.runner.submit({ dir, prompt: 'x' }).id, 'done')
  patch({ reviewer: { agents: ['kimi', 'codex'], prompt: 'Проверь вход' } })
  await w.until(w.runner.submit({ dir, prompt: 'y' }).id, 'done')
  assert.deepEqual(w.calls.map(call => call.agent), ['boss', 'opus', 'codex', 'boss', 'opus', 'kimi'])
  assert.match(w.calls.at(-1)!.prompt, /Проверь вход/)
})
