import { tr } from './language.ts'
import type { Graph } from '../src/types.ts'
import { door, tab, useMachine } from './kept.ts'

export interface Machine { id: string, name: string, port: number }
const LIST = 'baton-machines', CURRENT = 'baton-current', GO = 'baton-visit'
export const local: Machine = { id: 'local', name: tr('Этот компьютер'), port: Number(globalThis.location?.port) }
const key = (machine: Machine) => machine.id === local.id ? 'baton-page' : 'baton-page:' + machine.id
export const ticket = (machine: Machine) => (machine.id === local.id ? door : tab).get(key(machine))
const validPort = (port: number) => Number.isInteger(port) && port >= 1024 && port <= 65535

function saved(): Machine[] {
  try {
    return JSON.parse(tab.get(LIST) ?? '[]').filter((m: Machine) => validPort(m.port) && typeof m.name === 'string' && /^peer-[a-f0-9-]+$/.test(m.id) && ticket(m))
  } catch { return [] }
}

export const machines = [local, ...saved()]
// The destination of every action, including a delayed one, stays fixed for the lifetime of the page.
export const current = (!globalThis.location?.hash && machines.find(m => m.id === tab.get(CURRENT))) || local
if (current !== local) useMachine(current.id)
else tab.drop(CURRENT)

/** Comes in by the one-time code of the link. */
export async function enter(code: string): Promise<void> {
  const response = await fetch('/ui/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
  if (response.ok) door.set(key(local), (await response.json()).token)
}

/** Without a pass the page cannot let itself in, so the service opens a new one in the browser of the owner. */
export async function reopen(): Promise<string> {
  try {
    const response = await fetch('/ui/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ marshal: location.pathname.endsWith('/marshal') }) })
    return response.ok ? tr('Открыл в вашем браузере.') : (await response.json()).error.message
  } catch { return tr('RunMarshal сейчас не запущен.') }
}

export function visit(machine: Machine, target = ''): void {
  tab.set(CURRENT, machine.id)
  tab.set(GO, JSON.stringify({ id: machine.id, target }))
  location.reload()
}

export function arrival(): string | undefined {
  const request = tab.get(GO)
  tab.drop(GO)
  if (request) {
    const { id, target } = JSON.parse(request)
    if (current.id === id) return target
  }
}

export function requestPage(machine: Machine, path: string, options: RequestInit = {}): Promise<Response> {
  const token = ticket(machine)
  if (!token || !path.startsWith('/api/')) throw new Error(tr('Откройте страницу заново'))
  const headers = new Headers(options.headers)
  if (machine === local) headers.set('authorization', 'Bearer ' + token)
  else headers.set('x-baton-page', token)
  const base = machine === local ? '' : 'http://127.0.0.1:' + machine.port
  return fetch(base + path, { ...options, headers, redirect: 'error', credentials: 'omit', cache: 'no-store' })
}

export async function snapshot(machine: Machine): Promise<Graph> {
  const response = await requestPage(machine, '/api/graph', { signal: AbortSignal.timeout(5000) })
  if (response.status === 401) throw new Error(tr('Войдите заново'))
  if (!response.ok) throw new Error(tr('Граф недоступен'))
  const graph = await response.json()
  if (graph.v !== 1 || !Array.isArray(graph.crews)) throw new Error(tr('Нужна новая версия baton'))
  return graph
}

export async function pair(title: string, link: string): Promise<Machine> {
  const name = title.trim()
  const [, number, code] = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/ui#([a-zA-Z0-9_-]{32})$/.exec(link.trim()) ?? []
  const port = Number(number)
  if (!code || !validPort(port)) throw new Error(tr('Нужна одноразовая ссылка из baton pair'))
  if (machines.some(m => m.port === port)) throw new Error(tr('Этот порт уже занят. Отключите прежнюю машину или выберите другой порт.'))
  if (!name || name.length > 32 || machines.some(m => m.name.toLowerCase() === name.toLowerCase())) throw new Error(tr('Укажите уникальное имя до 32 символов'))
  const machine = { id: 'peer-' + crypto.randomUUID(), name, port }
  const response = await fetch('http://127.0.0.1:' + port + '/ui/login', {
    method: 'POST', headers: { 'x-baton-page': 'pair', 'content-type': 'application/json' },
    body: JSON.stringify({ code }), credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error(tr('Получите свежую ссылку через baton pair'))
  const { token } = await response.json()
  if (typeof token !== 'string' || !token) throw new Error(tr('Нет ответа от baton'))
  tab.set(key(machine), token)
  machines.push(machine)
  tab.set(LIST, JSON.stringify(machines.slice(1)))
  return machine
}

export function disconnect(machine: Machine): void {
  if (machine === local || !machines.includes(machine)) return
  machines.splice(machines.indexOf(machine), 1)
  tab.drop(key(machine))
  tab.set(LIST, JSON.stringify(machines.slice(1)))
  try {
    for (const k of Object.keys(sessionStorage)) if (k.startsWith(machine.id + ':')) sessionStorage.removeItem(k)
  } catch { /* no storage */ }
  if (current === machine) visit(local)
}
