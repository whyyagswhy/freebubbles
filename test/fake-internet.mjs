import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'

const { FAKE_DNS, FAKE_TAILNET, FAKE_TAILSCALE } = process.env

function route(name) {
  const { Web = {}, AllowFunnel = {} } = existsSync(FAKE_TAILNET) ? JSON.parse(readFileSync(FAKE_TAILNET, 'utf8')) : {}
  return AllowFunnel[`${name}:443`] && Web[`${name}:443`].Handlers['/'].Proxy
}

globalThis.fetch = async url => {
  if (!/^https:\/\/(?:cloudflare-dns\.com|dns\.google)\//.test(url)) throw new Error(`Unexpected request to ${url}`)
  if (FAKE_DNS === 'blocked') throw new Error('blocked')
  if (FAKE_DNS === 'clock') throw new TypeError('fetch failed', { cause: { code: 'CERT_NOT_YET_VALID' } })
  if (FAKE_TAILSCALE === 'slow') return Response.json({})
  return Response.json({ Answer: [{ type: 1, data: '192.0.2.1' }] })
}
https.get = ({ hostname, path, signal }, done) =>
  http.get({ hostname: '127.0.0.1', port: new URL(route(hostname) || 'http://127.0.0.1:1').port, path, signal, headers: { Host: hostname } }, done)
dns.lookup = async name => {
  appendFileSync(`${FAKE_TAILNET}.lookups`, `${name} ${Boolean(route(name))}\n`)
  if (FAKE_DNS) throw Object.assign(new Error('no such name'), { code: 'ENOTFOUND' })
}
syncBuiltinESMExports()
