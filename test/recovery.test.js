import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { saveAccess } from '../src/access.js'
import { append, lockHeld, Problem, processLock } from '../src/data.js'
import { setOnMessage, showOnMessage } from '../src/on-message.js'
import { OpenBubbles } from '../src/provider.js'
import { People } from '../src/people.js'
import { act, sendNow } from '../src/send.js'
import { followHistory, saveHistory } from '../src/setup.js'
import { ConfirmedLog } from '../src/unread.js'
import { cli, liveFixture } from './support.js'

const friend = 'mailto:friend@example.invalid'
const me = 'mailto:me@example.invalid'
const frame = id => ({ event: 'message', id, sender: friend, members: [friend], service: 'imessage',
  parts: [{ type: 'text', idx: 0, text: id }], time: new Date().toISOString() })
const lines = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean) : []
const requests = () => lines(process.env.FAKE_REQUESTS).map(line => JSON.parse(line))
const pushes = () => requests().filter(request => request.method === 'push')
const arrive = (...ids) => writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(ids.map(frame)))

async function until(ready) {
  while (!await ready()) await sleep(25)
}

function box(t) {
  const home = liveFixture(t)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  process.env.FAKE_JOURNAL = join(home, 'journal.json')
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  process.env.FAKE_PROBLEM = join(home, 'problem')
  arrive()
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  saveAccess('openbubbles', 'send')
  return home
}

function open(t) {
  const provider = new OpenBubbles()
  t.after(() => { provider.ended = true; provider.engine.close(); provider.lock?.close(); provider.db.close() })
  return provider
}

function receiver(t) {
  const child = spawn('bin/freebubbles', ['--mode', 'live', 'wait', '--follow', '--json'], { stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  return child
}

const engineOf = child => Number(spawnSync('pgrep', ['-P', String(child.pid), '-f', 'DaemonKt'], { encoding: 'utf8' }).stdout.split('\n')[0])
const has = (provider, id) => provider.db.prepare('SELECT 1 FROM messages WHERE id=?').get(id)

test('the receiver replaces a crashed engine and keeps running', { timeout: 30000 }, async t => {
  const home = box(t)
  const store = open(t)
  const log = join(home, 'runs')
  setOnMessage(store.db, ['sh', '-c', 'cat > /dev/null; echo run >> "$0"; sleep 3', log])
  arrive('before')
  const child = receiver(t)
  await until(() => lines(log).length === 1)
  arrive('before', 'after')
  process.kill(engineOf(child), 'SIGKILL')
  await until(() => has(store, 'after'))
  assert.equal(child.exitCode, null)
  await until(() => lines(log).length === 2)
  await sleep(500)
  assert.equal(lines(log).length, 2, 'a command that outlives the engine is not started twice')
})

test('quiet service hooks and ordered acknowledgements survive an engine restart without replaying messages', { timeout: 15000 }, async t => {
  const home = box(t)
  const { db } = open(t)
  const log = join(home, 'quiet-hook.ndjson')
  setOnMessage(db, ['sh', '-c', 'test -z "$FREEBUBBLES_QUIET_RECEIVER" && cat >> "$0"', log])
  const probe = 'data:text/javascript,' + encodeURIComponent(`process.stdout.write = () => process.stderr.write('display\\n')`)
  arrive('before-1', 'before-2')
  const child = spawn(process.execPath, ['--import', probe, 'bin/freebubbles', '--mode', 'live', 'wait', '--follow', '--json'], {
    env: { ...process.env, FREEBUBBLES_QUIET_RECEIVER: '1' }, stdio: ['ignore', 'ignore', 'pipe']
  })
  t.after(() => child.kill())
  const finished = once(child, 'close')
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const journal = () => JSON.parse(readFileSync(process.env.FAKE_JOURNAL, 'utf8'))
  const hooked = () => lines(log).flatMap(line => JSON.parse(line).messages.map(({ id }) => id))
  await until(() => journal().acked.length === 3 && hooked().length === 2)
  const old = engineOf(child)
  assert.ok(old > 0)
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(['before-1', 'before-2', 'before-1', 'after'].map(frame)))
  process.kill(old, 'SIGKILL')
  await until(() => journal().acked.length === 5 && hooked().length === 3)
  assert.ok(engineOf(child) > 0 && engineOf(child) !== old)
  child.kill('SIGTERM')
  assert.deepEqual(await finished, [0, null])
  assert.doesNotMatch(stderr, /^display$/m)
  const { acked, delivered, pending } = journal()
  assert.deepEqual(acked, Object.values(delivered))
  assert.deepEqual(pending, [])
  assert.deepEqual(hooked(), ['before-1', 'before-2', 'after'])
  assert.deepEqual(db.prepare("SELECT id FROM messages WHERE id<>'first' ORDER BY seq").all().map(({ id }) => id), hooked())
})

test('a send that was going out when the engine died is not lost, not repeated and settles by itself', { timeout: 30000 }, async t => {
  box(t)
  const provider = open(t)
  await provider.connect()
  await provider.end()
  provider.ended = false
  process.env.FAKE_FAILURE = 'dies_mid_send'
  await assert.rejects(provider.online().then(() => provider.decide(provider.propose('direct', { address: friend, text: 'mid', request_id: 'mid-send-1' }), true)))
  assert.equal(provider.proposal('mid-send-1').state, 'unknown')
  delete process.env.FAKE_FAILURE
  await provider.online()
  await provider.engine.received
  const { state, result } = provider.proposal('mid-send-1')
  assert.equal(state, 'accepted')
  assert.equal(provider.message(provider.locate(result.message)).text, 'mid')
  assert.equal(pushes().length, 1)
  assert.equal(pushes()[0].uuid, result.message)
  await until(() => JSON.parse(readFileSync(process.env.FAKE_JOURNAL, 'utf8')).pending.length === 0)
})

test('a confirmation nobody waits for is acknowledged, so the engine can forget it', { timeout: 20000 }, async t => {
  box(t)
  const provider = open(t)
  await provider.connect()
  provider.engine.child.stdio[3].push(Buffer.from('{"event":"send_confirm","uuid":"unknown","ok":true,"ack":"old"}\n'))
  await until(() => requests().some(({ method, event }) => method === 'ack' && event === 'old'))
  assert.equal(provider.engine.skipped, 0)
})

test('a receiver that never gets ready does not hold up a command for ever', { timeout: 40000 }, async t => {
  box(t)
  const lock = processLock('receiver.lock')
  t.after(() => lock.close())
  await assert.rejects(open(t).connect(), { code: 'engine_busy' })
})

test('while Apple is out of reach the receiver stays up, status says why, and it reconnects by itself', { timeout: 40000 }, async t => {
  box(t)
  const store = open(t)
  writeFileSync(process.env.FAKE_PROBLEM, 'offline')
  const child = receiver(t)
  await until(() => store.db.prepare('SELECT problem FROM receiver').get()?.problem)
  const { error, ...status } = cli('status')
  assert.equal(error.code, 'offline')
  assert.match(error.message, /reconnects by itself/)
  assert.equal(status.tell_owner, undefined)
  assert.equal(cli('send', friend, 'later').error.code, 'offline')
  assert.equal(cli('read', friend).messages.length, 1)
  assert.equal(pushes().length, 0)
  arrive('missed')
  rmSync(process.env.FAKE_PROBLEM)
  await until(() => has(store, 'missed'))
  assert.equal(child.exitCode, null)
  await until(() => !store.db.prepare('SELECT problem FROM receiver').get().problem)
  assert.equal(cli('status').connected, true)
})

test('status tells the owner to sign in again when Apple ended the session', { timeout: 20000 }, async t => {
  box(t)
  writeFileSync(process.env.FAKE_PROBLEM, 'signed_out')
  const status = cli('status')
  assert.equal(status.connected, true)
  assert.match(status.problem, /owner runs freebubbles setup/)
})

test('a full disk delays a message instead of losing it', { timeout: 30000 }, async t => {
  box(t)
  const owner = open(t)
  await owner.connect()
  const { page_count } = owner.db.prepare('PRAGMA page_count').get()
  owner.db.exec(`PRAGMA max_page_count=${page_count}`)
  const big = { ...frame('big'), parts: [{ type: 'text', idx: 0, text: 'x'.repeat(400000) }], ack: 'big-ack' }
  owner.engine.child.stdio[3].push(Buffer.from(JSON.stringify(big) + '\n'))
  await until(() => owner.engine.problem)
  assert.match(owner.status().problem, /cannot be saved/)
  assert.ok(!requests().some(({ event }) => event === 'big-ack'))
  owner.db.exec('PRAGMA max_page_count=1000000')
  await until(() => requests().some(({ event }) => event === 'big-ack'))
  assert.ok(has(owner, 'big'))
  assert.equal(owner.status().problem, undefined)
  assert.equal(owner.engine.skipped, 0)
})

test('the receiver takes the engine back from another process that started it first', { timeout: 30000 }, async t => {
  box(t)
  const agent = open(t)
  agent.stayOnline()
  await until(() => agent.engine.ready && agent.engine.server)
  const child = receiver(t)
  await until(() => engineOf(child) && agent.engine.ready && !agent.engine.child)
  assert.equal((await agent.checked()).connected, true)
  child.kill('SIGTERM')
  assert.equal((await once(child, 'exit'))[0], 0)
})

test('stopping the receiver lets a send finish first', { timeout: 30000 }, async t => {
  box(t)
  const owner = open(t)
  await owner.connect()
  const held = Promise.withResolvers()
  owner.engine.pending.set(-1, held)
  const ending = owner.end()
  await sleep(200)
  assert.equal(owner.engine.failure, undefined)
  await assert.rejects(owner.engine.call('push'), { code: 'engine_busy' })
  owner.engine.pending.delete(-1)
  owner.engine.idle.resolve()
  await ending
  assert.ok(owner.engine.failure)
  assert.notEqual(owner.engine.child.exitCode ?? owner.engine.child.signalCode, null)
})

test('a deleted socket is made again, and others wait for it instead of starting a second engine', { timeout: 30000 }, async t => {
  box(t)
  const owner = open(t)
  owner.stayOnline({ owner: true })
  await until(() => owner.engine.ready && owner.engine.server)
  rmSync(owner.engine.socket)
  const other = open(t)
  const connecting = other.connect()
  await sleep(500)
  await owner.engine.share(owner.handles)
  await connecting
  assert.equal(other.engine.child, undefined)
})

test('an engine that ignores its closed input is killed, so the next one can start', { timeout: 30000 }, async t => {
  box(t)
  const owner = open(t)
  await owner.connect()
  const { child } = owner.engine
  child.kill('SIGSTOP')
  owner.engine.close()
  await owner.online()
  assert.equal(child.signalCode, 'SIGKILL')
  assert.equal(owner.status().connected, true)
})

test('a message that an import brought first still reaches whoever waits for it', { timeout: 20000 }, async t => {
  box(t)
  const provider = open(t)
  await provider.connect()
  append(provider.db, { chats: [{ id: friend, title: 'Friend', members: [friend] }],
    messages: [{ id: 'both', chat: friend, sender: friend, time: new Date().toISOString(), text: 'findable', service: 'imessage',
      files: [{ name: null, mime: null, size: null, part: 1 }] }] })
  provider.db.exec("UPDATE messages SET read='2026-01-01T00:00:00Z' WHERE id='both'")
  const after = provider.latest()
  const parts = [{ type: 'text', idx: 0, text: 'findable' }, { type: 'attachment', idx: 1, name: 'a.jpg', mime: 'image/jpeg', uti: 'public.jpeg', size: 3, source: { inline: 'eHh4' } }]
  const deliver = () => provider.engine.child.stdio[3].push(Buffer.from(JSON.stringify({ ...frame('both'), parts, ack: 'both-ack' }) + '\n'))
  deliver()
  const page = await provider.waitForMessages({ after, timeout: 5000 })
  assert.deepEqual(page.messages.map(({ id }) => id), ['both'])
  deliver()
  await until(() => requests().filter(({ event }) => event === 'both-ack').length === 2)
  assert.deepEqual((await provider.waitForMessages({ after: page.cursor, timeout: 0 })).messages, [])
  assert.deepEqual(cli('search', 'findable').messages.map(({ id }) => id), ['both'])
  assert.equal(await provider.withAttachment(provider.locate('both'), { size: 100 }, (path, { name }) => name), 'a.jpg')
  assert.equal(provider.db.prepare("SELECT read FROM messages WHERE id='both'").get().read, '2026-01-01T00:00:00Z')
})

test('a cursor from a longer store does not hide new messages', { timeout: 20000 }, async t => {
  box(t)
  const provider = open(t)
  await provider.connect()
  const { cursor } = await provider.waitForMessages({ after: 1000, timeout: 0 })
  assert.equal(cursor, provider.latest())
})

test('a group SMS that was going out when the engine died waits for the iPhone', { timeout: 30000 }, async t => {
  box(t)
  const provider = open(t)
  await provider.connect()
  provider.db.prepare("INSERT INTO proposals (id,action,expires,state,result) VALUES ('sms-group-1',?,?,'unknown',?)").run(JSON.stringify({
    kind: 'groupsend', service: 'sms', text: 'hi', destination: { members: ['tel:+15550100001', 'tel:+15550100002'] } }), Date.now(), '{"message":"SMS-1"}')
  const emit = event => provider.engine.child.stdio[3].push(Buffer.from(JSON.stringify(event) + '\n'))
  const state = () => provider.proposal('sms-group-1')
  emit({ event: 'send_confirm', uuid: 'SMS-1', ok: true, ack: 'one' })
  await until(() => state().state === 'accepted')
  assert.equal(state().result.sms, 'pending')
  emit({ event: 'sms_confirm_sent', ok: true, id: 'answer', ack: 'two', sender: 'mailto:me@example.invalid', members: ['tel:+15550100001'],
    target: 'SMS-1', isGroup: false, time: new Date().toISOString() })
  await until(() => state().result.sms === 'sent')
})

test('an answer from the iPhone that comes before the confirmation still settles the SMS', { timeout: 30000 }, async t => {
  box(t)
  const provider = open(t)
  await provider.connect()
  const add = provider.db.prepare("INSERT INTO proposals (id,action,expires,state,result) VALUES (?,?,?,?,json_object('message',?))")
  for (const [id, ok, state] of [['sent-sms', true, 'unknown'], ['failed-sms', false, 'unknown'], ['early-sms', false, 'sending']]) {
    add.run(id, JSON.stringify({ kind: 'direct', service: 'sms', text: 'hi', sender: 'tel:+15550100009',
      destination: { members: ['tel:+15550100001'] } }), Date.now(), state, `ID-${id}`)
    await provider.receive({ event: 'sms_confirm_sent', ok, id: `answer-${id}`, sender: 'mailto:me@example.invalid',
      members: ['tel:+15550100001'], target: `ID-${id}`, isGroup: false, time: new Date().toISOString() })
    await provider.receive({ event: 'send_confirm', uuid: `ID-${id}`, ok: true })
    const { state: settled, result } = provider.proposal(id)
    assert.deepEqual([settled, result.sms], ok ? ['accepted', 'sent'] : ['failed', 'failed'])
    assert.equal(provider.message(provider.locate(`ID-${id}`)).text, 'hi')
  }
})

test('while missed messages come in after a start, status already says that the disk is full', { timeout: 30000 }, async t => {
  box(t)
  const owner = open(t)
  const { page_count } = owner.db.prepare('PRAGMA page_count').get()
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([{ ...frame('big'), parts: [{ type: 'text', idx: 0, text: 'x'.repeat(400000) }] }]))
  owner.db.exec(`PRAGMA max_page_count=${page_count}`)
  owner.stayOnline({ owner: true })
  await until(() => owner.engine.problem)
  const other = open(t)
  await other.connect()
  const { connected, problem } = await other.checked()
  assert.equal(connected, true)
  assert.match(problem, /cannot be saved/)
  owner.db.exec('PRAGMA max_page_count=1000000')
  await until(() => has(owner, 'big'))
})

test('stopping the receiver lets a command finish, so it does not run twice', { timeout: 30000 }, async t => {
  const home = box(t)
  const store = open(t)
  const log = join(home, 'runs')
  setOnMessage(store.db, ['sh', '-c', 'cat > /dev/null; echo run >> "$0"; sleep 2; echo done >> "$0"', log])
  arrive('once')
  const child = receiver(t)
  await until(() => lines(log).length === 1)
  child.kill('SIGTERM')
  assert.equal((await once(child, 'exit'))[0], 0)
  assert.deepEqual(lines(log), ['run', 'done'])
  arrive('once', 'next')
  receiver(t)
  await until(() => has(store, 'next') && lines(log).length === 4)
  await sleep(500)
  assert.equal(lines(log).length, 4)
})

test('a message that takes the receiver down is tried three times and does not hold up later ones', { timeout: 60000 }, async t => {
  const home = box(t)
  const store = open(t)
  const log = join(home, 'runs')
  setOnMessage(store.db, ['sh', '-c', 'b=$(cat); case "$b" in *poison*) echo poison >> "$0"; kill -9 $PPID;; *) echo good >> "$0";; esac', log])
  arrive('poison')
  for (let n = 1; n <= 3; n++) {
    assert.deepEqual(await once(receiver(t), 'exit'), [null, 'SIGKILL'])
    assert.equal(lines(log).length, n)
  }
  arrive('poison', 'later')
  receiver(t)
  await until(() => lines(log).length === 4)
  assert.equal(lines(log)[3], 'good')
  await until(() => showOnMessage(store.db).last_error === null)
  assert.equal(cli('status').missed, 1)
  const { messages, cursor, next } = cli('on-message', '--missed')
  assert.deepEqual(messages.map(m => [m.id, m.text, m.tries, m.error]), [['poison', 'poison', 3, 'unfinished']])
  assert.match(next, new RegExp(`on-message --done ${cursor}\\.`))
  for (const wrong of ['x', '-1', '1.5', '']) assert.equal(cli('on-message', `--done=${wrong}`).error.code, 'usage')
  assert.equal(cli('on-message', '--missed', '--off').error.code, 'usage')
  assert.equal(cli('on-message').missed, 1)
  assert.equal(cli('on-message', '--done', String(cursor)).missed, undefined)
  assert.equal(cli('status').missed, undefined)
})

test('a receiver repairs the engine that a stopped update left behind', { skip: process.platform !== 'linux', timeout: 30000 }, async t => {
  const home = box(t)
  const store = open(t)
  const jar = join(home, '.freebubbles/engine/daemon.jar')
  chmodSync(jar, 0o600)
  appendFileSync(jar, 'another version')
  const pin = readFileSync('engine/build.sh', 'utf8').match(new RegExp(`linux-${process.arch}\\)[^)]*?ob_sha=(\\w+)`))[1]
  writeFileSync(join(home, '.freebubbles/engine/OpenBubbles/.archive-sha256'), pin)
  arrive('after')
  receiver(t)
  await until(() => has(store, 'after'))
  assert.deepEqual(readFileSync(jar), readFileSync('engine/daemon.jar'))
})

for (const command of ['the receiver', 'setup']) {
  test(`${command} puts back the engine that a killed update set aside, without a download`, { skip: process.platform !== 'linux', timeout: 30000 }, async t => {
    const home = box(t)
    const store = open(t)
    const engine = join(home, '.freebubbles/engine')
    const previous = join(engine, 'OpenBubbles/previous')
    const pin = readFileSync('engine/build.sh', 'utf8').match(new RegExp(`linux-${process.arch}\\)[^)]*?ob_sha=(\\w+)`))[1]
    mkdirSync(previous)
    renameSync(join(engine, 'OpenBubbles/lib'), join(previous, 'lib'))
    renameSync(join(engine, 'daemon.jar'), join(previous, 'daemon.jar'))
    writeFileSync(join(previous, '.archive-sha256'), pin)
    writeFileSync(join(engine, 'OpenBubbles/.archive-sha256'), 'a'.repeat(64))
    writeFileSync(join(engine, 'daemon.jar'), 'another version')
    const bin = join(home, 'offline')
    mkdirSync(bin)
    writeFileSync(join(bin, 'node'), `#!/bin/sh\n[ "$1" != --input-type=module ] || { echo >> "${home}/downloads"; exit 1; }\nexec "${process.execPath}" "$@"\n`, { mode: 0o700 })
    process.env.PATH = `${bin}:${process.env.PATH}`
    arrive('after')
    if (command === 'setup') assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
    else receiver(t)
    await until(() => has(store, 'after'))
    assert.equal(existsSync(join(home, 'downloads')), false)
    assert.equal(existsSync(previous), false)
    assert.equal(readFileSync(join(engine, 'OpenBubbles/.archive-sha256'), 'utf8'), pin)
    assert.deepEqual(readFileSync(join(engine, 'daemon.jar')), readFileSync('engine/daemon.jar'))
  })
}

test('a send that had to reconnect ends, so it does not keep the engine from the receiver', { timeout: 30000 }, async t => {
  box(t)
  const owner = open(t)
  owner.stayOnline({ owner: true })
  await until(() => owner.engine.ready && owner.engine.server)
  owner.engine.pending.set(-1, { resolve() {}, reject() {} })
  const child = spawn('bin/freebubbles', ['--json', 'send', friend, 'reconnects'], { stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  await until(() => owner.engine.sendDue)
  owner.engine.close()
  assert.equal((await once(child, 'exit'))[0], 0)
  assert.equal(pushes().length, 1)
})

test('during an import a file goes out on the first try and an approval waits for its turn', { timeout: 30000 }, async t => {
  const home = box(t)
  const owner = open(t)
  await owner.connect()
  const { engine } = owner
  const order = []
  const { write } = engine.output
  engine.output.write = (line, ...rest) => {
    order.push(JSON.parse(line).method)
    return write.call(engine.output, line, ...rest)
  }
  let importing = true
  const pages = (async () => {
    while (importing) await engine.call('history-chats')
  })()
  t.after(() => { importing = false })
  const path = join(home, 'a.png')
  writeFileSync(path, 'x')
  const context = { provider: owner, people: new People(owner.db, owner.handles), level: () => 'send' }
  assert.equal((await act(context, 'send', { to: friend, files: [path] })).state, 'sent')
  const calls = order.filter(method => ['upload', 'push', 'history-chats'].includes(method))
  assert.equal(calls[calls.indexOf('upload') + 1], 'push')
  assert.equal(calls.filter(method => method === 'upload').length, 1)
  assert.equal((await sendNow({ provider: owner }, owner.propose('direct', { address: friend, text: 'approved', request_id: 'approved-1' }))).state, 'accepted')
  importing = false
  await pages
})

test('an import goes on while an agent keeps asking for the status', { timeout: 30000 }, async t => {
  box(t)
  const owner = open(t)
  owner.stayOnline({ owner: true })
  await until(() => owner.engine.ready && owner.engine.server)
  const agent = open(t)
  await agent.connect()
  await agent.sms()
  let imported = false
  const running = owner.syncHistory().then(() => { imported = true })
  for (let i = 0; i < 12 && !imported; i++) {
    await sleep(500)
    await agent.sms()
  }
  assert.ok(imported, 'twelve status checks held the import back')
  await running
})

test('an import still waits for each step of an SMS with a photo', { timeout: 30000 }, async t => {
  const home = box(t)
  process.env.FAKE_PHONE = 'tel:+15550100008,tel:+15550100009'
  const owner = open(t)
  owner.stayOnline({ owner: true })
  await until(() => owner.engine.ready && owner.engine.server)
  const agent = open(t)
  await agent.connect()
  const { call } = agent.engine
  agent.engine.call = async (...args) => {
    const result = await call.apply(agent.engine, args)
    await sleep(200)
    return result
  }
  const { engine } = owner
  const order = []
  const { write } = engine.output
  engine.output.write = (line, ...rest) => {
    order.push(JSON.parse(line).method)
    return write.call(engine.output, line, ...rest)
  }
  let importing = true
  const pages = (async () => {
    while (importing) await engine.call('history-chats')
  })()
  t.after(() => { importing = false })
  await agent.sms()
  await until(() => order.includes('history-chats'))
  const path = join(home, 'a.png')
  writeFileSync(path, 'x')
  order.length = 0
  const context = { provider: agent, people: new People(agent.db, agent.handles), level: () => 'send' }
  assert.equal((await act(context, 'send', { to: '+15550100001', files: [path], sms: true })).state, 'sent')
  importing = false
  await pages
  assert.deepEqual(order.slice(order.indexOf('sms-status'), order.indexOf('push') + 1), ['sms-status', 'sms-status', 'upload', 'push'])
  assert.equal(pushes().length, 1)
})

test('a text and a file go out before photos that still wait, and every photo arrives', { timeout: 30000 }, async t => {
  const home = box(t)
  const owner = open(t)
  await owner.connect()
  const { engine } = owner
  const order = []
  const started = Promise.withResolvers()
  const { write } = engine.output
  engine.output.write = (line, ...rest) => {
    const { method } = JSON.parse(line)
    order.push(method)
    if (method !== 'download') return write.call(engine.output, line, ...rest)
    started.resolve()
    return setTimeout(() => write.call(engine.output, line, ...rest), 400)
  }
  const photos = Array.from({ length: 4 }, (_, i) =>
    engine.call('download', { source: { inline: 'eA==' }, path: join(home, `photo-${i}`), limit: 10 }))
  await started.promise
  const path = join(home, 'a.png')
  writeFileSync(path, 'x')
  const context = { provider: owner, people: new People(owner.db, owner.handles), level: () => 'send' }
  assert.equal((await act(context, 'send', { to: friend, files: [path] })).state, 'sent')
  assert.equal((await act(context, 'send', { to: friend, text: 'also' })).state, 'sent')
  assert.deepEqual((await Promise.all(photos)).map(({ size }) => size), [1, 1, 1, 1])
  const calls = order.filter(method => ['upload', 'push', 'download'].includes(method))
  assert.equal(calls[calls.indexOf('upload') + 1], 'push')
  assert.equal(calls.filter(method => method === 'upload').length, 1)
  assert.ok(calls.lastIndexOf('push') < calls.lastIndexOf('download'))
  assert.equal(pushes().length, 2)
})

test('photos keep arriving while several agents ask for the status without a pause', { timeout: 20000 }, async t => {
  const home = box(t)
  const owner = open(t)
  await owner.connect()
  const { engine } = owner
  const { write } = engine.output
  engine.output.write = (line, ...rest) => setTimeout(() => write.call(engine.output, line, ...rest), 50)
  let asking = true
  t.after(() => { asking = false })
  const agents = Array.from({ length: 3 }, async () => {
    while (asking) await owner.sms()
  })
  await sleep(200)
  const photos = Array.from({ length: 3 }, (_, i) =>
    engine.call('download', { source: { inline: 'eA==' }, path: join(home, `photo-${i}`), limit: 10 }))
  assert.equal(await Promise.race([Promise.all(photos).then(done => done.length), sleep(10000)]), 3)
  asking = false
  await Promise.all(agents)
})

test('a send that gave up cannot be approved later, and the same text can be sent again', { timeout: 40000 }, async t => {
  box(t)
  const provider = open(t)
  await provider.connect()
  const context = { provider, people: new People(provider.db, provider.handles), level: () => 'send' }
  provider.engine.pending.set(-1, { resolve() {}, reject() {} })
  const error = await act(context, 'send', { to: friend, text: 'once' }).catch(caught => caught)
  assert.equal(error.code, 'engine_busy')
  assert.equal(provider.proposal(error.details.request_id).state, 'failed')
  assert.deepEqual(provider.waiting(), [])
  provider.engine.pending.delete(-1)
  assert.equal((await act(context, 'send', { to: friend, text: 'once' })).state, 'sent')
  assert.equal(pushes().length, 1)
})

test('an SMS waits for the iPhone without holding up other sends', { timeout: 30000 }, async t => {
  box(t)
  process.env.FAKE_PHONE = 'tel:+15550100009'
  process.env.FAKE_SMS = 'pending'
  const provider = open(t)
  await provider.connect()
  const context = { provider, people: new People(provider.db, provider.handles), level: () => 'send' }
  const sms = act(context, 'send', { to: '+15550100001', text: 'by sms', sms: true })
  await until(() => pushes().length === 1)
  assert.equal((await act(context, 'send', { to: friend, text: 'meanwhile' })).state, 'sent')
  provider.engine.child.stdio[3].push(Buffer.from(JSON.stringify({ event: 'sms_confirm_sent', ok: true, id: 'answer', ack: 'answer', sender: 'me',
    members: ['tel:+15550100001'], target: pushes()[0].uuid, isGroup: false, time: new Date().toISOString() }) + '\n'))
  assert.equal((await sms).state, 'sent')
})

test('a new group that was going out when the engine died is in the history afterwards', { timeout: 30000 }, async t => {
  for (const service of [undefined, 'sms']) {
    box(t)
    process.env.FAKE_PHONE = 'tel:+15550100009'
    process.env.FAKE_FAILURE = 'dies_mid_send'
    const provider = open(t)
    await provider.connect()
    const members = ['tel:+15550100001', 'tel:+15550100002']
    await assert.rejects(provider.decide(provider.propose('groupsend', { members, text: 'all', ...(service && { service }), request_id: 'new-group-1' }), true))
    delete process.env.FAKE_FAILURE
    await provider.online()
    await provider.engine.received
    const { state, result } = provider.proposal('new-group-1')
    assert.equal(state, 'accepted')
    assert.deepEqual(provider.chat(result.chat).members, members)
    assert.equal(provider.message(provider.locate(result.message)).text, 'all')
    assert.equal(pushes()[0].group_id, service ? undefined : result.chat.slice('group:'.length).toUpperCase())
  }
})

test('a new chat with a number that has no country code asks for it, and a short code keeps working', { timeout: 20000 }, async t => {
  box(t)
  process.env.FAKE_PHONE = 'tel:+15550100009'
  const provider = open(t)
  await provider.connect()
  provider.db.exec("INSERT INTO contacts VALUES ('tel:4165550123','Bob Stone'), ('tel:54321','My Bank')")
  const context = { provider, people: new People(provider.db, provider.handles), level: () => 'send' }
  await assert.rejects(act(context, 'send', { to: 'Bob Stone', text: 'hi' }), { code: 'no_country_code' })
  append(provider.db, { chats: [{ id: 'tel:72345', title: 'tel:72345', members: ['tel:72345'] }],
    messages: [{ id: 'code', chat: 'tel:72345', sender: 'tel:72345', time: new Date().toISOString(), text: '1234', service: 'sms' }] })
  assert.equal((await act(context, 'send', { to: 'tel:72345', text: 'STOP' })).state, 'sent')
  assert.equal((await act(context, 'send', { to: 'My Bank', text: 'BAL', sms: true })).state, 'sent')
  assert.deepEqual(pushes().map(({ participants }) => participants), [['tel:72345'], ['tel:54321']])
})

test('an empty country-code repair keeps existing names and can be retried', async t => {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  process.env.FAKE_EMPTY = '1'
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  const provider = open(t)
  await provider.connect()
  provider.db.exec("INSERT OR REPLACE INTO contacts VALUES ('tel:4165550123','Bob Stone'), ('mailto:friend@example.invalid','A Friend')")
  await provider.repairContacts()
  const names = () => provider.db.prepare('SELECT name FROM contacts WHERE name<>handle ORDER BY name').all().map(row => row.name)
  assert.deepEqual(names(), ['A Friend', 'Bob Stone'])
  await provider.repairContacts()
  assert.equal(requests().filter(({ method }) => method === 'contacts-sync').length, 2)
})

test('the receiver reads contacts again when earlier ones have no country code', { timeout: 20000 }, async t => {
  box(t)
  const store = open(t)
  store.db.exec("INSERT INTO contacts VALUES ('tel:4165550123','Bob Stone')")
  receiver(t)
  await until(() => requests().some(({ method }) => method === 'contacts-sync'))
  await until(() => !store.db.prepare("SELECT 1 FROM contacts WHERE handle='tel:4165550123'").get())
  store.db.exec("INSERT INTO contacts VALUES ('tel:4165550123','Bob Stone')")
  const provider = open(t)
  await provider.connect()
  await provider.repairContacts()
  assert.equal(requests().filter(({ method }) => method === 'contacts-sync').length, 1)
})

const guid = '0A1B2C3D-0000-4000-8000-000000000009'
const team = `group:${guid.toLowerCase()}`
const [ann, bo, cy, di] = [1, 2, 3, 4].map(n => `tel:+1555010000${n}`)
const minutesAgo = n => new Date(Date.now() - n * 60000).toISOString()
const inTeam = (id, minutes, members, data = {}) => ({ ...frame(id), sender: ann, members, isGroup: true, conversation: guid,
  title: 'Team', time: minutesAgo(minutes), ack: `ack-${id}`, ...data })
const inCloud = (id, minutes, data = {}) => ({ kind: 'message', id, chat: 'team-key', sender: ann, time: minutesAgo(minutes), text: id, ...data })

function cloud(home, members, messages, files = [], chat = {}) {
  process.env.FAKE_ICLOUD = join(home, 'icloud.json')
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [{ id: team, keys: ['team-key'], members, title: 'Team', group_id: guid, ...chat }], messages, files }))
}

test('a group send goes to the people of the newest live message or of iCloud, and stops when joins and leaves do not fit', { timeout: 40000 }, async t => {
  const home = box(t)
  const change = (id, minutes, data) => inCloud(id, minutes, { kind: 'event', event: 'change_participants', data })
  cloud(home, [ann, bo, cy], [inCloud('both', 50), change('joined', 70, { added: [cy] }), change('gone', 65, { removed: [di] })])
  const provider = open(t)
  await provider.connect()
  const context = () => ({ provider, people: new People(provider.db, provider.handles), level: () => 'send' })
  const members = () => provider.chat(team).members
  const sent = async people => {
    const count = pushes().length
    assert.equal((await act(context(), 'react', { chat: team, message: 'both', reaction: count % 2 ? 'love' : 'laugh' })).state, 'sent')
    await act(context(), 'typing', { chat: team })
    assert.equal((await act(context(), 'send', { to: team, text: `hi ${count}` })).state, 'sent')
    assert.equal(pushes().length, count + 3)
    for (const push of pushes().slice(count)) assert.deepEqual([push.participants, push.group_id, push.group_name], [people, guid, 'Team'])
  }
  const refused = async () => {
    for (const [command, args] of [['send', { to: team, text: `refused ${pushes().length}` }], ['react', { chat: team, message: 'both', reaction: 'dislike' }], ['typing', { chat: team }]]) {
      await assert.rejects(act(context(), command, args), { code: 'members_unknown' }, command)
    }
  }
  await provider.syncHistory()
  await sent([ann, bo, cy])

  const left = inCloud('left', 45, { kind: 'event', event: 'group_action', sender: bo, data: {} })
  cloud(home, [ann, bo, cy], [inCloud('both', 50), left])
  await provider.syncHistory()
  await refused()
  cloud(home, [ann, cy], [inCloud('both', 50), left])
  await provider.syncHistory()
  await sent([ann, cy])

  provider.record(inTeam('both', 40, [ann, bo, cy, di]))
  assert.deepEqual(members(), [ann, bo, cy, di])
  provider.record(inTeam('older', 60, [ann, bo]))
  assert.deepEqual(members(), [ann, bo, cy, di], 'an older message changes nothing')
  await sent([ann, bo, cy, di])
  await provider.syncHistory()
  assert.deepEqual(members(), [ann, bo, cy, di], 'an import that brings nothing new changes nothing')
  await sent([ann, bo, cy, di])

  cloud(home, [ann, bo, cy], [change('removed', 30, { removed: [di] })])
  await provider.syncHistory()
  await sent([ann, bo, cy])
  cloud(home, [ann, bo], [inCloud('missed', 20)])
  await provider.syncHistory()
  await refused()

  provider.record(inTeam('changed', 10, [ann, bo, cy, di], { event: 'change_participants', parts: undefined, participants: [ann, cy, di, me], group_version: 2 }))
  assert.deepEqual(members(), [ann, cy, di])
  await sent([ann, cy, di])
})

test('everything goes out from the own address of the newest live message, otherwise from a phone number, whatever iCloud says', { timeout: 40000 }, async t => {
  const home = box(t)
  const [first, number] = ['tel:+15550100008', 'tel:+15550100009']
  process.env.FAKE_PHONE = `${first},${number}`
  cloud(home, [ann, bo], [inCloud('in team', 50), inCloud('in cloud', 50, { chat: cy, direct: cy, sender: cy })], [], { own: me })
  const store = JSON.parse(readFileSync(process.env.FAKE_ICLOUD))
  store.chats.push({ id: cy, keys: [cy], members: [cy], own: me })
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify(store))
  const provider = open(t)
  await provider.connect()
  assert.deepEqual(provider.handles, [me, first, number])
  const context = () => ({ provider, people: new People(provider.db, provider.handles), level: () => 'send' })
  const senders = async (chat, message, own) => {
    const count = pushes().length
    for (const [command, args] of [['send', { to: chat, text: `hi ${count}` }], ['send', { to: chat, text: `re ${count}`, reply_to: message }],
      ['react', { chat, message, reaction: 'love' }], ['react', { chat, message, reaction: 'love', remove: true }], ['typing', { chat }], ['mark-read', { chat }]]) {
      await act(context(), command, args)
    }
    assert.deepEqual(pushes().slice(count).map(push => push.sender), Array(6).fill(own))
  }
  await provider.syncHistory()
  await senders(team, 'in team', first)
  await senders(cy, 'in cloud', first)
  provider.record({ ...frame('an SMS'), sender: cy, members: [cy], service: 'sms', sms: { is_phone: false, using_number: number }, own: number, time: minutesAgo(5) })
  await act(context(), 'react', { chat: cy, message: 'in cloud', reaction: 'laugh' })
  assert.equal(pushes().at(-1).sender, first, 'an SMS does not make the address from iCloud a live one')
  provider.record({ ...inTeam('live in team', 5, [ann, bo]), own: number })
  await provider.syncHistory()
  await senders(team, 'live in team', number)
  assert.deepEqual(new Set(pushes().filter(push => push.participants.length > 1).map(push => push.group_id)), new Set([guid]))

  provider.record({ ...frame('to the number'), own: number, time: minutesAgo(3) })
  await senders(friend, 'to the number', number)
  provider.record({ ...frame('to the email'), own: me, time: minutesAgo(2) })
  await senders(friend, 'to the email', me)
  provider.record({ ...frame('late'), own: number, time: minutesAgo(4) })
  await act(context(), 'typing', { chat: friend })
  assert.equal(pushes().at(-1).sender, me, 'an older message changes nothing')
  provider.record({ ...frame('to an address that is gone'), own: 'mailto:gone@example.invalid' })
  await senders(friend, 'to an address that is gone', first)

  await act(context(), 'send', { to: di, text: 'new' })
  await act(context(), 'send', { to: `${ann},${di}`, text: 'new group' })
  assert.deepEqual(pushes().slice(-2).map(push => push.sender), [first, first])
  assert.match(pushes().at(-1).group_id, /^[0-9A-F-]{36}$/)
})

test('a copy of a group under its ID in lower case does not take over the original', { timeout: 30000 }, async t => {
  const home = box(t)
  const number = process.env.FAKE_PHONE = 'tel:+15550100009'
  const original = { id: team, keys: ['team-key'], members: [ann, bo], title: 'Team', group_id: guid, own: number }
  const copy = { ...original, keys: ['copy-key'], group_id: guid.toLowerCase(), own: me }
  for (const chats of [[original, copy], [copy, original]]) {
    process.env.FAKE_ICLOUD = join(home, 'icloud.json')
    writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats, messages: [inCloud('both', 50)], files: [] }))
    const provider = open(t)
    await provider.connect()
    const context = { provider, people: new People(provider.db, provider.handles), level: () => 'send' }
    const check = async () => {
      await act(context, 'typing', { chat: team })
      assert.deepEqual([pushes().at(-1).group_id, pushes().at(-1).sender], [guid, number])
    }
    await provider.syncHistory()
    await check()
    provider.record({ ...inTeam(crypto.randomUUID(), 4, [ann, bo]), conversation: guid.toLowerCase(), own: me })
    await check()
    provider.db.exec('DELETE FROM routes')
    provider.record({ ...inTeam(crypto.randomUUID(), 3, [ann, bo]), conversation: guid.toLowerCase(), own: me })
    await provider.syncHistory()
    await check()
    provider.engine.close()
    await provider.engine.exited()
    provider.db.exec('DELETE FROM routes; DELETE FROM messages; DELETE FROM chats')
  }
})

test('after an update the next catch-up reads the iCloud chats again for the own address and the exact group ID', { timeout: 30000 }, async t => {
  const home = box(t)
  const second = process.env.FAKE_PHONE = 'mailto:second@example.invalid'
  process.env.FAKE_LOG = join(home, 'requests')
  cloud(home, [ann, bo], [inCloud('both', 50)], [], { own: second })
  const provider = open(t)
  await provider.connect()
  await provider.syncHistory()
  provider.db.exec('DELETE FROM routes; ALTER TABLE import_chats DROP COLUMN group_id; ALTER TABLE import_chats DROP COLUMN own')
  await provider.syncHistory({ changes: true })
  assert.match(lines(process.env.FAKE_LOG).at(-2), /^history-messages 1/, 'messages are not read again')
  await act({ provider, people: new People(provider.db, provider.handles), level: () => 'send' }, 'send', { to: team, text: 'hi' })
  assert.deepEqual([pushes().at(-1).group_id, pushes().at(-1).sender], [guid, second], 'an account without a phone number uses the address from iCloud')
})

test('the approval names the sending address when it does not come from a live message', { timeout: 30000 }, async t => {
  box(t)
  const number = process.env.FAKE_PHONE = 'tel:+15550100009'
  const provider = open(t)
  await provider.connect()
  provider.record({ ...frame('usual'), own: number })
  const asked = (kind, params) => {
    const { id } = provider.propose(kind, { request_id: crypto.randomUUID(), text: 'hi', ...params })
    const { status, stdout } = spawnSync('python3', ['test/terminal.py', 'approve', id, 'n', '--mode', 'live'], { encoding: 'utf8', timeout: 10000 })
    assert.equal(status, 0, stdout)
    return stdout
  }
  provider.record({ ...inTeam('old', 5, [ann, bo]), own: undefined })
  assert.match(asked('send', { chat: friend }), /Send "hi" to \S+@\S+\? \[y\/N\]/)
  assert.match(asked('direct', { address: ann }), /Send "hi" to \S+, from \+15550100009\? \[y\/N\]/)
  append(provider.db, { chats: [{ id: cy, title: cy, members: [cy] }], messages: [] })
  for (const own of [me, number]) {
    provider.db.prepare('INSERT OR REPLACE INTO routes VALUES (?,NULL,?,NULL)').run(cy, own)
    assert.match(asked('send', { chat: cy }), /Send "hi" to \S+, from \+15550100009\? \[y\/N\]/)
  }
  assert.match(asked('send', { chat: team }), /Send "hi" to Team \(.+\), from \+15550100009\? \[y\/N\]/)
})

test('dates that an earlier version stored in 1970 are repaired, and an import brings the exact time', { timeout: 20000 }, async t => {
  const home = box(t)
  const provider = open(t)
  append(provider.db, { chats: [{ id: friend, title: friend, members: [friend] }], messages: [
    { id: 'wrong', chat: friend, sender: friend, time: '1970-01-01T00:29:57.889Z', text: 'late', content: {} },
    { id: 'right', chat: friend, sender: friend, time: '2026-12-20T10:00:00.5Z', text: 'early', content: {} }] })
  cloud(home, [ann, bo], [{ kind: 'message', id: 'wrong', chat: friend, direct: friend, sender: friend, time: '2026-12-21T21:41:07.250Z', text: 'late' }])
  provider.db.exec("UPDATE messages SET read='1970-01-01T00:29:57.890Z' WHERE id='wrong'")
  await provider.connect()
  const times = () => ({ ...provider.db.prepare("SELECT time, read FROM messages WHERE id='wrong'").get() })
  assert.deepEqual(times(), { time: '2026-12-21T21:36:40Z', read: '2026-12-21T21:53:20Z' })
  assert.equal(provider.db.prepare("SELECT time FROM messages WHERE id='right'").get().time, '2026-12-20T10:00:00.5Z')
  assert.equal(new People(provider.db).last(friend), times().time)
  await provider.syncHistory()
  assert.equal(times().time, '2026-12-21T21:41:07.250Z')
})

test('a connect repairs what an older version writes after the update, without reading the whole store', { timeout: 20000 }, async t => {
  box(t)
  const before = open(t)
  await before.connect()
  const phone = { is_phone: false, using_number: 'tel:+15550100009', from_handle: '+15550100001' }
  const row = (id, data) => ({ id, chat: friend, sender: friend, time: '2026-12-20T10:00:00Z', text: id, content: {}, ...data })
  append(before.db, { chats: [{ id: friend, title: friend, members: [friend] }], messages: [
    row('date', { time: '1970-01-01T00:29:57.889Z' }), row('receipt'), row('text', { sender: 'me', service: 'sms', content: { sms: phone } }), row('right')] })
  before.db.exec(`UPDATE messages SET read='1970-01-01T00:29:57.890Z' WHERE id='receipt';
    INSERT INTO events (id,kind,chat,time) VALUES ('joined','change_participants','${friend}','1970-01-01T00:29:57.889Z')`)
  before.engine.close()
  await before.engine.exited()

  const provider = open(t)
  const { db } = provider
  const statements = []
  for (const name of ['exec', 'prepare']) {
    const run = db[name].bind(db)
    t.mock.method(db, name, sql => {
      statements.push(sql)
      return run(sql)
    })
  }
  await provider.connect()
  t.mock.restoreAll()
  const rows = Object.fromEntries(db.prepare('SELECT id, sender, time, read FROM messages').all().map(({ id, ...data }) => [id, data]))
  assert.equal(rows.date.time, '2026-12-21T21:36:40Z')
  assert.equal(rows.receipt.read, '2026-12-21T21:53:20Z')
  assert.equal(rows.text.sender, 'tel:+15550100001')
  assert.deepEqual(rows.right, { sender: friend, time: '2026-12-20T10:00:00Z', read: null })
  assert.equal(db.prepare("SELECT time FROM events WHERE id='joined'").get().time, '2026-12-21T21:36:40Z')
  const plan = statements.filter(sql => /^\s*(SELECT|UPDATE|INSERT|DELETE)/.test(sql))
    .flatMap(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()).map(step => step.detail).join('\n')
  assert.match(plan, /messages/)
  assert.doesNotMatch(plan, /SCAN (messages|events)(?! USING INDEX wrong_)/)
})

test('a message with damaged content is stored and does not stop the next connect', { timeout: 20000 }, async t => {
  box(t)
  const provider = open(t)
  await provider.connect()
  provider.db.prepare("INSERT INTO messages (id,sender,service,content) VALUES ('damaged','me','sms','{')").run()
  provider.engine.child.kill('SIGKILL')
  await provider.engine.exited()
  await provider.reconnect()
  assert.ok(has(provider, 'damaged'))
})

test('a disk without room for the repair indexes does not stop a connect or a repair', { timeout: 20000 }, async t => {
  box(t)
  const provider = open(t)
  append(provider.db, { chats: [{ id: friend, title: friend, members: [friend] }], messages: [
    { id: 'wrong', chat: friend, sender: friend, time: '1970-01-01T00:29:57.889Z', text: 'late', content: {} }] })
  provider.db.exec('DROP INDEX IF EXISTS wrong_times; DROP INDEX IF EXISTS wrong_event_times; DROP INDEX IF EXISTS wrong_senders; VACUUM')
  provider.db.exec(`PRAGMA max_page_count=${provider.db.prepare('PRAGMA page_count').get().page_count}`)
  await provider.connect()
  assert.equal(provider.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name GLOB 'wrong_*'").get().n, 0)
  assert.equal(provider.db.prepare("SELECT time FROM messages WHERE id='wrong'").get().time, '2026-12-21T21:36:40Z')
})

test('an update from iCloud brings only what is new, also when it comes in pieces or fails first', { timeout: 40000 }, async t => {
  const home = box(t)
  process.env.FAKE_LOG = join(home, 'requests')
  const asked = () => lines(process.env.FAKE_LOG).filter(line => line.startsWith('history-messages')).at(-1)
  const ids = () => provider.db.prepare('SELECT id FROM messages ORDER BY time').all().map(({ id }) => id)
  const old = inCloud('old', 90)
  cloud(home, [ann, bo], [inCloud('older', 100), old])
  const provider = open(t)
  await provider.connect()
  provider.db.exec('DELETE FROM messages')
  await provider.syncHistory({ since: old.time })
  assert.deepEqual(ids(), ['old'])

  const photo = inCloud('photo', 50, { files: [{ id: 'at_0_photo', part: 0 }] })
  const all = [inCloud('older', 100), old, photo, inCloud('lost', 40, { chat: 'new-key' }), inCloud('older again', 100)]
  cloud(home, [ann, bo])
  await assert.rejects(provider.syncHistory({ changes: true }), { code: 'history_failed' })
  cloud(home, [ann, bo], all)
  await provider.syncHistory({ changes: true })
  assert.equal(asked(), 'history-messages 2', 'a failed update does not start over')
  assert.deepEqual(ids(), ['old', 'photo', 'lost'], 'what the owner left out stays out')
  assert.equal(provider.locate('lost').chat, 'history:new-key')

  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ messages: all, files: [{ record: 'record-1', id: 'at_0_photo', name: 'a.jpeg' }],
    chats: [{ id: team, keys: ['team-key'], members: [ann, bo], title: 'Team' }, { id: 'group:new', keys: ['new-key'], members: [ann, cy], title: 'New' }] }))
  await provider.syncHistory({ changes: true })
  assert.equal(asked(), 'history-messages 5')
  assert.deepEqual(ids(), ['old', 'photo', 'lost'])
  assert.equal(provider.locate('lost').chat, 'group:new')
  assert.equal(provider.db.prepare("SELECT name FROM attachments WHERE message='photo'").get().name, 'a.jpeg')
  assert.equal(JSON.parse(provider.db.prepare("SELECT files FROM messages WHERE id='photo'").get().files)[0].name, 'a.jpeg')

  await provider.syncHistory()
  assert.equal(asked(), 'history-messages ', 'an import that the owner asks for reads everything')
  assert.deepEqual(ids(), ['older', 'older again', 'old', 'photo', 'lost'])

  provider.db.exec('DELETE FROM attachments; DELETE FROM messages')
  await provider.syncHistory({ since: new Date().toISOString() })
  cloud(home, [ann, bo], [...all, inCloud('late upload', 80)])
  await provider.syncHistory({ changes: true })
  assert.deepEqual(ids(), [], 'the date limit holds also when nothing was newer')
})

test('after a reconnect the receiver gets the messages that never arrived live', { timeout: 40000 }, async t => {
  const home = box(t)
  cloud(home, [ann, bo], [inCloud('old', 90)])
  const provider = open(t)
  saveHistory('imported')
  provider.stayOnline({ owner: true })
  followHistory(provider)
  await until(() => has(provider, 'old'))
  cloud(home, [ann, bo], [inCloud('old', 90), inCloud('missed', 5)])
  await sleep(500)
  assert.equal(has(provider, 'missed'), undefined)
  provider.engine.child.kill('SIGKILL')
  await until(() => has(provider, 'missed'))
})

// Every request for page 2 fails after `ms`, until `left` of them have.
function breakPage(engine, left, ms = 0) {
  const call = engine.call.bind(engine)
  const asked = []
  engine.call = async (method, params) => {
    if (params?.token !== 'page2' || engine.failure) return call(method, params)
    const request = { start: performance.now() }
    asked.push(request)
    if (asked.length > left) return call(method, params)
    await sleep(ms)
    request.end = performance.now()
    throw new Problem('history_failed', 'The line is down.')
  }
  return asked
}

for (const [where, ms, patience] of [['a terminal', 0], ['the background', 1300, 3000]]) test(`a page that fails in ${where} is asked for again, so the import goes on and keeps its pages`, { timeout: 30000 }, async t => {
  const home = box(t)
  process.env.FAKE_LOG = join(home, 'requests')
  const provider = open(t)
  await provider.connect()
  const close = t.mock.method(provider.engine.closed.promise, 'then')
  const asked = breakPage(provider.engine, 1, ms)
  assert.equal((await provider.syncHistory({ patience })).imported_messages, 2)
  assert.equal(asked.length, 2)
  assert.ok(asked[1].start - asked[0].end >= Math.max(ms, 1000) - 10, 'sends get as much time as the failed request took')
  assert.deepEqual(lines(process.env.FAKE_LOG).filter(line => line.startsWith('history-')),
    ['history-chats ', 'history-messages ', 'history-messages page2', 'history-attachments'])
  assert.equal(close.mock.callCount(), 0, 'a finished retry leaves no callback on the engine')
})

test('while a page waits to be asked for again, a send goes out and a stop is quick', { timeout: 30000 }, async t => {
  box(t)
  const provider = open(t)
  await provider.connect()
  const asked = breakPage(provider.engine, Infinity)
  const ended = provider.syncHistory({ patience: 420000 }).catch(error => error)
  await until(() => asked.length === 3)
  const context = { provider, people: new People(provider.db, provider.handles), level: () => 'send' }
  assert.equal((await act(context, 'send', { to: friend, text: 'now' })).state, 'sent')
  await until(() => asked.length === 4)
  const start = performance.now()
  await provider.end()
  assert.ok((await ended).waited > 6000, 'the next attempt counts from the first failure, also when the engine closes')
  assert.ok(performance.now() - start < 5000, 'the next request was 8 seconds away')
  assert.equal(asked.length, 4)
  assert.equal(lockHeld('import.lock'), false)
})

test('time spent on asking again for a page never puts the next attempt off', { timeout: 30000 }, async t => {
  box(t)
  const attempts = async (choice, spent) => {
    saveHistory(choice)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    syncBuiltinESMExports()
    const minutes = []
    let now = 0
    const provider = { online() {}, engine: {}, async syncHistory({ patience }) {
      minutes.push(Math.round(now / 60000))
      if (patience) now += spent
      throw Object.assign(new Problem('history_failed', 'The line is down.'), patience && { waited: spent })
    } }
    const following = followHistory(provider)
    while (now < 250 * 60000) {
      await new Promise(setImmediate)
      t.mock.timers.tick(1000)
      now += 1000
    }
    provider.ended = true
    t.mock.timers.tick(3600000)
    await following
    t.mock.timers.reset()
    syncBuiltinESMExports()
    return minutes
  }
  const today = [0, 1, 3, 7, 15, 31, 63, 123, 183, 243]
  assert.deepEqual(await attempts('imported', 423000), today)
  assert.deepEqual(await attempts('wanted', 0), today)
  assert.deepEqual(await attempts('wanted', 423000), [0, 15, 31, 63, 123, 183, 243])
})

const confirmed = id => `[2026-12-25 20:50:03.000001 +00:00] DEBUG [src/ids/identity_manager.rs:884] Certifying delivery for message ${id.toLowerCase()} notify false\n`
function engineLog(home) {
  const folder = join(home, '.freebubbles/state/logs')
  mkdirSync(folder, { recursive: true })
  return join(folder, 'java_rCURRENT.log')
}

test('the engine log is read once, also when a line comes in pieces and when a new file starts', t => {
  const home = liveFixture(t)
  const log = engineLog(home)
  const id = n => `0A1B2C3D-0000-4000-8000-${String(n).padStart(12, '0')}`
  const reader = new ConfirmedLog(join(home, '.freebubbles/state'))
  t.after(() => reader.close())
  assert.deepEqual([...reader.read()], [], 'there may be no log yet')
  writeFileSync(log, confirmed(id(1)) + 'x'.repeat(65500) + confirmed(id(2)) + confirmed(id(3)).slice(0, 110))
  assert.deepEqual([...reader.read()], [id(1), id(2)])
  appendFileSync(log, confirmed(id(3)).slice(110))
  assert.deepEqual([...reader.read()], [id(3)])
  appendFileSync(log, confirmed(id(4)))
  renameSync(log, log.replace('CURRENT', '00001'))
  writeFileSync(log, confirmed(id(5)))
  assert.deepEqual([...reader.read()], [id(4), id(5)])
  assert.deepEqual([...reader.read()], [])
})

test('a message that the engine confirmed to Apple but could not read is reported without its content', { timeout: 60000 }, async t => {
  const home = box(t)
  const log = engineLog(home)
  const id = letter => '0A1B2C3D-0000-4000-8000-00000000000' + letter
  writeFileSync(log, confirmed(id('A')))
  arrive(id('B'))
  const warnings = []
  const warn = ({ message }) => warnings.push(message)
  process.on('warning', warn)
  t.after(() => process.off('warning', warn))
  const provider = open(t)
  provider.stayOnline({ owner: true })
  await until(() => has(provider, id('B')))
  appendFileSync(log, confirmed(id('B')) + confirmed(id('C')) + 'recieved a private text\n' + confirmed(id('D')))
  await until(() => warnings.length)
  assert.match(warnings[0], /could not read 2 messages/, 'a stored message and a line from before the start do not count')
  assert.doesNotMatch(warnings[0], /0A1B2C3D|private/i)
  appendFileSync(log, 'another line\n')
  await sleep(17000)
  assert.equal(warnings.length, 1)
})

test('text with any character arrives whole, live, from iCloud and in a send, also through a shared receiver', { timeout: 40000 }, async t => {
  const home = box(t)
  const text = 'one\u2028two\u2029three\u0085four\r\nfive caf\u00e9 \u65e5\u672c \ud83c\udf89'
  cloud(home, [ann, bo], [inCloud('from iCloud', 5, { text })])
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([{ ...frame('live'), parts: [{ type: 'text', idx: 0, text }] }]))
  const owner = open(t)
  await owner.connect()
  await owner.engine.share(owner.handles)
  const peer = open(t)
  await peer.connect()
  assert.equal(peer.engine.child, undefined)
  const stored = id => owner.db.prepare('SELECT text FROM messages WHERE id=?').get(id)?.text
  assert.equal(stored('live'), text)
  await peer.syncHistory()
  assert.equal(stored('from iCloud'), text)
  for (const provider of [peer, owner]) {
    const sent = await act({ provider, people: new People(provider.db, provider.handles), level: () => 'send' }, 'send', { to: friend, text, request_id: crypto.randomUUID() })
    assert.equal(sent.state, 'sent')
    assert.equal(pushes().at(-1).parts[0].text, text)
    assert.equal(stored(sent.message ?? pushes().at(-1).uuid), text)
  }
  assert.equal(pushes().length, 2)
})
