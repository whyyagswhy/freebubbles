import { createHash, randomUUID } from 'node:crypto'
import { Provider, errors } from 'oidc-provider'
import { check } from './data.js'
import { providerStorage } from './grants.js'
import { registerReview } from './review.mjs'

export const clientId = 'freebubbles'
export const chatgptId = 'https://chatgpt.com/oauth/client.json'
export const chatgptCallback = 'https://chatgpt.com/connector_platform_oauth_redirect'
const webCallbacks = [chatgptCallback, 'https://claude.ai/api/mcp/auth_callback']
export const readScope = 'messages:read'
export const writeScope = 'messages:write'
const grantLife = 30 * 24 * 3600

function registerClient(ctx) {
  const { redirect_uris, grant_types = ['authorization_code'], response_types = ['code'],
    token_endpoint_auth_method = 'client_secret_basic' } = ctx.oidc.body
  const callback = redirect_uris?.[0]
  const native = /^http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d{0,4}\/callback$/.test(callback)
  if (!Array.isArray(redirect_uris) || redirect_uris.length !== 1 || typeof callback !== 'string' ||
      !(webCallbacks.includes(callback) || (native && URL.canParse(callback)))) {
    throw new errors.InvalidRedirectUri()
  }
  if (!Array.isArray(grant_types) || !grant_types.includes('authorization_code') ||
      grant_types.some(type => !['authorization_code', 'refresh_token'].includes(type)) ||
      !Array.isArray(response_types) || response_types.length !== 1 || response_types[0] !== 'code') {
    throw new errors.InvalidClientMetadata('Use authorization code with PKCE.')
  }
  ctx.oidc.body = { redirect_uris, grant_types, response_types, token_endpoint_auth_method,
    application_type: native ? 'native' : 'web' }
  return randomUUID()
}

export function validateCallback(callback) {
  if (callback === undefined) return
  const redirect = URL.parse(callback)
  check(redirect?.protocol === 'https:' && !redirect.hash && !redirect.username && !redirect.password,
    'invalid_callback', 'Use the exact HTTPS callback from your client.')
}

export function mountOAuth(app, provider, origin, callback, write, chatgpt) {
  validateCallback(callback)
  const dynamic = callback === undefined
  const resource = origin + '/mcp'
  const supported = write ? [readScope, writeScope] : [readScope]
  const { db, mode } = provider
  const settings = dynamic ? { origin, registration: 'DCR', write } :
    { origin, client: chatgpt ? chatgptId : clientId, callback, write }
  const oidc = new Provider(origin, {
    ...providerStorage(db, settings),
    clients: chatgpt || dynamic ? [] : [{
      client_id: clientId, redirect_uris: [callback], grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], token_endpoint_auth_method: 'none'
    }],
    clientAuthMethods: dynamic ? ['none', 'client_secret_post', 'client_secret_basic'] : ['none'],
    ttl: { Interaction: 300, Grant: grantLife, RefreshToken: grantLife, Session: 3600,
      AuthorizationCode: 60, IdToken: 3600, AccessToken: 3600 },
    rotateRefreshToken: true,
    issueRefreshToken: (ctx, registered) => registered.grantTypeAllowed('refresh_token'),
    expiresWithSession: () => false,
    revokeGrantPolicy: () => true,
    pkce: { required: () => true },
    scopes: ['openid', 'offline_access', ...supported],
    responseTypes: ['code'],
    features: {
      registration: { enabled: dynamic, idFactory: registerClient, issueRegistrationAccessToken: false },
      clientIdMetadataDocument: {
        enabled: Boolean(chatgpt), ack: 'draft-03',
        allowFetch: (ctx, id) => id === chatgptId,
        allowClient: (ctx, registered) => registered.clientId === chatgptId &&
          registered.redirectUris.length === 1 && registered.redirectUris[0] === chatgptCallback &&
          registered.clientAuthMethod === 'none'
      },
      revocation: {
        enabled: true,
        allowedPolicy: (ctx, registered, token) => registered.clientId === token.clientId
      },
      devInteractions: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      resourceIndicators: {
        enabled: true,
        getResourceServerInfo(ctx, indicator) {
          if (indicator !== resource || (mode === 'live' && ctx.oidc.params.resource !== resource)) {
            throw new errors.InvalidTarget()
          }
          return { scope: supported.join(' '), audience: resource, accessTokenTTL: 3600 }
        },
        useGrantedResource: () => true
      }
    },
    interactions: { url: (ctx, interaction) => `/consent/${interaction.uid}` },
    findAccount: async (ctx, sub) => sub === 'owner' ?
      { accountId: sub, claims: async () => ({ sub }) } : undefined
  })
  oidc.proxy = true
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'],
    (req, res) => res.json({ resource, authorization_servers: [origin], scopes_supported: supported,
      bearer_methods_supported: ['header'] }))

  app.all('/consent/:uid', async (req, res) => {
    res.set({ 'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer' })
    let interaction
    try {
      interaction = await oidc.interactionDetails(req, res)
    } catch (error) {
      if (!(error instanceof errors.SessionNotFound)) throw error
      return res.status(410).send('This review expired or the browser session ended. Start a new connection in the client. Do not reuse this link.')
    }
    const { uid, params, exp } = interaction
    const client = params.client_id
    const registered = await oidc.Client.find(client)
    const scopes = String(params.scope).split(' ')
    if (req.params.uid !== uid || !registered?.redirectUris.includes(params.redirect_uri) ||
        params.resource !== resource || !scopes.includes(readScope) ||
        scopes.some(s => !supported.includes(s) && !['openid', 'offline_access'].includes(s))) {
      return res.status(403).send('Check the callback, resource and requested scopes.')
    }
    const id = createHash('sha256').update(uid).digest('hex').slice(0, 16)
    const request = { ...settings, client, callback: params.redirect_uri, scopes, mode, renewable_days: 30 }
    const details = JSON.stringify(request)
    if (req.method === 'GET') {
      try {
        return res.type('html').send(registerReview(db, request, id, exp * 1000))
      } catch (error) {
        if (error.code !== 'expired') throw error
        return res.status(410).send('Review expired. Start a new connection in the client.')
      }
    }
    if (req.method !== 'POST' || req.headers.origin !== origin) return res.sendStatus(403)
    const consumed = db.prepare('DELETE FROM consents WHERE id=? AND details=? AND allowed=1 AND expires>?')
      .run(id, details, Date.now())
    if (!consumed.changes) return res.status(403).send('Review in the owner terminal first. If the request expired, start a new connection in the client.')
    const grant = new oidc.Grant({ accountId: 'owner', clientId: client })
    grant.addOIDCScope(scopes.join(' '))
    grant.addResourceScope(resource, scopes.filter(s => supported.includes(s)).join(' '))
    const grantId = await grant.save()
    return oidc.interactionFinished(req, res, {
      login: { accountId: 'owner', remember: false }, consent: { grantId }
    }, { mergeWithLastSubmission: false })
  })
  const handler = oidc.callback()
  app.use((req, res, next) => {
    if (req.path === '/mcp') return next()
    if (req.path === '/auth') {
      if (req.method !== 'GET' || req.query.resource !== resource) return res.sendStatus(400)
      delete req.headers.cookie
    }
    return handler(req, res)
  })
  return async token => {
    const access = await oidc.AccessToken.find(token)
    if (!access?.isValid || access.jkt || access.accountId !== 'owner' || access.aud !== resource) return []
    const grant = await oidc.Grant.find(access.grantId)
    if (!grant || grant.clientId !== access.clientId || grant.accountId !== 'owner') return []
    return access.scope?.split(' ') ?? []
  }
}
