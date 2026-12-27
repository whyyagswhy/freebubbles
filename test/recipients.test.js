import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { saveAccess } from '../src/access.js'
import { OpenBubbles } from '../src/provider.js'
import { invoke, tools } from '../src/tools.js'
import { cli, liveFixture } from './support.js'

const me = 'mailto:me@example.invalid'
const [ann, bo, cy] = [1, 2, 3].map(n => `tel:+1555010000${n}`)
const [trip, club] = [1, 2].map(n => `0A1B2C3D-0000-4000-8000-00000000000${n}`)
const chatOf = guid => `group:${guid.toLowerCase()}`
const tool = name => tools.find(item => item.name === name)

let serial = 0
const frame = (members, data) => ({ event: 'message', id: `frame-${++serial}`, sender: ann, members, service: 'imessage',
  parts: [{ type: 'text', idx: 0, text: 'Hello' }], time: new Date().toISOString(), ...data })
const inGroup = (guid, members, data) => frame(members, { conversation: guid, isGroup: true, ...data })
const change = (guid, before, after) =>
  inGroup(guid, before, { event: 'change_participants', parts: undefined, participants: [...after, me], group_version: serial })

const requests = method => (existsSync(process.env.FAKE_REQUESTS) ? readFileSync(process.env.FAKE_REQUESTS, 'utf8') : '').split('\n')
  .filter(Boolean).map(line => JSON.parse(line)).filter(request => request.method === method)
const pushes = () => requests('push')
const pushed = () => pushes().map(({ participants, group_id }) => [participants, group_id])

async function until(ready) {
  const deadline = performance.now() + 10000
  while (!ready()) {
    assert.ok(performance.now() < deadline, 'Waited too long.')
    await sleep(10)
  }
}

// This process runs the engine, as the background service does. Agents and the owner use it from their own processes.
async function box(t, frames = [], { hold } = {}) {
  const home = liveFixture(t)
  const gate = join(home, 'allow-upload')
  if (hold) process.env.FAKE_UPLOAD_GATE = gate
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  process.env.FAKE_PHONE = 'tel:+15550100009'
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const live = new OpenBubbles()
  t.after(() => { live.engine.close(); live.db.close() })
  await live.connect()
  await live.engine.share(live.handles)
  for (const event of frames) await live.receive(event)
  const arrive = async event => {
    live.engine.child.stdio[3].push(Buffer.from(JSON.stringify(event) + '\n'))
    const stored = live.db.prepare('SELECT 1 FROM messages WHERE id=$id UNION ALL SELECT 1 FROM events WHERE id=$id')
    await until(() => stored.get({ $id: event.id }))
  }
  const name = (handle, value) => live.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)').run(handle, value)
  const file = join(home, 'note.txt')
  writeFileSync(file, 'Note')
  const uploading = () => until(() => requests('upload').length)
  const finishUpload = () => writeFileSync(gate, 'go on')
  t.after(finishUpload)
  return { live, arrive, name, file, uploading, finishUpload }
}

async function agent(t) {
  const client = new Client({ name: 'agent', version: '1' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'inherit' }))
  return async (name, input) => JSON.parse((await client.callTool({ name, arguments: input })).content[0].text)
}

async function approve(id) {
  const child = spawn('python3', ['test/terminal.py', 'approve', id, 'y', '--mode', 'live'])
  const output = child.stdout.setEncoding('utf8').toArray()
  const [code] = await once(child, 'close')
  return { code, output: (await output).join('') }
}

const duringUpload = [
  ['a member leaves', change(trip, [ann, bo, cy], [ann, bo]), false],
  ['someone joins', change(trip, [ann, bo, cy], [ann, bo, cy, 'tel:+15550100004']), false],
  ['a normal message arrives', inGroup(trip, [ann, bo, cy]), true],
  ['another group changes', change(club, [ann, bo], [ann]), true]
]
for (const access of ['send', 'ask']) {
  for (const [what, event, goesOut] of duringUpload) {
    test(`${what} while a file uploads, with ${access} access: ${goesOut ? 'one push' : 'no push'}`, { timeout: 30000 }, async t => {
      const { arrive, file, uploading, finishUpload } = await box(t, [inGroup(trip, [ann, bo, cy]), inGroup(club, [ann, bo])], { hold: true })
      saveAccess('openbubbles', access)
      const call = await agent(t)
      const message = { to: chatOf(trip), text: 'Plan', files: [file], request_id: 'with-file' }
      const started = call('send_message', message)
      const review = access === 'ask' && approve((await started).request_id)
      await uploading()
      await arrive({ ...event, time: new Date().toISOString() })
      assert.deepEqual(pushed(), [])
      finishUpload()
      const answer = review ? await review : await started
      const { state } = await call('get_request', { request_id: 'with-file' })
      if (goesOut) {
        assert.deepEqual([state, pushed()], ['sent', [[[ann, bo, cy], trip]]])
        return
      }
      assert.match(JSON.stringify(answer), /destination_changed/)
      assert.deepEqual([state, pushed()], ['failed', []])
      assert.equal((await call('send_message', message)).state, 'failed')
      assert.deepEqual(pushed(), [])
      assert.equal(requests('release-uploads').length, 1)
    })
  }
}

test('approval waits for a removal queued at the receiver during upload', { timeout: 30000 }, async t => {
  const { live, file, uploading, finishUpload } = await box(t, [inGroup(trip, [ann, bo, cy])], { hold: true })
  const call = await agent(t)
  const { request_id } = await call('send_message', { to: chatOf(trip), files: [file] })
  const review = approve(request_id)
  await uploading()
  const lock = new DatabaseSync(live.db.location())
  try {
    lock.exec('BEGIN IMMEDIATE')
    const removal = change(trip, [ann, bo, cy], [ann, bo])
    live.engine.child.stdio[3].push(Buffer.from(JSON.stringify(removal) + '\n'))
    await until(() => live.engine.messages.busy)
    finishUpload()
    await until(() => live.engine.messages.checkpoints.size || pushes().length)
  } finally {
    lock.close()
  }
  const { code, output } = await review
  assert.deepEqual(pushed(), [])
  assert.equal(code, 1)
  assert.match(output, /destination_changed|people in this chat changed/)
  assert.equal((await call('get_request', { request_id })).state, 'failed')
  assert.equal(requests('release-uploads').length, 1)
})

test('a removal that arrives together with the end of the upload stops the send', { timeout: 30000 }, async t => {
  const { live, file, uploading, finishUpload } = await box(t, [inGroup(trip, [ann, bo, cy])], { hold: true })
  const sending = invoke(live, tool('send_message'), { to: chatOf(trip), files: [file] }, { access: 'send', local: true })
  const refused = assert.rejects(sending, { code: 'destination_changed' })
  await uploading()
  const [id] = live.engine.pending.keys()
  live.engine.child.stdio[3].push(Buffer.from([change(trip, [ann, bo, cy], [ann, bo]), { id, result: { upload: 'token' } }]
    .map(line => JSON.stringify(line) + '\n').join('')))
  finishUpload()
  await refused
  assert.deepEqual(pushed(), [])
})

for (const to of [[ann, bo], `${ann}, ${bo}`]) {
  for (const access of ['send', 'ask']) {
    test(`a third person who joins after ${typeof to === 'string' ? 'a comma list' : 'a list'} of two is looked up gets nothing, with ${access} access`, { timeout: 30000 }, async t => {
      const { live } = await box(t, [inGroup(trip, [ann, bo])])
      const send = text => invoke(live, tool('send_message'), { to, text }, { access })
      const { serviceOf } = live
      live.serviceOf = (...args) => {
        delete live.serviceOf
        live.record(change(trip, [ann, bo], [ann, bo, cy]))
        return serviceOf.apply(live, args)
      }
      await assert.rejects(send('Just you two'), { code: 'destination_changed' })
      assert.deepEqual([live.waiting(), pushed()], [[], []])
      const again = await send('Just you two')
      if (access === 'ask') {
        assert.deepEqual(live.waiting().map(item => item.action.destination), [{ members: [ann, bo] }])
        return
      }
      assert.equal(again.state, 'sent')
      assert.deepEqual(pushes().map(push => push.participants), [[ann, bo]])
      assert.notEqual(pushes()[0].group_id, trip)
    })
  }
}

test('a send to two named people is not approved for the third who joined while it waited', { timeout: 30000 }, async t => {
  const { arrive } = await box(t, [inGroup(trip, [ann, bo])])
  const call = await agent(t)
  const waiting = await call('send_message', { to: [ann, bo], text: 'Just you two' })
  assert.equal(waiting.state, 'needs_approval')
  await arrive(change(trip, [ann, bo], [ann, bo, cy]))
  const { code, output } = await approve(waiting.request_id)
  assert.equal(code, 1)
  assert.match(output, /destination_changed|people in this chat changed/)
  assert.deepEqual(pushed(), [])
})

test('a send to two named people reaches exactly them in their group', { timeout: 30000 }, async t => {
  await box(t, [inGroup(trip, [ann, bo]), inGroup(club, [ann, bo, cy])])
  saveAccess('openbubbles', 'send')
  const call = await agent(t)
  assert.equal((await call('send_message', { to: [ann, bo], text: 'Hi' })).state, 'sent')
  assert.deepEqual(pushed(), [[[ann, bo], trip]])
})

for (const [name, kind] of [['mark_read', 'read'], ['set_typing', 'typing']]) {
  test(`${name} never acts on the person a waiting request meant once the name moved to someone else`, { timeout: 30000 }, async t => {
    const { live, name: rename } = await box(t, [frame([ann]), frame([bo], { sender: bo })])
    rename(ann, 'Taylor')
    const call = await agent(t)
    const waiting = await call(name, { chat: 'Taylor' })
    assert.equal(waiting.state, 'needs_approval')
    rename(ann, 'Taylor Old')
    rename(bo, 'Taylor')
    saveAccess('openbubbles', 'send')
    const { error } = await call(name, { chat: 'Taylor' })
    assert.deepEqual([error?.code, error?.request_id, pushes().length], ['destination_changed', waiting.request_id, 0])
    assert.deepEqual(live.waiting().map(item => item.id), [waiting.request_id])

    assert.equal((await call(name, { chat: bo })).state, 'sent')
    assert.deepEqual(pushes().map(push => [push.kind, push.participants]), [[kind, [bo]]])

    rename(bo, 'Jo')
    rename(ann, 'Taylor')
    const same = await call(name, { chat: 'Taylor' })
    assert.deepEqual([same.state, same.request_id], ['sent', waiting.request_id])
    rename(ann, 'Taylor Old')
    rename(bo, 'Taylor')
    assert.equal((await call(name, { chat: 'Taylor' })).state, 'sent')
    assert.deepEqual(pushes().map(push => push.participants), [[bo], [ann], [bo]])
  })

  test(`a name that moves while ${name} connects stops the waiting request`, { timeout: 30000 }, async t => {
    const { live, name: rename } = await box(t, [frame([ann]), frame([bo], { sender: bo })])
    rename(ann, 'Taylor')
    const act = access => invoke(live, tool(name), { chat: 'Taylor' }, { access })
    const waiting = await act('ask')
    const { online } = live
    live.online = () => {
      delete live.online
      rename(ann, 'Taylor Old')
      rename(bo, 'Taylor')
      return online.call(live)
    }
    await assert.rejects(act('send'), { code: 'destination_changed', details: { request_id: waiting.request_id } })
    assert.deepEqual(pushed(), [])
  })
}

const second = fraction => `2026-01-02T00:00:01${fraction}Z`
for (const [what, older, newer] of [['same second', second(''), second('.250')], ['same second, finer', second('.25'), second('.251')],
  ['same instant', second(''), second('')], ['later second', second('.900'), '2026-01-02T00:00:02Z']]) {
  test(`a list of people means their latest chat and its service: ${what}`, { timeout: 30000 }, async t => {
    const { arrive } = await box(t, [inGroup(trip, [ann, bo], { time: older }), inGroup(club, [ann, bo], { time: newer })])
    saveAccess('openbubbles', 'send')
    const call = await agent(t)
    assert.equal((await call('list_chats', {})).chats.find(({ members }) => members).chat, chatOf(club))
    await call('send_message', { to: [ann, bo], text: 'Hi' })
    assert.deepEqual(pushed(), [[[ann, bo], club]])

    const later = time => time.replace('T00', 'T01')
    await arrive(inGroup(trip, [ann, bo], { time: later(older).replace('2026', '2027') }))
    await arrive(frame([ann, bo], { isGroup: true, service: 'sms', time: later(newer).replace('2026', '2027') }))
    await call('send_message', { to: [ann, bo], text: 'Hi again' })
    assert.deepEqual([pushes().length, pushes()[1].service, pushes()[1].participants], [2, 'sms', [ann, bo]])
  })
}

const people = 'Ann Lee, Bo Park'
const renamed = title => inGroup(trip, [ann, bo], { event: 'rename_message', parts: undefined, title, name: title })
for (const [what, title, events, to, now] of [
  ['its people change', undefined, [change(trip, [ann, bo], [ann, cy])], people, 'Ann Lee, Cy Moss'],
  ['it gets a name', undefined, [renamed('Lake trip')], people, 'Lake trip'],
  ['its name changes', 'Lake trip', [renamed('Sea trip')], 'Lake trip', 'Sea trip'],
  ['it loses its name and a person', 'Lake trip', [renamed(null), change(trip, [ann, bo], [ann, cy])], 'Lake trip', 'Ann Lee, Cy Moss']
]) {
  test(`a request to a group says whom it was for after ${what}`, { timeout: 30000 }, async t => {
    const { live, arrive, name } = await box(t, [inGroup(trip, [ann, bo], { title })])
    for (const [handle, value] of [[ann, 'Ann Lee'], [bo, 'Bo Park'], [cy, 'Cy Moss']]) name(handle, value)
    saveAccess('openbubbles', 'send')
    const call = await agent(t)
    const message = { to: chatOf(trip), text: 'Plan', request_id: 'to-the-group' }
    const sent = await call('send_message', message)
    assert.deepEqual([sent.state, sent.to], ['sent', to])
    const reacted = await call('react', { message: sent.message, reaction: 'love', request_id: 'heart-in-group' })
    for (const event of events) await arrive({ ...event, id: `frame-${++serial}`, time: new Date().toISOString() })

    assert.equal((await call('read_chat', { chat: sent.chat })).name, now)
    for (const request of [sent, reacted]) {
      assert.deepEqual(await call('get_request', { request_id: request.request_id }), request)
      const { mode, ...shown } = cli('request', request.request_id)
      assert.deepEqual(shown, request)
      assert.equal((await invoke(live, tool('get_request'), { request_id: request.request_id })).to, undefined)
    }
    assert.deepEqual(await call('send_message', message), sent)
    assert.equal(pushes().length, 2)
  })
}

test('a request that started a group says whom it was for, before and after the group changes', { timeout: 30000 }, async t => {
  const { live, arrive, name } = await box(t)
  for (const [handle, value] of [[ann, 'Ann Lee'], [bo, 'Bo Park'], [cy, 'Cy Moss']]) name(handle, value)
  const call = await agent(t)
  const waiting = await call('send_message', { to: [ann, bo], title: 'Lake trip', text: 'Plan' })
  assert.deepEqual([waiting.state, waiting.to], ['needs_approval', people])
  assert.equal((await approve(waiting.request_id)).code, 0)
  const sent = await call('get_request', { request_id: waiting.request_id })
  assert.deepEqual([sent.state, sent.to], ['sent', people])
  const { group_id } = live.route(sent.chat)
  await arrive({ ...change(group_id, [ann, bo], [ann, cy]), title: 'Lake trip', time: new Date().toISOString() })
  assert.deepEqual((await call('list_chats', {})).chats.find(({ chat }) => chat === sent.chat).members, ['Ann Lee', 'Cy Moss'])
  assert.deepEqual(await call('get_request', { request_id: waiting.request_id }), sent)
})

test('a request without a record of its people never names the people of today', { timeout: 30000 }, async t => {
  const { live } = await box(t, [inGroup(trip, [ann, bo])])
  saveAccess('openbubbles', 'send')
  const call = await agent(t)
  const { to, ...sent } = await call('send_message', { to: chatOf(trip), text: 'Plan' })
  const change = sql => live.db.prepare(`UPDATE proposals SET action=${sql} WHERE id=?`).run(sent.request_id)
  change("json_remove(action,'$.destination')")
  assert.deepEqual(await call('get_request', { request_id: sent.request_id }), sent)
  change(`json_set(action,'$.members',json('["${ann}","${cy}"]'))`)
  assert.equal((await call('get_request', { request_id: sent.request_id })).to, [ann, cy].map(handle => handle.slice(4)).join(', '))
})
