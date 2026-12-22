import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import test from 'node:test'
import { createKey, createPairing, idleLife, listGrants, listKeys, removeKey, revokeGrant } from '../src/grants.js'
import { openProvider } from '../src/provider.js'
import { remoteApplication } from '../src/server.js'
import { connect, isolate, service } from './support.js'

const document = (client_id, redirect_uris, more) => ({ client_id, redirect_uris, client_name: 'Listed', client_uri: new URL(client_id).origin,
  grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...more })
const documents = [
  document('https://claude.ai/oauth/mcp-oauth-client-metadata', ['https://claude.ai/api/mcp/auth_callback'], {
    grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'] }),
  document('https://claude.ai/oauth/claude-code-client-metadata', ['http://localhost/callback', 'http://127.0.0.1/callback'], { application_type: 'native' }),
  document('https://chatgpt.com/oauth/client.json', ['https://chatgpt.com/connector_platform_oauth_redirect'], {
    token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
    token_endpoint_auth_signing_alg: 'RS256', jwks_uri: 'https://chatgpt.com/oauth/jwks.json' })
]
const claude = { client_id: documents[0].client_id, redirect_uri: documents[0].redirect_uris[0] }
const chatgpt = { client_id: documents[2].client_id, redirect_uri: documents[2].redirect_uris[0] }
const everything = 'messages:read messages:write'

async function start(t) {
  isolate(t)
  const { fetch } = globalThis
  t.after(() => { globalThis.fetch = fetch })
  globalThis.fetch = async (url, init) => {
    const found = documents.find(item => item.client_id === String(url))
    if (found) return Response.json(found)
    assert.equal(new URL(url).hostname, '127.0.0.1', `unexpected request to ${url}`)
    return fetch(url, init)
  }
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  t.after(() => { listener.close(); listener.closeAllConnections() })
  const { port } = listener.address()
  const origin = `http://127.0.0.1:${port}`
  const box = { port, origin, resource: origin + '/mcp' }
  box.restart = () => {
    box.provider?.db.close()
    listener.removeAllListeners('request')
    box.provider = openProvider('demo')
    listener.on('request', remoteApplication(box.provider, { origin, via: 'cloudflare' }))
  }
  box.restart()
  t.after(() => box.provider.db.close())
  box.code = (most = 'send') => createPairing(box.provider.db, most).code
  box.meta = await (await fetch(origin + '/.well-known/oauth-authorization-server')).json()
  box.register = (redirect_uris, more) => fetch(box.meta.registration_endpoint, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris, client_name: 'Claude',
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...more }) })
  box.token = params => fetch(box.meta.token_endpoint, { method: 'POST', body: new URLSearchParams({ resource: box.resource, ...params }) })
  return box
}

async function visitConsent({ origin, resource, meta }, client, overrides = {}) {
  const verifier = randomBytes(32).toString('base64url')
  const params = new URLSearchParams({ ...client, resource, response_type: 'code', scope: `${everything} offline_access`, state: 'check',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), ...overrides })
  const cookies = new Map()
  async function visit(path, body, from = origin, address = '192.0.2.1') {
    const res = await fetch(new URL(path, origin), { method: body ? 'POST' : 'GET', redirect: 'manual',
      headers: { Cookie: [...cookies.values()].join('; '), 'CF-Connecting-IP': address, ...(body && { Origin: from }) }, ...(body && { body: new URLSearchParams(body) }) })
    for (const line of res.headers.getSetCookie()) cookies.set(line.split('=')[0], line.split(';')[0])
    return res
  }
  const started = await visit(`${meta.authorization_endpoint}?${params}`)
  if (started.status !== 303 || !started.headers.get('location').startsWith('/consent/')) return { refused: started }
  const path = started.headers.get('location')
  const page = await visit(path)
  async function submit(body, from, address) {
    const res = await visit(path, body, from, address)
    if (res.status !== 303) return { status: res.status, text: await res.text() }
    const back = new URL((await visit(res.headers.get('location'))).headers.get('location'))
    assert.equal(back.origin + back.pathname, new URL(client.redirect_uri).origin + new URL(client.redirect_uri).pathname)
    assert.equal(back.searchParams.get('iss'), origin)
    assert.equal(back.searchParams.get('state'), 'check')
    return { status: 303, error: back.searchParams.get('error'),
      exchange: { ...client, grant_type: 'authorization_code', code: back.searchParams.get('code'), code_verifier: verifier } }
  }
  return { page, html: await page.text(), submit, visit, params }
}

async function signIn(box, client, access = 'ask', overrides) {
  const { submit } = await visitConsent(box, client, overrides)
  const { exchange, status } = await submit({ code: box.code(), access })
  assert.equal(status, 303)
  const res = await box.token(exchange)
  assert.equal(res.status, 200)
  return { exchange, ...await res.json() }
}

const refresh = (box, client, refresh_token) => box.token({ client_id: client.client_id, grant_type: 'refresh_token', refresh_token })
const opens = async ({ resource }, token) =>
  (await fetch(resource, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status !== 401

test('one address signs in Claude, Claude Code and ChatGPT, with a listed or a registered client', { timeout: 30000 }, async t => {
  const box = await start(t)
  const denied = await fetch(box.resource)
  assert.equal(denied.status, 401)
  const metadata = denied.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1]
  const { resource, authorization_servers } = await (await fetch(metadata)).json()
  assert.deepEqual([resource, authorization_servers], [box.resource, [box.origin]])
  assert.equal(box.meta.client_id_metadata_document_supported, true)
  assert.equal(box.meta.authorization_response_iss_parameter_supported, true)
  assert.ok(box.meta.token_endpoint_auth_methods_supported.includes('none'))
  assert.deepEqual(box.meta.code_challenge_methods_supported, ['S256'])
  const registered = async redirect_uri => {
    const res = await box.register([redirect_uri])
    assert.equal(res.status, 201)
    return { client_id: (await res.json()).client_id, redirect_uri }
  }
  const clients = [
    [claude, 'Claude'], [chatgpt, 'ChatGPT'],
    [{ client_id: documents[1].client_id, redirect_uri: 'http://localhost:58421/callback' }, 'Listed on this computer'],
    [await registered('https://claude.ai/api/mcp/auth_callback'), 'Claude'],
    [await registered('https://chatgpt.com/connector/oauth/abc_123'), 'ChatGPT'],
    [await registered('http://127.0.0.1:6274/oauth/callback'), 'Claude on this computer']
  ]
  for (const [client, name] of clients) {
    const { access_token, refresh_token } = await signIn(box, client)
    assert.ok(refresh_token)
    const { call } = await connect(t, box.resource, access_token)
    assert.equal((await call('get_status')).result.access, 'ask')
    assert.equal(listGrants(box.provider.db).filter(grant => grant.app === name).length > 0, true)
  }
  assert.equal(listGrants(box.provider.db).length, clients.length)
})

test('the owner picks read, ask or send for each connection', { timeout: 30000 }, async t => {
  const box = await start(t)
  const draft = { to: 'picnic', text: 'hi' }
  const outcome = async access => {
    const { access_token, scope } = await signIn(box, claude, access)
    const { client, call } = await connect(t, box.resource, access_token)
    const { tools } = await client.listTools()
    const { state, error } = (await call('send_message', draft)).result
    return { scope, status: (await call('get_status')).result.access, sees: tools.some(tool => tool.name === 'send_message'), result: state ?? error.code }
  }
  assert.deepEqual(await outcome('read'), { scope: 'messages:read', status: 'read', sees: false, result: 'insufficient_scope' })
  assert.deepEqual(await outcome('ask'), { scope: everything, status: 'ask', sees: true, result: 'needs_approval' })
  assert.deepEqual(await outcome('send'), { scope: everything, status: 'send', sees: true, result: 'simulated' })
  const { html, submit } = await visitConsent(box, claude, { scope: 'messages:read' })
  assert.doesNotMatch(html, /value="send"/)
  assert.equal((await submit({ code: box.code(), access: 'send' })).status, 400)
})

test('a pairing code expires, works once, stops after a thousand wrong tries and cannot allow more than its limit', { timeout: 30000 }, async t => {
  const box = await start(t)
  const { page, html, submit } = await visitConsent(box, claude)
  assert.equal(page.status, 200)
  assert.match(html, /claude\.ai/)
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/)
  assert.equal((await submit({ access: 'ask' })).status, 403)
  const limited = box.code('ask')
  assert.match((await submit({ code: limited, access: 'send' })).text, /allows &#34;ask&#34; at most/)
  assert.equal((await submit({ code: limited, access: 'ask' }, 'https://other.invalid')).status, 403)
  assert.equal((await submit({ code: limited, access: 'ask' }, 'null')).status, 403)
  assert.equal((await submit({ code: limited.toLowerCase().replace('-', ' '), access: 'ask' })).status, 303)

  const second = await visitConsent(box, claude)
  assert.equal((await second.submit({ code: limited, access: 'ask' })).status, 403)
  const guessed = box.code()
  for (let i = 0; i < 1000; i++) assert.equal((await second.submit({ code: 'AAAA-AAAA', access: 'ask' }, box.origin, `198.51.100.${i % 20}`)).status, 403)
  assert.equal((await second.submit({ code: guessed, access: 'ask' })).status, 403)
  const replaced = box.code()
  const latest = box.code()
  assert.equal((await second.submit({ code: replaced, access: 'ask' })).status, 403)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(590000)
  const third = await visitConsent(box, claude)
  assert.equal((await third.submit({ code: latest, access: 'ask' })).status, 303)
  const stale = box.code()
  t.mock.timers.tick(590000)
  const fourth = await visitConsent(box, claude)
  t.mock.timers.tick(20000)
  assert.equal((await fourth.submit({ code: stale, access: 'ask' })).status, 403)
})

test('a browser that connected before must still give a code for the next connection', async t => {
  const box = await start(t)
  const { submit, visit, params } = await visitConsent(box, claude)
  assert.equal((await submit({ code: box.code(), access: 'send' })).status, 303)
  for (const path of ['/auth', '/AUTH', '/auth/', '/Auth/']) {
    const next = await visit(`${path}?${params}`)
    assert.match(next.headers.get('location') ?? '', /^\/consent\//, path)
    assert.equal((await visit(`${path}?${new URLSearchParams({ ...Object.fromEntries(params), resource: 'https://other.invalid/mcp' })}`)).status, 400)
  }
})

test('cancel returns to the app without access, and an unknown page explains itself', async t => {
  const box = await start(t)
  const { submit } = await visitConsent(box, chatgpt)
  assert.equal((await submit({ cancel: '1' })).error, 'access_denied')
  assert.deepEqual(listGrants(box.provider.db), [])
  const lost = await fetch(box.origin + '/consent/unknown')
  assert.equal(lost.status, 410)
  assert.match(await lost.text(), /connect again/)
  const { refused } = await visitConsent(box, { ...chatgpt, client_id: 'forgotten' })
  assert.equal(refused.status, 400)
  assert.match(await refused.text(), /add it again/)
})

test('sign-in requires PKCE, the exact address and a known callback', { timeout: 30000 }, async t => {
  const box = await start(t)
  for (const overrides of [{ redirect_uri: 'https://other.invalid/' }, { resource: 'https://other.invalid/mcp' },
    { code_challenge_method: 'plain' }, { code_challenge: '' }, { response_type: 'token' },
    { client_id: 'https://other.invalid/client.json' }]) {
    const { refused } = await visitConsent(box, claude, overrides)
    assert.ok(refused, JSON.stringify(overrides))
    assert.ok(refused.status === 400 || /[?#&]error=/.test(refused.headers.get('location')), JSON.stringify(overrides))
  }
  assert.equal((await visitConsent(box, claude, { scope: 'openid' })).page.status, 403)
  for (const change of [{ code_verifier: 'x'.repeat(43) }, { resource: 'https://other.invalid/mcp' }, { redirect_uri: chatgpt.redirect_uri },
    { client_id: chatgpt.client_id }]) {
    const { submit } = await visitConsent(box, claude)
    const { exchange } = await submit({ code: box.code(), access: 'ask' })
    assert.equal((await box.token({ ...exchange, ...change })).status, 400, JSON.stringify(change))
  }
  const { exchange, access_token } = await signIn(box, claude)
  assert.equal(await opens(box, access_token), true)
  assert.equal((await box.token(exchange)).status, 400)
  assert.equal(await opens(box, access_token), false)
})

test('registration accepts only Claude, ChatGPT and this computer', { timeout: 30000 }, async t => {
  const box = await start(t)
  for (const uris of [['https://other.invalid/'], ['https://claude.ai/other'], ['https://claude.ai.other.invalid/api/mcp/auth_callback'],
    ['http://example.invalid:3000/callback'], ['http://localhost.other.invalid/callback'], ['http://localhost:99999/callback'],
    ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:1/callback'], [], 'https://claude.ai/api/mcp/auth_callback']) {
    assert.equal((await box.register(uris)).status, 400, String(uris))
  }
  assert.equal((await box.register([claude.redirect_uri], { grant_types: ['client_credentials'] })).status, 400)
  const secret = await (await box.register([claude.redirect_uri], { token_endpoint_auth_method: 'client_secret_post' })).json()
  assert.ok(secret.client_secret && !secret.registration_access_token)
  const named = await (await box.register(['http://localhost:1/callback'], { client_name: '<img src=x>' })).json()
  const { html } = await visitConsent(box, { client_id: named.client_id, redirect_uri: 'http://localhost:1/callback' })
  assert.match(html, /&#60;img src=x&#62; on this computer/)
  const statuses = []
  for (let i = 0; i < 10; i++) statuses.push((await box.register(['https://other.invalid/'])).status)
  assert.deepEqual([statuses[0], statuses.at(-1)], [400, 429])
})

test('connections survive a restart, rotate refresh tokens and end on replay, revocation or 90 idle days', { timeout: 30000 }, async t => {
  const box = await start(t)
  const first = await signIn(box, chatgpt)
  const [grant] = listGrants(box.provider.db)
  assert.deepEqual([grant.app, grant.access, grant.origin], ['ChatGPT', 'ask', box.origin])
  assert.ok(!JSON.stringify(grant).includes(first.refresh_token))
  box.restart()
  assert.equal(await opens(box, first.access_token), true)
  const second = await (await refresh(box, chatgpt, first.refresh_token)).json()
  assert.ok(second.refresh_token && second.refresh_token !== first.refresh_token)
  const { client, call } = await connect(t, box.resource, second.access_token, 'auto')
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28')
  assert.equal((await call('read_chat', { chat: 'picnic' })).result.messages.length, 2)
  assert.equal((await refresh(box, claude, second.refresh_token)).status, 400)
  const replayed = await refresh(box, chatgpt, first.refresh_token)
  assert.equal((await replayed.json()).error, 'invalid_grant')
  assert.equal((await refresh(box, chatgpt, second.refresh_token)).status, 400)
  assert.equal(await opens(box, second.access_token), false)
  assert.deepEqual(listGrants(box.provider.db), [])

  const third = await signIn(box, chatgpt)
  const other = await signIn(box, claude)
  revokeGrant(box.provider.db, listGrants(box.provider.db).find(item => item.app === 'ChatGPT').id)
  assert.equal(await opens(box, third.access_token), false)
  assert.equal((await refresh(box, chatgpt, third.refresh_token)).status, 400)
  assert.equal(await opens(box, other.access_token), true)
  const ended = await fetch(box.meta.revocation_endpoint, { method: 'POST', body: new URLSearchParams({
    client_id: claude.client_id, token: other.refresh_token, token_type_hint: 'refresh_token' }) })
  assert.equal(ended.status, 200)
  assert.equal((await refresh(box, claude, other.refresh_token)).status, 400)
  assert.deepEqual(listGrants(box.provider.db), [])

  const { refresh_token } = await signIn(box, claude)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick((idleLife - 60) * 1000)
  const later = await (await refresh(box, claude, refresh_token)).json()
  assert.ok(later.refresh_token)
  t.mock.timers.tick((idleLife - 60) * 1000)
  assert.equal(listGrants(box.provider.db).length, 1)
  t.mock.timers.tick(120 * 1000)
  assert.equal((await refresh(box, claude, later.refresh_token)).status, 400)
  assert.deepEqual(listGrants(box.provider.db), [])
})

test('an API key works as a bearer token or X-API-Key on the remote address only', { timeout: 30000 }, async t => {
  const box = await start(t)
  const { db } = box.provider
  const key = createKey(db, 'default', 'ask')
  assert.ok(!JSON.stringify([listKeys(db), db.prepare('SELECT * FROM remote_keys').all()]).includes(key))
  const open = headers => fetch(box.resource, { method: 'POST', headers }).then(res => res.status !== 401)
  assert.equal(await open({ 'X-API-Key': key }), true)
  assert.equal(await open({ Authorization: `Bearer ${key}` }), true)
  assert.equal(await open({ 'X-API-Key': key, Authorization: `Bearer ${key}` }), false)
  assert.equal(await open({ 'X-API-Key': 'fb_wrong' }), false)
  assert.equal(await open({ 'X-API-Key': '' }), false)
  const { call } = await connect(t, box.resource, 'unused', 'auto', (url, init) => {
    const headers = new Headers(init.headers)
    headers.delete('authorization')
    headers.set('X-API-Key', key)
    return fetch(url, { ...init, headers })
  })
  assert.equal((await call('get_status')).result.access, 'ask')
  assert.equal((await call('send_message', { to: 'picnic', text: 'hi' })).result.state, 'needs_approval')
  assert.equal((await call('approve')).result.error.code, 'unknown_tool')
  assert.equal((await call('send_message', { to: 'picnic', files: ['/etc/hostname'] })).result.error.code, 'invalid_input')
  const local = await service(t, { shared: box.provider })
  assert.equal(await opens(local, key), false)
  const next = createKey(db, 'default', 'read')
  assert.deepEqual([await opens(box, key), await opens(box, next)], [false, true])
  removeKey(db, 'default')
  assert.equal(await opens(box, next), false)
})

test('the remote address answers JSON, only for its own Host, and limits refused calls', { timeout: 30000 }, async t => {
  const box = await start(t)
  const key = createKey(box.provider.db, 'default', 'read')
  const send = (headers, path = '/mcp') => new Promise((resolve, reject) => {
    request({ hostname: '127.0.0.1', port: box.port, path, headers }, async res => {
      const chunks = []
      for await (const chunk of res) chunks.push(chunk)
      resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() })
    }).on('error', reject).end()
  })
  const host = new URL(box.origin).host
  assert.equal((await send({ Host: 'other.invalid', 'X-API-Key': key, 'X-Forwarded-Host': host })).status, 403)
  assert.equal((await send({ Host: host, 'X-API-Key': key, Origin: 'https://other.invalid' })).status, 403)
  const spoofed = await send({ Host: host, Forwarded: 'host=other.invalid', 'X-Forwarded-Host': 'other.invalid', 'X-Forwarded-Proto': 'https' },
    '/.well-known/oauth-authorization-server')
  assert.equal(JSON.parse(spoofed.body).issuer, box.origin)
  const post = (body, type = 'application/json') => fetch(box.resource, { method: 'POST', body,
    headers: { 'X-API-Key': key, 'Content-Type': type, Accept: 'application/json, text/event-stream' } })
  assert.equal((await fetch(box.resource, { headers: { 'X-API-Key': key } })).status, 405)
  assert.equal((await post('{}', 'text/plain')).status, 415)
  assert.equal((await post('{')).status, 400)
  assert.equal((await post(JSON.stringify({ data: 'x'.repeat(131072) }))).status, 413)
  const listen = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen' }))
  assert.deepEqual([listen.status, (await listen.json()).error.code], [404, -32601])
  for (const mode of ['legacy', 'auto']) {
    const types = new Set()
    const { client } = await connect(t, box.resource, key, mode, async (url, init) => {
      const res = await fetch(url, init)
      if (init.body && res.status === 200) types.add(res.headers.get('content-type').split(';')[0])
      return res
    })
    assert.ok((await client.listTools()).tools.every(tool => tool.annotations.readOnlyHint))
    assert.deepEqual([...types], ['application/json'])
  }
  const statuses = new Set()
  const from = address => fetch(box.resource, { headers: { 'CF-Connecting-IP': address } })
  for (let i = 0; i < 130; i++) statuses.add((await from('198.51.100.1')).status)
  assert.deepEqual([...statuses], [401, 429])
  assert.equal((await from('192.0.2.1')).status, 401)
  assert.equal((await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status, 200)
})

test('MCP authorization and transport requirements', { timeout: 30000 }, async t => {
  const box = await start(t)
  assert.deepEqual(box.meta.code_challenge_methods_supported, ['S256'])
  assert.equal(box.meta.authorization_response_iss_parameter_supported, true)
  const location = async overrides => (await visitConsent(box, claude, overrides)).refused
  for (const overrides of [{ code_challenge: '', code_challenge_method: '' }, { code_challenge_method: 'plain' }]) {
    const back = new URL((await location(overrides)).headers.get('location'))
    assert.deepEqual([back.searchParams.get('error'), back.searchParams.get('iss')], ['invalid_request', box.origin])
  }
  const unknown = await location({ redirect_uri: 'https://other.invalid/callback' })
  assert.deepEqual([unknown.status, unknown.headers.get('location')], [400, null])
  const { access_token, refresh_token } = await signIn(box, claude)
  const post = (headers, body = {}, token = access_token) => fetch(box.resource, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers } })
  const { db } = box.provider
  const row = db.prepare("SELECT rowid, payload FROM oauth_records WHERE model='AccessToken'").get()
  const forOther = JSON.stringify({ ...JSON.parse(row.payload), aud: 'https://other.invalid/mcp' })
  db.prepare('UPDATE oauth_records SET payload=? WHERE rowid=?').run(forOther, row.rowid)
  assert.equal((await post({}, { method: 'ping' })).status, 401)
  db.prepare('UPDATE oauth_records SET payload=? WHERE rowid=?').run(row.payload, row.rowid)
  assert.equal((await post({}, { method: 'ping' })).status, 200)
  assert.equal((await post({ Origin: 'https://other.invalid' }, { method: 'ping' })).status, 403)

  const list = (header, version) => post({ ...(header && { 'MCP-Protocol-Version': header }), 'Mcp-Method': 'tools/list' }, { method: 'tools/list',
    params: version ? { _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } } : {} })
  assert.equal((await list('2026-07-28', '2026-07-28')).status, 200)
  for (const version of ['1900-01-01', undefined]) {
    const res = await list('1900-01-01', version)
    const { error } = await res.json()
    assert.deepEqual([res.status, error.code, error.data.requested], [400, -32022, '1900-01-01'])
    assert.ok(error.data.supported.includes('2026-07-28') && error.data.supported.includes('2025-11-25'))
  }
  for (const header of ['2025-11-25', '1900-01-01', undefined]) {
    const res = await list(header, '2026-07-28')
    assert.deepEqual([res.status, (await res.json()).error.code], [400, -32020])
  }

  assert.equal((await refresh(box, claude, refresh_token)).status, 200)
  assert.equal((await (await refresh(box, claude, refresh_token)).json()).error, 'invalid_grant')
  assert.equal((await post({}, { method: 'ping' })).status, 401)
})
