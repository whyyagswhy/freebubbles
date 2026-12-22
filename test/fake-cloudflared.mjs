#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { FAKE_TAILNET, FAKE_CLOUDFLARE, HOME } = process.env
const args = process.argv.slice(2)
const has = name => args.includes(name)
const after = name => args[args.indexOf(name) + 1]
const zone = FAKE_CLOUDFLARE === 'wrong_domain' ? 'other.example' : 'example.com'
appendFileSync(`${FAKE_TAILNET}.calls`, args.join(' ') + '\n')
function fail(text) {
  console.error(text)
  process.exit(1)
}

if (has('login')) {
  console.error('Please open the following URL and log in with your Cloudflare account:\n\nhttps://dash.cloudflare.com/argotunnel?aud=&callback=abc\n')
  mkdirSync(join(HOME, '.cloudflared'), { recursive: true })
  writeFileSync(join(HOME, '.cloudflared/cert.pem'), 'cert')
} else if (has('create')) {
  if (!existsSync(after('--origincert'))) fail('no certificate')
  writeFileSync(after('--credentials-file'), JSON.stringify({ TunnelID: `id-${args.at(-1)}` }), { flag: 'wx' })
} else if (has('route')) {
  const host = args.at(-1)
  if (FAKE_CLOUDFLARE === 'signed_out') fail('Failed to add route: code: 10000, reason: Authentication error')
  if (FAKE_CLOUDFLARE === 'taken') fail('Failed to add route: code: 1003, reason: Failed to create record imessage.example.com with err An A, AAAA, or CNAME record with that host already exists.')
  const once = `${FAKE_TAILNET}.deleted`
  if (existsSync(once)) {
    rmSync(once)
    fail('Failed to add route: code: 1000, reason: Tunnel not found (status: 404)')
  }
  console.error(`2026-12-21T00:00:00Z INF Added CNAME ${host.endsWith(zone) ? host : `${host}.${zone}`} which will route to this tunnel tunnelID=${after('dns')}`)
} else if (has('run')) {
  const { TunnelID } = JSON.parse(readFileSync(after('--credentials-file'), 'utf8'))
  if (TunnelID !== args.at(-1)) fail('wrong credentials')
  const name = 'imessage.example.com:443'
  writeFileSync(FAKE_TAILNET, JSON.stringify({ Web: { [name]: { Handlers: { '/': { Proxy: after('--url') } } } }, AllowFunnel: { [name]: true } }))
  writeFileSync(`${FAKE_TAILNET}.pid`, String(process.pid))
  process.once('SIGTERM', () => {
    rmSync(FAKE_TAILNET, { force: true })
    process.exit(0)
  })
  setInterval(() => {}, 1000)
} else if (has('--url')) {
  const name = 'trial-one.trycloudflare.com:443'
  writeFileSync(FAKE_TAILNET, JSON.stringify({ Web: { [name]: { Handlers: { '/': { Proxy: after('--url') } } } }, AllowFunnel: { [name]: true } }))
  writeFileSync(`${FAKE_TAILNET}.pid`, String(process.pid))
  if (FAKE_CLOUDFLARE !== 'slow') console.error('INF |  https://trial-one.trycloudflare.com  |\nINF Registered tunnel connection connIndex=0')
  setInterval(() => {}, 1000)
} else fail(`unknown: ${args.join(' ')}`)
