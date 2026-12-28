import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { append, openDatabase } from '../src/data.js'
import { cli, isolate, liveFixture } from './support.js'

test('stored live reads work without an engine, unlike status', t => {
  const home = liveFixture(t)
  assert.equal(cli('setup').connected, true)
  const java = join(home, '.freebubbles/engine/OpenBubbles/lib/runtime/bin/java')
  renameSync(java, java + '.missing')
  const result = cli('chats')
  assert.equal(result.chats?.length, 1)
  const { chat } = result.chats[0]
  const history = cli('read', chat)
  assert.equal(history.chat, chat)
  assert.equal(history.messages.length, 1)
  assert.equal(cli('search', '%').messages.length, 1)
  assert.equal(cli('contacts', 'friend').contacts.length, 1)
  assert.equal(cli('status').error.code, 'engine_missing')
  assert.equal(cli('wait', '--after', '0', '--timeout', '0').cursor, 1)
})

test('blank numbers cannot replay history, but explicit zero still works', t => {
  isolate(t)
  const run = (...args) => cli('--mode', 'demo', ...args)
  assert.equal(run('wait', '--after', '', '--timeout', '0').error?.code, 'invalid_input')
  assert.equal(run('chats', '--offset', '   ').error?.code, 'invalid_input')
  assert.equal(run('wait', '--after', '0', '--timeout', '0').messages.length, 2)
})

test('validation gives a field and a remedy without echoing input', t => {
  isolate(t)
  for (const [args, expected] of [
    [['chats', '--limit', 'invalid'], /limit.*1.*100/],
    [['search'], /query.*non-empty/],
    [['wait', '--after', 'private'], /after.*whole number/],
    [['send', 'picnic', ' '], /text.*non-empty/]
  ]) {
    const { error } = cli('--mode', 'demo', ...args)
    assert.equal(error.code, 'invalid_input')
    assert.match(error.message, expected)
    assert.doesNotMatch(error.message, /schema|private/)
  }
})

function runTerminal(init, ...args) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(process.stdout, 'isTTY', { value: true })
    ${init}
    await import('./bin/freebubbles')
  `, 'bin/freebubbles', ...args], { encoding: 'utf8', timeout: 8000 })
}

test('terminal reads show rows and cursors, escaping controls without altering JSON', t => {
  const path = join(isolate(t), 'archive.json')
  const text = 'Été\u001b[31m\u202e'
  const id = 'target\u001b[32m'
  writeFileSync(path, JSON.stringify({
    chats: [{ id: 'a', title: text, members: [] }],
    messages: [{ id, chat: 'a', sender: 'a', time: '2026-01-01T00:00:00Z', text }]
  }))
  assert.equal(cli('import', path).inserted, 1)
  for (const args of [['chats'], ['read', 'a'], ['search', 'É', '--limit', '1'], ['wait', '--after', '0', '--timeout', '0']]) {
    const result = runTerminal('', ...args)
    assert.equal(result.status, 0)
    assert.doesNotMatch(result.stdout, /^\s*{|[\u001b\u202e]/)
    assert.match(result.stdout, /Été\\u001b\[31m\\u202e/)
    if (args[0] !== 'chats') {
      assert.match(result.stdout, /^target\\u001b\[32m  2026-01-01T00:00:00Z .*Été/m)
      assert.match(result.stdout, args[0] === 'search' ? /Older: --before 1$/m : /Cursor: 1$/m)
    }
  }
  assert.match(runTerminal('', 'status').stdout, /Messages: 1/)
  assert.match(runTerminal('', 'doctor').stdout, /Database: ok/)
  const [row] = JSON.parse(runTerminal('', '--json', 'read', 'a').stdout).messages
  assert.equal(row.text, text)
  assert.equal(row.id, id)
})

test('empty terminal waits show the cursor to resume from, including zero', t => {
  isolate(t)
  assert.equal(runTerminal('', 'wait', '--timeout', '0').stdout, 'No messages.\nCursor: 0\n')
  const args = ['--mode', 'demo', 'wait', '--chat', 'picnic', '--timeout', '0']
  const { stdout } = runTerminal('', ...args)
  assert.equal(stdout, 'No messages in Synthetic picnic.\nCursor: 2\n')
  const writer = openDatabase('demo')
  t.after(() => writer.close())
  append(writer, { chats: [], messages: [
    { id: 'next', chat: 'picnic', sender: 'sam', time: '2026-01-01T12:02:00Z', text: 'See you there!' }
  ] })
  const resumed = cli(...args, '--after', stdout.match(/Cursor: (\d+)/)[1])
  assert.deepEqual(resumed.messages.map(m => m.id), ['next'])
})

test('follow waits for drain before it reads the next page', t => {
  isolate(t)
  const writer = openDatabase('demo')
  t.after(() => writer.close())
  append(writer, { chats: [], messages: Array.from({ length: 50 }, (_, i) =>
    ({ id: `page-${i}`, chat: 'picnic', sender: 'sam', time: new Date().toISOString(), text: '' })) })
  const child = runTerminal(`
    let drained = false
    process.stdout.write = line => {
      const { cursor } = JSON.parse(line)
      if (cursor === 52) process.exit(drained ? 0 : 1)
      if (cursor !== 50) process.exit(2)
      setImmediate(() => { drained = true; process.stdout.emit('drain') })
      return false
    }
  `, '--json', '--mode', 'demo', 'wait', '--follow', '--after', '0')
  assert.equal(child.status, 0)
})

test('follow exits cleanly when a pipe closes', { timeout: 10000 }, async t => {
  isolate(t)
  const child = spawn('bin/freebubbles', ['--mode', 'demo', '--json', 'wait', '--follow', '--after', '0'])
  t.after(() => child.kill())
  const rows = createInterface({ input: child.stdout })
  assert.equal(JSON.parse((await once(rows, 'line'))[0]).cursor, 2)
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) })
  child.stdout.destroy()
  const writer = openDatabase('demo')
  t.after(() => writer.close())
  append(writer, { chats: [], messages: [{ id: 'next', chat: 'picnic', sender: 'me', time: new Date().toISOString(), text: '' }] })
  assert.equal((await exit)[0], 0)
})

test('watch --follow from a 0.5.2 service unit still starts the receiver', { timeout: 20000 }, async t => {
  const home = liveFixture(t)
  assert.equal(cli('setup').connected, true)
  process.env.FAKE_EVENTS = join(home, 'events.json')
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify([{ event: 'message', id: 'received', sender: 'mailto:friend@example.invalid',
    members: ['mailto:friend@example.invalid'], service: 'imessage', parts: [{ type: 'text', idx: 0, text: 'hello' }],
    time: '2026-01-02T00:00:00Z' }]))
  const child = spawn('bin/freebubbles', ['--mode', 'live', 'watch', '--follow', '--json'], { stdio: 'ignore' })
  t.after(() => child.kill())
  const java = join(home, '.freebubbles/engine/OpenBubbles/lib/runtime/bin/java')
  const store = openDatabase('openbubbles')
  t.after(() => store.close())
  const saved = store.prepare("SELECT text FROM messages WHERE id='received'")
  while (!saved.get() && child.exitCode === null) await sleep(50)
  assert.equal(saved.get()?.text, 'hello')
  renameSync(java, java + '.missing')
  while (!cli('status').connected && child.exitCode === null) await sleep(50)
  assert.equal(cli('status').connected, true)
  assert.equal(child.exitCode, null)
})
