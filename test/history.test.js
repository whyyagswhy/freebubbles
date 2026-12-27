import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Engine } from '../src/engine.js'
import { openDatabase } from '../src/data.js'
import { openProvider } from '../src/provider.js'
import { invoke, tools } from '../src/tools.js'
import { cli, liveFixture as fixture, stored, storedEvents } from './support.js'

const terminal = `
import os, pty, sys
device, passcode, *args = sys.argv[1:]
pid, fd = pty.fork()
if not pid:
    os.execv("bin/freebubbles", ["freebubbles", *args])
out, answered = b"", set()
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    for prompt, answer in ((b"Device number", device), (b"(hidden): ", passcode)):
        if prompt in out and prompt not in answered:
            os.write(fd, (answer + "\\r").encode())
            answered.add(prompt)
print(out.decode())
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`

function owner(device, passcode, ...args) {
  const child = spawnSync('python3', ['-c', terminal, device, passcode, ...args], { encoding: 'utf8', timeout: 10000 })
  return { status: child.status, output: child.stdout }
}

function requests(home) {
  return readFileSync(join(home, 'requests'), 'utf8').trim().split('\n')
}

test('full history imports SMS, reactions, events and attachment metadata once', t => {
  fixture(t)
  cli('setup')
  process.env.FAKE_FULL = '1'
  const result = cli('history', 'import')
  assert.equal(result.imported_messages, 3)
  assert.equal(result.imported_events, 1)
  assert.equal(result.imported_attachments, 2)
  const [photo, liked] = cli('read', 'group:team').messages
  assert.equal(liked.reacted, 'like')
  assert.equal(liked.to, 'photo')
  assert.equal(stored('liked').text, null)
  assert.equal(stored('photo').service, 'imessage')
  assert.deepEqual(photo.files, [{ name: 'IMG_1.jpeg', mime: 'image/jpeg', size: 5, part: 0 },
    { name: 'clip.mov', mime: 'video/quicktime', size: 9, part: 1 }])
  assert.deepEqual(stored('photo').reactions.map(r => [r.reaction, r.part]), [['like', 1]])
  assert.deepEqual(cli('message', 'photo').reactions.map(r => r.reaction), ['like'])
  const [renamed] = storedEvents().filter(e => e.chat === 'group:team')
  assert.equal(renamed.kind, 'rename_message')
  assert.equal(renamed.data.name, 'Trip')
  const [sms] = cli('read', 'tel:+15550100001').messages
  assert.equal(sms.service, 'sms')
  assert.equal(sms.text, 'via sms')
  const retry = cli('history', 'import')
  assert.equal(retry.imported_messages, 0)
  assert.equal(retry.imported_events, undefined)
  assert.equal(retry.imported_attachments, undefined)
})

test('history import --since skips older rows and attachments download privately and resume', t => {
  const home = fixture(t)
  cli('setup')
  process.env.FAKE_FULL = '1'
  assert.equal(cli('history', 'import', '--since', 'nope').error.code, 'usage')
  process.env.FAKE_MISSING = 'record-2'
  const first = cli('history', 'import', '--since', '2025-01-01', '--attachments')
  assert.equal(first.imported_messages, 2)
  assert.equal(first.downloaded_attachments, 1)
  assert.equal(first.failed_attachments, 1)
  assert.equal(cli('chats').chats.some(c => c.chat === 'tel:+15550100001'), false)
  delete process.env.FAKE_MISSING
  const second = cli('history', 'import', '--attachments')
  assert.equal(second.imported_messages, 1)
  assert.equal(second.downloaded_attachments, 1)
  assert.equal(second.failed_attachments, 0)
  const folder = join(home, 'openbubbles/attachments')
  assert.equal(statSync(folder).mode & 0o777, 0o700)
  const files = readdirSync(folder)
  assert.equal(files.length, 2)
  for (const name of files) {
    assert.match(name, /^[0-9a-f]{64}$/)
    assert.equal(statSync(join(folder, name)).mode & 0o777, 0o600)
  }
  assert.equal(cli('history', 'import', '--attachments').downloaded_attachments, 0)
})

test('download saves an attachment that came from the iCloud import', t => {
  const home = fixture(t)
  cli('setup')
  process.env.FAKE_FULL = '1'
  cli('history', 'import')
  const save = (part, name) => cli('download', 'photo', '--part', part, '--out', join(home, name))
  const saved = save('0', 'photo.jpeg')
  assert.deepEqual([saved.name, saved.mime, saved.size], ['IMG_1.jpeg', 'image/jpeg', 5])
  assert.equal(readFileSync(join(home, 'photo.jpeg'), 'utf8'), 'bytes')
  assert.equal(statSync(join(home, 'photo.jpeg')).mode & 0o777, 0o600)
  process.env.FAKE_MISSING = 'record-2'
  assert.equal(save('1', 'clip.mov').error.code, 'download_failed')
})

test('a file from iCloud is refused when its checksum is wrong, not when only its size is', t => {
  const home = fixture(t)
  cli('setup')
  process.env.FAKE_ICLOUD = join(home, 'cloud.json')
  const md5 = '4b3a6218bb3e3a7303e8a171a60fcf92'
  const sums = { whole: md5, half: md5.slice(0, 16).toUpperCase(), none: undefined, odd: 'not a checksum', wrong: '0'.repeat(16) }
  const names = Object.keys(sums)
  const store = files => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
    chats: [{ id: 'mailto:friend@example.invalid', keys: ['direct'], members: ['mailto:friend@example.invalid'] }],
    messages: names.map((id, i) => ({ id, chat: 'direct', sender: 'mailto:friend@example.invalid', time: `2025-02-01T00:00:0${i}Z`, files: [id] })),
    files }))
  store(names.map(id => ({ id, record: id, name: `${id}.bin`, size: 999, md5: sums[id] })))
  const imported = cli('history', 'import', '--attachments')
  assert.deepEqual([imported.downloaded_attachments, imported.failed_attachments], [4, 1])
  const folder = join(process.env.FREEBUBBLES_HOME, 'openbubbles/attachments')
  assert.equal(readdirSync(folder).length, 4)
  const save = id => cli('download', id, '--out', join(home, `${id}.bin`))
  for (const id of names.slice(0, 4)) assert.equal(save(id).size, 5, id)
  const { error } = save('wrong')
  assert.deepEqual([error.code, error.reason], ['download_failed', 'wrong_checksum'])
  assert.match(error.message, /not saved/)
  assert.equal(existsSync(join(home, 'wrong.bin')), false)

  store(names.map(id => ({ id, record: id, name: `${id}.bin`, size: 999 })))
  cli('history', 'import')
  assert.equal(save('wrong').size, 5)
})

test('a failed download from iCloud says what to do for each reason', t => {
  const home = fixture(t)
  cli('setup')
  process.env.FAKE_FULL = '1'
  cli('history', 'import')
  process.env.FAKE_MISSING = 'record-2'
  for (const [reason, said] of [
    ['no_asset', /gave no copy to download.*probably not help.*iPhone, iPad or Mac/], ['no_record', /no longer in Messages in iCloud/],
    ['no_key', /no key for this file/], ['file_format', /cannot open this file from iCloud yet/], ['too_many_requests', /limits downloads/],
    ['http:status_503', /did not deliver/], ['http:unreachable', /did not deliver/], ['cloudkit_error', /did not deliver/], ['file_refused', /did not deliver/],
    ['exception:InternalException', /no known reason.*report the reason code/], ['constructor', /no known reason/]
  ]) {
    process.env.FAKE_REASON = reason
    const { error } = cli('download', 'photo', '--part', '1', '--out', join(home, 'clip.mov'))
    assert.deepEqual([error.code, error.reason], ['download_failed', reason])
    assert.match(error.message, said)
    assert.doesNotMatch(error.message, /expired/)
  }
})

test('a cached file also has to match the checksum iCloud lists', t => {
  const home = fixture(t)
  cli('setup')
  process.env.FAKE_ICLOUD = join(home, 'cloud.json')
  process.env.FAKE_LOG = join(home, 'requests')
  const fixtureWithChecksum = md5 => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
    chats: [{ id: 'mailto:friend@example.invalid', keys: ['direct'], members: ['mailto:friend@example.invalid'] }],
    messages: [{ id: 'photo', chat: 'direct', sender: 'mailto:friend@example.invalid', time: '2025-02-01T00:00:00Z', files: ['photo'] }],
    files: [{ id: 'photo', record: 'photo', name: 'photo.bin', size: 5, md5 }]
  }))
  fixtureWithChecksum('4b3a6218bb3e3a7303e8a171a60fcf92')
  assert.equal(cli('history', 'import', '--attachments').downloaded_attachments, 1)
  process.env.FAKE_MISSING = 'photo'
  const save = name => cli('download', 'photo', '--out', join(home, name))
  const downloads = () => requests(home).filter(line => line.startsWith('history-download')).length
  const imported = downloads()
  assert.equal(readFileSync(save('from-cache.bin').path, 'utf8'), 'bytes')
  assert.equal(downloads(), imported)

  delete process.env.FAKE_MISSING
  process.env.FAKE_HISTORY_BYTES = 'BYTES'
  fixtureWithChecksum(createHash('md5').update('BYTES').digest('hex'))
  cli('history', 'import')
  const recovered = save('from-cloud.bin')
  assert.equal(recovered.error, undefined, JSON.stringify(recovered.error))
  assert.equal(readFileSync(recovered.path, 'utf8'), 'BYTES')
  assert.equal(downloads(), imported + 1)

  fixtureWithChecksum('0'.repeat(16))
  cli('history', 'import')
  assert.equal(save('wrong.bin').error.reason, 'wrong_checksum')
  assert.equal(existsSync(join(home, 'wrong.bin')), false)
  assert.equal(downloads(), imported + 2)
})

test('a file that the import saved opens from disk, and only while it is unchanged', t => {
  const home = fixture(t)
  cli('setup')
  process.env.FAKE_FULL = '1'
  process.env.FAKE_LOG = join(home, 'requests')
  cli('history', 'import', '--attachments')
  const downloads = () => requests(home).filter(line => line.startsWith('history-download')).length
  const imported = downloads()
  let n = 0
  const save = () => cli('download', 'photo', '--part', '0', '--out', join(home, `${++n}.jpeg`))
  const first = save()
  assert.deepEqual([first.name, first.mime, first.size], ['IMG_1.jpeg', 'image/jpeg', 5])
  assert.equal(readFileSync(first.path, 'utf8'), 'bytes')
  assert.equal(statSync(first.path).mode & 0o777, 0o600)
  assert.equal(downloads(), imported)

  const folder = join(home, 'openbubbles/attachments')
  const copy = join(folder, createHash('sha256').update('record-1').digest('hex'))
  const outside = join(home, 'outside')
  writeFileSync(outside, 'bytes')
  for (const [name, damage] of Object.entries({
    missing: () => {}, 'cut off': () => writeFileSync(copy, 'byt'), changed: () => writeFileSync(copy, 'BYTES'),
    link: () => symlinkSync(outside, copy), hardlink: () => linkSync(outside, copy), folder: () => mkdirSync(copy)
  })) {
    renameSync(copy, join(home, 'good'))
    damage()
    const before = downloads()
    assert.equal(readFileSync(save().path, 'utf8'), 'bytes', name)
    assert.equal(downloads(), before + 1, name)
    rmSync(copy, { recursive: true, force: true })
    renameSync(join(home, 'good'), copy)
  }

  renameSync(folder, join(home, 'moved'))
  symlinkSync(join(home, 'moved'), folder)
  process.env.FAKE_MISSING = 'record-1'
  assert.equal(save().error.code, 'download_failed')
  rmSync(folder)
  renameSync(join(home, 'moved'), folder)
  assert.equal(readFileSync(save().path, 'utf8'), 'bytes')
  delete process.env.FAKE_MISSING

  const db = openDatabase('openbubbles')
  t.after(() => db.close())
  const secret = join(home, 'secret')
  writeFileSync(secret, 'other')
  db.prepare('UPDATE attachments SET path=? WHERE part=0').run(secret)
  assert.equal(readFileSync(save().path, 'utf8'), 'bytes')
  db.prepare('UPDATE attachments SET path=?, digest=? WHERE part=0').run(secret, createHash('sha256').update('other').digest('hex'))
  assert.equal(readFileSync(save().path, 'utf8'), 'bytes')
  db.exec('UPDATE attachments SET digest=NULL')
  const older = downloads()
  assert.equal(readFileSync(save().path, 'utf8'), 'bytes')
  assert.equal(downloads(), older + 1)
})

test('an interrupted import resumes from its token and restarts after a stalled resume', t => {
  const home = fixture(t)
  cli('setup')
  process.env.FAKE_LOG = join(home, 'requests')
  process.env.FAKE_FAILURE = 'history_failed'
  assert.equal(cli('history', 'import').error.code, 'history_failed')
  assert.equal(cli('status').messages, 1)
  assert.match(cli('history', 'import').error.message, /resume/)
  delete process.env.FAKE_FAILURE
  const log = requests(home).length
  assert.equal(cli('history', 'import').imported_messages, 2)
  const restarted = requests(home).slice(log)
  assert.ok(restarted.includes('history-chats '))
  assert.ok(restarted.includes('history-messages '))

  process.env.FAKE_FAILURE = 'history_failed'
  assert.equal(cli('history', 'import').error.code, 'history_failed')
  delete process.env.FAKE_FAILURE
  const before = requests(home).length
  assert.equal(cli('history', 'import').imported_messages, 0)
  const resumed = requests(home).slice(before)
  assert.ok(!resumed.includes('history-chats '))
  assert.ok(resumed.includes('history-messages page2'))
})

for (const version of ['this version', '0.6.3']) {
  test(`an item that iCloud lists twice is imported once, as it came first, when an import that ${version} began goes on`, t => {
    const home = fixture(t)
    process.env.FAKE_ICLOUD = join(home, 'cloud.json')
    process.env.FAKE_LOG = join(home, 'requests')
    const chat = 'mailto:history@example.invalid'
    const row = (id, text) => ({ id, chat: 'history', sender: chat, time: '2025-01-01T00:00:00Z', text })
    const cloud = messages => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
      chats: [{ id: chat, keys: ['history'], members: [chat] }], messages, page_size: 2
    }))
    const rows = [row('twice', 'first copy'), row('a', 'a'), row('b', 'b'), row('twice', 'second copy'), row('a', 'late copy')]
    cloud(rows)
    assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
    process.env.FAKE_FAILURE = 'history_failed'
    assert.equal(cli('history', 'import').error.code, 'history_failed')
    delete process.env.FAKE_FAILURE
    if (version === '0.6.3') {
      const db = openDatabase('openbubbles')
      db.exec(`INSERT INTO import_items SELECT * FROM import_pages; DROP TABLE import_pages;
        UPDATE import_state SET phase='history-messages' WHERE phase='history-pages'`)
      db.close()
    }
    assert.equal(catchUp().imported_messages, 3)
    assert.equal(requests(home).filter(line => line.trim() === 'history-messages').length, 1)
    const texts = () => ['twice', 'a', 'b'].map(id => stored(id).text)
    assert.deepEqual(texts(), ['first copy', 'a', 'b'])
    cloud([...rows, row('b', 'later copy'), row('new', 'new'), row('new', 'newer copy')])
    assert.equal(catchUp().imported_messages, 1)
    assert.deepEqual([...texts(), stored('new').text], ['first copy', 'a', 'b', 'new'])
    assert.equal(cli('history', 'import').imported_messages, 0)
  })
}

test('a first import does not write its store many times over', { skip: process.platform !== 'linux', timeout: 60000 }, async t => {
  const home = fixture(t)
  process.env.FAKE_ICLOUD = join(home, 'cloud.json')
  const chat = 'mailto:history@example.invalid'
  const messages = Array.from({ length: 12000 }, (_, i) => ({ id: createHash('sha256').update(String(i)).digest('hex').slice(0, 36),
    chat: 'history', sender: chat, time: new Date(1.7e12 - i * 60000).toISOString(), text: `message ${i}` }))
  writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [{ id: chat, keys: ['history'], members: [chat] }], messages, page_size: 100 }))
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const bytes = () => Number(/^wchar: (\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))[1])
  const before = bytes()
  assert.equal((await provider.syncHistory()).imported_messages, messages.length)
  const written = bytes() - before
  const { size } = provider.db.prepare('SELECT page_count * page_size size FROM pragma_page_count, pragma_page_size').get()
  assert.ok(written < size * 5, `${written} bytes written for a store of ${size}`)
})

function catchUp() {
  const child = spawnSync(process.execPath, ['-e', `
    import { openProvider } from './src/provider.js'
    const provider = openProvider('live')
    try {
      await provider.connect()
      console.log(JSON.stringify(await provider.syncHistory({ changes: true, patience: 0 })))
    } finally {
      provider.engine.close()
      provider.db.close()
    }`], { encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout)
}

test('an engine that closes before the request does not spend a saved-page try', async t => {
  const chat = 'mailto:history@example.invalid'
  const messages = Array.from({ length: 3000 }, (_, i) => ({
    id: `sample-${String(i).padStart(4, '0')}`, chat: 'history', sender: chat,
    time: '2025-01-01T00:00:00.000Z', text: `Sample ${i}`
  }))
  for (const fault of ['none', 'after dispatch', 'refusal', 'refusal then close', 'busy store', 'before dispatch']) {
    await t.test(fault, { timeout: 30000 }, async t => {
      const home = fixture(t)
      process.env.FAKE_ICLOUD = join(home, 'cloud.json')
      process.env.FAKE_LOG = join(home, 'requests')
      const cloud = fault => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
        chats: [{ id: chat, keys: ['history'], members: [chat] }], messages, page_size: 100, ...fault
      }))
      const historyRequests = () => requests(home).filter(line => line.startsWith('history-')).map(line => line.trim())
      assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
      const provider = openProvider('live')
      t.after(async () => {
        provider.engine.close()
        await provider.engine.exited()
        provider.db.close()
      })
      await provider.connect()
      const run = (changes = true, patience = 0) => provider.syncHistory({ changes, patience })
      cloud({ fail_at: '2900' })
      await assert.rejects(run(false), { code: 'history_failed' })
      assert.equal(historyRequests().at(-1), 'history-messages 2900')

      if (fault !== 'none') {
        const refused = fault.startsWith('refusal')
        const lateClose = fault === 'refusal then close'
        const busy = fault === 'busy store' ? openDatabase('openbubbles') : undefined
        if (busy) t.after(() => busy.close())
        cloud(refused ? { fail_at: '2900' } : fault === 'after dispatch' ? { exit_at: '2900' } : {})
        if (fault === 'before dispatch' || busy || lateClose) {
          const { engine } = provider
          const call = engine.call.bind(engine)
          let attempts = 0
          t.mock.method(engine, 'call', async (method, ...args) => {
            if (method === 'history-messages' && ++attempts >= (lateClose ? 2 : 1)) {
              busy?.exec('BEGIN IMMEDIATE')
              engine.child.kill('SIGKILL')
              await engine.exited()
            }
            return call(method, ...args)
          })
        }
        const before = historyRequests().length
        await assert.rejects(run(true, lateClose ? 2000 : 0), { code: fault === 'refusal' ? 'history_failed' : 'engine_closed' })
        busy?.exec('ROLLBACK')
        assert.deepEqual(historyRequests().slice(before), fault === 'before dispatch' || busy ? [] : ['history-messages 2900'])
        if (fault !== 'refusal') await provider.online()
      }

      cloud({})
      const before = historyRequests().length
      assert.equal((await run()).imported_messages, messages.length)
      const recovered = historyRequests().slice(before)
      assert.deepEqual(provider.db.prepare('SELECT id, chat, sender, time, text FROM messages WHERE chat=? ORDER BY id').all(chat)
        .map(row => ({ ...row })), messages.map(row => ({ ...row, chat })))
      assert.equal((await run()).imported_messages, 0)
      t.diagnostic(`${recovered.length} successful page requests after recovery`)
      const replay = !['none', 'before dispatch'].includes(fault)
      assert.deepEqual(recovered, replay ? ['history-chats', 'history-messages',
        ...Array.from({ length: 29 }, (_, i) => `history-messages ${(i + 1) * 100}`), 'history-attachments']
        : ['history-messages 2900', 'history-attachments'])
    })
  }
})

for (const [scenario, since, previous] of [
  ['first dated import', ['--since', '2024-06-01']],
  ['earlier dated reimport', ['--since', '2024-06-01'], ['--since', '2025-06-01']],
  ['unbounded reimport', [], ['--since', '2025-06-01']]
]) {
  test(`interrupted history scope: ${scenario} resumes by catch-up without rereading pages`, async t => {
    const chat = 'mailto:history@example.invalid'
    const row = (id, day) => ({ id, chat: 'history', sender: chat, time: `${day}T00:00:00Z`, text: `History sample ${id}` })
    const history = [row('before', '2024-05-31'), row('boundary', '2024-06-01'), row('middle', '2025-03-01'), row('recent', '2025-07-01')]
    const included = history.slice(since.length ? 1 : 0)
    const snapshot = async (t, interrupt) => {
      const home = fixture(t)
      process.env.FAKE_ICLOUD = join(home, 'cloud.json')
      process.env.FAKE_LOG = join(home, 'requests')
      const cloud = messages => writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({
        chats: [{ id: chat, keys: ['history'], members: [chat] }], messages, page_size: 2
      }))
      cloud(history)
      assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
      if (previous) assert.equal(cli('history', 'import', ...previous).imported_messages, 1)
      const historyRequests = () => requests(home).filter(line => line.startsWith('history-messages')).map(line => line.trim())
      const before = historyRequests().length
      let imported
      if (interrupt) {
        process.env.FAKE_FAILURE = 'history_failed'
        assert.equal(cli('history', 'import', ...since).error.code, 'history_failed')
        delete process.env.FAKE_FAILURE
        const interrupted = historyRequests().slice(before)
        assert.equal(interrupted[0], 'history-messages')
        assert.ok(interrupted.length > 1 && interrupted.slice(1).every(line => line === 'history-messages 2'))
        const resume = historyRequests().length
        imported = catchUp().imported_messages
        assert.deepEqual(historyRequests().slice(resume), ['history-messages 2'])
      } else {
        imported = cli('history', 'import', ...since).imported_messages
        assert.deepEqual(historyRequests().slice(before), ['history-messages', 'history-messages 2'])
      }

      const pages = async (provider, command, args, ids) => {
        let before
        const tool = tools.find(tool => tool.command === command)
        const readPage = () => invoke(provider, tool, { ...args, limit: 2, before })
        const found = []
        for (let i = 0; i < ids.length; i += 2) {
          const page = await readPage()
          const messages = command === 'read' ? page.messages.toReversed() : page.messages
          assert.deepEqual(messages.map(message => message.id), ids.slice(i, i + 2))
          found.push(...messages)
          before = page.older
        }
        if (before != null) assert.deepEqual((await readPage()).messages, [])
        return found
      }
      const read = async rows => {
        const provider = openProvider('live')
        try {
          const saved = provider.db.prepare('SELECT id, chat, sender, time, text FROM messages WHERE chat=? ORDER BY time').all(chat)
          assert.deepEqual(saved.map(item => item.id), rows.map(item => item.id))
          const ids = rows.map(item => item.id).reverse()
          return { saved, read: await pages(provider, 'read', { chat }, ids),
            search: await pages(provider, 'search', { query: 'history sample' }, ids) }
        } finally {
          provider.db.close()
        }
      }
      const resumed = await read(included)
      assert.equal(imported, included.length - (previous ? 1 : 0))
      const late = row('late', '2025-10-01')
      const backfill = row('backfill', '2024-05-30')
      cloud([...history, late, backfill])
      const incremental = historyRequests().length
      assert.equal(catchUp().imported_messages, since.length ? 1 : 2)
      assert.equal(catchUp().imported_messages, 0)
      assert.deepEqual(historyRequests().slice(incremental), ['history-messages 4', 'history-messages 6'])
      return { resumed, caughtUp: await read(since.length ? [...included, late] : [backfill, ...included, late]) }
    }
    let complete, resumed
    await t.test('uninterrupted import', async t => { complete = await snapshot(t, false) })
    await t.test('interrupted import', async t => { resumed = await snapshot(t, true) })
    assert.deepEqual(resumed, complete)
  })
}

test('a locked history points to the unlock command', t => {
  fixture(t)
  cli('setup')
  process.env.FAKE_FAILURE = 'history_locked'
  const { error } = cli('history', 'import')
  assert.equal(error.code, 'history_locked')
  assert.match(error.message, /freebubbles history unlock/)
  assert.equal(cli('history', 'other').error.code, 'usage')
  assert.equal(cli('history', 'unlock', '--attachments').error.code, 'usage')
  assert.equal(cli('history', 'unlock', '--passcode', '1').error.code, 'usage')
})

test('history unlock needs a private terminal and never echoes the passcode', t => {
  const home = fixture(t)
  cli('setup')
  process.env.FAKE_LOG = join(home, 'requests')
  assert.equal(cli('history', 'unlock').error.code, 'owner_required')
  const ok = owner('1', '246810', 'history', 'unlock')
  assert.equal(ok.status, 0, ok.output)
  assert.match(ok.output, /1\. Test\\u001b\[31m iPhone \(iPhone\)/)
  assert.match(ok.output, /"unlocked": true/)
  assert.match(ok.output, /keychain-passcode/)
  assert.doesNotMatch(ok.output, /246810/)
  assert.doesNotMatch(readFileSync(join(home, 'requests'), 'utf8'), /246810/)

  const short = owner('1', '1234', 'history', 'unlock')
  assert.equal(short.status, 1)
  assert.match(short.output, /invalid_passcode/)
  const wrong = owner('1', '135791', 'history', 'unlock')
  assert.equal(wrong.status, 1)
  assert.match(wrong.output, /wrong_passcode/)
  assert.doesNotMatch(wrong.output, /135791/)
  assert.equal(requests(home).filter(line => line.startsWith('clique-join')).length, 2)

  process.env.FAKE_FAILURE = 'keychain_token_missing'
  assert.match(owner('1', '000000', 'history', 'unlock').output, /keychain_token_missing/)
  process.env.FAKE_REASON = 'exception:BridgeException.Generic'
  assert.match(owner('1', '000000', 'history', 'unlock').output, /keychain_token_missing: .*\(reason: exception:BridgeException\.Generic\)/)
  delete process.env.FAKE_REASON
  process.env.FAKE_FAILURE = 'keychain_proximity'
  assert.match(owner('1', '000000', 'history', 'unlock').output, /passcode of one of your devices/)
  delete process.env.FAKE_FAILURE
  assert.match(owner('3', '', 'history', 'unlock').output, /unknown_device/)
  assert.match(owner('2', 'secret', 'history', 'unlock').output, /wrong_passcode/)
  process.env.FAKE_EMPTY = '1'
  assert.match(owner('1', '', 'history', 'unlock').output, /no_trusted_devices/)
  delete process.env.FAKE_EMPTY
  process.env.FAKE_KEYCHAIN = 'joined'
  assert.match(owner('1', '', 'history', 'unlock').output, /"unlocked": true/)
  process.env.FAKE_KEYCHAIN = 'unavailable'
  assert.match(owner('1', '', 'history', 'unlock').output, /keychain_unavailable/)
})

test('status and doctor say history is locked, why, and the owner-only next step', t => {
  fixture(t)
  cli('setup')
  process.env.FAKE_KEYCHAIN_REASON = 'token_missing'
  for (const command of ['status', 'doctor']) {
    const result = cli(command)
    assert.equal(result.keychain, 'needs_unlock')
    assert.equal(result.keychain_reason, 'token_missing')
    assert.equal(result.history, 'locked')
    assert.match(result.history_next, /^Messages already on this machine can be read and searched\. Some from while it was offline can be missing\. To add older ones from iCloud, the owner runs freebubbles history unlock in a private terminal, then freebubbles history import\. An agent cannot type the device passcode\.$/)
    const text = owner('', '', command).output
    assert.match(text, /Old messages: locked \(iCloud Keychain needs_unlock, reason: token_missing\)\r?\nMessages already on this machine can be read and searched/)
    assert.equal(text.match(/token_missing/g).length, 1)
  }
  process.env.FAKE_KEYCHAIN = 'unavailable'
  assert.match(cli('status').history_next, /^Turn on iCloud Keychain/)
  process.env.FAKE_KEYCHAIN = 'failed'
  assert.equal(cli('status').history, 'unknown')
  assert.match(owner('', '', 'status').output, /Old messages: unknown \(iCloud Keychain unknown, reason: exception:IOException\)/)
  process.env.FAKE_KEYCHAIN = 'joined'
  const joined = cli('status')
  assert.equal(joined.history, 'unlocked')
  assert.equal(joined.keychain_reason, undefined)
  assert.doesNotMatch(owner('', '', 'status').output, /History|history unlock/)
})

test('a terminal reaches the shared engine for unlock and downloads', async t => {
  fixture(t)
  cli('setup')
  process.env.FAKE_REASON = 'credential_not_verified'
  const provider = openProvider('live')
  const peer = new Engine()
  t.after(() => { peer.close(); provider.engine.close(); provider.db.close() })
  await provider.connect()
  await provider.engine.share(provider.handles)
  await peer.start(join(process.env.HOME, '.freebubbles/state'), () => {})
  const device = 'Test\u001b[31m iPhone'
  assert.deepEqual(await peer.call('clique-join', { index: 0, device, passcode: '246810' }), { state: 'joined' })
  await assert.rejects(peer.call('clique-join', { index: 0, device, passcode: '000000' }),
    { code: 'wrong_passcode', reason: 'credential_not_verified' })
  await assert.rejects(peer.call('clique-join', { index: 0, device: 'Test Mac', passcode: '246810' }), { code: 'devices_changed' })
  const path = join(process.env.HOME, 'downloaded')
  assert.deepEqual(await peer.call('history-download', { files: { 'record-1': path } }), { downloaded: 1 })
})

test('only one history import runs per store, and a dead owner does not block the next', { timeout: 20000 }, async t => {
  fixture(t)
  cli('setup')
  const other = spawn(process.execPath, ['--input-type=module', '-e', `
    import { processLock } from './src/data.js'
    globalThis.lock = processLock('import.lock')
    console.log('held')
    setInterval(() => {}, 1000)`], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => other.kill('SIGKILL'))
  await once(other.stdout, 'data')
  assert.equal(cli('history', 'import').error.code, 'import_busy')
  other.kill('SIGKILL')
  await once(other, 'exit')
  assert.equal(cli('history', 'import').imported_messages, 2)
})

test('a committed import wakes watchers before attachment downloads finish', async t => {
  fixture(t)
  cli('setup')
  process.env.FAKE_FULL = '1'
  const provider = openProvider('live')
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const call = provider.engine.call.bind(provider.engine)
  let woken = false
  provider.engine.nextChange().then(() => { woken = true })
  const seen = []
  provider.engine.call = async (method, args) => {
    if (method === 'history-download') {
      await new Promise(setImmediate)
      seen.push(woken)
    }
    return call(method, args)
  }
  const result = await provider.syncHistory({ attachments: true })
  assert.equal(result.downloaded_attachments, 2)
  assert.deepEqual(seen, [true, true])
})

test('the agent playbook names the real unlock and import commands and status fields', () => {
  for (const file of ['llms.txt', 'skills/freebubbles/SKILL.md', 'docs/reference.md']) {
    const text = readFileSync(file, 'utf8')
    assert.match(text, /`freebubbles history unlock`/, file)
    assert.match(text, /`freebubbles history import`/, file)
    assert.match(text, /not (the|your) Apple ID password or a verification code/, file)
    for (const [, sub] of text.matchAll(/freebubbles history (\w+)/g)) assert.ok(['unlock', 'import'].includes(sub), `${file}: history ${sub}`)
  }
  const llms = readFileSync('llms.txt', 'utf8')
  for (const field of ['keychain_reason', '`history`', 'history_next', 'needs_unlock']) assert.ok(llms.includes(field), field)
})
