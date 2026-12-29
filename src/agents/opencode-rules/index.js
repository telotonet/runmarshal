import { globSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'

// opencode itself reads the instructions of the project together with those of the owner, which are not meant for models of other companies.
// So baton switches that part of it off, and this plugin gives back those of the project alone. When it does not load, nothing personal leaks.
// It also tells the agent "plan" of its limits, see OWN_PLAN in ../opencode.ts.

const within = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
const real = path => {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/** The project's folders from the one of the agent up. What lies right in the home folder is personal, even when that is a repository. */
function foldersOf({ directory, project }) {
  const start = real(directory), home = real(homedir()), personal = path => home !== undefined && within(path, home)
  if (!start || personal(start)) return []
  const root = real(project.directory), folders = [start]
  if (!root || personal(root)) return folders
  while (within(root, folders.at(-1)) && folders.at(-1) !== root) folders.push(dirname(folders.at(-1)))
  return folders
}

// A repository may bring a link that leads out of it.
function readInside(root, path) {
  const file = real(path)
  if (!file || !within(root, file) || !statSync(file).isFile()) return undefined
  return { path, content: readFileSync(file, 'utf8') }
}

function rulesOf(location, configs) {
  const folders = foldersOf(location), root = folders.at(-1)
  if (!root) return []
  const found = [
    ...folders.map(folder => readInside(root, join(folder, 'AGENTS.md')) ?? readInside(root, join(folder, 'CLAUDE.md'))),
    // Those that the settings of the project name.
    ...configs.filter(({ from }) => within(root, real(from) ?? '')).flatMap(({ from, files }) => files.flatMap(mask => globSync(mask, { cwd: from })).map(path => readInside(root, join(from, path)))),
  ]
  return [...new Map(found.filter(Boolean).map(rule => [rule.path, rule])).values()]
}

const PLAN = 'You are in Plan mode: explore, check and answer. Do not modify any files or ask a subagent to do so, even if the user asks you to implement changes.'

export default {
  id: 'baton.rules',
  async setup(ctx) {
    await ctx.session.hook('context', event => {
      if (event.agent === 'plan') event.system.push({ type: 'text', text: PLAN })
      const rules = rulesOf(ctx.location, ctx.options?.configs ?? [])
      if (rules.length) event.system.push({ type: 'text', text: rules.map(({ path, content }) => `Instructions from: ${path}\n${content}`).join('\n\n') })
    })
  },
}
