import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { lockHeld } from '../src/data.js'
import { cli, liveFixture } from './support.js'

const imports = () => existsSync(process.env.FAKE_REQUESTS)
  ? readFileSync(process.env.FAKE_REQUESTS, 'utf8').split('\n').filter(line => line.includes('"history-chats"')).length : 0
const open = () => writeFileSync(process.env.FAKE_HISTORY_GATE, 'open')
const hold = () => rmSync(process.env.FAKE_HISTORY_GATE)
const choice = () => {
  const { history, messages } = cli('status')
  return { history, messages }
}

async function until(ready) {
  const deadline = performance.now() + 20000
  while (!await ready()) {
    assert.ok(performance.now() < deadline, 'nothing happened for 20 seconds')
    await sleep(25)
  }
}

function box(t, ...history) {
  const home = liveFixture(t)
  process.env.FAKE_KEYCHAIN = 'joined'
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  process.env.FAKE_HISTORY_GATE = join(home, 'gate')
  open()
  assert.equal(cli('setup', '--no-contacts', ...history).connected, true)
  return home
}

function run(t, ...args) {
  const child = spawn('bin/freebubbles', ['--json', ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => child.kill('SIGKILL'))
  let output = ''
  child.stdout.on('data', data => { output += data })
  child.closed = once(child, 'close')
  child.result = child.closed.then(() => JSON.parse(output))
  child.result.catch(() => {})
  return child
}

const follow = t => run(t, '--mode', 'live', 'wait', '--follow')

async function stop(child) {
  child.kill('SIGTERM')
  await child.closed
}

// The owner's choice is on disk before iCloud answers the import.
async function skipMeanwhile(t, home) {
  const path = join(home, 'openbubbles/history')
  const saved = () => statSync(path, { bigint: true }).mtimeNs
  const before = saved()
  assert.equal(lockHeld('import.lock'), true)
  const setup = run(t, 'setup', '--no-contacts', '--no-history')
  await until(() => saved() !== before && readFileSync(path, 'utf8') === 'skipped\n')
  open()
  assert.equal((await setup.result).connected, true)
  await until(() => !lockHeld('import.lock'))
}

for (const [found, failure, messages] of [['old messages', '', 3], ['nothing', 'history_empty', 1]]) {
  test(`setup --no-history during the first background import that finds ${found} stays, also after a restart`, { timeout: 60000 }, async t => {
    const home = box(t)
    writeFileSync(join(home, 'openbubbles/history'), 'wanted\n')
    process.env.FAKE_FAILURE = failure
    hold()
    const first = follow(t)
    await until(imports)
    await skipMeanwhile(t, home)
    await stop(first)
    assert.deepEqual(choice(), { history: 'skipped', messages })

    const asked = imports()
    const second = follow(t)
    await until(() => cli('status').next.startsWith('Ready.'))
    await sleep(1000)
    assert.equal(imports(), asked)
    assert.deepEqual(choice(), { history: 'skipped', messages })
    await stop(second)
    if (failure) return

    assert.equal(cli('setup', '--no-contacts', '--history').history, 'imported')
    const before = imports()
    const third = follow(t)
    await until(() => imports() > before)
    await stop(third)
    assert.deepEqual(choice(), { history: 'imported', messages })
  })
}

for (const args of [['history', 'import'], ['setup', '--no-contacts', '--history']]) {
  test(`${args.join(' ')} turns skipped history on, but not over a later --no-history`, { timeout: 60000 }, async t => {
    const home = box(t, '--no-history')
    const receiver = follow(t)
    await until(() => cli('status').next.startsWith('Ready.'))
    assert.deepEqual(choice(), { history: 'skipped', messages: 1 })
    hold()
    const slow = run(t, ...args)
    await until(imports)
    await skipMeanwhile(t, home)
    assert.equal((await slow.result).imported_messages, 2)
    assert.deepEqual(choice(), { history: 'skipped', messages: 3 })

    assert.equal(cli(...args).imported_messages, 0)
    assert.deepEqual(choice(), { history: 'imported', messages: 3 })
    await stop(receiver)
  })
}

test('setup --history that first asks for the passcode ends with imported history', { timeout: 30000 }, t => {
  box(t, '--no-history')
  process.env.FAKE_KEYCHAIN = 'needs_unlock'
  const answers = [['Type send, ask or read. Enter means ask: ', ''], ['Device number, Enter means 1: ', ''], ['iPhone (hidden): ', '246810']]
  const child = spawnSync('python3', ['test/drive.py', JSON.stringify(answers), 'bin/freebubbles', 'setup', '--no-contacts', '--history'],
    { encoding: 'utf8', timeout: 20000 })
  assert.equal(child.status, 0, child.stdout + child.stderr)
  process.env.FAKE_KEYCHAIN = 'joined'
  assert.deepEqual(choice(), { history: 'imported', messages: 3 })
})
