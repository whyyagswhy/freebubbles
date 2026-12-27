import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { openDatabase, savedFile } from '../src/data.js'
import { openProvider } from '../src/provider.js'
import { invoke, tools } from '../src/tools.js'
import { cli, liveFixture } from './support.js'

const friend = 'mailto:friend@example.invalid'
const heic = readFileSync('test/photo.heic')
const other = Buffer.from('another photo')
const time = '2025-02-01T00:00:00Z'
const md5 = bytes => createHash('md5').update(bytes).digest('hex')
const has = bytes => ({ bytes: Buffer.from(bytes).toString('base64') })
const listed = (record, data) => ({ id: 'guid-1', record, name: 'IMG_1.HEIC', mime: 'image/heic', uti: 'public.heic', size: heic.length, ...data })
const old = listed('old')
const good = listed('good', { md5: md5(heic) })
const photo = { id: 'photo', chat: 'direct', sender: friend, time, text: 'look', files: [{ id: 'guid-1', part: 0 }] }

// Each command here is a process of its own, so everything between two calls survives a restart.
function box(t) {
  const home = liveFixture(t)
  process.env.FAKE_ICLOUD = join(home, 'cloud.json')
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  let known = {}
  const cloud = change => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify(known = {
    chats: [{ id: friend, keys: ['direct'], members: [friend] }], messages: [], files: [], downloads: {}, ...known, ...change }))
  cloud({})
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const asked = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(request => request.method === 'history-download').map(request => Object.keys(request.files)[0])
  let n = 0
  return {
    home, cloud, asked,
    imports: (change, ...args) => { cloud(change); return cli('history', 'import', ...args) },
    save: (message = 'photo') => {
      const result = cli('download', message, '--out', join(home, `saved-${++n}.heic`))
      return result.error ? result.error : readFileSync(result.path)
    },
    // What stays when iCloud gives nothing any more.
    offline: () => cloud({ downloads: {} })
  }
}

const bubbles = () => cli('read', friend).messages.filter(message => message.files?.length)
  .map(({ id, files }) => [id, files.map(file => [file.name, file.part])])
const oneBubble = [['photo', [['IMG_1.HEIC', 0]]]]

async function agent(t) {
  const client = new Client({ name: 'agent', version: '1' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'inherit' }))
  return (name, input) => client.callTool({ name, arguments: input })
}

test('a photo opens from a better record that iCloud lists later, also after the old one comes back', t => {
  const { imports, save, asked, cloud } = box(t)
  assert.equal(imports({ messages: [photo], files: [old] }).imported_messages, 1)
  assert.equal(save().reason, 'no_asset')

  // Only the new record is listed, so the message itself does not come again.
  imports({ messages: [], files: [good], downloads: { good: has(heic) } })
  imports({ files: [old] })
  assert.deepEqual(save(), heic)
  assert.deepEqual(bubbles(), oneBubble)

  imports({ messages: [photo], files: [good, old] })
  const before = asked().length
  assert.deepEqual(save(), heic)
  assert.deepEqual(asked().slice(before), ['good'])
  assert.deepEqual(bubbles(), oneBubble)
  cloud({ downloads: { old: { reason: 'no_record' }, good: { reason: 'http:status_503' } } })
  assert.equal(save().reason, 'http:status_503')
  cloud({ downloads: { good: has(heic) } })
  assert.deepEqual(save(), heic)
})

test('an import with files gets the photo from the better record and keeps it', t => {
  const { home, imports, save, asked, offline } = box(t)
  const first = imports({ messages: [photo], files: [listed('old', { size: 1 })] }, '--attachments')
  assert.deepEqual([first.downloaded_attachments, first.failed_attachments], [0, 1])
  const second = imports({ files: [good], downloads: { good: has(heic) } }, '--attachments')
  assert.deepEqual([second.downloaded_attachments, second.failed_attachments], [1, 0])
  const before = asked().length
  const third = imports({ files: [old] }, '--attachments')
  assert.deepEqual([third.downloaded_attachments, third.failed_attachments], [0, 0])
  offline()
  assert.deepEqual(save(), heic)
  assert.equal(asked().length, before)
  assert.equal(readdirSync(join(home, 'openbubbles/attachments')).length, 1)
  assert.deepEqual(bubbles(), oneBubble)
})

test('an agent sees and saves the photo from the better record', { timeout: 30000 }, async t => {
  const { imports } = box(t)
  imports({ messages: [photo], files: [old] })
  imports({ files: [good], downloads: { good: has(heic) } })
  imports({ files: [old] })
  const call = await agent(t)
  const seen = await call('view_photo', { message: 'photo' })
  assert.equal(seen.content[1]?.type, 'image', seen.content[0].text)
  const saved = JSON.parse((await call('save_attachment', { message: 'photo' })).content[0].text)
  assert.deepEqual(readFileSync(saved.path), heic)
})

test('a catch-up without files keeps a better record that an older version already had in its list', async t => {
  const { imports, save, cloud } = box(t)
  imports({ messages: [photo], files: [old] })
  imports({ files: [good, { ...listed('else'), id: 'guid-2' }] })
  const db = openDatabase('openbubbles')
  db.exec('DROP TABLE import_records')
  db.close()
  cloud({ files: [], downloads: { good: has(heic), else: has(other) } })
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  await provider.syncHistory({ changes: true })
  assert.deepEqual(save(), heic)
})

test('only a record of the same file that passes its checksum replaces the old one', t => {
  const { home, imports, save, asked, cloud } = box(t)
  imports({ messages: [photo], files: [old] })
  imports({ files: [{ ...listed('else'), id: 'guid-2' }, listed('moved')], downloads: { else: has(other), moved: has(other) } })
  imports({ files: [{ ...listed('moved'), id: 'guid-2' }] })
  assert.equal(save().reason, 'no_asset')
  assert.deepEqual(asked(), ['old'])

  imports({ files: [good], downloads: { good: has(other), else: has(other) } })
  assert.equal(save().reason, 'no_asset')
  assert.equal(cli('history', 'import', '--attachments').downloaded_attachments, 0)
  assert.equal(existsSync(join(home, 'saved-2.heic')), false)
  assert.deepEqual(asked(), ['old', 'old', 'good', 'old', 'good'])
  cloud({ downloads: { good: has(heic) } })
  assert.deepEqual(save(), heic)
})

test('a lost connection does not make an import ask for the other records', t => {
  const { imports, save, asked } = box(t)
  imports({ messages: [photo], files: [old] })
  imports({ files: [good], downloads: { old: { reason: 'too_many_requests' }, good: has(heic) } }, '--attachments')
  assert.equal(save().reason, 'too_many_requests')
  assert.deepEqual(asked(), ['old', 'old'])
})

test('bytes that a killed download left behind are not taken for the photo', t => {
  const { home, imports, save } = box(t)
  imports({ messages: [photo], files: [old] }, '--attachments')
  const folder = join(home, 'openbubbles/attachments')
  for (const record of ['old', 'good']) writeFileSync(savedFile(folder, record), heic.subarray(0, 100))
  imports({ files: [listed('good')] })
  assert.equal(save().reason, 'no_asset')
  imports({ downloads: { good: has(heic) } }, '--attachments')
  assert.deepEqual(save(), heic)
})

const from = { sender: friend, members: [friend], isGroup: false, time: '2026-01-02T00:00:00Z' }
const unsend = { ...from, event: 'unsend', id: 'gone', target: 'photo', part: 0 }
const live = { ...from, event: 'message', id: 'photo', service: 'imessage', time, parts: [
  { type: 'attachment', idx: 0, name: 'IMG_1.HEIC', mime: 'image/heic', uti: 'public.heic', size: other.length, source: { inline: other.toString('base64') } }] }

async function receiver(t) {
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  return provider
}

test('a better record does not bring back a photo that was unsent', async t => {
  const { imports, asked } = box(t)
  imports({ messages: [photo], files: [old] })
  const provider = await receiver(t)
  await provider.receive(unsend)
  for (const args of [[], ['--attachments']]) {
    imports({ files: [good], downloads: { good: has(heic) } }, ...args)
    assert.equal(cli('download', 'photo').error.code, 'unknown_attachment')
  }
  assert.deepEqual(asked(), [])
  assert.deepEqual(cli('message', 'photo').files ?? [], [])
})

for (const [change, event] of [['is unsent', unsend], ['arrives live', live]]) {
  for (const way of ['an import', 'a save']) {
    test(`a photo that ${change} while ${way} fetches the better record stays as it became`, async t => {
      const { home, imports } = box(t)
      imports({ messages: [photo], files: [old] })
      imports({ files: [good], downloads: { good: has(heic) } })
      const provider = await receiver(t)
      const call = provider.engine.call.bind(provider.engine)
      const rows = () => provider.db.prepare('SELECT source, state, digest FROM attachments').all().map(row => ({ ...row }))
      let became
      provider.engine.call = async (method, params, ...rest) => {
        if (method === 'history-download' && params.files.good) {
          await provider.receive(event)
          became = rows()
        }
        return call(method, params, ...rest)
      }
      if (way === 'an import') {
        const result = await provider.syncHistory({ attachments: true })
        assert.deepEqual([result.downloaded_attachments, result.failed_attachments], [0, 0])
      } else await provider.saveAttachment({ ...provider.locate('photo'), out: join(home, 'asked-before.heic') })
      assert.ok(became)
      assert.deepEqual(rows(), became)
      assert.equal(became.length, event === live ? 1 : 0)
      const saved = cli('download', 'photo', '--out', join(home, 'after.heic'))
      if (event === live) assert.deepEqual(readFileSync(saved.path), other)
      else assert.equal(saved.error.code, 'unknown_attachment')
    })
  }
}

test('an import keeps and counts only the photos still needed when a download finishes', async t => {
  const { home, cloud, save, offline } = box(t)
  const records = ['gone', 'missing', 'existing', 'shared']
  const messages = records.map(id => ({ ...photo, id, files: [id] }))
  cloud({ messages: [...messages, { ...photo, id: 'kept', files: ['shared'] }],
    files: records.map(id => listed(id, { id })), downloads: { gone: has(heic), existing: has(heic), shared: has(heic) } })
  const folder = join(home, 'openbubbles/attachments')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(savedFile(folder, 'existing'), other)
  const provider = await receiver(t)
  const call = provider.engine.call.bind(provider.engine)
  provider.engine.call = async (method, params, ...rest) => {
    if (method === 'history-download') {
      const [target] = Object.keys(params.files)
      await provider.receive({ ...unsend, id: 'unsend ' + target, target })
    }
    return call(method, params, ...rest)
  }
  const result = await provider.syncHistory({ attachments: true })
  assert.deepEqual([result.downloaded_attachments, result.failed_attachments, readdirSync(folder).length], [1, 0, 2])
  assert.deepEqual(readFileSync(savedFile(folder, 'existing')), other)
  offline()
  assert.deepEqual(save('kept'), heic)
  assert.equal(save('gone').code, 'unknown_attachment')
})

// Ends the import after the engine wrote the file and before the store says so.
async function killImport(home, record, size) {
  const child = spawn('bin/freebubbles', ['--json', 'history', 'import', '--attachments'], { stdio: 'ignore' })
  const ended = once(child, 'exit')
  const path = savedFile(join(home, 'openbubbles/attachments'), record)
  const deadline = Date.now() + 30000
  while (statSync(path, { throwIfNoEntry: false })?.size !== size) {
    assert.ok(Date.now() < deadline && child.exitCode === null, 'the file did not arrive')
    await sleep(20)
  }
  child.kill('SIGKILL')
  assert.equal((await ended)[1], 'SIGKILL')
  return path
}
const attachments = () => {
  const db = openDatabase('openbubbles')
  try {
    return db.prepare('SELECT state, digest FROM attachments').all().map(row => ({ ...row }))
  } finally {
    db.close()
  }
}
const interrupted = [{ state: 'failed', digest: null }]
const silent = bytes => ({ ...has(bytes), silent: true })
const short = md5(heic).slice(0, 16)

test('a file that was complete when the import was killed opens after iCloud lost it', { timeout: 60000 }, async t => {
  const { home, cloud, imports, save, asked, offline } = box(t)
  cloud({ messages: [photo], files: [listed('old', { md5: short, size: 1 })], downloads: { old: silent(heic) } })
  await killImport(home, 'old', heic.length)
  assert.deepEqual(attachments(), interrupted)
  offline()
  const before = asked().length
  assert.deepEqual(save(), heic)
  const call = await agent(t)
  assert.equal((await call('view_photo', { message: 'photo' })).content[1]?.type, 'image')
  assert.deepEqual(readFileSync(JSON.parse((await call('save_attachment', { message: 'photo' })).content[0].text).path), heic)

  const counted = () => {
    const { downloaded_attachments, failed_attachments } = imports({}, '--attachments')
    return [downloaded_attachments, failed_attachments]
  }
  assert.deepEqual([counted(), counted()], [[1, 0], [0, 0]])
  assert.deepEqual(attachments(), [{ state: 'downloaded', digest: createHash('sha256').update(heic).digest('hex') }])
  assert.equal(statSync(savedFile(join(home, 'openbubbles/attachments'), 'old')).mode & 0o777, 0o600)
  assert.deepEqual(save(), heic)
  assert.equal(asked().length, before)
  assert.deepEqual(bubbles(), oneBubble)
})

test('a better record that was complete when the import was killed opens too', { timeout: 60000 }, async t => {
  const { home, cloud, imports, save, offline } = box(t)
  imports({ messages: [photo], files: [old] })
  cloud({ files: [good], downloads: { good: silent(heic) } })
  await killImport(home, 'good', heic.length)
  assert.deepEqual(attachments(), interrupted)
  offline()
  assert.deepEqual(save(), heic)
  const again = imports({ files: [old] }, '--attachments')
  assert.deepEqual([again.downloaded_attachments, again.failed_attachments], [1, 0])
  assert.deepEqual(save(), heic)
  assert.deepEqual(bubbles(), oneBubble)
})

for (const [name, file, bytes] of [
  ['part of the file', { md5: short }, heic.subarray(0, -1)],
  ['another file', { md5: short }, Buffer.alloc(heic.length, 1)],
  ['a file without a checksum', {}, heic],
  ['a file with a shorter checksum than iCloud makes', { md5: short.slice(0, 8) }, heic]
]) {
  test(`${name} that a killed import left is still refused`, { timeout: 60000 }, async t => {
    const { home, cloud, imports, save, offline } = box(t)
    cloud({ messages: [photo], files: [listed('old', file)], downloads: { old: silent(bytes) } })
    await killImport(home, 'old', bytes.length)
    offline()
    assert.equal(save().reason, 'no_asset')
    const again = imports({}, '--attachments')
    assert.deepEqual([again.downloaded_attachments, again.failed_attachments], [0, 1])
    assert.deepEqual(attachments(), interrupted)
    cloud({ downloads: { old: has(heic) } })
    assert.deepEqual(save(), heic)
  })
}

test('a file that a killed import left opens only for the file and checksum that iCloud lists now, and never through a link', { timeout: 60000 }, async t => {
  const { home, cloud, imports, save, offline } = box(t)
  const whole = listed('old', { md5: short })
  cloud({ messages: [photo], files: [whole], downloads: { old: silent(heic) } })
  const path = await killImport(home, 'old', heic.length)
  offline()
  for (const files of [[listed('old', { md5: md5(other) })], [listed('old')], [{ ...whole, id: 'guid-2' }]]) {
    imports({ files })
    assert.equal(save().reason, 'no_asset')
  }
  imports({ files: [whole] })
  const outside = join(home, 'outside')
  renameSync(path, outside)
  for (const link of [symlinkSync, linkSync]) {
    link(outside, path)
    assert.equal(save().reason, 'no_asset')
    assert.equal(imports({}, '--attachments').downloaded_attachments, 0)
    rmSync(path)
  }
  renameSync(outside, path)
  assert.deepEqual(save(), heic)

  const provider = await receiver(t)
  await provider.receive(unsend)
  assert.equal(cli('download', 'photo').error.code, 'unknown_attachment')
  assert.equal(imports({}, '--attachments').downloaded_attachments, 0)
})

// Made with Python and openssl from test/photo.heic, so that it does not repeat the code under test.
const key = Buffer.from([...Array(32).keys()]).toString('base64')
const signature = Buffer.from('81db514fd29904a564fdf1410f21d3657a670444e7', 'hex').toString('base64')
const variant = { signature, object: 'gone', url: 'https://files.example.invalid/gone', key, size: heic.length }
const expired = (...mmcs) => ({ ...live, parts: [{ ...live.parts[0], size: heic.length, source: { mmcs } }] })

async function thenLive(t, event) {
  const provider = await receiver(t)
  await provider.receive(event)
  provider.engine.close()
  process.env.FAKE_MISSING = 'gone'
}

test('a live copy can use a download that replaced an interrupted file while it arrived', async t => {
  const { home, cloud, save, offline } = box(t)
  cloud({ messages: [photo], files: [old], downloads: { old: has(heic) } })
  const folder = join(home, 'openbubbles/attachments')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(savedFile(folder, 'old'), heic.subarray(0, 100))
  const provider = await receiver(t)
  const call = provider.engine.call.bind(provider.engine)
  provider.engine.call = async (method, ...args) => {
    if (method === 'history-download') await provider.receive(expired(variant))
    return call(method, ...args)
  }
  const result = await provider.syncHistory({ attachments: true })
  assert.deepEqual([result.downloaded_attachments, result.failed_attachments], [0, 0])
  provider.engine.close()
  offline()
  process.env.FAKE_MISSING = 'gone'
  assert.deepEqual(save(), heic)
})

test('a saved photo still opens after a live copy of the same file that cannot be downloaded', { timeout: 60000 }, async t => {
  const { imports, save, asked, offline } = box(t)
  imports({ messages: [photo], files: [old], downloads: { old: has(heic) } }, '--attachments')
  offline()
  await thenLive(t, expired({ ...variant, size: 9, signature: 'c2ln' }, variant))
  const before = asked().length
  assert.deepEqual(save(), heic)
  const call = await agent(t)
  assert.equal((await call('view_photo', { message: 'photo' })).content[1]?.type, 'image')
  assert.deepEqual(readFileSync(JSON.parse((await call('save_attachment', { message: 'photo' })).content[0].text).path), heic)

  const again = imports({}, '--attachments')
  assert.deepEqual([again.downloaded_attachments, again.failed_attachments], [0, 0])
  assert.deepEqual(save(), heic)
  assert.equal(asked().length, before)
  assert.deepEqual(bubbles(), oneBubble)
})

test('a live copy that cannot be downloaded also gets the file that a killed import left', { timeout: 60000 }, async t => {
  const { home, cloud, save, offline } = box(t)
  cloud({ messages: [photo], files: [old], downloads: { old: silent(heic) } })
  await killImport(home, 'old', heic.length)
  offline()
  await thenLive(t, expired(variant))
  assert.deepEqual(save(), heic)
})

for (const [name, mmcs] of [
  ['with another signature', [{ ...variant, signature: Buffer.alloc(21, 0x81).toString('base64') }]],
  ['with another key', [{ ...variant, key: Buffer.alloc(32, 1).toString('base64') }]],
  ['with a key of another length', [{ ...variant, key: 'a2V5' }]],
  ['of another size', [{ ...variant, size: heic.length - 1 }]],
  ['that also has a larger version', [variant, { ...variant, signature: 'c2ln', size: heic.length + 1 }]]
]) {
  test(`a saved photo is not used for a live copy ${name}`, { timeout: 60000 }, async t => {
    const { imports, save } = box(t)
    imports({ messages: [photo], files: [old], downloads: { old: has(heic) } }, '--attachments')
    await thenLive(t, expired(...mmcs))
    assert.equal(save().code, 'download_failed')
  })
}

test('a saved photo that was changed, unsent or edited does not open for a live copy', { timeout: 60000 }, async t => {
  const { home, imports, save } = box(t)
  imports({ messages: [photo], files: [old], downloads: { old: has(heic) } }, '--attachments')
  await thenLive(t, expired(variant))
  const path = savedFile(join(home, 'openbubbles/attachments'), 'old')
  for (const bytes of [heic.subarray(0, -1), Buffer.alloc(heic.length, 1)]) {
    writeFileSync(path, bytes)
    assert.equal(save().code, 'download_failed')
  }
  writeFileSync(path, heic)
  assert.deepEqual(save(), heic)
  await thenLive(t, { ...from, event: 'edit', id: 'edited', target: 'photo', part: 0, parts: expired({ ...variant, signature: 'c2ln' }).parts })
  assert.equal(save().code, 'download_failed')
  await thenLive(t, unsend)
  assert.equal(cli('download', 'photo').error.code, 'unknown_attachment')
})

test('a card saves the photo that an import kept, also when a live copy that cannot be downloaded comes halfway', { timeout: 60000 }, async t => {
  const { imports, asked, offline } = box(t)
  imports({ messages: [photo], files: [old], downloads: { old: has(heic) } }, '--attachments')
  offline()
  const provider = await receiver(t)
  process.env.FAKE_MISSING = 'gone'
  const before = asked().length
  const call = (name, args) => invoke(provider, tools.find(tool => tool.name === name), args, { access: 'read', connection: 'app' })
  const { card: { draft } } = await call('show_file', { message: 'photo' })
  const { version } = await call('file_card_show', { draft })
  const first = await call('file_card_read', { draft, version, length: 100 })
  await provider.receive(expired(variant))
  const rest = await call('file_card_read', { draft, offset: 100, digest: first.digest })
  assert.deepEqual(Buffer.concat([first, rest].map(({ card }) => Buffer.from(card.data, 'base64'))), heic)
  assert.equal(asked().length, before)
  assert.equal(first.digest, createHash('sha256').update(heic).digest('hex'))
})
