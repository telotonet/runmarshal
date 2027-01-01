import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { OFFICE_ROUTES } from './office.ts'

const CODE_LIFE = 2 * 60_000
const PAGE_LIFE = 7 * 24 * 60 * 60_000

// Everything that adds a service or an agent, or touches a key, needs the main token. `through` only picks from what opencode is signed in to.
// The owner makes projects here and gives tasks, so the page may name a folder: every one goes through places.ts first. The check of a project is a command too,
// and the owner sets it here on purpose: the page is his, see "Настройки" in docs/FACTORY.md.
const PAGE_ROUTES = new Set([
  'GET registry', 'POST registry',
  'POST missions', 'GET canvas', 'POST canvas', 'DELETE canvas/:id',
  'POST orders', 'GET charts', 'POST charts', 'DELETE charts/:id',
  'GET external', 'GET graph', 'GET board', 'GET events', 'GET tasks', 'GET tasks/:id', 'GET tasks/:id/result', 'GET tasks/:id/handover', 'GET tasks/:id/talk',
  'POST tasks/:id/stop', 'POST tasks/:id/resume', 'POST tasks/:id/say', 'POST tasks/:id/switch', 'POST tasks/:id/undo', 'POST tasks/:id/accept', 'POST tasks/:id/reject', 'POST tasks/:id/forget',
  'GET crews/:id/memory',
  'POST heal', 'POST links', 'DELETE links/:id', 'GET links/:id/news', 'POST say', 'PUT exclude', 'PUT crews/:id/exclude', 'GET crews/:id/permit', 'POST crews/:id/permit', 'GET crews/:id/connections',
  'POST sources', 'GET sources/:id', 'PATCH sources/:id', 'DELETE sources/:id', 'POST sources/:id/check', 'POST sources/:id/skip',
  'GET trackers', 'POST trackers', 'DELETE trackers/:id', 'GET trackers/:id/projects',
  'GET settings', 'PATCH settings', 'GET ais', 'GET plans', 'PATCH crews/:id', 'POST crews/:id/roles', 'GET through', 'POST through',
  'GET projects', 'GET place', 'POST pick', 'POST folders', 'POST clones', 'GET clones', 'GET clones/:id', 'DELETE clones/:id',
  'POST crews', 'DELETE crews/:id', 'POST crews/:id/show', 'POST tasks', 'POST goals', 'PATCH links/:id', 'POST areas', 'PATCH areas/:id', 'DELETE areas/:id', 'POST probe',
  'PUT places', 'DELETE places', 'DELETE places/:id',
  'GET crews/:id/skills', 'PUT crews/:id/skills', 'PUT skills/:id',
])
export const pageMay = (route: string): boolean => PAGE_ROUTES.has(route) || OFFICE_ROUTES.includes(route)

// An agent holds the main token, and what only the owner may decide is not for it.
// This stops an agent that goes on without a word, not one that opens a page to get around it.
const OWNER_ROUTES = new Set([
  'GET registry',
  'DELETE canvas/:id',
  'DELETE charts/:id',
  'POST crews/:id/permit', 'POST trackers', 'DELETE trackers/:id',
  // What the agents say among themselves, and which of the owner's own skills they may see.
  'GET tasks/:id/talk', 'GET links/:id/news', 'GET crews/:id/skills', 'PUT crews/:id/skills', 'PUT skills/:id',
  // What the crew remembers of its past tasks, and what the owner hides from it.
  'GET crews/:id/memory', 'POST tasks/:id/forget',
  // Where he has put the circles with his own hand.
  'PUT places', 'DELETE places', 'DELETE places/:id',
  'GET board',
])
export const pageOnly = (route: string): boolean => OWNER_ROUTES.has(route) || OFFICE_ROUTES.includes(route)

export function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

// The codes live in memory. A token of a page carries its own end and is signed, so an open page outlives a restart of the daemon.
export class PageAccess {
  private codes = new Map<string, number>()
  private secret: string
  private now: () => number

  constructor(secret: string, now: () => number = Date.now) {
    this.secret = secret
    this.now = now
  }

  issue(): string {
    for (const [code, until] of this.codes) if (until <= this.now()) this.codes.delete(code)
    const code = randomBytes(24).toString('base64url')
    this.codes.set(code, this.now() + CODE_LIFE)
    return code
  }

  login(code: unknown): string | undefined {
    const until = typeof code === 'string' ? this.codes.get(code) : undefined
    if (until === undefined) return undefined
    this.codes.delete(code as string)
    return until > this.now() ? this.sign(`${this.now() + PAGE_LIFE}.${randomBytes(16).toString('hex')}`) : undefined
  }

  knows(given: string): boolean {
    const claim = given.slice(0, given.lastIndexOf('.'))
    return sameToken(given, this.sign(claim)) && Number(claim.split('.')[0]) > this.now()
  }

  private sign(claim: string): string {
    return `${claim}.${createHmac('sha256', this.secret).update(`page ${claim}`).digest('hex')}`
  }
}

const WEB = join(import.meta.dirname, '../web')
const HEADERS = {
  'content-security-policy': "default-src 'self'; connect-src 'self' http://127.0.0.1:*; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'cache-control': 'no-cache', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
}

// A name has no dots or slashes, so nothing outside web/ can be asked for. Imports between modules keep their .ts.
export function pageFile(pathname: string): { headers: Record<string, string>, body: string } | undefined {
  const [, name, kind] = /^\/ui\/([a-z][a-z0-9-]*)\.(js|ts|css|svg)$/.exec(pathname) ?? []
  const marshal = pathname === '/ui/marshal'
  if (pathname !== '/ui' && !marshal && !name) return undefined
  const [file, type] = marshal ? ['marshal.html', 'text/html'] : !name ? [process.env.RUNMARSHAL_LANG === 'ru' ? 'index.ru.html' : 'index.html', 'text/html'] : kind === 'css' ? [`${name}.css`, 'text/css']
    : kind === 'svg' ? [`${name}.svg`, 'image/svg+xml'] : [`${name}.ts`, 'text/javascript']
  try {
    const read = readFileSync(join(WEB, file), 'utf8'), text = marshal && process.env.RUNMARSHAL_LANG !== 'ru' ? read.replace('lang="ru"', 'lang="en"') : read
    return { headers: { ...HEADERS, 'content-type': `${type}; charset=utf-8` }, body: type === 'text/javascript' ? stripTypeScriptTypes(text) : text }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}
