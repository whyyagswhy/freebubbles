import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { changeAccess, createKey, findConnection } from '../src/grants.js'
import { readOriginal, sweepOriginals } from '../src/originals.js'
import { OpenBubbles, openProvider } from '../src/provider.js'
import { remoteApplication } from '../src/server.js'
import { invoke, tools } from '../src/tools.js'
import { cli, isolate, liveFixture } from './support.js'

const friend = 'mailto:friend@example.invalid'
const cards = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } }
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const slow = { timeout: 120000 }
const most = 25 * 1024 ** 2

// The fake engine fills a file with the name of its object. That length does not divide the size of a part, so a part from a wrong place shows.
const object = 'pears-7'
const content = size => Buffer.alloc(size, object)
const file = (idx, name, mime, size) => ({ type: 'attachment', idx, name, mime, uti: 'public.data', size,
  source: { mmcs: [{ signature: 'c2ln', object, url: 'https://files.example.invalid/x', key: 'a2V5', size }] } })
const inline = (idx, name, mime, bytes) => ({ type: 'attachment', idx, name, mime, uti: 'public.data', size: bytes.length, source: { inline: bytes.toString('base64') } })
const frame = (event, id, data) => ({ event, id, sender: friend, members: [friend], isGroup: false, own: 'mailto:me@example.invalid', time: '2026-01-02T00:00:01Z', ...data })
const unsend = part => frame('unsend', `unsend-${part}`, { target: 'files', part, time: '2026-01-02T00:00:09Z' })
const heic = readFileSync('test/photo.heic')
const parts = [file(0, 'Été 夕日.JPG', 'image/jpeg', 5_000_000), file(1, 'lease.pdf', 'application/pdf', 740_000), file(2, 'trip.mov', 'video/quicktime', most),
  file(3, 'film.mov', 'video/quicktime', most + 1), inline(4, 'IMG_1.HEIC', 'image/heic', heic), inline(5, 'bill\u202Efdp.exe', 'application/octet-stream', Buffer.from('small'))]
const secret = /files\.example|c2ln|a2V5|https?:|\/(?:tmp|var|Users|home)\/|transfers/

async function remote(t, mode = 'live') {
  const home = mode === 'live' ? liveFixture(t) : isolate(t)
  if (mode === 'live') {
    process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
    process.env.FAKE_EVENTS = join(home, 'events.json')
    writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([frame('message', 'files', { service: 'imessage', parts })]))
    assert.ok(cli('setup', '--contacts', '--no-history').connected)
  }
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const origin = `http://127.0.0.1:${listener.address().port}`
  const folder = join(home, mode === 'live' ? 'openbubbles' : mode, 'transfers')
  const box = { home, folder, files: () => existsSync(folder) ? readdirSync(folder) : [] }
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
  box.end = (action, name = 'key') => changeAccess(box.provider.db, action, findConnection(box.provider.db, name))
  box.downloads = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').filter(line => JSON.parse(line).method === 'download').length
  box.key = async (access = 'read', name) => (await createKey(box.provider.db, { access, name })).key
  box.app = async (key, { capabilities = cards, version = 'legacy', request = fetch } = {}) => {
    const client = new Client({ name: 'app', version: '1' }, { versionNegotiation: { mode: version }, capabilities })
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { fetch: request, requestInit: { headers: { Authorization: `Bearer ${key}` } } }))
    t.after(() => client.close())
    const call = async (name, args = {}) => {
      const { content: [{ text }, ...more], _meta } = await client.callTool({ name, arguments: args })
      if (name.startsWith('file_card') || name === 'show_file') assert.deepEqual([more, secret.exec(text)], [[], null])
      return { ...JSON.parse(text), text, card: _meta?.['freebubbles/card'] }
    }
    const open = async part => {
      const shown = await call('show_file', { message: 'files', part })
      assert.equal(shown.error, undefined, shown.text)
      assert.ok(!shown.text.includes(shown.card.draft))
      return shown.card.draft
    }
    const read = async (draft, { from = 0, until = Infinity, digest } = {}) => {
      const found = []
      const { version, error } = await call('file_card_show', { draft })
      if (error) return { error }
      let at = from
      for (let size = Infinity; at < Math.min(size, until);) {
        const part = await call('file_card_read', { draft, offset: at, digest, version })
        if (part.error) return part
        if (part.state) continue
        assert.ok(part.text.length < 300, 'the model part of an answer has no bytes')
        found.push(Buffer.from(part.card.data, 'base64'))
        at += found.at(-1).length;
        ({ size, digest } = part)
      }
      return { digest, at, bytes: Buffer.concat(found) }
    }
    return { client, call, open, read }
  }
  return box
}

test('an app that shows cards can show a file with read access, and other apps keep the same tools', slow, async t => {
  const box = await remote(t, 'demo')
  const [reader, sender] = [await box.key('read', 'reader'), await box.key('send', 'sender')]
  for (const version of ['legacy', { pin: '2026-07-28' }]) {
    const { client, call } = await box.app(reader, { version })
    const { tools } = await client.listTools()
    const card = Object.fromEntries(tools.filter(tool => tool._meta?.ui).map(tool => [tool.name, tool]))
    assert.deepEqual(Object.keys(card), ['show_file', 'file_card_show', 'file_card_read'])
    assert.deepEqual(card.show_file._meta.ui.visibility, ['model'])
    assert.ok([card.file_card_show, card.file_card_read].every(tool => tool._meta.ui.visibility.join() === 'app'))
    assert.ok(Object.values(card).every(tool => tool.annotations.readOnlyHint))
    const { contents: [page] } = await client.readResource({ uri: card.show_file._meta.ui.resourceUri })
    assert.match(page.text, /^<!doctype html>.*ui\/download-file/s)
    assert.doesNotMatch(page.text, /<!--card-->|(?:src|href)=|https?:|fetch\(|resource_link|createObjectURL/)
    assert.match(client.getInstructions(), /call show_file/)
    assert.doesNotMatch(client.getInstructions(), /attach_file/)
    for (const name of ['file_card_show', 'file_card_read']) assert.equal((await call(name, { draft: 'x'.repeat(32) })).error.code, 'card_expired')

    const plain = await box.app(sender, { version, capabilities: {} })
    assert.ok((await plain.client.listTools()).tools.every(tool => !Object.hasOwn(card, tool.name)))
    assert.equal((await plain.call('show_file', { message: 'm1' })).error.code, 'unknown_tool')
    assert.doesNotMatch(plain.client.getInstructions(), /show_file/)
  }
})

test('show_file tells the model when the card can save the selected file', async t => {
  isolate(t)
  const provider = new OpenBubbles()
  t.after(() => provider.db.close())
  const video = { ...file(4, 'IMG_1.MOV', 'video/quicktime', 1000), iris: true }
  provider.record(frame('message', 'files', { service: 'imessage', parts: [...parts.slice(0, 5), video] }))
  const tool = tools.find(tool => tool.name === 'show_file')
  const show = part => invoke(provider, tool, { message: 'files', part }, { connection: 'app' })
  const large = await show(3)
  assert.match(large.next, /too large to save.*25 MiB/i)
  assert.doesNotMatch(large.next, /button/i)
  const exact = await show(2)
  assert.match(exact.next, /if .*app .*download/i)
  assert.doesNotMatch(exact.next, /too large|Live Photo/i)
  assert.match((await show(4)).next, /Live Photo.*without.*video/i)
})

test('a photo, a PDF and a 25 MiB file arrive byte for byte, and the model gets only a name and a size', { timeout: 300000 }, async t => {
  const box = await remote(t)
  let largest = 0
  const app = await box.app(await box.key(), { request: async (...args) => {
    const response = await fetch(...args)
    largest = Math.max(largest, (await response.clone().text()).length)
    return response
  } })
  for (const [part, calls] of [[0, 55], [1, 9], [2, 285]]) {
    const { name, size, mime } = parts[part]
    const shown = await app.call('show_file', { message: 'files', part })
    assert.deepEqual([shown.name, shown.size, shown.from, Object.keys(shown.card)], [name, size, 'A Friend', ['draft']])
    const { draft } = shown.card
    const about = await app.call('file_card_show', { draft })
    assert.deepEqual([about.name, about.type, about.size, about.photo, about.from, about.time, about.most],
      [name, mime, size, part === 0 || undefined, 'A Friend', '2026-01-02T00:00:01Z', most])
    const before = box.downloads()
    const { bytes, digest } = await app.read(draft)
    assert.equal(Math.ceil(size / about.part_size), calls)
    assert.ok(bytes.equals(content(size)))
    assert.equal(digest, sha256(bytes))
    assert.equal(box.downloads() - before, 1)
    await box.stop() // A new minute for the limit on calls.
    await box.start()
  }
  assert.ok(largest < 128 * 1024, String(largest))
  assert.ok(box.files().every(name => (statSync(join(box.folder, name)).mode & 0o777) === 0o600))
  assert.equal(statSync(box.folder).mode & 0o777, 0o700)

  const long = await app.open(3)
  assert.equal((await app.call('file_card_show', { draft: long })).size, most + 1)
  assert.equal((await app.call('file_card_read', { draft: long })).error.code, 'too_large')
  assert.equal((await app.call('file_card_show', { draft: await app.open(5) })).name, 'billfdp.exe')
})

test('a card works only for its own app and its own part, and no path or other message can be named', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key('send'))
  const other = await box.app(await box.key('send', 'other'))
  const draft = await app.open(1)
  await app.read(draft)
  for (const name of ['file_card_show', 'file_card_read']) assert.equal((await other.call(name, { draft })).error.code, 'card_expired')
  for (const more of [{ message: 'files' }, { part: 0 }, { path: '/etc/hosts' }, { out: '/tmp/x' }]) {
    assert.equal((await app.call('file_card_read', { draft, ...more })).error.code, 'invalid_input')
  }
  assert.equal((await app.call('show_file', { message: 'files', out: '/tmp/x' })).error.code, 'invalid_input')
  assert.equal((await app.call('show_file', { message: 'files', part: 9 })).error.code, 'unknown_attachment')
  assert.equal((await app.call('show_file', { message: 'none' })).error.code, 'unknown_message')
  assert.equal((await app.call('file_card_send', { draft, digest: sha256(''), people: sha256('') })).error.code, 'card_expired')
  const sending = (await app.call('attach_file', { to: 'A Friend' })).card.draft
  assert.equal((await app.call('file_card_read', { draft: sending })).error.code, 'card_expired')
})

test('a file that is unsent or replaced halfway gives no more bytes, and its copy is deleted', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const draft = await app.open(0)
  const { at, digest } = await app.read(draft, { until: 1 })
  assert.equal(box.files().length, 1)
  box.provider.record(unsend(0))
  assert.equal((await app.read(draft, { from: at, digest })).error.code, 'file_gone')
  assert.deepEqual(box.files(), [])
  assert.equal((await app.call('file_card_show', { draft })).error.code, 'file_gone')

  const next = await app.open(1)
  const first = await app.read(next, { until: 1 })
  box.provider.db.prepare("UPDATE attachments SET source=? WHERE message='files' AND part=1").run(JSON.stringify({ inline: Buffer.from('new').toString('base64') }))
  assert.equal((await app.read(next, { from: first.at, digest: first.digest })).error.code, 'file_changed')
  assert.equal((await app.read(next)).bytes.toString(), 'new')

  const unused = await app.open(4)
  await app.read(unused)
  assert.equal(box.files().length, 2)
  box.provider.record(unsend(4))
  await sweepOriginals(box.provider)
  assert.equal(box.files().length, 1)
})

// Another program that writes to the store, so that everything here that writes has to wait.
function busy(t, box) {
  const other = new DatabaseSync(box.provider.db.location())
  t.after(() => other.close())
  other.exec('BEGIN IMMEDIATE')
  return other
}

const reader = ({ provider }) => {
  const { connection } = provider.db.prepare('SELECT connection FROM originals').get()
  return args => readOriginal({ provider, connection }, { offset: 0, length: 1000, ...args })
}

test('a file that changes during the last step of an answer gives nothing', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const photo = await app.open(4)
  const read = reader(box)
  const { version } = await app.call('file_card_show', { draft: photo })
  await app.read(photo)
  const preview = read({ draft: photo, preview: true, version })
  await nextTurn()
  box.provider.record(unsend(4))
  await assert.rejects(preview, { code: 'file_gone' })

  const draft = await app.open(1)
  const { digest } = await app.read(draft)
  box.provider.db.prepare('UPDATE originals SET touched=touched-120000').run()
  const other = busy(t, box)
  const part = read({ draft, digest })
  await sleep(50)
  other.prepare("UPDATE attachments SET source=? WHERE message='files' AND part=1").run(JSON.stringify({ inline: Buffer.from('new').toString('base64') }))
  other.exec('COMMIT')
  await assert.rejects(part, { code: 'file_changed' })
})

test('a card never saves a file that was replaced after the card showed it', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const draft = await app.open(1)
  const read = reader(box)
  const { version } = await app.call('file_card_show', { draft })
  box.provider.db.prepare("UPDATE attachments SET name='other.txt', source=? WHERE message='files' AND part=1").run(JSON.stringify({ inline: Buffer.from('new').toString('base64') }))
  await assert.rejects(read({ draft, version }), { code: 'file_changed' })
  await assert.rejects(read({ draft }), { code: 'file_changed' })
  assert.deepEqual(box.files(), [])
  const now = await app.call('file_card_show', { draft })
  assert.deepEqual([now.name, (await app.read(draft)).bytes.toString()], ['other.txt', 'new'])
})

test('cleanup keeps a copy that is used while the cleanup waits', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  for (const part of [1, 4]) await app.read(await app.open(part))
  box.provider.db.prepare('UPDATE originals SET touched=touched-?').run(31 * 60000)
  const other = busy(t, box)
  const swept = sweepOriginals(box.provider)
  await sleep(50)
  other.prepare('UPDATE originals SET touched=? WHERE part=4').run(Date.now())
  other.exec('COMMIT')
  await swept
  assert.deepEqual(box.provider.db.prepare('SELECT part FROM originals WHERE digest IS NOT NULL').all().map(({ part }) => part), [4])
  assert.equal(box.files().length, 1)
})

test('a pause or removal halfway stops the file, and after a resume it goes on', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const draft = await app.open(0)
  const first = await app.read(draft, { until: 1 })
  await box.end('pause')
  const paused = await app.call('file_card_read', { draft, offset: first.at, digest: first.digest })
  assert.deepEqual([paused.error.code, paused.card], ['paused', undefined])
  await box.end('resume')
  const rest = await app.read(draft, { from: first.at, digest: first.digest })
  assert.ok(Buffer.concat([first.bytes, rest.bytes]).equals(content(5_000_000)))
  await box.end('remove')
  await assert.rejects(app.call('file_card_read', { draft }))
  await sweepOriginals(box.provider)
  assert.deepEqual([box.files(), box.provider.db.prepare('SELECT count(*) n FROM originals').get().n], [[], 0])
})

test('a restart, a lost copy or many cards do not stop a save, and copies do not pile up', slow, async t => {
  const box = await remote(t)
  const key = await box.key()
  let app = await box.app(key)
  const draft = await app.open(0)
  const first = await app.read(draft, { until: 1 })
  for (const change of [() => {}, () => rmSync(box.folder, { recursive: true }), () => writeFileSync(join(box.folder, box.files()[0]), 'half')]) {
    await box.stop()
    change()
    await box.start()
    app = await box.app(key)
    const rest = await app.read(draft, { from: first.at, digest: first.digest })
    assert.ok(Buffer.concat([first.bytes, rest.bytes]).equals(content(5_000_000)))
  }
  const age = minutes => box.provider.db.prepare('UPDATE originals SET touched=touched-?').run(minutes * 60000)
  await sweepOriginals(box.provider)
  assert.equal(box.files().length, 1)
  age(31)
  await sweepOriginals(box.provider)
  assert.deepEqual(box.files(), [])
  assert.equal((await app.read(draft)).digest, first.digest)

  const drafts = []
  for (let i = 0; i < 49; i++) drafts.push(await app.open(5))
  for (const other of drafts.slice(0, 6)) await app.read(other)
  assert.equal(box.files().length, 4)
  assert.equal((await app.call('file_card_show', { draft })).name, 'Été 夕日.JPG')
  await app.open(5)
  assert.equal((await app.call('file_card_show', { draft })).error.code, 'card_expired')
})

test('several calls share one download, and a failed download can be tried again', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const draft = await app.open(1)
  const before = box.downloads()
  const same = await Promise.all([app.read(draft), app.read(draft), app.read(draft)])
  assert.ok(same.every(({ bytes }) => bytes.equals(content(740_000))))
  assert.equal(box.downloads() - before, 1)

  await box.stop()
  process.env.FAKE_FAILURE = 'download_failed'
  await box.start()
  const failed = await app.open(0)
  assert.equal((await app.read(failed)).error.code, 'download_failed')
  assert.deepEqual([(await app.call('file_card_show', { draft: failed })).size, box.files().length], [5_000_000, 1])
  await box.stop()
  delete process.env.FAKE_FAILURE
  await box.start()
  assert.ok((await app.read(failed)).bytes.equals(content(5_000_000)))
})

test('a download that takes longer than one answer goes on, and a file that is unsent meanwhile is not kept', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const { withAttachment } = box.provider
  const gate = Promise.withResolvers()
  let runs = 0
  box.provider.withAttachment = async function (...args) {
    runs++
    await gate.promise
    return withAttachment.apply(this, args)
  }
  const draft = await app.open(1)
  const { version } = await app.call('file_card_show', { draft })
  assert.equal((await app.call('file_card_read', { draft, version })).state, 'downloading')
  const waiting = app.read(draft)
  await sleep(50)
  box.provider.record(unsend(1))
  gate.resolve()
  assert.equal((await waiting).error.code, 'file_gone')
  assert.deepEqual([runs, box.files()], [1, []])
})

test('a card that ends during its download leaves no copy', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const { withAttachment } = box.provider
  const gate = Promise.withResolvers()
  box.provider.withAttachment = async function (...args) {
    await gate.promise
    return withAttachment.apply(this, args)
  }
  const draft = await app.open(1)
  const { version } = await app.call('file_card_show', { draft })
  assert.equal((await app.call('file_card_read', { draft, version })).state, 'downloading')
  const waiting = app.read(draft)
  await sleep(50)
  await box.end('remove')
  await sweepOriginals(box.provider)
  gate.resolve()
  await waiting.catch(() => {})
  await sleep(500)
  assert.deepEqual([box.files(), box.provider.db.prepare('SELECT count(*) n FROM originals').get().n], [[], 0])
})

test('a photo has a small preview, also in HEIC, and the original stays HEIC', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key())
  const draft = await app.open(4)
  const { version } = await app.call('file_card_show', { draft })
  const { card: { image }, text } = await app.call('file_card_read', { draft, preview: true, version })
  assert.equal(image.mimeType, 'image/jpeg')
  assert.equal(Buffer.from(image.data, 'base64').readUInt16BE(), 0xffd8)
  assert.ok(image.data.length < 140000 && text.length < 100)
  assert.ok((await app.read(draft)).bytes.equals(heic))
  const lease = await app.open(1)
  assert.equal((await app.call('file_card_read', { draft: lease, preview: true, version: (await app.call('file_card_show', { draft: lease })).version })).error.code, 'not_a_photo')
})

test('a file that a search finds, and one that was just sent from a card, can be shown and saved', slow, async t => {
  const box = await remote(t)
  const app = await box.app(await box.key('send'))
  const { messages: [found] } = await app.call('search_messages', { query: 'lease', has: 'file' })
  const { part } = found.files.find(item => item.name === 'lease.pdf')
  const { card: { draft } } = await app.call('show_file', { message: found.id, part })
  assert.ok((await app.read(draft)).bytes.equals(content(740_000)))

  // The fake engine gives back what the source of a sent file says, so its length is what this can check.
  const bytes = Buffer.from('signed')
  const digest = sha256(bytes)
  const sending = (await app.call('attach_file', { to: 'A Friend' })).card.draft
  const { people } = await app.call('file_card_status', { draft: sending })
  await app.call('file_card_upload', { draft: sending, digest, name: 'signed.pdf', size: bytes.length, offset: 0, data: bytes.toString('base64') })
  const sent = await app.call('file_card_send', { draft: sending, digest, people })
  assert.equal(sent.state, 'sent')
  const { message } = await app.call('get_request', { request_id: sent.request_id })
  const shown = await app.call('show_file', { message })
  assert.deepEqual([shown.name, shown.from], ['signed.pdf', 'me'])
  assert.equal((await app.read(shown.card.draft)).bytes.length, bytes.length)
  assert.equal((await app.call('file_card_status', { draft: sending })).state, 'sent')
})

test('demo mode shows and saves a file that was sent there', slow, async t => {
  const box = await remote(t, 'demo')
  const app = await box.app(await box.key('ask'))
  const path = join(box.home, 'note.txt')
  writeFileSync(path, 'pears')
  const { chat, message } = box.provider.simulate({ kind: 'send', chat: undefined, address: 'sam', files: [box.provider.stage(path)] })
  assert.ok(chat)
  const { card: { draft } } = await app.call('show_file', { message })
  assert.deepEqual([(await app.call('file_card_show', { draft })).from, (await app.read(draft)).bytes.toString()], [undefined, 'pears'])
})
