import assert from 'node:assert/strict'
import test from 'node:test'
import { cli, isolate, liveFixture } from './support.js'

test('commands from v0.5.2 still work', t => {
  isolate(t)
  const demo = (...args) => cli('--mode', 'demo', ...args)
  for (const [old, now] of [
    [['chats', '--query', 'picnic'], ['chats', 'picnic']],
    [['contacts', '--query', 'sam'], ['contacts', 'sam']],
    [['search', '--query', 'pears', '--limit', '1'], ['search', 'pears', '--limit', '1']],
    [['history', '--chat', 'picnic', '--limit', '1'], ['read', 'picnic', '--limit', '1']],
    [['watch', '--after', '1', '--limit', '5'], ['wait', '--after', '1', '--timeout', '0']]
  ]) assert.deepEqual(demo(...old), demo(...now))
  const sent = demo('send', '--chat', 'picnic', '--text', 'hello', '--request-id', 'old-send-1')
  assert.equal(sent.state, 'needs_approval')
  assert.equal(demo('request', '--request-id', 'old-send-1').state, 'needs_approval')
  assert.equal(demo('reply', '--chat', 'picnic', '--target', 'm1', '--text', 'yes').state, 'needs_approval')
  assert.equal(demo('tapback', '--chat', 'picnic', '--target', 'm1', '--reaction', 'love').state, 'needs_approval')
  assert.equal(demo('reply', '--chat', 'picnic', '--text', 'yes').error.code, 'invalid_input')
  assert.match(cli('tunnel').error.message, /freebubbles remote on/)
  assert.match(cli('nonsense').error.message, /Unknown command: nonsense/)
})

test('live commands from v0.5.2 still work', t => {
  liveFixture(t)
  cli('setup')
  assert.deepEqual(cli('handles').handles, ['mailto:me@example.invalid'])
  assert.equal(cli('direct', '--address', 'friend@example.invalid', '--text', 'hello').state, 'needs_approval')
  assert.equal(cli('send', '--address', 'friend@example.invalid', '--text', 'again').state, 'needs_approval')
})
