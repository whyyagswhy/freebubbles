import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { saveAccess } from '../src/access.js'
import { openDatabase } from '../src/data.js'
import { openProvider } from '../src/provider.js'
import { sweep } from '../src/transfers.js'
import { cli, connect, isolate, liveFixture, service } from './support.js'

const friend = 'mailto:friend@example.invalid'
const slow = { timeout: 60000 }
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const log = () => existsSync(process.env.FAKE_REQUESTS) ? readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
const pushes = () => log().filter(({ method }) => method === 'push')
const uploaded = () => log().filter(({ method }) => method === 'upload-bytes').map(entry => entry.sha256)

function store(work, mode = 'openbubbles') {
  const db = openDatabase(mode)
  try {
    return work(db)
  } finally {
    db.close()
  }
}
const kept = mode => store(db => db.prepare('SELECT CAST(bytes AS TEXT) text FROM uploads ORDER BY text').all().map(({ text }) => text), mode)
const states = () => store(db => db.prepare('SELECT state FROM proposals ORDER BY rowid').all().map(({ state }) => state))
const change = sql => store(db => db.exec(sql))
const expire = id => change(`UPDATE proposals SET expires=expires-600000 WHERE id='${id}'`)

function answer(command, id, mode = 'live') {
  const child = spawnSync('python3', ['test/terminal.py', command, id, command === 'approve' ? 'y' : 'n', '--mode', mode], { encoding: 'utf8', timeout: 20000 })
  return child.stdout + child.stderr
}

function box(t, access) {
  const home = liveFixture(t)
  process.env.FAKE_REQUESTS = join(home, 'requests.ndjson')
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  if (access) saveAccess('openbubbles', access)
  const file = (text, name = text + '.txt') => {
    writeFileSync(join(home, name), text)
    return join(home, name)
  }
  return { home, file, send: (path, ...args) => cli('send', friend, '--file', path, ...args) }
}

async function agent(t) {
  const client = new Client({ name: 'agent', version: '1' })
  const transport = new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'inherit' })
  t.after(() => client.close())
  await client.connect(transport)
  const call = async (name, input) => JSON.parse((await client.callTool({ name, arguments: input })).content[0].text)
  // Agents share one engine, and that one keeps the settings it started with.
  return Object.assign(call, { end: () => client.close() })
}

async function sweptBy(provider) {
  try {
    await sweep(provider)
  } finally {
    provider.engine?.close()
    provider.db.close()
  }
}

test('a refused draft keeps no copy of its file', slow, async t => {
  const { file, send } = box(t)
  const path = file('refused')
  assert.equal(send(path, '--sms').error.code, 'unsupported_action')
  assert.deepEqual([kept(), states()], [[], []])
  const call = await agent(t)
  assert.equal((await call('send_message', { to: friend, files: [path], sms: true })).error.code, 'unsupported_action')
  assert.deepEqual([kept(), states()], [[], []])
  assert.equal(cli('--mode', 'demo', 'send', 'picnic', '--file', path, '--sms').error.code, 'unsupported_action')
  assert.deepEqual(kept('demo'), [])
  assert.equal(readFileSync(path, 'utf8'), 'refused')
})

test('a process that dies while it prepares a draft keeps no copy of its file', slow, t => {
  const { file } = box(t)
  const stop = `import { DatabaseSync } from 'node:sqlite'
    const { prepare } = DatabaseSync.prototype
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      if (/INTO proposals/.test(sql)) process.kill(process.pid, 'SIGKILL')
      return prepare.call(this, sql, ...rest)
    }`
  const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stop), 'bin/freebubbles', 'send', friend, '--file', file('killed')],
    { encoding: 'utf8', timeout: 20000 })
  assert.equal(child.signal, 'SIGKILL', child.stderr)
  assert.deepEqual([kept(), states()], [[], []])
})

test('a waiting request keeps its own copy until the owner answers, also when the original changes', slow, async t => {
  const { file, send } = box(t)
  const path = file('first words')
  const asked = send(path)
  assert.equal(asked.state, 'needs_approval')
  rmSync(path)
  await sweptBy(openProvider('live'))
  assert.deepEqual(kept(), ['first words'])
  answer('approve', asked.request_id)
  const sent = cli('request', asked.request_id)
  assert.equal(sent.state, 'sent')
  assert.deepEqual([uploaded(), kept()], [[sha256('first words')], []])
  assert.equal(cli('message', sent.message).files[0].name, 'first words.txt')
  assert.equal(cli('download', sent.message).size, 11)
  const refused = send(file('second words'))
  assert.deepEqual(kept(), ['second words'])
  answer('deny', refused.request_id)
  assert.equal(cli('request', refused.request_id).state, 'denied')
  assert.deepEqual([kept(), pushes().length], [[], 1])
  assert.ok(existsSync(join(path, '..', 'second words.txt')))
})

test('sends without approval leave nothing behind, and a failed one can be sent again', slow, async t => {
  const { file } = box(t, 'send')
  const call = await agent(t)
  const files = [file('one'), file('two')]
  const sent = await call('send_message', { to: friend, files, request_id: 'both-files' })
  assert.equal(sent.state, 'sent')
  assert.deepEqual([kept(), uploaded()], [[], [sha256('one'), sha256('two')]])
  assert.deepEqual(await call('send_message', { to: friend, files, request_id: 'both-files' }), sent)
  assert.equal((await call('send_message', { to: friend, files })).repeated, true)
  assert.deepEqual([kept(), pushes().length], [[], 1])
  assert.equal((await call('get_message', { message: sent.message })).files.length, 2)
  await call.end()
  process.env.FAKE_FAILURE = 'upload_failed'
  const failing = await agent(t)
  assert.equal((await failing('send_message', { to: friend, files: [file('three')] })).error.code, 'upload_failed')
  assert.deepEqual(kept(), [])
  await failing.end()
  delete process.env.FAKE_FAILURE
  const again = await agent(t)
  assert.equal((await again('send_message', { to: friend, files: [file('three')] })).state, 'sent')
  assert.deepEqual([kept(), pushes().length], [[], 2])
})

test('requests that share a file keep it until the last one is over', slow, t => {
  const { file, send } = box(t)
  const path = file('shared')
  const [first, second, third] = ['a', 'b', 'c'].map(text => send(path, '--', text).request_id)
  answer('deny', first)
  assert.deepEqual(kept(), ['shared'])
  answer('approve', second)
  assert.equal(cli('request', second).state, 'sent')
  assert.deepEqual(kept(), ['shared'])
  answer('approve', third)
  assert.equal(cli('request', third).state, 'sent')
  assert.deepEqual([kept(), uploaded()], [[], [sha256('shared'), sha256('shared')]])
})

test('a request that expired or lost its process gives up its copy at the next start or sweep, and an open one does not', slow, async t => {
  const { file, send } = box(t)
  const open = send(file('open')).request_id
  const late = send(file('late')).request_id
  expire(late)
  await sweptBy(openProvider('live'))
  assert.equal(cli('request', late).state, 'expired')
  assert.deepEqual(kept(), ['open'])
  change(`UPDATE proposals SET state='preparing' WHERE id='${open}'`)
  cli('doctor')
  assert.deepEqual(kept(), ['open'])
  expire(open)
  cli('doctor')
  assert.deepEqual(kept(), [])
})

test('a send that is under way or uncertain keeps its copy until it is confirmed', slow, async t => {
  const { home, file, send } = box(t, 'send')
  process.env.FAKE_JOURNAL = join(home, 'journal.json')
  const gate = process.env.FAKE_UPLOAD_GATE = join(home, 'gate')
  const call = await agent(t)
  const sending = call('send_message', { to: friend, files: [file('under way')], request_id: 'under-way' })
  while (!log().some(({ method }) => method === 'upload')) await sleep(20)
  await sweptBy(openProvider('live'))
  assert.deepEqual([states(), kept()], [['sending'], ['under way']])
  expire('under-way')
  await sweptBy(openProvider('live'))
  assert.deepEqual(kept(), ['under way'])
  writeFileSync(gate, 'send')
  assert.equal((await sending).state, 'sent')
  assert.deepEqual(kept(), [])
  await call.end()
  delete process.env.FAKE_UPLOAD_GATE

  process.env.FAKE_FAILURE = 'dies_mid_send'
  const lost = send(file('uncertain'), '--request-id', 'uncertain')
  assert.equal(lost.error.request_id, 'uncertain')
  delete process.env.FAKE_FAILURE
  assert.deepEqual([states().at(-1), kept()], ['unknown', ['uncertain']])
  await sweptBy(openProvider('live'))
  assert.deepEqual(kept(), ['uncertain'])
  cli('doctor')
  assert.equal(cli('request', 'uncertain').state, 'sent')
  cli('doctor')
  assert.deepEqual([kept(), pushes().length], [[], 2])
})

test('what an earlier version stored stays, also when a new send uses the same file', slow, async t => {
  const { file, send } = box(t)
  const put = text => store(db => db.prepare('INSERT INTO uploads VALUES (?,?)').run(sha256(text), Buffer.from(text)))
  put('from before')
  put('used again')
  for (const command of ['approve', 'deny']) answer(command, send(file('used again'), '--', command).request_id)
  assert.deepEqual(uploaded(), [sha256('used again')])
  await sweptBy(openProvider('live'))
  cli('doctor')
  assert.deepEqual(kept(), ['from before', 'used again'])

  const mine = send(file('both')).request_id
  const action = files => JSON.stringify({ kind: 'send', chat: friend, files })
  store(db => db.prepare('INSERT INTO proposals (id,action,expires,state) VALUES (?,?,?,?)')
    .run('from-earlier-version', action([{ digest: sha256('both'), name: 'both.txt', size: 4 }]), Date.now() + 300000, 'pending'))
  answer('deny', mine)
  assert.deepEqual(kept(), ['both', 'from before', 'used again'])
  expire('from-earlier-version')
  cli('doctor')
  assert.deepEqual(kept(), ['from before', 'used again'])
})

test('a demo message keeps the file that it shows, and a refused one does not', slow, async t => {
  const home = isolate(t)
  const demo = (...args) => cli('--mode', 'demo', ...args)
  const path = join(home, 'photo.heic')
  writeFileSync(path, readFileSync('test/photo.heic'))
  const count = () => kept('demo').length
  const [denied, approved] = ['no', 'yes'].map(text => demo('send', 'picnic', '--file', path, '--', text).request_id)
  answer('deny', denied, 'demo')
  assert.equal(count(), 1)
  answer('approve', approved, 'demo')
  await sweptBy(openProvider('demo'))
  const { resource } = await service(t)
  const { client } = await connect(t, resource, readFileSync(join(home, 'demo/read.token'), 'utf8'))
  const photo = await client.callTool({ name: 'view_photo', arguments: { message: demo('request', approved).message } })
  assert.equal(photo.content[1].type, 'image')
  assert.equal(count(), 1)
  writeFileSync(path, 'other')
  answer('deny', demo('send', 'picnic', '--file', path).request_id, 'demo')
  assert.equal(count(), 1)
})
