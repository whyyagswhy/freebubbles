import { randomUUID } from 'node:crypto'
import express from 'express'
import { Provider, errors } from 'oidc-provider'
import { consentPage } from './consent.js'
import { idleLife, initialize, levels, newTokenWorks, providerStorage, redeemCode, requestSignIn, samePlace, saveApp } from './grants.js'
import { readScope, writeScope } from './mcp.js'
import { printable } from './output.js'

const scopes = [readScope, writeScope]
const apps = [
  { name: 'Claude', callback: /^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/ },
  { name: 'ChatGPT', callback: /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[\w-]{1,128})$/ },
  { name: 'Capy', callback: /^https:\/\/capy\.ai\/web\/callbacks\/mcp$/ },
  { name: 'Antigravity', callback: /^https:\/\/antigravity\.google(?:\/oauth-callback|\.com\/oauth\/callback)$/ },
  { name: 'cursor.com', callback: /^https:\/\/www\.cursor\.com\/(?:agents|bot)\/mcp\/oauth\/callback$/ },
  { name: 'Grok', callback: /^https:\/\/(?:grok\.com|console\.x\.ai)\/connectors-oauth-exchange-code\/$/ }
]
const loopback = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/[\w./~-]*)?$/
const documents = [
  'https://claude.ai/oauth/mcp-oauth-client-metadata',
  'https://claude.ai/oauth/claude-code-client-metadata',
  'https://capy.ai/web/mcp/client-metadata.json',
  'https://antigravity.google/oauth/client-metadata.json',
  'https://cursor.com/oauth/mcp-client.json',
  'https://grok.com/oauth/mcp-client.json',
  'https://vscode.dev/oauth/client-metadata.json',
  'https://github.com/copilot/cli/client-metadata.json',
  'https://opencode.ai/oauth/opencode/client.json',
  'https://zed.dev/oauth/client-metadata.json',
  'https://goose-docs.ai/oauth/client-metadata.json'
]
const chatgptDocument = /^https:\/\/chatgpt\.com\/oauth\/(?:[\w-]{1,128}\/)?client\.json$/

const webApp = uri => apps.find(app => app.callback.test(uri))
const isLocal = uri => typeof uri === 'string' && loopback.test(uri) && URL.canParse(uri)
const known = uri => Boolean(isLocal(uri) || webApp(uri))
const withKind = document => Array.isArray(document?.redirect_uris) && document.redirect_uris.every(isLocal) ?
  { application_type: 'native', ...document } : document
const listed = id => documents.includes(id) || chatgptDocument.test(id)
function isPublic(uri) {
  const url = typeof uri === 'string' && uri.length <= 500 && URL.parse(uri)
  return Boolean(url) && url.protocol === 'https:' && !url.username && !url.password && !uri.includes('#') &&
    [uri, uri + '/'].includes(url.href) && /\.[a-z][a-z0-9-]*$/.test(url.hostname)
}
const usable = uri => isLocal(uri) || isPublic(uri)

function registerClient(ctx) {
  const { redirect_uris: uris, client_name: name, grant_types = ['authorization_code'], response_types = ['code'],
    token_endpoint_auth_method = 'client_secret_basic' } = ctx.oidc.body
  const redirect_uris = Array.isArray(uris) && uris.length <= 10 && uris.every(uri => typeof uri === 'string') ? uris.filter(usable) : []
  if (!redirect_uris.length) throw new errors.InvalidRedirectUri()
  if (!Array.isArray(grant_types) || !grant_types.includes('authorization_code') ||
      !Array.isArray(response_types) || !response_types.includes('code')) {
    throw new errors.InvalidClientMetadata('Use authorization code with PKCE.')
  }
  ctx.oidc.body = { redirect_uris, response_types: ['code'], token_endpoint_auth_method,
    grant_types: ['authorization_code', 'refresh_token'].filter(type => grant_types.includes(type)),
    application_type: redirect_uris.some(isLocal) ? 'native' : 'web',
    ...(typeof name === 'string' && name && { client_name: printable(name.slice(0, 80)) }) }
  return randomUUID()
}

export const challenge = (origin, invalid) =>
  `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${scopes.join(' ')}"` +
  (invalid ? ', error="invalid_token"' : '')

export function mountOAuth(app, provider, origin) {
  const { db } = provider
  const resource = origin + '/mcp'
  initialize(db)
  const storage = providerStorage(db, origin, errors)
  const lastGood = storage.adapter('Document')
  const registered = storage.adapter('Client')
  const clients = { ...registered, find: async id => listed(id) ? undefined : registered.find(id) }
  const oidc = new Provider(origin, {
    ...storage,
    adapter: model => model === 'Client' ? clients : storage.adapter(model),
    async fetch(url, options) {
      try {
        const res = await fetch(url, options)
        if (res.status !== 200) throw new Error(`http ${res.status}`)
        const document = withKind(await res.json())
        await lastGood.upsert(String(url), { document }, idleLife)
        return Response.json(document, { headers: { 'cache-control': res.headers.get('cache-control') ?? '' } })
      } catch (error) {
        const saved = await lastGood.find(String(url))
        if (!saved) throw error
        return Response.json(saved.document)
      }
    },
    clientAuthMethods: ['none', 'client_secret_post', 'client_secret_basic'],
    ttl: { Interaction: 600, Grant: idleLife, RefreshToken: idleLife, Session: 3600,
      AuthorizationCode: 60, IdToken: 3600, AccessToken: 3600 },
    rotateRefreshToken: true,
    issueRefreshToken: (ctx, client) => client.grantTypeAllowed('refresh_token'),
    expiresWithSession: () => false,
    revokeGrantPolicy: () => true,
    loadExistingGrant: ctx => ctx.oidc.result?.consent && ctx.oidc.provider.Grant.find(ctx.oidc.result.consent.grantId),
    pkce: { required: () => true },
    scopes: ['openid', 'offline_access', ...scopes],
    responseTypes: ['code'],
    features: {
      registration: { enabled: true, idFactory: registerClient, issueRegistrationAccessToken: false },
      clientIdMetadataDocument: {
        enabled: true, ack: 'draft-03',
        allowFetch: (ctx, id) => listed(id),
        allowClient: (ctx, client) => client.redirectUris.some(known) && client.clientAuthMethod === 'none'
      },
      revocation: {
        enabled: true,
        allowedPolicy: (ctx, client, token) => client.clientId === token.clientId
      },
      devInteractions: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      resourceIndicators: {
        enabled: true,
        getResourceServerInfo(ctx, indicator) {
          if (indicator !== resource || ctx.oidc.params.resource !== resource) throw new errors.InvalidTarget()
          return { scope: scopes.join(' '), audience: resource, accessTokenTTL: 3600 }
        },
        useGrantedResource: () => true
      }
    },
    renderError(ctx) {
      ctx.respond = false
      consentPage(ctx.res.status(ctx.status), { ended: 'The app sent a request that freebubbles does not accept. Remove the connector in the app, add it again and connect.' })
    },
    interactions: { url: (ctx, interaction) => `/consent/${interaction.uid}` },
    findAccount: async (ctx, sub) => sub === 'owner' ?
      { accountId: sub, claims: async () => ({ sub }) } : undefined
  })
  oidc.proxy = true
  oidc.on('authorization.error', ({ oidc: { params }, query }, error) => {
    if (!known(params?.redirect_uri ?? query.redirect_uri)) error.allow_redirect = false
  })
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'],
    (req, res) => res.json({ resource, authorization_servers: [origin], scopes_supported: scopes,
      bearer_methods_supported: ['header'], resource_name: 'freebubbles' }))

  app.all('/consent/:uid', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    let interaction
    try {
      interaction = await oidc.interactionDetails(req, res)
    } catch (error) {
      if (!(error instanceof errors.SessionNotFound)) throw error
      return consentPage(res.status(410), { ended: 'This page expired. Go back to the app and connect again.' })
    }
    const { uid, params } = interaction
    const client = await oidc.Client.find(params.client_id)
    const asked = String(params.scope).split(' ')
    if (req.params.uid !== uid || !client?.redirectUriAllowed(params.redirect_uri) || !usable(params.redirect_uri) || params.resource !== resource ||
        !asked.includes(readScope) || asked.some(s => ![...scopes, 'openid', 'offline_access'].includes(s))) {
      return consentPage(res.status(403), { ended: 'The app sent a request that freebubbles does not accept. Go back and connect again.' })
    }
    const { host } = new URL(params.redirect_uri)
    const local = isLocal(params.redirect_uri)
    const app = webApp(params.redirect_uri)?.name ?? (local ? client.clientName ?? 'An app' : host)
    const name = local ? `${app} on this computer` : app
    const offered = asked.includes(writeScope) ? levels : ['read']
    const signIn = { origin, client: client.clientId, callback: params.redirect_uri, name: client.clientName }
    const unknown = !known(params.redirect_uri)
    const page = { app: name, host, local, offered, demo: provider.mode === 'demo',
      ...(unknown && { unknown: { ...signIn, id: await requestSignIn(db, signIn) } }) }
    if (req.method === 'GET') return consentPage(res, page)
    if (req.method !== 'POST' || req.headers.origin !== origin) return res.sendStatus(403)
    const finish = result => oidc.interactionFinished(req, res, result, { mergeWithLastSubmission: false })
    const { code, access, cancel } = req.body ?? {}
    if (cancel !== undefined && unknown) return consentPage(res, { ended: 'You canceled. The app has no access. You can close this page.' })
    if (cancel !== undefined) return finish({ error: 'access_denied', error_description: 'The owner canceled.' })
    if (interaction.result?.consent) return finish(interaction.result)
    if (!offered.includes(access)) return res.sendStatus(400)
    const refused = await redeemCode(db, code, access, signIn, !unknown)
    if (refused) return consentPage(res.status(403), { ...page, access, refused })
    const grant = new oidc.Grant({ accountId: 'owner', clientId: client.clientId })
    const allowed = access === 'read' ? asked.filter(s => s !== writeScope) : asked
    grant.addOIDCScope(allowed.join(' '))
    grant.addResourceScope(resource, allowed.filter(s => scopes.includes(s)).join(' '))
    if (allowed.length < asked.length) {
      grant.rejectOIDCScope(writeScope)
      grant.rejectResourceScope(resource, writeScope)
    }
    const grantId = await grant.save()
    await saveApp(db, { grant: grantId, origin, app, access })
    return finish({ login: { accountId: 'owner', remember: false }, consent: { grantId } })
  })
  const handler = oidc.callback()
  async function mustApprove({ client_id: client, redirect_uri: callback }) {
    if (!isPublic(client) || new URL(client).pathname === '/' || listed(client) || !usable(callback)) return
    const found = await registered.find(client)
    if (found?.redirect_uris.some(uri => samePlace(uri, callback))) return
    return { client, callback, id: await requestSignIn(db, { origin, client, callback, name: new URL(client).host, unlisted: true }) }
  }
  app.use(async (req, res, next) => {
    if (req.path === '/mcp') return next()
    if (/^\/auth\/*$/i.test(req.path)) {
      if (req.method !== 'GET' || req.query.resource !== resource) return res.sendStatus(400)
      delete req.headers.cookie
      const approve = await mustApprove(req.query)
      if (approve) return consentPage(res.status(403), { approve, demo: provider.mode === 'demo' })
      if (req.query.scope === undefined) req.url += `&scope=${encodeURIComponent(scopes.join(' '))}`
    }
    return handler(req, res)
  })
  return async token => {
    const access = await oidc.AccessToken.find(token)
    if (!access?.isValid || access.jkt || access.accountId !== 'owner' || access.aud !== resource) return
    const grant = await oidc.Grant.find(access.grantId)
    if (!grant || grant.clientId !== access.clientId || grant.accountId !== 'owner') return
    const granted = access.scope?.split(' ') ?? []
    if (!granted.includes(readScope)) return
    newTokenWorks(db, access.grantId, access.iat)
    return { grant: access.grantId, readOnly: !granted.includes(writeScope) }
  }
}
