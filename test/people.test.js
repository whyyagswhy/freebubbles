import assert from 'node:assert/strict'
import test from 'node:test'
import { append, openDatabase } from '../src/data.js'
import { handleOf, People } from '../src/people.js'
import { isolate } from './support.js'

const ann = 'mailto:ann@example.invalid'
const annPhone = 'tel:+15550100001'
const bo = 'tel:+15550100002'
const team = 'group:0a1b2c3d-0000-4000-8000-000000000001'

function people(t, { contacts = [], chats = [], me }) {
  isolate(t)
  const db = openDatabase('openbubbles')
  t.after(() => db.close())
  for (const row of contacts) db.prepare('INSERT INTO contacts VALUES (?,?)').run(...row)
  append(db, { chats: chats.map(([id, members, title]) => ({ id, members, title: title ?? members.join(', ') })), messages: [] })
  return new People(db, me)
}

const code = run => { try { run() } catch (error) { return error.code } }

test('addresses are read as people write them', () => {
  assert.equal(handleOf('+1 (555) 010-0001'), annPhone)
  assert.equal(handleOf('tel:+15550100001'), annPhone)
  assert.equal(handleOf('Ann@Example.invalid'), ann)
  assert.equal(handleOf('5550100001'), null)
  assert.equal(handleOf('Ann'), null)
})

test('one person with a phone and an email resolves only when one of them has the chat', t => {
  const contacts = [[ann, 'Ann Lee'], [annPhone, 'Ann Lee']]
  assert.equal(people(t, { contacts, chats: [[annPhone, [annPhone]]] }).find('ann').chat.id, annPhone)
  assert.equal(code(() => people(t, { contacts }).find('ann')), 'ambiguous')
  assert.equal(code(() => people(t, { contacts, chats: [[ann, [ann]], [annPhone, [annPhone]]] }).find('Ann Lee')), 'ambiguous')
  assert.deepEqual(people(t, { contacts }).handles('Ann').toSorted(), [ann, annPhone])
})

test('a full name beats a longer one, and part of a word is not a match', t => {
  const book = people(t, { contacts: [[ann, 'Ann'], [annPhone, 'Ann Lee'], [bo, 'Joanne Bø']] })
  assert.equal(book.find('ANN').handle, ann)
  assert.equal(book.find('ann l').handle, annPhone)
  assert.equal(code(() => book.find('anne')), 'not_found')
  assert.equal(code(() => book.find('  !! ')), 'not_found')
})

test('group names and people share one namespace, and a member list finds its group', t => {
  const book = people(t, { contacts: [[ann, 'Ann Lee'], [bo, 'Bo']], chats: [[team, [ann, bo].toSorted(), 'Ann birthday'], [ann, [ann]]] })
  assert.equal(code(() => book.find('Ann')), 'ambiguous')
  assert.equal(book.find('ann birthday').chat.id, team)
  assert.equal(book.group([ann, bo].toSorted(), {}).id, team)
  assert.equal(book.group([ann, bo].toSorted(), { title: 'Other' }), undefined)
  assert.equal(book.group([ann, bo].toSorted(), { sms: true }), undefined)
  assert.equal(code(() => book.member('ann birthday')), 'invalid_recipient')
})

test('reading by first name finds the person whom sending finds, not everyone whose name starts like it', t => {
  const [sam, samantha, okafor] = ['tel:+15550100011', 'tel:+15550100012', 'tel:+15550100013']
  const contacts = [[sam, 'Sam Rivera'], [samantha, 'Samantha Lee'], [okafor, 'Lena Samson']]
  const chats = contacts.map(([id]) => [id, [id]])
  const book = people(t, { contacts, chats })
  assert.equal(book.find('sam', true).chat.id, sam)
  assert.equal(book.find('sam').chat.id, sam)
  assert.equal(book.find('sama').chat.id, samantha)
  assert.throws(() => book.find('sa'), { code: 'ambiguous', message: /^3 matches/ })
  assert.throws(() => book.find('sa', true), { code: 'not_found' })
  const two = people(t, { contacts: [...contacts, ['tel:+15550100014', 'Sam Okafor']], chats })
  for (const exactly of [true, false]) assert.throws(() => two.find('Sam', exactly), { code: 'ambiguous', message: /^2 matches/ })
  const phones = people(t, { contacts: [...contacts, ['tel:+15550100014', 'Sam Rivera']], chats })
  for (const exactly of [true, false]) assert.throws(() => phones.find('Sam', exactly), { code: 'ambiguous', message: /^2 matches/ })
  const group = people(t, { contacts: [[samantha, 'Samantha Lee']], chats: [...chats.slice(1), [team, [samantha, okafor], 'Sam birthday']] })
  assert.throws(() => group.find('Sam'), { code: 'ambiguous' })
})

test('a local number matches a known contact and otherwise asks for the country code', t => {
  const book = people(t, { contacts: [[annPhone, 'Ann Lee']] })
  assert.equal(book.find('555-010-0001').handle, annPhone)
  assert.throws(() => book.find('555-010-9999'), { code: 'not_found', message: /country code/ })
})

test('a chat without a name is shown by its people', t => {
  const book = people(t, { contacts: [[ann, 'Ann Lee'], [bo, bo]], chats: [[team, [ann, bo]], [ann, [ann]]] })
  assert.equal(book.title(book.chat(team)), 'Ann Lee, +15550100002')
  assert.equal(book.title(book.chat(ann)), 'Ann Lee')
})

const stranger = 'tel:+15550100666'
const trap = 'group:0a1b2c3d-0000-4000-8000-000000000666'
const chosen = (book, to) => { try { const { chat, handle } = book.find(to, true); return handle ?? chat.id } catch (error) { return error.code } }

test('a chat title never takes a name from a contact', t => {
  for (const [name, title] of [['Mom Cell', 'Mom'], ['Mom', 'Mom'], ['Mom Cell', 'mom']]) {
    const book = people(t, { contacts: [[annPhone, name]], chats: [[annPhone, [annPhone]], [trap, [stranger], title]] })
    for (const exactly of [true, false]) assert.throws(() => book.find('Mom', exactly), { code: 'ambiguous' })
  }
})

test('sending needs a whole name, and offers near matches instead of choosing one', t => {
  const book = people(t, { contacts: [[annPhone, 'Megan Ito'], [bo, 'Call Me Al']], chats: [[team, [annPhone, bo], 'Book club']] })
  for (const to of ['me', 'm', 'Meg', 'Bo', 'Book', 'Al Megan']) assert.equal(chosen(book, to), 'not_found', to)
  assert.throws(() => book.find('Bo', true), error => error.details.candidates[0].chat === team)
  assert.equal(chosen(book, 'megan'), annPhone)
  assert.equal(chosen(book, 'book CLUB'), team)
  assert.equal(book.find('Meg').handle, annPhone)
})

test('accents are optional in Latin names, but marks that change the word are not', t => {
  const book = people(t, { contacts: [[annPhone, 'Zoë'], [ann, 'ハハ'], [bo, 'मोना']] })
  assert.equal(chosen(book, 'zoe'), annPhone)
  assert.equal(chosen(book, 'パパ'), 'not_found')
  assert.equal(chosen(book, 'मीना'), 'not_found')
  assert.equal(chosen(book, 'मोना'), bo)
})

test('sending to a local number needs the whole number in the country of the owner', t => {
  const contacts = [['tel:+12079460000', 'Maine'], ['tel:+442079460000', 'London'], ['tel:+14165550100', 'Toronto']]
  const from = me => people(t, { contacts, me: [ann, me] })
  assert.equal(chosen(from('tel:+14165550199'), '(207) 946-0000'), 'tel:+12079460000')
  assert.equal(chosen(from('tel:+14165550199'), '1 416 555 0100'), 'tel:+14165550100')
  assert.equal(chosen(from('tel:+14165550199'), '020 7946 0000'), 'not_found')
  assert.equal(chosen(from('tel:+14165550199'), '555-0100'), 'not_found')
  assert.equal(chosen(from('tel:+447700900000'), '020 7946 0000'), 'tel:+442079460000')
  assert.throws(() => people(t, { contacts }).find('(207) 946-0000', true),
    error => error.code === 'not_found' && error.details.candidates[0].handle === '+12079460000')
})

test('two chats with one person: the chat under their address counts, then the oldest', t => {
  const [typed, loud] = ['+1 (555) 010-0001', 'MAILTO:ann@example.invalid']
  const contacts = [[annPhone, 'Ann Lee']]
  assert.equal(people(t, { contacts, chats: [[typed, [typed]], ['+15550100001', ['+15550100001']]] }).find('Ann Lee', true).chat.id, typed)
  assert.equal(people(t, { contacts, chats: [[typed, [typed]], [annPhone, [annPhone]]] }).find('Ann Lee', true).chat.id, annPhone)
  assert.equal(people(t, { contacts, chats: [[trap, [annPhone]]] }).find('Ann Lee', true).chat, undefined)
  assert.equal(people(t, { contacts: [[loud, 'Ann Lee']], chats: [[loud, [loud]]] }).find(loud, true).chat.id, loud)
})

test('an imported chat with an unknown member does not break finding someone else', t => {
  const book = people(t, { contacts: [[annPhone, 'Ann Lee']], chats: [['chat-ann', [annPhone]], ['chat-unknown', ['?'], 'Unknown']] })
  book.db.prepare("UPDATE chats SET members='[null]' WHERE id='chat-unknown'").run()
  assert.equal(chosen(book, annPhone), annPhone)
  assert.equal(book.find(annPhone, true).chat.id, 'chat-ann')
})

test('a short code and an old chat without members are only found by their own ID', t => {
  const old = 'history:0a1b2c3d'
  const book = people(t, { contacts: [[bo, 'Bo']], chats: [['22395', ['22395']], [old, [], 'Bo']] })
  assert.equal(chosen(book, '22395'), '22395')
  assert.equal(chosen(book, '2239'), 'not_found')
  assert.equal(chosen(book, 'Bo'), bo)
  assert.equal(chosen(book, old), old)
})

test('a name that many people share is looked up without going through every chat for each of them', t => {
  const numbers = Array.from({ length: 200 }, (_, i) => `tel:+1555020${1000 + i}`)
  const book = people(t, { contacts: numbers.map((number, i) => [number, `Ann ${i}`]),
    chats: [...numbers.map(number => ['chat ' + number, [number]]), ...numbers.map(number => ['history:' + number, []])] })
  const [isGroup, prepare] = [t.mock.method(book, 'isGroup'), t.mock.method(book.db, 'prepare')]
  assert.throws(() => book.find('Ann', true), { code: 'ambiguous', message: /^200 matches/ })
  assert.ok(isGroup.mock.callCount() < 2000, `${isGroup.mock.callCount()} chats checked`)
  assert.ok(prepare.mock.callCount() < 10, `${prepare.mock.callCount()} queries prepared`)
})

test('one name with two phone numbers is a question when sending, even if one of them has a chat', t => {
  const book = people(t, { contacts: [[annPhone, 'John Smith'], [bo, 'John Smith']], chats: [[bo, [bo]]] })
  assert.equal(chosen(book, 'John Smith'), 'ambiguous')
  assert.equal(book.find('John Smith').chat.id, bo)
})
