import { randomUUID } from 'node:crypto'
import express from 'express'
import { Provider, errors } from 'oidc-provider'
import { consentPage } from './consent.js'
import { idleLife, initialize, levels, newTokenWorks, providerStorage, redeemPairing, saveApp } from './grants.js'
import { readScope, writeScope } from './mcp.js'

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
const isLocal = uri => loopback.test(uri) && URL.canParse(uri)
const known = uri => Boolean(isLocal(uri) || webApp(uri))
const withKind = document => Array.isArray(document?.redirect_uris) && document.redirect_uris.every(isLocal) ?
  { application_type: 'native', ...document } : document
const sameKind = uris => uris.length > 0 && (uris.every(isLocal) || uris.every(webApp))

function registerClient(ctx) {
  const { redirect_uris: uris, client_name: name, grant_types = ['authorization_code'], response_types = ['code'],
    token_endpoint_auth_method = 'client_secret_basic' } = ctx.oidc.body
  if (!Array.isArray(uris) || uris.length > 10 || !uris.every(uri => typeof uri === 'string') || !sameKind(uris)) {
    throw new errors.InvalidRedirectUri()
  }
  if (!Array.isArray(grant_types) || !grant_types.includes('authorization_code') ||
      grant_types.some(type => !['authorization_code', 'refresh_token'].includes(type)) ||
      !Array.isArray(response_types) || response_types.length !== 1 || response_types[0] !== 'code') {
    throw new errors.InvalidClientMetadata('Use authorization code with PKCE.')
  }
  ctx.oidc.body = { redirect_uris: uris, grant_types, response_types, token_endpoint_auth_method,
    application_type: isLocal(uris[0]) ? 'native' : 'web',
    ...(typeof name === 'string' && name && { client_name: name.slice(0, 80) }) }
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
  const oidc = new Provider(origin, {
    ...storage,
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
        allowFetch: (ctx, id) => documents.includes(id) || chatgptDocument.test(id),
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
    if (req.params.uid !== uid || !client?.redirectUriAllowed(params.redirect_uri) || !known(params.redirect_uri) || params.resource !== resource ||
        !asked.includes(readScope) || asked.some(s => ![...scopes, 'openid', 'offline_access'].includes(s))) {
      return consentPage(res.status(403), { ended: 'The app sent a request that freebubbles does not accept. Go back and connect again.' })
    }
    const { host } = new URL(params.redirect_uri)
    const web = webApp(params.redirect_uri)
    const app = web?.name ?? client.clientName ?? 'An app'
    const name = web ? app : `${app} on this computer`
    const offered = asked.includes(writeScope) ? levels : ['read']
    const page = { app: name, host, local: !web, offered, demo: provider.mode === 'demo' }
    if (req.method === 'GET') return consentPage(res, page)
    if (req.method !== 'POST' || req.headers.origin !== origin) return res.sendStatus(403)
    const finish = result => oidc.interactionFinished(req, res, result, { mergeWithLastSubmission: false })
    const { code, access, cancel } = req.body ?? {}
    if (cancel !== undefined) return finish({ error: 'access_denied', error_description: 'The owner canceled.' })
    if (interaction.result?.consent) return finish(interaction.result)
    if (!offered.includes(access)) return res.sendStatus(400)
    const refused = await redeemPairing(db, code, access)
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
  app.use((req, res, next) => {
    if (req.path === '/mcp') return next()
    if (/^\/auth\/*$/i.test(req.path)) {
      if (req.method !== 'GET' || req.query.resource !== resource) return res.sendStatus(400)
      delete req.headers.cookie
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
