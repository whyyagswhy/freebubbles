import { setTimeout as sleep } from 'node:timers/promises'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import pkg from '../package.json' with { type: 'json' }
import { loadFile, sendLimit } from './attachments.js'
import { check, Problem } from './data.js'
import { cardType, uiExtension } from './mcp.js'
import { httpsOrigin } from './tunnel.js'

const answerWithin = 45000
const reconnectFor = 90000
const sendingFor = 120000

const updateFirst = 'The freebubbles at that address does not take files from another machine yet. The owner updates it there with: freebubbles update'
const readOnly = 'This key may read, not send. Only the owner can make one that may send: freebubbles remote key NAME --access ask'
const instead = { unknown_tool: updateFirst, insufficient_scope: readOnly, access_denied: readOnly, card_expired: 'This transfer is over. Run the command again.' }
const uncertain = 'freebubbles did not confirm it, so it may have gone out. Check get_request over MCP with this request_id, or ask the owner to look in Messages. Do not send it again while uncertain.'

// Plain HTTP would show the key and the file to the network, so it is only for a server on this computer.
function endpoint(address) {
  const url = URL.parse(address)
  return new URL('/mcp', url?.protocol === 'http:' && url.hostname === '127.0.0.1' ? url.origin : httpsOrigin(address))
}

// A Problem is an answer. Any other error means that no answer came, and the same call can be made again.
async function answered(request) {
  try {
    return await request()
  } catch (error) {
    if (error instanceof Problem) throw error
    const { status } = error
    check(status !== 401, 'key_refused', 'freebubbles does not accept this key. The owner sees the keys with freebubbles remote status, on the machine that runs freebubbles.')
    check(!(status >= 300 && status < 500) || [408, 429].includes(status), 'not_freebubbles', `That address does not answer like freebubbles (HTTP ${status}). Use the one from freebubbles remote status.`)
    throw new Error('No answer.')
  }
}

async function insist(request, onLost = () => {}) {
  for (let pause = 1000, until; ; pause = Math.min(pause * 2, 15000)) {
    try {
      return await answered(request)
    } catch (error) {
      if (error instanceof Problem) throw error
      onLost()
      until ??= Date.now() + reconnectFor
      if (Date.now() + pause > until) throw error
      await sleep(pause)
    }
  }
}

async function once(request) {
  try {
    return await answered(request)
  } catch (error) {
    check(error instanceof Problem, 'unreachable', 'freebubbles does not answer at that address. Nothing was sent. Check the address, and that its machine is on.')
    throw error
  }
}

function toolCaller(client) {
  return async (name, args, timeout = answerWithin) => {
    const { content, _meta } = await client.callTool({ name, arguments: args }, { timeout })
    const { error, ...answer } = JSON.parse(content[0].text)
    if (!error) return { ...answer, draft: _meta?.['freebubbles/card']?.draft }
    const { code, message, ...details } = error
    throw new Problem(code, instead[code] ?? message, details)
  }
}

async function upload(tool, { bytes, ...fields }, part) {
  for (let offset = 0; offset < bytes.length;) {
    const data = bytes.subarray(offset, offset + part).toString('base64')
    const { received } = await insist(() => tool('file_card_upload', { ...fields, size: bytes.length, offset, data })).catch(error => {
      check(error instanceof Problem, 'upload_interrupted', 'The connection was lost during the upload. Nothing was sent. Run the command again.')
      throw error
    })
    offset = received
  }
}

// The same transfer never sends twice, so a lost answer is asked for again. A refusal after one says nothing about what the first call did.
async function deliver(tool, fields, draft, request_id) {
  let unsure = false
  const doubt = () => { unsure = true }
  try {
    for (const until = Date.now() + sendingFor; Date.now() < until; await sleep(1000)) {
      const answer = await insist(() => tool('file_card_send', fields), doubt)
      if (answer.state !== 'sending') return answer
      doubt()
    }
  } catch (error) {
    if (!unsure || error.details?.request_id) throw error
    const { state } = await answered(() => tool('file_card_status', { draft })).catch(() => ({}))
    check(state !== 'ready' || error instanceof Problem, 'not_sent', 'The connection was lost before freebubbles could send it. Nothing was sent. Run the command again.')
    if (state === 'ready') throw error
  }
  throw new Problem('unconfirmed', uncertain, { request_id })
}

function result({ state, earlier, retry, draft, next, ...view }, to) {
  check(state !== 'failed', 'not_sent', 'It did not go out. Run the command again if it still matters.', { request_id: view.request_id })
  if (earlier) return { state: earlier, to, repeated: true, next: 'You already asked to send this same file and text to them, so nothing new was sent. state is what became of that.' }
  const where = state === 'needs_approval' && ' That is on the machine that runs freebubbles, and get_request is there over MCP.'
  return { state, to, ...view, next: where ? next + where : next }
}

// Does what the file card does, with a file of this machine. freebubbles applies the access of the key and asks its owner as usual.
export async function sendRemote(address, key, { to, text, files, request_id, ...options }) {
  const url = endpoint(address)
  check(files?.length === 1, 'usage', '--remote sends one file. Give --file PATH once.')
  check(!request_id, 'usage', 'With --remote, freebubbles gives the request_id. Leave --request-id out.')
  check(/^[\x21-\x7e]+$/.test(key ?? ''), 'no_key', 'Put the key of the remote connection in the environment variable FREEBUBBLES_KEY, not in the command. The owner makes one with: freebubbles remote key')
  const file = loadFile(files[0], sendLimit)
  check(file.bytes.length, 'invalid_file', 'This file is empty.')
  const client = new Client({ name: 'freebubbles-cli', version: pkg.version },
    { versionNegotiation: { mode: { pin: '2026-07-28' } }, capabilities: { extensions: { [uiExtension]: { mimeTypes: [cardType] } } } })
  const tool = toolCaller(client)
  let discard = async () => {}
  try {
    await once(() => client.connect(new StreamableHTTPClientTransport(url, { requestInit: { redirect: 'error', headers: { Authorization: `Bearer ${key}` } } })))
    const opened = await once(() => tool('attach_file', { to, text, ...options }))
    const { draft } = opened
    const { people, part_size } = await once(() => tool('file_card_status', { draft }))
    const { digest, name, bytes } = file
    discard = () => tool('file_card_upload', { draft, digest, name, size: bytes.length, offset: 0, discard: true }, 5000).catch(() => {})
    for (let again = false; ; again = true) {
      await upload(tool, { draft, ...file }, part_size)
      try {
        const answer = await deliver(tool, { draft, digest, people, text }, draft, opened.request_id)
        if (answer.state !== 'repeated') discard = async () => {}
        return result(answer, opened.to)
      } catch (error) {
        if (error.code !== 'upload_incomplete' || again) throw error
      }
    }
  } finally {
    await discard()
    await client.close()
  }
}
