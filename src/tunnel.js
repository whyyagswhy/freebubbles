import { spawnSync } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { get } from 'node:https'
import { get as getLocal } from 'node:http'
import { userInfo } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { prepareTunnel } from './cloudflare.js'
import { check, Problem } from './data.js'

export function listenPort(value) {
  return z.int().min(1).max(65535).parse(Number(value))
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

function tailscaleOrigin() {
  const { text, stdout } = tailscale(['status', '--json', '--peers=false'])
  const { BackendState: state, Self: self } = parse(stdout)
  check(state, 'tailscale_stopped', /denied|permission/i.test(text) ? 'This user may not talk to Tailscale. Run: sudo tailscale status.' :
    'The Tailscale service is not running. Run: sudo systemctl enable --now tailscaled, then: sudo tailscale up.')
  check(state === 'Running', 'tailscale_signed_out', 'This machine is not connected to Tailscale. Run: sudo tailscale up, then open the link it prints.')
  const name = self?.DNSName?.replace(/\.$/, '')
  check(name, 'tailscale_no_name', 'Turn on MagicDNS at https://login.tailscale.com/admin/dns, then run this again.')
  return `https://${name}`
}

function funnelState(origin, port) {
  const status = tailscale(['funnel', 'status', '--json'])
  check(status.ok, 'tailscale_stopped', 'Tailscale does not answer. Run: sudo systemctl start tailscaled. Then run this again.')
  const config = parse(status.stdout)
  const name = `${new URL(origin).hostname}:443`
  const all = [config, ...Object.values(config.Foreground ?? {})]
  const used = all.some(c => c.TCP?.['443'] || Object.keys(c.Web ?? {}).some(key => key.endsWith(':443')))
  const handlers = config.Web?.[name]?.Handlers ?? {}
  const ours = Object.keys(handlers).length === 1 && handlers['/']?.Proxy === `http://127.0.0.1:${port}`
  return { used, ours, open: ours && config.AllowFunnel?.[name] === true }
}

const operator = () => `This user may not change Tailscale. Run once: sudo tailscale set --operator=${userInfo().username}.`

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
  const { text } = tailscale(['funnel', '--https=443', 'off'])
  check(!funnelState(origin, port).ours, 'tailscale_permission',
    `Tailscale still serves the public address. ${/denied|operator|permission/i.test(text) ? operator() : 'Run: sudo tailscale funnel --https=443 off.'} Then run this again.`)
}

const nothing = () => {}

export const tunnels = {
  tailscale: { prepare: () => ({ origin: tailscaleOrigin() }), open: openFunnel, close: closeFunnel },
  cloudflare: { prepare: async ({ host }) => ({ ...await prepareTunnel(host), origin: `https://${host}` }), open: nothing, close: nothing },
  custom: { prepare: ({ via }) => ({ origin: httpsOrigin(via) }), open: nothing, close: nothing }
}

const expected = origin => `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`

function answers(request, origin, options) {
  return new Promise(resolve => {
    const req = request({ path: '/mcp', agent: false, signal: AbortSignal.timeout(8000), ...options }, res => {
      res.resume()
      resolve(res.statusCode === 401 && res.headers['www-authenticate']?.startsWith(expected(origin)) ? 'ok' : `http_${res.statusCode}`)
    })
    req.on('error', error => resolve(/CERT|SSL|TLS|EPROTO/.test(error.code) ? 'no_certificate' : 'unreachable'))
  })
}

export const checkLocal = (origin, port) =>
  answers(getLocal, origin, { hostname: '127.0.0.1', port, headers: { Host: new URL(origin).host } })

const resolvers = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve']

async function publicAddress(hostname) {
  const results = await Promise.allSettled(resolvers.map(async resolver => {
    const response = await fetch(`${resolver}?name=${hostname}&type=A`,
      { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) })
    return (await response.json()).Answer?.find(answer => answer.type === 1)?.data
  }))
  check(results.some(result => result.status === 'fulfilled'), 'no_resolver', 'No public resolver answered.')
  return results.find(result => result.value)?.value
}

export async function checkPublic(origin) {
  const { hostname } = new URL(origin)
  let address
  try {
    address = await publicAddress(hostname)
  } catch {
    return 'unchecked'
  }
  if (!address) return 'no_dns'
  return answers(get, origin, { hostname,
    lookup: (host, options, done) => options.all ? done(null, [{ address, family: 4 }]) : done(null, address, 4) })
}

export async function knownHere(origin) {
  const answer = lookup(new URL(origin).hostname).then(() => true, error => error.code !== 'ENOTFOUND')
  return Promise.race([answer, sleep(3000, true, { ref: false })])
}

export async function waitFor(probe, seconds, signal) {
  for (const deadline = Date.now() + seconds * 1000; ;) {
    const state = await probe()
    if (state === 'ok' || signal?.aborted || Date.now() > deadline) return state
    await sleep(1000)
  }
}
