import { getConfig, own } from './config.ts'
import type { Flow, Step, StepType } from './flow.ts'
import { pushWorks, remoteUrl } from './git.ts'
import { redact } from './secrets.ts'
import { ask, gitlab, jira, projectOn, rocket, rooms, serviceOf, ServiceError, services, servicedesk } from './services.ts'
import type { Service, ServiceType } from './services.ts'
import type { Store } from './store.ts'
import { tr } from '../web/language.ts'

// Will a flow reach its end? What is missing is told before the crew has worked for hours, not on the step that needs it.
// Everything here only asks: nothing is written anywhere, and the push is a dry run.

export interface Check {
  state: 'good' | 'bad' | 'unsure'
  text: string
  step?: string            // id of the step where it is mended
  keys?: ServiceType | 'jira' // or it is mended among the services
}

const WITH_GITLAB: StepType[] = ['merge', 'review', 'deploy']
const live = ({ steps }: Flow) => steps.filter(({ off }) => !off)
const list = (names: string[], most = 12) => [...new Set(names)].slice(0, most).join(', ') + (names.length > most ? '…' : '')

/** What is seen without asking anybody. */
export function lacks(flow: Flow, all: Pick<Service, 'id' | 'type' | 'desk' | 'request'>[], trackers: string[]): Check[] {
  const steps = live(flow), found: Check[] = [], bad = (text: string, more: Partial<Check> = {}) => found.push({ state: 'bad', text, ...more })
  const has = (type: Service['type'], id?: string) => all.some(service => service.type === type && (!id || service.id === id)), of = (type: StepType) => steps.filter(step => step.type === type)
  const names = (some: Step[]) => some.map(({ title }) => `«${title}»`).join(', ')
  const gitlab = steps.filter(({ type }) => WITH_GITLAB.includes(type)), desk = all.find(({ type }) => type === 'desk')
  if (flow.tracker && !trackers.includes(flow.tracker)) bad(tr('Jira этого процесса отключена'), { keys: 'jira' })
  if (gitlab.length && !has('gitlab', flow.gitlab)) bad(tr`GitLab не подключён, а он нужен шагам ${names(gitlab)}`, { keys: 'gitlab' })
  if (of('chat').length && !has('rocketchat', flow.chat)) bad(tr`Rocket.Chat не подключён, а он нужен шагам ${names(of('chat'))}`, { keys: 'rocketchat' })
  for (const { id, title, to } of of('chat')) if (!to) bad(tr`«${title}»: не сказано, кому писать`, { step: id })
  if (of('request').length && !desk) bad(tr`Service Desk не подключён, а он нужен шагам ${names(of('request'))}`, { keys: 'desk' })
  else if (of('request').length && (!desk!.desk || !desk!.request)) bad(tr('У Service Desk не выбран вид обращения'), { keys: 'desk' })
  for (const { id, title, probes = [] } of of('watch')) {
    if (!probes.length) bad(tr`«${title}»: не сказано, за чем следить`, { step: id })
    if (probes.some(probe => probe.kind === 'loki' && !has('loki', probe.service))) bad(tr`«${title}»: сервис с логами отключён`, { step: id })
  }
  return found
}

type Say = (state: Check['state'], text: string, more?: Partial<Check>) => void

/** The same and everything that only the services themselves can tell. `nobody`: why the crew cannot work. */
export async function examine(store: Store, flow: Flow, nobody?: string): Promise<Check[]> {
  const config = getConfig(), steps = live(flow), dir = own(config.crews, flow.crew)?.project, tracker = own(config.trackers ?? {}, flow.tracker ?? '')
  const missing = lacks(flow, services(store), Object.keys(config.trackers ?? {})), of = (...types: StepType[]) => steps.filter(({ type }) => types.includes(type))
  const has = (type: ServiceType) => !missing.some(({ keys }) => keys === type)
  const part = async (run: (say: Say) => Promise<void>, step?: string): Promise<Check[]> => {
    const found: Check[] = [], say: Say = (state, text, more) => found.push({ state, text, ...more })
    try { await run(say) } catch (error) { say(error instanceof ServiceError && error.late ? 'unsure' : 'bad', redact((error as Error).message).slice(0, 400), step === undefined ? {} : { step }) }
    return found
  }
  const gone = async () => undefined
  const parts = await Promise.all([
    part(async say => { if (nobody) say('bad', nobody); else say('good', tr('Команде есть кому работать')) }),
    tracker ? part(async say => {
      const key = flow.project?.trim(), { displayName, name } = await jira(tracker, 'myself')
      say('good', tr`Jira отвечает, вы там ${displayName ?? name ?? ''}`)
      const moves = of('move')
      if (key) {
        const project = await jira(tracker, `project/${encodeURIComponent(key)}`).catch(none)
        if (!project) return say('bad', tr`В Jira нет проекта «${key}» или он вам не виден`)
        const { permissions = {} } = await jira(tracker, 'mypermissions', { query: { projectKey: key } }).catch(gone) ?? {}
        const may = (...names: string[]) => { const known = names.flatMap(name => permissions[name] ?? []); return !known.length || known.some(({ havePermission }: any) => havePermission) }
        if (of('comment').length && !may('ADD_COMMENTS', 'COMMENT_ISSUE')) say('bad', tr`Проект ${key}: вам нельзя писать комментарии`)
        if (moves.length && !may('TRANSITION_ISSUES', 'TRANSITION_ISSUE')) say('bad', tr`Проект ${key}: вам нельзя менять статус тикетов`)
      }
      if (!moves.length) return
      const known: string[] = key ? (await jira(tracker, `project/${encodeURIComponent(key)}/statuses`)).flatMap(({ statuses = [] }: any) => statuses.map(({ name }: any) => String(name))) : (await jira(tracker, 'status')).map(({ name }: any) => String(name))
      for (const { id, title, status = 'Done' } of moves) {
        if (known.some(name => name.trim().toLowerCase() === status.trim().toLowerCase())) say('good', tr`«${title}»: статус «${status}» в Jira есть`)
        else say('bad', tr`«${title}»: статуса «${status}» нет. Есть: ${list(known)}`, { step: id })
      }
    }) : [],
    of(...WITH_GITLAB).length && dir && has('gitlab') ? part(async say => {
      const service = serviceOf(store, 'gitlab', flow.gitlab), name = projectOn(service, await remoteUrl(dir)), path = `projects/${encodeURIComponent(name)}`
      const project = await gitlab(service, path).catch(none)
      if (!project) return say('bad', tr`GitLab не видит проекта ${name}. Нужен ключ того, у кого есть к нему доступ`)
      const { project_access: direct, group_access: group } = project.permissions ?? {}, level = Math.max(direct?.access_level ?? 0, group?.access_level ?? 0)
      const scopes: string[] = (await gitlab(service, 'personal_access_tokens/self').catch(gone))?.scopes ?? []
      if (project.archived) say('bad', tr`Проект ${name} в GitLab в архиве, MR туда не открыть`)
      else if (scopes.length && !scopes.includes('api')) say('bad', tr`Ключу GitLab нужно право api, а у него ${scopes.join(', ')}`, { keys: 'gitlab' })
      else if (level && level < 30) say('bad', tr`Проект ${name}: нужна роль Developer, иначе MR не открыть`)
      else say('good', tr`Проект ${name} в GitLab открыт для вас`)
      if (flow.target && !await gitlab(service, `${path}/repository/branches/${encodeURIComponent(flow.target)}`).catch(none)) say('bad', tr`Проект ${name}: нет ветки «${flow.target}», куда идут MR`)
      await pushWorks(dir).then(() => say('good', tr('git пускает отправлять ветки')), error => say('bad', tr`git не даёт отправить ветку: ${redact((error as Error).message).slice(0, 300)}`))
      const stages = of('deploy'), wanted = [...new Set(stages.map(({ env = 'production' }) => env))]
      const there = new Set<string>()
      for (const env of wanted) if ((await gitlab(service, `${path}/environments`, { query: { name: env } })).length) there.add(env)
      const others = wanted.length > there.size ? (await gitlab(service, `${path}/environments`, { query: { per_page: 50 } })).map(({ name }: any) => String(name)) as string[] : []
      for (const { id, title, env = 'production' } of stages) {
        if (there.has(env)) say('good', tr`«${title}»: среда «${env}» в GitLab есть`)
        else say('bad', others.length ? tr`«${title}»: среды «${env}» нет. Есть: ${list(others)}` : tr`«${title}»: в этом проекте GitLab нет сред, выкатку не увидеть. Пропустите шаг или замените его на «Спросить меня»`, { step: id })
      }
    }) : [],
    ...of('chat').filter(({ to }) => to && has('rocketchat')).map(({ id, title, to = '' }) => part(async say => {
      const service = serviceOf(store, 'rocketchat', flow.chat), name = to.slice(1)
      if (!/^[@#]/.test(to)) return say('unsure', tr`«${title}»: адрес «${to}» проверится только при отправке. Понятнее @логин или #канал`, { step: id })
      const found = await (to.startsWith('@') ? rocket(service, 'users.info', { query: { username: name } }) : rocket(service, 'rooms.info', { query: { roomName: name } })).catch(none)
      if (found) say('good', tr`«${title}»: ${to} в чате есть`)
      else say('bad', tr`«${title}»: ${to} в чате не нашёлся`, { step: id })
    }, id)),
    of('request').length && has('desk') ? part(async say => {
      const service = serviceOf(store, 'desk')
      if (await servicedesk(service, `servicedesk/${encodeURIComponent(service.desk!)}/requesttype/${encodeURIComponent(service.request!)}`).catch(none)) say('good', tr('Service Desk принимает такие обращения'))
      else say('bad', tr('В Service Desk нет такого стола или вида обращений'), { keys: 'desk' })
    }) : [],
    ...of('watch').flatMap(({ id, title, probes = [], every = 10 }) => probes.filter(probe => probe.kind === 'http' || services(store).some(service => service.id === probe.service)).map(probe => part(async say => {
      const why = await ask(probe, services(store), every), what = probe.kind === 'http' ? new URL(probe.url).host : probe.query
      if (why) say('bad', tr`«${title}»: уже сейчас неладно, ${why}`, { step: id })
      else say('good', probe.kind === 'http' ? tr`«${title}»: ${what} отвечает` : tr`«${title}»: логи читаются, сейчас в них тихо`)
    }, id))),
  ])
  return [...missing, ...parts.flat()]
}

export interface Hints { envs: string[], statuses: string[], people: string[] }
/** What may be put into the fields of a flow. Whoever does not answer gives nothing. */
export async function hints(store: Store, flow: Flow): Promise<Hints> {
  const config = getConfig(), tracker = own(config.trackers ?? {}, flow.tracker ?? ''), dir = own(config.crews, flow.crew)?.project, key = flow.project?.trim()
  const named = (rows: any[]) => [...new Set(rows.map(({ name }) => String(name)))].slice(0, 100), nothing = () => [] as string[]
  const [envs, statuses, people] = await Promise.all([
    (async () => { const service = serviceOf(store, 'gitlab', flow.gitlab); return named(await gitlab(service, `projects/${encodeURIComponent(projectOn(service, await remoteUrl(dir!)))}/environments`, { query: { per_page: 50 } })) })().catch(nothing),
    (async () => named(key ? (await jira(tracker!, `project/${encodeURIComponent(key)}/statuses`)).flatMap(({ statuses = [] }: any) => statuses) : await jira(tracker!, 'status')))().catch(nothing),
    (async () => (await rooms(serviceOf(store, 'rocketchat', flow.chat), Date.now() - 30 * 86400_000)).sort((a, b) => b.at - a.at).flatMap(({ kind, slug }) => slug ? `${kind === 'd' ? '@' : '#'}${slug}` : []).slice(0, 60))().catch(nothing),
  ])
  return { envs, statuses, people }
}

// It answered that there is no such thing, which is an answer. Anything else is a trouble.
function none(error: unknown): undefined {
  if (error instanceof ServiceError && (error.status === 404 || error.status === 400)) return undefined
  throw error
}
