import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { cli, connect, isolate, owner, service } from './support.js'

test('MCP discovery, local permissions and exact one-use approval in a different terminal', async t => {
  const home = isolate(t)
  const { resource, port } = await service(t)
  assert.equal((await fetch(resource)).status, 401)
  assert.equal((await fetch(resource, { headers: { Authorization: 'Bearer missing' } })).status, 401)
  assert.equal((await fetch(resource, { headers: { Origin: 'https://other.invalid' } })).status, 403)
  const demo = (...args) => cli('--mode', 'demo', ...args)
  const file = join(home, 'client.json')
  const config = demo('client-config', '--output', file, '--port', String(port))
  assert.equal(config.url, resource)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const clientFile = JSON.parse(readFileSync(file)).mcpServers.freebubbles
  const token = clientFile.headers.Authorization.split(' ')[1]
  assert.ok(!JSON.stringify(config).includes(token))
  const reader = await connect(t, resource, token, 'legacy', async (url, init) => {
    const response = await fetch(url, init)
    if (init.body && response.status === 200) assert.match(response.headers.get('content-type'), /^text\/event-stream\b/)
    return response
  })
  assert.equal((await reader.call('get_status')).structuredContent.writable, false)
  assert.ok((await reader.client.listTools()).tools.every(tool => tool.annotations.readOnlyHint))
  assert.equal((await reader.call('propose_reply')).structuredContent.error.code, 'insufficient_scope')
  const writer = readFileSync(join(home, 'demo', 'write.token'), 'utf8')
  const { client, call } = await connect(t, resource, writer)
  assert.equal((await call('get_status')).structuredContent.writable, true)
  const tools = (await client.listTools()).tools
  const names = tools.map(tool => tool.name)
  assert.equal(new Set(names).size, 13)
  for (const tool of tools) {
    assert.match(tool.name, /^[a-z]+_[a-z]+$/)
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.equal(tool.annotations.readOnlyHint, !tool.name.startsWith('propose_'))
    assert.equal(tool.annotations.openWorldHint, false)
    assert.equal(tool.annotations.destructiveHint, false)
    assert.ok(tool.description)
  }
  assert.equal((await call('approve')).structuredContent.error.code, 'unknown_tool')
  assert.equal((await call('get_history', { chat: 'no' })).structuredContent.error.code, 'unknown_chat')
  assert.equal((await call('list_chats', { limit: 101 })).structuredContent.error.code, 'invalid_input')
  assert.equal((await call('list_chats', { path: '/etc' })).structuredContent.error.code, 'invalid_input')
  const args = { request_id: 'reply-101', chat: 'picnic', target: 'm1', text: 'Pears!\u001b[2J' }
  const proposed = await call('propose_reply', args)
  assert.equal(proposed.structuredContent.state, 'pending')
  assert.equal((await call('list_changes', { after: 2 })).structuredContent.messages.length, 0)
  const conflict = await call('propose_reply', { ...args, text: 'Other' })
  assert.equal(conflict.structuredContent.error.code, 'request_conflict')
  assert.equal(demo('approve', args.request_id).error.code, 'owner_required')
  owner('approve', args.request_id, 'wrong')
  const review = owner('approve', args.request_id)
  assert.match(review, /Pears!\\u001b/)
  assert.match(review, /"sam"/)
  assert.equal(demo('approve', args.request_id).error.code, 'not_pending')
  assert.equal((await call('propose_reply', args)).structuredContent.state, 'simulated')
  const changes = (await call('list_changes', { after: 2 })).structuredContent.messages
  assert.equal(changes.length, 1)
  assert.equal(changes[0].reply_to, 'm1')
  assert.equal(changes[0].text, args.text)
  const id = 'cancel-1'
  await call('propose_message', { request_id: id, chat: 'picnic', text: 'no' })
  owner('deny', id)
  assert.equal((await call('get_request', { request_id: id })).structuredContent.state, 'denied')
  assert.equal(demo('status').messages, 3)
  const expires = await call('propose_message', { request_id: 'expires1', chat: 'picnic', text: 'late' })
  t.mock.timers.enable({ apis: ['Date'], now: expires.structuredContent.expires })
  assert.equal((await call('get_request', { request_id: 'expires1' })).structuredContent.state, 'expired')
})

test('group, send, tapback and staged file simulation stay in the demo database', t => {
  const home = isolate(t)
  const demo = (...args) => cli('--mode', 'demo', ...args)
  function approve(...args) {
    const { id } = demo(...args)
    assert.ok(id)
    owner('approve', id)
    return demo('request', '--request-id', id).result
  }
  const { chat } = approve('group', '--title', 'Test', '--member', 'b', '--member', 'a')
  const { message } = approve('send', '--chat', chat, '--text', 'hi')
  approve('tapback', '--chat', chat, '--target', message, '--reaction', 'love')
  const file = join(home, 'sample.txt')
  writeFileSync(file, 'hello')
  const { digest } = demo('stage', file)
  writeFileSync(file, 'changed')
  approve('file', '--chat', chat, '--name', 'sample.txt', '--digest', digest)
  const [upload, reaction, sent] = demo('history', '--chat', chat).messages
  assert.deepEqual(upload.files[0], { digest, name: 'sample.txt', size: 5 })
  assert.equal(reaction.reaction, 'love')
  assert.equal(sent.id, message)
  assert.equal(cli('status').messages, 0)
})
