import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { changeAccess, createKey, findConnection } from '../src/grants.js'
import { openProvider } from '../src/provider.js'
import { remoteApplication } from '../src/server.js'
import { sweep } from '../src/transfers.js'
import { cli, connect, isolate, liveFixture, service } from './support.js'

const friend = 'mailto:friend@example.invalid'
const cardType = 'text/html;profile=mcp-app'
const cards = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [cardType] } } }
const modern = { pin: '2026-07-28' }
const cardTools = ['attach_file', 'file_card_status', 'file_card_upload', 'file_card_send']
const showTools = ['show_file', 'file_card_show', 'file_card_read']
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const slow = { timeout: 120000 }

const log = () => existsSync(process.env.FAKE_REQUESTS) ? readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
const pushes = () => log().filter(request => request.method === 'push')
const uploaded = () => log().filter(request => request.method === 'upload-bytes').map(request => request.sha256)

async function remote(t, { mode = 'live', group, frames } = {}) {
  const home = mode === 'live' ? liveFixture(t) : isolate(t)
  if (mode === 'live') {
    process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
    if (frames) {
      process.env.FAKE_EVENTS = join(home, 'events.json')
      writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(frames))
    }
    if (group) {
      process.env.FAKE_EVENTS = join(home, 'events.json')
      writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([{ event: 'message', id: 'hello', service: 'imessage', sender: friend, members: [friend, 'tel:+15550100001'], isGroup: true,
        conversation: group, title: 'Harbour', own: 'mailto:me@example.invalid', time: '2026-01-02T00:00:00Z', parts: [{ type: 'text', idx: 0, text: 'Hi all' }] }]))
    }
    assert.ok(cli('setup', '--contacts', '--no-history').connected)
  }
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  const origin = `http://127.0.0.1:${port}`
  const box = { home, origin, resource: origin + '/mcp', folder: join(home, mode === 'live' ? 'openbubbles' : mode, 'transfers') }
  box.start = async () => {
    box.provider = openProvider(mode)
    await box.provider.connect?.()
    listener.on('request', remoteApplication(box.provider, { origin, via: 'cloudflare' }))
  }
  box.stop = async () => {
    listener.removeAllListeners('request')
    listener.closeAllConnections()
    await box.provider.end?.()
    box.provider.db.close()
  }
  await box.start()
  t.after(async () => { await box.stop(); listener.close() })
  box.files = () => existsSync(box.folder) ? readdirSync(box.folder) : []
  box.key = async (access = 'send', name) => (await createKey(box.provider.db, { access, name })).key
  box.end = (action, name = 'key') => changeAccess(box.provider.db, action, findConnection(box.provider.db, name))
  box.app = async (key, { version = 'legacy', capabilities = cards, request = fetch } = {}) => {
    const client = new Client({ name: 'app', version: '1' }, { versionNegotiation: { mode: version }, capabilities })
    await client.connect(new StreamableHTTPClientTransport(new URL(box.resource), { fetch: request, requestInit: { headers: { Authorization: `Bearer ${key}` } } }))
    t.after(() => client.close())
    const seen = new Map()
    const call = async (name, args = {}) => {
      const response = await client.callTool({ name, arguments: args })
      const answer = JSON.parse(response.content[0].text)
      if (name === 'file_card_status' && answer.people) seen.set(args.draft, answer.people)
      return { ...answer, meta: response._meta }
    }
    const open = async args => {
      const { meta, ...shown } = await call('attach_file', { to: 'A Friend', ...args })
      assert.equal(shown.error, undefined, JSON.stringify(shown))
      const { draft } = meta['freebubbles/card']
      await call('file_card_status', { draft })
      return { shown, draft }
    }
    const upload = async (draft, bytes, { name = 'photo.jpg', from = 0, until = bytes.length, part = 90 * 1024 } = {}) => {
      const fields = { draft, digest: sha256(bytes), name, size: bytes.length }
      let offset = from
      let calls = 0
      while (offset < until) {
        const { received, error } = await call('file_card_upload', { ...fields, offset, data: bytes.subarray(offset, offset + part).toString('base64') })
        if (error) return { error }
        assert.ok(received > offset || calls === 0)
        offset = received
        calls++
      }
      return { ...fields, offset, calls }
    }
    const send = (draft, bytes, args) => call('file_card_send', { draft, digest: sha256(bytes), people: seen.get(draft) ?? sha256(''), ...args })
    return { client, call, open, upload, send }
  }
  return box
}

test('only a remote app that shows cards and may send gets the file card, and everyone else keeps the same tools', slow, async t => {
  const box = await remote(t, { mode: 'demo' })
  const names = async client => (await client.listTools()).tools.map(tool => tool.name)
  const [writer, reader] = [await box.key('ask', 'writer'), await box.key('read', 'reader')]
  const plain = { capabilities: {} }
  for (const version of ['legacy', modern]) {
    const before = await box.app(writer, { version, ...plain })
    const { client } = await box.app(writer, { version })
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(tool => tool.name).filter(name => cardTools.includes(name)), cardTools)
    const usual = (await before.client.listTools()).tools
    assert.ok(usual.every(tool => tool.title && tool.annotations.title === tool.title))
    assert.ok(tools.every(tool => tool.title && !tool.annotations.title))
    assert.deepEqual(tools.filter(tool => ![...cardTools, ...showTools].includes(tool.name)),
      usual.map(({ annotations: { title, ...annotations }, ...tool }) => ({ ...tool, annotations })))
    const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
    const { ui } = byName.attach_file._meta
    assert.deepEqual(ui.visibility, ['model'])
    for (const name of cardTools.slice(1)) assert.deepEqual(byName[name]._meta.ui, { visibility: ['app'] })
    assert.ok(Buffer.byteLength(JSON.stringify({ tools: tools.filter(tool => tool._meta?.ui?.visibility?.includes('app') !== true) })) < 12000)
    const { contents: [page] } = await client.readResource({ uri: ui.resourceUri })
    assert.equal(page.mimeType, cardType)
    assert.match(page.text, /^<!doctype html>/)
    assert.doesNotMatch(page.text, /(?:src|href)=|https?:|fetch\(/)
    assert.match(client.getInstructions(), /call attach_file/)

    assert.doesNotMatch(before.client.getInstructions(), /attach_file/)
    assert.equal((await before.call('attach_file', { to: 'picnic' })).error.code, 'unknown_tool')
    await assert.rejects(before.client.readResource({ uri: ui.resourceUri }))
    assert.ok((await names((await box.app(reader, { version })).client)).every(name => !cardTools.includes(name)))
  }
  const old = await fetch(box.resource, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'old', version: '1' } } }),
  headers: { Authorization: `Bearer ${writer}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } })
  assert.equal(old.headers.get('mcp-session-id'), null)
  const loopback = await service(t, { shared: box.provider })
  const token = readFileSync(join(box.home, 'demo/write.token'), 'utf8')
  assert.ok((await names((await connect(t, loopback.resource, token)).client)).every(name => !cardTools.includes(name)))
})

test('a 5 MB photo and a 25 MiB file arrive byte for byte inside the size limit that every request has', { timeout: 300000 }, async t => {
  const box = await remote(t)
  let largest = 0
  const app = await box.app(await box.key(), { version: modern, request: (url, init) => {
    largest = Math.max(largest, Buffer.byteLength(init?.body ?? ''))
    return fetch(url, init)
  } })
  for (const [size, name, calls] of [[5_000_000, 'Été 夕日.HEIC', 55], [25 * 1024 ** 2, 'lease.pdf', 285]]) {
    const bytes = randomBytes(size)
    const { shown, draft } = await app.open({ text: 'For you' })
    assert.deepEqual([shown.state, shown.to], ['waiting_for_file', 'A Friend'])
    assert.ok(!JSON.stringify(shown).includes(draft))
    const status = await app.call('file_card_status', { draft })
    assert.deepEqual([status.state, status.to.name, status.to.address, status.text, status.most], ['ready', 'A Friend', 'friend@example.invalid', 'For you', 25 * 1024 ** 2])
    assert.equal((await app.call('get_request', { request_id: shown.request_id })).state, 'waiting_for_file')
    assert.equal((await app.upload(draft, bytes, { name })).calls, calls)
    assert.equal(statSync(join(box.folder, box.files()[0])).mode & 0o777, 0o600)
    assert.equal(statSync(box.folder).mode & 0o777, 0o700)
    assert.equal((await app.send(draft, bytes, { text: 'From the sea' })).state, 'sent')
    assert.equal(uploaded().at(-1), sha256(bytes))
    assert.deepEqual(log().findLast(request => request.method === 'upload').name, name)
    assert.deepEqual(pushes().at(-1).participants, [friend])
    assert.deepEqual(pushes().at(-1).parts.map(part => part.text).filter(Boolean), ['From the sea'])
    assert.equal((await app.call('get_request', { request_id: shown.request_id })).state, 'sent')
    for (let i = 0; i < 100 && box.files().length; i++) await sleep(20)
    assert.deepEqual(box.files(), [])
    assert.equal(box.provider.db.prepare('SELECT count(*) n FROM uploads').get().n, 0)
    await box.stop() // A new minute for the limit on calls.
    await box.start()
  }
  assert.ok(largest <= 128 * 1024, String(largest))
  assert.equal(pushes().length, 2)
  const { draft } = await app.open()
  assert.equal((await app.call('file_card_upload', { draft, digest: sha256(''), name: 'big', size: 25 * 1024 ** 2 + 1, offset: 0 })).error.code, 'too_large')
  assert.deepEqual(box.files(), [])
})

test('an interrupted upload goes on where it stopped, also after a restart, and repeats and gaps change nothing', slow, async t => {
  const box = await remote(t)
  const key = await box.key()
  const bytes = randomBytes(300_000)
  let app = await box.app(key)
  const { draft } = await app.open()
  const part = 90 * 1024
  const first = await app.upload(draft, bytes, { until: part })
  const { offset, calls, ...fields } = first
  const again = await app.call('file_card_upload', { ...fields, offset: 0, data: randomBytes(part).toString('base64') })
  assert.equal(again.received, part)
  assert.equal((await app.call('file_card_upload', { ...fields, offset: 2 * part, data: bytes.subarray(2 * part, 3 * part).toString('base64') })).received, part)
  assert.equal((await app.send(draft, bytes)).error.code, 'upload_incomplete')
  await box.stop()
  await box.start()
  app = await box.app(key)
  await app.call('file_card_status', { draft })
  assert.equal((await app.upload(draft, bytes)).offset, bytes.length)
  assert.equal((await app.send(draft, bytes)).state, 'sent')
  assert.deepEqual(uploaded(), [sha256(bytes)])

  const other = await app.open()
  await app.upload(other.draft, bytes, { until: part })
  const chosen = randomBytes(1000)
  await app.upload(other.draft, chosen, { name: '../../secret/..\\notes.txt' })
  writeFileSync(join(box.folder, box.files()[0]), randomBytes(1000))
  assert.equal((await app.send(other.draft, chosen)).error.code, 'upload_incomplete')
  assert.equal(pushes().length, 1)
  await app.upload(other.draft, chosen, { name: '../../secret/..\\notes.txt' })
  assert.equal((await app.send(other.draft, chosen)).state, 'sent')
  assert.equal(log().findLast(request => request.method === 'upload').name, 'notes.txt')
})

test('two clicks, a lost answer and a card that is opened again send once', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const bytes = randomBytes(2000)
  const { draft, shown } = await app.open()
  await app.upload(draft, bytes)
  const gate = join(box.home, 'gate')
  process.env.FAKE_PUSH_GATE = gate
  await box.stop()
  await box.start()
  const clicks = [app.send(draft, bytes), app.send(draft, bytes), app.send(draft, bytes)]
  while (!pushes().length) await sleep(20)
  assert.equal((await app.call('file_card_status', { draft })).state, 'sending')
  assert.equal((await app.call('file_card_upload', { draft, digest: sha256('x'), name: 'x', size: 1, offset: 0, data: 'eA==' })).error.code, 'already_sent')
  writeFileSync(gate, 'send')
  const states = await Promise.all(clicks)
  assert.deepEqual(states.map(item => [item.state, item.request_id]), Array(3).fill(['sent', shown.request_id]))
  for (const args of [{}, { text: 'changed' }, { again: true }, { retry: shown.request_id }]) assert.equal((await app.send(draft, bytes, args)).state, 'sent')
  assert.equal((await app.call('file_card_status', { draft })).state, 'sent')
  assert.equal(pushes().length, 1)

  const twin = await app.open()
  await app.upload(twin.draft, bytes)
  const repeated = await app.send(twin.draft, bytes)
  assert.deepEqual([repeated.state, repeated.earlier], ['repeated', 'sent'])
  assert.equal(pushes().length, 1)
  assert.equal((await app.send(twin.draft, bytes, { again: true })).state, 'sent')
  assert.equal(pushes().length, 2)
})

test('an unconfirmed send is never sent again, and a certain failure can be tried again once', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const bytes = randomBytes(2000)
  const lost = await app.open()
  await app.upload(lost.draft, bytes)
  process.env.FAKE_FAILURE = 'send_failed'
  await box.stop()
  await box.start()
  const answer = await app.send(lost.draft, bytes)
  assert.equal(answer.error.request_id, lost.shown.request_id)
  const { state, retry } = await app.call('file_card_status', { draft: lost.draft })
  assert.deepEqual([state, retry], ['unconfirmed', undefined])
  assert.equal((await app.send(lost.draft, bytes, { retry: lost.shown.request_id })).state, 'unconfirmed')
  assert.equal(pushes().length, 1)

  const failed = await app.open()
  const other = randomBytes(2000)
  await app.upload(failed.draft, other)
  process.env.FAKE_FAILURE = 'upload_failed'
  await box.stop()
  await box.start()
  assert.equal((await app.send(failed.draft, other)).error.code, 'upload_failed')
  assert.deepEqual([(await app.call('file_card_status', { draft: failed.draft })).retry, (await app.send(failed.draft, other)).state], [true, 'failed'])
  delete process.env.FAKE_FAILURE
  await box.stop()
  await box.start()
  const id = failed.shown.request_id
  const tries = await Promise.all([app.send(failed.draft, other, { retry: id }), app.send(failed.draft, other, { retry: id })])
  assert.deepEqual(tries.map(item => item.state), ['sent', 'sent'])
  assert.equal(pushes().length, 2)
  assert.equal((await app.call('get_request', { request_id: id })).state, 'sent')
})

test('the card says delivered or read only when the other person reported it', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const bytes = randomBytes(2000)
  const { draft, shown } = await app.open()
  await app.upload(draft, bytes)
  const status = async () => {
    const { state, delivered, read } = await app.call('file_card_status', { draft })
    return [state, delivered, read]
  }
  assert.equal((await app.send(draft, bytes)).state, 'sent')
  assert.deepEqual(await status(), ['sent', undefined, undefined])
  const { message } = await app.call('get_request', { request_id: shown.request_id })
  process.env.FAKE_EVENTS = join(box.home, 'events.json')
  const report = (event, sender, second) => ({ event, id: message, sender, members: [sender], isGroup: false, own: 'mailto:me@example.invalid', time: `2026-01-02T00:00:0${second}.000Z` })
  for (const [events, expected] of [
    [[report('delivered', 'mailto:other@example.invalid', 4)], [undefined, undefined]],
    [[report('delivered', friend, 5)], ['2026-01-02T00:00:05Z', undefined]],
    [[report('read', friend, 6)], ['2026-01-02T00:00:05Z', '2026-01-02T00:00:06Z']]
  ]) {
    await box.stop()
    writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(events))
    assert.equal(cli('status').connected, true)
    await box.start()
    assert.deepEqual(await status(), ['sent', ...expected])
  }
  assert.equal(pushes().length, 1)
})

test('with ask access the owner approves the file in a terminal', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key('ask'))
  const bytes = randomBytes(2000)
  const { draft } = await app.open()
  await app.upload(draft, bytes, { name: 'lease.pdf' })
  const asked = await app.send(draft, bytes)
  assert.equal(asked.state, 'needs_approval')
  assert.equal(pushes().length, 0)
  await sweep(box.provider)
  assert.equal(box.files().length, 1)
  const { stdout } = spawnSync('python3', ['test/terminal.py', 'approve', asked.request_id, 'y', '--mode', 'live'], { encoding: 'utf8', timeout: 30000 })
  assert.match(stdout, /Send "lease\.pdf" to A Friend/)
  assert.equal((await app.call('file_card_status', { draft })).state, 'sent')
  assert.deepEqual(uploaded(), [sha256(bytes)])
  await sweep(box.provider)
  assert.deepEqual(box.files(), [])
})

test('ending, pausing or lowering a connection stops its transfer, and no other connection can use its card', slow, async t => {
  const box = await remote(t)
  const key = await box.key('send', 'phone')
  const app = await box.app(key)
  const other = await box.app(await box.key('send', 'other'))
  const bytes = randomBytes(300_000)
  const { draft, shown } = await app.open()
  await app.upload(draft, bytes, { until: 1 })
  assert.equal((await other.call('file_card_status', { draft })).error.code, 'card_expired')
  assert.equal((await other.upload(draft, bytes)).error.code, 'card_expired')
  assert.equal((await other.send(draft, bytes)).error.code, 'card_expired')
  assert.equal((await other.call('file_card_status', { draft: shown.request_id.slice(0, 32) })).error.code, 'card_expired')

  await box.end('pause', 'phone')
  assert.equal((await app.upload(draft, bytes)).error.code, 'paused')
  await box.end('resume', 'phone')
  const level = box.provider.db.prepare('UPDATE remote_access SET access=? WHERE name=?')
  level.run('read', 'phone')
  assert.equal((await app.upload(draft, bytes)).error.code, 'insufficient_scope')
  level.run('send', 'phone')
  await app.upload(draft, bytes)

  const gate = join(box.home, 'gate')
  process.env.FAKE_PUSH_GATE = gate
  assert.equal(box.files().length, 1)
  await box.end('remove', 'phone')
  await assert.rejects(app.send(draft, bytes))
  await sweep(box.provider)
  assert.deepEqual(box.files(), [])
  assert.equal(pushes().length, 0)
})

test('access that ends while the file goes to Apple stops the message', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const bytes = randomBytes(2000)
  const { draft } = await app.open()
  await app.upload(draft, bytes)
  const { engine } = box.provider
  const { call } = engine
  engine.call = async function (method, ...rest) {
    const result = await call.call(this, method, ...rest)
    if (method === 'upload') await box.end('remove')
    return result
  }
  const refused = await app.send(draft, bytes)
  assert.equal(refused.error.code, 'access_ended')
  assert.equal(box.provider.proposal(refused.error.request_id).state, 'failed')
  assert.deepEqual([uploaded().length, pushes().length], [1, 0])
})

test('the card sends to the people it showed, and asks again after they change', slow, async t => {
  const box = await remote(t, { group: randomUUID().toUpperCase() })
  const app = await box.app(await box.key())
  const { db } = box.provider
  const { id, members } = db.prepare("SELECT id, members FROM chats WHERE id LIKE 'group:%' ORDER BY id LIMIT 1").get()
  const bytes = randomBytes(2000)
  const { draft } = await app.open({ to: id })
  await app.upload(draft, bytes)
  const before = await app.call('file_card_status', { draft })
  db.prepare('UPDATE chats SET members=? WHERE id=?').run(JSON.stringify([...JSON.parse(members), 'tel:+15550100009']), id)
  for (let i = 0; i < 2; i++) assert.equal((await app.send(draft, bytes)).error?.code, 'destination_changed')
  assert.equal(pushes().length, 0)
  const after = await app.call('file_card_status', { draft })
  assert.equal(after.to.members.length, before.to.members.length + 1)

  const { engine } = box.provider
  const { call } = engine
  engine.call = async function (method, ...rest) {
    const result = await call.call(this, method, ...rest)
    if (method === 'upload') db.prepare('UPDATE chats SET members=? WHERE id=?').run(members, id)
    return result
  }
  const refused = await app.send(draft, bytes)
  assert.equal(refused.error.code, 'destination_changed')
  assert.equal(pushes().length, 0)
  engine.call = call
  const retry = { retry: refused.error.request_id }
  const clicks = await Promise.all([app.send(draft, bytes, retry), app.send(draft, bytes, retry)])
  assert.deepEqual(clicks.map(answer => answer.error?.code), ['destination_changed', 'destination_changed'])
  assert.equal(pushes().length, 0)
  await app.call('file_card_status', { draft })
  assert.equal((await app.send(draft, bytes, retry)).state, 'sent')
  assert.deepEqual(pushes().map(push => push.participants.toSorted()), [JSON.parse(members).toSorted()])
})

test('unfinished uploads are bounded and disappear, and only they do', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const { db } = box.provider
  db.prepare('INSERT INTO uploads VALUES (?,?)').run('kept', Buffer.from('kept'))
  const bytes = randomBytes(200_000)
  const drafts = []
  for (let i = 0; i < 5; i++) drafts.push((await app.open()).draft)
  for (const draft of drafts.slice(0, 4)) await app.upload(draft, bytes, { until: 1 })
  assert.equal((await app.upload(drafts[4], bytes, { until: 1 })).error.code, 'busy')
  assert.equal((await app.call('file_card_upload', { draft: drafts[0], digest: sha256(bytes), name: 'x', size: bytes.length, offset: 0, discard: true })).received, 0)
  assert.equal(box.files().length, 3)
  await sweep(box.provider)
  assert.equal(box.files().length, 3)
  db.exec('UPDATE transfers SET touched=touched-31*60000')
  await sweep(box.provider)
  assert.deepEqual(box.files(), [])
  assert.equal((await app.upload(drafts[1], bytes)).offset, bytes.length)
  db.exec('UPDATE transfers SET created=created-25*3600000')
  assert.equal((await app.call('file_card_status', { draft: drafts[1] })).error.code, 'card_expired')
  assert.equal((await app.send(drafts[1], bytes)).error.code, 'card_expired')
  assert.equal(pushes().length, 0)
  for (let i = 0; i < 55; i++) await app.open()
  assert.ok(db.prepare('SELECT count(*) n FROM transfers').get().n <= 50)
  assert.equal(db.prepare('SELECT count(*) n FROM uploads').get().n, 1)
})

test('bytes that were written but never recorded disappear too', slow, async t => {
  const box = await remote(t)
  const { db } = box.provider
  const bytes = randomBytes(200_000)
  const lose = async name => {
    const app = await box.app(await box.key('send', name))
    const { draft } = await app.open()
    db.exec("CREATE TEMP TRIGGER stop BEFORE UPDATE ON transfers WHEN NEW.received>0 BEGIN SELECT RAISE(ABORT, 'stopped'); END")
    await app.upload(draft, bytes, { until: 1 }).catch(() => {})
    db.exec('DROP TRIGGER stop')
    await sweep(box.provider)
    assert.equal(box.files().length, 1)
  }
  await lose('first')
  db.exec('UPDATE transfers SET touched=touched-31*60000')
  await sweep(box.provider)
  assert.deepEqual(box.files(), [])
  await lose('second')
  await box.end('remove', 'second')
  await sweep(box.provider)
  assert.deepEqual(box.files(), [])
})

test('an upload that goes on while old files are being removed keeps its bytes', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const bytes = randomBytes(200_000)
  const { draft } = await app.open()
  await app.upload(draft, bytes)
  box.provider.db.exec('UPDATE transfers SET touched=touched-31*60000')
  const other = openProvider('live')
  t.after(() => other.db.close())
  other.db.exec('BEGIN IMMEDIATE')
  const sweeping = sweep(box.provider)
  await sleep(50)
  other.db.prepare('UPDATE transfers SET touched=?').run(Date.now())
  other.db.exec('COMMIT')
  await sweeping
  assert.equal(box.files().length, 1)
  assert.equal((await app.send(draft, bytes)).state, 'sent')
})

test('a file from the card shows in the demo chats too', slow, async t => {
  const box = await remote(t, { mode: 'demo' })
  const app = await box.app(await box.key())
  const bytes = readFileSync('test/photo.heic')
  const { draft } = await app.open({ to: 'picnic', reply_to: 'm1' })
  assert.equal((await app.call('file_card_status', { draft })).reply_to, 'Bring pears?')
  await app.upload(draft, bytes, { name: 'photo.heic' })
  assert.equal((await app.send(draft, bytes)).state, 'simulated')
  const { messages } = await app.call('read_chat', { chat: 'picnic' })
  assert.equal(messages.at(-1).files[0].name, 'photo.heic')
  const photo = await app.client.callTool({ name: 'view_photo', arguments: { message: messages.at(-1).id } })
  assert.equal(photo.content[1].type, 'image')
  assert.equal((await app.call('attach_file', { to: 'picnic', files: ['/etc/hostname'] })).error.code, 'invalid_input')
  assert.equal((await app.call('attach_file', { to: 'nobody at all' })).error.code, 'not_found')
  assert.equal((await app.call('attach_file', { to: 'picnic', reply_to: randomUUID() })).error.code, 'unknown_message')
})

test('a file can answer one photo of several, and the card names that photo', slow, async t => {
  const photo = idx => ({ type: 'attachment', idx, name: `pear-${idx + 1}.png`, mime: 'image/png', uti: 'public.png', size: 1, source: { inline: 'eA==' } })
  const box = await remote(t, { frames: [{ event: 'message', id: 'album', service: 'imessage', sender: friend, members: [friend], own: 'mailto:me@example.invalid',
    time: '2026-01-02T00:00:00Z', parts: [photo(0), photo(1), { type: 'text', idx: 2, text: 'Two pears' }] }] })
  const app = await box.app(await box.key())
  const unclear = (await app.call('attach_file', { to: 'A Friend', reply_to: 'album' })).error
  assert.deepEqual([unclear.code, unclear.candidates.map(({ part }) => part)], ['ambiguous', [0, 1, 2]])
  const caption = await app.open({ reply_to: 'album', reply_part: 2 })
  assert.equal((await app.call('file_card_status', { draft: caption.draft })).reply_to, 'Two pears')
  const { draft } = await app.open({ reply_to: 'album', reply_part: 1 })
  const card = await app.call('file_card_status', { draft })
  assert.deepEqual([card.reply_to, card.reply_about], [undefined, 'photo 2 of 2 "pear-2.png" from A Friend, sent with "Two pears"'])
  const bytes = randomBytes(10)
  await app.upload(draft, bytes)
  assert.equal((await app.send(draft, bytes)).state, 'sent')
  assert.deepEqual(pushes().map(({ reply_to, reply_part }) => [reply_to, reply_part]), [['album', '1:1:2']])
})
