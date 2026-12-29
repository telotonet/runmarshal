import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The page in a real browser: Chrome without a window, a profile of its own, driven through its debugging port.
const { BATON_CHROME } = process.env // on another computer
const PATH = BATON_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
export const hasChrome = existsSync(PATH)

export type Page = Awaited<ReturnType<Awaited<ReturnType<typeof openChrome>>['open']>>

export async function openChrome() {
  const profile = mkdtempSync(join(tmpdir(), 'baton-chrome-'))
  // Tests run with their own HOME, where macOS has no keychain; without this Chrome asks to create one.
  const chrome = spawn(PATH, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', '--use-mock-keychain', ...BATON_CHROME ? ['--no-sandbox'] : [], 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  // Whoever stops the tests in the middle must not leave a browser behind.
  process.once('exit', () => chrome.kill('SIGKILL'))
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => process.exit(1))
  const gone = new Promise<never>((_, fail) => chrome.once('exit', () => fail(new Error('Chrome has closed'))))
  gone.catch(() => {})
  const address = await Promise.race([gone, new Promise<string>(done => {
    let text = ''
    chrome.stderr.on('data', piece => {
      text += piece
      const found = /ws:\/\/\S+/.exec(text)
      if (found) done(found[0])
    })
  })])
  const socket = new WebSocket(address)
  await new Promise(done => { socket.onopen = done })
  const waiting = new Map<number, (message: any) => void>()
  socket.onmessage = event => {
    const message = JSON.parse(event.data)
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  }
  let last = 0
  async function send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++last
    const answer = new Promise<any>(done => waiting.set(id, done))
    socket.send(JSON.stringify({ id, method, params, sessionId }))
    const { result, error } = await Promise.race([gone, answer])
    if (error) throw new Error(`${method}: ${error.message}`)
    return result
  }

  // Without animations: every change is on the screen at once.
  async function open(url: string, width: number, height: number) {
    // Every page remembers things for itself only.
    const { browserContextId } = await send('Target.createBrowserContext')
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    const say = (method: string, params?: object) => send(method, params, sessionId)
    const touch = width < 700
    await say('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: touch })
    await say('Emulation.setTouchEmulationEnabled', { enabled: touch })
    await say('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await say('Page.navigate', { url })
    const run = async <T>(code: string): Promise<T> => {
      const { result, exceptionDetails } = await say('Runtime.evaluate', { expression: code, returnByValue: true })
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value
    }
    const mouse = (type: string, x: number, y: number, button = 'left', clickCount = 1) => say('Input.dispatchMouseEvent', { type, x, y, button, buttons: type === 'mouseReleased' ? 0 : button === 'left' ? 1 : 2, clickCount })
    return {
      run, say,
      async until(code: string): Promise<void> {
        const end = Date.now() + 15_000
        while (!await run(`Boolean(${code})`).catch(() => false)) {
          if (Date.now() > end) throw new Error(`never became true: ${code}`)
          await new Promise(done => setTimeout(done, 30))
        }
      },
      box: (selector: string) => run<{ x: number, y: number, right: number, bottom: number, width: number, height: number }>(`document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`),
      press: (x: number, y: number) => mouse('mousePressed', x, y),
      moveTo: (x: number, y: number) => mouse('mouseMoved', x, y),
      release: (x: number, y: number) => mouse('mouseReleased', x, y),
      async other(x: number, y: number) {
        await mouse('mousePressed', x, y, 'right')
        await mouse('mouseReleased', x, y, 'right')
      },
      async twice(x: number, y: number) {
        for (const count of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await mouse(type, x, y, 'left', count)
      },
      wheel: (x: number, y: number, deltaY: number) => say('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY }),
      touch: (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { x: number, y: number }[], timestamp?: number) => say('Input.dispatchTouchEvent', { type, touchPoints: points, timestamp }),
      motion: () => say('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] }),
      write: (text: string) => say('Input.insertText', { text }),
      async key(key: string, windowsVirtualKeyCode: number, text?: string, modifiers = 0) {
        await say('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode, text, modifiers })
        await say('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode })
      },
      close: () => send('Target.disposeBrowserContext', { browserContextId }),
    }
  }

  async function close(): Promise<void> {
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const closed = new Promise(done => chrome.once('exit', done))
      chrome.kill()
      await closed
    }
    // What Chrome has started besides, its updater for one, lives on and holds the pipe, and the tests would never end.
    chrome.stderr.destroy()
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  return { open, close }
}
