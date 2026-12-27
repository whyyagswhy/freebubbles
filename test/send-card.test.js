import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

const page = name => readFileSync(new URL(`../src/${name}.html`, import.meta.url), 'utf8')
const html = page('send-file').replace('<!--card-->', () => page('card'))

async function openCard() {
  const element = () => ({
    children: [], contains: () => false, focus() {}, setAttribute() {}, replaceWith() {},
    hasChildNodes() { return this.children.length > 0 },
    replaceChildren(...children) { this.children = children },
    get firstChild() { return this.children[0] }
  })
  const elements = Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(([, id]) => [id, element()]))
  const messages = []
  const parent = { postMessage: message => messages.push(message) }
  let receive
  const post = (data, source = parent) => receive({ source, data: { jsonrpc: '2.0', ...data } })
  const calls = name => messages.filter(m => m.params?.name === name)
  const reply = async (request, answer) => {
    post({ id: request.id, result: { content: [{ type: 'text', text: JSON.stringify(answer) }] } })
    await tick()
  }
  runInNewContext([...html.matchAll(/<script>(.*?)<\/script>/gs)].map(match => match[1]).join('\n'), {
    document: { getElementById: id => elements[id], querySelector: element, createElement: element },
    ResizeObserver: class { observe() {} },
    addEventListener: (_, handler) => { receive = handler },
    parent, crypto, btoa, setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout
  })
  post({ id: messages[0].id, result: { hostCapabilities: { updateModelContext: {} } } })
  await tick()
  return { messages, post, reply, calls, elements, status: () => elements.status.firstChild.textContent }
}

async function uploading() {
  const card = await openCard()
  const { post, reply, calls, elements } = card
  post({ method: 'ui/notifications/tool-result', params: { _meta: { 'freebubbles/card': { draft: 'draft' } } } })
  await reply(calls('file_card_status')[0], { state: 'ready', to: { name: 'Sam' }, most: 100, part_size: 1 })
  elements.pick.files = [new File(['abc'], 'note.txt')]
  await elements.pick.onchange()
  elements.actions.firstChild.onclick()
  await tick()
  const parts = () => calls('file_card_upload')
  await reply(parts()[0], { received: 1 })
  await reply(parts()[1], { received: 2 })
  assert.equal(parts()[2].params.arguments.offset, 2)
  return {
    ...card, parts, finish: () => reply(parts()[2], { received: 3 }),
    sends: () => calls('file_card_send')
  }
}

const cancelled = { method: 'ui/notifications/tool-cancelled', params: { reason: 'Stopped' } }
const teardown = { method: 'ui/resource-teardown', id: 'close', params: {} }

test('cancelling the opening tool before a result leaves the card inactive', async () => {
  const card = await openCard()
  card.post(cancelled)
  assert.equal(card.status(), 'Nothing was sent')
  assert.ok(!card.messages.some(m => m.method === 'tools/call'))
})

test('Cancel returns to the file without sending when the last part arrives', async () => {
  const card = await uploading()
  card.elements.actions.firstChild.onclick()
  await card.finish()
  assert.equal(card.sends().length, 0)
  assert.equal(card.parts()[3].params.arguments.discard, true)
  await card.reply(card.parts()[3], { received: 0 })
  assert.equal(card.elements.actions.firstChild.textContent, 'Send')
})

for (const event of [cancelled, teardown]) {
  test(`${event.method} stops an upload even when the last part arrives later`, async () => {
    const card = await uploading()
    card.post(event)
    if (event === teardown) assert.ok(card.messages.some(m => m.id === 'close' && m.result))
    else assert.equal(card.status(), 'Nothing was sent')
    if (event === cancelled) card.post(cancelled)
    assert.equal(card.parts().length, 3)
    await card.finish()
    assert.equal(card.sends().length, 0)
    assert.equal(card.parts().length, 4)
    assert.equal(card.parts()[3].params.arguments.discard, true)
    await card.reply(card.parts()[3], { received: 0 })
    assert.ok(!card.messages.some(m => m.method === 'ui/update-model-context'))
  })
}

test('only the parent can stop the upload and cancellation cannot undo a send already handed off', async () => {
  const card = await uploading()
  card.post(cancelled, {})
  card.post({ method: 'ping', id: 'ping' })
  await card.finish()
  assert.equal(card.sends().length, 1)
  card.post(cancelled)
  assert.equal(card.status(), 'Sending to Sam')
  await card.reply(card.sends()[0], { state: 'sent', request_id: 'sent' })
  card.post(cancelled)
  assert.equal(card.status(), 'Sent to Sam')
  assert.equal(card.parts().length, 3)
})

test('teardown during handoff prevents a fresh upload if the server needs more parts', async () => {
  const card = await uploading()
  await card.finish()
  card.post(teardown)
  await card.reply(card.sends()[0], { error: { code: 'upload_incomplete', message: 'Missing part' } })
  assert.equal(card.parts().length, 3)
  assert.equal(card.sends().length, 1)
})
