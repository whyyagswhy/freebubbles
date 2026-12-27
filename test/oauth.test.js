import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { openDatabase } from '../src/data.js'
import { approveSignIn, changeAccess, createKey, createPairing, findConnection, idleLife, listAccess, requestSignIn } from '../src/grants.js'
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
    token_endpoint_auth_signing_alg: 'RS256', jwks_uri: 'https://chatgpt.com/oauth/jwks.json' }),
  document('https://capy.ai/web/mcp/client-metadata.json', ['https://capy.ai/web/callbacks/mcp'], { client_name: 'Capy' }),
  document('https://cursor.com/oauth/mcp-client.json', ['https://www.cursor.com/agents/mcp/oauth/callback', 'https://www.cursor.com/bot/mcp/oauth/callback',
    'https://grok.com/connectors-oauth-exchange-code/', 'http://localhost:8787/callback', 'http://127.0.0.1:8787/callback'], { client_name: 'Cursor' }),
  document('https://grok.com/oauth/mcp-client.json', ['https://grok.com/connectors-oauth-exchange-code/', 'https://console.x.ai/connectors-oauth-exchange-code/',
    'http://localhost:8787/callback', 'http://127.0.0.1:8787/callback'], { client_name: 'Grok' }),
  document('https://vscode.dev/oauth/client-metadata.json', ['http://127.0.0.1:33418/', 'https://vscode.dev/redirect'], { client_name: 'Visual Studio Code',
    application_type: 'native', grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'] }),
  document('https://antigravity.google/oauth/client-metadata.json', ['https://antigravity.google/oauth-callback'], { client_name: 'Google Antigravity' }),
  document('https://chatgpt.com/oauth/codex/client.json', ['http://127.0.0.1/callback', 'http://localhost/callback'], { client_name: 'Codex', application_type: 'native' }),
  document('https://github.com/copilot/cli/client-metadata.json', ['http://127.0.0.1/', 'http://127.0.0.1/callback'], { client_name: 'GitHub Copilot CLI',
    application_type: 'native', grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'] }),
  document('https://opencode.ai/oauth/opencode/client.json', ['http://127.0.0.1/callback', 'http://localhost/callback', 'http://127.0.0.1/mcp/oauth/callback'], { client_name: 'opencode', application_type: 'native' }),
  document('https://zed.dev/oauth/client-metadata.json', ['http://127.0.0.1/callback'], { client_name: 'Zed' }),
  document('https://goose-docs.ai/oauth/client-metadata.json', ['http://127.0.0.1/oauth_callback', 'http://[::1]/oauth_callback'], { client_name: 'goose' })
]
const claude = { client_id: documents[0].client_id, redirect_uri: documents[0].redirect_uris[0] }
const chatgpt = { client_id: documents[2].client_id, redirect_uri: documents[2].redirect_uris[0] }
const capy = { client_id: documents[3].client_id, redirect_uri: documents[3].redirect_uris[0] }
const everything = 'messages:read messages:write'
function clock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  return seconds => t.mock.timers.tick(seconds * 1000)
}
const change = (db, action, name) => changeAccess(db, action, findConnection(db, name))

const publicDns = /^https:\/\/(cloudflare-dns\.com|dns\.google)\//

async function start(t) {
  isolate(t)
  const { fetch } = globalThis
  t.after(() => { globalThis.fetch = fetch })
  globalThis.fetch = async (url, init) => {
    const found = documents.find(item => item.client_id === String(url))
    if (found) return Response.json(found)
    if (publicDns.test(url)) return Response.json({}, { headers: { date: new Date().toUTCString() } })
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
  box.code = async (most = 'send') => (await createPairing(box.provider.db, most)).code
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
  const { exchange, status } = await submit({ code: await box.code(), access })
  assert.equal(status, 303)
  const res = await box.token(exchange)
  assert.equal(res.status, 200)
  return { exchange, ...await res.json() }
}

async function askApproval(box, client, overrides) {
  const { html, submit, visit } = await visitConsent(box, client, overrides)
  assert.match(html, /freebubbles does not know this app/)
  assert.ok(html.includes(`<b class="address">${client.redirect_uri}</b>`), html)
  for (const access of ['read', 'ask']) assert.equal((await submit({ code: await box.code(), access })).status, 403)
  const id = html.match(/freebubbles --mode demo remote approve (\d{6})</)[1]
  return { html, submit, visit, approve: async () => (await approveSignIn(box.provider.db, id)).code }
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
    [claude, 'claude'], [chatgpt, 'chatgpt'],
    [{ client_id: documents[1].client_id, redirect_uri: 'http://localhost:58421/callback' }, 'listed'],
    [await registered('https://claude.ai/api/mcp/auth_callback'), 'claude-2'],
    [await registered('https://chatgpt.com/connector/oauth/abc_123'), 'chatgpt-2'],
    [await registered('http://127.0.0.1:6274/oauth/callback'), 'claude-3']
  ]
  for (const [client, name] of clients) {
    const { access_token, refresh_token } = await signIn(box, client)
    assert.ok(refresh_token)
    const { call } = await connect(t, box.resource, access_token)
    assert.equal((await call('get_status')).result.access, 'ask')
    assert.ok(listAccess(box.provider.db).some(item => item.name === name), name)
  }
  assert.equal(listAccess(box.provider.db).length, clients.length)
})

test('Capy signs in, lists tools and refreshes, and only its exact addresses are accepted', { timeout: 30000 }, async t => {
  const box = await start(t)
  const online = globalThis.fetch
  const visited = new Set()
  globalThis.fetch = (url, init) => {
    if (new URL(url).hostname !== '127.0.0.1' && !publicDns.test(url)) visited.add(String(url))
    return online(url, init)
  }
  const { html, submit } = await visitConsent(box, capy)
  assert.match(html, /Connect Capy to .*<b>capy\.ai<\/b>/s)
  assert.match(html, /value="ask" checked/)
  assert.equal((await submit({ code: 'AAAA-AAAA', access: 'ask' })).status, 403)
  const { exchange } = await submit({ code: await box.code(), access: 'ask' })
  const signedIn = await box.token(exchange)
  assert.equal(signedIn.status, 200)
  const first = await signedIn.json()
  const second = await (await refresh(box, capy, first.refresh_token)).json()
  assert.notEqual(second.refresh_token, first.refresh_token)
  for (const { access_token } of [first, second]) {
    const { client, call } = await connect(t, box.resource, access_token, 'auto')
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'send_message'))
    assert.equal((await call('get_status')).result.access, 'ask')
  }
  assert.deepEqual(listAccess(box.provider.db).map(item => item.name), ['capy'])

  for (const [status, overrides] of [[403, { client_id: capy.client_id + '?a=1' }], [403, { client_id: 'https://capy.ai/web/mcp/other.json' }],
    [403, { client_id: 'https://capy.ai.other.invalid/web/mcp/client-metadata.json' }], [400, { redirect_uri: capy.redirect_uri + '/' }],
    [400, { redirect_uri: capy.redirect_uri + '?a=1' }], [400, { redirect_uri: claude.redirect_uri }], [400, { client_id: claude.client_id }]]) {
    const { refused } = await visitConsent(box, capy, overrides)
    assert.deepEqual([refused?.status, refused?.headers.get('location')], [status, null], JSON.stringify(overrides))
  }
  assert.deepEqual([...visited], [capy.client_id, claude.client_id])
  assert.equal((await box.register([capy.redirect_uri])).status, 201)
  assert.equal((await box.register(['http://capy.ai/web/callbacks/mcp'])).status, 400)

  const other = { ...capy, redirect_uri: 'https://capy.ai/other' }
  const publish = redirect_uris => {
    globalThis.fetch = async (url, init) => String(url) === capy.client_id ? Response.json(document(capy.client_id, redirect_uris)) : online(url, init)
    box.restart()
  }
  publish([capy.redirect_uri, other.redirect_uri])
  assert.equal((await visitConsent(box, capy)).page.status, 200)
  await askApproval(box, other)
  const failed = (await visitConsent(box, other, { code_challenge_method: 'plain' })).refused
  assert.deepEqual([failed.status, failed.headers.get('location')], [400, null], 'an error does not send the owner to an unknown address')
  publish([other.redirect_uri])
  assert.equal((await visitConsent(box, other)).refused?.status, 400)
})

test('each listed app signs in with every callback freebubbles knows, and an app on this computer with any port', { timeout: 30000 }, async t => {
  const box = await start(t)
  const names = { 'antigravity.google': 'Antigravity', 'www.cursor.com': 'cursor.com', 'grok.com': 'Grok', 'console.x.ai': 'Grok' }
  for (const { client_id, client_name, redirect_uris } of documents.slice(4)) {
    box.restart()
    for (const listed of redirect_uris.filter(uri => uri !== 'https://vscode.dev/redirect')) {
      const redirect_uri = listed.replace(/^(http:\/\/(?:[\w.]+|\[::1\]))\//, '$1:58421/')
      const client = { client_id, redirect_uri }
      const { host } = new URL(redirect_uri)
      const { html, submit } = await visitConsent(box, client)
      assert.ok(html.includes(`<h1>Connect ${names[host] ?? `${client_name} on this computer`} to `) && html.includes(`<b>${host}</b>`), html)
      const { exchange } = await submit({ code: await box.code(), access: 'ask' })
      assert.equal((await box.token({ ...exchange, redirect_uri: redirect_uri + 'x' })).status, 400)
      const { access_token, refresh_token } = await signIn(box, client)
      const { client: app } = await connect(t, box.resource, access_token)
      assert.ok((await app.listTools()).tools.length)
      const renewed = await (await refresh(box, client, refresh_token)).json()
      assert.equal(await opens(box, renewed.access_token), true)
      const { refused } = await visitConsent(box, client, { redirect_uri: redirect_uri + 'x' })
      assert.deepEqual([refused?.status, refused?.headers.get('location')], [400, null], redirect_uri)
    }
  }
  await askApproval(box, { client_id: documents[6].client_id, redirect_uri: 'https://vscode.dev/redirect' })

  const redirect_uri = 'https://antigravity.google.com/oauth/callback'
  const remote = await (await box.register([redirect_uri], { client_name: 'Google Antigravity Remote' })).json()
  const { access_token } = await signIn(box, { client_id: remote.client_id, redirect_uri })
  assert.equal(await opens(box, access_token), true)
  for (const uri of ['https://antigravity.google/oauth/callback', 'https://antigravity.google.com/oauth-callback', 'https://www.cursor.com/other/mcp/oauth/callback',
    'https://cursor.com/agents/mcp/oauth/callback', 'https://grok.com/connectors-oauth-exchange-code', 'https://vscode.dev/redirect']) {
    await askApproval(box, { client_id: (await (await box.register([uri])).json()).client_id, redirect_uri: uri })
  }
})

test('the owner picks read, ask or send for each connection', { timeout: 30000 }, async t => {
  const box = await start(t)
  const draft = { to: 'picnic', text: 'hi' }
  const outcome = async access => {
    const { access_token, scope } = await signIn(box, claude, access)
    const { client, call } = await connect(t, box.resource, access_token)
    const { tools } = await client.listTools()
    assert.ok(tools.every(tool => tool._meta.securitySchemes))
    const { state, error } = (await call('send_message', draft)).result
    return { scope, status: (await call('get_status')).result.access, sees: tools.some(tool => tool.name === 'send_message'), result: state ?? error.code }
  }
  assert.deepEqual(await outcome('read'), { scope: 'messages:read', status: 'read', sees: false, result: 'insufficient_scope' })
  assert.deepEqual(await outcome('ask'), { scope: everything, status: 'ask', sees: true, result: 'needs_approval' })
  assert.deepEqual(await outcome('send'), { scope: everything, status: 'send', sees: true, result: 'simulated' })
  const { html, submit } = await visitConsent(box, claude, { scope: 'messages:read' })
  assert.doesNotMatch(html, /value="send"/)
  assert.equal((await submit({ code: await box.code(), access: 'send' })).status, 400)
})

test('a pairing code expires, works once, stops after a thousand wrong tries and cannot allow more than its limit', { timeout: 30000 }, async t => {
  const box = await start(t)
  const { page, html, submit } = await visitConsent(box, claude)
  assert.equal(page.status, 200)
  assert.match(html, /claude\.ai/)
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/)
  assert.equal((await submit({ access: 'ask' })).status, 403)
  const limited = await box.code('ask')
  assert.match((await submit({ code: limited, access: 'send' })).text, /allows &#34;ask&#34; at most/)
  assert.equal((await submit({ code: limited, access: 'ask' }, 'https://other.invalid')).status, 403)
  assert.equal((await submit({ code: limited, access: 'ask' }, 'null')).status, 403)
  assert.equal((await submit({ code: limited.toLowerCase().replace('-', ' '), access: 'ask' })).status, 303)

  const second = await visitConsent(box, claude)
  assert.equal((await second.submit({ code: limited, access: 'ask' })).status, 403)
  const guessed = await box.code()
  for (let i = 0; i < 1000; i++) assert.equal((await second.submit({ code: 'AAAA-AAAA', access: 'ask' }, box.origin, `198.51.100.${i % 20}`)).status, 403)
  assert.equal((await second.submit({ code: guessed, access: 'ask' })).status, 403)
  const replaced = await box.code()
  const latest = await box.code()
  assert.equal((await second.submit({ code: replaced, access: 'ask' })).status, 403)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(590000)
  const third = await visitConsent(box, claude)
  assert.equal((await third.submit({ code: latest, access: 'ask' })).status, 303)
  const stale = await box.code()
  t.mock.timers.tick(590000)
  const fourth = await visitConsent(box, claude)
  t.mock.timers.tick(20000)
  assert.equal((await fourth.submit({ code: stale, access: 'ask' })).status, 403)
})

test('a browser that connected before must still give a code for the next connection', async t => {
  const box = await start(t)
  const { submit, visit, params } = await visitConsent(box, claude)
  assert.equal((await submit({ code: await box.code(), access: 'send' })).status, 303)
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
  assert.deepEqual(listAccess(box.provider.db), [])
  const lost = await fetch(box.origin + '/consent/unknown')
  assert.equal(lost.status, 410)
  assert.match(await lost.text(), /connect again/)
  const { refused } = await visitConsent(box, { ...chatgpt, client_id: 'forgotten' })
  assert.equal(refused.status, 400)
  assert.match(await refused.text(), /add it again/)
})

test('a sign-in code that is taken by another request, used again or expired is refused as invalid_grant', { timeout: 30000 }, async t => {
  const box = await start(t)
  const refused = async res => assert.deepEqual([res.status, await res.json()],
    [400, { error: 'invalid_grant', error_description: 'grant request is invalid' }])
  const approve = async () => {
    const { submit } = await visitConsent(box, claude)
    return (await submit({ code: await box.code(), access: 'ask' })).exchange
  }
  const { db } = box.provider
  const prepare = db.prepare.bind(db)
  const raced = await approve()
  t.mock.method(db, 'prepare', sql => {
    const statement = prepare(sql)
    if (!sql.startsWith('SELECT payload')) return statement
    return { get(...values) {
      const row = statement.get(...values)
      if (values[1] === 'AuthorizationCode') {
        db.prepare.mock.restore()
        prepare("UPDATE oauth_records SET payload=json_set(payload,'$.consumed',1) WHERE model='AuthorizationCode'").run()
      }
      return row
    } }
  })
  await refused(await box.token(raced))
  assert.equal(db.prepare.mock, undefined, 'the code was used between its lookup and its use')

  const exchange = await approve()
  assert.equal((await box.token(exchange)).status, 200)
  await refused(await box.token(exchange))

  const late = await approve()
  clock(t)(61)
  await refused(await box.token(late))
})

test('sign-in requires PKCE, the exact address and a known callback', { timeout: 30000 }, async t => {
  const box = await start(t)
  for (const overrides of [{ redirect_uri: 'https://other.invalid/' }, { resource: 'https://other.invalid/mcp' },
    { code_challenge_method: 'plain' }, { code_challenge: '' }, { response_type: 'token' }]) {
    const { refused } = await visitConsent(box, claude, overrides)
    assert.ok(refused, JSON.stringify(overrides))
    assert.ok(refused.status === 400 || /[?#&]error=/.test(refused.headers.get('location')), JSON.stringify(overrides))
  }
  assert.equal((await visitConsent(box, claude, { scope: 'openid' })).page.status, 403)
  for (const change of [{ code_verifier: 'x'.repeat(43) }, { resource: 'https://other.invalid/mcp' }, { redirect_uri: chatgpt.redirect_uri },
    { client_id: chatgpt.client_id }]) {
    const { submit } = await visitConsent(box, claude)
    const { exchange } = await submit({ code: await box.code(), access: 'ask' })
    assert.equal((await box.token({ ...exchange, ...change })).status, 400, JSON.stringify(change))
  }
  const { exchange, access_token } = await signIn(box, claude)
  assert.equal(await opens(box, access_token), true)
  assert.equal((await box.token(exchange)).status, 400)
  assert.equal(await opens(box, access_token), false)
})

test('registration accepts HTTPS addresses and this computer, and gives no access by itself', { timeout: 30000 }, async t => {
  const box = await start(t)
  for (const uri of ['https://other.invalid/', 'https://claude.ai/other', 'https://claude.ai.other.invalid/api/mcp/auth_callback']) {
    const res = await box.register([uri])
    assert.equal(res.status, 201, uri)
    await askApproval(box, { client_id: (await res.json()).client_id, redirect_uri: uri })
  }
  assert.deepEqual(listAccess(box.provider.db), [])
  for (const uris of [['http://example.invalid:3000/callback'], ['http://localhost.other.invalid/callback'], ['http://localhost:99999/callback'],
    ['cursor://callback'], ['javascript:alert(1)'], ['https://localhost/callback'], ['https://127.0.0.1/callback'], ['https://user@hub.example.com/callback'],
    ['https://hub.example.com/callback#part'], [`https://hub.example.com/${'a'.repeat(500)}`], [], 'https://claude.ai/api/mcp/auth_callback']) {
    assert.equal((await box.register(uris)).status, 400, String(uris))
  }
  box.restart()
  assert.equal((await box.register([claude.redirect_uri], { grant_types: ['client_credentials'] })).status, 400)
  const secret = await (await box.register([claude.redirect_uri], { token_endpoint_auth_method: 'client_secret_post' })).json()
  assert.ok(secret.client_secret && !secret.registration_access_token)
  const named = await (await box.register(['http://localhost:1/callback'], { client_name: '<img src=x>' })).json()
  const { html } = await visitConsent(box, { client_id: named.client_id, redirect_uri: 'http://localhost:1/callback' })
  assert.match(html, /&#60;img src=x&#62; on this computer/)
  const statuses = []
  for (let i = 0; i < 20; i++) statuses.push((await box.register(['cursor://callback'])).status)
  assert.deepEqual([statuses[0], statuses.at(-1)], [400, 429])
})

test('an app that registers itself signs in only with a code the owner made for its exact address', { timeout: 30000 }, async t => {
  const box = await start(t)
  const callback = 'https://hub.example.com/oauth/callback?team=1'
  const register = async more => (await box.register(['cursor://callback', 'http://127.0.0.1/callback', callback, 'https://hub.example.com/second'], {
    client_name: 'Claude <b>', token_endpoint_auth_method: 'client_secret_post',
    grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'], ...more })).json()
  const given = await register()
  assert.deepEqual(given.redirect_uris, ['http://127.0.0.1/callback', callback, 'https://hub.example.com/second'])
  assert.deepEqual(given.grant_types, ['authorization_code', 'refresh_token'])
  const client = { client_id: given.client_id, redirect_uri: callback }
  const secret = { client_secret: given.client_secret }
  const { html, submit, approve } = await askApproval(box, client)
  assert.match(html, /<h1>Connect hub\.example\.com to .*It calls itself “Claude &#60;b&#62;”/s)
  const code = await approve()

  const twin = await askApproval(box, { client_id: (await register()).client_id, redirect_uri: callback })
  assert.equal((await twin.submit({ code, access: 'ask' })).status, 403, 'another app with the same address')
  const second = await askApproval(box, { ...client, redirect_uri: 'https://hub.example.com/second' })
  assert.equal((await second.submit({ code, access: 'ask' })).status, 403, 'another address of the same app')
  assert.equal((await (await visitConsent(box, claude)).submit({ code, access: 'ask' })).status, 403, 'an app that freebubbles knows')
  assert.deepEqual(listAccess(box.provider.db), [])

  const { exchange } = await submit({ code, access: 'read' })
  assert.equal((await box.token(exchange)).status, 401, 'without the secret')
  const { exchange: again } = await (await visitConsent(box, client)).submit({ code: await (await askApproval(box, client)).approve(), access: 'read' })
  const first = await (await box.token({ ...again, ...secret })).json()
  assert.equal(first.scope, 'messages:read')
  const next = await (await box.token({ client_id: client.client_id, ...secret, grant_type: 'refresh_token', refresh_token: first.refresh_token })).json()
  const { client: app } = await connect(t, box.resource, next.access_token)
  assert.ok((await app.listTools()).tools.length)
  assert.equal((await (await visitConsent(box, client)).submit({ code, access: 'read' })).status, 403, 'a used code')

  const wrong = (await visitConsent(box, client, { code_challenge_method: 'plain' })).refused
  assert.deepEqual([wrong.status, wrong.headers.get('location')], [400, null])
  const canceled = await (await visitConsent(box, client)).submit({ cancel: '1' })
  assert.deepEqual([canceled.status, /no access/.test(canceled.text)], [200, true])
  assert.ok(listAccess(box.provider.db).every(item => item.name.startsWith('hub-example-com')))
})

test('an app with a metadata address freebubbles does not know signs in after the owner approves it, and nothing is fetched', { timeout: 30000 }, async t => {
  const box = await start(t)
  const known = globalThis.fetch
  globalThis.fetch = (url, init) => {
    assert.ok(new URL(url).hostname === '127.0.0.1' || publicDns.test(url), `unexpected request to ${url}`)
    return known(url, init)
  }
  const client_id = 'https://apps.example.com/client.json'
  const blocked = async (redirect_uri, overrides) => {
    const { refused } = await visitConsent(box, { client_id, redirect_uri }, overrides)
    const text = await refused.text()
    assert.equal(refused.status, 403)
    assert.ok(text.includes(`<b>${client_id}</b>`) && text.includes(`<b class="address">${redirect_uri}</b>`), text)
    return text.match(/freebubbles --mode demo remote approve (\d{6})</)[1]
  }
  const connectWith = async (redirect_uri, id, heading) => {
    const { code } = await approveSignIn(box.provider.db, id)
    const { html, submit } = await visitConsent(box, { client_id, redirect_uri })
    assert.ok(html.includes(`<h1>Connect ${heading} to `), html)
    const { exchange } = await submit({ code, access: 'ask' })
    const { refresh_token } = await (await box.token(exchange)).json()
    const { access_token } = await (await refresh(box, { client_id }, refresh_token)).json()
    const { client } = await connect(t, box.resource, access_token)
    assert.ok((await client.listTools()).tools.length)
  }
  const web = 'https://apps.example.com/callback'
  const id = await blocked(web)
  assert.equal(await blocked(web), id)
  await connectWith(web, id, 'apps.example.com')
  await askApproval(box, { client_id, redirect_uri: web })
  assert.notEqual(await blocked('https://apps.example.com/other'), id)

  await connectWith('http://127.0.0.1:50001/callback', await blocked('http://127.0.0.1:50000/callback'), 'apps.example.com on this computer')
  await signIn(box, { client_id, redirect_uri: 'http://127.0.0.1:50002/callback' })
  await askApproval(box, { client_id, redirect_uri: web })
  await blocked('http://127.0.0.1:50000/other')
  for (const overrides of [{ client_id: 'https://apps.example.com/' }, { client_id: 'https://127.0.0.1/client.json' }, { redirect_uri: 'http://apps.example.com/callback' }]) {
    assert.equal((await visitConsent(box, { client_id, redirect_uri: web }, overrides)).refused.status, 400, JSON.stringify(overrides))
  }
})

test('approving another address of a listed app keeps its own addresses working, also after a restart', { timeout: 30000 }, async t => {
  const box = await start(t)
  const { client_id } = documents[6]
  const web = { client_id, redirect_uri: 'https://vscode.dev/redirect' }
  const local = { client_id, redirect_uri: 'http://127.0.0.1:33418/' }
  const worksEverywhere = async () => {
    const { submit, approve } = await askApproval(box, web)
    const { exchange } = await submit({ code: await approve(), access: 'ask' })
    const { refresh_token } = await (await box.token(exchange)).json()
    for (const [client, token] of [[web, refresh_token], [local, (await signIn(box, local)).refresh_token]]) {
      const { access_token } = await (await refresh(box, client, token)).json()
      const { client: app } = await connect(t, box.resource, access_token)
      assert.ok((await app.listTools()).tools.length)
    }
  }
  await worksEverywhere()
  box.restart()
  await signIn(box, local)
  for (const { name } of listAccess(box.provider.db)) await change(box.provider.db, 'remove', name)
  box.restart()
  await worksEverywhere()
})

test('an app the owner approved by its address uses its own metadata once freebubbles lists it', { timeout: 30000 }, async t => {
  const box = await start(t)
  const { db } = box.provider
  const id = await requestSignIn(db, { origin: box.origin, client: documents[6].client_id, callback: 'https://vscode.dev/other', name: 'vscode.dev', unlisted: true })
  await approveSignIn(db, id)
  await signIn(box, { client_id: documents[6].client_id, redirect_uri: 'http://127.0.0.1:33418/' })
})

test('a request without a scope can get what the owner allows', async t => {
  const box = await start(t)
  const { params } = await visitConsent(box, claude)
  params.delete('scope')
  const page = await fetch(`${box.meta.authorization_endpoint}?${params}`, { redirect: 'manual' })
  assert.match(page.headers.get('location'), /^\/consent\//)
  const cookie = page.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
  assert.match(await (await fetch(new URL(page.headers.get('location'), box.origin), { headers: { Cookie: cookie } })).text(), /value="send"/)
})

test('connections survive a restart, rotate refresh tokens and end on replay, revocation or 90 idle days', { timeout: 30000 }, async t => {
  const box = await start(t)
  const first = await signIn(box, chatgpt)
  const [grant] = listAccess(box.provider.db)
  assert.deepEqual([grant.name, grant.type, grant.access, grant.state, grant.origin], ['chatgpt', 'app', 'ask', 'on', box.origin])
  assert.ok(!JSON.stringify(grant).includes(first.refresh_token))
  box.restart()
  assert.equal(await opens(box, first.access_token), true)
  const second = await (await refresh(box, chatgpt, first.refresh_token)).json()
  assert.ok(second.refresh_token && second.refresh_token !== first.refresh_token)
  const { client, call } = await connect(t, box.resource, second.access_token, 'auto')
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28')
  assert.equal((await call('read_chat', { chat: 'picnic' })).result.messages.length, 2)
  assert.equal((await refresh(box, claude, second.refresh_token)).status, 400)
  const pass = clock(t)
  pass(61)
  assert.equal(await opens(box, second.access_token), true)
  const waiting = call('wait_for_messages', { timeout: 2 })
  await sleep(300)
  const replayed = await refresh(box, chatgpt, first.refresh_token)
  assert.equal((await replayed.json()).error, 'invalid_grant')
  assert.equal((await refresh(box, chatgpt, second.refresh_token)).status, 400)
  assert.equal(await opens(box, second.access_token), false)
  assert.equal((await waiting).result.error.code, 'access_ended')
  assert.deepEqual(listAccess(box.provider.db), [])

  const third = await signIn(box, chatgpt)
  const other = await signIn(box, claude)
  await change(box.provider.db, 'remove', 'ChatGPT')
  assert.equal(await opens(box, third.access_token), false)
  assert.equal((await refresh(box, chatgpt, third.refresh_token)).status, 400)
  assert.equal(await opens(box, other.access_token), true)
  const ended = await fetch(box.meta.revocation_endpoint, { method: 'POST', body: new URLSearchParams({
    client_id: claude.client_id, token: other.refresh_token, token_type_hint: 'refresh_token' }) })
  assert.equal(ended.status, 200)
  assert.equal((await refresh(box, claude, other.refresh_token)).status, 400)
  assert.deepEqual(listAccess(box.provider.db), [])

  const { refresh_token } = await signIn(box, claude)
  pass(idleLife - 60)
  const later = await (await refresh(box, claude, refresh_token)).json()
  assert.ok(later.refresh_token)
  pass(idleLife - 60)
  assert.equal(listAccess(box.provider.db).length, 1)
  pass(120)
  assert.equal((await refresh(box, claude, later.refresh_token)).status, 400)
  assert.deepEqual(listAccess(box.provider.db), [])
  await createKey(box.provider.db, { access: 'read' })
  const { remaining } = box.provider.db.prepare("SELECT count(*) remaining FROM oauth_records WHERE model IN ('Grant', 'RefreshToken')").get()
  assert.equal(remaining, 0)
})

test('an API key works as a bearer token or X-API-Key on the remote address only', { timeout: 30000 }, async t => {
  const box = await start(t)
  const { db } = box.provider
  const { key } = await createKey(db, { access: 'ask' })
  assert.ok(!JSON.stringify([listAccess(db), db.prepare('SELECT * FROM remote_access').all()]).includes(key))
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
  const second = await createKey(db, { access: 'read' })
  assert.deepEqual(listAccess(db).map(item => item.name), ['key', 'key-2'])
  await change(db, 'remove', 'key')
  assert.deepEqual([await opens(box, key), await opens(box, second.key)], [false, true])
})

test('the remote address answers JSON, only for its own Host, and limits refused calls', { timeout: 30000 }, async t => {
  const box = await start(t)
  const { key } = await createKey(box.provider.db, { access: 'read' })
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

  const renewed = await (await refresh(box, claude, refresh_token)).json()
  clock(t)(61)
  assert.equal((await post({}, { method: 'ping' }, renewed.access_token)).status, 200)
  assert.equal((await (await refresh(box, claude, refresh_token)).json()).error, 'invalid_grant')
  assert.equal((await post({}, { method: 'ping' })).status, 401)
})

test('a refresh whose answer was lost works again, until the new tokens are used', { timeout: 30000 }, async t => {
  const box = await start(t)
  const first = await signIn(box, claude)
  assert.equal((await refresh(box, claude, first.refresh_token)).status, 200)
  box.restart()
  const retried = await (await refresh(box, claude, first.refresh_token)).json()
  assert.ok(retried.refresh_token, JSON.stringify(retried))
  const [one, two] = await Promise.all([1, 2].map(async () => (await refresh(box, claude, retried.refresh_token)).json()))
  assert.ok(one.refresh_token && two.refresh_token)
  assert.equal(await opens(box, one.access_token), true)
  const late = await (await refresh(box, claude, retried.refresh_token)).json()
  assert.ok(late.refresh_token, 'an app that refreshes twice at once keeps its connection')
  const pass = clock(t)
  pass(61)
  assert.equal(await opens(box, late.access_token), true)
  assert.equal((await (await refresh(box, claude, retried.refresh_token)).json()).error, 'invalid_grant')
  assert.equal(await opens(box, late.access_token), false)

  const again = await signIn(box, claude)
  const [lost, kept] = [await (await refresh(box, claude, again.refresh_token)).json(), await (await refresh(box, claude, again.refresh_token)).json()]
  pass(3600)
  assert.equal((await refresh(box, claude, lost.refresh_token)).status, 200)
  assert.equal((await refresh(box, claude, kept.refresh_token)).status, 200)
  assert.equal((await refresh(box, claude, lost.refresh_token)).status, 200)
})

test('a refresh works while the pages that describe Claude and ChatGPT cannot be reached', { timeout: 30000 }, async t => {
  const box = await start(t)
  const [first, other] = [await signIn(box, claude), await signIn(box, chatgpt)]
  const online = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (new URL(url).hostname === '127.0.0.1') return online(url, init)
    if (String(url) === chatgpt.client_id) return new Response('busy', { status: 503 })
    throw new TypeError('fetch failed')
  }
  box.restart()
  assert.equal((await refresh(box, claude, first.refresh_token)).status, 200)
  assert.equal((await refresh(box, chatgpt, other.refresh_token)).status, 200)
})

test('a wrong clock does not end a connection, even while a new app or key is added', { timeout: 30000 }, async t => {
  const box = await start(t)
  const { db } = box.provider
  const real = Date.now()
  const online = globalThis.fetch
  let certificates
  globalThis.fetch = async (url, init) => {
    if (!publicDns.test(url)) return online(url, init)
    if (Math.abs(Date.now() - real) < 86400000) return Response.json({}, { headers: { date: new Date(real).toUTCString() } })
    throw new TypeError('fetch failed', { cause: { code: certificates ? 'CERT_HAS_EXPIRED' : 'ENOTFOUND' } })
  }
  let { refresh_token } = await signIn(box, claude)
  t.mock.timers.enable({ apis: ['Date'], now: real })
  for (certificates of [true, false]) for (const days of [400, -2500]) {
    t.mock.timers.setTime(real + days * 86400000)
    await signIn(box, chatgpt)
    await createKey(db, { access: 'read' })
    assert.equal((await (await refresh(box, claude, refresh_token)).json()).error, 'server_error', `${days} days`)
    t.mock.timers.setTime(real + 60000)
    const renewed = await (await refresh(box, claude, refresh_token)).json()
    assert.ok(renewed.refresh_token, `${days} days`)
    assert.equal(await opens(box, renewed.access_token), true, `${days} days`)
    refresh_token = renewed.refresh_token
  }
  assert.ok(findConnection(db, 'claude'))
})

test('pressing Connect twice connects once', { timeout: 30000 }, async t => {
  const box = await start(t)
  const { page, visit } = await visitConsent(box, claude)
  const answer = { code: await box.code(), access: 'ask' }
  await visit(page.url, answer)
  const second = await visit(page.url, answer)
  assert.equal(second.status, 303)
  const back = new URL((await visit(second.headers.get('location'))).headers.get('location'))
  assert.ok(back.searchParams.get('code'))
  assert.deepEqual(listAccess(box.provider.db).map(item => item.name), ['claude'])
})

test('a refresh waits for a long import, and other calls go on meanwhile', { timeout: 60000 }, async t => {
  const box = await start(t)
  const { access_token, refresh_token } = await signIn(box, claude)
  const importer = openDatabase('demo')
  t.after(() => importer.close())
  importer.exec('BEGIN IMMEDIATE')
  const began = performance.now()
  const refreshed = refresh(box, claude, refresh_token)
  await sleep(200)
  assert.equal(await opens(box, access_token), true)
  const answered = performance.now() - began
  assert.ok(answered < 2000, `another call took ${Math.round(answered)} ms`)
  await sleep(7000)
  importer.exec('COMMIT')
  const res = await refreshed
  assert.equal(res.status, 200)
  assert.equal(await opens(box, (await res.json()).access_token), true)
})

test('pause, resume, remove and expiry work the same for an app and a key', { timeout: 60000 }, async t => {
  const box = await start(t)
  const { db } = box.provider
  const app = await signIn(box, claude, 'send')
  const { key } = await createKey(db, { name: 'laptop', access: 'send', life: 3600 })
  await assert.rejects(createKey(db, { name: 'Laptop', access: 'ask' }), { code: 'name_taken' })
  await assert.rejects(createKey(db, { name: 'claude', access: 'ask' }), { code: 'name_taken' })
  assert.throws(() => findConnection(db, 'nobody'), { code: 'unknown_name' })
  for (const [name, token] of [['claude', app.access_token], ['laptop', key]]) {
    const { client, call } = await connect(t, box.resource, token)
    assert.equal((await call('get_status')).result.access, 'send')
    assert.ok(listAccess(db).find(item => item.name === name).last_used)
    const waiting = call('wait_for_messages', { timeout: 2 })
    await sleep(300)
    assert.equal((await change(db, 'pause', name.toUpperCase())).state, 'paused')
    assert.match((await waiting).result.error.message, new RegExp(`remote resume ${name}`))
    assert.equal((await call('read_chat', { chat: 'picnic' })).result.error.code, 'paused')
    assert.equal((await call('send_message', { to: 'picnic', text: `paused ${name}` })).result.error.code, 'paused')
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'send_message'))
    assert.equal((await change(db, 'resume', name)).state, 'on')
    assert.equal((await call('read_chat', { chat: 'picnic' })).result.error, undefined)
  }
  assert.equal(db.prepare("SELECT count(*) sent FROM messages WHERE text LIKE 'paused %'").get().sent, 0)
  await change(db, 'pause', 'claude')
  const renewed = await (await refresh(box, claude, app.refresh_token)).json()
  assert.ok(renewed.access_token)
  await change(db, 'resume', 'claude')
  const { call } = await connect(t, box.resource, renewed.access_token)
  const waiting = call('wait_for_messages', { timeout: 2 })
  await sleep(300)
  await change(db, 'remove', 'claude')
  assert.equal((await waiting).result.error.code, 'access_ended')
  assert.equal(await opens(box, renewed.access_token), false)
  assert.equal((await refresh(box, claude, renewed.refresh_token)).status, 400)

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3600 * 1000 })
  assert.equal(await opens(box, key), false)
  assert.deepEqual(listAccess(db).map(item => [item.name, item.state]), [['laptop', 'expired']])
  await assert.rejects(change(db, 'resume', 'laptop'), { code: 'expired' })
  const again = await createKey(db, { name: 'laptop', access: 'read' })
  assert.deepEqual([await opens(box, key), await opens(box, again.key)], [false, true])
})

test('limits go on working when the clock jumps back', { timeout: 30000 }, async t => {
  const box = await start(t)
  const status = async () => (await fetch(box.resource, { headers: { 'CF-Connecting-IP': '198.51.100.1' } })).status
  for (let i = 0; i < 121; i++) await status()
  assert.equal(await status(), 429)
  const { now } = performance
  t.after(() => { performance.now = now })
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 86400000 })
  performance.now = () => now.call(performance) + 61000
  assert.equal(await status(), 401)
})
