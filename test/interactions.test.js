import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { openProvider } from '../src/provider.js'
import { cli, connect, liveFixture, owner, service } from './support.js'

const me = 'mailto:me@example.invalid'
const friend = 'mailto:friend@example.invalid'
const neighbor = 'tel:+15550100001'
const at = n => new Date(Date.UTC(2026, 0, 2, 0, 0, n)).toISOString()
const text = (text, idx = 0) => ({ type: 'text', idx, text })
const frame = (event, id, n, data = {}) => ({ event, id, sender: friend, members: [friend], time: at(n), ...data })
const message = (id, n, body, data = {}) => frame('message', id, n, { service: 'imessage', parts: [text(body)], ...data })
const detail = (id, chat = friend) => cli('message', '--chat', chat, '--target', id)
const requests = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(s => JSON.parse(s))
const pushes = () => requests().filter(r => r.method === 'push')
const journal = () => JSON.parse(readFileSync(process.env.FAKE_JOURNAL, 'utf8'))

async function session(t, frames) {
  const home = liveFixture(t)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  process.env.FAKE_JOURNAL = join(home, 'journal.json')
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(frames))
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  let serial = 0
  const send = async (kind, params) => {
    const item = provider.propose(kind, { ...params, request_id: `interaction-${++serial}` })
    return provider.decide(item, true)
  }
  return { home, provider, send }
}

const reactionsOf = id => detail(id).reactions.map(({ sender, reaction, part }) => ({ sender, reaction, part }))

test('tapbacks push react frames, record the echo and can be removed', async t => {
  const { provider, send } = await session(t, [message('dinner', 1, 'Dinner at 7?'), message('pears', 2, 'Bring pears')])
  const love = await send('tapback', { chat: friend, target: 'dinner', reaction: 'love' })
  assert.equal(love.state, 'accepted')
  assert.equal(love.result.confirmed, true)
  assert.deepEqual(pushes().at(-1), {
    method: 'push', kind: 'react', participants: [friend], sender: me, target: 'dinner', part: 0,
    reaction: 'heart', enable: true, text: 'Dinner at 7?'
  })
  assert.deepEqual(reactionsOf('dinner'), [{ sender: 'me', reaction: 'love', part: 0 }])
  const row = detail(love.result.message)
  assert.equal(row.reaction, 'love')
  assert.equal(row.reply_to, 'dinner')

  await send('tapback', { chat: friend, target: 'dinner', reaction: 'love', remove: true })
  assert.deepEqual(pushes().at(-1), {
    method: 'push', kind: 'react', participants: [friend], sender: me, target: 'dinner', part: 0,
    reaction: 'heart', enable: false, text: 'Dinner at 7?'
  })
  assert.deepEqual(reactionsOf('dinner'), [])

  await send('tapback', { chat: friend, target: 'pears', reaction: 'emoji', emoji: '🍐', part: 0 })
  assert.deepEqual(pushes().at(-1), {
    method: 'push', kind: 'react', participants: [friend], sender: me, target: 'pears', part: 0,
    reaction: 'emoji', emoji: '🍐', enable: true, text: 'Bring pears'
  })
  assert.deepEqual(reactionsOf('pears'), [{ sender: 'me', reaction: '🍐', part: 0 }])
  await send('tapback', { chat: friend, target: 'pears', reaction: 'emoji', emoji: '🍐', remove: true })
  assert.deepEqual(reactionsOf('pears'), [])

  const code = (kind, params) => {
    try {
      provider.propose(kind, { ...params, request_id: 'invalid-tapback' })
    } catch (error) {
      return error.code
    }
  }
  assert.equal(code('tapback', { chat: friend, target: 'dinner', reaction: 'love', emoji: '🍐' }), 'invalid_input')
  assert.equal(code('tapback', { chat: friend, target: 'dinner', reaction: 'emoji' }), 'invalid_input')
  assert.equal(code('tapback', { chat: friend, target: 'missing', reaction: 'love' }), 'unknown_message')
  assert.equal(code('tapback', { chat: friend, target: love.result.message, reaction: 'love' }), 'unknown_message')
  assert.equal(code('tapback', { chat: 'nobody', target: 'dinner', reaction: 'love' }), 'unknown_chat')
  assert.equal(pushes().length, 4)
})

test('replies pass reply_to and reply_part to the push and round-trip through get_message', async t => {
  const { provider, send } = await session(t, [
    message('dinner', 1, 'Dinner at 7?'),
    message('pears', 2, 'Bring pears'),
    message('answer', 3, 'Sure', { reply_to: 'dinner', reply_part: '0:0:12' }),
    message('captioned', 4, '', { parts: [{ type: 'attachment', idx: 0, name: 'a.png', mime: 'image/png', uti: 'public.png',
      size: 1, source: { inline: 'eA==' } }, text('Caption', 1), text(' and more', 2)] })
  ])
  assert.equal(detail('answer').reply_to, 'dinner')
  assert.equal(detail('answer').reply_part, '0:0:12')

  const reply = await send('send', { chat: friend, text: 'Yes', reply_to: 'dinner' })
  assert.deepEqual(pushes().at(-1), {
    method: 'push', kind: 'message', participants: [friend], sender: me, parts: [text('Yes')],
    reply_to: 'dinner', reply_part: '0:0:12'
  })
  const sent = detail(reply.result.message)
  assert.equal(sent.reply_to, 'dinner')
  assert.equal(sent.reply_part, '0:0:12')
  assert.equal(sent.sender, 'me')

  const explicit = await send('reply', { chat: friend, target: 'pears', text: 'Two', reply_part: '0:0:3' })
  assert.deepEqual(pushes().at(-1), {
    method: 'push', kind: 'message', participants: [friend], sender: me, parts: [text('Two')],
    reply_to: 'pears', reply_part: '0:0:3'
  })
  assert.equal(detail(explicit.result.message).reply_part, '0:0:3')

  await send('send', { chat: friend, text: 'Nice', reply_to: 'captioned' })
  assert.equal(pushes().at(-1).reply_part, '1:0:7')

  await send('send', { chat: friend, text: 'Plain' })
  assert.equal('reply_to' in pushes().at(-1), false)
  assert.equal('reply_part' in pushes().at(-1), false)

  const code = (kind, params) => {
    try {
      provider.propose(kind, { ...params, request_id: 'invalid-reply' })
    } catch (error) {
      return error.code
    }
  }
  assert.equal(code('send', { chat: friend, text: 'Orphan', reply_part: '0:0:3' }), 'invalid_input')
  assert.equal(code('send', { chat: friend, text: 'Lost', reply_to: 'missing' }), 'unknown_message')
  assert.equal(code('reply', { chat: friend, target: reply.result.message, text: 'Self reply' }), undefined)
})

test('read receipts and typing push without confirmation; inbound receipts, reactions and typing round-trip', async t => {
  const { provider, send } = await session(t, [
    message('a', 1, 'First'),
    message('b', 2, 'Second'),
    message('mine', 3, 'Mine', { sender: 'me' }),
    message('c', 4, 'Third'),
    frame('delivered', 'mine', 5),
    frame('read', 'mine', 6),
    frame('react', 'heart', 7, { target: 'mine', part: 0, reaction: 'heart', enable: true }),
    message('answer', 8, 'Reply', { reply_to: 'mine', reply_part: '0:0:4' }),
    frame('typing', 'typing-on', 9, { typing: true }),
    frame('typing', 'typing-off', 10, { typing: false }),
    message('solo', 11, 'Only mine', { sender: 'me', members: [neighbor] }),
    message('group', 12, 'Group', { members: [friend, neighbor], isGroup: true, conversation: 'TEAM' })
  ])
  const mine = detail('mine')
  assert.equal(mine.delivered, at(5))
  assert.equal(mine.read, at(6))
  assert.deepEqual(mine.reactions.map(r => [r.sender, r.reaction]), [[friend, 'love']])
  assert.equal(detail('answer').reply_part, '0:0:4')
  assert.equal(detail('c').read, null)

  const read = await send('read', { chat: friend })
  assert.deepEqual(read.result, { chat: friend, target: 'answer', sent: true, marked: 5 })
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'read', participants: [friend], sender: me, target: 'answer' })
  for (const id of ['first', 'a', 'b', 'c', 'answer']) assert.notEqual(detail(id).read, null, id)
  assert.equal(detail('mine').read, at(6))
  const again = await send('read', { chat: friend, target: 'a' })
  assert.equal(again.result.marked, 0)
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'read', participants: [friend], sender: me, target: 'a' })

  await send('typing', { chat: friend })
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'typing', participants: [friend], sender: me, typing: true })
  const stopped = await send('typing', { chat: friend, stop: true })
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'typing', participants: [friend], sender: me, typing: false })
  assert.deepEqual(stopped.result, { chat: friend, typing: false, sent: true })

  assert.deepEqual(cli('events').events, [])
  assert.deepEqual(cli('events', '--kind', 'typing').events.map(e => [e.id, e.data.typing]), [['typing-on', true], ['typing-off', false]])
  const page = cli('events', '--kind', 'typing', '--limit', '1')
  assert.deepEqual(cli('events', '--kind', 'typing', '--after', String(page.cursor)).events.map(e => e.id), ['typing-off'])
  assert.equal(cli('events', '--kind', '').error.code, 'invalid_input')

  const code = (kind, params) => {
    try {
      provider.propose(kind, { ...params, request_id: 'invalid-live' })
    } catch (error) {
      return error.code
    }
  }
  assert.equal(code('read', { chat: neighbor }), 'unknown_message')
  assert.equal(code('read', { chat: friend, target: 'missing' }), 'unknown_message')
  for (const kind of ['read', 'typing']) assert.equal(code(kind, { chat: 'group:team' }), 'unsupported_action')
  assert.equal(code('tapback', { chat: 'group:team', target: 'group', reaction: 'love' }), 'unsupported_action')
  assert.equal(code('file', { chat: friend }), 'unsupported_action')
  assert.equal(pushes().length, 4)
  assert.deepEqual(journal().pending, [])
  const acked = requests().filter(r => r.method === 'ack').map(r => r.event)
  assert.deepEqual(acked, Object.values(journal().delivered))
})

test('read follows message time, not the order rows were stored', async t => {
  const { send } = await session(t, [message('newest', 30, 'Newest'), message('older', 10, 'Older, stored later')])
  const read = await send('read', { chat: friend, target: 'older' })
  assert.equal(read.result.marked, 2)
  assert.equal(detail('newest').read, null)
  const latest = await send('read', { chat: friend })
  assert.equal(latest.result.target, 'newest')
  assert.equal(latest.result.marked, 1)
})

test('new tools queue owner proposals through the CLI, and send --reply-to reaches the engine after owner approval', async t => {
  await session(t, [message('dinner', 1, 'Dinner at 7?')])
  const pending = cli('tapback', '--chat', friend, '--target', 'dinner', '--reaction', 'emoji', '--emoji', '🍐', '--remove', '--part', '0')
  assert.equal(pending.state, 'pending')
  assert.deepEqual([pending.action.kind, pending.action.reaction, pending.action.emoji, pending.action.remove, pending.action.part],
    ['tapback', 'emoji', '🍐', true, 0])
  assert.equal(cli('read', '--chat', friend).action.target, 'dinner')
  assert.equal(cli('typing', '--chat', friend, '--stop').action.stop, true)
  const reply = cli('send', '--chat', friend, '--text', 'Yes', '--reply-to', 'dinner', '--reply-part', '0:0:3')
  assert.deepEqual([reply.action.reply_to, reply.action.reply_part], ['dinner', '0:0:3'])
  assert.equal(cli('approve', pending.id).error.code, 'owner_required')
  assert.equal(pushes().length, 0)
  for (const [code, ...args] of [
    ['invalid_input', 'tapback', '--chat', friend, '--target', 'dinner', '--reaction', 'emoji'],
    ['invalid_input', 'tapback', '--chat', friend, '--target', 'dinner', '--reaction', 'love', '--emoji', '🍐'],
    ['invalid_input', 'tapback', '--chat', friend, '--target', 'dinner', '--reaction', 'emoji', '--emoji', 'pear'],
    ['invalid_input', 'tapback', '--chat', friend, '--target', 'dinner', '--reaction', 'love', '--part=-1'],
    ['invalid_input', 'send', '--chat', friend, '--text', 'x', '--reply-part', '0:0:3'],
    ['invalid_input', 'send', '--chat', friend, '--text', 'x', '--reply-to', 'dinner', '--reply-part', 'one'],
    ['invalid_input', 'typing', '--chat', friend, '--remove']
  ]) assert.equal(cli(...args).error?.code, code, args.join(' '))

  const review = spawnSync('python3', ['test/terminal.py', 'send', 'reply-e2e', 'reply-e2e',
    '--chat', friend, '--text', 'Approved', '--reply-to', 'dinner'], { timeout: 15000, encoding: 'utf8' })
  assert.equal(review.status, 0, review.stdout + review.stderr)
  assert.match(review.stdout, /"reply_to": "dinner"/)
  assert.deepEqual(pushes().at(-1), {
    method: 'push', kind: 'message', participants: [friend], sender: me, parts: [text('Approved')],
    reply_to: 'dinner', reply_part: '0:0:12'
  })
  assert.equal(cli('request', '--request-id', 'reply-e2e').state, 'accepted')
})

test('demo mode simulates replies and tapbacks, but not read receipts or typing', async t => {
  const { home } = await session(t, [])
  const demo = (...args) => cli('--mode', 'demo', ...args)
  assert.equal(demo('read', '--chat', 'picnic').error.code, 'unsupported_action')
  assert.equal(demo('typing', '--chat', 'picnic').error.code, 'unsupported_action')
  assert.equal(demo('tapback', '--chat', 'picnic', '--target', 'm1', '--reaction', 'emoji').error.code, 'invalid_input')
  const { resource } = await service(t)
  const { call } = await connect(t, resource, readFileSync(join(home, 'demo', 'write.token'), 'utf8'))
  const names = (await (await connect(t, resource, readFileSync(join(home, 'demo', 'write.token'), 'utf8'))).client.listTools()).tools.map(tool => tool.name)
  assert.ok(!names.includes('propose_read') && !names.includes('propose_typing'))
  const tapback = await call('propose_tapback', { request_id: 'demo-tapback', chat: 'picnic', target: 'm1', reaction: 'emoji', emoji: '🍐', part: 1, remove: true })
  assert.equal(tapback.structuredContent.state, 'pending')
  assert.equal((await call('propose_message', { request_id: 'demo-reply', chat: 'picnic', text: 'Pears', reply_to: 'm1' })).structuredContent.state, 'pending')
  owner('approve', 'demo-tapback')
  owner('approve', 'demo-reply')
  const history = demo('history', '--chat', 'picnic').messages
  assert.equal(history.find(m => m.reply_to === 'm1' && m.reaction).reaction, '-🍐')
  assert.equal(history.find(m => m.reply_to === 'm1' && !m.reaction && m.sender === 'me').text, 'Pears')
  assert.equal(demo('reply', '--chat', 'picnic', '--target', 'm1', '--text', 'Part', '--reply-part', '0').state, 'pending')
  assert.equal(demo('send', '--chat', 'picnic', '--text', 'Part', '--reply-part', '0').error.code, 'invalid_input')
  const { db } = openProvider('demo')
  assert.equal(JSON.parse(db.prepare("SELECT content FROM messages WHERE reaction='-🍐'").get().content).part, 1)
  db.close()
})
