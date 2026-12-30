import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ClientError } from './client.ts'
import { call, TOOLS } from './mcp.ts'
import { expandHome } from './paths.ts'

// The tools of the MCP server as commands, for an agent that was opened before baton came: "baton submit" is baton_submit.

export async function runTool(command: string, words: string[]): Promise<void> {
  const { input, required = [], words: loose } = TOOLS[`baton_${command}`]
  const kind = (key: string) => (input[key] as { type: string }).type
  let parsed
  try {
    parsed = parseArgs({
      args: words, allowPositionals: true,
      options: Object.fromEntries(Object.keys(input).map(key => [key, {
        type: kind(key) === 'boolean' ? 'boolean' as const : 'string' as const, multiple: kind(key) === 'array', ...(key === 'project' && { short: 'C' }),
      }])),
    })
  } catch (error) {
    throw new ClientError(`Непонятные параметры: ${(error as Error).message}. Есть: ${Object.keys(input).map(key => `--${key}`).join(', ')}`)
  }
  const args: Record<string, any> = { ...parsed.values }
  // "baton result 12" and "baton submit -C /app почини тесты": what is missing comes from the words without a name.
  const missing = required.filter(key => key !== 'project' && args[key] === undefined)
  const rest = parsed.positionals
  // "baton exclude gpt" is a ban: every word is one of its own. After "--remove" nobody knows what a word is for.
  if (loose && rest.length && !Object.keys(args).some(key => kind(key) === 'array')) args[loose] = rest.splice(0)
  if (rest.length && !missing.length) throw new ClientError(`Лишнее: ${rest.join(' ')}. Есть: ${Object.keys(input).map(key => `--${key}`).join(', ')}`)
  missing.forEach((key, i) => { args[key] = i === missing.length - 1 ? rest.slice(i).join(' ') : rest[i] })
  for (const key of Object.keys(args)) {
    if (kind(key) === 'number' || kind(key) === 'integer') args[key] = Number(args[key])
    if (kind(key) === 'object' || key === 'parts' && command === 'mission') {
      try {
        args[key] = JSON.parse(String(args[key]))
      } catch {
        throw new ClientError(`--${key}: нужен JSON, например '{"fixes": 2}'`)
      }
    }
  }
  if (args.project) args.project = resolve(expandHome(args.project))
  const { content, isError } = await call(`baton_${command}`, args)
  const text = content[0].text.replace(/\bbaton_(?=[a-z])/g, 'baton ')
  if (isError) throw new ClientError(text)
  console.log(text)
}
