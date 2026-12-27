import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { openProvider } from '../src/provider.js'
import { invoke, tools } from '../src/tools.js'
import { cli, liveFixture } from './support.js'

const friend = 'mailto:friend@example.invalid'
const heic = readFileSync('test/photo.heic')
const time = '2025-02-01T00:00:00Z'
const base64 = bytes => Buffer.from(bytes).toString('base64')
// macOS counts UTF-16 units, Linux counts bytes. Both stop at 255.
const size = name => process.platform === 'darwin' ? name.length : Buffer.byteLength(name)
const visible = folder => readdirSync(folder).filter(name => !name.startsWith('.')).sort()

async function agent(t) {
  const client = new Client({ name: 'agent', version: '1' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'inherit' }))
  return async input => JSON.parse((await client.callTool({ name: 'save_attachment', arguments: input })).content[0].text)
}

function folders(home) {
  const [downloads, photos] = ['downloads', 'photos'].map(name => join(realpathSync(home), name))
  mkdirSync(photos)
  return { downloads, photos }
}

// Files that iCloud lists. Each one is the only file of a message with the same ID.
function imported(t, files) {
  const home = liveFixture(t)
  process.env.FAKE_ICLOUD = join(home, 'cloud.json')
  const list = Object.entries(files)
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
    chats: [{ id: friend, keys: ['direct'], members: [friend] }],
    messages: list.map(([id]) => ({ id, chat: 'direct', sender: friend, time, files: [{ id: 'guid-' + id, part: 0 }] })),
    files: list.map(([id, { bytes = id, ...file }]) => ({ id: 'guid-' + id, record: id, size: bytes.length, ...file })),
    downloads: Object.fromEntries(list.map(([id, { bytes = id }]) => [id, { bytes: base64(bytes) }]))
  }))
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  assert.equal(cli('history', 'import').imported_messages, list.length)
  return folders(home)
}

// Files that arrive in a message, with their names as the sender chose them.
function received(t, files) {
  const home = liveFixture(t)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(Object.entries(files).map(([id, { video, bytes = id, ...file }]) => ({
    event: 'message', id, sender: friend, members: [friend], isGroup: false, service: 'imessage', time,
    parts: [{ mime: 'text/plain', uti: 'public.data', ...file, bytes }, ...video ? [{ ...video, mime: 'video/quicktime', uti: 'public.data', iris: true }] : []]
      .map(({ bytes, ...part }) => ({ type: 'attachment', idx: 0, size: bytes.length, source: { inline: base64(bytes) }, ...part }))
  }))))
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  return folders(home)
}

test('a file that iCloud lists without a name is saved under a plain name with the ending of its type', { timeout: 60000 }, async t => {
  const { downloads, photos } = imported(t, {
    jpeg: { mime: 'image/jpeg' }, again: { mime: 'image/jpeg' }, movie: { uti: 'com.apple.quicktime-movie' },
    vague: { mime: 'application/octet-stream', uti: 'com.adobe.pdf' }, unknown: { mime: '../../x', uti: '/etc/passwd' }, bare: {}
  })
  const save = await agent(t)
  const saves = [message => cli('download', message), message => save({ message }), message => cli('download', message, '--out', photos), message => save({ message, out: photos })]
  for (const [message, folder, first, second] of [
    ['jpeg', downloads, 'file.jpg', 'file-2.jpg'], ['again', downloads, 'file-3.jpg', 'file-4.jpg'], ['movie', downloads, 'file.mov', 'file-2.mov'],
    ['vague', downloads, 'file.pdf', 'file-2.pdf'], ['unknown', downloads, 'file', 'file-2'], ['bare', downloads, 'file-3', 'file-4'],
    ['jpeg', photos, 'file.jpg', 'file-2.jpg'], ['bare', photos, 'file', 'file-2']
  ]) {
    const [byCli, byAgent] = folder === downloads ? saves : saves.slice(2)
    for (const [way, name] of [[byCli, first], [byAgent, second]]) {
      const { path, ...result } = await way(message)
      assert.equal(path, join(folder, name), JSON.stringify(result))
      assert.equal(readFileSync(path, 'utf8'), message)
      assert.ok(!('name' in result))
    }
  }
})

test('an unnamed file keeps to the path that was asked for and to every rule for it', { timeout: 30000 }, async t => {
  const { downloads, photos } = imported(t, { jpeg: { mime: 'image/jpeg' } })
  const save = await agent(t)
  const chosen = join(photos, 'chosen')
  assert.equal(cli('download', 'jpeg', '--out', chosen).path, chosen)
  assert.equal((await save({ message: 'jpeg', out: 'trip/mine.png' })).path, join(downloads, 'trip/mine.png'))
  mkdirSync(join(photos, '.hidden'))
  for (const [out, code] of [[chosen, 'file_exists'], ['../file.jpg', 'unsafe_path'], [photos + '/../file.jpg', 'unsafe_path'],
    [join(photos, '.hidden'), 'unsafe_path'], [join(photos, 'missing') + '/', 'invalid_path'], [join(photos, '../openbubbles'), 'private_file']]) {
    assert.equal(cli('download', 'jpeg', '--out', out).error.code, code)
    assert.equal((await save({ message: 'jpeg', out })).error.code, code)
  }
  assert.equal(readFileSync(chosen, 'utf8'), 'jpeg')
  assert.deepEqual([visible(photos), visible(downloads)], [['chosen'], ['trip']])
})

test('an unnamed HEIC photo comes with its JPEG, and a save that stopped before the JPEG is finished', { timeout: 60000 }, t => {
  const { photos } = imported(t, { mime: { mime: 'image/heic', bytes: heic }, type: { uti: 'public.heic', bytes: heic } })
  for (const [message, n] of [['mime', ''], ['type', '-2']]) {
    const { path, jpeg, error } = cli('download', message, '--out', photos)
    assert.deepEqual([path, jpeg], [join(photos, 'file' + n + '.heic'), join(photos, 'file' + n + '.jpg')], JSON.stringify(error))
    assert.deepEqual(readFileSync(path), heic)
    assert.equal(readFileSync(jpeg).readUInt16BE(0), 0xffd8)
  }
  const half = join(photos, 'half')
  mkdirSync(half)
  writeFileSync(join(half, 'file.heic'), heic)
  assert.equal(cli('download', 'mime', '--out', half).jpeg, join(half, 'file.jpg'))
  assert.deepEqual(visible(half), ['file.heic', 'file.jpg'])
})

const family = '👨‍👩‍👧‍👦'
test('a name that is too long for the disk is cut between characters and keeps its ending', { timeout: 60000 }, async t => {
  const names = {
    ascii: 'a'.repeat(300) + '.txt', chinese: '漢'.repeat(300) + '.txt', emoji: 'x' + '😀'.repeat(200) + '.txt',
    joined: family.repeat(60) + '.txt', accents: 'e\u0301'.repeat(200) + '.txt', huge: 'b'.repeat(5000) + '.tar.gz',
    sentence: 'Mr. ' + 'c'.repeat(400), folders: '../../' + 'd'.repeat(300) + '/../' + 'f'.repeat(300) + '.txt'
  }
  const { downloads, photos } = received(t, Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { name }])))
  const save = await agent(t)
  const split = text => [...new Intl.Segmenter().segment(text)].map(({ segment }) => segment)
  for (const [message, name] of Object.entries(names)) {
    const wanted = name.split('/').at(-1)
    const ending = message === 'huge' ? '.gz' : message === 'sentence' ? '' : '.txt'
    for (const [folder, n, saved] of [[downloads, '', cli('download', message)], [photos, '', await save({ message, out: photos })], [photos, '-2', cli('download', message, '--out', photos)]]) {
      assert.ok(saved.path, message + ': ' + JSON.stringify(saved.error))
      const found = basename(saved.path)
      assert.equal(saved.path, join(folder, found))
      assert.ok(found.endsWith(n + ending), found)
      const stem = split(found.slice(0, found.length - (n + ending).length))
      const all = split(wanted)
      assert.deepEqual(stem, all.slice(0, stem.length))
      assert.ok(size(found) <= 255 && size(found) + size(all[stem.length]) > 255, 'as long as the disk allows')
      assert.equal(readFileSync(saved.path, 'utf8'), message)
      assert.equal(saved.name, name)
    }
  }
  assert.equal(visible(downloads).length, Object.keys(names).length)
})

test('a name that just fits is not changed, also in another script', t => {
  const fits = process.platform === 'darwin' ? 251 : 83
  const names = { ascii: 'a'.repeat(251) + '.txt', chinese: '漢'.repeat(fits) + '.txt', long_ending: 'a.' + 'b'.repeat(253), dots: 'v1.2.3 …' }
  const { photos } = received(t, Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { name }])))
  for (const [message, name] of Object.entries(names)) assert.equal(cli('download', message, '--out', photos).path, join(photos, name))
  assert.equal(cli('download', 'long_ending', '--out', photos).path, join(photos, 'a.' + 'b'.repeat(251) + '-2'))
})

test('a name without one character that fits, or with only spaces, gets the plain name', t => {
  const { photos } = received(t, { marks: { name: 'e' + '\u0301'.repeat(400) + '.txt' }, spaces: { name: '  ' }, empty: { name: '' }, dots: { name: '..' } })
  const saved = message => basename(cli('download', message, '--out', photos).path)
  assert.deepEqual(['marks', 'spaces', 'empty', 'dots'].map(saved), ['file.txt', 'file-2.txt', 'file-3.txt', 'file'])
})

// What the card hands to the app: a name for a disk that is not known here, and the bytes.
async function cardSaves(t) {
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  return async message => {
    const call = (name, args) => invoke(provider, tools.find(tool => tool.name === name), args, { access: 'read', connection: 'app' })
    const { name: told, card: { draft } } = await call('show_file', { message })
    const { name, type, version } = await call('file_card_show', { draft })
    const { card } = await call('file_card_read', { draft, version })
    assert.equal(told, name)
    assert.equal(Buffer.from(card.data, 'base64').toString(), message)
    return { name, type }
  }
}

test('a card saves an unnamed file under a plain name with the ending of its type', { timeout: 30000 }, async t => {
  imported(t, { jpeg: { mime: 'image/jpeg' }, movie: { uti: 'com.apple.quicktime-movie' }, bare: {}, marks: { name: '\u202E\n', mime: 'application/pdf' } })
  const save = await cardSaves(t)
  for (const [message, name, type] of [['jpeg', 'file.jpg', 'image/jpeg'], ['movie', 'file.mov', 'video/quicktime'], ['bare', 'file', 'application/octet-stream'], ['marks', 'file.pdf', 'application/pdf']])
    assert.deepEqual(await save(message), { name, type })
})

test('a card cuts a long name so that it fits on every disk with what a browser adds', { timeout: 30000 }, async t => {
  const names = { ascii: 'a'.repeat(300) + '.txt', chinese: '漢'.repeat(200) + '.txt', joined: family.repeat(60) + '.txt', sentence: 'Mr. ' + 'c'.repeat(400),
    folders: '../../' + 'd'.repeat(300) + '/../' + 'f'.repeat(300) + '.txt', fits: '漢'.repeat(75) + '.txt' }
  received(t, Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { name }])))
  const save = await cardSaves(t)
  for (const [message, wanted] of [['ascii', 'a'.repeat(226) + '.txt'], ['chinese', '漢'.repeat(75) + '.txt'], ['joined', family.repeat(9) + '.txt'],
    ['sentence', 'Mr. ' + 'c'.repeat(226)], ['folders', 'f'.repeat(226) + '.txt'], ['fits', names.fits]]) assert.equal((await save(message)).name, wanted)
})

test('the JPEG and the video of a photo with a long name are saved next to it', { timeout: 60000 }, t => {
  const video = { name: 'clip.MOV', bytes: 'movie' }
  const photo = { mime: 'image/heic', bytes: heic, video }
  const { photos } = received(t, { long: { ...photo, name: 'p'.repeat(300) + '.HEIC' }, plain: { ...photo, name: 'q'.repeat(255) } })
  const cut = (letter, end) => join(photos, letter.repeat(255 - end.length) + end)
  const places = ({ path, jpeg, video, error }) => error ?? [path, jpeg, video]
  assert.deepEqual(places(cli('download', 'long', '--out', photos)), [cut('p', '.HEIC'), join(photos, 'p'.repeat(250) + '.jpg'), join(photos, 'p'.repeat(250) + '.MOV')])
  assert.deepEqual(places(cli('download', 'plain', '--out', photos)), [cut('q', ''), cut('q', '.jpg'), cut('q', '.MOV')])
  const chosen = join(photos, 'r'.repeat(255))
  assert.deepEqual(places(cli('download', 'plain', '--out', chosen)), [chosen, cut('r', '.jpg'), cut('r', '.MOV')])
  assert.equal(cli('download', 'plain', '--out', chosen).error.code, 'file_exists')
  const half = join(photos, 'half')
  mkdirSync(half)
  writeFileSync(join(half, 'q'.repeat(255)), heic)
  assert.deepEqual(places(cli('download', 'plain', '--out', half)).map(path => basename(path)), ['q'.repeat(255), 'q'.repeat(251) + '.jpg', 'q'.repeat(251) + '.MOV'])
  assert.equal(visible(half).length, 3)

  const second = join(half, 'q'.repeat(253) + '-2')
  for (const out of [half, second]) {
    writeFileSync(second, heic)
    assert.deepEqual(places(cli('download', 'plain', '--out', out)), [second, join(half, 'q'.repeat(249) + '-2.jpg'), join(half, 'q'.repeat(249) + '-2.MOV')])
    assert.equal(visible(half).length, 6)
    for (const name of visible(half).filter(name => /-2/.test(name))) rmSync(join(half, name))
  }
})
