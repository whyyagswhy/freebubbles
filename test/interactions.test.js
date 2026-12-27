import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { openProvider } from '../src/provider.js'
import { cli, connect, liveFixture, owner, service, stored, storedEvents } from './support.js'

const me = 'mailto:me@example.invalid'
const friend = 'mailto:friend@example.invalid'
const neighbor = 'tel:+15550100001'
const at = n => new Date(Date.UTC(2026, 0, 2, 0, 0, n)).toISOString()
const text = (text, idx = 0) => ({ type: 'text', idx, text })
const frame = (event, id, n, data = {}) => ({ event, id, sender: friend, members: [friend], time: at(n), ...data })
const message = (id, n, body, data = {}) => frame('message', id, n, { service: 'imessage', parts: [text(body)], ...data })
const requests = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(s => JSON.parse(s))
const pushes = () => requests().filter(request => request.method === 'push').map(({ uuid, ...request }) => request)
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

const reactionsOf = id => stored(id).reactions.map(({ sender, reaction, part }) => ({ sender, reaction, part }))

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
  const row = stored(love.result.message)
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
  assert.equal(cli('message', 'answer').reply_to, 'dinner')
  assert.equal(stored('answer').reply_part, '0:0:12')

  const reply = await send('send', { chat: friend, text: 'Yes', reply_to: 'dinner' })
  assert.deepEqual(pushes().at(-1), {
    method: 'push', kind: 'message', participants: [friend], sender: me, parts: [text('Yes')],
    reply_to: 'dinner', reply_part: '0:0:12'
  })
  assert.equal(cli('message', reply.result.message).reply_to, 'dinner')
  const sent = stored(reply.result.message)
  assert.equal(sent.reply_to, 'dinner')
  assert.equal(sent.reply_part, '0:0:12')
  assert.equal(sent.sender, 'me')

  const explicit = await send('reply', { chat: friend, target: 'pears', text: 'Two', reply_part: '0:0:3' })
  assert.deepEqual(pushes().at(-1), {
    method: 'push', kind: 'message', participants: [friend], sender: me, parts: [text('Two')],
    reply_to: 'pears', reply_part: '0:0:3'
  })
  assert.equal(stored(explicit.result.message).reply_part, '0:0:3')

  await send('send', { chat: friend, text: 'Nice', reply_to: 'captioned' })
  assert.equal(pushes().at(-1).reply_part, '1:1:8')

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
  const mine = stored('mine')
  assert.equal(mine.delivered, at(5))
  assert.equal(mine.read, at(6))
  assert.deepEqual(mine.reactions.map(r => [r.sender, r.reaction]), [[friend, 'love']])
  const shown = cli('message', 'mine')
  assert.deepEqual([shown.delivered, shown.read], ['2026-01-02T00:00:05Z', '2026-01-02T00:00:06Z'])
  assert.deepEqual(shown.reactions, [{ from: 'friend@example.invalid', reaction: 'love' }])
  assert.equal(stored('answer').reply_part, '0:0:4')
  assert.equal(stored('c').read, null)

  const read = await send('read', { chat: friend })
  assert.deepEqual(read.result, { chat: friend, target: 'answer', sent: true, marked: 5 })
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'read', participants: [friend], sender: me, target: 'answer' })
  for (const id of ['first', 'a', 'b', 'c', 'answer']) assert.notEqual(stored(id).read, null, id)
  assert.equal(stored('mine').read, at(6))
  const again = await send('read', { chat: friend, target: 'a' })
  assert.equal(again.result.marked, 0)
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'read', participants: [friend], sender: me, target: 'a' })

  await send('typing', { chat: friend })
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'typing', participants: [friend], sender: me, typing: true })
  const stopped = await send('typing', { chat: friend, stop: true })
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'typing', participants: [friend], sender: me, typing: false })
  assert.deepEqual(stopped.result, { chat: friend, typing: false, sent: true })

  assert.deepEqual(storedEvents().map(e => [e.kind, e.id, e.data.typing]), [['typing', 'typing-on', true], ['typing', 'typing-off', false]])
  assert.ok(cli('read', friend).messages.every(m => !m.id.startsWith('typing')))

  const code = (kind, params) => {
    try {
      provider.propose(kind, { ...params, request_id: 'invalid-live' })
    } catch (error) {
      return error.code
    }
  }
  assert.equal(code('read', { chat: neighbor }), 'unknown_message')
  assert.equal(code('read', { chat: friend, target: 'missing' }), 'unknown_message')
  assert.equal(code('typing', { chat: 'group:team' }), 'unsupported_action')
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
  assert.equal(stored('newest').read, null)
  const latest = await send('read', { chat: friend })
  assert.equal(latest.result.target, 'newest')
  assert.equal(latest.result.marked, 1)
})

test('new tools queue owner proposals through the CLI, and send --reply-to reaches the engine after owner approval', async t => {
  const { provider } = await session(t, [message('dinner', 1, 'Dinner at 7?')])
  const actionOf = item => provider.proposal(item.request_id).action
  const pending = cli('react', 'dinner', '🍐', '--remove')
  assert.equal(pending.state, 'needs_approval')
  const { kind, chat, target, reaction, emoji, remove } = actionOf(pending)
  assert.deepEqual([kind, chat, target, reaction, emoji, remove], ['tapback', friend, 'dinner', 'emoji', '🍐', true])
  assert.equal(actionOf(cli('mark-read', friend)).target, 'dinner')
  assert.equal(actionOf(cli('typing', friend, '--stop')).stop, true)
  const reply = cli('send', friend, 'Yes', '--reply-to', 'dinner')
  assert.equal(actionOf(reply).reply_to, 'dinner')
  assert.equal(cli('approve', pending.request_id).error.code, 'owner_required')
  for (const keycap of ['1\uFE0F\u20E3', '1\u20E3', '#\uFE0F\u20E3', '❤', '👍🏽', '👩‍👩‍👧', '🇨🇦']) assert.equal(actionOf(cli('react', 'dinner', keycap)).emoji, keycap)
  assert.equal(pushes().length, 0)
  for (const [code, ...args] of [
    ['invalid_input', 'react', 'dinner'],
    ['invalid_input', 'react', 'dinner', 'emoji'],
    ['usage', 'react', 'dinner', 'love', '🍐'],
    ['invalid_input', 'react', 'dinner', 'pear'],
    ['invalid_input', 'react', 'dinner', '1'],
    ['invalid_input', 'react', 'dinner', '你好'],
    ['invalid_input', 'react', 'dinner', '🍐🍐'],
    ['invalid_input', 'react', 'dinner', '12\uFE0F\u20E3'],
    ['invalid_input', 'react', 'dinner', 'love', '--part=-1'],
    ['invalid_input', 'send', friend, 'x', '--reply-part', '0:0:3'],
    ['invalid_input', 'send', friend, 'x', '--reply-to', 'dinner', '--reply-part', 'one'],
    ['usage', 'typing', friend, '--remove']
  ]) assert.equal(cli(...args).error?.code, code, args.join(' '))

  const review = spawnSync('python3', ['test/terminal.py', 'send', 'reply-e2e', 'y',
    friend, 'Approved', '--reply-to', 'dinner'], { timeout: 15000, encoding: 'utf8' })
  assert.equal(review.status, 0, review.stdout + review.stderr)
  assert.match(review.stdout, /Send "Approved" to \S+@\S+, as a reply to ".+"\? \[y\/N\]/)
  assert.deepEqual(pushes().at(-1), {
    method: 'push', kind: 'message', participants: [friend], sender: me, parts: [text('Approved')],
    reply_to: 'dinner', reply_part: '0:0:12'
  })
  assert.equal(cli('request', 'reply-e2e').state, 'sent')
})

test('demo mode simulates replies, reactions, read receipts and typing without storing the last two', async t => {
  const { home } = await session(t, [])
  const demo = (...args) => cli('--mode', 'demo', ...args)
  const { messages } = demo('status')
  for (const command of ['mark-read', 'typing']) {
    const { state, request_id } = demo(command, 'picnic')
    assert.equal(state, 'needs_approval')
    owner('approve', request_id)
    assert.equal(demo('request', request_id).state, 'simulated')
  }
  assert.equal(demo('status').messages, messages)
  assert.equal(demo('react', 'm1', 'emoji').error.code, 'invalid_input')
  const { resource } = await service(t)
  const { call } = await connect(t, resource, readFileSync(join(home, 'demo', 'write.token'), 'utf8'))
  const names = (await (await connect(t, resource, readFileSync(join(home, 'demo', 'write.token'), 'utf8'))).client.listTools()).tools.map(tool => tool.name)
  assert.ok(names.includes('mark_read') && names.includes('set_typing'))
  const tapback = await call('react', { request_id: 'demo-tapback', message: 'm1', reaction: '🍐', remove: true })
  assert.equal(tapback.result.state, 'needs_approval')
  assert.equal((await call('send_message', { request_id: 'demo-reply', to: 'picnic', text: 'Pears', reply_to: 'm1' })).result.state, 'needs_approval')
  owner('approve', 'demo-tapback')
  owner('approve', 'demo-reply')
  const history = demo('read', 'picnic').messages
  assert.equal(history.find(m => m.to === 'm1').unreacted, '🍐')
  assert.equal(history.find(m => m.reply_to === 'm1' && m.from === 'me').text, 'Pears')
  const provider = openProvider('demo')
  t.after(() => provider.db.close())
  const part = provider.propose('tapback', { request_id: 'demo-part', chat: 'picnic', target: 'm1', reaction: 'love', part: 1 })
  provider.decide(part, true)
  assert.equal(JSON.parse(provider.db.prepare("SELECT content FROM messages WHERE reaction='love'").get().content).part, 1)
  assert.equal(provider.propose('reply', { request_id: 'demo-reply-part', chat: 'picnic', target: 'm1', text: 'Part', reply_part: '0' }).state, 'pending')
  assert.throws(() => provider.propose('send', { request_id: 'demo-no-reply', chat: 'picnic', text: 'Part', reply_part: '0' }), { code: 'invalid_input' })
})

test('reactions and typing reach an iMessage group, and marking it read stays on the devices of the owner', async t => {
  const guid = '0a1b2c3d-0000-4000-8000-000000000001'
  const chat = `group:${guid}`
  const { send } = await session(t, [
    message('plan', 1, 'Lunch?', { members: [friend, neighbor], isGroup: true, conversation: guid, title: 'Team' })
  ])
  const group = { participants: [friend, neighbor].toSorted(), sender: me, group_name: 'Team', group_id: guid }
  const love = await send('tapback', { chat, target: 'plan', reaction: 'love' })
  assert.deepEqual([love.state, love.result.chat], ['accepted', chat])
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'react', target: 'plan', part: 0, enable: true, text: 'Lunch?',
    reaction: 'heart', ...group })
  assert.deepEqual(reactionsOf('plan'), [{ sender: 'me', reaction: 'love', part: 0 }])
  await send('tapback', { chat, target: 'plan', reaction: 'love', remove: true })
  assert.deepEqual(reactionsOf('plan'), [])
  await send('typing', { chat })
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'typing', typing: true, ...group })
  const read = await send('read', { chat })
  assert.deepEqual(read.result, { chat, target: 'plan', sent: true, marked: 1 })
  assert.deepEqual(pushes().at(-1), { method: 'push', kind: 'read', participants: [me], sender: me, target: 'plan' })
})
