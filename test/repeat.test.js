import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { saveAccess } from '../src/access.js'
import { Problem } from '../src/data.js'
import { createKey } from '../src/grants.js'
import { openProvider } from '../src/provider.js'
import { remoteApplication } from '../src/server.js'
import { cli, connect, liveFixture } from './support.js'

const ann = 'ann@example.invalid'
const bob = 'bob@example.invalid'
const phone = '+15550100002'
const spellings = [ann, `mailto:${ann}`, 'Ann Lee', ann.toUpperCase()]
let count = 0

// These run beside the engine of the test, so they may not block it.
const run = promisify(execFile)
const command = async (...args) => JSON.parse((await run('bin/freebubbles', ['--json', 'send', ...args])).stdout)
const review = (action, id) => run('python3', ['test/terminal.py', action, id, action === 'deny' ? 'n' : 'y', '--mode', 'live'])

// One store and engine, used by remote MCP, by MCP on this machine and by the command line.
async function box(t, { access = 'send', slow = 0, sms } = {}) {
  const home = liveFixture(t)
  Object.assign(process.env, { FAKE_REQUESTS: join(home, 'requests') }, sms && { FAKE_PHONE: 'tel:+15550100009' })
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const behavior = join(home, 'behavior')
  writeFileSync(behavior, '{}')
  const java = join(home, '.freebubbles/engine/OpenBubbles/lib/runtime/bin/java')
  const source = readFileSync(java, 'utf8')
    .replaceAll('process.env.FAKE_FAILURE', `JSON.parse(readFileSync(${JSON.stringify(behavior)})).failure`)
    .replaceAll('process.env.FAKE_SMS', `JSON.parse(readFileSync(${JSON.stringify(behavior)})).sms`)
    .replace('emit({ ...message, ...echo,', 'emit({ ...message, ...echo, time: new Date().toISOString(),')
    .replace("} else if (method === 'push') {", `$&\n    await new Promise(resolve => setTimeout(resolve, ${slow}))`)
  assert.equal(source.split('behavior').length > 3 && source.includes('time: new Date()') && source.includes(`resolve, ${slow}`), true)
  writeFileSync(java, source)
  const provider = openProvider('live')
  await provider.connect()
  await provider.engine.share(provider.handles)
  for (const [handle, name] of [[ann, 'Ann Lee'], [bob, 'Bob Ray']]) provider.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)').run(`mailto:${handle}`, name)
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  t.after(() => { listener.close(); listener.closeAllConnections(); provider.engine.close(); provider.db.close() })
  const origin = `http://127.0.0.1:${listener.address().port}`
  listener.on('request', remoteApplication(provider, { origin, via: 'cloudflare' }))
  saveAccess('openbubbles', access)
  const { key } = await createKey(provider.db, { access })
  const pushes = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').split('\n').filter(line => line.includes('"method":"push"')).length
  const sender = call => async input => call({ to: ann, text: 'Late', ...input })
  const remote = async mode => {
    const { call } = await connect(t, origin + '/mcp', key, mode)
    return sender(async input => (await call('send_message', input)).result)
  }
  const local = async (mode = 'legacy') => {
    const client = new Client({ name: 'agent', version: '1' }, { versionNegotiation: { mode } })
    t.after(() => client.close())
    await client.connect(new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'inherit' }))
    return sender(async input => JSON.parse((await client.callTool({ name: 'send_message', arguments: input })).content[0].text))
  }
  const send = await remote()
  return {
    home, provider, pushes, remote, local, send,
    engine: value => writeFileSync(behavior, JSON.stringify(value)),
    row: id => provider.db.prepare('SELECT * FROM messages WHERE id=?').get(id),
    later(minutes) {
      provider.db.prepare('UPDATE proposals SET expires=expires-?').run(minutes * 60000)
      for (const { seq, time } of provider.db.prepare('SELECT seq, time FROM messages').all()) {
        provider.db.prepare('UPDATE messages SET time=? WHERE seq=?').run(new Date(Date.parse(time) - minutes * 60000).toISOString(), seq)
      }
    },
    async arrive(event, { from = `mailto:${ann}`, ...more } = {}) {
      const id = `in-${++count}`
      await provider.receive({ event: 'message', id, sender: from, members: [`mailto:${ann}`], service: 'imessage', isGroup: false,
        time: new Date().toISOString(), ack: id, ...(typeof event === 'string' ? { parts: [{ type: 'text', idx: 0, text: event }] } : event), ...more })
      return id
    },
    async held(input, { by = send, state = 'sent' } = {}) {
      const before = pushes()
      const result = await by(input)
      assert.deepEqual([result.state, result.repeated, pushes() - before], [state, true, 0], JSON.stringify([input, result]))
      return result
    },
    async goes(input, { by = send } = {}) {
      const before = pushes()
      const result = await by(input)
      assert.deepEqual([result.state, result.repeated, pushes() - before], ['sent', undefined, 1], JSON.stringify([input, result]))
      return result
    }
  }
}

for (const place of ['remote', 'local']) {
  for (const mode of ['legacy', 'auto']) {
    test(`${place} MCP, ${mode}: the same text is held for an hour however the chat is written`, { timeout: 30000 }, async t => {
      const b = await box(t)
      const by = await b[place](mode)
      const first = await b.goes({}, { by })
      for (const minutes of [0, 6, 53]) {
        b.later(minutes)
        for (const to of [...spellings, first.chat]) {
          const again = await b.held({ to }, { by })
          assert.deepEqual([again.request_id, again.message], [first.request_id, first.message])
          assert.equal(again.next, 'Nothing new was sent. This is your earlier message, which already went out. Only if a second copy is wanted, call again with a new request_id.')
        }
      }
      await b.goes({ request_id: 'on-purpose' }, { by })
      b.later(61)
      await b.goes({}, { by })
    })
  }
}

test('another text, person, group, file, reply target or service is never held', { timeout: 30000 }, async t => {
  const b = await box(t, { sms: true })
  const local = await b.local()
  const [one, two] = ['one', 'two'].map(name => {
    writeFileSync(join(b.home, name), name)
    return join(b.home, name)
  })
  const { message } = await b.goes()
  await b.goes({ to: bob })
  await b.goes({ to: [ann, bob] })
  await b.goes({ to: [ann, bob], title: 'Trip' })
  await b.held({ to: [bob, ann], title: 'Trip' })
  b.later(6)
  await b.held()
  await b.goes({ to: phone })
  await b.goes({ to: phone, sms: true })
  await b.held({ to: `tel:${phone}`, sms: true })
  for (const input of [{ text: 'Late.' }, { reply_to: message }, { files: [one] }, { files: [two] }, { files: [one, two] }]) {
    await b.goes(input, { by: local })
    await b.held({ ...input, to: 'Ann Lee' }, { by: local })
  }
})

test('two people with the same name both get the text', { timeout: 30000 }, async t => {
  const b = await box(t)
  b.provider.db.prepare('UPDATE contacts SET name=? WHERE handle=?').run('Ann Lee', `mailto:${bob}`)
  assert.equal((await b.send({ to: 'Ann Lee' })).error.code, 'ambiguous')
  await b.goes()
  await b.goes({ to: bob })
  assert.equal((await b.send({ to: 'Ann Lee' })).error.code, 'ambiguous')
})

test('a reply, a message from the phone and another send are newer', { timeout: 30000 }, async t => {
  const b = await box(t)
  await b.goes()
  const again = async () => {
    await b.goes({ to: 'Ann Lee' })
    b.later(6)
    await b.held()
  }
  await b.arrive('Where are you?')
  await again()
  await b.arrive('My clock is wrong', { time: '2020-01-01T00:00:00Z' })
  await again()
  await b.arrive('From the phone', { from: 'me' })
  await again()
  await b.goes({ text: 'Leaving now' })
  await again()
  await b.arrive('Other chat', { from: `mailto:${bob}`, members: [`mailto:${bob}`] })
  await b.held()
})

test('only what iCloud brings from after the send is newer', { timeout: 30000 }, async t => {
  const b = await box(t)
  const { chat } = await b.goes()
  const bring = minutes => b.provider.db.prepare("INSERT INTO messages(id,chat,sender,time,text,files) VALUES (?,?,?,?,'From iCloud','[]')")
    .run(`cloud-${++count}`, chat, `mailto:${ann}`, new Date(Date.now() + minutes * 60000).toISOString())
  bring(-60)
  await b.held({ to: 'Ann Lee' })
  bring(1)
  await b.goes({ to: 'Ann Lee' })
})

test('reactions, receipts and an edit of an older message are not newer', { timeout: 30000 }, async t => {
  const b = await box(t)
  const hello = await b.arrive('Hello')
  const { message } = await b.goes()
  b.later(6)
  await b.arrive({ event: 'react', target: message, part: 0, reaction: 'heart', enable: true })
  await b.arrive({ event: 'delivered', id: message })
  await b.arrive({ event: 'read', id: message })
  await b.arrive({ event: 'edit', target: hello, part: 0, parts: [{ type: 'text', idx: 0, text: 'Hello you' }] })
  assert.ok(b.row(message).read && b.row(message).delivered && b.row(hello).edited)
  assert.ok(b.provider.db.prepare('SELECT 1 FROM messages WHERE reaction IS NOT NULL').get())
  await b.held()
})

test('after the first copy was edited or unsent the text goes out', { timeout: 30000 }, async t => {
  const b = await box(t)
  for (const [event, field] of [['edit', 'edited'], ['unsend', 'unsent']]) {
    const { message } = await b.goes()
    b.later(6)
    await b.arrive({ event, target: message, part: 0, ...(event === 'edit' && { parts: [{ type: 'text', idx: 0, text: 'Early' }] }) }, { from: 'me' })
    assert.ok(b.row(message)[field])
  }
  await b.goes()
})

test('an unconfirmed first copy is held for an hour, and the identical call for a day', { timeout: 30000 }, async t => {
  const b = await box(t)
  b.engine({ failure: 'send_failed' })
  const { error } = await b.send()
  assert.equal(error.code, 'send_failed')
  b.engine({})
  const unconfirmed = { state: 'unconfirmed' }
  b.later(50)
  const { next, chat, request_id } = await b.held({ to: 'Ann Lee' }, unconfirmed)
  assert.deepEqual([chat, request_id], [`mailto:${ann}`, error.request_id])
  assert.match(next, /^Nothing new was sent\..*get_request with the same request_id.*read_chat for the right chat.*Do not send it again while uncertain/)
  assert.doesNotMatch(next, /new request_id/)
  b.later(600)
  await b.held({}, unconfirmed)
  await b.goes({ to: 'Ann Lee' })
})

test('a copy that is stored late still counts as the first one, unless an answer came', { timeout: 30000 }, async t => {
  const b = await box(t)
  b.engine({ failure: 'send_failed' })
  await b.send()
  b.engine({})
  const { message } = await b.held({ to: 'Ann Lee' }, { state: 'unconfirmed' })
  await b.arrive('Late', { from: 'me', id: message, time: new Date(Date.now() - 600000).toISOString() })
  await b.held({ to: 'Ann Lee' })
  b.engine({ failure: 'send_failed' })
  await b.send({ text: 'Next' })
  b.engine({})
  const next = await b.held({ to: 'Ann Lee', text: 'Next' }, { state: 'unconfirmed' })
  await b.arrive('Ok')
  await b.arrive('Next', { from: 'me', id: next.message })
  await b.goes({ to: 'Ann Lee', text: 'Next' })
})

test('an unconfirmed send to a new group is held when the people come in another order', { timeout: 30000 }, async t => {
  const b = await box(t)
  b.engine({ failure: 'send_failed' })
  await b.send({ to: [ann, bob] })
  b.engine({})
  await b.held({ to: [bob, ann] }, { state: 'unconfirmed' })
  await b.goes({ to: [bob, ann], title: 'Trip' })
})

test('a first copy that failed never holds the text back', { timeout: 30000 }, async t => {
  const b = await box(t, { sms: true })
  const local = await b.local()
  const file = join(b.home, 'note')
  writeFileSync(file, 'note')
  b.engine({ failure: 'upload_failed' })
  assert.equal((await local({ files: [file] })).error.code, 'upload_failed')
  b.engine({})
  await b.goes({ files: [file], to: 'Ann Lee' }, { by: local })

  b.provider.decide = async () => {
    delete b.provider.decide
    throw new Problem('engine_closed', 'Stopped before anything went out.')
  }
  assert.equal((await b.send({ text: 'Stopped' })).error.code, 'engine_closed')
  await b.goes({ text: 'Stopped' })

  const text = { to: phone, sms: true }
  b.engine({ sms: 'failed' })
  assert.equal((await b.send(text)).state, 'failed')
  b.engine({})
  await b.goes(text)

  const slow = { ...text, text: 'Slow' }
  b.engine({ sms: 'pending' })
  const sending = b.send(slow)
  const waiting = () => b.provider.db.prepare("SELECT json_extract(result,'$.message') message FROM proposals WHERE json_extract(result,'$.sms')='pending'").get()
  while (!waiting()) await sleep(10)
  const { message } = waiting()
  const repeat = await b.held(slow, { state: 'unconfirmed' })
  assert.equal(repeat.message, message)
  assert.match(repeat.next, /same request_id.*Do not send it again while uncertain.*Check get_status/)
  assert.doesNotMatch(repeat.next, /new request_id/)
  b.engine({})
  await b.arrive({ event: 'sms_confirm_sent', ok: false, target: message }, { from: 'mailto:me@example.invalid', members: [`tel:${phone}`] })
  assert.equal((await sending).state, 'failed')
  await b.goes({ ...slow, to: `tel:${phone}` })
})

test('a repeat does not ask the owner twice, and an approval sends once', { timeout: 30000 }, async t => {
  const b = await box(t, { access: 'ask' })
  const first = await b.send()
  assert.equal(first.state, 'needs_approval')
  await b.arrive('Where are you?')
  for (const to of spellings) assert.equal((await b.send({ to })).request_id, first.request_id)
  assert.equal(b.provider.waiting().length, 1)
  await review('approve', first.request_id)
  assert.equal(b.pushes(), 1)
  await b.held({ to: 'Ann Lee' })
  b.later(6)
  await b.held()
  assert.equal(b.pushes(), 1)
})

test('after a no or no answer from the owner, a repeat asks again', { timeout: 30000 }, async t => {
  const b = await box(t, { access: 'ask' })
  const denied = await b.send()
  await review('deny', denied.request_id)
  const same = await b.send()
  assert.deepEqual([same.state, same.repeated], ['denied', true])
  assert.match(same.next, /The owner said no/)
  const second = await b.send({ to: 'Ann Lee' })
  assert.deepEqual([second.state, second.request_id === denied.request_id], ['needs_approval', false])
  b.later(6)
  const third = await b.send()
  assert.deepEqual([third.state, third.request_id === second.request_id], ['needs_approval', false])
  await review('approve', third.request_id)
  assert.equal(b.pushes(), 1)
})

async function together(b, ...calls) {
  const results = await Promise.all(calls.map(([send, to]) => send({ to })))
  assert.equal(new Set(results.map(result => result.request_id)).size, 1)
  assert.equal(b.pushes(), 1)
}

test('two identical calls at the same moment send once', { timeout: 30000 }, async t => {
  const b = await box(t, { slow: 600 })
  await together(b, [b.send, ann], [b.send, ann])
})

test('three agents at the same moment, who write the person differently, send once', { timeout: 30000 }, async t => {
  const b = await box(t, { slow: 600 })
  await together(b, [b.send, ann], [await b.local(), 'Ann Lee'], [await b.local(), `mailto:${ann}`])
})

test('the protections from before stay: the same request_id, and the identical call within 5 minutes', { timeout: 30000 }, async t => {
  const b = await box(t)
  const { message } = await b.goes({ request_id: 'retry-key-1' })
  b.later(600)
  await b.arrive('Where are you?')
  assert.deepEqual([(await b.send({ request_id: 'retry-key-1' })).message, b.pushes()], [message, 1])
  assert.equal((await b.send({ request_id: 'retry-key-1', to: 'Ann Lee' })).error.code, 'request_conflict')
  await b.goes()
  await b.arrive('Hello?')
  await b.held()
})

test('the command line still sends the same alert every 10 minutes', { timeout: 30000 }, async t => {
  const b = await box(t)
  const alert = to => command(to, 'Backup failed')
  for (const sent of [1, 2, 3, 4]) {
    const { state, repeated } = await alert(ann)
    assert.deepEqual([state, repeated, b.pushes()], ['sent', undefined, sent])
    b.later(10)
  }
  await alert(ann)
  const { repeated, next } = await alert(ann)
  assert.deepEqual([repeated, next, b.pushes()], [true, 'You sent this same message in the last 5 minutes, so it was not sent again. To repeat it, pass a new request_id.', 5])
  assert.deepEqual([(await alert('Ann Lee')).repeated, b.pushes()], [undefined, 6])
  await b.held({ text: 'Backup failed' })
  b.later(10)
  assert.deepEqual([(await alert(ann)).repeated, b.pushes()], [undefined, 7])
})
