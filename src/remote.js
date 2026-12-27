import { readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readAccess } from './access.js'
import { quickTunnel, runTunnel } from './cloudflare.js'
import { check, directory, Problem } from './data.js'
import { approveSignIn, changeAccess, createKey, createPairing, findConnection, findSignIn, levels, listAccess } from './grants.js'
import { printable } from './output.js'
import { ages } from './tools.js'
import { keepSwept } from './transfers.js'
import { checkLocal, checkPublic, isRunning, knownHere, listenPort, tunnels, waitFor } from './tunnel.js'

const file = 'remote.json'
const defaultPort = 7332
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']

const ended = settings => Boolean(settings?.trial) && (settings.trial === process.pid || !isRunning(settings.trial, 'remote'))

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
  return settings?.off || ended(settings) ? undefined : settings
}

function settle(storage) {
  const settings = savedSettings(storage)
  if (!ended(settings)) return settings
  tunnels[settings.via].close(settings)
  saveSettings(storage, settings.before)
  return settings.before
}

function saveSettings(storage, settings) {
  const path = join(directory(storage), file)
  if (!settings) return rmSync(path, { force: true })
  writeFileSync(`${path}.${process.pid}`, JSON.stringify(settings), { mode: 0o600 })
  renameSync(`${path}.${process.pid}`, path)
}

async function start(provider, settings, started) {
  const { listen, remoteApplication } = await import('./server.js')
  const close = await listen(remoteApplication(provider, settings), settings.port)
  const disconnect = settings.tunnel && runTunnel(settings, started)
  return () => {
    close()
    disconnect?.()
  }
}

export function followRemote(provider) {
  keepSwept(provider)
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

const clicks = origin => ({
  claude: `Open the link, choose Continue, Add, then Connect, and type the code. Claude Duet uses the same connector. https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=freebubbles&connectorUrl=${encodeURIComponent(url(origin))}`,
  chatgpt: `chatgpt.com/plugins: Add > Add custom MCP server. Name it freebubbles. Paste ${url(origin)}. Choose OAuth. Tick "I understand and want to continue", then Create as a plugin. In a new chat, type @ and pick it.`
})

const blocked = 'Claude and ChatGPT must get through. In the Cloudflare dashboard, remove any Access policy on this host, turn off Bot Fight Mode, and under Security > Settings allow AI agents and training bots. Security > Events shows what was blocked.'

const problems = {
  no_dns: ({ origin, via }) => via === 'custom' ? `${new URL(origin).hostname} is not in public DNS. Check the name.` :
    'The address is not in public DNS. A new one can take 10 minutes. If it lasts longer, run freebubbles remote on.',
  unreachable: 'The address does not answer from the internet yet. If that lasts longer than 10 minutes, run freebubbles remote on.',
  offline: 'This machine is offline, or its network blocks public DNS. If it is offline, remote access comes back by itself.',
  clock: () => `The clock of this machine is wrong: it says ${new Date().toISOString().slice(0, 16)}Z. Run: sudo timedatectl set-ntp true`,
  no_certificate: 'The address has no working certificate yet. That can take a few minutes. On Cloudflare, use one level under your domain, such as imessage.example.com.'
}

const reachable = (origin, via, signal) => waitFor(() => checkPublic(origin), via === 'custom' ? 0 : 75, signal)

function attempt(run) {
  try { run() } catch (error) { return error.message }
}

async function reach(state, settings) {
  const { origin, via, port } = settings
  if (state === 'ok') {
    return { reachable: true, ...(!await knownHere(origin) && { this_network: 'The address works, but this network has not picked it up yet. Wait up to 30 minutes, or open the sign-in page on a phone using mobile data.' }) }
  }
  const other = `${/^http_5/.test(state) ? 'The address does not reach this machine' : 'Something else answers at this address'} (${state.replace('_', ' ')}).`
  const advice = { cloudflare: state === 'http_530' ? 'The tunnel is not connected. If this machine is online, run freebubbles remote on to start it again.' : blocked,
    custom: `Check that your tunnel or proxy runs, sends the whole hostname to http://127.0.0.1:${port} and keeps the Host header.` }[via]
  const known = problems[state]
  const problem = ['offline', 'clock'].includes(state) ? undefined : attempt(() => tunnels[via].verify(settings))
  return { reachable: false, problem: problem ?? (typeof known === 'function' ? known(settings) : known) ?? [other, advice].filter(Boolean).join(' ') }
}

const portTaken = port => `Another program uses port ${port}. Stop it, or pick another port: freebubbles remote on --port NUMBER`

async function health(settings) {
  const { origin, port } = settings
  const local = await checkLocal(origin, port)
  if (local === 'ok') return reach(await checkPublic(origin), settings)
  return { reachable: false, problem: local === 'silent' ? `Nothing answers on port ${port}, but it is in use. Run freebubbles remote on.` : local !== 'unreachable' ? portTaken(port) :
    'freebubbles is not running. After a crash or a restart of this machine it comes back within a minute. Otherwise run freebubbles remote on.' }
}

async function warnings({ via, trial }) {
  const { lingers } = await import('./maintenance.js')
  let warning
  attempt(() => { warning = tunnels[via].warning() })
  const stops = !trial && lingers() === false &&
    'It stops when you log out. To keep it on, also after a restart, run once: sudo loginctl enable-linger $USER'
  return stops || warning ? { warning: [stops, warning].filter(Boolean).join(' ') } : {}
}

function tunnelFor({ via, host }, before) {
  check(!host || !via || via === 'cloudflare', 'usage', 'Use --host with --via cloudflare.')
  if (host || via === 'cloudflare') return 'cloudflare'
  if (!via) return before?.via ?? 'tailscale'
  return via === 'tailscale' ? via : 'custom'
}

const atTerminal = () => process.stdin.isTTY && process.stdout.isTTY

const newCode = ({ db, storage }) => createPairing(db, atTerminal() ? 'send' : readAccess(storage))

async function describeOn(provider, settings, found) {
  const { origin, via, tunnel } = settings
  return { remote: 'on', url: url(origin), via, ...found, ...await newCode(provider), ...clicks(origin),
    ...(tunnel && { cloudflare: `If an app cannot connect: ${blocked}` }), ...await warnings(settings) }
}

const isOpen = settings => settings && !settings.off

const portFor = (options, before) => listenPort(options.port ?? before?.port ?? defaultPort)

async function prepare(options, before, signal) {
  const via = tunnelFor(options, before)
  const host = options.host ?? (before?.via === 'cloudflare' ? new URL(before.origin).hostname : undefined)
  return { ...await tunnels[via].prepare({ via: options.via ?? before?.origin, host, signal }), via, port: portFor(options, before) }
}

const noService = error => error.code !== 'systemd_unavailable' ? error : new Problem(error.code,
  'The systemd user manager did not start freebubbles. Without it, keep this open in a terminal: freebubbles remote on --foreground')

function usesOtherStore(manageService) {
  try { return manageService('status').other_store } catch (error) { throw noService(error) }
}

async function turnOnService(provider, options) {
  const { keepRunning, manageService, restartService } = await import('./maintenance.js')
  const { storage } = provider
  const before = settle(storage)
  check(!before?.trial, 'remote_busy', 'A trial is running in another terminal. Stop it first: freebubbles remote off.')
  check(!usesOtherStore(manageService), 'other_store',
    'The background service of this user already serves another FREEBUBBLES_HOME, so it was left alone. To use this one too, keep this open in a terminal: freebubbles remote on --foreground --port NUMBER')
  const settings = await prepare(options, before)
  const { origin, via, port } = settings
  const same = isDeepStrictEqual(before, settings)
  if (isOpen(before) && !same) tunnels[before.via].close(before)
  saveSettings(storage, settings)
  try {
    manageService('install')
    keepRunning()
    const answer = seconds => waitFor(() => checkLocal(origin, port), seconds)
    let local = await answer(5)
    if (['unreachable', 'silent'].includes(local)) {
      restartService()
      local = await answer(30)
    }
    check(local === 'ok', 'remote_not_started', local === 'unreachable' ?
      'The background service did not open the remote endpoint. Check freebubbles service status.' :
      portTaken(port))
    tunnels[via].open(settings)
  } catch (error) {
    if (isDeepStrictEqual(savedSettings(storage), settings)) {
      saveSettings(storage, before)
      if (isOpen(before) && !same) tunnels[before.via].open(before)
    }
    throw noService(error)
  }
  if (same && via === 'cloudflare' && await checkPublic(origin) === 'http_530') {
    restartService()
    await waitFor(() => checkLocal(origin, port), 30)
  }
  return describeOn(provider, settings, await reach(await reachable(origin, via), settings))
}

async function runForeground(provider, options, print) {
  const { storage } = provider
  const before = settle(storage)
  check(!isOpen(before), 'remote_busy', 'Remote access is already on. Run freebubbles remote off first.')
  const port = portFor(options, before)
  const stopping = new AbortController()
  const stopped = new Promise(resolve => stopping.signal.addEventListener('abort', () => resolve()))
  for (const name of signals) process.on(name, () => stopping.abort())
  const quick = options.via === 'cloudflare' && !options.host ? await quickTunnel(port, stopping.signal) : undefined
  if (stopping.signal.aborted) return
  const settings = { ...quick ? { origin: quick.origin, connector: quick.pid, via: 'cloudflare', port } : await prepare(options, before, stopping.signal),
    trial: process.pid, ...(before && { before }) }
  const { via } = settings
  const stopSweeping = keepSwept(provider)
  let stop
  try {
    stop = await start(provider, settings, pid => {
      settings.connector = pid
      saveSettings(storage, settings)
    }).catch(error => {
      check(error.code !== 'EADDRINUSE', 'port_in_use', portTaken(port))
      throw error
    })
    saveSettings(storage, settings)
    tunnels[via].open(settings)
    const state = await reachable(settings.origin, via, stopping.signal)
    if (stopping.signal.aborted) return
    print({ ...await describeOn(provider, settings, await reach(state, settings)), next: quick ?
      'This address is for a trial. It works until you press Ctrl+C, and the next one is different.' : 'Running here. Stop with Ctrl+C.' })
    const cause = await Promise.race([stopped, quick?.ended.then(() => 'cloudflared stopped'),
      provider.engine?.closed.promise.then(() => 'the connection to iMessage closed')].filter(Boolean))
    check(!cause, 'trial_ended', `This trial ended because ${cause}. Run the same command to start again.`)
  } finally {
    quick?.stop()
    if (stop) {
      stop()
      tunnels[via].close(settings)
      saveSettings(storage, before)
    }
    await stopSweeping()
  }
}

async function turnOff({ storage }) {
  const { trial } = readSettings(storage) ?? {}
  if (trial) {
    process.kill(trial)
    await waitFor(() => isRunning(trial, 'remote') ? 'stopping' : 'ok', 30)
  }
  const settings = settle(storage)
  check(!settings?.trial, 'remote_busy', 'The trial did not stop. Try again.')
  if (isOpen(settings)) {
    tunnels[settings.via].close(settings)
    saveSettings(storage, { ...settings, off: true })
  }
  return { remote: 'off', next: `${settings ? 'The address, apps' : 'Apps'} and keys are kept for the next freebubbles remote on. To end one: freebubbles remote remove NAME` }
}

export async function remoteHealth({ storage }) {
  const settings = readSettings(storage)
  return settings && { url: url(settings.origin), ...await health(settings) }
}

async function status({ storage, db }) {
  const saved = savedSettings(storage)
  const settings = readSettings(storage)
  const connections = listAccess(db).map(({ origin, ...item }) => ({ ...item, ...(origin && origin !== saved?.origin && { only_at: url(origin) }) }))
  if (ended(saved)) return { remote: 'off', problem: 'A trial stopped without closing its address.', connections, next: 'Close it with freebubbles remote off.' }
  if (!settings) return { remote: 'off', connections, next: 'Turn it on with freebubbles remote on.' }
  const { origin, via } = settings
  return { remote: 'on', url: url(origin), via, ...await health(settings), ...await warnings(settings), connections }
}

function lifetime(value) {
  const [, count, unit] = /^([1-9]\d{0,3})([hdw])$/.exec(value) ?? []
  check(count, 'usage', 'Give --expires as hours, days or weeks, such as 12h, 30d or 8w.')
  return count * ages[unit] / 1000
}

async function key({ db, storage }, { access = 'ask', expires, json }, name) {
  check(name === undefined || /^[\w-]{1,40}$/.test(name), 'usage', 'Name a key with letters, numbers and hyphens, such as freebubbles remote key laptop.')
  check(levels.includes(access), 'usage', 'Choose --access read, ask or send.')
  const life = expires && lifetime(expires)
  check(atTerminal() && !json, 'owner_required', 'The owner runs freebubbles remote key in a private terminal. It shows a secret.')
  const settings = readSettings(storage)
  return { ...await createKey(db, { name, access, life }), ...(settings && { url: url(settings.origin) }),
    next: 'Copy it now. It is not shown again. Send it as "Authorization: Bearer KEY" or "X-API-Key: KEY".' }
}

async function approve({ db }, { json }, id) {
  check(/^\d{6}$/.test(id ?? ''), 'usage', 'Use freebubbles remote approve NUMBER. The sign-in page of the app shows the number.')
  check(atTerminal() && !json, 'owner_required', `Only the owner can approve a new app. Run freebubbles remote approve ${id} in a terminal.`)
  const { client, callback, name, unlisted } = findSignIn(db, id)
  const { askYes } = await import('./prompt.js')
  const identity = client.startsWith('https://') ? `Its address: ${printable(client)}` : name ? `It calls itself: ${printable(name)}` : 'It gives no name.'
  check(await askYes(`freebubbles does not know this app.
${identity}
You return to: ${printable(callback)}
Approve only if you started this just now and know that address. Approve?`), 'cancelled', 'Nothing changed.')
  const { code } = await approveSignIn(db, id)
  return { code, allows: 'send', next: unlisted ? 'Connect again in the app. Type this code on the page that opens, and choose there what the app may do. The code works for 10 minutes, for this app only.' :
    'Type this code on the sign-in page, and choose there what the app may do. The code works for 10 minutes, for this app only.' }
}

const questions = { pause: name => `Pause ${name}? It has no access until you resume it.`, remove: name => `Remove ${name}? It loses access now.` }

function change(action) {
  return async ({ db }, { json }, name) => {
    check(name, 'usage', `Use freebubbles remote ${action} NAME. See names with freebubbles remote status.`)
    check(action !== 'resume' || atTerminal(), 'owner_required', `Only the owner can turn access on again. Run freebubbles remote resume ${name} in a terminal.`)
    const item = findConnection(db, name)
    process.on('SIGHUP', () => {})
    if (questions[action] && atTerminal() && !json) {
      const { askYes } = await import('./prompt.js')
      check(await askYes(questions[action](item.name)), 'cancelled', 'Nothing changed.')
    }
    const busy = setTimeout(() => console.error('An import is saving messages. This finishes right after it.'), 2000)
    try {
      return await changeAccess(db, action, item)
    } finally {
      clearTimeout(busy)
    }
  }
}

const onOptions = ['via', 'host', 'port', 'foreground']

async function turnOn(provider, options, name, { print, connect }) {
  const settings = readSettings(provider.storage)
  const given = onOptions.filter(option => options[option])
  if (settings && (!given.length || (settings.trial && String(given) === 'via' && options.via === settings.via))) {
    const found = await health(settings)
    if (found.reachable || settings.trial) return describeOn(provider, settings, found)
  }
  if (provider.mode === 'live' && !options.foreground && (options.via !== 'cloudflare' || options.host)) return turnOnService(provider, options)
  await connect()
  return runForeground(provider, options, print)
}

const actions = {
  on: { run: turnOn, options: onOptions }, off: { run: turnOff }, status: { run: status },
  key: { run: key, options: ['access', 'expires'], name: true },
  approve: { run: approve, name: true },
  pause: { run: change('pause'), name: true }, resume: { run: change('resume'), name: true }, remove: { run: change('remove'), name: true }
}

export async function remote([action = 'status', name, ...more], fields, provider, options, { print, connect }) {
  const known = Object.hasOwn(actions, action) && actions[action]
  check(known && !more.length && (known.name || !name) && fields.every(field => known.options?.includes(field)), 'usage',
    'Use remote on, off, status, approve, key, pause, resume or remove. See freebubbles help remote.')
  check(provider.writable || (options.mode === 'offline' && action !== 'on'), 'unsupported_action', 'Run freebubbles setup first. To try it with made-up chats: freebubbles --mode demo remote on --via cloudflare.')
  const result = await known.run(provider, options, name, { print, connect })
  if (result) print(result)
}
