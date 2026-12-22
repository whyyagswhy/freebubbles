import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { openDatabase } from '../src/data.js'
import { cli, isolate } from './support.js'

const demo = (...args) => cli('--mode', 'demo', ...args)
const drive = (answers, ...args) => spawnSync('python3', ['test/drive.py', JSON.stringify(answers), 'bin/freebubbles', '--mode', 'demo', ...args],
  { encoding: 'utf8', timeout: 10000 })
const approve = answers => drive(answers, 'approve')

test('approve asks one plain question about each send that waits', t => {
  isolate(t)
  assert.match(approve([]).stdout, /Nothing is waiting for you/)
  const first = demo('send', 'picnic', 'hi\r"now"').request_id
  const second = demo('send', 'picnic', 'not this').request_id
  const third = demo('react', 'm1', 'love').request_id
  const shown = approve([['Send "hi\\r\\"now\\"" to Synthetic picnic (Sam Rivera, Jo Park)? [y/N] ', 'y'],
    ['Send "not this" to Synthetic picnic (Sam Rivera, Jo Park)? [y/N] ', 'n'],
    ['React with love to "Bring pears?" in the chat with Synthetic picnic (Sam Rivera, Jo Park)? [y/N] ', '']])
  assert.equal(shown.status, 1, shown.stdout)
  assert.match(shown.stdout, /still waits for your answer/)
  assert.deepEqual([first, second, third].map(id => demo('request', id).state), ['simulated', 'denied', 'needs_approval'])
})

test('approve gives the address of people who share a name', t => {
  isolate(t)
  demo('status')
  const db = openDatabase('demo')
  db.exec("INSERT INTO contacts VALUES ('tel:+15550100077', 'Jo Park')")
  db.close()
  demo('send', 'picnic', 'hi')
  assert.match(approve([['(Sam Rivera, Jo Park jo)? [y/N] ', 'y']]).stdout, /simulated/i)
})

test('answering n to a send in the terminal refuses it, and no answer leaves it waiting', t => {
  isolate(t)
  drive([['[y/N] ', 'n']], 'send', 'picnic', 'first')
  assert.match(approve([]).stdout, /Nothing is waiting for you/)
  assert.match(drive([['[y/N] ', '']], 'send', 'picnic', 'second').stdout, /still waits for your answer/)
  assert.match(approve([['Send "second"', 'n']]).stdout, /denied/i)
})
