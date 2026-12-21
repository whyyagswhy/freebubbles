import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { isolate, service, connect, owner, cli } from './support.js'

const callback = 'https://client.invalid/callback'
const chatgpt = {
  client_id: 'https://chatgpt.com/oauth/client.json',
  redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect'
}

async function grant(meta, resource, scope, wrongVerifier = false, registration = { client_id: 'freebubbles', redirect_uri: callback }) {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const params = new URLSearchParams({
    ...registration, response_type: 'code', scope, resource,
    code_challenge_method: 'S256', code_challenge: challenge, state: 'local-check'
  })
  const cookies = new Map()
  const visit = async (url, method = 'GET') => {
    assert.equal(new URL(url).origin, meta.issuer)
    const headers = { Cookie: [...cookies.values()].join('; ') }
    if (method === 'POST') headers.Origin = meta.issuer
    const res = await fetch(url, { method, headers, redirect: 'manual' })
    for (const line of res.headers.getSetCookie()) {
      cookies.set(line.split('=')[0], line.split(';')[0])
    }
    return res
  }
  const auth = await visit(`${meta.authorization_endpoint}?${params}`)
  assert.equal(auth.status, 303)
  const consent = new URL(auth.headers.get('location'), meta.issuer)
  assert.match(consent.pathname, /^\/consent\//)
  const page = await visit(consent)
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /review\.mjs --mode demo/)
  const id = html.match(/<strong>([a-f0-9]{16})<\/strong>/)[1]
  assert.equal((await visit(consent, 'POST')).status, 403)
  assert.equal(cli('--mode', 'demo', 'setup', '--origin', meta.issuer).state, 'configured')
  assert.match(owner('review', id), /messages:read/)
  const approved = await visit(consent, 'POST')
  assert.equal(approved.status, 303)
  const resume = await visit(new URL(approved.headers.get('location'), meta.issuer))
  const redirect = new URL(resume.headers.get('location'), meta.issuer)
  assert.equal(redirect.origin + redirect.pathname, registration.redirect_uri)
  assert.equal(redirect.searchParams.get('iss'), meta.issuer)
  assert.equal(redirect.searchParams.get('state'), 'local-check')
  const code = redirect.searchParams.get('code')
  assert.ok(code)
  const exchange = () => fetch(meta.token_endpoint, {
    method: 'POST', body: new URLSearchParams({
      ...registration, grant_type: 'authorization_code',
      resource, code, code_verifier: wrongVerifier ? 'x'.repeat(43) : verifier
    })
  })
  const token = await exchange()
  if (wrongVerifier) return assert.equal(token.status, 400)
  assert.equal(token.status, 200)
  return token.json()
}

test('OAuth discovery, owner SSH review, PKCE, audience and distinct read/write grants', async t => {
  isolate(t)
  const { resource, origin } = await service(t, { callback })
  const denied = await fetch(resource)
  assert.equal(denied.status, 401)
  const metadataURL = denied.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1]
  const metadata = await (await fetch(metadataURL)).json()
  assert.equal(metadata.resource, resource)
  assert.deepEqual(metadata.authorization_servers, [origin])
  const meta = await (await fetch(origin + '/.well-known/oauth-authorization-server')).json()
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256'])
  assert.equal(meta.issuer, origin)
  assert.equal((await fetch(meta.authorization_endpoint + '?resource=other')).status, 400)
  await grant(meta, resource, 'messages:read', true)
  const token = await grant(meta, resource, 'messages:read')
  const reader = await connect(t, resource, token.access_token)
  assert.equal((await reader.call('list_chats')).structuredContent.chats.length, 1)
  const deniedWrite = await reader.call('propose_message')
  assert.equal(deniedWrite.structuredContent.error.code, 'insufficient_scope')
  assert.match(deniedWrite._meta['mcp/www_authenticate'][0], /messages:write/)
  const both = await grant(meta, resource, 'openid messages:read messages:write')
  const writer = await connect(t, resource, both.access_token)
  const tools = (await writer.client.listTools()).tools
  assert.deepEqual(tools.find(tool => tool.name === 'propose_reply')._meta.securitySchemes[0].scopes,
    ['messages:read', 'messages:write'])
  const result = await writer.call('propose_message', { chat: 'picnic', text: 'ok', request_id: 'auth-test' })
  assert.equal(result.structuredContent.state, 'pending')
})

async function startIssuer(t, port, ...options) {
  const child = fork('test/issuer.js', [String(port), ...options])
  const exit = once(child, 'exit')
  t.after(() => child.kill())
  await Promise.race([once(child, 'message'), exit.then(() => { throw new Error('Issuer failed to start.') })])
  return async () => {
    child.kill()
    await exit
  }
}

async function freePort() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  socket.close()
  return port
}

test('ChatGPT CIMD, restart, refresh rotation, replay rejection and owner revocation', { timeout: 30000 }, async t => {
  isolate(t)
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const resource = origin + '/mcp'
  const stop = await startIssuer(t, port)
  const meta = await (await fetch(origin + '/.well-known/oauth-authorization-server')).json()
  assert.equal(meta.client_id_metadata_document_supported, true)
  assert.equal(meta.authorization_response_iss_parameter_supported, true)
  assert.deepEqual(meta.token_endpoint_auth_methods_supported, ['none'])
  assert.ok(meta.grant_types_supported.includes('refresh_token'))
  assert.equal(meta.registration_endpoint, undefined)
  const keys = await (await fetch(meta.jwks_uri)).json()
  const bad = new URLSearchParams({ ...chatgpt, client_id: 'https://other.invalid/client.json',
    response_type: 'code', scope: 'messages:read', resource })
  assert.equal((await fetch(`${meta.authorization_endpoint}?${bad}`, { redirect: 'manual' })).status, 400)
  const issue = () => grant(meta, resource, 'openid messages:read', false, chatgpt)
  const refresh = refresh_token => fetch(meta.token_endpoint, {
    method: 'POST', body: new URLSearchParams({ client_id: chatgpt.client_id, resource,
      grant_type: 'refresh_token', refresh_token })
  })
  const grants = () => cli('--mode', 'demo', 'grants').grants
  const first = await issue()
  assert.ok(first.refresh_token)
  const [handle] = grants()
  assert.equal(handle.client, chatgpt.client_id)
  assert.deepEqual(handle.scopes, ['openid', 'messages:read'])
  assert.ok(!JSON.stringify(handle).includes(first.refresh_token))
  await stop()
  const stopAgain = await startIssuer(t, port)
  assert.deepEqual(await (await fetch(meta.jwks_uri)).json(), keys)
  const previous = await connect(t, resource, first.access_token)
  assert.equal((await previous.call('get_status')).structuredContent.writable, false)
  const result = await refresh(first.refresh_token)
  assert.equal(result.status, 200)
  const second = await result.json()
  assert.ok(second.refresh_token && second.refresh_token !== first.refresh_token)
  const current = await connect(t, resource, second.access_token, 'auto')
  assert.equal(current.client.getProtocolEra(), 'modern')
  assert.equal(current.client.getNegotiatedProtocolVersion(), '2026-07-28')
  const visible = (await current.client.listTools()).tools
  assert.ok(visible.every(tool => tool.annotations.readOnlyHint))
  assert.deepEqual(visible.find(tool => tool.name === 'get_history')._meta.securitySchemes[0].scopes, ['messages:read'])
  assert.equal((await current.call('get_history', { chat: 'picnic' })).structuredContent.messages.length, 2)
  assert.equal((await current.call('propose_message')).structuredContent.error.code, 'insufficient_scope')
  const old = await refresh(first.refresh_token)
  assert.equal(old.status, 400)
  assert.equal((await old.json()).error, 'invalid_grant')
  assert.equal((await refresh(second.refresh_token)).status, 400)
  assert.deepEqual(grants(), [])
  const third = await issue()
  const [active] = grants()
  assert.equal(cli('--mode', 'demo', 'revoke', active.id).error.code, 'owner_required')
  owner('revoke', active.id)
  assert.deepEqual(grants(), [])
  const access = () => fetch(resource, { headers: { Authorization: 'Bearer ' + third.access_token } })
  assert.equal((await access()).status, 401)
  await stopAgain()
  await startIssuer(t, port)
  assert.equal((await access()).status, 401)
  assert.equal((await refresh(third.refresh_token)).status, 400)
  const fourth = await issue()
  const revoked = await fetch(meta.revocation_endpoint, {
    method: 'POST', body: new URLSearchParams({ client_id: chatgpt.client_id,
      token: fourth.refresh_token, token_type_hint: 'refresh_token' })
  })
  assert.equal(revoked.status, 200)
  assert.equal((await refresh(fourth.refresh_token)).status, 400)
  assert.deepEqual(grants(), [])
})

test('JSON-only ChatGPT demo uses OAuth and no SSE for either client revision', { timeout: 30000 }, async t => {
  isolate(t)
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const resource = origin + '/mcp'
  await startIssuer(t, port, '--json-only')
  const denied = await fetch(resource)
  assert.equal(denied.status, 401)
  assert.match(denied.headers.get('www-authenticate'), /oauth-protected-resource/)
  const discovery = await (await fetch(origin + '/.well-known/oauth-protected-resource/mcp')).json()
  assert.deepEqual(discovery.scopes_supported, ['messages:read'])
  const meta = await (await fetch(origin + '/.well-known/oauth-authorization-server')).json()
  const { access_token } = await grant(meta, resource, 'openid messages:read', false, chatgpt)
  const headers = { Authorization: `Bearer ${access_token}` }
  const post = (body, type = 'application/json') => fetch(resource, {
    method: 'POST', headers: { ...headers, 'Content-Type': type }, body
  })
  assert.equal((await fetch(resource, { headers })).status, 405)
  assert.equal((await fetch(resource, { headers: { ...headers, Origin: 'https://other.invalid' } })).status, 403)
  assert.equal((await post('{}', 'text/plain')).status, 415)
  assert.equal((await post('{')).status, 400)
  assert.equal((await post(JSON.stringify({ data: 'x'.repeat(131072) }))).status, 413)
  const subscription = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen' }))
  assert.equal((await subscription.json()).error.code, -32601)
  for (const revision of ['2025-11-25', '2026-07-28']) {
    const seen = new Map()
    const capture = async (url, init) => {
      const response = await fetch(url, init)
      if (init.body) {
        const method = JSON.parse(init.body).method
        if (response.status !== 202) assert.match(response.headers.get('content-type'), /^application\/json\b/)
        seen.set(method, response.status)
      }
      return response
    }
    const modern = revision === '2026-07-28'
    const { client, call } = await connect(t, resource, access_token, modern ? { pin: revision } : 'legacy', capture)
    assert.equal(client.getNegotiatedProtocolVersion(), revision)
    const tools = (await client.listTools()).tools
    assert.equal(tools.length, 8)
    assert.ok(tools.every(tool => tool.annotations.readOnlyHint))
    assert.equal((await call('get_status')).structuredContent.writable, false)
    assert.equal((await call('get_history', { chat: 'picnic' })).structuredContent.messages.length, 2)
    const write = await call('propose_message', { request_id: 'practice-01', chat: 'picnic', text: 'No' })
    assert.equal(write.isError, true)
    assert.equal(write.structuredContent.error.code, 'insufficient_scope')
    assert.equal((await call('get_request', { request_id: 'practice-01' })).structuredContent.error.code, 'unknown_request')
    assert.equal((await call('list_chats', { limit: 101 })).structuredContent.error.code, 'invalid_input')
    assert.equal((await call('authorize')).structuredContent.error.code, 'unknown_tool')
    assert.equal(seen.get(modern ? 'server/discover' : 'initialize'), 200)
    assert.equal(seen.get('tools/list'), 200)
    assert.equal(seen.get('tools/call'), 200)
  }
})
