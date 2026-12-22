import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'

export const ICLOUD_UA = 'com.apple.iCloudHelper/282 CFNetwork/1408.0.4 Darwin/22.5.0'
export const AOSKIT_VERSION = 'com.apple.AOSKit/282 (com.apple.accountsd/113)'
export const PROTOCOL_VERSION = 1640

const IOKIT_HELPER = String.raw`
import ctypes, json

cf = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
iok = ctypes.CDLL('/System/Library/Frameworks/IOKit.framework/IOKit')
libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib')

def fn(lib, name, restype, argtypes):
    f = getattr(lib, name)
    f.restype = restype
    f.argtypes = argtypes
    return f

c_void_p = ctypes.c_void_p
c_char_p = ctypes.c_char_p
c_uint32 = ctypes.c_uint32
c_int = ctypes.c_int
c_long = ctypes.c_long
c_ulong = ctypes.c_ulong
c_size_t = ctypes.c_size_t
UTF8 = 0x08000100

CFStringCreateWithCString = fn(cf, 'CFStringCreateWithCString', c_void_p, [c_void_p, c_char_p, c_uint32])
CFStringGetLength = fn(cf, 'CFStringGetLength', c_long, [c_void_p])
CFStringGetCString = fn(cf, 'CFStringGetCString', ctypes.c_bool, [c_void_p, c_char_p, c_long, c_uint32])
CFDataGetLength = fn(cf, 'CFDataGetLength', c_long, [c_void_p])
CFDataGetBytePtr = fn(cf, 'CFDataGetBytePtr', c_void_p, [c_void_p])
CFGetTypeID = fn(cf, 'CFGetTypeID', c_ulong, [c_void_p])
CFDataGetTypeID = fn(cf, 'CFDataGetTypeID', c_ulong, [])
CFStringGetTypeID = fn(cf, 'CFStringGetTypeID', c_ulong, [])
CFDictionaryCreate = fn(cf, 'CFDictionaryCreate', c_void_p, [c_void_p, ctypes.POINTER(c_void_p), ctypes.POINTER(c_void_p), c_long, c_void_p, c_void_p])
CFDictionarySetValue = fn(cf, 'CFDictionarySetValue', None, [c_void_p, c_void_p, c_void_p])

IORegistryEntryFromPath = fn(iok, 'IORegistryEntryFromPath', c_uint32, [c_uint32, c_char_p])
IORegistryEntryCreateCFProperty = fn(iok, 'IORegistryEntryCreateCFProperty', c_void_p, [c_uint32, c_void_p, c_void_p, c_uint32])
IOServiceMatching = fn(iok, 'IOServiceMatching', c_void_p, [c_char_p])
IOServiceGetMatchingServices = fn(iok, 'IOServiceGetMatchingServices', c_int, [c_uint32, c_void_p, ctypes.POINTER(c_uint32)])
IOIteratorNext = fn(iok, 'IOIteratorNext', c_uint32, [c_uint32])
IORegistryEntryGetParentEntry = fn(iok, 'IORegistryEntryGetParentEntry', c_int, [c_uint32, c_char_p, ctypes.POINTER(c_uint32)])

sysctlbyname = fn(libc, 'sysctlbyname', c_int, [c_char_p, c_void_p, ctypes.POINTER(c_size_t), c_void_p, c_size_t])

kCFBooleanTrue = c_void_p.in_dll(cf, 'kCFBooleanTrue').value

def cf_string(text):
    return CFStringCreateWithCString(None, text.encode('utf-8'), UTF8)

def prop(entry, key):
    if not entry:
        return None
    value = IORegistryEntryCreateCFProperty(entry, cf_string(key), None, 0)
    if not value:
        return None
    kind = CFGetTypeID(value)
    if kind == CFDataGetTypeID():
        size = CFDataGetLength(value)
        return {'data': ctypes.string_at(CFDataGetBytePtr(value), size).hex()}
    if kind == CFStringGetTypeID():
        size = CFStringGetLength(value)
        buf = ctypes.create_string_buffer(size * 4 + 1)
        CFStringGetCString(value, buf, len(buf), UTF8)
        return {'string': buf.value.decode('utf-8', 'replace')}
    return None

def sysctl(name):
    size = c_size_t(0)
    if sysctlbyname(name.encode('utf-8'), None, ctypes.byref(size), None, 0) != 0:
        return None
    buf = ctypes.create_string_buffer(size.value)
    if sysctlbyname(name.encode('utf-8'), buf, ctypes.byref(size), None, 0) != 0:
        return None
    return buf.raw.split(b'\0', 1)[0].decode('utf-8', 'replace')

def mac_address():
    match = IOServiceMatching(b'IOEthernetInterface')
    if not match:
        return None
    keys = (c_void_p * 1)(cf_string('IOPrimaryInterface'))
    values = (c_void_p * 1)(kCFBooleanTrue)
    props = CFDictionaryCreate(None, keys, values, 1, None, None)
    CFDictionarySetValue(match, cf_string('IOPropertyMatch'), props)
    iterator = c_uint32(0)
    if IOServiceGetMatchingServices(0, match, ctypes.byref(iterator)) != 0:
        return None
    service = IOIteratorNext(iterator.value)
    if not service:
        return None
    parent = c_uint32(0)
    if IORegistryEntryGetParentEntry(service, b'IOService', ctypes.byref(parent)) != 0 or not parent.value:
        return None
    return prop(parent.value, 'IOMACAddress')

root = IORegistryEntryFromPath(0, b'IODeviceTree:/')
chosen = IORegistryEntryFromPath(0, b'IODeviceTree:/chosen')
options = IORegistryEntryFromPath(0, b'IODeviceTree:/options')
power = IORegistryEntryFromPath(0, b'IOPower:/')

result = {
    'root': {
        'serial': prop(root, 'IOPlatformSerialNumber'),
        'uuid': prop(root, 'IOPlatformUUID'),
        'productName': prop(root, 'product-name'),
        'model': prop(root, 'model'),
        'boardId': prop(root, 'board-id'),
        'mlb': prop(root, 'mlb-serial-number'),
    },
    'chosen': {
        'bootUuid': prop(chosen, 'boot-uuid'),
        'boardId': prop(chosen, 'board-id'),
        'uniqueChipId': prop(chosen, 'unique-chip-id'),
    },
    'options': {
        'rom': prop(options, '4D1EDE05-38C7-4A6A-9CC6-4BCCA8B38C14:ROM'),
        'mlb': prop(options, '4D1EDE05-38C7-4A6A-9CC6-4BCCA8B38C14:MLB'),
    },
    'power': {
        'serialEnc': prop(power, 'Gq3489ugfi'),
        'uuidEnc': prop(power, 'Fyp98tpgj'),
        'rootDiskEnc': prop(power, 'kbjfrfpoJU'),
        'romEnc': prop(power, 'oycqAZloTNDm'),
        'mlbEnc': prop(power, 'abKPld1EcMni'),
    },
    'mac': mac_address(),
    'osProductVersion': sysctl('kern.osproductversion'),
    'osVersion': sysctl('kern.osversion'),
}
print(json.dumps(result))
`

const utf8 = new TextDecoder('utf-8', { fatal: true })
const trimPattern = /^[\u0000\s]+|[\u0000\s]+$/gu

function data(prop) {
  return prop?.data === undefined ? null : Buffer.from(prop.data, 'hex')
}

function string(prop) {
  return prop?.string === undefined ? null : prop.string
}

function item(prop) {
  const value = data(prop)
  if (value === null) return null
  try {
    return utf8.decode(value)
  } catch {
    return null
  }
}

function trim(value) {
  return value === null ? null : value.replace(trimPattern, '')
}

function required(value, name) {
  if (value === null) throw new Error(`Missing Mac hardware value: ${name}`)
  return value
}

function readRegistry() {
  const tools = spawnSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore' }).status === 0
  const python = tools && existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'
  const output = execFileSync(python, ['-I', '-c', IOKIT_HELPER], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] })
  return JSON.parse(output)
}

export function hwInfoFromSources(raw) {
  const root = raw.root ?? {}
  const chosen = raw.chosen ?? {}
  const options = raw.options ?? {}
  const power = raw.power ?? {}
  const productName = trim(required(item(root.productName) ?? item(root.model), 'product_name'))
  const macAddress = required(data(raw.mac), 'io_mac_address')
  const serial = required(string(root.serial), 'platform_serial_number')
  const uuid = required(string(root.uuid), 'platform_uuid')
  const rootDiskUuid = trim(required(item(chosen.bootUuid), 'root_disk_uuid'))
  const rootBoardId = item(root.boardId)
  const boardId = rootBoardId === null
    ? 'Mac-' + required(data(chosen.boardId), 'board_id').toString('hex')
    : trim(rootBoardId)
  const selectedBoardId = required(boardId, 'board_id')
  const osBuild = required(raw.osVersion ?? null, 'os_build_num')
  const optionsMlb = item(options.mlb)
  const mlb = optionsMlb !== null ? optionsMlb : trim(required(item(root.mlb), 'mlb'))
  const rom = data(options.rom) ?? createHash('sha256').update(required(data(chosen.uniqueChipId), 'unique-chip-id')).digest().subarray(-6)
  const inner = {
    1: productName,
    2: macAddress,
    3: serial,
    4: uuid,
    5: rootDiskUuid,
    6: selectedBoardId,
    7: osBuild,
    8: required(data(power.serialEnc), 'platform_serial_number_enc'),
    9: required(data(power.uuidEnc), 'platform_uuid_enc'),
    10: required(data(power.rootDiskEnc), 'root_disk_uuid_enc'),
    11: rom,
    12: required(data(power.romEnc), 'rom_enc'),
    13: mlb,
    14: required(data(power.mlbEnc), 'mlb_enc'),
  }
  return {
    inner,
    version: required(raw.osProductVersion ?? null, 'version'),
    protocolVersion: PROTOCOL_VERSION,
    deviceId: string(root.uuid) ?? uuid,
    icloudUa: ICLOUD_UA,
    aoskitVersion: AOSKIT_VERSION,
  }
}

function varint(value) {
  const bytes = []
  let n = BigInt(value)
  while (n > 0x7fn) {
    bytes.push(Number((n & 0x7fn) | 0x80n))
    n >>= 7n
  }
  bytes.push(Number(n))
  return Buffer.from(bytes)
}

function tag(field, wire) {
  return varint((field << 3) | wire)
}

function bytesField(field, value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')
  return Buffer.concat([tag(field, 2), varint(buf.length), buf])
}

function intField(field, value) {
  return Buffer.concat([tag(field, 0), varint(value)])
}

function concatFields(entries) {
  return Buffer.concat(entries.flatMap(([field, value]) => {
    if (value === null || value === undefined) return []
    if (typeof value === 'number' || typeof value === 'bigint') return [intField(field, value)]
    return [bytesField(field, value)]
  }))
}

export function encodeHwInfo(hw) {
  const inner = concatFields(Object.entries(hw.inner)
    .map(([field, value]) => [Number(field), value])
    .sort(([a], [b]) => a - b))
  return concatFields([
    [1, inner],
    [2, hw.version],
    [3, hw.protocolVersion],
    [4, hw.deviceId],
    [5, hw.icloudUa],
    [6, hw.aoskitVersion],
  ])
}

export function encodeActivationCode(hw, { preventSharing = false } = {}) {
  const prefix = Buffer.concat([
    Buffer.from('OABS', 'ascii'),
    Buffer.from([preventSharing ? 1 : 0]),
    encodeHwInfo(hw),
  ])
  return prefix.toString('base64')
}

export function readMacHardware({ preventSharing = false } = {}) {
  const hw = hwInfoFromSources(readRegistry())
  return encodeActivationCode(hw, { preventSharing })
}
