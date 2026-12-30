import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { paths } from './paths.ts'
import { providers } from './registry.ts'

// The key lives outside the database and backup directory. Never pass secret values in argv or MCP.
function read(file:string) {
  const fd = openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    if (!s.isFile() || s.uid !== process.getuid?.() || s.mode & 0o077 || s.size > 32768) throw Error('Expected a private file')
    return readFileSync(fd)
  } finally { closeSync(fd) }
}
function master() {
  const file = process.env.RUNMARSHAL_VAULT_KEY_FILE
  if (!file || !isAbsolute(file)) throw Error('Set RUNMARSHAL_VAULT_KEY_FILE')
  const key = read(file)
  if (key.length !== 32) throw Error('Expected a 32-byte key')
  return key
}
function fileFor(provider:string,slot:string) {
  if (![...providers,'login'].includes(provider) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(slot)) throw Error('Invalid vault reference')
  return join(paths().data,'vault',provider+'-'+slot+'.bin')
}
export function putCredential(provider:string,slot:string,token:string) {
  if (!token || Buffer.byteLength(token)>16000) throw Error('Invalid input')
  const file = fileFor(provider,slot)
  const dir = join(paths().data,'vault')
  mkdirSync(dir,{recursive:true,mode:0o700})
  chmodSync(dir,0o700)
  const nonce = randomBytes(12), key = master()
  const cipher = createCipheriv('aes-256-gcm',key,nonce)
  key.fill(0)
  cipher.setAAD(Buffer.from(provider+'/'+slot))
  const bytes = Buffer.concat([nonce,cipher.update(token),cipher.final(),cipher.getAuthTag()])
  const tmp = file+'.'+randomBytes(12).toString('hex')
  writeFileSync(tmp,bytes,{mode:0o600,flag:'wx'})
  renameSync(tmp,file)
}
export function credential(provider:string,slot:string) {
  const bytes = read(fileFor(provider,slot)), key = master()
  const cipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12))
  key.fill(0)
  cipher.setAAD(Buffer.from(provider+'/'+slot))
  cipher.setAuthTag(bytes.subarray(-16))
  return Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString()
}
if (import.meta.main) {
  const [action,provider,slot] = process.argv.slice(2)
  if (action === 'delete') unlinkSync(fileFor(provider,slot))
  else if (action === 'put' && !process.stdin.isTTY) putCredential(provider,slot,readFileSync(0,'utf8').replace(/\r?\n$/,''))
  else throw Error('Pipe a secret to node src/vault.ts put PROVIDER SLOT or use delete PROVIDER SLOT')
}
