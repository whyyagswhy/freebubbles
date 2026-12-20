import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { registerReview, reviewPage } from '../src/review.mjs'

const origin = 'https://demo.invalid'
const id = 'aaaaaaaaaaaaaaaa'
const details = {
  origin, mode: 'demo', client: 'https://chatgpt.com/oauth/client.json',
  callback: 'https://chatgpt.com/connector_platform_oauth_redirect',
  scopes: ['openid', 'messages:read'], renewable_days: 30
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'freebubbles-review-'))
  const data = join(home, 'test-service')
  const installed = join(home, '.local/share/freebubbles/review.mjs')
  const store = join(data, 'demo/store.sqlite')
  const env = { HOME: home, PATH: process.env.PATH, TMPDIR: home }
  const app = resolve('bin/freebubbles')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  function run(args, extra = {}) {
    const proc = spawnSync(process.execPath, args, { cwd: home, env: { ...env, ...extra }, encoding: 'utf8' })
    const output = JSON.parse(proc.stdout)
    assert.equal(proc.status, output.error ? 1 : 0)
    assert.ok(!proc.stdout.includes(id))
    return output
  }
  const setup = (...flags) => run([app, 'setup', '--mode', 'demo', '--json', '--origin', origin, ...flags],
    { FREEBUBBLES_HOME: data })
  const status = (mode = 'demo') => run([installed, '--mode', mode, '--json'])
  const cli = (...args) => run([app, ...args])
  function database() {
    mkdirSync(join(data, 'demo'), { recursive: true, mode: 0o700 })
    writeFileSync(store, '', { mode: 0o600 })
    const db = new DatabaseSync(store)
    db.exec('CREATE TABLE consents (id TEXT PRIMARY KEY, details TEXT, expires INTEGER, allowed INTEGER DEFAULT 0)')
    t.after(() => db.close())
    return db
  }
  const terminal = (action = 'cancel') => {
    const proc = spawnSync('python3', [resolve('test/review-terminal.py'), installed, store, action],
      { cwd: home, env, encoding: 'utf8', timeout: 8000 })
    assert.equal(proc.error, undefined)
    assert.equal(proc.status, action === 'match' ? 0 : 1, proc.stdout + proc.stderr)
    assert.ok(!proc.stdout.includes(id))
    return proc.stdout
  }
  return { home, setup, status, cli, installed, data, store, database, terminal, run }
}

function add(db, { request = id, info = details, expiry = Date.now() + 120000 } = {}) {
  db.prepare('INSERT INTO consents(id,details,expires) VALUES (?,?,?)').run(request, JSON.stringify(info), expiry)
}

test('stable reviewer survives deleted demo directory without creating a store, token or grant', t => {
  const f = fixture(t)
  assert.equal(f.cli('review', '--mode', 'demo', '--status').error.code, 'not_configured')
  assert.equal(f.cli('setup', '--origin', origin).error.code, 'mode_required')
  assert.equal(f.setup('--until', '2000-01-01T00:00:00Z').error.code, 'invalid_deadline')
  const result = f.setup()
  assert.equal(result.state, 'configured')
  assert.equal(result.owner_command, 'node ~/.local/share/freebubbles/review.mjs --mode demo')
  assert.deepEqual(f.setup(), result)
  assert.equal(statSync(f.installed).mode & 0o777, 0o600)
  assert.equal(f.status().error.code, 'service_absent')
  assert.equal(f.status('offline').error.code, 'wrong_mode')
  assert.ok(!existsSync(f.data))
  const db = f.database()
  assert.equal(f.status().state, 'no_request')
  add(db)
  assert.equal(f.cli('review', '--mode', 'demo', '--status').state, 'pending')
  assert.equal(f.status().pending, 1)
  assert.equal(f.run([f.installed, '--mode', 'demo']).error.code, 'owner_required')
  assert.equal(f.cli('authorize', id).error.code, 'review_required')
  assert.equal(db.prepare('SELECT allowed FROM consents').get().allowed, 0)
  rmSync(f.data, { recursive: true })
  assert.equal(f.status().error.code, 'service_absent')
  assert.ok(!existsSync(f.data))
})

test('expired, wrong service and ended window have distinct recovery instructions', async t => {
  const f = fixture(t)
  f.setup()
  const db = f.database()
  add(db, { expiry: Date.now() - 1000 })
  assert.equal(f.status().state, 'expired')
  assert.match(f.status().next, /new connection/)
  assert.equal(f.cli('review', '--mode', 'demo').error.code, 'expired')
  db.prepare('UPDATE consents SET details=?').run(JSON.stringify({ ...details, origin: 'https://old.invalid' }))
  assert.equal(f.status().state, 'wrong_service')
  assert.equal(f.setup('--until', new Date(Date.now() + 100000).toISOString()).error.code, 'setup_conflict')
  const timed = fixture(t)
  const end = Date.now() + 1200
  assert.equal(timed.setup('--until', new Date(end).toISOString()).state, 'configured')
  await new Promise(resolve => setTimeout(resolve, Math.max(0, end - Date.now()) + 20))
  assert.equal(timed.status().error.code, 'window_closed')
  assert.equal(timed.setup().state, 'configured')
})

test('owner sees exact details before a decision and stale review cannot approve changed data', t => {
  const f = fixture(t)
  f.setup()
  const db = f.database()
  add(db)
  const review = f.terminal()
  for (const expected of ['freebubbles', origin, origin + '/mcp', details.client, details.callback,
    'Synthetic demo store only', 'No writes', 'messages:read', 'review_before', 'renewable_days']) {
    assert.ok(review.indexOf(expected) >= 0 && review.indexOf(expected) < review.indexOf('to approve'))
  }
  assert.match(review, /cancelled/)
  assert.match(f.terminal('mismatch'), /not_matched/)
  assert.match(f.terminal('mutate'), /expired_or_changed/)
  db.prepare('UPDATE consents SET details=?').run(JSON.stringify(details))
  assert.match(f.terminal('delay'), /expired_or_changed/)
  assert.equal(db.prepare('SELECT allowed FROM consents').get().allowed, 0)
})

test('only the selected fictional row is marked reviewed and status never reveals IDs', t => {
  const f = fixture(t)
  f.setup()
  const db = f.database()
  add(db)
  add(db, { request: 'bbbbbbbbbbbbbbbb' })
  assert.equal(f.status().pending, 2)
  assert.match(f.terminal('match'), /not connected yet/)
  assert.equal(f.status().pending, 1)
  assert.deepEqual(db.prepare('SELECT allowed FROM consents ORDER BY id').all().map(r => r.allowed), [1, 0])
  db.prepare('DELETE FROM consents WHERE allowed=0').run()
  assert.equal(f.status().state, 'approved')
})

test('browser gives the stable command and exact data and scope, never a command-line ID', t => {
  const f = fixture(t)
  const end = Date.now() + 60000
  const page = reviewPage(details, id, end)
  assert.ok(page.includes(f.setup().owner_command))
  assert.ok(page.includes(new Date(end).toISOString()))
  assert.ok(page.includes(details.origin + '/mcp'))
  assert.ok(page.includes(details.client))
  assert.ok(page.includes('No writes'))
  assert.ok(page.includes('never in chat'))
  assert.ok(!page.includes('/tmp/') && !page.includes('authorize ' + id))
  const archive = reviewPage({ ...details, mode: 'offline', callback: 'https://example.invalid/?q=<script>' }, id, end)
  assert.match(archive, /Entire offline archive/)
  assert.ok(!archive.includes('<script>'))
})

test('reloading the page cannot extend the original interaction or switch scope', t => {
  const f = fixture(t)
  f.setup()
  const db = f.database()
  const now = Date.now()
  const end = now + 45000
  const page = registerReview(db, details, id, end, now)
  assert.ok(page.includes(new Date(end).toISOString()))
  assert.equal(registerReview(db, details, id, now + 300000, now + 5000), page)
  assert.throws(() => registerReview(db, { ...details, scopes: ['messages:write'] }, id, end, now), { code: 'expired' })
  assert.throws(() => registerReview(db, details, id, end, end), { code: 'expired' })
  assert.equal(f.status().pending, 1)
})
