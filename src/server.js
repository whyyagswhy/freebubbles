import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import express from 'express'
import { createMcpHandler, isLegacyRequest, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server'
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from '@modelcontextprotocol/node'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import pkg from '../package.json' with { type: 'json' }
import { readAccess } from './access.js'
import { check, directory } from './data.js'
import { findAccess, keySecret, markUsed } from './grants.js'
import { cardType, createServer, loadSkill, Session, uiExtension } from './mcp.js'
import { challenge, mountOAuth } from './oauth.js'
import { listenPort } from './tunnel.js'

const bodyLimit = 128 * 1024
const newest = '2026-07-28'
const versions = [newest, ...SUPPORTED_PROTOCOL_VERSIONS]

const tokenPath = (mode, write) => join(directory(mode), write ? 'write.token' : 'read.token')

function ensureToken(mode, write) {
  const path = tokenPath(mode, write)
  try {
    writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
  }
  return readToken(path)
}

function readToken(path) {
  try {
    const info = lstatSync(path)
    check(info.isFile() && info.uid === process.getuid() && !(info.mode & 0o077) && info.size === 64,
      'unsafe_token', 'Use a private token file. Stop the server and rotate tokens.')
    const token = readFileSync(path, 'utf8')
    check(/^[0-9a-f]{64}$/.test(token), 'unsafe_token', 'Stop the server and rotate tokens.')
    return token
  } catch (err) {
    check(err.code !== 'ENOENT', 'no_token', 'Start serve for this mode and data directory first. Match --allow-write for a write probe.')
    throw err
  }
}

function tokenAccess(mode, write) {
  const digest = value => createHash('sha256').update(value).digest()
  const reader = digest(ensureToken(mode, false))
  const writer = write && digest(ensureToken(mode, true))
  return token => {
    const actual = digest(token)
    if (timingSafeEqual(reader, actual)) return 'read'
    if (writer && timingSafeEqual(writer, actual)) return 'ask'
  }
}

function rateLimit(limit) {
  let reset = 0
  let total
  let callers
  return (req, res, next) => {
    const now = performance.now()
    if (now >= reset) {
      reset = now + 60000
      total = 0
      callers = new Map()
    }
    const mine = (callers.get(req.caller) ?? 0) + 1
    callers.set(req.caller, mine)
    if (mine <= limit && ++total <= limit * 20) return next()
    res.set('Retry-After', String(Math.ceil((reset - now) / 1000))).sendStatus(429)
  }
}

// Whether the app shows cards. Newer clients say it in each request. Older ones say it once, so the session ID, which has no other
// meaning here and gives no access, carries it to their later requests.
const cardSession = 'cards-'
const showsCards = capabilities => Boolean(capabilities?.extensions?.[uiExtension]?.mimeTypes?.includes?.(cardType))

function cardsFor(req, res) {
  if (!req.auth.connection) return false
  const { method, params } = req.body ?? {}
  if (method !== 'initialize') return showsCards(params?._meta?.['io.modelcontextprotocol/clientCapabilities']) || Boolean(req.headers['mcp-session-id']?.startsWith(cardSession))
  const cards = showsCards(params?.capabilities)
  if (cards) res.set('Mcp-Session-Id', cardSession + randomUUID())
  return cards
}

function transport(factory) {
  const modern = toNodeHandler(createMcpHandler(async ({ authInfo }) => factory({ authInfo, skill: await loadSkill() }), { maxRequestBodySize: bodyLimit, legacy: 'reject', responseMode: 'json', logger: {} }))
  return [express.json({ limit: bodyLimit }), async (req, res) => {
    if (req.method !== 'POST') return res.set('Allow', 'POST').status(405).json({ error: 'post_required' })
    if (!req.is('application/json')) return res.status(415).json({ error: 'json_required' })
    const asked = req.headers['mcp-protocol-version']
    if (asked && !versions.includes(asked) && [undefined, asked].includes(req.body?.params?._meta?.['io.modelcontextprotocol/protocolVersion'])) {
      return res.status(400).json({ jsonrpc: '2.0', id: req.body?.id ?? null,
        error: { code: -32022, message: 'Unsupported protocol version', data: { supported: versions, requested: asked } } })
    }
    if (req.body?.method === 'subscriptions/listen') {
      return res.status(404).json({ jsonrpc: '2.0', id: req.body.id ?? null, error: { code: -32601, message: 'Subscriptions unavailable.' } })
    }
    req.auth = { ...req.auth, cards: cardsFor(req, res) }
    if (!await isLegacyRequest(await toWebRequest(req, req.body), req.body)) {
      return modern(req, res, req.body)
    }
    const server = factory({ authInfo: req.auth })
    const legacy = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => server.close())
    await server.connect(legacy)
    await legacy.handleRequest(req, res, req.body)
  }]
}

function presented(req) {
  const auth = req.headersDistinct.authorization ?? []
  const api = req.headersDistinct['x-api-key'] ?? []
  if (auth.length + api.length !== 1) return
  return api.length ? { key: api[0] } : { bearer: /^Bearer (\S+)$/i.exec(auth[0])?.[1] }
}

function callerOf(req, via) {
  const address = (via === 'cloudflare' ? req.headers['cf-connecting-ip'] : req.headers['x-forwarded-for']?.split(',').at(-1))?.trim()
  return address?.includes(':') ? address.split(':').slice(0, 4).join(':') : address
}

function base(origin, via) {
  const app = express()
  app.disable('x-powered-by')
  const { host, protocol } = new URL(origin)
  app.use((req, res, next) => {
    if (req.headersDistinct.host?.length !== 1 || req.headers.host !== host ||
        (req.headers.origin !== undefined && req.headers.origin !== origin)) return res.sendStatus(403)
    req.caller = callerOf(req, via)
    for (const name of Object.keys(req.headers)) {
      if (name === 'forwarded' || name.startsWith('x-forwarded-')) delete req.headers[name]
    }
    req.headers['x-forwarded-proto'] = protocol.slice(0, -1)
    res.set('Cache-Control', 'no-store, no-transform')
    next()
  })
  return app
}

function serveMcp(app, provider, authorize, { maxWait, denied, limit = (req, res, next) => next() }) {
  const session = new Session(provider)
  app.all('/mcp', async (req, res, next) => {
    req.auth = await authorize(presented(req) ?? {})
    if (!req.auth) return denied(req, res)
    delete req.headers['x-api-key']
    limit(req, res, next)
  }, transport(({ authInfo, skill }) => createServer(session, { ...authInfo, maxWait, skill })))
  app.use((err, req, res, next) => {
    if (!res.headersSent) res.status(err.status ?? 500).json({ error: 'request_failed' })
    else res.end()
  })
  return app
}

export function localApplication(provider, origin, write) {
  const access = tokenAccess(provider.storage, write)
  return serveMcp(base(origin), provider, ({ bearer }) => {
    const level = bearer && access(bearer)
    return level && { access: () => level === 'read' || readAccess(provider.storage) === 'read' ? 'read' : 'ask' }
  }, { denied: (req, res) => res.set('WWW-Authenticate', 'Bearer realm="freebubbles"').sendStatus(401) })
}

export function remoteApplication(provider, { origin, via }) {
  const app = base(origin, via)
  const signIn = rateLimit(120)
  const register = rateLimit(20)
  const refused = rateLimit(120)
  const calls = rateLimit(300)
  app.use((req, res, next) => req.path === '/mcp' ? next() : signIn(req, res, next))
  app.use('/reg', register)
  const oauth = mountOAuth(app, provider, origin)
  const { db } = provider
  return serveMcp(app, provider, async ({ key, bearer }) => {
    const byKey = findAccess(db, keySecret(key ?? bearer ?? ''))
    const token = !byKey && bearer && await oauth(bearer)
    const secret = token ? token.grant : keySecret(key ?? bearer ?? '')
    const found = findAccess(db, secret)
    if (!found) return
    markUsed(db, found)
    return {
      connection: secret,
      access: () => token?.readOnly ? 'read' : findAccess(db, secret)?.access ?? 'read',
      guard() {
        const now = findAccess(db, secret)
        check(now, 'access_ended', 'The owner ended this connection.')
        check(!now.paused, 'paused', `This connection is paused. The owner turns it on again with: freebubbles remote resume ${now.name}`)
      },
      ...(token && { origin })
    }
  }, {
    maxWait: 45, limit: calls,
    denied: (req, res) => refused(req, res, () =>
      res.set('WWW-Authenticate', challenge(origin, Boolean(req.headers.authorization))).status(401).json({ error: 'authorization_required' }))
  })
}

export async function listen(app, port) {
  const listener = app.listen(port, '127.0.0.1')
  listener.keepAliveTimeout = 120000
  await new Promise((resolve, reject) => listener.once('listening', resolve).once('error', reject))
  return () => {
    listener.close()
    listener.closeAllConnections()
  }
}

async function probe(url, token, modern) {
  const client = new Client({ name: 'freebubbles-probe', version: pkg.version }, {
    versionNegotiation: { mode: modern ? { pin: newest } : 'legacy' }
  })
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  })
  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    const status = await client.callTool({ name: 'get_status', arguments: {} })
    check(!status.isError, 'probe_failed', 'The server did not return its status.')
    return { url, protocol: transport.protocolVersion, tools: tools.map(t => t.name), status: JSON.parse(status.content[0].text) }
  } catch (error) {
    check(error.status !== 401, 'probe_unauthorized',
      'Check the mode, data directory, token and --allow-write setting against the local server.')
    check(error.cause?.code !== 'ECONNREFUSED', 'probe_unreachable', 'Start serve on the same loopback port first.')
    throw error
  } finally {
    await client.close()
  }
}

export async function runNetwork(command, provider, options, print, connect) {
  const port = listenPort(options.port ?? 7331)
  const write = options['allow-write'] ?? false
  check(!write || provider.writable, 'read_only', 'Use live or demo mode for sending.')
  const local = `http://127.0.0.1:${port}`
  const url = local + '/mcp'
  if (command === 'probe') {
    return print(await probe(url, readToken(tokenPath(provider.storage, write)), options.modern))
  }
  if (command === 'client-config') {
    if (options.output) {
      const headers = { Authorization: `Bearer ${ensureToken(provider.storage, write)}` }
      try {
        writeFileSync(options.output, JSON.stringify({ mcpServers: { freebubbles: { type: 'http', url, headers } } }, null, 2),
          { mode: 0o600, flag: 'wx' })
      } catch (err) {
        check(err.code !== 'EEXIST', 'file_exists', 'Refusing to overwrite an existing file. Choose a new --output path.')
        throw err
      }
    }
    return print({ url, auth: 'local bearer', write, ...(options.output && { saved: true }) })
  }
  await connect()
  const close = await listen(localApplication(provider, local, write), port)
  print({ listening: local, url, auth: 'local bearer', write })
  if (provider.engine) {
    const error = await provider.engine.closed.promise
    close()
    throw error
  }
}
