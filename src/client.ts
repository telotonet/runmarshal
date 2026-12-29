import { configError, getConfig } from './config.ts'
import { paths } from './paths.ts'
import { readText } from './setup/files.ts'

// How the CLI and the MCP server talk to the daemon.

export class ClientError extends Error {
  status?: number
}

export const NOT_RUNNING = 'Демон baton не запущен. Запустите: baton up'

export async function request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${getConfig().port}${path}`, {
      method,
      headers: { authorization: `Bearer ${readText(paths().token)?.trim() ?? ''}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (error) {
    // With a broken config even the port is a guess, so the config is what the owner must hear about.
    if ((error as any).cause?.code === 'ECONNREFUSED') throw new ClientError(configError() ?? NOT_RUNNING)
    throw error
  }
  if (response.status === 401 && configError()) throw new ClientError(configError())
  if (!response.ok) {
    const answer: any = await response.json().catch(() => undefined)
    throw Object.assign(new ClientError(answer?.error?.message ?? `демон ответил ${response.status}`), { status: response.status })
  }
  return response
}

export const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T> =>
  await (await request(method, `/api/${path}`, body)).json() as T
