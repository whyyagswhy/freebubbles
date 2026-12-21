import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { accessSummary } from '../src/review.mjs'
import { cli, connect, liveFixture, service } from './support.js'

test('documented owner commands inspect the proposal in its original store', t => {
  liveFixture(t)
  assert.equal(cli('setup').connected, true)
  const guide = readFileSync('docs/connect.md', 'utf8')
  for (const mode of ['demo', 'live']) {
    const run = (...args) => cli('--mode', mode, ...args)
    const draft = run('send', '--chat', run('chats').chats[0].id, '--text', 'fixture')
    assert.equal(draft.state, 'pending')
    const command = `--mode ${mode} request --request-id ID`
    assert.ok(guide.includes(`freebubbles ${command}`))
    const result = cli(...command.replace('ID', draft.id).split(' '))
    assert.equal(result.mode, mode)
    assert.deepEqual(result.action, draft.action)
  }
})

test('MCP request lookups show status, not drafts, even with a known request ID', async t => {
  const home = liveFixture(t)
  assert.equal(cli('setup').connected, true)
  const { resource } = await service(t, { mode: 'live' })
  const client = scope => connect(t, resource, readFileSync(join(home, `openbubbles/${scope}.token`), 'utf8'))
  const reader = await client('read')
  const writer = await client('write')
  const draft = cli('send', '--chat', cli('chats').chats[0].id, '--text', 'fixture')
  for (const state of ['pending', 'denied']) {
    if (state === 'denied') execFileSync('python3', ['test/terminal.py', 'deny', draft.id, draft.id, '--mode', 'live'], { stdio: 'ignore', timeout: 10000 })
    for (const { call } of [reader, writer]) {
      const response = await call('get_request', { request_id: draft.id })
      const expected = { mode: 'live', id: draft.id, state, expires: draft.expires }
      assert.deepEqual(response.structuredContent, expected)
      assert.deepEqual(JSON.parse(response.content[0].text), expected)
    }
    assert.deepEqual(cli('request', '--request-id', draft.id).action, draft.action)
  }
  const consent = accessSummary({ mode: 'live', scopes: ['messages:read'] })
  assert.match(consent.permissions, /request status by ID, not draft contents/)
})
