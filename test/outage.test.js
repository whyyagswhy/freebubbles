import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { formatOutput } from '../src/output.js'
import { OpenBubbles } from '../src/provider.js'
import { followHistory, saveHistory } from '../src/setup.js'
import { invoke, tools } from '../src/tools.js'
import { cli, liveFixture } from './support.js'

const friend = 'mailto:friend@example.invalid'
const linux = process.platform !== 'linux' && 'Only Linux lists the open sockets of a process.'
const arrive = (...ids) => writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(ids.map(id => ({ event: 'message', id, sender: friend,
  members: [friend], service: 'imessage', parts: [{ type: 'text', idx: 0, text: id }], time: new Date().toISOString() }))))
const starts = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').split('\n').filter(line => line.includes('"status"')).length

async function until(ready) {
  for (;;) {
    const found = await ready()
    if (found) return found
    await sleep(50)
  }
}

function box(t) {
  const home = liveFixture(t)
  for (const [name, file] of Object.entries({ EVENTS: 'events.json', JOURNAL: 'journal.json', REQUESTS: 'requests.ndjson', PROBLEM: 'problem', LINK_DOWN: 'link-down' })) {
    process.env[`FAKE_${name}`] = join(home, file)
  }
  arrive()
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  return home
}

function receiver(t) {
  const child = spawn('bin/freebubbles', ['--mode', 'live', 'wait', '--follow', '--json'], { stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  return child
}

function open(t) {
  const provider = new OpenBubbles()
  t.after(() => { provider.ended = true; provider.engine.close(); provider.db.close() })
  return provider
}

async function agent(t) {
  const client = new Client({ name: 'agent', version: '1' })
  await client.connect(new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: process.env, stderr: 'ignore' }))
  t.after(() => client.close())
  return async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text)
}

// Not `cli` of support.js, because some of these tests are the receiver that the command asks.
const run = async (...args) => JSON.parse((await promisify(execFile)('bin/freebubbles', ['--json', ...args]).catch(error => error)).stdout)
const unread = () => run('chats', '--unread')

test('an outage has one start time in wait, unread and status, through retries and a restart, and ends by itself', { timeout: 60000 }, async t => {
  box(t)
  let service = receiver(t)
  const call = await agent(t)
  const quiet = await until(async () => {
    const result = await call('wait_for_messages', { timeout: 1 })
    return (await call('get_status')).connected && result
  })
  assert.deepEqual(quiet, { messages: [], cursor: quiet.cursor }, 'nobody wrote, and nothing is wrong')
  assert.equal((await unread()).problem, undefined)

  const before = Date.now()
  writeFileSync(process.env.FAKE_PROBLEM, 'offline')
  service.kill('SIGTERM')
  await once(service, 'exit')
  service = receiver(t)
  const first = await until(async () => {
    const result = await call('wait_for_messages', { timeout: 0 })
    return result.problem && result
  })
  assert.deepEqual(first.messages, [])
  assert.match(first.problem, /no connection to Apple.*reconnects by itself/)
  assert.match(first.next, /few minutes, check the network.*new setup is not needed/)
  assert.ok(Date.parse(first.problem_since) >= before - 1000 && Date.parse(first.problem_since) <= Date.now())
  assert.equal((await run('wait', '--timeout', '0')).next, first.next)

  const tried = starts()
  await until(() => starts() > tried)
  service.kill('SIGKILL')
  await once(service, 'exit')
  receiver(t)
  const again = starts()
  await until(() => starts() > again)
  const status = await call('get_status')
  assert.equal(status.connected, false)
  assert.match(status.next, /check the network/)
  for (const result of [await call('wait_for_messages', { timeout: 1 }), await call('list_chats', { unread: true }), status, await unread(), await run('status')]) {
    assert.equal(result.problem_since, first.problem_since)
  }

  arrive('late')
  rmSync(process.env.FAKE_PROBLEM)
  const { messages } = await call('wait_for_messages', { after: quiet.cursor, timeout: 40 })
  assert.deepEqual(messages.map(({ id }) => id), ['late'])
  const after = await until(async () => {
    const result = await call('get_status')
    return result.connected && result
  })
  assert.deepEqual([after.problem, after.problem_since], [undefined, undefined])
  assert.match(formatOutput('status', await run('status')).split('\n')[0], /\(connected\)/)
  const page = await until(async () => {
    const result = await unread()
    return !result.problem && result
  })
  assert.equal(page.chats[0].unread, 2)
  assert.deepEqual(await call('wait_for_messages', { timeout: 0 }), { messages: [], cursor: page.cursor })
})

test('a connection that breaks later is an outage after a minute, not before, and the engine goes on', { skip: linux, timeout: 30000 }, async t => {
  box(t)
  const provider = open(t)
  provider.stays = true
  await provider.online()
  await until(async () => { provider.engine.link.look(); return provider.engine.link.socket })
  const { pid } = provider.engine.child
  const wait = tools.find(({ name }) => name === 'wait_for_messages')
  const empty = () => invoke(provider, wait, { timeout: 0 })
  assert.equal((await empty()).problem, undefined)

  const cut = Date.now()
  writeFileSync(process.env.FAKE_LINK_DOWN, '')
  await until(async () => { await empty(); return provider.engine.link.missing })
  assert.equal((await empty()).problem, undefined, 'the engine may have the next connection in a moment')
  assert.equal((await run('status')).connected, true)

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61000 })
  const stalled = await empty()
  assert.match(stalled.problem, /no connection to Apple/)
  assert.match(stalled.next, /check the network/)
  assert.ok(Date.parse(stalled.problem_since) >= cut && Date.parse(stalled.problem_since) < cut + 5000, 'the time it broke, not the time it was noticed')
  await provider.observe(provider.engine)
  const status = await run('status')
  assert.deepEqual([status.connected, status.problem_since], [false, stalled.problem_since])
  assert.match(status.next, /check the network/)
  assert.equal((await unread()).problem_since, stalled.problem_since)

  provider.engine.close()
  await provider.online()
  assert.equal((await empty()).problem_since, stalled.problem_since, 'an engine that starts without a network does not end the outage')
  assert.notEqual(provider.engine.child.pid, pid)
  const next = provider.engine.child.pid
  rmSync(process.env.FAKE_LINK_DOWN)
  await until(async () => !(await empty()).problem)
  assert.equal((await run('status')).connected, true)
  writeFileSync(process.env.FAKE_LINK_DOWN, '')
  await until(async () => { await empty(); return provider.engine.link.missing })
  assert.equal((await run('status')).problem, undefined, 'the next break is not the outage before it')
  await provider.observe(provider.engine)
  assert.equal(provider.outage(), undefined)
  assert.equal(provider.engine.child.pid, next)
})

test('an ended sign-in is not called connected in the terminal, and an empty wait names it', { timeout: 30000 }, async t => {
  box(t)
  writeFileSync(process.env.FAKE_PROBLEM, 'signed_out')
  receiver(t)
  const call = await agent(t)
  const first = await until(async () => {
    const result = await call('wait_for_messages', { timeout: 0 })
    return result.problem && result
  })
  assert.match(first.problem, /owner runs freebubbles setup/)
  assert.equal(first.next, undefined)
  const status = await run('status')
  assert.equal(status.problem_since, first.problem_since)
  const shown = formatOutput('status', status)
  assert.doesNotMatch(shown.split('\n')[0], /connected/)
  assert.match(shown, /^Problem: Apple does not accept the saved sign-in.* Since /m)
  assert.match(formatOutput('wait', first), /^No messages\.\nProblem: /)
})

test('a process with an engine of its own gives the start that the receiver recorded', { timeout: 20000 }, async t => {
  box(t)
  const [provider, other] = [open(t), open(t)]
  await provider.connect()
  await other.report({ code: 'offline', message: 'No connection.' })
  const { since } = other.outage()
  await sleep(5)
  writeFileSync(process.env.FAKE_PROBLEM, 'offline')
  await provider.engine.call('status')
  assert.equal((await provider.health()).problem_since, since)
})

test('the unread messages say so when nothing receives, but not when the receiver is only busy', { timeout: 20000 }, async t => {
  box(t)
  const { problem, chats } = await unread()
  assert.match(problem, /Nothing receives messages/)
  assert.equal(chats.length, 1)
  assert.match(formatOutput('chats', { chats: [], problem }), /^No chats\.\nProblem: Nothing receives/)
  const service = receiver(t)
  await until(async () => !(await unread()).problem)
  service.kill('SIGSTOP')
  const start = performance.now()
  assert.equal((await unread()).problem, undefined)
  assert.ok(performance.now() - start < 8000, 'a busy receiver does not hold up an answer')
  service.kill('SIGCONT')
  assert.equal('problem' in await run('--mode', 'demo', 'chats', '--unread'), false)
})

test('status tells the last catch-up that worked from one that fails or is old', { timeout: 40000 }, async t => {
  const home = box(t)
  const direct = { id: friend, keys: ['direct'], members: [friend] }
  const item = (id, minutes) => ({ id, chat: 'direct', sender: friend, text: id, time: new Date(Date.now() - minutes * 60000).toISOString() })
  process.env.FAKE_ICLOUD = join(home, 'icloud.json')
  process.env.FAKE_KEYCHAIN = 'joined'
  const cloud = messages => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [direct], messages }))
  cloud()
  const provider = open(t)
  await provider.connect()
  await provider.engine.share(provider.handles)
  saveHistory('wanted')
  assert.equal('catch_up' in await run('status'), false, 'the first import is not a catch-up')

  cloud([item('old', 90)])
  saveHistory('imported')
  assert.equal((await run('status')).catch_up, 'waiting')
  await provider.syncHistory({ changes: true })
  const worked = await run('status')
  assert.equal(worked.catch_up, 'done')
  assert.ok(Date.now() - Date.parse(worked.last_catch_up) < 10000)
  assert.equal('catch_up' in await unread(), false)

  cloud()
  const failures = []
  for (let i = 0; i < 2; i++) {
    await assert.rejects(provider.syncHistory({ changes: true }), { code: 'history_failed' })
    const { history, catch_up, last_catch_up, catch_up_failing_since, catch_up_next } = await run('status')
    assert.deepEqual([history, catch_up, last_catch_up], ['imported', 'failed', worked.last_catch_up])
    assert.match(catch_up_next, /can be missing.*tries again by itself/)
    failures.push(catch_up_failing_since)
  }
  assert.ok(failures[0] > worked.last_catch_up)
  assert.equal(failures[1], failures[0])
  assert.equal((await unread()).catch_up, 'failed')
  assert.match(formatOutput('status', await run('status')), /^Catch-up: failed since .*, last one that worked: /m)

  cloud([item('old', 90), item('missed', 5)])
  await provider.syncHistory({ changes: true })
  const back = await run('status')
  assert.deepEqual([back.catch_up, back.catch_up_failing_since], ['done', undefined])
  assert.ok(back.last_catch_up > worked.last_catch_up)

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 4 * 3600000 })
  const stale = await invoke(provider, tools.find(({ name }) => name === 'get_status'), {}, { local: true })
  assert.deepEqual([stale.catch_up, stale.last_catch_up], ['stale', back.last_catch_up])
})

test('a background catch-up that fails after a reconnect shows in status, although old messages were imported', { timeout: 40000 }, async t => {
  const home = box(t)
  process.env.FAKE_ICLOUD = join(home, 'icloud.json')
  process.env.FAKE_KEYCHAIN = 'joined'
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [], messages: [] }))
  saveHistory('imported')
  const provider = open(t)
  provider.stayOnline()
  followHistory(provider)
  await until(async () => (await run('status')).catch_up === 'done')
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [] }))
  provider.engine.close()
  const status = await until(async () => {
    const result = await run('status')
    return result.catch_up === 'failed' && result
  })
  assert.deepEqual([status.history, status.connected], ['imported', true])
  assert.ok(status.last_catch_up < status.catch_up_failing_since)
})
