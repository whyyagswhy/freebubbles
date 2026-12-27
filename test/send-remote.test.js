import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { changeAccess, createKey, findConnection } from '../src/grants.js'
import { openProvider } from '../src/provider.js'
import { remoteApplication } from '../src/server.js'
import { sweep } from '../src/transfers.js'
import { cli, liveFixture, withoutAccount } from './support.js'

const friend = 'mailto:friend@example.invalid'
const slow = { timeout: 120000 }
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const log = () => existsSync(process.env.FAKE_REQUESTS) ? readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
const pushes = () => log().filter(({ method }) => method === 'push')
const uploaded = () => log().filter(({ method }) => method === 'upload-bytes').map(entry => entry.sha256)

// The owner's machine is this process. The other machine is a CLI with a home of its own, and nothing of the owner's in its environment.
async function machines(t, { access = 'send', group, frames } = {}) {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  if (group) {
    frames = [{ event: 'message', id: 'hello', service: 'imessage', sender: friend, members: [friend, 'tel:+15550100001'], isGroup: true,
      conversation: randomUUID().toUpperCase(), title: group, own: 'mailto:me@example.invalid', time: '2026-01-02T00:00:00Z', parts: [{ type: 'text', idx: 0, text: 'Hi all' }] }]
  }
  if (frames) {
    process.env.FAKE_EVENTS = join(home, 'events.json')
    writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(frames))
  }
  assert.ok(cli('setup', '--contacts', '--no-history').connected)
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const origin = `http://127.0.0.1:${listener.address().port}`
  const box = { home, origin, calls: [], on: () => {}, folder: join(home, 'openbubbles/transfers') }
  box.start = async () => {
    box.provider = openProvider('live')
    await box.provider.connect()
    const app = remoteApplication(box.provider, { origin, via: 'cloudflare' })
    listener.on('request', async (req, res) => {
      const name = req.headers['mcp-name']
      box.calls.push({ name, size: Number(req.headers['content-length']) })
      if (await box.on(name, res, req) !== 'taken') app(req, res)
    })
  }
  box.stop = async () => {
    listener.removeAllListeners('request')
    listener.closeAllConnections()
    await box.provider.end()
    box.provider.db.close()
  }
  await box.start()
  box.end = (action, name = 'other') => changeAccess(box.provider.db, action, findConnection(box.provider.db, name))
  box.files = () => existsSync(box.folder) ? readdirSync(box.folder) : []
  const { key } = await createKey(box.provider.db, { access, name: 'other' })

  const there = mkdtempSync(join(tmpdir(), 'other-machine-'))
  t.after(async () => {
    await box.stop()
    listener.close()
    rmSync(there, { recursive: true, force: true })
  })
  mkdirSync(join(there, 'work'))
  box.there = there
  box.file = (name, bytes) => {
    writeFileSync(join(there, 'work', name), bytes)
    return name
  }
  box.run = (args, { FREEBUBBLES_KEY = key, NODE_OPTIONS = '', ...options } = {}) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'bin/freebubbles'), 'send', ...args],
      { cwd: join(there, 'work'), env: { PATH: '/usr/bin:/bin', HOME: there, TMPDIR: tmpdir(), FREEBUBBLES_KEY, NODE_OPTIONS }, stdio: ['ignore', 'pipe', 'pipe'], ...options })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
    const done = once(child, 'close').then(([code]) => {
      if (FREEBUBBLES_KEY) assert.ok(!output.includes(FREEBUBBLES_KEY))
      return { code, output }
    })
    return { child, done }
  }
  box.send = async (args, options) => {
    const { code, output } = await box.run([...args, '--remote', box.origin, '--json'], options).done
    const answer = JSON.parse(output)
    assert.equal(code, answer.error ? 1 : 0)
    return answer
  }
  return box
}

const loseAnswer = res => {
  res.write = () => true
  res.end = () => res.socket.destroy()
}

test('another machine sends its own file with one command, byte for byte, and keeps no store', { timeout: 300000 }, async t => {
  const box = await machines(t)
  const bytes = randomBytes(25 * 1024 ** 2)
  const name = box.file('Été 夕日.pdf', bytes)
  const sent = await box.send(['A Friend', 'For you', '--file', name])
  assert.deepEqual([sent.mode, sent.state, sent.to], ['live', 'sent', 'A Friend'])
  assert.deepEqual(uploaded(), [sha256(bytes)])
  const [push] = pushes()
  assert.deepEqual([pushes().length, push.participants, push.parts.map(part => part.text).filter(Boolean)], [1, [friend], ['For you']])
  assert.equal(log().findLast(({ method }) => method === 'upload').name, name)
  assert.equal(cli('request', sent.request_id).state, 'sent')
  assert.ok(box.calls.every(({ size }) => size <= 128 * 1024))
  assert.deepEqual([readdirSync(box.there), readdirSync(join(box.there, 'work'))], [['work'], [name]])
  assert.doesNotMatch(JSON.stringify(log()), new RegExp(box.there))

  const before = box.calls.length
  assert.equal((await box.send(['A Friend', '--file', box.file('big.bin', Buffer.alloc(25 * 1024 ** 2 + 1))])).error.code, 'invalid_file')
  assert.equal(box.calls.length, before)
})

test('a machine whose user ID has no account name sends its file too', slow, async t => {
  const box = await machines(t)
  const bytes = randomBytes(2000)
  const name = box.file('map.pdf', bytes)
  const help = await box.run(['--help'], { NODE_OPTIONS: withoutAccount }).done
  assert.deepEqual([help.code, /--remote ADDRESS/.test(help.output)], [0, true], help.output)
  assert.equal((await box.send(['A Friend', '--file', name], { NODE_OPTIONS: withoutAccount })).state, 'sent')
  assert.deepEqual([uploaded(), pushes().length, readdirSync(box.there)], [[sha256(bytes)], 1, ['work']])
})

test('the access of the key decides: ask waits for the owner, and read sends and stores nothing', slow, async t => {
  const box = await machines(t, { access: 'ask' })
  const bytes = randomBytes(2000)
  const args = ['A Friend', '--file', box.file('lease.pdf', bytes)]
  const asked = await box.send(args)
  assert.deepEqual([asked.state, pushes().length], ['needs_approval', 0])
  assert.match(asked.next, /freebubbles approve.*machine that runs freebubbles/)
  const again = await box.send(args)
  assert.deepEqual([again.state, again.repeated, again.request_id], ['needs_approval', true, undefined])
  const { stdout } = spawnSync('python3', ['test/terminal.py', 'approve', asked.request_id, 'y', '--mode', 'live'], { encoding: 'utf8', timeout: 30000 })
  assert.match(stdout, /Send "lease\.pdf" to A Friend/)
  assert.equal(cli('request', asked.request_id).state, 'sent')
  assert.deepEqual([(await box.send(args)).state, uploaded()], ['sent', [sha256(bytes)]])
  await sweep(box.provider)
  assert.deepEqual(box.files(), [])

  const { key } = await createKey(box.provider.db, { access: 'read', name: 'reader' })
  const refused = (await box.send(args, { FREEBUBBLES_KEY: key })).error
  assert.equal(refused.code, 'insufficient_scope')
  assert.match(refused.message, /Only the owner/)
  assert.equal((await box.send(args, { FREEBUBBLES_KEY: 'fb_unknown' })).error.code, 'key_refused')
  assert.deepEqual([box.files(), pushes().length], [[], 1])
})

test('a lost answer never leads to a second send, and an unknown outcome is not called sent or failed', slow, async t => {
  const box = await machines(t)
  const args = ['A Friend', '--file', box.file('map.pdf', randomBytes(2000))]
  let lost = 0
  box.on = (name, res) => { if (name === 'file_card_send' && !lost++) loseAnswer(res) }
  assert.equal((await box.send(args)).state, 'sent')
  assert.deepEqual([lost, pushes().length], [2, 1])
  const again = await box.send(args)
  assert.deepEqual([again.state, again.repeated, pushes().length], ['sent', true, 1])

  const other = ['A Friend', '--file', box.file('plan.pdf', randomBytes(2000))]
  lost = 0
  box.on = async (name, res) => {
    if (name !== 'file_card_send') return
    if (!lost++) return loseAnswer(res)
    await box.end('remove')
  }
  const { error } = await box.send(other)
  assert.equal(error.code, 'unconfirmed')
  assert.match(error.message, /Do not send it again/)
  assert.deepEqual([cli('request', error.request_id).state, pushes().length], ['sent', 2])
})

test('an engine that stops during the send leaves an uncertain request, and the same command does not send again', slow, async t => {
  const box = await machines(t)
  const args = ['A Friend', '--file', box.file('map.pdf', randomBytes(2000))]
  process.env.FAKE_FAILURE = 'send_failed'
  await box.stop()
  await box.start()
  const { error } = await box.send(args)
  assert.equal(cli('request', error.request_id).state, 'unconfirmed')
  delete process.env.FAKE_FAILURE
  await box.stop()
  await box.start()
  const again = await box.send(args)
  assert.deepEqual([again.state, again.repeated, pushes().length], ['unconfirmed', true, 1])
  assert.deepEqual(box.files(), [])
})

test('an upload goes on after freebubbles restarts, and one that stops for good sends nothing', slow, async t => {
  const box = await machines(t)
  const bytes = randomBytes(400_000)
  const args = ['A Friend', '--file', box.file('photo.jpg', bytes)]
  const onPart = (number, act) => {
    let parts = 0
    box.on = async (name, res) => name === 'file_card_upload' && ++parts === number ? act(res) : undefined
  }
  onPart(3, async res => {
    res.socket.destroy()
    await box.stop()
    await box.start()
    return 'taken'
  })
  assert.equal((await box.send(args)).state, 'sent')
  assert.deepEqual(uploaded(), [sha256(bytes)])
  assert.ok(box.calls.filter(({ name }) => name === 'file_card_upload').length <= 6)

  const other = randomBytes(400_000)
  const later = ['A Friend', '--file', box.file('later.jpg', other), '--remote', box.origin]
  let run
  onPart(3, () => { run.child.kill('SIGKILL') })
  run = box.run(later)
  await run.done
  assert.deepEqual([run.child.signalCode, pushes().length], ['SIGKILL', 1])
  box.on = () => {}
  assert.equal((await box.send(later.slice(0, 3))).state, 'sent')
  assert.deepEqual([uploaded().at(-1), pushes().length], [sha256(other), 2])

  onPart(3, async () => { await box.end('pause') })
  const third = ['A Friend', '--file', box.file('third.jpg', randomBytes(400_000))]
  assert.equal((await box.send(third)).error.code, 'paused')
  await box.end('resume')
  onPart(3, async () => { await box.end('remove') })
  assert.equal((await box.send(third)).error.code, 'key_refused')
  assert.equal(pushes().length, 2)
  await sweep(box.provider)
  assert.deepEqual(box.files(), [])
})

test('the file goes only to the people that the command named', slow, async t => {
  const box = await machines(t, { group: 'Harbour' })
  const { db } = box.provider
  const name = box.file('map.pdf', randomBytes(2000))
  db.prepare("INSERT OR REPLACE INTO contacts VALUES ('tel:+15550100002','Alex One'),('tel:+15550100003','Alex Two')").run()
  const unclear = (await box.send(['Alex', '--file', name])).error
  assert.deepEqual([unclear.code, unclear.candidates.length], ['ambiguous', 2])
  assert.equal((await box.send(['nobody at all', '--file', name])).error.code, 'not_found')
  assert.equal((await box.send(['A Friend', '--file', name, '--reply-to', 'no-such-message'])).error.code, 'unknown_message')

  const { id, members } = db.prepare("SELECT id, members FROM chats WHERE id LIKE 'group:%' ORDER BY id LIMIT 1").get()
  box.on = tool => {
    if (tool === 'file_card_send') db.prepare('UPDATE chats SET members=? WHERE id=?').run(JSON.stringify([...JSON.parse(members), 'tel:+15550100009']), id)
  }
  assert.equal((await box.send([id, '--file', name])).error.code, 'destination_changed')
  assert.deepEqual([pushes().length, box.files()], [0, []])
  box.on = () => {}
  assert.equal((await box.send([id, '--file', name])).state, 'sent')
  assert.deepEqual(pushes().map(push => push.participants.length), [3])
})

test('a file can answer one photo of several, and without a part it goes nowhere', slow, async t => {
  const photo = idx => ({ type: 'attachment', idx, name: `pear-${idx + 1}.png`, mime: 'image/png', uti: 'public.png', size: 1, source: { inline: 'eA==' } })
  const box = await machines(t, { frames: [{ event: 'message', id: 'album', service: 'imessage', sender: friend, members: [friend], own: 'mailto:me@example.invalid',
    time: '2026-01-02T00:00:00Z', parts: [photo(0), photo(1)] }] })
  const args = ['A Friend', '--file', box.file('map.pdf', randomBytes(2000)), '--reply-to', 'album']
  const { error } = await box.send(args)
  assert.deepEqual([error.code, error.candidates.map(({ part }) => part), pushes().length], ['ambiguous', [0, 1], 0])
  assert.equal((await box.send([...args, '--reply-part', '1'])).state, 'sent')
  assert.deepEqual(pushes().map(({ reply_to, reply_part }) => [reply_to, reply_part]), [['album', '1:1:2']])
})

test('nothing leaves the machine for an unsafe address, a missing key or a wrong file, and a redirect gets neither key nor file', slow, async t => {
  const box = await machines(t)
  const name = box.file('map.pdf', randomBytes(2000))
  const code = async (args, options) => JSON.parse((await box.run([...args, '--json'], options).done).output).error?.code
  const file = ['A Friend', '--file', name]
  const at = [...file, '--remote', box.origin]
  for (const address of ['http://example.invalid', 'https://user:secret@example.invalid', 'https://example.invalid/other', 'https://example.invalid/?key=x', 'example.invalid', '']) {
    assert.equal(await code([...file, '--remote', address]), 'invalid_origin', address)
  }
  for (const FREEBUBBLES_KEY of ['', 'two words', 'line\nbreak']) assert.equal(await code(at, { FREEBUBBLES_KEY }), 'no_key')
  assert.equal(await code(['A Friend', 'Only words', '--remote', box.origin]), 'usage')
  assert.equal(await code([...at, '--file', name]), 'usage')
  assert.equal(await code([...at, '--request-id', 'my-request']), 'usage')
  assert.equal(await code([...at, '--mode', 'live']), 'usage')
  for (const path of ['missing.pdf', '.', box.file('empty.txt', '')]) assert.equal(await code(['A Friend', '--file', path, '--remote', box.origin]), 'invalid_file')
  assert.equal(box.calls.length, 0)

  const heard = []
  const elsewhere = createServer((req, res) => { heard.push(req.headers.authorization); res.end() }).listen(0, '127.0.0.1')
  await once(elsewhere, 'listening')
  t.after(() => { elsewhere.closeAllConnections(); elsewhere.close() })
  box.on = (tool, res) => {
    res.writeHead(307, { Location: `http://127.0.0.1:${elsewhere.address().port}/mcp` }).end()
    return 'taken'
  }
  assert.equal(await code(at), 'unreachable')
  assert.deepEqual(heard, [])
  box.on = () => {}
  assert.equal(pushes().length, 0)
  assert.deepEqual(readdirSync(box.there), ['work'])
})
