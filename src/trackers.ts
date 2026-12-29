import { getConfig, isLocal, isTrackerUrl, own, updateConfig } from './config.ts'
import { projects } from './jira.ts'
import { foundTrackers } from './secrets.ts'
import type { Config, SourceConfig, TrackerConfig, TrackerViews } from './types.ts'

// Which Jira the owner has connected. A key is never shown: baton keeps only where it lies.

const hostOf = ({ url }: Pick<TrackerConfig, 'url'>) => new URL(url).host
const sameUrl = (a: string, b: string) => new URL(a).href.replace(/\/+$/, '') === new URL(b).href.replace(/\/+$/, '')

/** The Jira of a company that this source reads. One on this very Mac belongs to the owner. */
export function companyOf(config: Config, { tracker }: Pick<SourceConfig, 'tracker'>): string | undefined {
  const known = tracker === undefined ? undefined : own(config.trackers ?? {}, tracker)
  return known && !isLocal(known.url) ? hostOf(known) : undefined
}

export function trackerOf(config: Config, { tracker }: Pick<SourceConfig, 'tracker'>): TrackerConfig {
  const known = own(config.trackers ?? {}, tracker ?? '')
  if (!known) throw new Error('Эта Jira не подключена. Выберите другую')
  return known
}

export function trackerViews(config: Config): TrackerViews {
  const known = Object.entries(config.trackers ?? {})
  return {
    trackers: known.map(([id, tracker]) => ({
      id, name: tracker.name ?? hostOf(tracker), host: hostOf(tracker), ...(!isLocal(tracker.url) && { company: true as const }),
      ...(Object.values(config.sources).some(source => source.tracker === id) && { used: true as const }),
    })),
    found: foundTrackers().filter(({ url }) => !known.some(([, tracker]) => sameUrl(tracker.url, url))).map(tracker => ({ name: tracker.name, host: hostOf(tracker) })),
  }
}

/** By the name of a server in the settings of opencode, or by an address and the name of a record in Keychain. */
export async function connectTracker({ found, url, keychain }: Record<string, unknown>): Promise<{ id: string, message: string }> {
  let tracker: TrackerConfig | undefined
  if (found !== undefined) {
    tracker = foundTrackers().find(({ name }) => name === found)
    if (!tracker) throw new Error('В настройках opencode такой Jira больше нет')
  } else {
    if (!isTrackerUrl(url)) throw new Error('Адрес Jira: нужен https://, без имени, пароля и вопросительного знака')
    if (typeof keychain !== 'string' || !keychain.trim()) throw new Error('Напишите, как называется запись с ключом в Связке ключей')
    tracker = { type: 'jira', url, token: `keychain:${keychain.trim()}` }
  }
  const ready = { type: tracker.type, url: tracker.url, token: tracker.token }
  // Nothing is written until the key has opened something.
  await projects(ready)
  const known = Object.entries(getConfig().trackers ?? {})
  let id = known.find(([, tracker]) => sameUrl(tracker.url, ready.url))?.[0] ?? 'jira'
  for (let number = 2; known.some(([other, tracker]) => other === id && !sameUrl(tracker.url, ready.url)); number++) id = `jira-${number}`
  updateConfig(raw => { (raw.trackers ??= {})[id] = { ...raw.trackers[id], ...ready } })
  return { id, message: `Jira ${hostOf(ready)} подключена. baton будет только читать` }
}

export function removeTracker(id: string): void {
  const config = getConfig()
  if (!own(config.trackers ?? {}, id)) throw new Error('Эта Jira и так не подключена')
  if (Object.values(config.sources).some(({ tracker }) => tracker === id)) throw new Error('Из этой Jira ещё берут задачи. Сначала уберите постоянные дела с ней')
  updateConfig(raw => {
    delete raw.trackers[id]
    if (!Object.keys(raw.trackers).length) delete raw.trackers
  })
}
