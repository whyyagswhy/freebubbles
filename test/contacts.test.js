import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { saveAccess } from '../src/access.js'
import { OpenBubbles } from '../src/provider.js'
import { cli, liveFixture } from './support.js'

const friend = 'mailto:friend@example.invalid'
const ann = 'tel:+15550100001'
const bo = 'tel:+15550100002'
const book = (...people) => writeFileSync(process.env.FAKE_CONTACTS, JSON.stringify(people.map(([handle, name]) => ({ handle, name }))))
const requests = method => existsSync(process.env.FAKE_REQUESTS)
  ? readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(request => request.method === method) : []
const reads = () => requests('contacts-sync').length
const handles = name => cli('contacts', name).contacts.map(contact => contact.handle)

async function until(ready) {
  const deadline = performance.now() + 20000
  while (!await ready()) {
    assert.ok(performance.now() < deadline, 'nothing happened for 20 seconds')
    await sleep(25)
  }
}

function box(t) {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  process.env.FAKE_CONTACTS = join(home, 'contacts.json')
  process.env.FAKE_CONTACTS_GATE = join(home, 'gate')
  book()
  open()
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  return home
}

const open = () => writeFileSync(process.env.FAKE_CONTACTS_GATE, 'open')
const hold = () => rmSync(process.env.FAKE_CONTACTS_GATE)

function run(t, ...args) {
  const child = spawn('bin/freebubbles', ['--json', ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => child.kill('SIGKILL'))
  child.output = ''
  child.stdout.on('data', data => { child.output += data })
  child.closed = once(child, 'close')
  child.result = child.closed.then(() => JSON.parse(child.output))
  child.result.catch(() => {})
  return child
}

const follow = t => run(t, '--mode', 'live', 'wait', '--follow')

async function receiver(t) {
  const child = follow(t)
  await until(() => requests('status').length > 1 && !cli('chats', '--unread').problem)
  return child
}

// The owner's terminal.
function auto() {
  const child = spawnSync('python3', ['test/drive.py', '[]', 'bin/freebubbles', 'contacts', '--auto'], { encoding: 'utf8', timeout: 20000 })
  assert.equal(child.status, 0, child.stdout + child.stderr)
  return child.stdout.replace(/\s+/g, ' ')
}

// Moves what is stored about earlier refreshes into the past, as if so many hours went by.
function pass(hours) {
  const { db } = new OpenBubbles()
  const { last, tried } = db.prepare('SELECT last, tried FROM contact_refresh').get()
  const earlier = time => time && new Date(Date.parse(time) - hours * 3600000).toISOString()
  db.prepare('UPDATE contact_refresh SET last=?, tried=?').run(earlier(last), earlier(tried))
  db.close()
}

async function restart(t, child) {
  child.kill('SIGTERM')
  await child.closed
  return receiver(t)
}

test('a contact list that iCloud sent earlier never replaces a newer one', { timeout: 40000 }, async t => {
  box(t)
  await receiver(t)
  book([ann, 'Sam Lee'])
  hold()
  const slow = run(t, 'setup', '--contacts', '--no-history')
  await until(() => reads() === 1)
  slow.kill('SIGSTOP')
  open()
  book([bo, 'Sam Lee'])
  assert.equal(cli('setup', '--contacts', '--no-history').imported_contacts, 1)
  assert.deepEqual(handles('Sam'), ['+15550100002'])
  slow.kill('SIGCONT')
  assert.equal((await slow.result).contact_import.status, 'imported')
  assert.deepEqual(handles('Sam'), ['+15550100002'])
})

test('names from setup are not read again by themselves, and only the owner can allow it', { timeout: 60000 }, async t => {
  box(t)
  book([ann, 'Sam Lee'])
  assert.match(cli('setup', '--contacts', '--no-history').contact_import.message, /freebubbles contacts --auto/)
  assert.equal(cli('contacts', '--auto').error.code, 'owner_required')
  pass(100)
  const child = await receiver(t)
  await sleep(1000)
  assert.equal(cli('status').contact_refresh, undefined)
  assert.equal(reads(), 1)
  book([ann, 'Sam Lee'], [bo, 'Bo New'])
  assert.match(auto(), /about once a day\. 2 contact entries imported now\. .*To stop the refresh: freebubbles contacts --no-auto/)
  assert.deepEqual(handles('Bo New'), ['+15550100002'])
  assert.equal(cli('status').contact_refresh, 'daily')
  pass(100)
  await restart(t, child)
  await until(() => reads() === 3)
})

test('the receiver brings a new, a renamed and a removed person once a day, also after a restart, and nothing goes out', { timeout: 60000 }, async t => {
  box(t)
  book([ann, 'Sam Lee'], [bo, 'Bo Old'])
  auto()
  let child = await receiver(t)
  await sleep(1000)
  child = await restart(t, child)
  await sleep(1000)
  assert.equal(reads(), 1)
  book([ann, 'Sam Park'], ['mailto:cy@example.invalid', 'Cy New'])
  pass(23)
  child = await restart(t, child)
  await sleep(1000)
  assert.equal(reads(), 1)
  pass(2)
  child = await restart(t, child)
  await until(() => handles('Cy New').length)
  assert.deepEqual([handles('Sam Park'), handles('Sam Lee'), handles('Bo Old')], [['+15550100001'], [], []])
  await sleep(500)
  assert.equal(reads(), 2)
  assert.deepEqual([requests('push'), requests('enroll')], [[], []])
})

test('an empty or failed answer keeps the names, and the next try waits for hours', { timeout: 90000 }, async t => {
  box(t)
  book([ann, 'Sam Lee'])
  auto()
  let child
  const { last_contact_refresh } = cli('status')
  for (const [n, answer] of [[], { error: 'engine_error' }, 'no list', [{ handle: ann }]].entries()) {
    writeFileSync(process.env.FAKE_CONTACTS, JSON.stringify(answer))
    if (!n) pass(25)
    else pass(5)
    child = child ? await restart(t, child) : await receiver(t)
    await until(() => reads() === n + 2)
    child = await restart(t, child)
    await sleep(700)
    assert.equal(reads(), n + 2)
    assert.deepEqual(handles('Sam Lee'), ['+15550100001'])
    assert.ok(cli('status').last_contact_refresh < last_contact_refresh)
  }
  book()
  assert.match(auto(), /returned no names now, so the names on this machine stay/)
  assert.deepEqual(handles('Sam Lee'), ['+15550100001'])
  book([ann, 'Sam New'])
  pass(5)
  await restart(t, child)
  await until(() => handles('Sam New').length)
})

for (const stop of [['contacts', '--no-auto'], ['setup', '--no-contacts', '--no-history']]) {
  test(`${stop.slice(0, 2).join(' ')} stops the daily refresh, also one that is under way`, { timeout: 60000 }, async t => {
    box(t)
    book([ann, 'Sam Lee'])
    auto()
    pass(25)
    book([bo, 'Sam Lee'])
    hold()
    const child = follow(t)
    await until(() => reads() === 2)
    const stopped = run(t, ...stop)
    const enabled = () => { const { db } = new OpenBubbles(); try { return db.prepare('SELECT auto FROM contact_refresh').get().auto } finally { db.close() } }
    await until(() => !enabled())
    open()
    assert.equal((await stopped.result).error, undefined)
    await sleep(500)
    assert.deepEqual(handles('Sam'), ['+15550100001'])
    assert.equal(cli('status').contact_refresh, undefined)
    pass(100)
    await restart(t, child)
    await sleep(1000)
    assert.equal(reads(), 2)
  })
}

test('a send during the refresh goes out once, and one on its way goes first', { timeout: 60000 }, async t => {
  const home = box(t)
  process.env.FAKE_UPLOAD_GATE = join(home, 'upload')
  book([friend, 'Sam Lee'])
  auto()
  pass(25)
  saveAccess('openbubbles', 'send')
  hold()
  follow(t)
  await until(() => reads() === 2)
  const during = run(t, 'send', 'Sam Lee', 'during')
  await sleep(1500)
  assert.equal(requests('push').length, 0)
  open()
  assert.equal((await during.result).state, 'sent')
  const file = join(home, 'note.txt')
  writeFileSync(file, 'synthetic')
  const first = run(t, 'send', 'Sam Lee', 'first', '--file', file)
  await until(() => requests('upload').length === 1)
  const peer = new OpenBubbles()
  t.after(() => { peer.engine.close(); peer.db.close() })
  await peer.connect()
  const refresh = peer.syncContacts()
  await sleep(500)
  writeFileSync(process.env.FAKE_UPLOAD_GATE, 'open')
  assert.equal((await first.result).state, 'sent')
  assert.equal(await refresh, 1)
  assert.equal(requests('push').length, 2)
  const order = readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line).method).filter(method => ['push', 'contacts-sync'].includes(method))
  assert.deepEqual(order, ['contacts-sync', 'contacts-sync', 'push', 'push', 'contacts-sync'])
})

function inProcess(t) {
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); provider.db.close() })
  return provider
}

test('stopping also drops the first refresh, and one from before it was turned off and on again', { timeout: 60000 }, async t => {
  box(t)
  book([ann, 'Sam Lee'])
  auto()
  await receiver(t)
  hold()
  book([bo, 'Sam Lee'])
  const first = spawn('python3', ['test/drive.py', '[]', 'bin/freebubbles', 'contacts', '--auto'], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => first.kill('SIGKILL'))
  let said = ''
  first.stdout.on('data', data => { said += data })
  const ended = once(first, 'close')
  await until(() => reads() === 2)
  assert.equal(cli('contacts', '--no-auto').contact_refresh, 'off')
  open()
  await ended
  assert.match(said, /no longer reads/)
  assert.deepEqual(handles('Sam'), ['+15550100001'])

  const provider = inProcess(t)
  await provider.connect()
  await provider.setContactRefresh(true)
  hold()
  const old = provider.syncContacts({ daily: true })
  await until(() => reads() === 3)
  await provider.setContactRefresh(false)
  await provider.setContactRefresh(true)
  book(['tel:+15550100003', 'Sam Lee'])
  open()
  await old
  assert.deepEqual(handles('Sam'), ['+15550100003'])
})

test('a daily refresh that still waits for the engine does not read iCloud after a stop', { timeout: 30000 }, async t => {
  box(t)
  book([ann, 'Sam Lee'])
  const provider = inProcess(t)
  await provider.connect()
  await provider.setContactRefresh(true)
  pass(100)
  hold()
  const other = provider.engine.call('contacts-sync')
  await until(() => reads() === 1)
  const daily = provider.refreshContacts().catch(() => {})
  await sleep(200)
  await provider.setContactRefresh(false)
  open()
  await Promise.all([other, daily])
  assert.equal(reads(), 1)
  assert.deepEqual(handles('Sam'), [])
})

test('a refresh that has to ask again lets a waiting send go first', { timeout: 60000 }, async t => {
  const home = box(t)
  process.env.FAKE_UPLOAD_GATE = join(home, 'upload')
  writeFileSync(process.env.FAKE_UPLOAD_GATE, 'open')
  saveAccess('openbubbles', 'send')
  book([friend, 'Sam Lee'])
  auto()
  await receiver(t)
  const file = join(home, 'note.txt')
  writeFileSync(file, 'synthetic')
  const provider = inProcess(t)
  await provider.connect()
  for (const extra of [[], ['--file', file]]) {
    const before = requests('push').length
    hold()
    const read = reads()
    const refresh = provider.syncContacts({ daily: true })
    await until(() => reads() > read)
    const send = run(t, 'send', 'Sam Lee', `waiting ${extra.length}`, ...extra)
    await sleep(1500)
    await provider.setContactRefresh(false)
    await provider.setContactRefresh(true)
    open()
    assert.equal((await send.result).state, 'sent')
    assert.equal(await refresh, 1)
    assert.equal(requests('push').length, before + 1)
    const order = readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line).method).filter(method => ['push', 'upload', 'contacts-sync'].includes(method))
    assert.deepEqual(order.slice(extra.length ? -4 : -3), ['contacts-sync', ...(extra.length ? ['upload'] : []), 'push', 'contacts-sync'])
  }
})
