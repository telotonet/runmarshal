// Standalone local dashboard. Run from the checkout without installing client plugins.
import { getConfig } from '../src/config.ts'
import { api } from '../src/client.ts'
import { start } from '../src/server.ts'

async function link() {
  const {url} = await api<{url:string}>('POST','ui',{marshal:true})
  const local = new URL(url)
  if (local.origin !== 'http://127.0.0.1:'+getConfig().port || local.pathname !== '/ui/marshal' || !local.hash) throw Error('Unexpected local address')
  return local.href
}

if (process.argv.includes('--link')) {
  console.log(await link())
} else {
  const server = await start()
  try {
    console.log('RunMarshal · Local workspace\nOpen this private link within two minutes.')
    console.log(await link())
    console.log('Press Ctrl+C to stop. Run node scripts/live.ts --link with the same BATON_HOME to reconnect.')
    const stop = async () => { await server.close(); process.exit(0) }
    process.once('SIGINT',stop).once('SIGTERM',stop).once('SIGHUP',stop)
  } catch (e) {
    await server.close()
    throw e
  }
}
