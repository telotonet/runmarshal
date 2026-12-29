import { getConfig, own } from './config.ts'
import { policyOf } from './policy.ts'
import { roleOf } from './roles.ts'
import { clean } from './secrets.ts'
import type { Deps } from './server.ts'
import { order, type Order, type Reply } from './orders.ts'
import { ChartError, saveChart } from './charts.ts'
import { changeCanvas } from './studio.ts'

// A model can propose a phrase. Only the owner's next message can schedule it.
async function suggest(deps: Deps, { crew, who = 'lead' }: Order, text: string) {
  const config = getConfig(), project = config.crews[crew].project
  const policy = () => policyOf(getConfig(), { crew, project, linked: deps.store.linkedTo(crew).map(l => l.from) })
  if (policy().work?.closed) return
  const pinned = roleOf(config, who, crew).agents
  const model = deps.runner.ais({ crew, project }).offers.find(({ ai, now, trains }) =>
    !now && !trains && /qwen3\.8/i.test(ai) && (!pinned || pinned.includes(ai)) &&
    own(config.providers, ai.split('/')[0]))?.ai
  if (!model) return
  const content = 'Переформулируй только явное регулярное поручение одной строкой. Формат «каждые 15 минут проверяй тесты» или «по будням в 09:00 проверяй сборку». Сохрани задачу, время и ограничения точно. Если неясно, нет времени, есть отрицание, вопрос или часовой пояс, верни ?.'
  let answer = ''
  for await (const event of deps.engine.run({ model, messages: [{ role: 'system', content }, { role: 'user', content: text }], temperature: 0, maxTokens: 400 },
    { signal: AbortSignal.timeout(15000), policy, project, only: () => [model] })) {
    if (event.type === 'text') answer += event.text
    if (event.type === 'finish' && event.reason === 'stop' && answer.trim() && !/[?\n]/.test(answer.trim())) return clean(answer).slice(0, 500)
  }
}

const states = { running: 'В работе', queued: 'В очереди', waiting: 'Ожидают', failed: 'Ошибки', done: 'Готовы', stopped: 'Остановлены' }
export async function dispatch(deps: Deps, input: Order): Promise<Reply & { chart?: string, card?: string, suggestion?: string }> {
  const { crew, who } = input, text = clean(input.text)
  const team = own(getConfig().crews, crew)
  if (!team || !text || text.length > 16000 || who !== undefined && !['lead', 'builder', 'reviewer'].includes(who)) throw new Error('Проверьте команду, роль и текст поручения (до 16 000 знаков)')
  if (policyOf(getConfig(), { crew }).work?.closed) throw new ChartError('Сначала откройте доступ к проекту', 423)
  const note = /^(?:(?:ведущий|исполнитель|проверяющий)[, ]+)?(?:добавь|запиши|вынеси|помести|сохрани) (?:на холст(?:е)?(?: (?:заметку|документ))?|(?:заметку|документ) на холст(?:е)?)\s*([^:\n]{0,100})[:\n]\s*([\s\S]+)$/i.exec(text)
  if (note) {
    const title = note[1].trim().replace(/^«|»$/g, '') || 'Заметка'
    const saved = changeCanvas(deps.store, { crew, title, text: note[2] })
    if ('id' in saved) return { card: saved.id, message: 'На холсте команды «' + team.name + '» появился документ «' + title + '».' }
  }
  const chartRequest = /^Build a chart of tasks by status[.!]?$/i.test(text)
  if (chartRequest || /^(?:покажи|построй|нарисуй|сделай) (?:график|диаграмму) (?:задач|работ)(?: по (?:статусам|состояниям))?[!.]?$/i.test(text)) {
    const tasks = deps.store.listTasks({ top: true, crew })
    const rows = Object.entries(chartRequest ? { running: 'Running', queued: 'Queued', waiting: 'Waiting', failed: 'Failed', done: 'Done', stopped: 'Stopped' } : states).map(([state, label]) => ({ label, value: tasks.filter(t => t.state === state).length }))
    const chart = saveChart({ crew, rows, title: chartRequest ? 'Tasks by status' : 'Задачи по статусам', note: (chartRequest ? 'Snapshot · ' : 'Снимок на момент запроса · ') + team.name, kind: 'bar' })
    return { chart: chart.id, message: chartRequest ? 'Tasks by status · ' + tasks.length : 'Готово. На диаграмме задач — ' + tasks.length + '.' }
  }
  const draw = /^(?:построй|нарисуй|сделай) (график|диаграмму|схему)\s*([^:\n]*?)[:\n]\s*([\s\S]+)$/i.exec(text)
  if (draw && !/кажд|ежедн|будням|по расписанию/i.test(text)) {
    const [, type, name, data] = draw
    const flow = /^схем/i.test(type)
    const parts = flow ? data.split(/\s*(?:→|->)\s*/) : data.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean)
    const pairs = parts.map(p => /^(.+?)\s*[:= ]\s*(-?\d+(?:\.\d+)?)$/.exec(p))
    if (flow ? parts.length > 1 : pairs.length && pairs.every(Boolean)) {
      const rows = flow ? parts.map((label, i) => ({ label, to: parts.slice(i + 1, i + 2) })) : pairs.map(m => ({ label: m![1], value: Number(m![2]) }))
      const chart = saveChart({ crew, title: name.trim() || team.name, kind: flow ? 'flow' : /^граф/i.test(type) ? 'line' : 'bar', rows })
      return { chart: chart.id, message: 'Опубликовано в диаграммах команды · ' + chart.title }
    }
  }
  const pass = /^Pass to the team[,: ]+\s*([\s\S]+)$/i.exec(text)
  const tell = pass ? [text, 'команде', pass[1]] : /^(?:передай|скажи|напиши)\s+(агенту|ведущему|исполнителю|проверяющему|команде|в текущую задачу)[,: ]+\s*([\s\S]+)$/i.exec(text)
  if (tell) {
    const active = deps.store.listTasks({ crew, top: true }).filter(t => t.state === 'running' || t.state === 'waiting')
    if (active.length !== 1) return { clarify: true, message: pass ? 'Select a task in All tasks.' : 'Выберите конкретную работу в списке задач. Сейчас в работе — ' + active.length + '.' }
    const task = active[0].id
    const role = ({ ведущему: 'lead', исполнителю: 'builder', проверяющему: 'reviewer', агенту: who } as Record<string, string | undefined>)[tell[1].toLowerCase()]
    const steps = deps.store.steps(task).filter(s => s.role === role && ['running', 'waiting'].includes(s.state))
    if (role && (steps.length !== 1 || role === 'reviewer')) {
      return { clarify: true, message: 'Сейчас этой роли нельзя написать напрямую. Выберите работающего агента на графе или начните сообщение с «Передай команде». Вся команда увидит уточнение.' }
    }
    await deps.runner.say(role ? steps[0].id : task, tell[2])
    return { task, message: pass ? 'Message sent to the team.' : role ? 'Передано агенту. Уточнение останется в истории работы.' : 'Передано в текущую работу команды.' }
  }
  const stop = /^останови (?:текущую )?(?:работу|задачу)[.!]?$/i.test(text)
  const resume = /^(?:продолжи|возобнови) (?:остановленную )?(?:работу|задачу)[.!]?$/i.test(text)
  if (stop || resume) {
    const matches = deps.store.listTasks({ crew, top: true }).filter(t => stop ? t.state === 'running' || t.state === 'waiting' : t.state === 'stopped' && !t.asks)
    if (matches.length !== 1) return { clarify: true, message: 'Подходящих задач — ' + matches.length + '. Выберите работу в списке задач.' }
    const task = matches[0].id
    if (stop) await deps.runner.stop(task)
    else await deps.runner.resume(task)
    return { task, message: stop ? 'Команда получила просьбу остановить работу.' : 'Команда получила просьбу продолжить работу.' }
  }
  const reply = await order(deps, { crew, who, text })
  if (reply.clarify && reply.message.startsWith('Уточните расписание') && text.length <= 1500 && !/^(?:не |удали |отмени )|\?$/i.test(text)) {
    const phrase = await suggest(deps, input, text).catch(() => undefined)
    if (phrase && phrase !== text && /^(?:кажд|по |ежедн)/i.test(phrase)) return { ...reply, suggestion: phrase, message: 'Пока ничего не назначено. Проверьте предложение и отправьте его, если всё верно.' }
  }
  return reply
}
