import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { paths } from './paths.ts'
import { providers } from './registry.ts'
import { resolveSecret } from './secrets.ts'
import type { Store } from './store.ts'

// The key lives outside the database and backup directory. Never pass secret values in argv or MCP.
function read(file:string) {
  const fd = openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    if (!s.isFile() || s.uid !== process.getuid?.() || s.mode & 0o077 || s.size > 32768) throw Error('Expected a private file')
    return readFileSync(fd)
  } finally { closeSync(fd) }
}
// Without a key file of the owner's own, one is made next to the settings, apart from the data and its backups.
function master(create = false) {
  const own = process.env.RUNMARSHAL_VAULT_KEY_FILE, file = own || join(dirname(paths().config),'vault.key')
  if (!isAbsolute(file)) throw Error('Set RUNMARSHAL_VAULT_KEY_FILE')
  if (create && !own && !existsSync(file)) {
    mkdirSync(dirname(file),{recursive:true,mode:0o700})
    writeFileSync(file,randomBytes(32),{mode:0o600,flag:'wx'})
  }
  const key = read(file)
  if (key.length !== 32) throw Error('Expected a 32-byte key')
  return key
}
function fileFor(provider:string,slot:string) {
  if (![...providers,'login','key'].includes(provider) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(slot)) throw Error('Invalid vault reference')
  return join(paths().data,'vault',provider+'-'+slot+'.bin')
}
export function putCredential(provider:string,slot:string,token:string) {
  if (!token || Buffer.byteLength(token)>16000) throw Error('Invalid input')
  const file = fileFor(provider,slot)
  const dir = join(paths().data,'vault')
  mkdirSync(dir,{recursive:true,mode:0o700})
  chmodSync(dir,0o700)
  const nonce = randomBytes(12), key = master(true)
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

// ---------- the safe of the owner ----------

/** What is known about a secret without its value. The value goes in from the page and never comes back to it. */
export interface Secret {
  id: string
  name: string             // "Бот в Telegram"
  env: string              // under this name the agents of `crews` get it
  login?: string
  note?: string
  crews: string[]          // whose agents see it, nobody by default
  at: number
}

const wrong = (why: string): never => { throw new Error(why) }
const envName = (name: string) => name.normalize('NFKD').replace(/[^A-Za-z0-9]+/g,'_').replace(/^_+|_+$/g,'').toUpperCase()
const RESERVED = /^(?:PATH|HOME|SHELL|USER|PWD|NODE_OPTIONS|(?:BATON|GIT|DYLD|LD|SSH|CLAUDE|ANTHROPIC|CODEX|OPENCODE|RUNMARSHAL|NODE|NPM|PYTHON|ZDOTDIR|BASH)(?:_.*)?)$/

export function saveSecret(store: Store, crews: string[], body: Record<string, unknown>): Secret {
  const text = (field: string, most = 200) => typeof body[field] === 'string' ? (body[field] as string).trim().slice(0,most) : undefined
  const old = body.id === undefined ? undefined : store.doc<Secret>('secret',String(body.id)) ?? wrong('Этого ключа больше нет')
  const name = text('name',80) || old?.name || wrong('Как назвать ключ?')
  const env = text('env',60)?.toUpperCase() || old?.env || envName(name) || 'SECRET'
  if (!/^[A-Z][A-Z0-9_]*$/.test(env)) wrong('Имя переменной: латинские буквы, цифры и подчёркивание')
  if (RESERVED.test(env)) wrong(`Переменная ${env} занята системой, назовите иначе`)
  if (store.docs<Secret>('secret').some(other => other.env === env && other.id !== old?.id)) wrong(`Переменная ${env} уже занята другим ключом`)
  const given = body.crews === undefined ? old?.crews ?? [] : Array.isArray(body.crews) ? body.crews.map(String) : wrong('crews: нужен список команд')
  const stranger = given.find(id => !crews.includes(id))
  if (stranger !== undefined && !old?.crews.includes(stranger)) wrong('Такой команды нет')
  const value = typeof body.value === 'string' ? body.value.trim() : ''
  if (!old && !value) wrong('Вставьте сам ключ или пароль')
  const id = old?.id ?? randomBytes(6).toString('hex')
  if (value) putCredential('key',id,value)
  const login = text('login') ?? old?.login, note = text('note',500) ?? old?.note
  const saved = store.putDoc<Secret>('secret',id,{ id, name, env, crews: given, at: value ? Date.now() : old!.at, ...(login && { login }), ...(note && { note }) })
  resolveSecret('vault:'+id) // from now on it is cut out of everything agents say
  return saved
}

export function removeSecret(store: Store, id: string): void {
  if (!store.doc('secret',id)) wrong('Этого ключа больше нет')
  const file = fileFor('key',id)
  if (existsSync(file)) unlinkSync(file)
  store.dropDoc('secret',id)
}

/** The environment of the agents of a crew. */
export function secretsFor(store: Store, crew?: string): Record<string, string> {
  if (crew === undefined) return {}
  return Object.fromEntries(store.docs<Secret>('secret').filter(secret => secret.crews.includes(crew))
    .flatMap(({ id, env }) => { const value = resolveSecret('vault:'+id); return value ? [[env, value]] : [] }))
}

if (import.meta.main) {
  const [action,provider,slot] = process.argv.slice(2)
  if (action === 'delete') unlinkSync(fileFor(provider,slot))
  else if (action === 'put' && !process.stdin.isTTY) putCredential(provider,slot,readFileSync(0,'utf8').replace(/\r?\n$/,''))
  else throw Error('Pipe a secret to node src/vault.ts put PROVIDER SLOT or use delete PROVIDER SLOT')
}
