import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { readMacHardware } from '../src/mac-hardware.mjs'

const args = process.argv.slice(2)
const preventSharing = args.includes('--prevent-sharing')
const legacyFlag = args.indexOf('--legacy')
const legacy = resolve(legacyFlag >= 0 ? args[legacyFlag + 1] : process.env.FREEBUBBLES_MACHW ?? '')

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (!legacy || !existsSync(legacy)) fail('Usage: node scripts/mac-parity.mjs --legacy /path/to/machw [--prevent-sharing]')

function legacyCode() {
  const stdout = execFileSync(legacy, preventSharing ? ['--prevent-sharing'] : [], {
    env: { ...process.env, DYLD_LIBRARY_PATH: dirname(legacy) },
    encoding: 'utf8',
    timeout: 30000,
  })
  const line = stdout.split(/\r?\n/).map(value => value.trim()).find(value => value &&
    /^[A-Za-z0-9+/=_-]+$/.test(value) && Buffer.from(value, 'base64').subarray(0, 4).toString('ascii') === 'OABS')
  if (!line) throw new Error('Legacy tool did not print an OABS line')
  return line
}

function varint(buf, cursor) {
  let result = 0n
  let shift = 0n
  for (;;) {
    const byte = buf[cursor.at++]
    result |= BigInt(byte & 0x7f) << shift
    if (!(byte & 0x80)) return result
    shift += 7n
  }
}

function decodeFields(buf) {
  const cursor = { at: 0 }
  const fields = {}
  while (cursor.at < buf.length) {
    const key = Number(varint(buf, cursor))
    const field = key >> 3
    const wire = key & 7
    if (wire === 0) fields[field] = Number(varint(buf, cursor))
    else if (wire === 2) {
      const length = Number(varint(buf, cursor))
      fields[field] = buf.subarray(cursor.at, cursor.at + length)
      cursor.at += length
    } else throw new Error('Unsupported wire type ' + wire)
  }
  return fields
}

function fieldsOf(code) {
  const raw = Buffer.from(code, 'base64')
  return { prefix: raw.subarray(0, 4).toString('ascii'), flag: raw[4], top: decodeFields(raw.subarray(5)) }
}

const legacyRuns = [legacyCode(), legacyCode()]
const oursRuns = [readMacHardware({ preventSharing }), readMacHardware({ preventSharing })]
const legacyParsed = fieldsOf(legacyRuns[0])
const oursParsed = fieldsOf(oursRuns[0])
const legacyInner = decodeFields(legacyParsed.top[1])
const oursInner = decodeFields(oursParsed.top[1])
function sameValue(a, b) {
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b)
  return a === b
}
const innerMismatch = Object.keys({ ...legacyInner, ...oursInner })
  .filter(field => !sameValue(legacyInner[field], oursInner[field]))
  .map(Number)
const topMismatch = Object.keys({ ...legacyParsed.top, ...oursParsed.top })
  .filter(field => Number(field) !== 1 && !sameValue(legacyParsed.top[field], oursParsed.top[field]))
  .map(Number)
const report = {
  legacyStable: legacyRuns[0] === legacyRuns[1],
  oursStable: oursRuns[0] === oursRuns[1],
  lineEqual: legacyRuns[0] === oursRuns[0],
  headerEqual: legacyParsed.prefix === 'OABS' && oursParsed.prefix === 'OABS',
  flagEqual: legacyParsed.flag === oursParsed.flag,
  flag: oursParsed.flag,
  innerFieldsCompared: Object.keys(oursInner).length,
  innerMismatch,
  topMismatch,
  innerLengths: Object.fromEntries(Object.entries(oursInner).map(([field, value]) => [field, value.length])),
  innerEqual: innerMismatch.length === 0,
  topEqual: topMismatch.length === 0,
}
console.log(JSON.stringify(report, null, 2))
if (!report.lineEqual || !report.innerEqual || !report.topEqual || !report.legacyStable || !report.oursStable) process.exit(1)
