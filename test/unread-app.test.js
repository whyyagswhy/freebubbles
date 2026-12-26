import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { isolate, service } from './support.js'

const revision = '2026-07-28'
const extension = 'io.modelcontextprotocol/ui'
const mimeType = 'text/html;profile=mcp-app'
const uri = 'ui://freebubbles/inbox-v1'
const apps = { extensions: { [extension]: { mimeTypes: [mimeType] } } }
const wrongType = { extensions: { [extension]: { mimeTypes: ['text/html'] } } }
const parameters = { name: 'list_chats', arguments: { unread: true } }
const meta = { visibility: ['model'], resourceUri: uri }

test('stdio serves only the unread app resource to capable clients, retaining the full plain result', { timeout: 60000 }, async t => {
  isolate(t)
  for (const mode of ['legacy', { pin: revision }]) {
    let plain
    for (const capabilities of [mode === 'legacy' ? {} : wrongType, apps]) {
      const client = new Client({ name: 'digest-test', version: '1' }, { versionNegotiation: { mode }, capabilities })
      try {
        await client.connect(new StdioClientTransport({
          command: 'bin/freebubbles', args: ['mcp', '--mode', 'demo'], env: { ...process.env }, stderr: 'inherit'
        }))
        const { tools } = await client.listTools()
        assert.equal(tools.length, 14)
        assert.ok(Buffer.byteLength(JSON.stringify({ tools })) < 12000)
        assert.deepEqual(client.getServerCapabilities().extensions[extension], {})
        const response = await client.callTool(parameters)
        assert.equal(response.isError, false)
        assert.deepEqual(JSON.parse(response.content[0].text).chats[0].messages.map(message => message[2]), ['Bring pears?', 'Yes!'])
        plain ??= response
        assert.deepEqual(response, plain)

        const { resources } = await client.listResources()
        if (capabilities !== apps) {
          assert.ok(tools.every(tool => tool._meta === undefined))
          assert.deepEqual(resources, [])
          await assert.rejects(client.readResource({ uri }), /not found/i)
          continue
        }
        assert.deepEqual(tools.find(tool => tool.name === 'list_chats')._meta.ui, meta)
        assert.ok(tools.filter(tool => tool.name !== 'list_chats').every(tool =>
          JSON.stringify(tool._meta.ui) === JSON.stringify({ visibility: ['model'] })))
        assert.deepEqual(resources.map(resource => [resource.uri, resource.mimeType]), [[uri, mimeType]])
        const { contents: [resource] } = await client.readResource({ uri })
        assert.match(resource.text, /^<!doctype html>/)
        assert.doesNotMatch(resource.text, /Bring pears\?|Yes!/)
        assert.equal(resource.mimeType, mimeType)
        assert.equal(resource._meta.ui.permissions, undefined)
        await assert.rejects(client.readResource({ uri: 'ui://freebubbles/unknown' }), /not found/i)
      } finally {
        await client.close()
      }
    }
  }
})

test('HTTP checks Apps capabilities on each request and keeps the resource behind existing access', { timeout: 15000 }, async t => {
  const home = isolate(t)
  const { resource } = await service(t)
  const token = name => readFileSync(join(home, 'demo', `${name}.token`), 'utf8')
  let id = 0
  const rpc = (method, params, { capabilities = apps, auth = token('read'), modern = true } = {}) => fetch(resource, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(auth && { Authorization: `Bearer ${auth}` }),
      ...(modern && { 'Mcp-Method': method, ...((params.name || params.uri) && { 'Mcp-Name': params.name || params.uri }) }),
      'MCP-Protocol-Version': modern ? revision : '2025-11-25'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: {
      ...params,
      ...(modern && { _meta: { 'io.modelcontextprotocol/protocolVersion': revision,
        'io.modelcontextprotocol/clientCapabilities': capabilities } })
    } })
  })
  const send = async (...args) => (await rpc(...args)).json()
  assert.equal((await rpc('resources/read', { uri }, { auth: null })).status, 401)
  const discover = await send('server/discover', {})
  assert.deepEqual(discover.result.capabilities.extensions[extension], {})
  const capable = (await send('tools/list', {}, { auth: token('write') })).result.tools
  assert.deepEqual(capable.find(tool => tool.name === 'list_chats')._meta.ui, meta)
  assert.deepEqual(capable.find(tool => tool.name === 'send_message')._meta.ui, { visibility: ['model'] })
  const reader = (await send('tools/list', {})).result.tools
  assert.ok(reader.every(tool => tool.annotations.readOnlyHint && tool._meta.ui.visibility.join() === 'model'))
  const { result } = await send('resources/read', { uri })
  assert.equal(result.contents[0].mimeType, mimeType)
  assert.ok((await send('resources/read', { uri }, { capabilities: {} })).error)
  assert.ok((await send('resources/read', { uri }, { capabilities: wrongType })).error)
  const plain = await send('tools/list', {}, { capabilities: {} })
  assert.ok(plain.result.tools.every(tool => tool._meta === undefined))
  const withApps = await send('tools/call', parameters)
  const withoutApps = await send('tools/call', parameters, { capabilities: {} })
  assert.deepEqual(withApps.result, withoutApps.result)
  assert.equal((await send('tools/call', { name: 'mark_read', arguments: { chat: 'picnic' } }))
    .result.isError, true)
  assert.deepEqual((await send('tools/call', parameters)).result, withApps.result)
  const legacy = { modern: false }
  const initialized = await send('initialize', { protocolVersion: '2025-11-25', capabilities: apps,
    clientInfo: { name: 'legacy-http', version: '1' } }, legacy)
  assert.equal(initialized.result.capabilities.resources, undefined)
  assert.deepEqual((await send('tools/list', {}, legacy)).result.tools, plain.result.tools)
  const { content, isError } = withApps.result
  assert.deepEqual((await send('tools/call', parameters, legacy)).result, { content, isError })
})
