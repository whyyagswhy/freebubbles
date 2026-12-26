import assert from 'node:assert/strict'
import test from 'node:test'
import { Problem } from '../src/data.js'
import { OpenBubbles } from '../src/provider.js'
import { cli, liveFixture } from './support.js'

const lists = ['history-chats', 'history-messages', 'history-attachments']
const ann = 'tel:+15550100001'
const message = n => ({ kind: 'message', id: `m${n}`, chat: ann.slice(4), direct: ann, sender: ann, time: `2026-02-01T00:00:0${n}.000Z`, text: `text ${n}` })

async function open(t) {
  liveFixture(t)
  assert.ok(cli('setup', '--no-contacts', '--no-history').connected)
  const provider = new OpenBubbles()
  t.after(() => { provider.engine.close(); provider.db.close() })
  await provider.connect()
  const cloud = { items: { 'history-chats': [], 'history-messages': [1, 2, 3].map(message), 'history-attachments': [] }, age: 0, refused: new Set(), broken: () => false, asked: [] }
  const call = provider.engine.call.bind(provider.engine)
  provider.engine.call = async (method, params) => {
    if (!lists.includes(method)) return call(method, params)
    cloud.asked.push(`${method.slice(8)} ${params.token ?? '-'}`)
    assert.deepEqual(Object.keys(params).filter(key => key !== 'token'), [])
    const [age, from] = params.token?.split(':').map(Number) ?? [cloud.age, 0]
    if (cloud.broken(method, params.token) || (cloud.refused.has(method) && age < cloud.age)) throw new Problem('history_failed', 'The page failed.')
    const all = cloud.items[method], to = Math.min(from + 2, all.length), token = `${age}:${to}`
    return { items: all.slice(from, to), next: to < all.length ? token : null, token }
  }
  const run = async options => {
    cloud.asked = []
    const { imported_messages, code, advanced } = await provider.syncHistory({ patience: 0, ...options }).catch(error => error)
    return { new: imported_messages, code, advanced, asked: cloud.asked }
  }
  const update = () => run({ changes: true })
  const ids = () => provider.db.prepare("SELECT id FROM messages WHERE id GLOB 'm*' ORDER BY id").all().map(({ id }) => id)
  return { cloud, run, update, ids, locate: id => provider.locate(id).chat }
}

const failed = { new: undefined, code: 'history_failed', advanced: false }

test('after a finished import, no number of failed tries makes a list start over while iCloud cannot be reached', { timeout: 40000 }, async t => {
  const { cloud, run, update, ids } = await open(t)
  assert.equal((await run()).new, 3)
  cloud.broken = () => true
  assert.deepEqual(await update(), { ...failed, asked: ['chats 0:0'] })
  for (let i = 0; i < 5; i++) assert.deepEqual(await update(), { ...failed, asked: ['chats 0:0'] })
  for (let i = 0; i < 7; i++) assert.deepEqual(await update(), { ...failed, asked: ['chats 0:0', 'chats -'] })
  cloud.broken = () => false
  cloud.items['history-messages'].push(message(4))
  assert.deepEqual(await update(), { new: 1, code: undefined, advanced: undefined, asked: ['chats 0:0', 'messages 0:3', 'attachments 0:0'] })
  assert.deepEqual(await update(), { new: 0, code: undefined, advanced: undefined, asked: ['chats 0:0', 'messages 0:4', 'attachments 0:0'] })
  assert.deepEqual(ids(), ['m1', 'm2', 'm3', 'm4'])
})

test('a list whose token iCloud refuses starts over after six tries, and only that list', { timeout: 40000 }, async t => {
  const { cloud, run, update, ids, locate } = await open(t)
  await run()
  cloud.age = 1
  cloud.refused.add('history-messages')
  assert.deepEqual(await update(), { ...failed, asked: ['chats 0:0', 'messages 0:3'] })
  for (let i = 0; i < 5; i++) assert.deepEqual(await update(), { ...failed, asked: ['messages 0:3'] })
  cloud.items['history-chats'].push({ id: 'group:new', keys: ['new'], members: [ann] })
  cloud.items['history-messages'].push({ ...message(4), chat: 'new', direct: undefined })
  cloud.broken = (method, token) => token === '1:2'
  assert.deepEqual(await update(), { ...failed, asked: ['messages 0:3', 'messages -', 'messages 0:3', 'messages 1:2'] })
  cloud.broken = () => false
  const resumed = await update()
  assert.equal(locate('m4'), 'group:new')
  assert.deepEqual(resumed, { new: 1, code: undefined, advanced: undefined, asked: ['messages 1:2', 'attachments 0:0', 'chats 0:0'] })
  assert.deepEqual(ids(), ['m1', 'm2', 'm3', 'm4'])
  assert.deepEqual((await update()).asked, ['chats 0:1', 'messages 1:4', 'attachments 0:0'])
})

test('a refusal on one list does not count against another, and a token that works on recheck wins', { timeout: 40000 }, async t => {
  const { cloud, run, update, ids } = await open(t)
  await run()
  cloud.age = 1
  cloud.refused.add('history-chats')
  let failures = 7
  cloud.broken = (method, token) => method === 'history-messages' && token && failures-- > 0
  cloud.items['history-messages'].push(message(4))
  for (let i = 0; i < 6; i++) assert.deepEqual([(await update()).code, cloud.asked.at(-1)], ['history_failed', 'chats 0:0'])
  assert.deepEqual(await update(), { ...failed, advanced: true, asked: ['chats 0:0', 'chats -', 'chats 0:0', 'messages 0:3'] })
  for (let i = 0; i < 5; i++) assert.deepEqual(await update(), { ...failed, asked: ['messages 0:3'] })
  assert.deepEqual(await update(), { new: 1, code: undefined, advanced: undefined, asked: ['messages 0:3', 'messages -', 'messages 0:3', 'attachments 0:0', 'chats 1:0'] })
  assert.deepEqual(ids(), ['m1', 'm2', 'm3', 'm4'])
})
