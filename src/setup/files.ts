import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function readText(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined
}

// Returns the backup path, or undefined when there was nothing to back up or nothing to change.
export function writeWithBackup(file: string, content: string, now = Date.now()): string | undefined {
  const target = existsSync(file) ? realpathSync(file) : file
  const previous = readText(target)
  if (previous === content) return undefined
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  let backup: string | undefined
  if (previous !== undefined) {
    let stamp = Math.floor(now / 1000)
    while (existsSync(backup = `${file}.bak-baton-${stamp}`)) stamp++
    copyFileSync(target, backup)
    chmodSync(backup, 0o600)
  }
  const temp = `${target}.${process.pid}.tmp`
  writeFileSync(temp, content, { mode: 0o600 })
  renameSync(temp, target)
  return backup
}
