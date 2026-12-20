import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { AOSKIT_VERSION, ICLOUD_UA, PROTOCOL_VERSION, encodeActivationCode, encodeHwInfo, hwInfoFromSources } from '../src/mac-hardware.mjs'

const hex = value => Buffer.from(value).toString('hex')
const data17 = byte => Buffer.alloc(17, byte).toString('hex')

function synthetic(overrides = {}) {
  const base = {
    root: {
      serial: { string: 'C02FAKE0001' },
      uuid: { string: '11111111-2222-3333-4444-555555555555' },
      productName: null,
      model: { data: hex(Buffer.from('MacBookPro99,1\0', 'utf8')) },
      boardId: null,
      mlb: { data: hex(Buffer.from('C02FAKEMLB00000000\0', 'utf8')) },
    },
    chosen: {
      bootUuid: { data: hex(Buffer.from('AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE\0', 'utf8')) },
      boardId: { data: '0a1b2c3d' },
      uniqueChipId: { data: '0001020304050607' },
    },
    options: { rom: null, mlb: null },
    power: {
      serialEnc: { data: data17(0x11) },
      uuidEnc: { data: data17(0x22) },
      rootDiskEnc: { data: data17(0x33) },
      romEnc: { data: data17(0x44) },
      mlbEnc: { data: data17(0x55) },
    },
    mac: { data: '020000000001' },
    osProductVersion: '27.2.1',
    osVersion: '26B131',
  }
  return { ...base, ...overrides }
}

function varint(buf, offset) {
  let result = 0n
  let shift = 0n
  for (;;) {
    const byte = buf[offset.at++]
    result |= BigInt(byte & 0x7f) << shift
    if (!(byte & 0x80)) return result
    shift += 7n
  }
}

function decode(buf) {
  const offset = { at: 0 }
  const fields = {}
  while (offset.at < buf.length) {
    const key = Number(varint(buf, offset))
    const field = key >> 3
    const wire = key & 7
    if (wire === 0) fields[field] = varint(buf, offset)
    else if (wire === 2) {
      const length = Number(varint(buf, offset))
      fields[field] = buf.subarray(offset.at, offset.at + length)
      offset.at += length
    } else throw new Error('Unsupported wire type')
  }
  return fields
}

const golden = 'T0FCUwAKggIKDk1hY0Jvb2tQcm85OSwxEgYCAAAAAAEaC0MwMkZBS0UwMDAxIiQxMTExMTExMS0yMjIyLTMzMzMtNDQ0NC01NTU1NTU1NTU1NTUqJEFBQUFBQUFBLUJCQkItQ0NDQy1ERERELUVFRUVFRUVFRUVFRTIMTWFjLTBhMWIyYzNkOgYyNkIxMzFCERERERERERERERERERERERERShEiIiIiIiIiIiIiIiIiIiIiIlIRMzMzMzMzMzMzMzMzMzMzMzNaBiLGeFoNRWIRRERERERERERERERERERERERqEkMwMkZBS0VNTEIwMDAwMDAwMHIRVVVVVVVVVVVVVVVVVVVVVVUSBjI3LjIuMRjoDCIkMTExMTExMTEtMjIyMi0zMzMzLTQ0NDQtNTU1NTU1NTU1NTU1Kjtjb20uYXBwbGUuaUNsb3VkSGVscGVyLzI4MiBDRk5ldHdvcmsvMTQwOC4wLjQgRGFyd2luLzIyLjUuMDIuY29tLmFwcGxlLkFPU0tpdC8yODIgKGNvbS5hcHBsZS5hY2NvdW50c2QvMTEzKQ=='

test('synthetic hardware produces the known activation code', () => {
  const hw = hwInfoFromSources(synthetic())
  const code = encodeActivationCode(hw)
  assert.equal(code, golden)
  const raw = Buffer.from(code, 'base64')
  assert.equal(raw.subarray(0, 4).toString('ascii'), 'OABS')
  assert.equal(raw[4], 0)
  const top = decode(raw.subarray(5))
  assert.equal(top[2].toString('utf8'), '27.2.1')
  assert.equal(top[3], BigInt(PROTOCOL_VERSION))
  assert.equal(top[4].toString('utf8'), '11111111-2222-3333-4444-555555555555')
  assert.equal(top[5].toString('utf8'), ICLOUD_UA)
  assert.equal(top[6].toString('utf8'), AOSKIT_VERSION)
  const inner = decode(top[1])
  assert.equal(inner[1].toString('utf8'), 'MacBookPro99,1')
  assert.equal(inner[2].toString('hex'), '020000000001')
  assert.equal(inner[3].toString('utf8'), 'C02FAKE0001')
  assert.equal(inner[4].toString('utf8'), '11111111-2222-3333-4444-555555555555')
  assert.equal(inner[5].toString('utf8'), 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE')
  assert.equal(inner[6].toString('utf8'), 'Mac-0a1b2c3d')
  assert.equal(inner[7].toString('utf8'), '26B131')
  assert.equal(inner[8].toString('hex'), data17(0x11))
  assert.equal(inner[9].toString('hex'), data17(0x22))
  assert.equal(inner[10].toString('hex'), data17(0x33))
  assert.equal(inner[11].toString('hex'), createHash('sha256').update(Buffer.from('0001020304050607', 'hex')).digest().subarray(-6).toString('hex'))
  assert.equal(inner[12].toString('hex'), data17(0x44))
  assert.equal(inner[13].toString('utf8'), 'C02FAKEMLB00000000')
  assert.equal(inner[14].toString('hex'), data17(0x55))
})

test('prevent-sharing sets the flag byte without changing the payload', () => {
  const hw = hwInfoFromSources(synthetic())
  const normal = Buffer.from(encodeActivationCode(hw), 'base64')
  const sharing = Buffer.from(encodeActivationCode(hw, { preventSharing: true }), 'base64')
  assert.equal(normal[4], 0)
  assert.equal(sharing[4], 1)
  assert.deepEqual(sharing.subarray(5), normal.subarray(5))
})

test('explicit properties override registry fallbacks', () => {
  const base = synthetic()
  const raw = {
    ...base,
    root: {
      ...base.root,
      productName: { data: hex(Buffer.from('Product Name\0', 'utf8')) },
      boardId: { data: hex(Buffer.from('RootBoard\0', 'utf8')) },
    },
    chosen: { ...base.chosen, boardId: { data: 'ffffffffff' } },
    options: {
      rom: { data: 'abcdef012345' },
      mlb: { data: hex(Buffer.from('OptionMLB \0', 'utf8')) },
    },
  }
  const hw = hwInfoFromSources(raw)
  assert.equal(hw.inner[1].toString('utf8'), 'Product Name')
  assert.equal(hw.inner[6].toString('utf8'), 'RootBoard')
  assert.equal(hw.inner[11].toString('hex'), 'abcdef012345')
  assert.equal(hw.inner[13].toString('utf8'), 'OptionMLB \0')
})

test('invalid utf8 in the root board-id falls back to the chosen board-id bytes', () => {
  const base = synthetic()
  const hw = hwInfoFromSources({ ...base, root: { ...base.root, boardId: { data: 'fffe' } } })
  assert.equal(hw.inner[6].toString('utf8'), 'Mac-0a1b2c3d')
})

test('missing required hardware values raise an error', () => {
  const base = synthetic()
  assert.throws(() => hwInfoFromSources({ ...base, mac: null }), /io_mac_address/)
  assert.throws(() => hwInfoFromSources({ ...base, options: { rom: null, mlb: null }, chosen: { ...base.chosen, uniqueChipId: null } }), /unique-chip-id/)
  assert.throws(() => hwInfoFromSources({ ...base, power: { ...base.power, mlbEnc: null } }), /mlb_enc/)
})

test('encoder emits fields in ascending order', () => {
  const hw = hwInfoFromSources(synthetic())
  const encoded = encodeHwInfo(hw)
  const bytes = []
  let offset = 0
  while (offset < encoded.length) {
    const cursor = { at: offset }
    const key = Number(varint(encoded, cursor))
    bytes.push(key >> 3)
    if ((key & 7) === 0) varint(encoded, cursor)
    else {
      const length = Number(varint(encoded, cursor))
      cursor.at += length
    }
    offset = cursor.at
  }
  assert.deepEqual(bytes, [1, 2, 3, 4, 5, 6])
})
