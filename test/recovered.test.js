import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { setOnMessage } from '../src/on-message.js'
import { formatOutput } from '../src/output.js'
import { OpenBubbles } from '../src/provider.js'
import { saveHistory } from '../src/setup.js'
import { cli, connect, liveFixture, service } from './support.js'

const [ann, bo, cy] = [1, 2, 3].map(n => 'tel:+1555010000' + n)
const names = [[ann, 'Ann Lee'], [bo, 'Bo Park'], [cy, 'Cy Moe']]
const minutes = n => new Date(Date.now() - n * 60000).toISOString()
const after = (time, ms) => new Date(Date.parse(time) + ms).toISOString()
const cloudChats = [ann, bo, cy].map(id => ({ id, keys: [id], members: [id] }))
const row = (id, sender, time, more) => ({ id, chat: sender, sender, time, text: 'text ' + id, service: 'imessage', ...more })
const frame = ({ id, sender, time, text }) => ({ event: 'message', id, sender, members: [sender], service: 'imessage', parts: [{ type: 'text', idx: 0, text }], time })
const five = since => [[ann, 'a1'], [bo, 'b1'], [ann, 'a2'], [cy, 'c1'], [bo, 'b2']]
  .map(([sender, id], i) => row(id, sender, after(since, i + 1)))

// This process is the receiver. The agents ask it from processes of their own.
async function box(t, { imported = true } = {}) {
  const home = liveFixture(t)
  for (const [name, file] of Object.entries({ PROBLEM: 'problem', ICLOUD: 'icloud.json', REQUESTS: 'requests.ndjson' })) process.env['FAKE_' + name] = join(home, file)
  process.env.FAKE_KEYCHAIN = 'joined'
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  const live = new OpenBubbles()
  t.after(() => { live.engine.close(); live.db.close() })
  await live.connect()
  await live.engine.share(live.handles)
  const put = live.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)')
  for (const name of names) put.run(...name)
  const old = [row('old', ann, minutes(9000))]
  const cloud = (messages, more) => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: cloudChats, messages: messages && [...old, ...messages], ...more }))
  const look = async () => { await live.engine.call('status'); await live.observe(live.engine) }
  // Each one began a minute after the one before it, and ends now.
  let next = 10
  const begin = async (since = minutes(next--)) => {
    writeFileSync(process.env.FAKE_PROBLEM, 'offline')
    await live.engine.call('status')
    live.engine.outageStart = since
    await live.observe(live.engine)
    assert.equal(live.outage().since, since)
    return since
  }
  const end = async () => {
    rmSync(process.env.FAKE_PROBLEM)
    await look()
    assert.equal(live.outage(), undefined)
  }
  const outages = () => live.db.prepare('SELECT * FROM outages ORDER BY since').all()
  const catchUp = () => live.syncHistory({ changes: true })
  cloud([])
  saveHistory(imported ? 'imported' : 'wanted')
  if (imported) {
    await live.syncHistory()
    live.db.prepare('UPDATE first_import SET time=?').run(minutes(100))
  }
  return { home, live, cloud, begin, end, catchUp, outages }
}

async function agent(t) {
  const client = new Client({ name: 'agent', version: '1' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'inherit' }))
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text)
  return { client, call, unread: (args = {}) => call('list_chats', { unread: true, ...args }) }
}
const counts = outage => outage.chats.map(({ name, messages, last }) => [name, messages, last.id])

test('five texts in three chats during an outage are one summary, the same for every client and each time', { timeout: 60000 }, async t => {
  const { live, cloud, begin, end, catchUp } = await box(t)
  const { unread, call } = await agent(t)
  const { cursor } = await unread()
  assert.equal('outages' in await unread(), false, 'a quiet night gives nothing')

  const since = await begin()
  const during = await unread()
  assert.deepEqual([during.problem_since, during.outages], [since, undefined])
  await end()
  const [waiting] = (await unread()).outages
  assert.deepEqual({ ...waiting, until: undefined }, { since, until: undefined, recovery: 'waiting' })
  assert.match((await unread()).outages_next, /can still come back/)

  cloud(five(since))
  await catchUp()
  const page = await unread()
  const [outage, ...others] = page.outages
  assert.deepEqual(others, [])
  assert.deepEqual([outage.since, outage.until, outage.recovery, outage.messages], [since, waiting.until, 'done', 5])
  assert.deepEqual(counts(outage), [['Bo Park', 2, 'b2'], ['Cy Moe', 1, 'c1'], ['Ann Lee', 2, 'a2']])
  assert.equal(outage.chats[0].last.text, 'text b2')
  assert.match(page.outages_next, /may already have been read on your phone/)
  assert.deepEqual(page.chats.map(({ messages }) => messages.map(([, , , { id }]) => id)), [['first']], 'only the live message is unread')
  assert.deepEqual([page.problem, page.catch_up], [undefined, undefined])

  const rows = live.db.prepare('SELECT * FROM messages').all()
  assert.deepEqual(await unread(), page)
  assert.deepEqual(await (await agent(t)).unread(), page, 'a client that connects later gets the same')
  await catchUp()
  assert.deepEqual(await unread(), page, 'a catch-up that repeats adds nothing')
  assert.deepEqual(live.db.prepare('SELECT * FROM messages').all(), rows)
  assert.deepEqual((await call('wait_for_messages', { after: cursor, timeout: 0 })).messages, [], 'nobody is woken for them')
  assert.deepEqual(readFileSync(process.env.FAKE_REQUESTS, 'utf8').split('\n').filter(line => line.includes('"push"')), [])
})

test('texts at the same time count once each, and the edges of an outage do not move', { timeout: 60000 }, async t => {
  const { cloud, begin, end, catchUp, outages } = await box(t)
  const { unread } = await agent(t)
  const since = await begin()
  await end()
  const [{ until }] = outages()
  const second = await begin(until)
  await end()
  const { until: over } = outages()[1]
  assert.deepEqual((await unread()).outages.map(outage => outage.since), [since], 'one of a moment is only listed if something came back')
  cloud([row('before', ann, after(since, -1)), row('first-edge', ann, since), row('tie-1', bo, after(since, 1)), row('tie-2', bo, after(since, 1)), row('tie-3', cy, after(since, 1)),
    row('mine', ann, after(since, 1), { sender: 'me' }), row('heart', ann, after(since, 1), { kind: 'reaction', reaction: 'love', reply_to: 'old', text: undefined }),
    row('last-edge', ann, after(until, -1)), row('next', cy, until), row('over', cy, over)])
  await catchUp()
  const [later, earlier] = (await unread()).outages
  assert.deepEqual([later.since, later.messages, counts(later)], [second, 1, [['Cy Moe', 1, 'next']]])
  assert.deepEqual([earlier.since, earlier.messages], [since, 5])
  assert.deepEqual(counts(earlier), [['Ann Lee', 2, 'last-edge'], ['Cy Moe', 1, 'tie-3'], ['Bo Park', 2, 'tie-2']])
  await catchUp()
  assert.deepEqual((await unread()).outages, [later, earlier])
})

test('two processes that saw overlapping outages do not count a text twice', { timeout: 60000 }, async t => {
  const { live, cloud, catchUp, outages } = await box(t)
  const { unread } = await agent(t)
  const seen = async since => {
    await live.report({ code: 'offline', message: 'No connection.' }, { problemSince: since })
    await live.report(undefined, {})
  }
  const since = minutes(10)
  await seen(since)
  await seen(after(since, 10))
  assert.equal(outages().length, 2)
  cloud([row('one', ann, after(since, 5)), row('both', bo, after(since, 20))])
  await catchUp()
  assert.deepEqual((await unread()).outages.map(counts), [[['Bo Park', 1, 'both']], [['Ann Lee', 1, 'one']]])

  await seen(since)
  assert.equal(outages().length, 2, 'the same start is the same outage')
  assert.deepEqual((await unread()).outages.map(({ recovery }) => recovery), ['done', 'waiting'])
})

test('a text that also comes live is unread and not in the summary, in either order, and one that comes back late is added', { timeout: 60000 }, async t => {
  const { live, cloud, begin, end, catchUp } = await box(t)
  const { unread } = await agent(t)
  const since = await begin()
  await end()
  const all = five(since)
  await live.receive(frame(all[0]))
  cloud(all.slice(0, 4))
  await catchUp()
  const [first] = (await unread()).outages
  assert.deepEqual([first.messages, counts(first)], [3, [['Cy Moe', 1, 'c1'], ['Ann Lee', 1, 'a2'], ['Bo Park', 1, 'b1']]])

  await live.receive(frame(all[1]))
  await live.receive(frame(all[1]))
  const page = await unread()
  assert.deepEqual([page.outages[0].messages, counts(page.outages[0])], [2, [['Cy Moe', 1, 'c1'], ['Ann Lee', 1, 'a2']]])
  assert.deepEqual(page.chats.slice(0, 2).map(chat => chat.messages.map(([, , , { id }]) => id)), [['a1'], ['b1']])

  cloud(all)
  await catchUp()
  const [late] = (await unread()).outages
  assert.deepEqual([late.since, late.messages], [since, 3])
  assert.ok(late.last_added > first.last_added)
  await live.receive({ event: 'edit', id: 'edited', target: 'a2', sender: ann, members: [ann], time: new Date().toISOString(), part: 0, parts: [{ type: 'text', text: 'better' }] })
  assert.equal((await unread()).outages[0].messages, 3, 'an edit does not make it a live message')
})

test('the first import is not a summary, and neither is old history that the owner adds later', { timeout: 60000 }, async t => {
  const { live, cloud, begin, end, catchUp } = await box(t, { imported: false })
  const { unread } = await agent(t)
  const old = Array.from({ length: 40 }, (_, i) => row('past-' + i, bo, minutes(5000 + i)))
  const since = await begin()
  await end()
  const unknown = async () => {
    const page = await unread()
    assert.deepEqual(page.outages.map(({ until, ...outage }) => outage), [{ since, recovery: 'unknown' }])
    assert.match(page.outages_next, /^unknown: nobody can tell/)
  }
  await unknown()
  cloud(five(since))
  await live.syncHistory()
  saveHistory('imported')
  await unknown()
  await catchUp()
  await unknown()

  const next = await begin()
  await end()
  cloud([...five(since), ...old, row('new', cy, after(next, 1))])
  live.db.exec('DELETE FROM first_import') // As in a store whose first import ran in an earlier version.
  await live.syncHistory({ since: minutes(9999) })
  const { outages: [last] } = await unread()
  assert.deepEqual([last.since, last.messages, counts(last)], [next, 1, [['Cy Moe', 1, 'new']]])
  assert.equal(live.db.prepare("SELECT count(*) n FROM messages WHERE id GLOB 'past-*'").get().n, 40)
})

test('nothing is called complete while catch-up fails, old messages are skipped or the list is from before', { timeout: 60000 }, async t => {
  const { live, cloud, begin, end, catchUp } = await box(t)
  const { unread } = await agent(t)
  const recovery = async () => (await unread()).outages.map(outage => [outage.since, outage.recovery, outage.messages])
  const since = await begin()
  cloud([], { files: 'unreadable' })
  await assert.rejects(catchUp())
  await end()
  assert.deepEqual(await recovery(), [[since, 'unknown', undefined]])
  assert.equal((await unread()).catch_up, 'failed')
  cloud(five(since))
  await catchUp()
  assert.deepEqual(await recovery(), [[since, 'waiting', undefined]], 'the list was finished during the outage')
  cloud()
  await assert.rejects(catchUp())
  assert.deepEqual(await recovery(), [[since, 'unknown', undefined]])
  saveHistory('skipped')
  assert.deepEqual(await recovery(), [[since, 'unknown', undefined]])
  saveHistory('imported')
  cloud(five(since))
  await catchUp()
  assert.deepEqual(await recovery(), [[since, 'done', 5]])
  cloud()
  await assert.rejects(catchUp())
  assert.deepEqual(await recovery(), [[since, 'done', 5]])

  const quiet = await begin()
  await end()
  await assert.rejects(catchUp())
  assert.deepEqual((await recovery())[0], [quiet, 'unknown', undefined])
  cloud(five(since))
  await live.syncHistory({ since: new Date().toISOString() })
  assert.deepEqual((await recovery())[0], [quiet, 'unknown', undefined], 'an import that starts later cannot tell')
})

test('the summary is the same over HTTP, fits the page and the terminal, and follows a query', { timeout: 60000 }, async t => {
  const { home, live, cloud, begin, end, catchUp } = await box(t)
  const { unread } = await agent(t)
  const since = await begin()
  await end()
  live.db.prepare('UPDATE contacts SET name=? WHERE handle=?').run('Cy ' + 'x'.repeat(30000), cy)
  const crowd = Array.from({ length: 30 }, (_, i) => 'tel:+155502' + (20000 + i))
  cloud([...five(since), ...crowd.map((id, i) => row('crowd-' + i, id, since, { text: 'y'.repeat(5000) }))], { chats: [...cloudChats, ...crowd.map(id => ({ id, keys: [id], members: [id] }))] })
  await catchUp()
  for (let i = 0; i < 60; i++) await live.receive(frame(row('long-' + i, bo, new Date().toISOString(), { text: 'z'.repeat(1000) })))
  const page = await unread()
  assert.ok(JSON.stringify(page).length < 45000)
  const [outage] = page.outages
  assert.deepEqual([outage.messages, outage.chats.length + outage.more_chats], [35, 33])
  assert.ok(JSON.stringify(outage).length < 9000)
  const many = live.db.prepare("INSERT INTO outages SELECT ?, ?, checked, recovery FROM outages WHERE since=?")
  for (let i = 0; i < 40; i++) {
    many.run(after(since, -i * 10 - 10), after(since, -i * 10 - 5), since)
    live.db.prepare('INSERT INTO messages (id,chat,sender,time,files) VALUES (?,?,?,?,?)').run('flap-' + i, bo, bo, after(since, -i * 10 - 8), '[]')
  }
  const flapping = await unread()
  assert.ok(JSON.stringify(flapping).length < 45000)
  assert.deepEqual([flapping.outages.length, flapping.older_outages], [30, 11])
  assert.deepEqual(flapping.outages.slice(1).map(({ messages }) => messages), Array(29).fill(1))
  assert.deepEqual(flapping.outages[0], outage)
  live.db.exec("DELETE FROM outages WHERE since<'" + since + "'; DELETE FROM messages WHERE id GLOB 'flap-*'")
  const { resource } = await service(t, { mode: 'live' })
  const { call } = await connect(t, resource, readFileSync(join(home, 'openbubbles/read.token'), 'utf8'))
  assert.deepEqual((await call('list_chats', { unread: true })).result.outages, page.outages)

  const { outages: [found], chats } = await unread({ query: 'Ann' })
  assert.deepEqual([chats, found.messages, counts(found)], [[], 2, [['Ann Lee', 2, 'a2']]])
  assert.equal('outages' in await unread({ before: 1 }), false)
  const shown = formatOutput('chats', await unread({ query: 'Ann' }))
  assert.match(shown, /^Outage 20\S+ to 20\S+: 2 messages in 1 chat came back$/m)
  assert.match(shown, /^    Ann Lee  \(tel:\+15550100001\)  2, last: a2 .*text a2$/m)
  assert.match(shown, /may already have been read on your phone/)
})

test('the service recovers one outage across restarts, starts no command for old texts, and works with a store from before', { timeout: 90000 }, async t => {
  const { home, live, cloud } = await box(t)
  live.db.exec(`INSERT OR REPLACE INTO receiver VALUES (1,'{"code":"offline","message":"No connection."}'); DROP TABLE outages; DROP TABLE first_import`)
  live.engine.close()
  const ran = join(home, 'ran')
  setOnMessage(live.db, ['/bin/sh', '-c', 'cat >> "$0"', ran])
  const receiver = () => {
    const child = spawn('bin/freebubbles', ['--mode', 'live', 'wait', '--follow', '--json'], { stdio: 'ignore' })
    t.after(() => child.kill('SIGKILL'))
    return child
  }
  const stop = async child => { child.kill('SIGKILL'); await once(child, 'exit') }
  const { call, unread } = await agent(t)
  const until = async ready => {
    for (;;) {
      const found = await ready()
      if (found) return found
      await sleep(100)
    }
  }
  const working = () => until(async () => (await call('get_status')).catch_up === 'done')
  let child = receiver()
  await working()
  assert.equal((await unread()).outages, undefined, 'an outage without a known start is not reported')

  await stop(child)
  writeFileSync(process.env.FAKE_PROBLEM, 'offline')
  child = receiver()
  const { problem_since: since } = await until(async () => { const page = await unread(); return page.problem_since && page })
  await stop(child)
  child = receiver()
  await sleep(1000)
  cloud(five(since))
  await stop(child)
  rmSync(process.env.FAKE_PROBLEM)
  child = receiver()
  const page = await until(async () => { const page = await unread(); return page.outages?.[0].recovery === 'done' && page })
  assert.deepEqual([page.outages.length, page.outages[0].since, page.outages[0].messages], [1, since, 5])
  await stop(child)
  receiver()
  await working()
  assert.deepEqual((await unread()).outages, page.outages)
  await sleep(500)
  const woken = existsSync(ran) ? readFileSync(ran, 'utf8') : ''
  for (const { id } of five(since)) assert.ok(!woken.includes('"' + id + '"'))
})
