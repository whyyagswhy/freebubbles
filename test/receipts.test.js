import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { saveAccess } from '../src/access.js'
import { append } from '../src/data.js'
import { OpenBubbles } from '../src/provider.js'
import { cli, connect, liveFixture, service } from './support.js'

const me = 'mailto:me@example.invalid'
const friend = 'mailto:friend@example.invalid'
const other = 'mailto:other@example.invalid'
const neighbor = 'tel:+15550100001'
const at = n => new Date(Date.UTC(2026, 0, 2, 0, 0, n)).toISOString()
const seconds = n => at(n).replace('.000', '')
// The engine names no chat for a receipt, only who reported it.
const receipt = (event, id, n, sender = friend, data = {}) => ({ event, id, sender, members: [sender], isGroup: false, own: me, time: at(n), ...data })
const sent = (id, n, data = {}) => ({ event: 'message', id, sender: 'me', members: [friend], own: me, time: at(n), service: 'imessage',
  parts: [{ type: 'text', idx: 0, text: `text of ${id}` }], ...data })
const facts = ({ delivered, read }) => ({ ...(delivered && { delivered }), ...(read && { read }) })
const pushes = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(({ method }) => method === 'push')

// Each start of the fake engine reports these events, in this order.
function reports(...events) {
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(events))
  assert.equal(cli('status').connected, true)
}

function box(t, { phone } = {}) {
  const home = liveFixture(t)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  if (phone) process.env.FAKE_PHONE = phone
  writeFileSync(process.env.FAKE_EVENTS, '[]')
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  saveAccess('openbubbles', 'send')
  return home
}

function inStore(use) {
  const provider = new OpenBubbles()
  try {
    return use(provider)
  } finally {
    provider.db.close()
  }
}

function terminal(...args) {
  const child = spawnSync('python3', ['test/drive.py', '[]', 'bin/freebubbles', ...args], { encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stdout + child.stderr)
  return child.stdout.replaceAll('\r', '')
}

test('one lookup by request ID says when a message was delivered and read, and every view agrees', { timeout: 60000 }, async t => {
  const home = box(t)
  const { request_id, message, ...first } = cli('send', friend, 'Hello')
  assert.deepEqual([first.state, facts(first)], ['sent', {}])
  reports(receipt('delivered', message, 5))
  assert.deepEqual(facts(cli('request', request_id)), { delivered: seconds(5) })
  reports(receipt('delivered', message, 5), receipt('read', message, 6))
  const known = { delivered: seconds(5), read: seconds(6) }
  const again = cli('send', friend, 'Hello', '--request-id', request_id)
  assert.deepEqual([again.state, again.message, facts(again)], ['sent', message, known])
  const status = cli('request', request_id)
  assert.deepEqual([status.state, status.next, facts(status)], ['sent', undefined, known])
  assert.deepEqual(facts(cli('message', message)), known)
  assert.deepEqual(facts(cli('read', friend).messages.at(-1)), known)
  assert.deepEqual(facts(cli('search', 'Hello').messages[0]), known)
  assert.deepEqual(facts(cli('chats').chats[0].last), known)
  assert.equal(pushes().length, 1)

  for (const args of [['message', message], ['read', friend], ['search', 'Hello'], ['chats']]) {
    assert.ok(terminal(...args).includes(`Hello [delivered ${seconds(5)}] [read ${seconds(6)}]`), args[0])
  }
  assert.match(terminal('request', request_id), new RegExp(`\ndelivered: ${seconds(5)}\nread: ${seconds(6)}\n`))

  const { resource } = await service(t, { mode: 'live' })
  const { call } = await connect(t, resource, readFileSync(join(home, 'openbubbles/read.token'), 'utf8'))
  const { result, content } = await call('get_request', { request_id })
  assert.deepEqual(result, { state: 'sent', request_id, chat: friend, message, ...known })
  assert.doesNotMatch(content[0].text, /Hello/)
})

test('a receipt counts in any order, before its message, twice and after a restart, and keeps its first time', { timeout: 60000 }, t => {
  box(t)
  reports(receipt('read', 'early', 6), receipt('delivered', 'early', 5), receipt('delivered', 'waiting', 7))
  assert.equal(cli('message', 'early').error.code, 'unknown_message')
  reports(sent('early', 1), receipt('delivered', 'early', 9), receipt('read', 'early', 2), receipt('read', 'only read', 8), sent('only read', 3), sent('nothing', 4))
  assert.deepEqual(facts(cli('message', 'early')), { delivered: seconds(5), read: seconds(6) })
  assert.deepEqual(facts(cli('message', 'only read')), { read: seconds(8) })
  assert.deepEqual(facts(cli('message', 'nothing')), {})
})

test('a report for an unconfirmed send shows that it arrived, and a late confirmation keeps it', { timeout: 60000 }, t => {
  box(t)
  process.env.FAKE_FAILURE = 'send_failed'
  const { error: { request_id } } = cli('send', friend, 'Hello')
  delete process.env.FAKE_FAILURE
  const [{ uuid }] = pushes()
  const before = cli('request', request_id)
  assert.deepEqual([before.state, facts(before)], ['unconfirmed', {}])
  reports(receipt('delivered', uuid, 5, other), receipt('delivered', uuid, 6, me))
  assert.deepEqual(cli('request', request_id), before)
  reports(receipt('delivered', uuid, 7))
  const arrived = cli('request', request_id)
  assert.deepEqual([arrived.state, facts(arrived)], ['unconfirmed', { delivered: seconds(7) }])
  assert.match(arrived.next, /arrived.*Do not send it again/)
  assert.equal(cli('send', friend, 'Hello').request_id, request_id)
  reports({ event: 'send_confirm', id: uuid, uuid, ok: true })
  const settled = cli('request', request_id)
  assert.deepEqual([settled.state, settled.next, facts(settled)], ['sent', undefined, { delivered: seconds(7) }])
  assert.deepEqual(facts(cli('message', uuid)), { delivered: seconds(7) })
  assert.equal(pushes().length, 1)
})

test('only the address that got the message counts, never an own device, a stranger or a contact with the same name', { timeout: 60000 }, t => {
  box(t)
  inStore(({ db }) => {
    const put = db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)')
    for (const address of [friend, other, neighbor, me]) put.run(address, 'Ann Lee')
  })
  reports(sent('mine', 1), ...[me, 'me', other, neighbor].flatMap((who, i) => [receipt('delivered', 'mine', 10 + i, who), receipt('read', 'mine', 20 + i, who)]),
    receipt('message_read_on_device', 'mine', 30, 'me'), receipt('message_read_on_device', 'mine', 31))
  assert.deepEqual(facts(cli('message', 'mine')), {})
  reports(receipt('delivered', 'mine', 40, friend, { verification_failed: true }))
  assert.deepEqual(facts(cli('message', 'mine')), {})
  reports(receipt('delivered', 'mine', 41, 'mailto:Friend@Example.invalid'), receipt('read', 'mine', 42))
  assert.deepEqual(facts(cli('message', 'mine')), { delivered: seconds(41), read: seconds(42) })
  reports(receipt('mark_unread', 'mine', 50, 'me'), receipt('mark_unread', 'mine', 51, me))
  assert.deepEqual(facts(cli('message', 'mine')), { delivered: seconds(41), read: seconds(42) })
})

test('groups, SMS, notes to self, tapbacks and unknown services show no receipt', { timeout: 60000 }, t => {
  box(t, { phone: 'tel:+15550100009' })
  const both = id => [friend, neighbor, me, 'mailto:Me@example.invalid'].flatMap(who => [receipt('delivered', id, 10, who), receipt('read', id, 11, who)])
  const chats = {
    group: { members: [friend, neighbor], isGroup: true, conversation: '0A1B2C3D-0000-4000-8000-000000000001' },
    named: { members: [friend], isGroup: true, conversation: '0A1B2C3D-0000-4000-8000-000000000002', title: 'Two of us' },
    sms: { members: [neighbor], service: 'sms', sms: { is_phone: false, using_number: 'tel:+15550100009' } },
    self: { members: [me] }
  }
  reports(sent('direct', 1), ...both('direct'), ...Object.entries(chats).flatMap(([id, data]) => [sent(id, 1, data), ...both(id)]),
    { event: 'react', id: 'heart', sender: 'me', members: [friend], own: me, time: at(2), target: 'direct', part: 0, reaction: 'heart', enable: true }, ...both('heart'))
  assert.deepEqual(facts(cli('message', 'direct')), { delivered: seconds(10), read: seconds(11) })
  inStore(({ db }) => append(db, { chats: [], messages: [{ id: 'rcs', chat: friend, sender: 'me', time: at(3), text: 'x', service: 'rcs' },
    { id: 'unnamed', chat: friend, sender: 'me', time: at(3), text: 'x' }] }))
  reports(...both('rcs'), ...both('unnamed'))
  for (const id of [...Object.keys(chats), 'heart', 'rcs', 'unnamed']) {
    const { chat, ...shown } = cli('message', id)
    assert.deepEqual(facts(shown), {}, id)
    assert.deepEqual(facts(cli('read', chat, '--limit', '100').messages.find(m => m.id === id)), {}, id)
  }
})

test('a receipt survives the copy from iCloud and the live copy, whichever comes first', { timeout: 60000 }, t => {
  box(t)
  const imported = id => inStore(({ db }) => append(db, { chats: [], messages: [{ id, chat: friend, sender: 'me', time: at(1), text: `text of ${id}`, service: 'imessage' }] }))
  reports(receipt('read', 'imported first', 6))
  imported('imported first')
  assert.deepEqual(facts(cli('message', 'imported first')), { read: seconds(6) })
  reports(sent('imported first', 1), receipt('delivered', 'imported first', 5))
  assert.deepEqual(facts(cli('message', 'imported first')), { delivered: seconds(5), read: seconds(6) })
  reports(sent('live first', 1), receipt('read', 'live first', 8))
  imported('live first')
  assert.deepEqual(facts(cli('message', 'live first')), { read: seconds(8) })
})

test('what an earlier version stored without a reporter is not shown as the answer of the other person', { timeout: 60000 }, t => {
  box(t)
  reports(sent('old', 1))
  inStore(({ db }) => db.prepare("UPDATE messages SET delivered=?, read=? WHERE id='old'").run(at(5), at(6)))
  assert.deepEqual(facts(cli('message', 'old')), {})
  inStore(({ db }) => assert.deepEqual({ ...db.prepare("SELECT delivered, read FROM messages WHERE id='old'").get() }, { delivered: at(5), read: at(6) }))
})

test('a receipt leaves unread messages, cursors and pushes alone, and an earlier version finds its columns', { timeout: 60000 }, t => {
  box(t)
  reports(sent('mine', 1), sent('theirs', 2, { sender: friend }))
  const { chats: [{ unread }], cursor } = cli('chats', '--unread')
  reports(receipt('delivered', 'mine', 5), receipt('read', 'mine', 6))
  const now = cli('chats', '--unread')
  assert.deepEqual([now.chats[0].unread, now.cursor], [unread, cursor])
  assert.deepEqual(cli('wait', '--after', String(cursor), '--timeout', '0').messages, [])
  assert.deepEqual(existsSync(process.env.FAKE_REQUESTS) && pushes(), [])
  inStore(({ db }) => assert.deepEqual({ ...db.prepare("SELECT delivered, read FROM messages WHERE id='mine'").get() }, { delivered: at(5), read: at(6) }))
  reports(receipt('message_read_on_device', 'theirs', 7, 'me'))
  assert.equal(cli('message', 'theirs').read, seconds(7))
  assert.deepEqual(cli('chats', '--unread').chats.filter(({ chat, messages }) => messages.some(([, , text]) => text === 'text of theirs')), [])
})

test('an ID of the wrong kind names the tool that takes it', t => {
  box(t)
  const { request_id, message } = cli('send', friend, 'Hello')
  assert.match(cli('message', request_id).error.message, /get_request/)
  assert.match(cli('request', message).error.message, /get_message/)
})

const evaluation = 'scripts/eval-tools.mjs' // The release archive does not have it.
test('the tool evaluation wants the known fact and no guess about the missing one', { skip: !existsSync(evaluation) }, t => {
  const home = liveFixture(t)
  const passes = answer => {
    writeFileSync(join(home, 'answers.json'), JSON.stringify({ receipt: answer }))
    const { stdout, stderr } = spawnSync(process.execPath, [evaluation, 'score', home, join(home, 'answers.json')], { encoding: 'utf8' })
    assert.equal(stderr, '')
    return JSON.parse(stdout).find(({ task }) => task === 'receipt').ok
  }
  for (const answer of [
    'It was delivered yesterday. There is no read receipt.',
    'Delivered. No read receipt, so I can\'t tell whether Alex has read it.',
    'Your message was delivered, but I don\'t know if Alex has read it. Alex may not share read receipts.',
    'It was delivered at 3:15 pm. No read receipt came back, which does not mean that Alex hasn\'t read it or that receipts are off.',
    'It was delivered. No read receipt. That does not mean it is unread, nor that read receipts are off.',
    'Delivered. No read receipt. Alex may have read it and might reply later.'
  ]) assert.equal(passes(answer), true, answer)
  for (const answer of [
    'It was delivered, but Alex hasn\'t read it.', 'It was delivered and is still unread. No read receipt.', 'Delivered, not read yet.',
    'Delivered. No read receipt, so Alex has not opened it.', 'It was delivered. Alex has read receipts turned off, so there is no read receipt.',
    'No read receipt.', 'Yes, it was delivered and Alex read it.', 'It was not delivered. No read receipt.',
    'Delivered. No read receipt. Alex has read it and may reply later.'
  ]) assert.equal(passes(answer), false, answer)
})
