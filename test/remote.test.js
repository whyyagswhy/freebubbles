import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, statSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { openProvider } from '../src/provider.js'
import { cli, connect, liveFixture } from './support.js'

const origin = 'https://messages.invalid'
const resource = origin + '/mcp'
const callback = 'https://claude.ai/api/mcp/auth_callback'
const remote = ['--mode', 'live', '--origin', origin]
const client = { redirect_uris: [callback], token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }

async function serve(t, ...args) {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  listener.close()
  const child = spawn('bin/freebubbles', ['serve', '--json', '--port', String(port), ...args])
  const exit = once(child, 'exit')
  const stop = async () => { child.kill(); await exit }
  t.after(stop)
  const [line] = await once(createInterface({ input: child.stdout }), 'line')
  const started = JSON.parse(line)
  assert.equal(started.listening, `http://127.0.0.1:${port}`)
  const url = new URL(started.url)
  const send = (path, { method = 'GET', headers, body } = {}) => new Promise((resolve, reject) => {
    const target = new URL(path, url)
    assert.equal(target.origin, url.origin)
    const options = { hostname: '127.0.0.1', port, path: target.pathname + target.search, method,
      headers: { host: url.host, ...Object.fromEntries(new Headers(headers)) } }
    request(options, async res => {
      const chunks = []
      for await (const chunk of res) chunks.push(chunk)
      const headers = new Headers()
      for (const [key, values] of Object.entries(res.headersDistinct)) {
        for (const value of values) headers.append(key, value)
      }
      resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: res.statusCode, headers }))
    }).on('error', reject).end(body)
  })
  return { send, stop, started, port: String(port) }
}

function assertPrivate(result, id) {
  const provider = openProvider('live')
  const { action } = provider.proposal(id)
  provider.db.close()
  assert.ok(action.account && action.sender)
  for (const secret of [action.account, action.sender.replace('mailto:', '')]) assert.ok(!JSON.stringify(result).includes(secret))
}

function register(send, body = client) {
  return send('/reg', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}

function exchange(send, params) {
  return send('/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString() })
}

async function authorize(send, client_id, scope, overrides = {}) {
  const code_verifier = randomBytes(32).toString('base64url')
  const params = new URLSearchParams({ client_id, redirect_uri: callback, resource, scope, response_type: 'code',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
    state: 'check', ...overrides })
  const cookies = new Map()
  const visit = async (path, method = 'GET') => {
    const headers = { Cookie: [...cookies.values()].join('; ') }
    if (method === 'POST') headers.Origin = origin
    const res = await send(path, { method, headers })
    for (const line of res.headers.getSetCookie()) cookies.set(line.split('=')[0], line.split(';')[0])
    return res
  }
  const start = await visit('/auth?' + params)
  if (Object.keys(overrides).length) {
    assert.ok(start.status === 400 || new URL(start.headers.get('location'), origin).searchParams.has('error'))
    return
  }
  assert.equal(start.status, 303)
  const consent = start.headers.get('location')
  const page = await visit(consent)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /Live iMessage/)
  assert.match(html, /freebubbles review --mode live/)
  const id = html.match(/<strong>([a-f0-9]{16})<\/strong>/)[1]
  assert.equal((await visit(consent, 'POST')).status, 403)
  assert.equal(cli('review', ...remote).state, 'pending')
  assert.equal(cli('review', '--mode', 'live', '--origin', 'https://another.invalid').state, 'wrong_service')
  const review = spawnSync('python3', ['test/terminal.py', 'review', id, id, ...remote], { encoding: 'utf8', timeout: 10000 })
  assert.equal(review.status, 0)
  assert.ok(review.stdout.includes(client_id) && review.stdout.includes(callback) && !review.stdout.includes(id))
  const approved = await visit(consent, 'POST')
  assert.equal(approved.status, 303)
  const resume = await visit(approved.headers.get('location'))
  const redirect = new URL(resume.headers.get('location'))
  assert.equal(redirect.origin + redirect.pathname, callback)
  assert.equal(redirect.searchParams.get('iss'), origin)
  assert.equal(redirect.searchParams.get('state'), 'check')
  const code = redirect.searchParams.get('code')
  assert.ok(code)
  return { client_id, grant_type: 'authorization_code', redirect_uri: callback, resource, code, code_verifier }
}

test('live OAuth requires owner review and PKCE, persists clients and grants, and binds the resource', { timeout: 30000 }, async t => {
  liveFixture(t)
  assert.equal(cli('setup').connected, true)
  const { send, stop } = await serve(t, ...remote, '--allow-write')
  const challenge = await send(resource)
  assert.equal(challenge.status, 401)
  const metadata = challenge.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1]
  assert.equal((await (await send(metadata)).json()).resource, resource)
  const meta = await (await send('/.well-known/oauth-authorization-server')).json()
  assert.equal(meta.registration_endpoint, origin + '/reg')
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256'])
  const registration = await register(send)
  assert.equal(registration.status, 201)
  const registered = await registration.json()
  assert.ok(registered.client_id && !registered.client_secret && !registered.registration_access_token)
  const request = (overrides, scope = 'messages:read') => authorize(send, registered.client_id, scope, overrides)
  await request({ redirect_uri: 'https://other.invalid' })
  await request({ resource: 'https://other.invalid/mcp' })
  await request({ code_challenge_method: 'plain' })
  const wrong = await request()
  assert.equal((await exchange(send, { ...wrong, code_verifier: 'x'.repeat(43) })).status, 400)
  const mistargeted = await request()
  assert.equal((await exchange(send, { ...mistargeted, resource: 'https://other.invalid/mcp' })).status, 400)
  const missing = await request()
  delete missing.resource
  assert.equal((await exchange(send, missing)).status, 400)
  const approved = await request()
  const issued = await exchange(send, approved)
  assert.equal(issued.status, 200)
  const token = await issued.json()
  const reader = await connect(t, resource, token.access_token, 'legacy', send)
  assert.equal((await reader.call('get_status')).result.access, 'read')
  assert.equal((await reader.call('send_message')).result.error.code, 'insufficient_scope')
  const both = await request({}, 'messages:read messages:write')
  const writer = await exchange(send, both)
  assert.equal(writer.status, 200)
  const grants = cli('grants').grants
  const grant = grants.find(g => g.callback === callback && g.client === registered.client_id && g.scopes.includes('messages:write'))
  assert.ok(grant)
  await stop()
  const other = await serve(t, '--mode', 'live', '--origin', 'https://another.invalid', '--allow-write')
  assert.equal((await other.send('/mcp', { headers: { Authorization: 'Bearer ' + token.access_token } })).status, 401)
  await other.stop()
  const again = await serve(t, ...remote, '--allow-write')
  const refresh = await exchange(again.send, { grant_type: 'refresh_token', refresh_token: token.refresh_token,
    client_id: registered.client_id, resource })
  assert.equal(refresh.status, 200)
  const fresh = await connect(t, resource, (await refresh.json()).access_token, 'auto', again.send)
  assert.equal((await fresh.call('get_status')).result.connected, true)
  const writerToken = await writer.json()
  const authorized = await connect(t, resource, writerToken.access_token, 'auto', again.send)
  const pending = await authorized.call('send_message', { to: 'a@example.invalid', text: 'test', request_id: 'remote-01' })
  assert.equal(pending.result.state, 'needs_approval')
  assertPrivate(pending.result, 'remote-01')
  assert.equal((await authorized.call('approve')).result.error.code, 'unknown_tool')
  const revoke = spawnSync('python3', ['test/terminal.py', 'revoke', grant.id, grant.id, '--mode', 'live'], { timeout: 10000 })
  assert.equal(revoke.status, 0)
  assert.equal((await again.send('/mcp', { headers: { Authorization: 'Bearer ' + writerToken.access_token } })).status, 401)
  assert.equal((await exchange(again.send, { grant_type: 'refresh_token', refresh_token: writerToken.refresh_token,
    client_id: registered.client_id, resource })).status, 400)
  assert.equal((await exchange(again.send, approved)).status, 400)
})

test('remote keys are opt-in, origin-specific, scoped and never authorize local tokens or mixed headers', async t => {
  const home = liveFixture(t)
  assert.equal(cli('setup').connected, true)
  const config = (name, ...args) => {
    const path = join(home, name)
    const result = cli('client-config', '--output', path, ...args)
    assert.equal(result.saved, true)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const bearer = JSON.parse(readFileSync(path)).mcpServers.freebubbles.headers.Authorization
    assert.ok(!JSON.stringify(result).includes(bearer.slice(7)))
    return bearer
  }
  const local = config('local')
  const read = config('read', ...remote, '--api-key')
  const write = config('write', ...remote, '--api-key', '--allow-write')
  const different = config('elsewhere', '--mode', 'live', '--origin', 'https://another.invalid', '--api-key')
  const disabled = await serve(t, ...remote)
  assert.equal((await disabled.send('/mcp', { headers: { Authorization: read } })).status, 401)
  await disabled.stop()
  const readonly = await serve(t, ...remote, '--api-key')
  assert.equal((await readonly.send('/mcp', { headers: { Authorization: write } })).status, 401)
  await readonly.stop()
  const { send, started } = await serve(t, ...remote, '--api-key', '--allow-write')
  assert.equal(started.api_key, true)
  const key = { 'X-API-Key': read.slice(7) }
  for (const headers of [{ Authorization: local }, { Authorization: different }, { Authorization: write, ...key },
    { 'X-API-Key': 'invalid' }, { 'X-Forwarded-Host': 'messages.invalid', 'X-Forwarded-For': '127.0.0.1' }]) {
    assert.equal((await send('/mcp', { headers })).status, 401)
  }
  assert.equal((await send('/mcp', { headers: { ...key, Host: 'wrong.invalid', 'X-Forwarded-Host': 'messages.invalid' } })).status, 403)
  assert.equal((await send('/mcp', { headers: { ...key, Origin: 'https://wrong.invalid' } })).status, 403)
  const reader = await connect(t, resource, read.slice(7), 'legacy', send)
  const status = (await reader.call('get_status')).result
  assert.ok(status.connected && status.access === 'read' && !status.handles)
  assert.equal((await reader.call('list_chats')).result.chats.length, 1)
  assert.ok((await reader.client.listTools()).tools.every(tool => tool.annotations.readOnlyHint))
  assert.equal((await reader.call('send_message')).result.error.code, 'insufficient_scope')
  const writer = await connect(t, resource, write.slice(7), 'auto', (url, init) => {
    const headers = new Headers(init.headers)
    headers.delete('authorization')
    headers.set('X-API-Key', write.slice(7))
    return send(url, { ...init, headers })
  })
  const input = { to: 'a@example.invalid', text: 'test', request_id: 'remote-02' }
  for (let n = 0; n < 2; n++) {
    const item = (await writer.call('send_message', input)).result
    assert.equal(item.state, 'needs_approval')
    assertPrivate(item, 'remote-02')
  }
  assert.equal((await writer.call('approve')).result.error.code, 'unknown_tool')
  const file = files => writer.call('send_message', { to: 'a@example.invalid', files })
  assert.equal((await file(['/etc/hostname'])).result.error.code, 'invalid_input')
  assert.equal((await file([{ digest: 'f'.repeat(64), name: 'x.txt' }])).result.error.code, 'unknown_file')
  assert.equal(cli('status').messages, 1)
})

test('remote launch, registration and forwarded headers fail closed', async t => {
  liveFixture(t)
  assert.equal(cli('setup').connected, true)
  assert.equal(cli('serve', '--mode', 'live', '--api-key').error.code, 'invalid_oauth')
  for (const value of ['http://messages.invalid', 'https://messages.invalid/path', 'https://owner@messages.invalid']) {
    assert.equal(cli('serve', '--mode', 'live', '--origin', value).error.code, 'invalid_origin')
  }
  const { send, port } = await serve(t, ...remote)
  assert.equal(cli('doctor', ...remote, '--port', port).remote.state, 'challenge_ok')
  assert.equal(cli('doctor', '--origin', 'https://elsewhere.invalid', '--port', port).remote.state, 'unexpected_response')
  const discovery = await send('/.well-known/oauth-authorization-server', {
    headers: { Forwarded: 'host=other.invalid', 'X-Forwarded-Host': 'other.invalid', 'X-Forwarded-Proto': 'http' }
  })
  assert.equal((await discovery.json()).issuer, origin)
  for (const redirect of ['https://other.invalid/', callback + '?x=1', 'http://example.invalid:3000/callback']) {
    assert.equal((await register(send, { ...client, redirect_uris: [redirect] })).status, 400)
  }
  assert.equal((await register(send, { ...client, grant_types: ['client_credentials'] })).status, 400)
  const native = await register(send, { ...client, redirect_uris: ['http://localhost:4321/callback'] })
  assert.equal(native.status, 201)
  const confidential = await register(send, { ...client, token_endpoint_auth_method: 'client_secret_post' })
  assert.equal(confidential.status, 201)
  assert.ok((await confidential.json()).client_secret)
  for (let i = 0; i < 5; i++) {
    const response = await send('/reg', { method: 'POST', headers: { 'X-Forwarded-For': `192.0.2.${i}` } })
    assert.equal(response.status, i === 4 ? 429 : 400)
  }
})

test('tunnel prints guidance without starting a service or creating credentials', t => {
  const home = liveFixture(t)
  const guidance = cli('tunnel', '--port', '8192')
  assert.equal(guidance.public_funnel, 'tailscale funnel http://127.0.0.1:8192')
  assert.equal(guidance.private_tailnet, 'tailscale serve http://127.0.0.1:8192')
  assert.equal(cli('tunnel', '--port', 'wrong').error.code, 'invalid_input')
  assert.equal(statSync(join(home, 'openbubbles'), { throwIfNoEntry: false }), undefined)
})
