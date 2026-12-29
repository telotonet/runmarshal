import { basename } from 'node:path'
import { clipLine, withoutVerdict } from './handoff.ts'

// What an agent does and says, in plain words.

const READING = /^(?:cat|ls|rg|grep|find|head|tail|sed -n|wc|tree|pwd|git (?:status|diff|log|show|blame|ls-files))\b/
const CHECKING = /\b(?:tests?|pytest|jest|vitest|e?slint|lint|tsc|typecheck|check|clippy|mypy|ruff|build|make)\b/i
export const NAMELESS = 'Помощник' // until the name of a helper is known
export const CALLS = /^(?:agent|task|subagent|spawn_agent)$/
const TOOLS: [names: RegExp, say: (summary: string) => string][] = [
  [/^(?:edit|multiedit|write|patch|apply_patch|notebookedit)$/, summary => `правит ${fileName(summary) ?? 'файлы'}`],
  [/^(?:read|view)$/, summary => `читает ${fileName(summary) ?? 'проект'}`],
  [/^(?:grep|glob|search|list|ls)$/, () => 'читает проект'],
  [/^(?:bash|shell)$/, summary => shellWords(summary)],
  [CALLS, () => 'зовёт помощника'],
  [/^web/, () => 'ищет в интернете'],
  [/^(?:todowrite|todoread|update_plan)$/, () => 'продумывает порядок работы'],
]

function fileName(summary: string): string | undefined {
  const name = basename(summary.split(', ')[0])
  return name && !/[{}"<>*]/.test(name) ? clipLine(name, 40) : undefined
}

function shellWords(summary: string): string {
  const command = summary.replace(/^\S*sh -l?c ['"]?/, '').replace(/^cd \S+ *(?:&&|;) */, '')
  return READING.test(command) ? 'читает проект' : CHECKING.test(command) ? 'запускает проверку' : 'выполняет команду'
}

/** A deed as the journal keeps it, "edit: src/cart.ts": "правит cart.ts". */
export function deedWords(text: string): string {
  const colon = text.indexOf(': ')
  const name = text.slice(0, colon < 0 ? undefined : colon).toLowerCase()
  return TOOLS.find(([names]) => names.test(name))?.[1](text.slice(colon + 2)) ?? 'работает'
}

// Some services give their thoughts only as a cipher, which the model needs back and nobody can read.
const CIPHER = /[A-Za-z0-9+]{20,}/g
const isCipher = (word: string): boolean => word.length >= 40 && (word.match(CIPHER) ?? []).some(run => /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run))

/** Only what is meant for people: no code, no plan for baton, no "BATON: DONE". Empty when nothing is left. */
export function spoken(text: string): string {
  const said = withoutVerdict(text)
    // A block that is still being written has no end yet.
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?)?(?:\n[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))/gm, '')
    .replace(/^[ \t]*[{[]\s*["{[][\s\S]*[}\]][ \t]*$/gm, '')
  return said.split('\n').filter(line => !/^[\s*_`>#-]*BATON:/i.test(line) && !line.trim().split(/\s+/).every(isCipher))
    .map(line => line.replace(/^\s*(?:#{1,6}|>|[*-])\s+/, '').replace(/\*\*|`/g, '').trim()).filter(Boolean).join('\n')
}
