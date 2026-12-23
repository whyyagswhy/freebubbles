#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

const { FAKE_TAILNET, FAKE_TAILSCALE } = process.env
const args = process.argv.slice(2).join(' ')
const name = 'box.tail.invalid:443'
const config = existsSync(FAKE_TAILNET) ? JSON.parse(readFileSync(FAKE_TAILNET, 'utf8')) : {}
appendFileSync(`${FAKE_TAILNET}.calls`, args + '\n')
function save(value) {
  writeFileSync(`${FAKE_TAILNET}.new`, JSON.stringify(value))
  renameSync(`${FAKE_TAILNET}.new`, FAKE_TAILNET)
}
function fail(text) {
  console.error(text)
  process.exit(1)
}

if (args === 'status --json --peers=false') {
  if (FAKE_TAILSCALE === 'stopped') fail("failed to connect to local tailscaled; it doesn't appear to be running (sudo systemctl start tailscaled ?)")
  console.log(JSON.stringify({ BackendState: FAKE_TAILSCALE === 'signed_out' ? 'NeedsLogin' : 'Running',
    Self: { DNSName: { no_name: '', renamed: 'other.tail.invalid.' }[FAKE_TAILSCALE] ?? 'box.tail.invalid.',
      ...(FAKE_TAILSCALE === 'expires' && { KeyExpiry: '2027-06-01T00:00:00Z' }) } }))
} else if (args === 'funnel status --json') {
  if (FAKE_TAILSCALE === 'stopped') fail("failed to connect to local tailscaled; it doesn't appear to be running (sudo systemctl start tailscaled ?)")
  console.log(JSON.stringify(config))
} else if (args === 'funnel --https=443 --set-path=/ off') {
  if (FAKE_TAILSCALE === 'stuck') fail('sending serve config: Access denied: serve config denied')
  if (FAKE_TAILSCALE === 'renamed') fail('error: failed to remove web serve: handler does not exist')
  if (FAKE_TAILSCALE === 'signed_out') fail('Logged out.')
  save({})
} else if (args === 'serve reset') {
  if (FAKE_TAILSCALE === 'stuck') fail('sending serve config: Access denied: serve config denied')
  save({})
} else if (args.startsWith('funnel --bg --yes http://127.0.0.1:')) {
  if (FAKE_TAILSCALE === 'funnel_off') {
    console.log('\nFunnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=abc\n')
    process.exit(0)
  }
  if (FAKE_TAILSCALE === 'policy') fail('Funnel not available; "funnel" node attribute not set. See https://tailscale.com/s/no-funnel.')
  if (FAKE_TAILSCALE === 'operator') fail("sending serve config: Access denied: serve config denied\n\nUse 'sudo tailscale funnel --bg --yes'.\nTo not require root, use 'sudo tailscale set --operator=$USER' once.")
  save({ TCP: { 443: { HTTPS: true } }, Web: { [name]: { Handlers: { '/': { Proxy: args.split(' ').at(-1) } } } }, AllowFunnel: { [name]: true } })
} else fail(`unknown: ${args}`)
