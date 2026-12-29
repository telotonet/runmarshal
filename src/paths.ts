import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

export function paths(): { config: string, token: string, keys: string, db: string, data: string, log: string } {
  const home = process.env.BATON_HOME
  const conf = home ? resolve(home) : join(homedir(), '.config/baton')
  const data = home ? conf : join(homedir(), '.local/share/baton')
  return {
    config: join(conf, 'config.json'),
    token: join(conf, 'token'),
    keys: join(conf, 'keys'),
    db: join(data, 'baton.db'),
    data,
    log: join(data, 'baton.log'),
  }
}

export function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path
}

const MOST = 1024 * 1024

/** The beginning of a file of somebody's project; empty when there is none. A repository may bring anything under any name:
 *  a link to a device never ends, one that leads out of `root` shows what is not of the project, and a pipe waits forever. */
export function readInside(root: string, name: string): string {
  let handle: number | undefined
  try {
    const real = realpathSync.native(join(root, name))
    if (!real.startsWith(realpathSync.native(root) + sep)) return ''
    handle = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(handle)
    if (!stat.isFile()) return ''
    const text = Buffer.alloc(Math.min(stat.size, MOST))
    return text.toString('utf8', 0, readSync(handle, text, 0, text.length, 0))
  } catch {
    return ''
  } finally {
    if (handle !== undefined) closeSync(handle)
  }
}
