import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { cli, isolate } from './support.js'

const demo = (...args) => cli('--mode', 'demo', ...args)
const approve = answers => spawnSync('python3', ['test/drive.py', JSON.stringify(answers), 'bin/freebubbles', '--mode', 'demo', 'approve'],
  { encoding: 'utf8', timeout: 10000 })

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
