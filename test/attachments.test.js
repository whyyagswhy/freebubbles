import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { openProvider } from '../src/provider.js'
import { cli, connect, liveFixture } from './support.js'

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
const save = (part, out) => cli('download', '--chat', friend, '--target', 'files', '--part', String(part), '--out', out)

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
  for (const output of [mapped, text, cli('message', '--chat', friend, '--target', 'files')]) assert.doesNotMatch(JSON.stringify(output), leaks)
  const files = cli('message', '--chat', friend, '--target', 'files').files
  assert.deepEqual(files.map(file => file.part), [2, 4, 6])
  const sent = requests().filter(request => request.method === 'download')
  assert.deepEqual(sent.map(request => Object.keys(request.source)), [['mmcs'], ['inline']])
  assert.ok(sent.every(request => request.limit === 100 * 1024 ** 2 && request.path.startsWith('/')))
  assert.ok(sent.every(request => !existsSync(request.path)))
})

test('download refuses traversal, overwrites, unsafe folders, unknown, retracted and oversized parts', t => {
  const home = fixture(t)
  const refuse = (code, part, out) => assert.equal(save(part, out).error.code, code)
  refuse('unsafe_path', 2, '../escape.png')
  refuse('unsafe_path', 2, `${home}/a/../escape.png`)
  refuse('invalid_path', 2, join(home, 'missing', 'map.png'))
  refuse('invalid_path', 2, home + '/')
  refuse('invalid_path', 2, 'back\\slash')
  writeFileSync(join(home, 'taken.png'), 'keep')
  refuse('file_exists', 2, join(home, 'taken.png'))
  assert.equal(readFileSync(join(home, 'taken.png'), 'utf8'), 'keep')
  symlinkSync(join(home, 'taken.png'), join(home, 'link.png'))
  refuse('file_exists', 2, join(home, 'link.png'))
  refuse('unknown_attachment', 9, join(home, 'none.png'))
  refuse('unknown_attachment', 7, join(home, 'gone.png'))
  refuse('too_large', 6, join(home, 'huge.bin'))
  assert.equal(cli('download', '--chat', friend, '--target', 'missing', '--part', '2', '--out', join(home, 'x')).error.code, 'unknown_attachment')
  assert.equal(cli('download', '--chat', friend, '--target', 'files', '--part=-1', '--out', join(home, 'x')).error.code, 'invalid_input')
  process.env.FAKE_FAILURE = 'download_failed'
  refuse('download_failed', 2, join(home, 'failed.png'))
  assert.ok(!existsSync(join(home, 'failed.png')))
  assert.deepEqual(readdirSync(home).filter(name => /png|bin|escape/.test(name)).sort(), ['link.png', 'taken.png'])
})

test('MCP save_attachment needs write access, stays inside the downloads folder and returns no pointers', { timeout: 15000 }, async t => {
  const home = fixture(t)
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = String(listener.address().port)
  listener.close()
  const child = spawn('bin/freebubbles', ['--json', 'serve', '--port', port, '--allow-write'])
  t.after(() => child.kill())
  const [line] = await once(createInterface({ input: child.stdout }), 'line')
  const { url } = JSON.parse(line)
  const token = scope => readFileSync(join(home, 'openbubbles', `${scope}.token`), 'utf8')
  const args = { chat: friend, target: 'files', part: 2, out: 'nested/map.png' }
  const reader = await connect(t, url, token('read'))
  assert.ok(!(await reader.client.listTools()).tools.some(tool => tool.name === 'save_attachment'))
  assert.equal((await reader.call('save_attachment', args)).structuredContent.error.code, 'insufficient_scope')
  assert.doesNotMatch(JSON.stringify((await reader.call('get_message', { chat: friend, target: 'files' })).structuredContent), leaks)
  const writer = await connect(t, url, token('write'))
  const listed = (await writer.client.listTools()).tools.find(tool => tool.name === 'save_attachment')
  assert.equal(listed.annotations.readOnlyHint, false)
  const saved = (await writer.call('save_attachment', args)).structuredContent
  assert.deepEqual(saved, { mode: 'live', name: 'map.png', mime: 'image/png', size: 9, path: 'nested/map.png' })
  const file = join(home, 'downloads/nested/map.png')
  assert.equal(readFileSync(file, 'utf8'), 'largelarg')
  assert.equal(lstatSync(file).mode & 0o777, 0o600)
  assert.equal(lstatSync(join(home, 'downloads/nested')).mode & 0o777, 0o700)
  for (const out of ['/tmp/escape.png', '../escape.png', 'nested/../../escape.png']) {
    assert.equal((await writer.call('save_attachment', { ...args, out })).structuredContent.error.code, 'unsafe_path')
  }
  assert.equal((await writer.call('save_attachment', args)).structuredContent.error.code, 'file_exists')
  const outside = join(home, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(home, 'downloads/link'))
  assert.equal((await writer.call('save_attachment', { ...args, out: 'link/map.png' })).structuredContent.error.code, 'unsafe_path')
  assert.equal((await writer.call('save_attachment', { ...args, out: 'link/new/map.png' })).structuredContent.error.code, 'unsafe_path')
  assert.deepEqual(readdirSync(outside), [])
  assert.equal((await writer.call('save_attachment', { ...args, out: '..photos/map.png' })).structuredContent.path, '..photos/map.png')
})

test('send --file stages, uploads by token, pushes attachment parts and the sent files can be saved', async t => {
  const home = fixture(t)
  const first = join(home, 'a.png')
  const second = join(home, 'b.txt')
  writeFileSync(first, 'image bytes')
  writeFileSync(second, 'plain bytes')
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  const request = cli('send', '--chat', friend, '--file', first, '--file', second, '--text', 'Here you go')
  assert.equal(request.state, 'pending')
  assert.deepEqual(request.action.files, [
    { digest: digest('image bytes'), name: 'a.png', size: 11 }, { digest: digest('plain bytes'), name: 'b.txt', size: 11 }])
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const accepted = await provider.decide(provider.proposal(request.id), true)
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
  const row = cli('message', '--chat', friend, '--target', accepted.result.message)
  assert.equal(row.text, 'Here you go')
  assert.deepEqual(row.files, [
    { name: 'a.png', mime: 'image/png', size: 11, part: 0 }, { name: 'b.txt', mime: 'text/plain', size: 11, part: 1 }])
  assert.doesNotMatch(JSON.stringify(row), leaks)
  const out = join(home, 'sent.png')
  assert.equal(cli('download', '--chat', friend, '--target', accepted.result.message, '--part', '0', '--out', out).size, 11)
  const only = cli('send', '--address', 'friend@example.invalid', '--file', first)
  assert.equal(only.action.text, undefined)
  const sentOnly = await provider.decide(provider.proposal(only.id), true)
  assert.deepEqual(requests().filter(entry => entry.method === 'push').at(-1).parts.map(part => part.type), ['attachment'])
  assert.equal(cli('message', '--chat', friend, '--target', sentOnly.result.message).text, null)
})

test('sends refuse missing, oversized, unstaged and empty content, and a failed upload sends nothing', async t => {
  const home = fixture(t)
  const big = join(home, 'big.bin')
  writeFileSync(big, '')
  truncateSync(big, 25 * 1024 ** 2 + 1)
  assert.equal(cli('send', '--chat', friend, '--file', join(home, 'missing.png')).error.code, 'invalid_file')
  assert.equal(cli('send', '--chat', friend, '--file', big).error.code, 'invalid_file')
  assert.equal(cli('send', '--chat', friend, '--file', home).error.code, 'invalid_file')
  assert.equal(cli('send', '--chat', friend).error.code, 'invalid_input')
  const digest = 'f'.repeat(64)
  const small = join(home, 'small.png')
  writeFileSync(small, 'x')
  const request = cli('send', '--chat', friend, '--file', small)
  process.env.FAKE_FAILURE = 'upload_failed'
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  assert.throws(() => provider.propose('send', { request_id: 'unstaged-1', chat: friend, files: [{ digest, name: 'x.png' }] }),
    { code: 'unknown_file' })
  await assert.rejects(provider.decide(provider.proposal(request.id), true), { code: 'upload_failed' })
  assert.equal(provider.proposal(request.id).state, 'unknown')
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
  const request = demo('send', '--chat', 'picnic', '--file', file)
  assert.equal(request.action.files[0].name, 'doc.txt')
  assert.equal(demo('send', '--chat', 'picnic', '--text', 'x', '--file', join(home, 'nope')).error.code, 'invalid_file')
  const big = join(home, 'big.bin')
  writeFileSync(big, '')
  truncateSync(big, 5 * 1024 ** 2)
  assert.equal(demo('stage', big).error.code, 'invalid_file')
  assert.equal(cli('--mode', 'offline', 'send', '--chat', 'x', '--file', file).error.code, 'usage')
  chmodSync(home, 0o700)
})
