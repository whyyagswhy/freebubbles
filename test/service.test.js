import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { cli, isolate, owner } from './support.js'

async function start(t, args) {
  const child = spawn('bin/freebubbles', ['--mode', 'demo', '--json', ...args], {
    stdio: ['ignore', 'pipe', 'inherit']
  })
  t.after(() => child.kill())
  const lines = createInterface({ input: child.stdout })
  const result = await Promise.race([
    once(lines, 'line').then(([line]) => JSON.parse(line)),
    once(child, 'exit').then(() => { throw new Error('Service exited before first response.') })
  ])
  assert.ok(!result.error)
  return result
}

async function port() {
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const value = listener.address().port
  listener.close()
  return String(value)
}

test('headless CLI starts the server, probes it and follows an approved local change', { timeout: 20000 }, async t => {
  const home = isolate(t)
  const local = await port()
  const options = ['--port', local, '--allow-write']
  const started = await start(t, ['serve', ...options])
  assert.equal(started.listening, 'http://127.0.0.1:' + local)
  assert.equal(started.json_only, false)
  assert.equal(cli('probe', '--port', local).error.code, 'no_token')
  writeFileSync(join(home, 'offline/read.token'), '0'.repeat(64), { mode: 0o600, flag: 'wx' })
  assert.equal(cli('probe', '--port', local).error.code, 'probe_unauthorized')
  const probe = cli('--mode', 'demo', 'probe', ...options)
  assert.equal(probe.protocol, '2025-11-25')
  const modern = cli('--mode', 'demo', 'probe', '--modern', ...options)
  assert.equal(modern.protocol, '2026-07-28')
  assert.deepEqual(modern.tools, probe.tools)
  assert.deepEqual(modern.status, probe.status)
  assert.equal(probe.status.live, false)
  assert.ok(probe.tools.includes('propose_message'))
  const watch = start(t, ['watch', '--after', '2', '--follow'])
  const item = cli('--mode', 'demo', 'send', '--chat', 'picnic', '--text', 'watch me')
  owner('approve', item.id)
  assert.equal((await watch).messages[0].text, 'watch me')
})

test('HTTPS proxy configuration advertises the public resource only on the configured Host', { timeout: 20000 }, async t => {
  isolate(t)
  const local = await port()
  const origin = 'https://bubbles.invalid'
  await start(t, ['serve', '--port', local, '--origin', origin, '--callback', 'https://client.invalid/callback'])
  const get = (path, host, port = local) => new Promise((resolve, reject) => {
    request({ hostname: '127.0.0.1', port, path, headers: { Host: host } }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    }).on('error', reject).end()
  })
  const path = '/.well-known/oauth-protected-resource/mcp'
  assert.equal((await get(path, 'localhost')).status, 403)
  assert.equal(JSON.parse((await get(path, 'bubbles.invalid')).body).resource, origin + '/mcp')
  const auth = await get('/.well-known/oauth-authorization-server', 'bubbles.invalid')
  assert.equal(JSON.parse(auth.body).authorization_endpoint, origin + '/auth')
  assert.equal((await get('/mcp', 'bubbles.invalid')).status, 401)
  const other = await port()
  await start(t, ['serve', '--port', other, '--origin', origin, '--chatgpt'])
  const chatgpt = cli('client-config', '--origin', origin, '--chatgpt')
  assert.equal(chatgpt.client_id, 'https://chatgpt.com/oauth/client.json')
  assert.equal(chatgpt.registration, 'CIMD')
  const discovery = JSON.parse((await get('/.well-known/oauth-authorization-server', 'bubbles.invalid', other)).body)
  assert.equal(discovery.client_id_metadata_document_supported, true)
  assert.equal(discovery.revocation_endpoint, origin + '/token/revocation')
  assert.ok(!discovery.scopes_supported.includes('messages:write'))
})

test('JSON transport requires explicit read-only ChatGPT demo settings', async t => {
  isolate(t)
  const local = await port()
  const args = ['serve', '--json-only', '--port', local]
  const oauth = ['--origin', 'https://bubbles.invalid', '--chatgpt']
  assert.equal(cli(...args, ...oauth).error.code, 'invalid_json_transport')
  assert.equal(cli('--mode', 'demo', ...args).error.code, 'invalid_json_transport')
  assert.equal(cli('--mode', 'demo', ...args, ...oauth, '--allow-write').error.code, 'invalid_json_transport')
  const started = await start(t, [...args, ...oauth])
  assert.equal(started.json_only, true)
  assert.equal(started.write, false)
  assert.equal(started.auth, 'OAuth 2.1')
})
