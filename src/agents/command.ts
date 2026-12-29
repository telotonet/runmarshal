import { fenceAfter } from '../handoff.ts'
import { redact } from '../secrets.ts'
import { skillFlags, withSkills } from '../skills.ts'
import type { AgentDriver } from '../types.ts'
import { crashed, drive, withBounds, withReads } from './process.ts'

const LONGEST = 200 // lines of a block: whatever is longer was never closed, or is too long to wait for

export const command: AgentDriver = {
  async *run(id, config, request) {
    const template = config.command ?? []
    if (!template.length) {
      yield { type: 'end', failure: { kind: 'crash', message: `У агента ${id} не задана команда`, scope: 'model' } }
      return
    }
    const skills = request.skills && skillFlags('command', request.skills)
    const prompt = withBounds(withReads(withSkills(request.prompt, skills), request.reads))
    const argv = template.map(arg => arg.replace(/\{(prompt|dir)\}/g, (_, name) => name === 'dir' ? request.dir : prompt))
    const input = template.some(arg => arg.includes('{prompt}')) ? '' : prompt
    const said = (text: string) => text.trim() ? { events: [{ type: 'text' as const, text: redact(text) }] } : {}
    // A block of code is one thing: line by line nobody would know that it is not speech.
    let block: string[] = [], open = ''
    let torn = false // it was too long, and its rest comes line by line
    yield* drive(() => ({ argv, env: skills?.env }), config, request, input, {
      line(text) {
        const after = fenceAfter(text, open), closes = open !== '' && !after
        if (!open && (!after || (torn && !/\w/.test(text)))) {
          torn &&= !after
          return said(text)
        }
        open = after
        block.push(text)
        torn = !closes && block.length >= LONGEST
        // Whoever prints is alive.
        if (!closes && !torn) return { events: [{ type: 'thought', text: '' }] }
        const whole = block.join('\n')
        block = []
        open = ''
        return said(whole)
      },
      end: exit => ({ ...said(block.join('\n')), failure: exit.code === 0 ? undefined : crashed(exit) }),
    })
  },
}
