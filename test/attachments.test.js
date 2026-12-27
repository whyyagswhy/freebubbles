import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { check } from '../src/data.js'
import { openProvider } from '../src/provider.js'
import { invoke, tools } from '../src/tools.js'
import { cli, connect, liveFixture, service, stored } from './support.js'

const friend = 'mailto:friend@example.invalid'
const when = n => new Date(Date.UTC(2026, 0, 2, 0, 0, n)).toISOString()
const picture = {
  type: 'attachment', idx: 2, name: 'map.png', mime: 'image/png', uti: 'public.png', size: 4,
  source: { mmcs: [
    { signature: 'c2ln', object: 'small', url: 'https://files.example.invalid/small', key: 'a2V5', size: 3 },
    { signature: 'c2ln', object: 'large', url: 'https://files.example.invalid/large', key: 'a2V5', size: 9 }] }
}
const note = {
  type: 'attachment', idx: 4, name: 'note.txt', mime: 'text/plain', uti: 'public.plain-text', size: 5,
  source: { inline: 'cGVhcnM=' }
}
const huge = { ...picture, idx: 6, name: 'huge.bin', size: 200 * 1024 ** 2,
  source: { mmcs: [{ ...picture.source.mmcs[0], size: 200 * 1024 ** 2 }] } }
const gone = { type: 'attachment', idx: 7, name: 'gone.png', mime: 'image/png', uti: 'public.png', size: 1, source: { inline: 'eA==' } }
const frames = [
  { event: 'message', id: 'files', sender: friend, members: [friend], isGroup: false, service: 'imessage', time: when(1),
    parts: [picture, { type: 'text', idx: 3, text: 'Look' }, note, huge, gone] },
  { event: 'unsend', id: 'unsend-gone', sender: friend, members: [friend], isGroup: false, time: when(2), target: 'files', part: 7 }
]
const leaks = /"(?:source|key|url|signature|inline|upload)"|c2ln|a2V5|cGVhcnM=|files\.example\.invalid/

function fixture(t) {
  const home = liveFixture(t)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(frames))
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  return home
}

const requests = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line))
const save = (part, out) => cli('download', 'files', '--part', String(part), '--out', out)

test('download saves MMCS and inline attachments with private permissions and no pointers in output', t => {
  const home = fixture(t)
  const mapped = save(2, join(home, 'map.png'))
  assert.deepEqual({ ...mapped, mode: undefined }, {
    mode: undefined, name: 'map.png', mime: 'image/png', size: 9, path: join(realpathSync(home), 'map.png') })
  assert.equal(readFileSync(join(home, 'map.png'), 'utf8'), 'largelarg')
  assert.equal(lstatSync(join(home, 'map.png')).mode & 0o777, 0o600)
  const text = save(4, join(home, 'note.txt'))
  assert.equal(text.size, 5)
  assert.equal(readFileSync(join(home, 'note.txt'), 'utf8'), 'pears')
  for (const output of [mapped, text, cli('message', 'files')]) assert.doesNotMatch(JSON.stringify(output), leaks)
  const files = cli('message', 'files').files
  assert.deepEqual(files.map(file => file.part), [2, 4, 6])
  const sent = requests().filter(request => request.method === 'download')
  assert.deepEqual(sent.map(request => Object.keys(request.source)), [['mmcs'], ['inline']])
  assert.ok(sent.every(request => request.limit === 100 * 1024 ** 2 && request.path.startsWith('/')))
  assert.ok(sent.every(request => !existsSync(request.path)))
})

test('download refuses traversal, overwrites, unsafe folders, unknown, retracted and oversized parts', t => {
  const home = fixture(t)
  const refuse = (code, part, out) => assert.equal(save(part, out).error.code, code)
  refuse('invalid_path', 2, join(home, 'missing', 'map.png'))
  refuse('invalid_path', 2, 'back\\slash')
  writeFileSync(join(home, 'taken.png'), 'keep')
  refuse('file_exists', 2, join(home, 'taken.png'))
  assert.equal(readFileSync(join(home, 'taken.png'), 'utf8'), 'keep')
  symlinkSync(join(home, 'taken.png'), join(home, 'link.png'))
  refuse('file_exists', 2, join(home, 'link.png'))
  refuse('unknown_attachment', 9, join(home, 'none.png'))
  refuse('unknown_attachment', 7, join(home, 'gone.png'))
  refuse('too_large', 6, join(home, 'huge.bin'))
  assert.equal(cli('download', 'missing', '--part', '2', '--out', join(home, 'x')).error.code, 'unknown_message')
  assert.equal(cli('download', 'files', '--part=-1', '--out', join(home, 'x')).error.code, 'invalid_input')
  process.env.FAKE_FAILURE = 'download_failed'
  refuse('download_failed', 2, join(home, 'failed.png'))
  assert.ok(!existsSync(join(home, 'failed.png')))
  assert.deepEqual(readdirSync(home).filter(name => /png|bin|escape/.test(name)).sort(), ['link.png', 'taken.png'])
  delete process.env.FAKE_FAILURE
  refuse('unsafe_path', 2, `${home}/a/../escape.png`)
  refuse('unsafe_path', 2, '../escape.png')
  refuse('invalid_path', 2, join(home, 'missing') + '/')
})

test('download into an existing folder keeps the name of the file and never replaces one', t => {
  const home = fixture(t)
  const folder = join(realpathSync(home), 'photos')
  mkdirSync(folder)
  assert.equal(save(2, folder).path, join(folder, 'map.png'))
  assert.equal(save(2, folder + '/').path, join(folder, 'map-2.png'))
  mkdirSync(join(home, '.hidden'))
  assert.equal(save(2, join(home, '.hidden')).error.code, 'unsafe_path')
  assert.equal(save(2, join(home, 'openbubbles')).error.code, 'private_file')
  assert.deepEqual(readdirSync(folder), ['map-2.png', 'map.png'])
})

test('a save that is killed halfway leaves nothing under the name of the file, and the same command then saves it', t => {
  const home = fixture(t)
  const folder = join(realpathSync(home), 'photos')
  mkdirSync(folder)
  const killer = `import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    fs.copyFileSync = (from, to) => {
      const bytes = fs.readFileSync(from)
      fs.writeFileSync(to, bytes.subarray(0, bytes.length >> 1), { flag: 'wx' })
      process.kill(process.pid, 'SIGKILL')
    }
    syncBuiltinESMExports()`
  const out = join(folder, 'map.png')
  const killed = spawnSync('bin/freebubbles', ['--json', 'download', 'files', '--part', '2', '--out', out], {
    timeout: 10000, env: { ...process.env, NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(killer)}` } })
  assert.equal(killed.signal, 'SIGKILL')
  assert.deepEqual(readdirSync(folder).filter(name => !name.startsWith('.')), [])
  assert.equal(save(2, out).path, out)
  assert.equal(readFileSync(out, 'utf8'), 'largelarg')
})

test('a save never replaces a file that appears during the download, also on a disk without hard links', { timeout: 15000 }, async t => {
  const home = fixture(t)
  const folder = join(realpathSync(home), 'photos')
  mkdirSync(folder)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const save = out => invoke(provider, tools.find(tool => tool.name === 'save_attachment'), { message: 'files', part: 2, out }, { local: true })
  const call = provider.engine.call.bind(provider.engine)
  t.after(syncBuiltinESMExports)
  for (const disk of ['usual', 'plain']) {
    if (disk === 'plain') {
      t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('No hard links.'), { code: 'ENOTSUP' }) })
      syncBuiltinESMExports()
    }
    const free = join(folder, `${disk}.png`)
    assert.equal((await save(free)).path, free)
    assert.equal(readFileSync(free, 'utf8'), 'largelarg')
    assert.equal(lstatSync(free).mode & 0o777, 0o600)
    const taken = join(folder, `${disk}-taken.png`)
    provider.engine.call = async (...args) => {
      const result = await call(...args)
      writeFileSync(taken, 'keep')
      return result
    }
    await assert.rejects(save(taken), { code: 'file_exists' })
    provider.engine.call = call
    assert.equal(readFileSync(taken, 'utf8'), 'keep')
  }
  assert.deepEqual(readdirSync(folder).sort(), ['plain-taken.png', 'plain.png', 'usual-taken.png', 'usual.png'])
})

// A disk without hard links. Once a save makes the file, appeared runs. A broken disk then fails every later step.
function plainDisk(t, { path, appeared = () => {}, broken = false, refusal = 'EPERM' }) {
  const fail = code => { throw Object.assign(new Error('Fake disk.'), { code }) }
  const names = ['openSync', 'writeSync', 'writeFileSync', 'copyFileSync', 'renameSync', 'linkSync']
  const steps = names.map(name => [name, fs[name]])
  let made = false
  for (const [name, step] of steps) {
    fs[name] = (...args) => {
      if (name === 'linkSync') fail(refusal)
      if (made && broken) fail('EIO')
      const result = step(...args)
      if (!made && existsSync(path)) {
        made = true
        appeared()
      }
      return result
    }
  }
  syncBuiltinESMExports()
  const restore = () => {
    for (const [name, step] of steps) fs[name] = step
    syncBuiltinESMExports()
    return made
  }
  t.after(restore)
  return restore
}

test('on a disk without hard links a save keeps a file that another program just put there, and reports an incomplete one', { timeout: 15000 }, async t => {
  const home = fixture(t)
  const folder = join(realpathSync(home), 'photos')
  mkdirSync(folder)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  provider.db.prepare("UPDATE attachments SET source=? WHERE message='files' AND part=4")
    .run(JSON.stringify({ ...note.source, video: { name: 'note.mov', size: 5, source: note.source } }))
  const tool = tools.find(tool => tool.name === 'save_attachment')
  const save = (out, part = 2) => invoke(provider, tool, { message: 'files', part, out }, { local: true }).catch(error => error)
  const { renameSync } = fs
  for (const broken of [false, true]) {
    const path = join(folder, `${broken}.png`)
    const theirs = join(home, 'theirs')
    writeFileSync(theirs, 'theirs')
    const restore = plainDisk(t, { path, broken, appeared: () => renameSync(theirs, path) })
    const saved = await save(path)
    assert.ok(restore(), 'the other program had its turn')
    assert.equal(existsSync(path) && readFileSync(path, 'utf8'), 'theirs')
    assert.equal(saved.code, broken ? 'save_incomplete' : undefined)
  }
  const stopped = plainDisk(t, { path: join(folder, 'note.mov'), broken: true })
  const half = await save(join(folder, 'note.txt'), 4)
  assert.ok(stopped())
  assert.equal(half.code, 'save_incomplete', 'a video that is only partly saved is not reported as a failed download')
  assert.equal(readFileSync(join(folder, 'note.txt'), 'utf8'), 'pears')
  const failing = plainDisk(t, { path: join(folder, 'failed.png'), refusal: 'EIO' })
  assert.equal((await save(join(folder, 'failed.png'))).code, 'EIO', 'another error is not taken for a disk without hard links')
  assert.equal(failing(), false)
  assert.deepEqual(readdirSync(folder).sort(), ['false.png', 'note.mov', 'note.txt', 'true.png'])
})

test('files never travel over HTTP, and local saves stay inside the downloads folder and return no pointers', { timeout: 15000 }, async t => {
  const home = fixture(t)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const { resource } = await service(t, { shared: provider })
  for (const scope of ['read', 'write']) {
    const { client, call } = await connect(t, resource, readFileSync(join(home, 'openbubbles', `${scope}.token`), 'utf8'))
    assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'save_attachment'))
    assert.equal((await call('save_attachment', { message: 'files', part: 2 })).result.error.code, 'unknown_tool')
    assert.match(client.getInstructions(), /files stay on the machine of the owner/)
    const { result } = await call('get_message', { message: 'files' })
    assert.ok(result.files.some(file => file.name === 'map.png' && file.part === 2 && file.size > 0))
    assert.doesNotMatch(JSON.stringify(result), leaks)
  }
  const save = out => invoke(provider, tools.find(tool => tool.name === 'save_attachment'), { message: 'files', part: 2, out }, { local: true })
  const file = join(realpathSync(home), 'downloads/nested/map.png')
  assert.deepEqual(await save('nested/map.png'), { name: 'map.png', mime: 'image/png', size: 9, path: file })
  assert.equal(readFileSync(file, 'utf8'), 'largelarg')
  assert.equal(lstatSync(file).mode & 0o777, 0o600)
  assert.equal(lstatSync(join(home, 'downloads/nested')).mode & 0o777, 0o700)
  for (const out of ['../escape.png', 'nested/../../escape.png']) await assert.rejects(save(out), { code: 'unsafe_path' })
  await assert.rejects(save('nested/map.png'), { code: 'file_exists' })
  const outside = join(home, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(home, 'downloads/link'))
  await assert.rejects(save('link/map.png'), { code: 'unsafe_path' })
  await assert.rejects(save('link/new/map.png'), { code: 'unsafe_path' })
  await assert.rejects(save('link'), { code: 'unsafe_path' })
  assert.equal((await save('nested')).path, join(realpathSync(home), 'downloads/nested/map-2.png'))
  assert.deepEqual(readdirSync(outside), [])
  assert.equal((await save('..photos/map.png')).path, join(realpathSync(home), 'downloads/..photos/map.png'))
})

test('send --file stages, uploads by token, pushes attachment parts and the sent files can be saved', async t => {
  const home = fixture(t)
  const first = join(home, 'a.png')
  const second = join(home, 'b.txt')
  writeFileSync(first, 'image bytes')
  writeFileSync(second, 'plain bytes')
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  const request = cli('send', friend, 'Here you go', '--file', first, '--file', second)
  assert.equal(request.state, 'needs_approval')
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  assert.deepEqual(provider.proposal(request.request_id).action.files, [
    { digest: digest('image bytes'), name: 'a.png', size: 11 }, { digest: digest('plain bytes'), name: 'b.txt', size: 11 }])
  await provider.connect()
  const accepted = await provider.decide(provider.proposal(request.request_id), true)
  assert.equal(accepted.state, 'accepted')
  const log = requests()
  const uploads = log.filter(entry => entry.method === 'upload')
  assert.deepEqual(uploads.map(({ name, mime, uti }) => ({ name, mime, uti })), [
    { name: 'a.png', mime: 'image/png', uti: 'public.png' }, { name: 'b.txt', mime: 'text/plain', uti: 'public.plain-text' }])
  assert.deepEqual(log.filter(entry => entry.method === 'upload-bytes').map(({ sha256, mode }) => [sha256, mode]),
    [[digest('image bytes'), 0o600], [digest('plain bytes'), 0o600]])
  assert.ok(uploads.every(entry => !existsSync(entry.path)))
  const [push] = log.filter(entry => entry.method === 'push')
  assert.deepEqual(push.parts.map(({ type, idx }) => [type, idx]), [['attachment', 0], ['attachment', 1], ['text', 2]])
  assert.ok(push.parts.slice(0, 2).every(part => /^[0-9a-f-]{36}$/.test(part.upload) && Object.keys(part).length === 3))
  assert.equal(push.parts[2].text, 'Here you go')
  const row = cli('message', accepted.result.message)
  assert.equal(row.text, 'Here you go')
  assert.deepEqual(row.files, [
    { name: 'a.png', mime: 'image/png', size: 11, part: 0 }, { name: 'b.txt', mime: 'text/plain', size: 11, part: 1 }])
  assert.doesNotMatch(JSON.stringify(row), leaks)
  const out = join(home, 'sent.png')
  assert.equal(cli('download', accepted.result.message, '--part', '0', '--out', out).size, 11)
  const only = cli('send', 'new@example.invalid', '--file', first)
  const { action } = provider.proposal(only.request_id)
  assert.deepEqual([action.kind, action.text], ['direct', undefined])
  const sentOnly = await provider.decide(provider.proposal(only.request_id), true)
  assert.deepEqual(requests().filter(entry => entry.method === 'push').at(-1).parts.map(part => part.type), ['attachment'])
  const last = stored(sentOnly.result.message)
  assert.deepEqual([last.chat, last.text], ['mailto:new@example.invalid', null])
})

test('sends refuse missing, oversized, unstaged and empty content, and a failed upload sends nothing', async t => {
  const home = fixture(t)
  const big = join(home, 'big.bin')
  writeFileSync(big, '')
  truncateSync(big, 25 * 1024 ** 2 + 1)
  assert.equal(cli('send', friend, '--file', join(home, 'missing.png')).error.code, 'invalid_file')
  assert.equal(cli('send', friend, '--file', big).error.code, 'invalid_file')
  assert.equal(cli('send', friend, '--file', home).error.code, 'invalid_file')
  assert.equal(cli('send', friend).error.code, 'invalid_input')
  const digest = 'f'.repeat(64)
  const small = join(home, 'small.png')
  writeFileSync(small, 'x')
  const request = cli('send', friend, '--file', small)
  process.env.FAKE_FAILURE = 'upload_failed'
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  assert.throws(() => provider.propose('send', { request_id: 'unstaged-1', chat: friend, files: [{ digest, name: 'x.png' }] }),
    { code: 'unknown_file' })
  await assert.rejects(provider.decide(provider.proposal(request.request_id), true), { code: 'upload_failed' })
  assert.equal(provider.proposal(request.request_id).state, 'failed')
  assert.ok(!requests().some(entry => entry.method === 'push'))
  assert.ok(!readdirSync(join(home)).includes('downloads'))
})

test('a send that fails after some uploads releases them in the engine', async t => {
  const home = fixture(t)
  const paths = ['one.png', 'two.png', 'three.png'].map(name => join(home, name))
  for (const path of paths) writeFileSync(path, path)
  process.env.FAKE_MISSING = 'three.png'
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const call = provider.engine.call.bind(provider.engine)
  const replies = []
  provider.engine.call = async (method, params) => {
    const result = await call(method, params)
    replies.push([method, result])
    return result
  }
  const propose = (id, list) => provider.propose('send', { request_id: id, chat: friend,
    files: list.map(path => { const { digest, name } = provider.stage(path); return { digest, name } }) })
  await assert.rejects(provider.decide(propose('partial-1', paths), true), { code: 'upload_failed' })
  assert.deepEqual(replies.map(([method]) => method), ['upload', 'upload', 'release-uploads'])
  assert.deepEqual(replies.at(-1)[1], { released: 2 })
  assert.deepEqual(requests().findLast(entry => entry.method === 'release-uploads').uploads,
    replies.slice(0, 2).map(([, { upload }]) => upload))
  assert.ok(!requests().some(entry => entry.method === 'push'))
  assert.equal((await provider.decide(propose('whole-1', paths.slice(0, 2)), true)).state, 'accepted')
  assert.equal(replies.at(-1)[0], 'push')
})

test('demo sends accept staged files and keep the 4 MiB limit', t => {
  const home = liveFixture(t)
  const demo = (...args) => cli('--mode', 'demo', ...args)
  const file = join(home, 'doc.txt')
  writeFileSync(file, 'hello')
  const request = demo('send', 'picnic', '--file', file)
  assert.equal(request.state, 'needs_approval')
  const provider = openProvider('demo')
  t.after(() => provider.db.close())
  assert.equal(provider.proposal(request.request_id).action.files[0].name, 'doc.txt')
  assert.equal(demo('send', 'picnic', 'x', '--file', join(home, 'nope')).error.code, 'invalid_file')
  const big = join(home, 'big.bin')
  writeFileSync(big, '')
  truncateSync(big, 5 * 1024 ** 2)
  assert.equal(demo('send', 'picnic', '--file', big).error.code, 'invalid_file')
  assert.equal(cli('--mode', 'offline', 'send', 'x', '--file', file).error.code, 'read_only')
  chmodSync(home, 0o700)
})

test('a Live Photo is one file that saves its photo, a JPEG and its video side by side', t => {
  const home = liveFixture(t)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  const file = (name, mime, body, data) => ({ type: 'attachment', idx: 0, name, mime, uti: 'public.data', size: body.length,
    source: { inline: Buffer.from(body).toString('base64') }, ...data })
  const event = (id, n, parts, data) => ({ event: 'message', id, sender: friend, members: [friend], isGroup: false, service: 'imessage', time: when(n), parts, ...data })
  const photo = readFileSync('test/photo.heic')
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([
    event('live', 1, [file('IMG_1.HEIC', 'image/heic', photo), file('IMG_1.MOV', 'video/quicktime', 'movie', { iris: true }),
      { type: 'text', idx: 1, text: 'Look' }]),
    event('lost', 2, [file('IMG_2.HEIC', 'image/heic', 'photo'), file('IMG_2.MOV', 'video/quicktime', 'x'.repeat(8), { iris: true,
      source: { mmcs: [{ ...picture.source.mmcs[0], object: 'gone-video' }] } })]),
    event('mms', 3, [file('smil.xml', 'application/smil', 'layout', { idx: null }), file('cat.jpg', 'image/jpeg', 'cat', { idx: null })], { service: 'sms' }),
    event('layout', 4, [file('deck.smil', 'application/smil', 'layout')])
  ]))
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  assert.deepEqual(cli('message', 'live').files, [{ part: 0, name: 'IMG_1.HEIC', mime: 'image/heic', size: photo.length, live_photo: true }])
  assert.deepEqual(cli('message', 'layout').files.map(({ name }) => name), ['deck.smil'])
  const folder = join(realpathSync(home), 'downloads')
  assert.deepEqual({ ...cli('download', 'live'), mode: undefined }, { mode: undefined, name: 'IMG_1.HEIC', mime: 'image/heic', size: photo.length,
    path: join(folder, 'IMG_1.HEIC'), jpeg: join(folder, 'IMG_1.jpg'), video: join(folder, 'IMG_1.MOV') })
  assert.deepEqual(readFileSync(join(folder, 'IMG_1.HEIC')), photo)
  assert.equal(readFileSync(join(folder, 'IMG_1.jpg')).readUInt16BE(0), 0xffd8)
  assert.equal(readFileSync(join(folder, 'IMG_1.MOV'), 'utf8'), 'movie')
  assert.equal(lstatSync(join(folder, 'IMG_1.jpg')).mode & 0o777, 0o600)
  assert.equal(cli('download', 'live').jpeg, join(folder, 'IMG_1-2.jpg'))
  process.env.FAKE_MISSING = 'gone-video'
  const half = cli('download', 'lost')
  assert.deepEqual([half.path, half.video], [join(folder, 'IMG_2.HEIC'), undefined])
  assert.match(half.problem, /video could not be downloaded/)
  assert.equal(half.jpeg, undefined)
  assert.deepEqual(cli('message', 'mms').files, [{ part: 1, name: 'cat.jpg', mime: 'image/jpeg', size: 3 }])
})

const heic = readFileSync('test/photo.heic')
const heicPart = (bytes, video) => [bytes, ...video ? [video] : []].map((body, i) => ({
  type: 'attachment', idx: 0, name: i ? 'IMG_1.MOV' : 'IMG_1.HEIC', mime: i ? 'video/quicktime' : 'image/heic', uti: 'public.data', size: body.length,
  ...(i && { iris: true }), source: { inline: Buffer.from(body).toString('base64') } }))

function photoFixture(t) {
  const home = liveFixture(t)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  const event = (id, n, parts) => ({ event: 'message', id, sender: friend, members: [friend], isGroup: false, service: 'imessage', time: when(n), parts })
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([
    event('photo', 1, heicPart(heic)), event('live', 2, heicPart(heic, 'movie')), event('unreadable', 3, heicPart('photo'))]))
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  const folder = join(realpathSync(home), 'photos')
  mkdirSync(folder)
  return { home, folder }
}

async function saver(t) {
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const tool = tools.find(tool => tool.name === 'save_attachment')
  return (out, message = 'photo') => invoke(provider, tool, { message, out }, { local: true })
}

const visible = folder => readdirSync(folder).filter(name => !name.startsWith('.')).sort()
const identity = path => {
  const { ino, mtimeMs, mode } = lstatSync(path)
  return { ino, mtimeMs, mode, bytes: readFileSync(path, 'latin1') }
}

// Ends the real command once the photo has its name, before or after the hidden copy beside it is removed.
function killAfterPhoto(moment, ...args) {
  const killer = `import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const { linkSync, copyFileSync } = fs
    const end = () => process.kill(process.pid, 'SIGKILL')
    let named = false
    fs.linkSync = (from, to) => {
      linkSync(from, to)
      named = true
      if (${moment === 'at once'}) end()
    }
    fs.copyFileSync = (...args) => named ? end() : copyFileSync(...args)
    syncBuiltinESMExports()`
  const killed = spawnSync('bin/freebubbles', ['--json', 'download', ...args], {
    timeout: 10000, env: { ...process.env, NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(killer)}` } })
  assert.equal(killed.signal, 'SIGKILL')
}

test('the same request finishes a HEIC photo whose save was killed before its JPEG, and keeps the photo that is there', { timeout: 60000 }, t => {
  const { home, folder } = photoFixture(t)
  const downloads = join(realpathSync(home), 'downloads')
  const cases = [
    ['at once', folder, ['--out', join(folder, 'trip.heic')], 'trip.heic', 'trip.jpg', 'file_exists'],
    ['before the JPEG', folder, ['--out', folder], 'IMG_1.HEIC', 'IMG_1.jpg', 'IMG_1-2.HEIC'],
    ['at once', downloads, [], 'IMG_1.HEIC', 'IMG_1.jpg', 'IMG_1-2.HEIC']
  ]
  for (const [moment, where, out, photo, jpeg, later] of cases) {
    const before = existsSync(where) ? visible(where) : []
    killAfterPhoto(moment, 'photo', ...out)
    const path = join(where, photo)
    const added = () => visible(where).filter(name => !before.includes(name))
    assert.deepEqual(added(), [photo])
    const original = identity(path)
    assert.deepEqual(cli('download', 'photo', ...out), { mode: 'live', name: 'IMG_1.HEIC', mime: 'image/heic', size: heic.length, path, jpeg: join(where, jpeg) })
    assert.deepEqual(identity(path), original)
    assert.deepEqual(added(), [photo, jpeg].sort())
    assert.equal(readFileSync(join(where, jpeg)).readUInt16BE(0), 0xffd8)
    const again = cli('download', 'photo', ...out)
    assert.equal(again.error?.code ?? again.path.split('/').at(-1), later, 'a finished photo is handled as before')
  }
})

test('a retry never takes another file for the photo and never replaces one', { timeout: 30000 }, async t => {
  const { home, folder } = photoFixture(t)
  const save = await saver(t)
  const changed = Buffer.from(heic)
  changed[changed.length >> 1] ^= 1
  const taken = join(folder, 'IMG_1.HEIC')
  const elsewhere = join(home, 'elsewhere.heic')
  writeFileSync(elsewhere, heic)
  const refused = out => assert.rejects(save(out), { code: 'file_exists' })
  for (const bytes of [changed, 'someone else', '']) {
    writeFileSync(taken, bytes)
    const before = identity(taken)
    await refused(taken)
    assert.deepEqual(identity(taken), before)
    assert.deepEqual(visible(folder), ['IMG_1.HEIC'])
  }
  rmSync(taken)
  symlinkSync(elsewhere, taken)
  await refused(taken)
  assert.deepEqual(visible(folder), ['IMG_1.HEIC'])
  rmSync(taken)
  execFileSync('mkfifo', [taken])
  await refused(taken)
  rmSync(taken)

  writeFileSync(taken, heic)
  writeFileSync(join(folder, 'IMG_1.jpg'), 'my own picture')
  await refused(taken)
  assert.deepEqual(visible(folder), ['IMG_1.HEIC', 'IMG_1.jpg'])

  writeFileSync(taken, changed)
  writeFileSync(join(folder, 'IMG_1-2.HEIC'), heic)
  const { path, jpeg } = await save(folder)
  assert.deepEqual([path, jpeg], [join(folder, 'IMG_1-2.HEIC'), join(folder, 'IMG_1-2.jpg')])
  assert.deepEqual(visible(folder), ['IMG_1-2.HEIC', 'IMG_1-2.jpg', 'IMG_1.HEIC', 'IMG_1.jpg'])
  assert.deepEqual(readFileSync(taken), changed)
  assert.equal(readFileSync(join(folder, 'IMG_1.jpg'), 'utf8'), 'my own picture')

  const named = join(folder, 'named.jpg')
  writeFileSync(named, heic)
  assert.equal((await save(named)).jpeg, join(folder, 'named-2.jpg'), 'a photo that was given the name of a JPEG is finished too')
  assert.deepEqual(readFileSync(named), heic)
  await refused(named)
})

test('a retry keeps the rules for folders, also when the same photo is there', { timeout: 30000 }, async t => {
  const { home } = photoFixture(t)
  const save = await saver(t)
  const trip = join(realpathSync(home), 'downloads/trip')
  mkdirSync(join(home, 'downloads'), { mode: 0o700 })
  mkdirSync(trip)
  writeFileSync(join(trip, 'IMG_1.HEIC'), heic)
  assert.equal((await save('trip/IMG_1.HEIC')).jpeg, join(trip, 'IMG_1.jpg'))
  for (const [name, code] of [['.hidden', 'unsafe_path'], ['openbubbles', 'private_file'], ['outside', 'unsafe_path', 'link']]) {
    const folder = join(home, name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'IMG_1.HEIC'), heic)
    if (name === 'outside') symlinkSync(folder, join(home, 'downloads/link'))
    const out = name === 'outside' ? 'link' : folder
    for (const path of [out, `${out}/IMG_1.HEIC`]) await assert.rejects(save(path), { code })
    assert.deepEqual(readdirSync(folder).filter(file => /IMG_1/.test(file)), ['IMG_1.HEIC'])
  }
})

test('a retry of a Live Photo adds what is missing and keeps a video that is already there', { timeout: 30000 }, async t => {
  const { folder } = photoFixture(t)
  const save = await saver(t)
  writeFileSync(join(folder, 'IMG_1.HEIC'), heic)
  const done = { path: join(folder, 'IMG_1.HEIC'), jpeg: join(folder, 'IMG_1.jpg'), video: join(folder, 'IMG_1.MOV') }
  const places = ({ path, jpeg, video }) => ({ path, jpeg, video })
  assert.deepEqual(places(await save(folder, 'live')), done)
  assert.equal(readFileSync(done.video, 'utf8'), 'movie')
  rmSync(done.jpeg)
  assert.deepEqual(places(await save(folder, 'live')), done)
  assert.deepEqual(visible(folder), ['IMG_1.HEIC', 'IMG_1.MOV', 'IMG_1.jpg'])
  rmSync(done.jpeg)
  writeFileSync(done.video, 'other')
  assert.deepEqual(places(await save(folder, 'live')), { ...done, video: join(folder, 'IMG_1-2.MOV') })
  assert.equal(readFileSync(done.video, 'utf8'), 'other')
})

test('when the JPEG cannot be made, a retry says so and makes no second photo', { timeout: 30000 }, async t => {
  const { folder } = photoFixture(t)
  const save = await saver(t)
  const path = join(folder, 'IMG_1.HEIC')
  assert.deepEqual(await save(folder, 'unreadable'), { name: 'IMG_1.HEIC', mime: 'image/heic', size: 5, path })
  for (const out of [folder, path]) {
    const { problem, ...saved } = await save(out, 'unreadable')
    assert.deepEqual(saved, { name: 'IMG_1.HEIC', mime: 'image/heic', size: 5, path })
    assert.match(problem, /JPEG/)
  }
  assert.deepEqual(visible(folder), ['IMG_1.HEIC'])
})

test('two clients that save the same HEIC photo at the same time each get their own', { timeout: 30000 }, async t => {
  const { folder } = photoFixture(t)
  const save = await saver(t)
  const both = await Promise.all([save(folder), save(folder)])
  assert.deepEqual(both.map(({ path, jpeg }) => [path, jpeg]).sort(), [
    [join(folder, 'IMG_1-2.HEIC'), join(folder, 'IMG_1-2.jpg')], [join(folder, 'IMG_1.HEIC'), join(folder, 'IMG_1.jpg')]])
})

test('asking again for a file after a client stopped waiting takes over the first save', { timeout: 30000 }, async t => {
  fixture(t)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const send = provider.engine.call.bind(provider.engine)
  let gate = Promise.withResolvers()
  let downloads = 0
  let refused = false
  provider.engine.call = async (method, params) => {
    if (method === 'download') {
      downloads++
      await gate.promise
      check(!refused, 'download_failed', 'No.')
    }
    return send(method, params)
  }
  const tool = tools.find(tool => tool.name === 'save_attachment')
  function ask(input = {}) {
    const client = new AbortController()
    const saved = invoke(provider, tool, { message: 'files', part: 2, ...input }, { local: true, signal: client.signal })
    saved.catch(() => {})
    return { leave: () => client.abort(), saved }
  }
  const release = () => gate.resolve()
  const hold = () => { gate = Promise.withResolvers(); downloads = 0 }

  const [first, second, third] = [ask(), ask(), ask({ part: 4 })]
  release()
  const names = (await Promise.all([first.saved, second.saved, third.saved])).map(({ path }) => path)
  assert.equal(new Set(names).size, 3, 'clients that still wait each get their own file')
  assert.equal(downloads, 3)

  hold()
  const slow = ask()
  slow.leave()
  const joined = ask()
  joined.leave()
  const last = ask()
  release()
  const { path } = await last.saved
  assert.equal(downloads, 1)
  assert.equal(readFileSync(path, 'utf8'), 'largelarg')
  assert.deepEqual(await slow.saved, await last.saved)
  assert.notEqual((await ask().saved).path, path, 'a new request after an answer saves a new copy')

  hold()
  const gone = ask({ out: 'gone.png' })
  gone.leave()
  release()
  const left = await gone.saved
  assert.deepEqual(await ask({ out: 'gone.png' }).saved, left, 'a save that finished for nobody is handed over')
  assert.equal(downloads, 1)
  assert.equal((await ask({ out: 'gone.png' }).saved.catch(error => error)).code, 'file_exists')

  const sameTime = path => {
    execFileSync('cp', ['-p', path, `${path}.time`])
    writeFileSync(path, 'LARGELARG')
    execFileSync('touch', ['-r', `${path}.time`, path])
  }
  for (const change of [path => rmSync(path), path => writeFileSync(path, 'something else'), sameTime]) {
    const lost = ask()
    lost.leave()
    const old = await lost.saved
    change(old.path)
    downloads = 0
    assert.equal(readFileSync((await ask().saved).path, 'utf8'), 'largelarg')
    assert.equal(downloads, 1, 'a file that was removed or changed is saved again')
  }

  hold()
  refused = true
  const failing = ask()
  failing.leave()
  const waiting = ask()
  release()
  assert.equal((await waiting.saved.catch(error => error)).code, 'download_failed')
  refused = false
  assert.equal((await ask().saved).size, 9, 'a failed save is not handed over')
  assert.equal(downloads, 2)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const abandoned = ask()
  abandoned.leave()
  const { path: early } = await abandoned.saved
  t.mock.timers.tick(119000)
  const claimed = await ask().saved
  assert.equal(claimed.path, early, 'a retry soon after the save gets it')
  const forgotten = ask()
  forgotten.leave()
  const { path: old } = await forgotten.saved
  t.mock.timers.tick(121000)
  assert.notEqual((await ask().saved).path, old, 'a much later request saves a new copy')
  assert.equal(readFileSync(old, 'utf8'), 'largelarg')
  t.mock.timers.reset()

  const unsent = ask({ part: 4 })
  unsent.leave()
  await unsent.saved
  provider.db.prepare("DELETE FROM attachments WHERE message='files' AND part=4").run()
  assert.equal((await ask({ part: 4 }).saved.catch(error => error)).code, 'unknown_attachment')
})

test('a cancelled photo that still waits is not downloaded, but a cancelled save is finished and handed over', { timeout: 15000 }, async t => {
  fixture(t)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const { engine } = provider
  const ask = (name, part) => {
    const client = new AbortController()
    const answer = invoke(provider, tools.find(tool => tool.name === name), { message: 'files', part }, { local: true, signal: client.signal })
    answer.catch(() => {})
    return { client, answer }
  }
  const busy = Promise.withResolvers()
  engine.pending.set(-1, busy)
  const view = ask('view_photo', 2)
  const save = ask('save_attachment', 4)
  view.client.abort()
  save.client.abort()
  const again = ask('save_attachment', 4)
  engine.pending.delete(-1)
  engine.idle.resolve()
  engine.idle = Promise.withResolvers()
  await assert.rejects(view.answer, { name: 'AbortError' })
  assert.deepEqual(await again.answer, await save.answer)
  assert.equal(readFileSync((await again.answer).path, 'utf8'), 'pears')
  assert.deepEqual(requests().filter(({ method }) => method === 'download').map(({ source }) => Object.keys(source)), [['inline']])
})

test('a photo that is removed while its video is still downloading is saved again', { timeout: 15000 }, async t => {
  fixture(t)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  provider.db.prepare("UPDATE attachments SET source=? WHERE message='files' AND part=4")
    .run(JSON.stringify({ ...note.source, video: { name: 'note.mov', size: 5, source: note.source } }))
  const send = provider.engine.call.bind(provider.engine)
  const reached = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let downloads = 0
  provider.engine.call = async (method, params) => {
    if (method === 'download' && ++downloads === 2) {
      reached.resolve()
      await gate.promise
    }
    return send(method, params)
  }
  const tool = tools.find(tool => tool.name === 'save_attachment')
  const client = new AbortController()
  const first = invoke(provider, tool, { message: 'files', part: 4 }, { local: true, signal: client.signal })
  client.abort()
  await reached.promise
  rmSync(join(realpathSync(process.env.FREEBUBBLES_HOME), 'downloads/note.txt'))
  gate.resolve()
  const lost = await first
  assert.ok(!existsSync(lost.path))
  const { path, video } = await invoke(provider, tool, { message: 'files', part: 4 }, { local: true, signal: new AbortController().signal })
  assert.equal(downloads, 4)
  assert.equal(readFileSync(path, 'utf8'), 'pears')
  assert.equal(readFileSync(video, 'utf8'), 'pears')
})
