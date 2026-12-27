import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { append, openDatabase } from '../src/data.js'
import { cli, isolate, owner, service } from './support.js'

async function start(t, args) {
  const child = spawn('bin/freebubbles', ['--mode', 'demo', '--json', ...args], {
    stdio: ['ignore', 'pipe', 'inherit']
  })
  t.after(() => child.kill())
  const lines = createInterface({ input: child.stdout })
  const result = await Promise.race([
    once(lines, 'line').then(([line]) => JSON.parse(line)),
    once(child, 'exit').then(() => { throw new Error('Service exited before first response.') })
  ])
  assert.ok(!result.error)
  return result
}

async function port() {
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const value = listener.address().port
  listener.close()
  return String(value)
}

test('the shipped server and the one in these tests keep an idle connection for two minutes', { timeout: 20000 }, async t => {
  isolate(t)
  const { listening } = await start(t, ['serve', '--port', await port()])
  const { origin } = await service(t)
  for (const server of [listening, origin]) {
    const answer = await fetch(server + '/mcp')
    await answer.text()
    assert.equal(answer.headers.get('keep-alive'), 'timeout=120')
  }
})

test('headless CLI starts the server, probes it and follows a local change after an approved send', { timeout: 20000 }, async t => {
  const home = isolate(t)
  const local = await port()
  const options = ['--port', local, '--allow-write']
  const started = await start(t, ['serve', ...options])
  assert.equal(started.listening, 'http://127.0.0.1:' + local)
  assert.equal(cli('probe', '--port', local).error.code, 'no_token')
  writeFileSync(join(home, 'offline/read.token'), '0'.repeat(64), { mode: 0o600, flag: 'wx' })
  assert.equal(cli('probe', '--port', local).error.code, 'probe_unauthorized')
  const probe = cli('--mode', 'demo', 'probe', ...options)
  assert.equal(probe.protocol, '2025-11-25')
  const modern = cli('--mode', 'demo', 'probe', '--modern', ...options)
  assert.equal(modern.protocol, '2026-07-28')
  assert.deepEqual(modern.tools, probe.tools)
  assert.deepEqual(modern.status, probe.status)
  assert.equal(probe.status.mode, 'demo')
  assert.equal(probe.status.connected, false)
  assert.ok(probe.tools.includes('send_message'))
  const wait = start(t, ['wait', '--after', '2', '--follow'])
  const item = cli('--mode', 'demo', 'send', 'picnic', 'watch me')
  assert.equal(item.state, 'needs_approval')
  owner('approve', item.request_id)
  const { message } = cli('--mode', 'demo', 'request', item.request_id)
  assert.equal(cli('--mode', 'demo', 'read', 'picnic').messages.at(-1).text, 'watch me')
  const writer = openDatabase('demo')
  t.after(() => writer.close())
  append(writer, { chats: [], messages: [
    { id: 'answer', chat: 'picnic', sender: 'sam', time: new Date().toISOString(), text: 'I see it', reply_to: message }
  ] })
  const { messages, cursor } = await wait
  assert.deepEqual(messages.map(m => [m.id, m.from, m.text, m.reply_to]), [['answer', 'Sam Rivera', 'I see it', message]])
  assert.equal(cursor, 4)
})
