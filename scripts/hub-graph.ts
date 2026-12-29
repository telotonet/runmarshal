// Makes the graph of the Telegram page from web/graph.ts and web/graph.css: node scripts/hub-graph.ts [folder]
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

const folder = process.argv[2] ?? join(homedir(), 'Desktop/reels-farm/hub/assets')

for (const [source, target] of [['graph.ts', 'graph.js'], ['graph.css', 'graph.css']]) {
  const text = readFileSync(join(import.meta.dirname, '../web', source), 'utf8')
  const plain = source.endsWith('.ts') ? stripTypeScriptTypes(text).replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n') : text
  // Both go inside the page itself, where these would end the script or the style early.
  if (/<\/(script|style)|<!--/i.test(plain)) throw new Error(`${source} cannot be put inside a page`)
  const digest = createHash('sha256').update(text).digest('hex')
  writeFileSync(join(folder, target), `/* Made from baton web/${source} by scripts/hub-graph.ts, sha256 ${digest} */\n${plain}`)
}
