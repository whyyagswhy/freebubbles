import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { saveAccess } from '../src/access.js'
import { openProvider } from '../src/provider.js'
import { cli, connect, isolate, owner, service, stored } from './support.js'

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
    if (init.body && response.status === 200) assert.match(response.headers.get('content-type'), /^application\/json\b/)
    return response
  })
  assert.equal((await reader.call('get_status')).result.access, 'read')
  assert.ok((await reader.client.listTools()).tools.every(tool => tool.annotations.readOnlyHint))
  assert.equal((await reader.call('send_message')).result.error.code, 'insufficient_scope')
  const writer = readFileSync(join(home, 'demo', 'write.token'), 'utf8')
  const { client, call } = await connect(t, resource, writer)
  assert.equal((await call('get_status')).result.access, 'ask')
  saveAccess('demo', 'read')
  assert.equal((await call('get_status')).result.access, 'read')
  assert.equal((await call('send_message', { to: 'picnic', text: 'No' })).result.error.code, 'insufficient_scope')
  saveAccess('demo', 'ask')
  const tools = (await client.listTools()).tools
  const names = tools.map(tool => tool.name)
  assert.equal(new Set(names).size, 13)
  const changes = ['send_message', 'react', 'mark_read', 'set_typing']
  for (const tool of tools) {
    assert.match(tool.name, /^[a-z]+(_[a-z]+)*$/)
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.equal(tool.annotations.readOnlyHint, !changes.includes(tool.name))
    assert.equal(tool.annotations.openWorldHint, changes.includes(tool.name))
    assert.equal(tool.annotations.destructiveHint, ['send_message', 'react', 'mark_read'].includes(tool.name))
    assert.ok(tool.title && tool.description)
    for (const [name, field] of Object.entries(tool.inputSchema.properties)) assert.ok(field.description, `${tool.name}.${name}`)
  }
  assert.equal((await call('approve')).result.error.code, 'unknown_tool')
  assert.equal((await call('read_chat', { chat: 'no' })).result.error.code, 'not_found')
  assert.equal((await call('list_chats', { limit: 101 })).result.error.code, 'invalid_input')
  assert.equal((await call('list_chats', { path: '/etc' })).result.error.code, 'invalid_input')
  const args = { request_id: 'reply-101', to: 'picnic', reply_to: 'm1', text: 'Pears!\u001b[2J' }
  const messages = async () => (await call('read_chat', { chat: 'picnic' })).result.messages
  const proposed = await call('send_message', args)
  assert.equal(proposed.result.state, 'needs_approval')
  assert.equal((await messages()).length, 2)
  const conflict = await call('send_message', { ...args, text: 'Other' })
  assert.equal(conflict.result.error.code, 'request_conflict')
  assert.equal(demo('approve', args.request_id).error.code, 'owner_required')
  owner('approve', args.request_id, 'wrong')
  const review = owner('approve', args.request_id)
  assert.match(review, /Send "Pears!\\u001b\[2J" to .*\(Sam Rivera, .*\), as a reply to ".+"\? \[y\/N\]/)
  assert.equal(demo('approve', args.request_id).error.code, 'not_pending')
  assert.equal((await call('send_message', args)).result.state, 'simulated')
  const added = (await messages()).slice(2)
  assert.equal(added.length, 1)
  assert.equal(added[0].reply_to, 'm1')
  assert.equal(added[0].text, args.text)
  assert.deepEqual((await call('wait_for_messages', { after: 2, timeout: 0 })).result.messages, [])
  const id = 'cancel-1'
  await call('send_message', { request_id: id, to: 'picnic', text: 'no' })
  owner('deny', id)
  assert.equal((await call('get_request', { request_id: id })).result.state, 'denied')
  assert.equal(demo('status').messages, 3)
  const late = await call('send_message', { request_id: 'expires1', to: 'picnic', text: 'late' })
  assert.equal(late.result.state, 'needs_approval')
  const provider = openProvider('demo')
  t.after(() => provider.db.close())
  const { expires } = provider.proposal('expires1')
  assert.equal(Date.parse(late.result.expires), Math.floor(expires / 1000) * 1000)
  t.mock.timers.enable({ apis: ['Date'], now: expires })
  assert.equal((await call('get_request', { request_id: 'expires1' })).result.state, 'expired')
})

test('group, send, react and staged file simulation stay in the demo database', t => {
  const home = isolate(t)
  const demo = (...args) => cli('--mode', 'demo', ...args)
  function approve(...args) {
    const { request_id } = demo(...args)
    assert.ok(request_id)
    owner('approve', request_id)
    const result = demo('request', request_id)
    assert.equal(result.state, 'simulated')
    return result
  }
  const { chat, message } = approve('send', 'b@example.invalid,a@example.invalid', 'hi', '--title', 'Test')
  const group = demo('chats', 'Test').chats[0]
  assert.deepEqual([group.chat, group.name, group.members], [chat, 'Test', ['a@example.invalid', 'b@example.invalid']])
  approve('react', message, 'love')
  const file = join(home, 'sample.txt')
  writeFileSync(file, 'hello')
  const { request_id } = demo('send', chat, '--file', file)
  writeFileSync(file, 'changed')
  owner('approve', request_id)
  const [sent, reaction, upload] = demo('read', chat).messages
  assert.deepEqual(upload.files, [{ part: 0, name: 'sample.txt', size: 5 }])
  assert.deepEqual(stored(upload.id, 'demo').files[0],
    { digest: createHash('sha256').update('hello').digest('hex'), name: 'sample.txt', size: 5 })
  assert.deepEqual([reaction.reacted, reaction.to], ['love', message])
  assert.equal(sent.id, message)
  assert.equal(cli('status').messages, 0)
})
