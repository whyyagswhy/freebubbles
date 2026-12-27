import { createHash, generateKeyPairSync, randomBytes, randomInt } from 'node:crypto'
import { check, retryBusy, transaction } from './data.js'
import { clockIsRight } from './tunnel.js'

export const levels = ['read', 'ask', 'send']
export const idleLife = 90 * 24 * 3600
const forever = 2 ** 40
const waitingClients = 500
const retryTime = 60
const codeLife = 600
const codeAttempts = 1000
const letters = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'

const now = () => Math.floor(Date.now() / 1000)
const sha256 = value => createHash('sha256').update(value).digest('hex')
const iso = seconds => new Date(seconds * 1000).toISOString()
const write = (db, change) => retryBusy(db, () => transaction(db, change))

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
    CREATE TABLE IF NOT EXISTS pairing (
      id INTEGER PRIMARY KEY CHECK (id=1), code TEXT NOT NULL, most TEXT NOT NULL,
      expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sign_ins (
      id TEXT PRIMARY KEY, origin TEXT NOT NULL, client TEXT NOT NULL, callback TEXT NOT NULL, name TEXT,
      unlisted INTEGER NOT NULL, expires INTEGER NOT NULL, code TEXT, attempts INTEGER NOT NULL DEFAULT 0, UNIQUE(origin, client, callback)
    );
    CREATE TABLE IF NOT EXISTS remote_access (
      name TEXT PRIMARY KEY COLLATE NOCASE, type TEXT NOT NULL, secret TEXT UNIQUE NOT NULL, origin TEXT,
      access TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, expires INTEGER, used INTEGER
    );
  `)
}

export function providerStorage(db, origin, { InvalidGrant }) {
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

    async function checkClock(id) {
      const row = db.prepare(`SELECT expires, json_extract(payload,'$.iat') issued FROM oauth_records
        WHERE context=? AND model=? AND id=? AND json_extract(payload,'$.consumed') IS NULL`).get(origin, model, id)
      const odd = row && (row.expires <= now() || row.issued > now() + 3600)
      if (odd && !await clockIsRight()) throw new Error('The clock of this machine is wrong, or could not be checked.')
    }

    const mark = (field, id) => db.prepare(`UPDATE oauth_records SET payload=json_set(payload,'$.${field}',coalesce(json_extract(payload,'$.${field}'),?))
      WHERE context=? AND model=? AND id=? AND expires>? AND json_extract(payload,'$.consumed') IS NULL`)
      .run(now(), origin, model, id, now()).changes

    return {
      upsert: (id, payload, expiresIn) => write(db, () => {
        const expires = model === 'Client' ? now() + idleLife : payload.exp ?? now() + expiresIn
        db.prepare(`DELETE FROM oauth_records WHERE expires<=? AND model<>'Grant'
          AND (model<>'RefreshToken' OR json_extract(payload,'$.consumed') IS NOT NULL)`).run(now())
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
        if (model === 'RefreshToken') {
          db.prepare(`UPDATE oauth_records SET expires=max(expires, ?), payload=json_set(payload,'$.exp',max(expires, ?))
            WHERE context=? AND model='Grant' AND id=?`).run(expires, expires, origin, payload.grantId)
        }
      }),
      find: async id => {
        if (model === 'RefreshToken') await checkClock(id)
        return find('id', id)
      },
      findByUid: async uid => find('uid', uid),
      consume: id => write(db, () => {
        const used = mark(model === 'RefreshToken' ? 'used' : 'consumed', id)
        if (!used) throw new InvalidGrant('Already used or expired.')
        if (model !== 'RefreshToken') return
        const { grantId, iat } = find('id', id)
        retire(db, grantId, settled(iat), id)
      }),
      destroy: id => write(db, () => {
        db.prepare('DELETE FROM oauth_records WHERE context=? AND model=? AND id=?').run(origin, model, id)
      }),
      revokeByGrantId: grant => write(db, () => {
        db.prepare('DELETE FROM oauth_records WHERE context=? AND grant_id=?').run(origin, grant)
      })
    }
  }

  return { adapter, jwks: { keys: [JSON.parse(keys.signing)] }, cookies: { keys: [keys.cookie] } }
}

const replaced = `FROM oauth_records WHERE model='RefreshToken' AND grant_id=? AND id<>?
  AND json_extract(payload,'$.used')<=? AND json_extract(payload,'$.consumed') IS NULL`

const settled = issued => Math.min(issued, now() - retryTime)

function retire(db, grant, until, except = '') {
  db.prepare(`UPDATE oauth_records SET payload=json_set(payload,'$.consumed',json_extract(payload,'$.used'))
    WHERE rowid IN (SELECT rowid ${replaced})`).run(grant, except, until)
}

function atOnce(db, change) {
  db.exec('PRAGMA busy_timeout=0')
  try {
    change()
  } catch (error) {
    if (error.code !== 'ERR_SQLITE_ERROR') throw error
  } finally {
    db.exec('PRAGMA busy_timeout=5000')
  }
}

export function newTokenWorks(db, grant, issued) {
  const until = settled(issued)
  if (db.prepare(`SELECT 1 ${replaced} LIMIT 1`).get(grant, '', until)) atOnce(db, () => retire(db, grant, until))
}

export const keySecret = sha256

const active = `FROM remote_access r LEFT JOIN oauth_records g ON r.type='app' AND g.model='Grant' AND g.id=r.secret AND g.context=r.origin
  WHERE (r.type='key' OR g.expires>?)`

function freeName(db, base) {
  const taken = name => db.prepare('SELECT 1 FROM remote_access WHERE name=?').get(name)
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`
    if (!taken(name)) return name
  }
}

function insert(db, { name, type, secret, origin = null, access, expires = null }) {
  db.prepare('INSERT INTO remote_access (name,type,secret,origin,access,created,expires) VALUES (?,?,?,?,?,?,?)')
    .run(name, type, secret, origin, access, now(), expires)
}

const expired = "FROM oauth_records WHERE expires<=? AND model IN ('Grant','RefreshToken')"

async function forgetEnded(db) {
  const clear = db.prepare(`SELECT 1 ${expired} LIMIT 1`).get(now()) && await clockIsRight()
  await write(db, () => {
    if (clear) db.prepare(`DELETE ${expired}`).run(now())
    db.exec("DELETE FROM remote_access WHERE type='app' AND secret NOT IN (SELECT id FROM oauth_records WHERE model='Grant')")
  })
}

export async function saveApp(db, { grant, origin, app, access }) {
  await forgetEnded(db)
  const plain = app.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30).replace(/^-|-$/g, '') || 'app'
  await write(db, () => insert(db, { name: freeName(db, plain), type: 'app', secret: grant, origin, access }))
}

export async function createKey(db, { name, access, life }) {
  initialize(db)
  const key = `fb_${randomBytes(32).toString('base64url')}`
  const expires = life && now() + life
  await forgetEnded(db)
  return write(db, () => {
    db.prepare("DELETE FROM remote_access WHERE name=? AND type='key' AND expires<=?").run(name ?? '', now())
    check(!name || !db.prepare('SELECT 1 FROM remote_access WHERE name=?').get(name), 'name_taken',
      `${name} is already in use. Give another name, or end the old one first: freebubbles remote remove ${name}`)
    const chosen = name ?? freeName(db, 'key')
    insert(db, { name: chosen, type: 'key', secret: sha256(key), access, expires })
    return { key, name: chosen, access, ...(expires && { expires: iso(expires) }) }
  })
}

export function listAccess(db) {
  initialize(db)
  return db.prepare(`SELECT r.*, coalesce(r.expires, g.expires) until ${active} ORDER BY r.created, r.name`).all(now())
    .map(({ name, type, access, origin, paused, created, until, used }) => ({ name, type, access,
      state: until && until <= now() ? 'expired' : paused ? 'paused' : 'on', ...(origin && { origin }),
      created: iso(created), expires: until && iso(until), last_used: used && iso(used) }))
}

export function findConnection(db, name) {
  const item = listAccess(db).find(entry => entry.name.toLowerCase() === name.toLowerCase())
  check(item, 'unknown_name', 'No app or key has that name. See them with freebubbles remote status.')
  return item
}

export async function changeAccess(db, action, item) {
  check(action !== 'resume' || item.state !== 'expired', 'expired', `${item.name} expired. Make a new key: freebubbles remote key ${item.name}`)
  await write(db, () => {
    if (action !== 'remove') return db.prepare('UPDATE remote_access SET paused=? WHERE name=?').run(Number(action === 'pause'), item.name)
    db.prepare(`DELETE FROM oauth_records WHERE EXISTS (SELECT 1 FROM remote_access r WHERE r.name=? AND r.type='app'
      AND r.origin=context AND ((model='Grant' AND id=r.secret) OR grant_id=r.secret))`).run(item.name)
    db.prepare('DELETE FROM remote_access WHERE name=?').run(item.name)
  })
  return { name: item.name, state: { pause: 'paused', resume: 'on', remove: 'removed' }[action] }
}

export function findAccess(db, secret) {
  return db.prepare(`SELECT r.name, r.access, r.paused, r.used ${active} AND r.secret=? AND (r.expires IS NULL OR r.expires>?)`).get(now(), secret, now())
}

export function markUsed(db, { name, used }) {
  if (used > now() - 60 && used <= now()) return
  atOnce(db, () => db.prepare('UPDATE remote_access SET used=? WHERE name=?').run(now(), name))
}

const newCode = () => Array.from({ length: 8 }, () => letters[randomInt(letters.length)]).join('')
const readable = code => `${code.slice(0, 4)}-${code.slice(4)}`

export function createPairing(db, most) {
  initialize(db)
  const code = newCode()
  const expires = now() + codeLife
  return write(db, () => {
    db.prepare('INSERT OR REPLACE INTO pairing (id, code, most, expires) VALUES (1,?,?,?)').run(sha256(code), most, expires)
    return { code: readable(code), allows: most }
  })
}

const place = uri => uri.replace(/^(http:\/\/(?:[\w.]+|\[::1\])):\d+/, '$1')
export const samePlace = (one, other) => place(one) === place(other)

export function requestSignIn(db, { origin, client, callback, name, unlisted = false }) {
  const key = [origin, client, place(callback)]
  return write(db, () => {
    db.prepare('DELETE FROM sign_ins WHERE expires<=?').run(now())
    const waiting = db.prepare('SELECT id FROM sign_ins WHERE origin=? AND client=? AND callback=?').get(...key)
    if (waiting) {
      db.prepare('UPDATE sign_ins SET expires=? WHERE id=? AND code IS NULL').run(now() + codeLife, waiting.id)
      return waiting.id
    }
    db.prepare(`DELETE FROM sign_ins WHERE rowid IN (SELECT rowid FROM sign_ins WHERE code IS NULL
      ORDER BY rowid DESC LIMIT -1 OFFSET ?)`).run(waitingClients)
    let id
    do id = String(randomInt(1e6)).padStart(6, '0')
    while (db.prepare('SELECT 1 FROM sign_ins WHERE id=?').get(id))
    db.prepare('INSERT INTO sign_ins (id,origin,client,callback,name,unlisted,expires) VALUES (?,?,?,?,?,?,?)').run(id, ...key, name ?? null, Number(unlisted), now() + codeLife)
    return id
  })
}

export function findSignIn(db, id) {
  initialize(db)
  const found = db.prepare('SELECT * FROM sign_ins WHERE id=? AND expires>?').get(id, now())
  check(found, 'unknown_request', 'No app waits under that number. It works for 10 minutes. Connect again in the app and use the new number.')
  return found
}

export function approveSignIn(db, id) {
  const code = newCode()
  return write(db, () => {
    const { origin, client, callback, name, unlisted } = findSignIn(db, id)
    if (unlisted) {
      const row = db.prepare("SELECT payload FROM oauth_records WHERE context=? AND model='Client' AND id=?").get(origin, client)
      const redirect_uris = [...new Set([...row ? JSON.parse(row.payload).redirect_uris : [], callback])]
      const payload = JSON.stringify({ client_id: client, client_name: name, redirect_uris, grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none', application_type: redirect_uris.some(uri => uri.startsWith('http:')) ? 'native' : 'web' })
      db.prepare(`INSERT INTO oauth_records (context,model,id,payload,expires) VALUES (?,'Client',?,?,?)
        ON CONFLICT(context,model,id) DO UPDATE SET payload=excluded.payload, expires=max(expires,excluded.expires)`)
        .run(origin, client, payload, now() + idleLife)
    }
    db.prepare('UPDATE sign_ins SET code=?, attempts=0, expires=? WHERE id=?').run(sha256(code), now() + codeLife, id)
    return { code: readable(code) }
  })
}

export function redeemCode(db, input, access, { origin, client, callback }, known) {
  const code = String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  return write(db, () => {
    const waiting = db.prepare(`SELECT id, code FROM sign_ins WHERE origin=? AND client=? AND callback=? AND expires>? AND attempts<?`)
      .get(origin, client, place(callback), now(), codeAttempts)
    if (waiting?.code === sha256(code)) return void db.prepare('DELETE FROM sign_ins WHERE id=?').run(waiting.id)
    if (waiting) db.prepare('UPDATE sign_ins SET attempts=attempts+1 WHERE id=?').run(waiting.id)
    if (!known) return 'That code is wrong, no longer works, or is not for this app. Use the code from the command below.'
    const row = db.prepare('SELECT * FROM pairing WHERE expires>? AND attempts<?').get(now(), codeAttempts)
    if (row?.code !== sha256(code)) {
      db.exec('UPDATE pairing SET attempts=attempts+1')
      return 'That code is wrong or no longer works. For a new one, run freebubbles remote on.'
    }
    if (levels.indexOf(access) > levels.indexOf(row.most)) {
      return `This code allows "${row.most}" at most. Choose that, or have the owner run freebubbles remote on in a terminal.`
    }
    db.exec('DELETE FROM pairing')
  })
}
