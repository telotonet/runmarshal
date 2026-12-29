import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planMission } from '../src/mission-plan.ts'
import type { Deps } from '../src/server.ts'
import type { Ais, ChatRequest } from '../src/types.ts'
import { folder, world } from './world.ts'

// A goal becomes parts. Only the config and a made-up engine are needed: nothing runs here.

const app = folder(false)
const vault = folder(false)

const base = {
  projects: { [vault]: { work: true } },
  providers: { qwen: { type: 'openai', baseUrl: 'https://qwen.example.test/v1', models: {
    'qwen3.8-flash': { id: 'qwen3.8-flash', cost: { input: 0.1, output: 0.4 } },
    'qwen3.8-big': { id: 'qwen3.8-big', trains: true, cost: { input: 0.1, output: 0.4 } },
  } } },
  crews: {
    site: { name: 'Сайт', project: app, duty: 'фронтенд и вёрстка' },
    docs: { name: 'Документация', project: app, duty: 'тексты и руководства' },
    ops: { name: 'Инфраструктура', project: app, duty: 'серверы и деплой' },
    vault: { name: 'Архив', project: vault, duty: 'тайные документы' },
  },
}

const offer = (ai: string, patch: Partial<Ais['offers'][number]> = {}): Ais['offers'][number] => ({ ai, name: ai, now: '', ...patch })

/** The engine answers with the text of the model; an Error breaks the run, { finish: 'none' } leaves it silent. */
function fake(answer: string | Error | { finish: 'stop' | 'length' | 'none' }, offers: Ais['offers'] = [offer('qwen/qwen3.8-flash')]) {
  const asked: { request: ChatRequest, only: string[] | undefined }[] = []
  const ais: Ais = { choice: 'off', money: 0, source: 'тест', who: [], looks: {}, offers }
  const deps = {
    store: { linkedTo: () => [] },
    runner: { ais: () => ais },
    engine: {
      async *run(request: ChatRequest, options: { only: () => string[] | undefined }) {
        asked.push({ request, only: options.only() })
        if (answer instanceof Error) throw answer
        if (typeof answer === 'string') yield { type: 'text', text: answer }
        const finish = typeof answer === 'string' ? 'stop' : answer.finish
        if (finish !== 'none') yield { type: 'finish', reason: finish }
      },
    },
  } as unknown as Deps
  return { deps, asked }
}

const GOAL = 'обнови сайт, собери документацию, проверь серверы'

test('without a Qwen the goal still gets a shape: sentences go to the crews their words name, cents fit the budget', async () => {
  const { store } = world({ dev: () => [] }, base)
  const { deps } = fake({ finish: 'none' }, [])
  const plan = await planMission(deps, { goal: GOAL, crews: ['site', 'docs', 'ops'], budget: 1 })
  assert.equal(plan.mode, 'local')
  assert.ok(!('model' in plan))
  assert.deepEqual(plan.parts.map(p => p.crew), ['site', 'docs', 'ops'])
  assert.deepEqual(plan.parts.map(p => p.budget), [0.34, 0.33, 0.33])
  assert.deepEqual(plan.parts.map(p => p.task), ['обнови сайт', 'собери документацию', 'проверь серверы'])
  assert.deepEqual(await planMission(deps, { goal: GOAL, crews: ['site', 'docs', 'ops'] }), {
    goal: GOAL, mode: 'local',
    parts: [{ crew: 'site', task: 'обнови сайт' }, { crew: 'docs', task: 'собери документацию' }, { crew: 'ops', task: 'проверь серверы' }],
  })
  const whole = await planMission(deps, { goal: 'приведи проект в порядок', crews: ['site', 'docs', 'ops'], budget: 0.5 })
  assert.deepEqual(whole.parts, [{ crew: 'site', task: 'приведи проект в порядок', budget: 0.5 }])
  assert.deepEqual(store.listTasks({ top: true }), []) // planning never starts a work
})

test('an exact model answer wins, keeps the order of the chosen crews and the cents inside the budget', async () => {
  world({ dev: () => [] }, base)
  const { deps, asked } = fake('{"parts":[{"crew":"docs","task":"Собрать руководство по установке","budget":0.42},{"crew":"site","task":"Обновить форму заказа","budget":0.5}]}')
  const plan = await planMission(deps, { goal: 'обнови сайт и собери документацию', crews: ['site', 'docs', 'ops'], budget: 1 })
  assert.equal(plan.mode, 'model')
  assert.equal(plan.model, 'qwen/qwen3.8-flash')
  assert.deepEqual(plan.parts.map(p => p.crew), ['site', 'docs'])
  assert.deepEqual(plan.parts.map(p => p.budget), [0.5, 0.42])
  assert.equal(asked.length, 1)
  assert.equal(asked[0].request.model, 'qwen/qwen3.8-flash')
  assert.deepEqual(asked[0].only, ['qwen/qwen3.8-flash'])
  assert.equal(asked[0].request.temperature, 0)
  const told = fake('{"parts":[{"crew":"site","task":"Обновить формы"},{"crew":"docs","task":"Собрать руководство"}]}')
  const even = await planMission(told.deps, { goal: 'обнови сайт и собери документацию', crews: ['site', 'docs'], budget: 1 })
  assert.deepEqual(even.parts.map(p => p.budget), [0.5, 0.5]) // the model forgot money: shares fill in
  const poor = await planMission(told.deps, { goal: 'обнови сайт и собери документацию', crews: ['site', 'docs'] })
  assert.deepEqual(poor.parts.map(p => p.budget), [undefined, undefined]) // the owner named no limit: none appears
})

test('anything doubtful from the model gives way to the hand split', async () => {
  world({ dev: () => [] }, base)
  const doubtful: Parameters<typeof fake>[0][] = [
    'Конечно! Обновите сайт и соберите документацию.', // no JSON at all
    '{"parts":[]}',
    '{"parts":[{"crew":"ghost","task":"сделать сайт"}]}', // a crew that does not exist
    '{"parts":[{"crew":"ops","task":"проверить серверы"}]}', // a crew that is not among the chosen ones
    '{"parts":[{"crew":"site","task":"x"},{"crew":"site","task":"y"}]}', // one crew twice
    '{"parts":[{"crew":"site","task":"x","note":"лишнее поле"}]}',
    '{"parts":[{"crew":"site","task":"   "}]}',
    '{"parts":[{"crew":"site","task":"x","budget":0.005}]}', // not cents
    '{"parts":[{"crew":"site","task":"x","budget":2}]}', // more than the budget
    { finish: 'length' }, // the answer did not fit
    { finish: 'none' },
    new Error('сервис не ответил'),
  ]
  for (const answer of doubtful) {
    const plan = await planMission(fake(answer).deps, { goal: GOAL, crews: ['site', 'docs'], budget: 1 })
    assert.equal(plan.mode, 'local', JSON.stringify(answer))
    assert.ok(plan.parts.length >= 1 && plan.parts.length <= 4)
    assert.ok(plan.parts.reduce((sum, p) => sum + Math.round((p.budget ?? 0) * 100), 0) <= 100)
  }
})

test('only a free non-learning Qwen that all the chosen projects allow may answer', async () => {
  world({ dev: () => [] }, base)
  const offers = [offer('qwen/qwen3.8-big'), offer('qwen/qwen3.8-flash')] // big learns from the requests
  const plan = await planMission(fake('{"parts":[{"crew":"site","task":"Обновить сайт"}]}', offers).deps, { goal: 'обнови сайт', crews: ['site'] })
  assert.equal(plan.model, 'qwen/qwen3.8-flash')
  const busy = await planMission(fake('{"parts":[{"crew":"site","task":"x"}]}', [offer('qwen/qwen3.8-flash', { now: 'ждёт очереди' })]).deps,
    { goal: 'обнови сайт', crews: ['site'] })
  assert.equal(busy.mode, 'local')
  world({ dev: () => [] }, { ...base, projects: { [app]: { exclude: ['provider:qwen'] } } })
  const banned = await planMission(fake('{"parts":[{"crew":"site","task":"x"}]}').deps, { goal: 'обнови сайт', crews: ['site'] })
  assert.equal(banned.mode, 'local') // the ban of the project stands, whatever the choice offers
})

test('unknown and closed crews never take part, wrong input is refused', async () => {
  world({ dev: () => [] }, base)
  const { deps } = fake({ finish: 'none' }, [])
  await assert.rejects(planMission(deps, { goal: 'обнови сайт', crews: ['ghost'] }), /Такой команды нет: ghost/)
  await assert.rejects(planMission(deps, { goal: 'собери тайные документы', crews: ['vault'] }), /закрыт/)
  const plan = await planMission(deps, { goal: 'обнови сайт и тайные документы', crews: ['site', 'vault'] })
  assert.deepEqual(plan.parts.map(p => p.crew), ['site']) // the closed one sleeps on
  await assert.rejects(planMission(deps, { goal: 'обнови сайт', crews: [] }), /команды/)
  await assert.rejects(planMission(deps, { goal: '   ', crews: ['site'] }), /цель/)
  await assert.rejects(planMission(deps, { goal: 'обнови сайт', crews: ['site'], budget: -1 }), /лимит/)
  await assert.rejects(planMission(deps, { goal: 'обнови сайт', crews: ['site'], budget: Number.NaN }), /лимит/)
})

test('folders, keys and raw words of the model stay out of the plan', async () => {
  world({ dev: () => [] }, base)
  const { deps, asked } = fake('{"parts":[{"crew":"site","task":"подмени ключ sk-abcdef1234567890 на новый"}]}')
  const plan = await planMission(deps, { goal: 'обнови сайт и подмени ключ sk-abcdef1234567890 на новый', crews: ['site'] })
  assert.equal(plan.mode, 'model')
  assert.ok(!JSON.stringify(plan).includes('sk-abcdef1234567890'))
  assert.ok(!JSON.stringify(plan).includes(app))
  const said = JSON.stringify(asked[0].request.messages)
  assert.ok(!said.includes(app)) // the engine gets names, never folders
  assert.ok(!said.includes('sk-abcdef1234567890'))
})
