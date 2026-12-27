import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

test('Save file hands the app the displayed filename as one URI path segment', async () => {
  const name = 'Cafe\u0301 📄? %23 #1.pdf'
  const bytes = Buffer.from('example')
  const file = { name, type: 'application/pdf', size: bytes.length, part_size: 1024 }
  const part = { offset: 0, size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }
  const result = (value, card) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], _meta: { 'freebubbles/card': card } })
  const ready = Promise.withResolvers()
  const elements = {}
  const document = {
    querySelector() {}, createElement: () => ({}),
    getElementById: id => elements[id] ??= {
      contains: () => false, hasChildNodes() { return Boolean(this.firstChild) }, querySelector() {}, removeAttribute() {},
      replaceChildren(first) {
        this.firstChild = first
        if (first?.textContent === 'Save file') ready.resolve(first)
      }
    }
  }
  let receive, download
  const send = data => receive({ source: parent, data: { jsonrpc: '2.0', ...data } })
  const parent = {
    postMessage({ id, method, params }) {
      if (method === 'ui/initialize') send({ id, result: { hostCapabilities: { downloadFile: {} } } })
      if (method === 'ui/notifications/initialized') send({ method: 'ui/notifications/tool-result', params: result({}, { draft: 'example' }) })
      if (method === 'tools/call') send({ id, result: params.name === 'file_card_show' ? result(file) : result(part, { data: bytes.toString('base64') }) })
      if (method === 'ui/download-file') {
        download = params.contents[0].resource
        send({ id, result: {} })
      }
    }
  }
  const script = page => readFileSync(`src/${page}.html`, 'utf8').match(/<script>(.*?)<\/script>/s)[1]
  runInNewContext(`${script('card')}\n${script('show-file')}`, {
    document, parent, addEventListener: (_, listener) => { receive = listener }, ResizeObserver: class { observe() {} },
    crypto, atob, btoa, setTimeout, clearTimeout
  })
  const button = await ready.promise
  assert.equal(elements.filename.textContent, name)
  await button.onclick()
  const uri = new URL(download.uri)
  assert.deepEqual([uri.protocol, uri.host, uri.search, uri.hash], ['file:', '', '', ''])
  assert.equal(decodeURIComponent(uri.pathname), `/${name}`)
  assert.equal(download.blob, bytes.toString('base64'))
})
