import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { append, openDatabase } from '../src/data.js'
import { cli, isolate, liveFixture } from './support.js'

test('stored live reads work without an engine, unlike status', t => {
  const home = liveFixture(t)
  assert.equal(cli('setup').connected, true)
  const java = join(home, '.freebubbles/engine/OpenBubbles/lib/runtime/bin/java')
  renameSync(java, java + '.missing')
  const result = cli('chats')
  assert.equal(result.chats?.length, 1)
  const chat = result.chats[0].id
  assert.equal(cli('chat', '--chat', chat).id, chat)
  assert.equal(cli('history', '--chat', chat).messages.length, 1)
  assert.equal(cli('search', '--query', '%').messages.length, 1)
  assert.equal(cli('contacts').contacts.length, 1)
  assert.equal(cli('watch', '--after', '0').cursor, 1)
  assert.equal(cli('status').error.code, 'engine_missing')
})

test('blank numbers cannot replay history, but explicit zero still works', t => {
  isolate(t)
  const run = (...args) => cli('--mode', 'demo', ...args)
  assert.equal(run('watch', '--after', '').error?.code, 'invalid_input')
  assert.equal(run('chats', '--offset', '   ').error?.code, 'invalid_input')
  assert.equal(run('watch', '--after', '0').messages.length, 2)
})

test('validation gives a field and a remedy without echoing input', t => {
  isolate(t)
  for (const [args, expected] of [
    [['chats', '--limit', 'invalid'], /limit.*1.*100/],
    [['search'], /query.*non-empty/],
    [['watch', '--after', 'private'], /after.*whole number/],
    [['send', '--chat', 'picnic', '--text', ' '], /text.*non-empty/]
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
  for (const args of [['chats'], ['history', '--chat', 'a'], ['search', '--query', 'É'], ['watch', '--after', '0']]) {
    const result = runTerminal('', ...args)
    assert.equal(result.status, 0)
    assert.doesNotMatch(result.stdout, /^\s*{|[\u001b\u202e]/)
    assert.match(result.stdout, /Été\\u001b\[31m\\u202e/)
    if (args[0] !== 'chats') {
      assert.match(result.stdout, /#1 .*target\\u001b\[32m/)
      assert.match(result.stdout, /Cursor: 1/)
    }
  }
  assert.match(runTerminal('', 'status').stdout, /Messages: 1/)
  assert.match(runTerminal('', 'doctor').stdout, /Database: ok/)
  const [row] = JSON.parse(runTerminal('', '--json', 'history', '--chat', 'a').stdout).messages
  assert.equal(row.text, text)
  assert.equal(row.id, id)
})

test('follow waits for drain before it reads the next page', t => {
  isolate(t)
  const child = runTerminal(`
    let drained = false
    process.stdout.write = line => {
      const { cursor } = JSON.parse(line)
      if (cursor === 2) process.exit(drained ? 0 : 1)
      setImmediate(() => { drained = true; process.stdout.emit('drain') })
      return false
    }
  `, '--json', '--mode', 'demo', 'watch', '--follow', '--after', '0', '--limit', '1')
  assert.equal(child.status, 0)
})

test('follow exits cleanly when a pipe closes', { timeout: 10000 }, async t => {
  isolate(t)
  const child = spawn('bin/freebubbles', ['--mode', 'demo', '--json', 'watch', '--follow', '--after', '0'])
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
