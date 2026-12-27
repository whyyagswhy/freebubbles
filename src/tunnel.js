import { spawnSync } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { readFileSync } from 'node:fs'
import { get } from 'node:https'
import { get as getLocal } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { prepareTunnel } from './cloudflare.js'
import { accountName, check, Problem } from './data.js'

export function listenPort(value) {
  const port = Number(value)
  check(Number.isInteger(port) && port >= 1024 && port < 65536, 'invalid_input', 'Choose a port from 1024 to 65535.')
  return port
}

export function isRunning(pid, word) {
  try {
    if (process.platform === 'linux') return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(word)
    return spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout.split(/\s+/).includes(word)
  } catch {
    return false
  }
}

export function httpsOrigin(value) {
  const url = URL.parse(value)
  check(url?.protocol === 'https:' && !url.port && !url.username && !url.password && ['/', '/mcp'].includes(url.pathname) && !url.search && !url.hash,
    'invalid_origin', 'Use an HTTPS address on the standard port, such as https://messages.example.com.')
  return url.origin
}

function tailscale(args, timeout = 15000) {
  const { error, status, stdout, stderr } = spawnSync('tailscale', args, { encoding: 'utf8', timeout })
  check(error?.code !== 'ENOENT', 'tailscale_missing',
    'Tailscale is not installed. Run: curl -fsSL https://tailscale.com/install.sh | sh, then: sudo tailscale up. It is free. To try without an account, use --via cloudflare.')
  return { ok: !error && status === 0, stdout: stdout ?? '', text: `${stdout ?? ''}\n${stderr ?? ''}` }
}

function parse(text) {
  try { return JSON.parse(text) } catch { return {} }
}

function tailscaleNode() {
  const { text, stdout } = tailscale(['status', '--json', '--peers=false'])
  const { BackendState: state, Self: self } = parse(stdout)
  check(state, 'tailscale_stopped', /denied|permission/i.test(text) ? 'This user may not talk to Tailscale. Run: sudo tailscale status.' :
    'The Tailscale service is not running. Run: sudo systemctl enable --now tailscaled, then: sudo tailscale up.')
  check(state === 'Running', 'tailscale_signed_out', 'This machine is not connected to Tailscale. Run: sudo tailscale up, then open the link it prints.')
  const name = self?.DNSName?.replace(/\.$/, '')
  check(name, 'tailscale_no_name', 'Turn on MagicDNS at https://login.tailscale.com/admin/dns, then run this again.')
  return { origin: `https://${name}`, signsOut: self.KeyExpiry }
}

function funnelState(origin, port) {
  const status = tailscale(['funnel', 'status', '--json'])
  check(status.ok, 'tailscale_stopped', 'Tailscale does not answer. Run: sudo systemctl start tailscaled. Then run this again.')
  const config = parse(status.stdout)
  const name = `${new URL(origin).hostname}:443`
  const all = [config, ...Object.values(config.Foreground ?? {})]
  const used = all.some(c => c.TCP?.['443'] || Object.keys(c.Web ?? {}).some(key => key.endsWith(':443')))
  const handlers = config.Web?.[name]?.Handlers ?? {}
  const ours = handlers['/']?.Proxy === `http://127.0.0.1:${port}`
  const alone = Object.keys(handlers).length === 1 && Object.entries(config).every(([key, value]) => ['TCP', 'Web', 'AllowFunnel'].includes(key) && Object.keys(value ?? {}).length < 2)
  return { used, ours, alone, open: ours && config.AllowFunnel?.[name] === true }
}

function operator() {
  const name = accountName()
  if (name) return `This user may not change Tailscale. Run once: sudo tailscale set --operator=${name}.`
  return `This user may not change Tailscale. Tailscale allows users by account name, and user ID ${process.getuid()} has none on this machine. Whoever manages the machine adds an account with this ID, then runs once with its name: sudo tailscale set --operator=NAME.`
}

function openFunnel({ origin, port }) {
  const before = funnelState(origin, port)
  if (before.open) return
  check(!before.used || before.ours, 'tailscale_port_busy',
    'Tailscale already serves something else on port 443. See it with: tailscale serve status. Remove it, or use --via with another HTTPS address.')
  const { text } = tailscale(['funnel', '--bg', '--yes', `http://127.0.0.1:${port}`], 20000)
  if (funnelState(origin, port).open) return
  const link = text.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0]
  check(!link, 'funnel_off', `Funnel is off for this Tailscale account. The owner opens ${link} once and turns it on. Then run this again.`)
  check(!/denied|operator|permission/i.test(text), 'tailscale_permission',
    `${operator()} Then run this again.`)
  check(!/attribute|not allowed|not available/i.test(text), 'funnel_off',
    'The Tailscale policy does not allow Funnel for this machine. An admin adds it at https://login.tailscale.com/admin/acls (Add Funnel to policy). Then run this again.')
  throw new Problem('funnel_failed', `Funnel did not start. Try it by hand: tailscale funnel --bg http://127.0.0.1:${port}`)
}

function closeFunnel({ origin, port }) {
  let state
  try {
    state = funnelState(origin, port)
  } catch (error) {
    if (error.code === 'tailscale_missing') return
    throw error
  }
  if (!state.ours) return
  const { text } = tailscale(['funnel', '--https=443', '--set-path=/', 'off'])
  if (state.alone && funnelState(origin, port).ours) tailscale(['serve', 'reset'])
  check(!funnelState(origin, port).ours, 'tailscale_permission',
    `Tailscale still serves the public address. ${/denied|operator|permission/i.test(text) ? operator() : /logged out/i.test(text) ?
      'This machine is signed out. Run: sudo tailscale up.' : 'See it with: tailscale serve status. To remove every entry there: sudo tailscale serve reset.'} Then run this again.`)
}

function checkFunnel({ origin, port }) {
  const now = tailscaleNode().origin
  check(now === origin, 'tailscale_renamed', `Tailscale now calls this machine ${now}. Run freebubbles remote on, then add the new address in each app.`)
  check(funnelState(origin, port).open, 'funnel_closed', 'Tailscale no longer forwards the public address. Run freebubbles remote on.')
}

function funnelWarning() {
  const { signsOut } = tailscaleNode()
  return signsOut && `Tailscale signs this machine out on ${signsOut.slice(0, 10)}, and the address stops then. To prevent it, open https://login.tailscale.com/admin/machines and choose Disable key expiry for this machine.`
}

const nothing = () => {}

function stopConnector({ connector }) {
  if (connector && isRunning(connector, '--no-autoupdate')) process.kill(connector)
}

export const tunnels = {
  tailscale: { prepare: () => ({ origin: tailscaleNode().origin }), open: openFunnel, close: closeFunnel, verify: checkFunnel, warning: funnelWarning },
  cloudflare: { prepare: async ({ host, signal }) => ({ ...await prepareTunnel(host, signal), origin: `https://${host}` }), open: nothing, close: stopConnector, verify: nothing, warning: nothing },
  custom: { prepare: ({ via }) => ({ origin: httpsOrigin(via) }), open: nothing, close: nothing, verify: nothing, warning: nothing }
}

const expected = origin => `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`

function answers(request, origin, options, failure) {
  return new Promise(resolve => {
    const req = request({ path: '/mcp', agent: false, signal: AbortSignal.timeout(8000), ...options }, res => {
      res.resume()
      resolve(res.statusCode === 401 && res.headers['www-authenticate']?.startsWith(expected(origin)) ? 'ok' : `http_${res.statusCode}`)
    })
    req.on('error', error => resolve(failure(error)))
  })
}

export const checkLocal = (origin, port) =>
  answers(getLocal, origin, { hostname: '127.0.0.1', port, headers: { Host: new URL(origin).host } }, ({ code }) => ({ ECONNREFUSED: 'unreachable', ABORT_ERR: 'silent' })[code] ?? 'taken')

const resolvers = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve']

async function publicAddress(hostname) {
  const results = await Promise.allSettled(resolvers.map(async resolver => {
    const response = await fetch(`${resolver}?name=${hostname}&type=A`,
      { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) })
    return (await response.json()).Answer?.find(answer => answer.type === 1)?.data
  }))
  if (results.some(result => result.status === 'fulfilled')) return { address: results.find(result => result.value)?.value }
  return { failed: results.some(({ reason }) => /^CERT_(?:HAS_EXPIRED|NOT_YET_VALID)$/.test(reason.cause?.code)) ? 'clock' : 'offline' }
}

export async function clockIsRight() {
  const dates = await Promise.allSettled(resolvers.map(async resolver => {
    const { headers } = await fetch(`${resolver}?name=cloudflare.com&type=A`,
      { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) })
    return Date.parse(headers.get('date'))
  }))
  return dates.some(({ value }) => Math.abs(value - Date.now()) < 3600 * 1000)
}

export async function checkPublic(origin) {
  const { hostname } = new URL(origin)
  const { address, failed } = await publicAddress(hostname)
  if (failed) return failed
  if (!address) return 'no_dns'
  return answers(get, origin, { hostname,
    lookup: (host, options, done) => options.all ? done(null, [{ address, family: 4 }]) : done(null, address, 4) },
  ({ code }) => /CERT|SSL|TLS|EPROTO/.test(code) ? 'no_certificate' : 'unreachable')
}

export async function knownHere(origin) {
  const answer = lookup(new URL(origin).hostname).then(() => true, error => error.code !== 'ENOTFOUND')
  return Promise.race([answer, sleep(3000, true, { ref: false })])
}

export async function waitFor(probe, seconds, signal) {
  for (const deadline = Date.now() + seconds * 1000; ;) {
    const state = await probe()
    if (['ok', 'offline', 'clock'].includes(state) || signal?.aborted || Date.now() > deadline) return state
    await sleep(1000)
  }
}
