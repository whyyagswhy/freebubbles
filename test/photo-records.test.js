import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { openDatabase, savedFile } from '../src/data.js'
import { openProvider } from '../src/provider.js'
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
