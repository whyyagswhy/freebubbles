import assert from 'node:assert/strict'
import test from 'node:test'
import { append, openDatabase, transaction } from '../src/data.js'
import { cli, isolate } from './support.js'

test('search keeps mixed-case matches beyond the newest messages', t => {
  isolate(t)
  const db = openDatabase('offline')
  t.after(() => db.close())
  const message = (id, text) => ({ id, text, chat: 'c', sender: 'lee', time: '2026-01-01T00:00:00Z' })
  append(db, {
    chats: [{ id: 'c', title: 'Chat', members: ['lee'] }],
    messages: [message('upper', 'ᲐᲑᲒ'), message('mixed', 'აᲑგ'), message('lower', 'აბგ'), message('adlam', '𞤀𞤁𞤂İ')]
  })
  const ids = query => cli('search', query).messages.map(m => m.id)
  const expected = ['lower', 'mixed', 'upper']
  assert.deepEqual(ids('აბგ'), expected)
  const messages = Array.from({ length: 3000 }, (_, i) => message(`new-${i}`, 'unrelated'))
  transaction(db, () => append(db, { chats: [], messages }))
  assert.deepEqual(ids('აბგ'), expected)
  assert.deepEqual(ids('ᲐᲑᲒ'), expected)
  assert.deepEqual(ids('𞤢𞤣𞤤i'), ['adlam'])
})
