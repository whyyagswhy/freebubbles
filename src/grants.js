import { createHash, generateKeyPairSync, randomBytes, randomInt } from 'node:crypto'
import { errors } from 'oidc-provider'
import { check, transaction } from './data.js'

export const levels = ['read', 'ask', 'send']
export const idleLife = 90 * 24 * 3600
const forever = 2 ** 40
const waitingClients = 500
const codeLife = 600
const codeAttempts = 1000
const letters = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'

const now = () => Math.floor(Date.now() / 1000)
const sha256 = value => createHash('sha256').update(value).digest('hex')
const iso = seconds => new Date(seconds * 1000).toISOString()

export function initialize(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_keys (
      issuer TEXT PRIMARY KEY, signing TEXT NOT NULL, cookie TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_records (
      context TEXT NOT NULL, model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
      expires INTEGER NOT NULL, uid TEXT, grant_id TEXT,
      PRIMARY KEY(context, model, id)
    );
    CREATE INDEX IF NOT EXISTS oauth_grant ON oauth_records(context, grant_id);
    CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth_records(expires);
    CREATE TABLE IF NOT EXISTS connections (
      grant_id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, origin TEXT NOT NULL, app TEXT NOT NULL,
      access TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pairing (
      id INTEGER PRIMARY KEY CHECK (id=1), code TEXT NOT NULL, most TEXT NOT NULL,
      expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS remote_keys (
      name TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, access TEXT NOT NULL, created INTEGER NOT NULL
    );
    DELETE FROM connections WHERE grant_id NOT IN (SELECT id FROM oauth_records WHERE model='Grant');
  `)
}

export function providerStorage(db, origin) {
  const keys = transaction(db, () => {
    const current = db.prepare('SELECT * FROM oauth_keys WHERE issuer=?').get(origin)
    if (current) return current
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    const signing = JSON.stringify({ ...key.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: 'owner' })
    const cookie = randomBytes(32).toString('hex')
    db.prepare('INSERT INTO oauth_keys VALUES (?,?,?)').run(origin, signing, cookie)
    return { signing, cookie }
  })

  function adapter(model) {
    function find(field, value) {
      const row = db.prepare(`SELECT payload FROM oauth_records
        WHERE context=? AND model=? AND ${field}=? AND expires>?`).get(origin, model, value, now())
      return row && JSON.parse(row.payload)
    }

    function keepAlive(grant, expires) {
      db.prepare(`UPDATE oauth_records SET expires=max(expires, ?), payload=json_set(payload,'$.exp',max(expires, ?))
        WHERE context=? AND model='Grant' AND id=?`).run(expires, expires, origin, grant)
      db.prepare('UPDATE connections SET used=? WHERE grant_id=?').run(now(), grant)
    }

    return {
      async upsert(id, payload, expiresIn) {
        const expires = model === 'Client' ? now() + idleLife : payload.exp ?? now() + expiresIn
        transaction(db, () => {
          db.prepare('DELETE FROM oauth_records WHERE expires<=?').run(now())
          db.prepare(`INSERT INTO oauth_records (context,model,id,payload,expires,uid,grant_id) VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(context,model,id) DO UPDATE SET payload=excluded.payload,
            expires=excluded.expires,uid=excluded.uid,grant_id=excluded.grant_id`)
            .run(origin, model, id, JSON.stringify(payload), expires, payload.uid ?? null, payload.grantId ?? null)
          if (model === 'Grant') {
            db.prepare("UPDATE oauth_records SET expires=? WHERE context=? AND model='Client' AND id=?")
              .run(forever, origin, payload.clientId)
          }
          if (model === 'Client') {
            db.prepare(`DELETE FROM oauth_records WHERE rowid IN (SELECT rowid FROM oauth_records
              WHERE model='Client' AND expires<? ORDER BY expires DESC, rowid DESC LIMIT -1 OFFSET ?)`).run(forever, waitingClients)
          }
          if (model === 'RefreshToken') keepAlive(payload.grantId, expires)
        })
      },
      async find(id) { return find('id', id) },
      async findByUid(uid) { return find('uid', uid) },
      async consume(id) {
        const used = db.prepare(`UPDATE oauth_records SET payload=json_set(payload,'$.consumed',?)
          WHERE context=? AND model=? AND id=? AND expires>? AND json_extract(payload,'$.consumed') IS NULL`)
          .run(now(), origin, model, id, now())
        if (!used.changes) throw new errors.InvalidGrant('Already consumed or expired.')
      },
      async destroy(id) {
        db.prepare('DELETE FROM oauth_records WHERE context=? AND model=? AND id=?').run(origin, model, id)
      },
      async revokeByGrantId(grant) {
        db.prepare('DELETE FROM oauth_records WHERE context=? AND grant_id=?').run(origin, grant)
      }
    }
  }

  return { adapter, jwks: { keys: [JSON.parse(keys.signing)] }, cookies: { keys: [keys.cookie] } }
}

export function saveConnection(db, { grant, origin, app, access }) {
  db.prepare('INSERT INTO connections VALUES (?,?,?,?,?,?,?)')
    .run(grant, sha256(grant).slice(0, 8), origin, app, access, now(), now())
}

export function connectionAccess(db, grant) {
  return db.prepare('SELECT access FROM connections WHERE grant_id=?').get(grant)?.access
}

const active = `FROM connections c JOIN oauth_records g ON g.model='Grant' AND g.id=c.grant_id AND g.context=c.origin
  WHERE g.expires>?`

export function listGrants(db) {
  initialize(db)
  return db.prepare(`SELECT c.*, g.expires ${active} ORDER BY c.created DESC, c.handle`).all(now())
    .map(({ handle, app, access, origin, created, used, expires }) =>
      ({ id: handle, app, access, origin, created: iso(created), last_refresh: iso(used), unused_until: iso(expires) }))
}

export function revokeGrant(db, handle) {
  return transaction(db, () => {
    const row = db.prepare('SELECT grant_id, origin FROM connections WHERE handle=?').get(handle)
    check(row, 'unknown_grant', 'List active grants first.')
    db.prepare("DELETE FROM oauth_records WHERE context=? AND ((model='Grant' AND id=?) OR grant_id=?)")
      .run(row.origin, row.grant_id, row.grant_id)
    db.prepare('DELETE FROM connections WHERE handle=?').run(handle)
    return { revoked: handle }
  })
}

export function createPairing(db, most) {
  initialize(db)
  const code = Array.from({ length: 8 }, () => letters[randomInt(letters.length)]).join('')
  const expires = now() + codeLife
  db.prepare('INSERT OR REPLACE INTO pairing (id, code, most, expires) VALUES (1,?,?,?)').run(sha256(code), most, expires)
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expires: iso(expires) }
}

export function redeemPairing(db, input, access) {
  const code = String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  return transaction(db, () => {
    const row = db.prepare('SELECT * FROM pairing WHERE expires>? AND attempts<?').get(now(), codeAttempts)
    if (row?.code !== sha256(code)) {
      db.exec('UPDATE pairing SET attempts=attempts+1')
      return 'That code is wrong or no longer works. For a new one, run freebubbles remote pair.'
    }
    if (levels.indexOf(access) > levels.indexOf(row.most)) {
      return `This code allows "${row.most}" at most. Choose that, or have the owner run freebubbles remote pair in a terminal.`
    }
    db.exec('DELETE FROM pairing')
  })
}

export function listKeys(db) {
  initialize(db)
  return db.prepare('SELECT name, access, created FROM remote_keys ORDER BY name').all()
    .map(({ name, access, created }) => ({ name, access, created: iso(created) }))
}

export function createKey(db, name, access) {
  initialize(db)
  const key = `fb_${randomBytes(32).toString('base64url')}`
  db.prepare('INSERT OR REPLACE INTO remote_keys VALUES (?,?,?,?)').run(name, sha256(key), access, now())
  return key
}

export function removeKey(db, name) {
  initialize(db)
  return Boolean(db.prepare('DELETE FROM remote_keys WHERE name=?').run(name).changes)
}

export function keyAccess(db, key) {
  return db.prepare('SELECT access FROM remote_keys WHERE hash=?').get(sha256(key))?.access
}
