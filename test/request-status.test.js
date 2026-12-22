import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { openProvider } from '../src/provider.js'
import { accessSummary } from '../src/review.mjs'
import { cli, connect, liveFixture, service } from './support.js'

function draftOf(id, mode) {
  const provider = openProvider(mode)
  try {
    return provider.proposal(id).action
  } finally {
    provider.db.close()
  }
}

test('documented owner commands inspect the proposal in its original store', t => {
  liveFixture(t)
  assert.equal(cli('setup').connected, true)
  const help = execFileSync('bin/freebubbles', ['--help'], { encoding: 'utf8' })
  assert.match(help, /^  request ID /m)
  for (const mode of ['demo', 'live']) {
    const run = (...args) => cli('--mode', mode, ...args)
    const draft = run('send', run('chats').chats[0].chat, 'fixture')
    assert.equal(draft.state, 'needs_approval')
    const result = run('request', draft.request_id)
    assert.equal(result.mode, mode)
    assert.deepEqual(result, draft)
    assert.equal(draftOf(draft.request_id, mode).text, 'fixture')
  }
})

test('MCP request lookups show status, not drafts, even with a known request ID', async t => {
  const home = liveFixture(t)
  assert.equal(cli('setup').connected, true)
  const { resource } = await service(t, { mode: 'live' })
  const client = scope => connect(t, resource, readFileSync(join(home, `openbubbles/${scope}.token`), 'utf8'))
  const reader = await client('read')
  const writer = await client('write')
  const draft = cli('send', cli('chats').chats[0].chat, 'fixture')
  const id = draft.request_id
  const action = draftOf(id, 'live')
  assert.equal(action.text, 'fixture')
  for (const state of ['needs_approval', 'denied']) {
    if (state === 'denied') execFileSync('python3', ['test/terminal.py', 'deny', id, id, '--mode', 'live'], { stdio: 'ignore', timeout: 10000 })
    for (const { call } of [reader, writer]) {
      const response = await call('get_request', { request_id: id })
      const { next, ...status } = response.result
      assert.deepEqual(status, { state, request_id: id, ...(state === 'needs_approval' && { expires: draft.expires }) })
      assert.equal(typeof next, 'string')
      assert.doesNotMatch(response.content[0].text, /fixture/)
      assert.equal(response.structuredContent, undefined)
    }
    assert.deepEqual(draftOf(id, 'live'), action)
  }
  const consent = accessSummary({ mode: 'live', scopes: ['messages:read'] })
  assert.match(consent.permissions, /request status by ID, not draft contents/)
})
