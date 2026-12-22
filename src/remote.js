import { readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readAccess } from './access.js'
import { quickTunnel, runTunnel } from './cloudflare.js'
import { check, directory } from './data.js'
import { createKey, createPairing, levels, listGrants, listKeys, removeKey } from './grants.js'
import { checkLocal, checkPublic, knownHere, listenPort, tunnels, waitFor } from './tunnel.js'

const file = 'remote.json'
const defaultPort = 7332
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']

function running(pid) {
  try { return process.kill(pid, 0) } catch (error) { return error.code === 'EPERM' }
}

function savedSettings(storage) {
  try {
    return JSON.parse(readFileSync(join(directory(storage), file), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
}

function readSettings(storage) {
  const settings = savedSettings(storage)
  return settings?.trial && !running(settings.trial) ? undefined : settings
}

function settle(storage) {
  const settings = savedSettings(storage)
  if (!settings || readSettings(storage)) return settings
  tunnels[settings.via].close(settings)
  saveSettings(storage)
}

function saveSettings(storage, settings) {
  const path = join(directory(storage), file)
  if (!settings) return rmSync(path, { force: true })
  writeFileSync(`${path}.${process.pid}`, JSON.stringify(settings), { mode: 0o600 })
  renameSync(`${path}.${process.pid}`, path)
}

async function start(provider, settings) {
  const { listen, remoteApplication } = await import('./server.js')
  const close = await listen(remoteApplication(provider, settings), settings.port)
  const disconnect = settings.tunnel && runTunnel(settings)
  return () => {
    close()
    disconnect?.()
  }
}

export function followRemote(provider) {
  let current
  let stop = () => {}
  let retry
  async function sync() {
    clearTimeout(retry)
    try {
      const saved = readSettings(provider.storage)
      const settings = saved?.trial ? undefined : saved
      if (isDeepStrictEqual(settings, current)) return
      stop()
      stop = () => {}
      current = undefined
      if (settings) stop = await start(provider, settings)
      current = settings
    } catch {
      retry = setTimeout(update, 5000).unref()
    }
  }
  for (const name of signals) process.once(name, () => {
    stop()
    process.kill(process.pid, name)
  })
  let queue = Promise.resolve()
  const update = () => { queue = queue.then(sync) }
  watch(directory(provider.storage), { persistent: false }, (event, name) => { if (name === file) update() })
  update()
}

const url = origin => `${origin}/mcp`

const guide = origin => ({
  claude: `claude.ai or the Claude app: Customize > Connectors > Add > Add custom connector. Paste ${url(origin)}, then Continue. Keep OAuth. Add, then Connect. Claude Duet uses the same connector.`,
  chatgpt: `chatgpt.com/plugins: + > Add custom MCP server. Name it freebubbles. Paste ${url(origin)}. Choose OAuth. Tick "I understand and want to continue", then Create as a plugin. In a new chat, type @ and pick it.`,
  pairing: 'The browser asks for a pairing code. Get one with freebubbles remote pair.',
  header_clients: 'For an app that takes an API key, the owner runs freebubbles remote key.'
})

const blocked = 'Claude and ChatGPT must get through. In the Cloudflare dashboard, remove any Access policy on this host, turn off Bot Fight Mode, and under Security > Settings allow AI agents and training bots. Security > Events shows what was blocked.'

const problems = {
  no_dns: 'The address is new and is not in public DNS yet. That can take 10 minutes. Check with freebubbles remote status.',
  unreachable: 'The address does not answer from the internet yet. Check with freebubbles remote status in a minute.',
  unchecked: 'This network blocks the check from outside. Try the address in the app.',
  no_certificate: 'The address has no working certificate yet. Check with freebubbles remote status in a few minutes. On Cloudflare, use one level under your domain, such as imessage.example.com.'
}

const reachable = (origin, via, signal) => waitFor(() => checkPublic(origin), via === 'custom' ? 0 : 75, signal)

async function reach(state, { origin, via, port }) {
  if (state === 'ok') {
    return { reachable: true, ...(!await knownHere(origin) && { this_network: 'The address works, but this network has not picked it up yet. Wait up to 30 minutes, or open the sign-in page on a phone using mobile data.' }) }
  }
  const other = `Something else answers at this address (${state.replace('_', ' ')}).`
  const advice = { cloudflare: state === 'http_530' ? 'The tunnel is not connected. Check that this machine is online, then run freebubbles remote on.' : blocked,
    custom: `Forward the whole hostname to http://127.0.0.1:${port} and keep the Host header.` }[via]
  return { reachable: false, problem: problems[state] ?? [other, advice].filter(Boolean).join(' ') }
}

function tunnelFor({ via, host }, before) {
  check(!host || !via || via === 'cloudflare', 'usage', 'Use --host with --via cloudflare.')
  if (host || via === 'cloudflare') return 'cloudflare'
  if (!via) return before?.via ?? 'tailscale'
  return via === 'tailscale' ? via : 'custom'
}

const describeOn = async (settings, state) => ({ remote: 'on', url: url(settings.origin), via: settings.via, ...await reach(state, settings), ...guide(settings.origin),
  ...(settings.tunnel && { cloudflare: `If an app cannot connect: ${blocked}` }) })

async function turnOnService(provider, options) {
  const { keepRunning, manageService, restartService } = await import('./maintenance.js')
  const { storage } = provider
  const before = settle(storage)
  check(!before?.trial, 'remote_busy', 'A trial is running in another terminal. Stop it with Ctrl+C first.')
  const via = tunnelFor(options, before)
  const port = listenPort(options.port ?? before?.port ?? defaultPort)
  const host = options.host ?? (before?.via === 'cloudflare' ? new URL(before.origin).hostname : undefined)
  const settings = { ...await tunnels[via].prepare({ via: options.via ?? before?.origin, host }), via, port }
  const { origin } = settings
  const same = isDeepStrictEqual(before, settings)
  if (before && !same) tunnels[before.via].close(before)
  saveSettings(storage, settings)
  try {
    manageService('install')
    keepRunning()
    const answer = seconds => waitFor(() => checkLocal(origin, port), seconds)
    let local = await answer(5)
    if (local === 'unreachable') {
      restartService()
      local = await answer(30)
    }
    check(local === 'ok', 'remote_not_started', local === 'unreachable' ?
      'The background service did not open the remote endpoint. Check freebubbles service status.' :
      `Another program uses port ${port}. Choose a free one with --port.`)
    tunnels[via].open(settings)
  } catch (error) {
    saveSettings(storage, before)
    if (before && !same) tunnels[before.via].open(before)
    throw error
  }
  const { linger } = manageService('status')
  return { ...await describeOn(settings, await reachable(origin, via)),
    ...(linger === false && { warning: 'It stops when you log out. To keep it on after a restart, run once: sudo loginctl enable-linger $USER' }) }
}

async function runForeground(provider, options, print) {
  const { storage } = provider
  const port = listenPort(options.port ?? defaultPort)
  check(!settle(storage), 'remote_busy', 'Remote access is already on. Run freebubbles remote off first.')
  const via = tunnelFor(options)
  const stopping = new AbortController()
  const stopped = new Promise(resolve => stopping.signal.addEventListener('abort', resolve))
  const quick = via === 'cloudflare' && !options.host ? await quickTunnel(port) : undefined
  const settings = { ...quick ? { origin: quick.origin } : await tunnels[via].prepare(options), via, port, trial: process.pid }
  for (const name of signals) process.once(name, () => stopping.abort())
  let stop
  try {
    stop = await start(provider, settings)
    saveSettings(storage, settings)
    tunnels[via].open(settings)
    const state = await reachable(settings.origin, via, stopping.signal)
    if (stopping.signal.aborted) return
    print({ ...await describeOn(settings, state), next: quick ?
      'This address is for a trial. It works until you press Ctrl+C, and the next one is different.' : 'Running here. Stop with Ctrl+C.' })
    await Promise.race([stopped, quick?.ended, provider.engine?.closed.promise].filter(Boolean))
  } finally {
    quick?.stop()
    if (stop) {
      stop()
      tunnels[via].close(settings)
      saveSettings(storage)
    }
  }
}

function turnOff({ storage }) {
  const settings = settle(storage)
  check(!settings?.trial, 'remote_busy', 'This trial runs in another terminal. Stop it there with Ctrl+C.')
  if (settings) tunnels[settings.via].close(settings)
  saveSettings(storage)
  return { remote: 'off', next: 'Connections and the API key are kept for the next freebubbles remote on. To end one, use freebubbles revoke ID or freebubbles remote key NAME --off.' }
}

async function status({ storage, db }) {
  const settings = readSettings(storage)
  const connections = listGrants(db)
  const kept = { connections, keys: listKeys(db) }
  if (!settings) return { remote: 'off', ...kept, next: 'Turn it on with freebubbles remote on.' }
  const { origin, via, port } = settings
  const local = await checkLocal(origin, port)
  const state = local === 'ok' ? await reach(await checkPublic(origin), settings) :
    { reachable: false, problem: 'The background service is not serving the remote endpoint. Run freebubbles remote on.' }
  return { remote: 'on', url: url(origin), via, ...state, ...kept }
}

async function pair({ storage, db }) {
  const settings = readSettings(storage)
  check(settings, 'remote_off', 'Run freebubbles remote on first.')
  const owner = process.stdin.isTTY && process.stdout.isTTY
  const most = owner ? 'send' : readAccess(storage)
  return { ...createPairing(db, most), url: url(settings.origin), allows: most,
    next: 'Type the code on the page that Claude or ChatGPT opens, and choose there what the app may do. It works once, for 10 minutes.' }
}

async function key({ db, storage }, options, name = 'default') {
  check(/^[\w-]{1,40}$/.test(name), 'usage', 'Name a key with letters, numbers and hyphens, such as freebubbles remote key laptop.')
  check(process.stdin.isTTY && process.stdout.isTTY && !options.json, 'owner_required',
    'The owner runs freebubbles remote key in a private terminal. It shows a secret.')
  check(!(options.rotate && options.off), 'usage', 'Choose --rotate or --off.')
  if (options.off) return { key: removeKey(db, name) ? 'removed' : 'none' }
  const current = listKeys(db).find(item => item.name === name)
  check(!current || options.rotate, 'key_exists', `The key ${name} exists and cannot be shown again. Add --rotate for a new one, which ends the old one, or give another name: freebubbles remote key NAME.`)
  const { askLine } = await import('./prompt.js')
  const fallback = current?.access ?? 'ask'
  const access = options.access ?? ((await askLine(`What may this key do: read, ask (you approve each send) or send? Enter means ${fallback}: `)).toLowerCase() || fallback)
  check(levels.includes(access), 'usage', 'Choose read, ask or send.')
  const settings = readSettings(storage)
  return { key: createKey(db, name, access), name, access, ...(settings && { url: url(settings.origin) }),
    next: 'Copy it now. It is not shown again. Send it as "Authorization: Bearer KEY" or "X-API-Key: KEY".' }
}

export async function remote([action = 'status', name], provider, options, { print, connect }) {
  check(provider.writable || options.mode === 'offline', 'unsupported_action', 'Run freebubbles setup first. To try it with made-up chats: freebubbles --mode demo remote on --via cloudflare.')
  if (action === 'on') {
    if (provider.mode !== 'live' || (options.via === 'cloudflare' && !options.host) || options.foreground) {
      await connect()
      return runForeground(provider, options, print)
    }
    return print(await turnOnService(provider, options))
  }
  return print(await { off: turnOff, status, pair, key }[action](provider, options, name))
}
