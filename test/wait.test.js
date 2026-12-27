import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { saveSession } from '../src/engine.js'
import { clearOnMessage, forgetMissed, runOnMessage, setOnMessage, showMissed, showOnMessage } from '../src/on-message.js'
import { OpenBubbles } from '../src/provider.js'
import { cli, liveFixture } from './support.js'

const peer = 'mailto:friend@example.invalid'

function live(t) {
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); provider.db.close() })
  return provider
}

async function pair(t) {
  const home = liveFixture(t)
  const owner = live(t)
  await owner.connect()
  await owner.engine.share(owner.handles)
  const reader = live(t)
  await reader.connect()
  const receive = (id, { sender = peer, chat = peer, ...data } = {}) => owner.engine.child.stdio[3].push(Buffer.from(JSON.stringify({
    event: 'message', id, sender, members: [chat], time: new Date().toISOString(), service: 'imessage', parts: [{ type: 'text', idx: 0, text: id }], ...data
  }) + '\n'))
  return { home, owner, reader, receive }
}

const ids = page => page.messages.map(m => m.id)

test('a reader in another process wakes on commit and continues from its cursor', { timeout: 10000 }, async t => {
  const { reader, receive } = await pair(t)
  const waiting = reader.waitForMessages({ timeout: 5000 })
  const start = performance.now()
  receive('a')
  const page = await waiting
  assert.ok(performance.now() - start < 900, 'woken by the change, not by the one-second fallback')
  assert.deepEqual(ids(page), ['a'])
  receive('b')
  receive('c')
  await reader.engine.call('status')
  assert.deepEqual(ids(await reader.waitForMessages({ after: page.cursor, timeout: 5000 })).at(0), 'b')
})

test('waiting stays in its chat, times out with a cursor and stops on abort', { timeout: 10000 }, async t => {
  const { reader, receive } = await pair(t)
  const waiting = reader.waitForMessages({ chat: peer, timeout: 300 })
  receive('elsewhere', { sender: 'tel:+15550100001', chat: 'tel:+15550100001' })
  const empty = await waiting
  assert.deepEqual(empty.messages, [])
  assert.equal(empty.cursor, reader.status().cursor)
  const stop = new AbortController()
  const aborted = reader.waitForMessages({ timeout: 60000, signal: stop.signal })
  stop.abort()
  await assert.rejects(aborted, { name: 'AbortError' })
  await assert.rejects(reader.waitForMessages({ chat: 'missing', timeout: 1 }), { code: 'unknown_chat' })
})

test('waiting skips imported history and sends from freebubbles, but keeps texts the owner sends', { timeout: 15000 }, async t => {
  process.env.FAKE_FULL = '1'
  const { owner, reader, receive } = await pair(t)
  const { cursor } = reader.status()
  assert.ok((await owner.syncHistory()).imported_messages > 0)
  assert.deepEqual(ids(await reader.waitForMessages({ after: cursor, timeout: 0 })), [])
  const waiting = reader.waitForMessages({ after: cursor, timeout: 400 })
  const item = owner.propose('send', { chat: peer, text: 'from the agent', request_id: 'agent-send-1' })
  await owner.decide(item, true)
  assert.deepEqual(ids(await waiting), [])
  receive('note to self', { sender: 'me' })
  assert.deepEqual(ids(await reader.waitForMessages({ after: cursor, timeout: 5000 })), ['note to self'])
})

async function until(check) {
  while (!check()) await sleep(20)
}

test('on-message runs one command at a time with batched JSON and retries a failure', { timeout: 20000 }, async t => {
  const { home, owner, reader, receive } = await pair(t)
  const log = join(home, 'runs.ndjson')
  const script = join(home, 'wake.mjs')
  writeFileSync(script, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const input = JSON.parse(readFileSync(0, 'utf8'))
const [log, literal] = process.argv.slice(2)
appendFileSync(log, JSON.stringify({ start: Date.now(), literal, ids: input.messages.map(m => m.id), cursor: input.cursor }) + '\\n')
await new Promise(resolve => setTimeout(resolve, 300))
appendFileSync(log, JSON.stringify({ end: Date.now() }) + '\\n')
if (!existsSync(log + '.failed')) { writeFileSync(log + '.failed', ''); process.exit(3) }
`)
  chmodSync(script, 0o700)
  setOnMessage(reader.db, [script, log, '$(touch pwned); *'])
  runOnMessage(owner, { retryDelay: 10 }).catch(() => {})
  const runs = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  receive('a')
  await until(() => runs().length === 1)
  receive('b')
  receive('c')
  await until(() => showOnMessage(reader.db).last_error === 'exit 3')
  await until(() => runs().length === 4 && showOnMessage(reader.db).last_error === null)
  assert.deepEqual(runs().filter(run => run.ids).map(run => run.ids), [['a'], ['a', 'b', 'c']])
  assert.ok(runs()[2].start >= runs()[1].end)
  assert.equal(runs()[0].literal, '$(touch pwned); *')
  assert.ok(showOnMessage(reader.db).last_run)
  await sleep(200)
  assert.equal(runs().length, 4)
})

test('a slow SMS relay never wakes the agent on its own text or delays an answer', { timeout: 15000 }, async t => {
  const { owner, reader, receive } = await pair(t)
  const { cursor } = reader.status()
  const item = owner.propose('send', { chat: peer, text: 'relayed slowly', request_id: 'slow-relay-1' })
  owner.claim(item, 'sending')
  receive('relayed', { sender: 'me', service: 'sms', time: new Date(Date.now() - 50000).toISOString(),
    parts: [{ type: 'text', idx: 0, text: 'relayed slowly' }] })
  receive('answer')
  assert.deepEqual(ids(await reader.waitForMessages({ after: cursor, timeout: 5000 })), ['answer'])
})

test('on-message survives a command that cannot start and gives a new command its own retries', { timeout: 20000 }, async t => {
  const { home, owner, reader, receive } = await pair(t)
  const log = join(home, 'log')
  const cwd = process.cwd()
  t.after(() => process.chdir(cwd))
  const place = join(home, 'place')
  mkdirSync(place)
  process.chdir(place)
  setOnMessage(reader.db, ['sh', '-c', 'cat >/dev/null; echo A >> "$0"; exit 1', log])
  process.chdir(cwd)
  runOnMessage(owner, { retryDelay: 300 }).catch(() => {})
  rmSync(place, { recursive: true })
  writeFileSync(place, '')
  receive('a')
  await until(() => showOnMessage(reader.db).last_error === 'ENOTDIR')
  rmSync(place)
  await until(() => showOnMessage(reader.db).last_error === 'exit 1')
  setOnMessage(reader.db, ['sh', '-c', 'cat >/dev/null; echo B >> "$0"; exit 1', log])
  receive('b')
  await until(() => readFileSync(log, 'utf8').split('B').length === 4)
  receive('c')
  await until(() => readFileSync(log, 'utf8').split('B').length === 5)
})

test('every message gets three tries, and a missed one stays listed until the agent takes it off', { timeout: 30000 }, async t => {
  const { home, owner, reader, receive } = await pair(t)
  const log = join(home, 'log')
  const down = join(home, 'down')
  writeFileSync(down, '')
  setOnMessage(reader.db, ['sh', '-c', 'cat >> "$0"; test ! -f "$1"', log, down])
  runOnMessage(owner, { retryDelay: 400 }).catch(() => {})
  const runs = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const tries = id => runs().filter(run => ids(run).includes(id)).length
  receive('early')
  await until(() => tries('early') === 2)
  receive('late')
  await until(() => showOnMessage(reader.db).missed === 2)
  assert.deepEqual([tries('early'), tries('late')], [3, 3])
  rmSync(down)
  receive('next')
  await until(() => tries('next') === 1 && showOnMessage(reader.db).last_error === null)
  assert.equal(runs().at(-1).missed, 2)
  assert.deepEqual(ids(runs().at(-1)), ['next'])
  const list = showMissed(reader, rows => rows)
  assert.deepEqual(list.messages.map(m => [m.id, m.tries, m.error]), [['early', 3, 'exit 1'], ['late', 3, 'exit 1']])
  assert.match(list.next, new RegExp(`on-message --done ${list.cursor}\\b`))
  assert.throws(() => forgetMissed(reader.db, NaN), { code: 'usage' })
  assert.equal(forgetMissed(reader.db, 0).missed, 2)
  assert.equal(forgetMissed(reader.db, list.cursor).missed, undefined)
  assert.deepEqual(showMissed(reader, rows => rows).messages, [])
})

test('a page of long missed messages stays short, and its cursor clears only what it showed', { timeout: 30000 }, async t => {
  const { owner, reader, receive } = await pair(t)
  setOnMessage(reader.db, ['sh', '-c', 'exit 1'])
  runOnMessage(owner, { retryDelay: 10 }).catch(() => {})
  const sent = Array.from({ length: 12 }, (_, i) => `long-${i}`)
  for (const id of sent) receive(id, { parts: [{ type: 'text', idx: 0, text: '"'.repeat(3000) }] })
  await until(() => showOnMessage(reader.db).missed === sent.length)
  const seen = []
  for (let left = sent.length; left;) {
    const page = showMissed(reader, rows => rows)
    assert.ok(JSON.stringify(page).length < 30000)
    seen.push(...ids(page))
    left = forgetMissed(reader.db, page.cursor).missed ?? 0
    assert.equal(left, page.left ?? 0)
  }
  assert.deepEqual(seen, sent)
})

test('changing or removing the command keeps what it left undone, and only that', { timeout: 30000 }, async t => {
  const { home, owner, reader, receive } = await pair(t)
  const log = join(home, 'log')
  const slow = ['sh', '-c', 'cat > /dev/null; echo run >> "$0"; sleep 2; echo end >> "$0"', log]
  const waiting = after => reader.arrivals({ after, limit: -1 }).messages
  const lines = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
  setOnMessage(reader.db, slow)
  runOnMessage(owner, { retryDelay: 10 }).catch(() => {})
  receive('running')
  await until(() => lines().length === 1)
  receive('waiting')
  await until(() => waiting(0).some(m => m.id === 'waiting'))
  forgetMissed(reader.db, 999999)
  setOnMessage(reader.db, ['sh', '-c', 'cat > /dev/null; echo new >> "$0"', log], waiting)
  await until(() => lines().includes('end') && showOnMessage(reader.db).missed === 1)
  const list = showMissed(reader, rows => rows)
  assert.deepEqual(list.messages.map(m => [m.id, m.tries, m.error]), [['waiting', 0, 'not_started']])
  receive('fresh')
  await until(() => lines().includes('new') && showOnMessage(reader.db).last_run)
  assert.deepEqual(lines(), ['run', 'end', 'new'], 'the new command never gets the old messages')
  assert.equal(clearOnMessage(reader.db, waiting).missed, 1)
  receive('after-off')
  await until(() => waiting(0).some(m => m.id === 'after-off'))
  assert.equal(showOnMessage(reader.db).missed, 1)
})

const terminal = (...args) => spawnSync('python3', ['-c', 'import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)',
  'bin/freebubbles', 'on-message', ...args], { encoding: 'utf8', timeout: 10000 })

const arrive = (owner, id) => owner.receive({ event: 'message', id, sender: peer, members: [peer], time: new Date().toISOString(),
  service: 'imessage', parts: [{ type: 'text', idx: 0, text: id }] })

test('setting the same on-message command again keeps waiting messages for the next run', { timeout: 20000 }, async t => {
  const home = liveFixture(t)
  saveSession(join(home, '.freebubbles/state'))
  const owner = live(t)
  const log = join(home, 'runs.ndjson')
  const command = ['--', 'sh', '-c', 'cat >> "$0"', log]
  assert.equal(terminal(...command).status, 0)
  await arrive(owner, 'waiting')
  assert.equal(terminal(...command).status, 0)
  assert.deepEqual(cli('on-message', '--missed').messages, [])
  runOnMessage(owner).catch(() => {})
  await until(() => showOnMessage(owner.db).last_run)
  assert.deepEqual(ids(JSON.parse(readFileSync(log, 'utf8'))), ['waiting'])
})

test('changing the working directory or PATH replaces the on-message command even with the same arguments', async t => {
  const home = liveFixture(t)
  const owner = live(t)
  const cwd = process.cwd()
  t.after(() => process.chdir(cwd))
  const waiting = after => owner.arrivals({ after, limit: -1 }).messages
  const set = () => setOnMessage(owner.db, [process.execPath, '--version'], waiting)
  set()
  await arrive(owner, 'before-cwd')
  process.chdir(home)
  assert.equal(set().missed, 1)
  await arrive(owner, 'before-path')
  process.env.PATH += `:${home}`
  assert.equal(set().missed, 2)
  await arrive(owner, 'before-off')
  assert.equal(clearOnMessage(owner.db, waiting).missed, 3)
  assert.deepEqual(ids(showMissed(owner, rows => rows)), ['before-cwd', 'before-path', 'before-off'])
})

test('only an interactive terminal can set the on-message command, and anyone local can show or remove it', { timeout: 20000 }, t => {
  liveFixture(t)
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  assert.equal(cli('on-message', '--', 'cat').error.code, 'owner_required')
  assert.equal(cli('on-message').command, null)
  assert.match(terminal('--', 'no-such-program-here').stdout, /unknown_command/)
  assert.equal(terminal('--', 'cat', '--json', '-n').status, 0)
  const { command } = cli('on-message')
  assert.match(command[0], /^\/.*\/cat$/)
  assert.deepEqual(command.slice(1), ['--json', '-n'])
  assert.equal(cli('on-message', '--off').command, null)
})
