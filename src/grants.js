import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { errors } from 'oidc-provider'
import { check, transaction } from './data.js'

const now = () => Math.floor(Date.now() / 1000)

function initialize(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_keys (
      issuer TEXT PRIMARY KEY, signing TEXT NOT NULL, cookie TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_records (
      context TEXT NOT NULL, model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
      expires INTEGER NOT NULL, uid TEXT, grant_id TEXT, handle TEXT UNIQUE,
      PRIMARY KEY(context, model, id)
    );
    CREATE INDEX IF NOT EXISTS oauth_grant ON oauth_records(context, grant_id);
    CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth_records(expires);
  `)
}

export function providerStorage(db, settings) {
  initialize(db)
  const context = JSON.stringify(settings)
  const issuer = settings.origin
  const keys = transaction(db, () => {
    const current = db.prepare('SELECT * FROM oauth_keys WHERE issuer=?').get(issuer)
    if (current) return current
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    const signing = JSON.stringify({ ...key.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: 'owner' })
    const cookie = randomBytes(32).toString('hex')
    db.prepare('INSERT INTO oauth_keys VALUES (?,?,?)').run(issuer, signing, cookie)
    return { signing, cookie }
  })

  function adapter(model) {
    function find(field, value) {
      const row = db.prepare(`SELECT payload FROM oauth_records
        WHERE context=? AND model=? AND ${field}=? AND expires>?`).get(context, model, value, now())
      return row && JSON.parse(row.payload)
    }
    return {
      async upsert(id, payload, expiresIn) {
        const handle = model === 'Grant' ?
          createHash('sha256').update(context).update(id).digest('hex').slice(0, 16) : null
        const expires = model === 'Client' ? now() + 3600 : payload.exp ?? now() + expiresIn
        db.prepare('DELETE FROM oauth_records WHERE expires<=?').run(now())
        if (model === 'Grant' && settings.registration === 'DCR') {
          db.prepare(`UPDATE oauth_records SET expires=max(expires, ?)
            WHERE context=? AND model='Client' AND id=?`).run(expires, context, payload.clientId)
        }
        db.prepare(`INSERT INTO oauth_records VALUES (?,?,?,?,?,?,?,?)
          ON CONFLICT(context,model,id) DO UPDATE SET payload=excluded.payload,
          expires=excluded.expires,uid=excluded.uid,grant_id=excluded.grant_id`)
          .run(context, model, id, JSON.stringify(payload), expires, payload.uid ?? null,
            payload.grantId ?? null, handle)
      },
      async find(id) { return find('id', id) },
      async findByUid(uid) { return find('uid', uid) },
      async consume(id) {
        const used = db.prepare(`UPDATE oauth_records SET payload=json_set(payload,'$.consumed',?)
          WHERE context=? AND model=? AND id=? AND expires>? AND json_extract(payload,'$.consumed') IS NULL`)
          .run(now(), context, model, id, now())
        if (!used.changes) throw new errors.InvalidGrant('Already consumed or expired.')
      },
      async destroy(id) {
        db.prepare('DELETE FROM oauth_records WHERE context=? AND model=? AND id=?').run(context, model, id)
      },
      async revokeByGrantId(grant) {
        db.prepare('DELETE FROM oauth_records WHERE context=? AND grant_id=?').run(context, grant)
      }
    }
  }

  return { adapter, jwks: { keys: [JSON.parse(keys.signing)] }, cookies: { keys: [keys.cookie] } }
}

export function listGrants(db) {
  initialize(db)
  return db.prepare(`SELECT g.handle,g.context,g.payload,g.expires,
    json_extract(c.payload,'$.redirect_uris[0]') AS callback FROM oauth_records g
    LEFT JOIN oauth_records c ON c.context=g.context AND c.model='Client' AND c.id=json_extract(g.payload,'$.clientId')
    WHERE g.model='Grant' AND g.expires>? ORDER BY g.expires DESC,g.handle`).all(now()).map(row => {
    const { origin, callback } = JSON.parse(row.context)
    const grant = JSON.parse(row.payload)
    return { id: row.handle, origin, client: grant.clientId, callback: row.callback ?? callback, scopes: grant.openid.scope.split(' '),
      expires: new Date(row.expires * 1000).toISOString() }
  })
}

export function revokeGrant(db, handle) {
  return transaction(db, () => {
    const row = db.prepare("SELECT id,context FROM oauth_records WHERE model='Grant' AND handle=?").get(handle)
    check(row, 'unknown_grant', 'List active grants first.')
    db.prepare("DELETE FROM oauth_records WHERE context=? AND ((model='Grant' AND id=?) OR grant_id=?)")
      .run(row.context, row.id, row.id)
    return { revoked: handle }
  })
}
