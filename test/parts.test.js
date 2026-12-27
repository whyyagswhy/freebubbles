import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { openProvider } from '../src/provider.js'
import { cli, connect, liveFixture, service, stored } from './support.js'

const me = 'mailto:me@example.invalid'
const friend = 'mailto:friend@example.invalid'
const phone = 'tel:+15550100001'
const at = n => new Date(Date.UTC(2026, 0, 2) + n * 1000).toISOString()
const seconds = n => at(n).replace('.000', '')
const text = (text, idx = 0) => ({ type: 'text', idx, text })
const photo = (idx, name = `pear-${idx + 1}.png`) => ({ type: 'attachment', idx, name, mime: 'image/png', uti: 'public.png', size: 1, source: { inline: 'eA==' } })
const frame = (event, id, n, data) => ({ event, id, sender: friend, members: [friend], own: me, time: at(n), ...data })
const message = (id, n, parts, data) => frame('message', id, n, { service: 'imessage', parts, ...data })
const album = message('album', 1, [photo(0), photo(1), text('Two pears', 2)])
const pushes = () => existsSync(process.env.FAKE_REQUESTS) ? readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n')
  .map(line => JSON.parse(line)).filter(request => request.method === 'push') : []

function approve(id) {
  const child = spawnSync('python3', ['test/terminal.py', 'approve', id, 'y', '--mode', 'live'], { encoding: 'utf8', timeout: 10000 })
  return child.stdout.replace(/\r/g, '')
}

async function session(t, frames, cloud) {
  const home = liveFixture(t)
  for (const [name, file] of Object.entries({ EVENTS: 'events.json', JOURNAL: 'journal.json', REQUESTS: 'requests.ndjson' })) process.env[`FAKE_${name}`] = join(home, file)
  writeFileSync(process.env.FAKE_EVENTS, JSON.stringify(frames))
  if (cloud) {
    process.env.FAKE_ICLOUD = join(home, 'cloud.json')
    writeFileSync(process.env.FAKE_ICLOUD, JSON.stringify({ chats: [{ id: friend, keys: ['cloud'], members: [friend] }],
      messages: cloud.messages.map(row => ({ chat: 'cloud', sender: friend, service: 'imessage', ...row })), files: cloud.files }))
  }
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  const live = openProvider('live')
  t.after(() => { live.engine.close(); live.db.close() })
  await live.connect()
  if (cloud) cli('history', 'import')
  live.db.prepare('INSERT OR REPLACE INTO contacts VALUES (?,?)').run(friend, 'Ann Lee')
  return { home, live }
}

const choices = [{ part: 0, name: 'pear-1.png', mime: 'image/png' }, { part: 1, name: 'pear-2.png', mime: 'image/png' }, { part: 2, text: 'Two pears' }]

test('a reaction on one of several photos asks which, and then lands on that one', { timeout: 60000 }, async t => {
  const { home, live } = await session(t, [album])
  const { resource } = await service(t, { mode: 'live', shared: live })
  const { call } = await connect(t, resource, readFileSync(join(home, 'openbubbles/write.token'), 'utf8'))
  for (const { error } of [cli('react', 'album', 'love'), (await call('react', { message: 'album', reaction: 'love' })).result]) {
    assert.deepEqual([error.code, error.candidates], ['ambiguous', choices])
    assert.match(error.message, /^Nothing was sent\..*Pass part /)
  }
  const wrong = cli('react', 'album', 'love', '--part', '3').error
  assert.deepEqual([wrong.code, wrong.candidates], ['unknown_part', choices])
  assert.equal(live.db.prepare('SELECT count(*) n FROM proposals').get().n, 0)

  const { result } = await call('react', { message: 'album', part: 1, reaction: 'love' })
  assert.equal(result.state, 'needs_approval')
  assert.match(approve(result.request_id), /React with love to photo 2 of 2 "pear-2\.png" from Ann Lee, sent with "Two pears" in the chat with Ann Lee/)
  const [{ target, part, reaction, enable }] = pushes()
  assert.deepEqual([target, part, reaction, enable], ['album', 1, 'heart', true])
  assert.deepEqual(cli('message', 'album').reactions, [{ from: 'me', reaction: 'love', part: 1 }])

  const removal = cli('react', 'album', 'love', '--remove').error
  assert.deepEqual([removal.code, removal.candidates.map(choice => choice.my_reaction)], ['ambiguous', [undefined, 'love', undefined]])
  approve(cli('react', 'album', 'love', '--remove', '--part', '1').request_id)
  assert.deepEqual([pushes().length, pushes()[1].part, pushes()[1].enable], [2, 1, false])
  assert.equal(cli('message', 'album').reactions, undefined)
})

test('a reply goes to the photo or the text that the owner means, with the range of that bubble', { timeout: 60000 }, async t => {
  await session(t, [album, message('lone', 2, [photo(0, 'plum.png')])])
  const unclear = cli('send', friend, 'Nice', '--reply-to', 'album').error
  assert.deepEqual([unclear.code, unclear.candidates], ['ambiguous', choices])
  assert.match(unclear.message, /Pass reply_part /)
  assert.equal(cli('send', friend, 'Nice', '--reply-part', '1').error.code, 'invalid_input')
  for (const [args, range, asked] of [
    [['album', '--reply-part', '0'], '0:0:1', /as a reply to photo 1 of 2 "pear-1\.png" from Ann Lee, sent with "Two pears"\?/],
    [['album', '--reply-part', '1'], '1:1:2', /as a reply to photo 2 of 2 "pear-2\.png"/],
    [['album', '--reply-part', '2'], '2:2:11', /as a reply to the text "Two pears"\?/],
    [['lone'], '0:0:1', /as a reply to the photo "plum\.png" from Ann Lee\?/]
  ]) {
    assert.match(approve(cli('send', friend, `For ${range}`, '--reply-to', ...args).request_id), asked)
    const { reply_to, reply_part } = pushes().at(-1)
    assert.deepEqual([reply_to, reply_part], [args[0], range])
  }
  const { replies } = cli('message', 'album')
  assert.deepEqual(replies.map(({ text, to_part }) => [text, to_part]), [['For 0:0:1', 0], ['For 1:1:2', 1], ['For 2:2:11', 2]])
  const { quote } = cli('message', replies[1].id)
  assert.deepEqual([quote.from, quote.text, quote.part], ['Ann Lee', '[pear-2.png]', 1])
})

test('a chat with both services refuses a reply to its SMS, and still replies to its iMessages', { timeout: 60000 }, async t => {
  const direct = { sender: phone, members: [phone] }
  await session(t, [
    message('green', 1, [text('By SMS')], { ...direct, service: 'sms', sms: { is_phone: true, from_handle: phone, using_number: 'tel:+15550100009' } }),
    message('blue', 2, [text('By iMessage')], direct)
  ])
  const { error } = cli('send', phone, 'Yes', '--reply-to', 'green')
  assert.equal(error.code, 'unsupported_action')
  assert.match(error.message, /is an SMS.*Nothing was sent.*without reply_to/)
  assert.equal(cli('react', 'green', 'love').error.code, 'unsupported_action')
  assert.match(approve(cli('send', phone, 'Yes', '--reply-to', 'blue').request_id), /as a reply to "By iMessage"\?/)
  assert.deepEqual(pushes().map(({ reply_to, reply_part }) => [reply_to, reply_part]), [['blue', '0:0:11']])
})

test('a message shows only the replies that name it, and says when its own parent is not here', { timeout: 60000 }, async t => {
  await session(t, [
    message('question', 1, [text('Lunch?')]),
    message('nearby', 2, [text('Yes, lunch!')]),
    message('linked', 3, [text('At noon')], { reply_to: 'question', reply_part: '0:0:6' }),
    message('orphan', 4, [text('Same here')], { reply_to: 'long-gone', reply_part: '0:0:9' }),
    frame('react', 'liked', 5, { target: 'question', part: 0, reaction: 'like', enable: true })
  ])
  const question = cli('message', 'question')
  assert.deepEqual(question.replies, [{ id: 'linked', from: 'Ann Lee', time: seconds(3), text: 'At noon' }])
  assert.deepEqual(question.reactions, [{ from: 'Ann Lee', reaction: 'like' }])
  assert.deepEqual(cli('message', 'linked').quote, { from: 'Ann Lee', time: seconds(1), text: 'Lunch?' })
  const orphan = cli('message', 'orphan')
  assert.deepEqual([orphan.reply_to, orphan.quote, orphan.quote_missing], ['long-gone', undefined, true])
  const nearby = cli('message', 'nearby')
  assert.deepEqual([nearby.quote, nearby.quote_missing, nearby.replies], [undefined, undefined, undefined])
})

test('older replies come page by page, each one once, and a page stays small', { timeout: 60000 }, async t => {
  const ids = Array.from({ length: 45 }, (_, i) => `reply-${i}`)
  const { live } = await session(t, [message('question', 1, [text('Lunch?')])])
  ids.forEach((id, i) => live.record(message(id, i + 2, [text(`${i} ${'long '.repeat(200)}`)], { reply_to: 'question', reply_part: '0:0:6' })))
  const seen = []
  for (let before, pages = 0; pages < 9; pages++) {
    const page = cli('message', 'question', ...(before ? ['--before', String(before)] : []))
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 14000)
    seen.unshift(...page.replies.map(reply => reply.id))
    before = page.older_replies
    if (!before) break
  }
  assert.deepEqual(seen, ids)
})

test('one reply with many long file names does not break the page', { timeout: 60000 }, async t => {
  const files = Array.from({ length: 40 }, (_, i) => photo(i, `${String(i).padStart(3, '0')}${'x'.repeat(251)}`))
  await session(t, [message('question', 1, [text('Lunch?')]), message('many', 2, files, { reply_to: 'question', reply_part: '0:0:6' })])
  const { replies } = cli('message', 'question')
  assert.deepEqual([replies.length, replies[0].id, replies[0].truncated], [1, 'many', true])
  assert.ok(Buffer.byteLength(JSON.stringify(replies)) <= 12000)
})

test('the range of a reply covers a mention, and follows an edit before the owner approves', { timeout: 60000 }, async t => {
  const { live } = await session(t, [
    message('mention', 1, [text('First'), text('Hi ', 1), { type: 'mention', idx: 1, handle: phone, text: 'Jo' }, text('!', 1)]),
    message('edited', 2, [text('Hello')])
  ])
  approve(cli('send', friend, 'Hi', '--reply-to', 'mention', '--reply-part', '1').request_id)
  const { request_id } = cli('send', friend, 'Yes', '--reply-to', 'edited')
  live.record(frame('edit', 'edit', 3, { target: 'edited', part: 0, parts: [text('Much longer text')] }))
  assert.match(approve(request_id), /as a reply to "Much longer text"\?/)
  assert.deepEqual(pushes().map(({ reply_part }) => reply_part), ['1:5:11', '0:0:16'])
})

test('a part that is taken back before the owner approves is not sent to', { timeout: 60000 }, async t => {
  const { live } = await session(t, [album, message('gone', 2, [text('Never mind')])])
  const { request_id } = cli('react', 'album', 'love', '--part', '1')
  live.record(frame('unsend', 'unsend-photo', 3, { target: 'album', part: 1 }))
  live.record(frame('unsend', 'unsend-text', 4, { target: 'gone', part: 0 }))
  assert.match(approve(request_id), /no such part now/)
  assert.deepEqual(cli('react', 'album', 'love').error.candidates.map(({ part }) => part), [0, 2])
  assert.equal(cli('send', friend, 'What?', '--reply-to', 'gone').error.code, 'unsent_message')
  // The place of what follows a removed photo is not known, so the reply names the part alone.
  approve(cli('send', friend, 'Two!', '--reply-to', 'album', '--reply-part', '2').request_id)
  assert.deepEqual(pushes().map(({ kind, reply_part }) => [kind, reply_part]), [['message', '2']])
})

test('a request that an older version stored without a part still says and sends what it did', { timeout: 60000 }, async t => {
  const { live } = await session(t, [album])
  live.propose('tapback', { chat: friend, target: 'album', reaction: 'love', request_id: 'older-tapback' })
  live.propose('send', { chat: friend, text: 'Nice', reply_to: 'album', request_id: 'older-reply' })
  assert.match(approve('older-tapback'), /React with love to photo 1 of 2/)
  assert.match(approve('older-reply'), /as a reply to the text "Two pears"\?/)
  assert.deepEqual(pushes().map(({ part, reply_part }) => part ?? reply_part), [0, '2:2:11'])
})

test('imported photos can be named too, and text of unknown place is never guessed', { timeout: 60000 }, async t => {
  const file = (name, part) => ({ id: name, part })
  await session(t, [], { messages: [
    { id: 'captioned', time: at(1), text: 'Two plums', files: [file('a', 0), file('b', 1)] },
    { id: 'around', time: at(2), text: 'Between', files: [file('c', 0), file('d', 2)] }
  ], files: ['a', 'b', 'c', 'd'].map(id => ({ record: `record-${id}`, id, name: `${id}.png`, mime: 'image/png', size: 1 })) })
  assert.equal(stored('captioned').parts, undefined)
  assert.deepEqual(cli('react', 'captioned', 'love').error.candidates,
    [{ part: 0, name: 'a.png', mime: 'image/png' }, { part: 1, name: 'b.png', mime: 'image/png' }, { part: 2, text: 'Two plums' }])
  assert.deepEqual(cli('react', 'around', 'love').error.candidates.map(({ part }) => part), [0, 2])
  assert.equal(cli('react', 'around', 'love', '--part', '1').error.code, 'unknown_part')
  approve(cli('send', friend, 'Mine', '--reply-to', 'captioned', '--reply-part', '1').request_id)
  approve(cli('send', friend, 'Last', '--reply-to', 'around', '--reply-part', '2').request_id)
  assert.deepEqual(pushes().map(({ reply_part }) => reply_part), ['1:1:2', '2'])
})
