import { accessSync, constants } from 'node:fs'
import { get } from 'node:http'
import { delimiter, join } from 'node:path'
import { z } from 'zod'
import { check } from './data.js'

export function listenPort(value) {
  return z.int().min(1).max(65535).parse(Number(value))
}

export function httpsOrigin(origin) {
  const parsed = URL.parse(origin)
  check(parsed?.protocol === 'https:' && parsed.origin === origin,
    'invalid_origin', 'Use the exact HTTPS origin without a path or trailing slash.')
  return parsed
}

function installed(name) {
  return (process.env.PATH ?? '').split(delimiter).some(dir => {
    try {
      accessSync(join(dir, name), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

export function tunnel(value = 7332) {
  const port = listenPort(value)
  const target = `http://127.0.0.1:${port}`
  return {
    target, tailscale: installed('tailscale'), cloudflared: installed('cloudflared'),
    private_tailnet: `tailscale serve ${target}`,
    public_funnel: `tailscale funnel ${target}`,
    named_cloudflare: `Route a dedicated HTTPS hostname to ${target}. Preserve the public Host header.`,
    next: 'Nothing started. Review docs/connect.md and configure serve --origin before exposing this port.'
  }
}

export async function remoteStatus(origin, value = 7332) {
  if (origin === undefined) return { state: 'not_checked', next: 'Use doctor --origin HTTPS_ORIGIN --port PORT to check the local listener.' }
  const { host } = httpsOrigin(origin)
  const port = listenPort(value)
  const url = origin + '/mcp'
  const state = await new Promise(resolve => {
    const req = get({ hostname: '127.0.0.1', port, path: '/mcp', agent: false, headers: { Host: host },
      signal: AbortSignal.timeout(2000) }, res => {
      res.resume()
      const expected = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`
      resolve(res.statusCode === 401 && res.headers['www-authenticate']?.startsWith(expected) ? 'challenge_ok' : 'unexpected_response')
    })
    req.on('error', () => resolve('unreachable'))
  })
  return { state, url, port, tunnel: 'not_checked' }
}
