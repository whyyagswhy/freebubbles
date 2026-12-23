import { isDeepStrictEqual } from 'node:util'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import { parseDocument, stringify as stringifyYaml } from 'yaml'

const space = /(?:\s+|\/\/.*|\/\*[\s\S]*?\*\/)*/y
const string = /"(?:[^"\\\n\r]+|\\(?:\r\n|[\s\S]))*"|'(?:[^'\\\n\r]+|\\(?:\r\n|[\s\S]))*'/y
const number = /[+-]?(?:0[xX][\da-fA-F]+|(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|Infinity|NaN)/y
const word = /[\p{L}\p{Nl}$_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}$\u200c\u200d]*/uy
const words = { true: true, false: false, null: null }
const escapes = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', 0: '\0' }

function unquote(token) {
  return token.slice(1, -1).replace(/\\(?:u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\r\n|[\s\S]))/g, (_, u, x, ch) =>
    u || x ? String.fromCharCode(parseInt(u || x, 16)) : /[\r\n\u2028\u2029]/.test(ch) ? '' : escapes[ch] ?? ch)
}

function toNumber(token) {
  const size = Number(token.replace(/^[+-]/, ''))
  return token.startsWith('-') ? -size : size
}

function scan(text) {
  let at = 0
  const fail = () => { throw new SyntaxError('Invalid JSON') }
  function take(pattern) {
    pattern.lastIndex = at
    const token = pattern.exec(text)?.[0]
    at += token?.length ?? 0
    return token
  }
  function eat(ch) {
    take(space)
    if (text[at] !== ch) return false
    at++
    return true
  }
  function list(close, item) {
    const items = []
    while (!eat(close)) {
      items.push(item())
      if (eat(',')) continue
      if (!eat(close)) fail()
      break
    }
    return items
  }
  function member() {
    take(space)
    const start = at
    const quoted = take(string)
    const key = quoted ? unquote(quoted) : take(word) ?? fail()
    if (!eat(':')) fail()
    return { key, start, value: value() }
  }
  function scalar() {
    const quoted = take(string)
    if (quoted) return unquote(quoted)
    const digits = take(number)
    if (digits) return toNumber(digits)
    const name = take(word)
    return Object.hasOwn(words, name) ? words[name] : fail()
  }
  function value() {
    take(space)
    const start = at
    if (eat('{')) {
      const members = list('}', member)
      return { start, end: at, members, data: Object.fromEntries(members.map(m => [m.key, m.value.data])) }
    }
    const data = eat('[') ? list(']', value).map(item => item.data) : scalar()
    return { start, end: at, data }
  }
  const root = value()
  take(space)
  return at === text.length ? root : fail()
}

function lineEnding(text) {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

function indentAt(text, index) {
  return /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', index - 1) + 1))[0]
}

function indentUnit(text) {
  return /^([ \t]+)["'\w$]/m.exec(text)?.[1] ?? '  '
}

function nest(path, value) {
  return path.reduceRight((inner, key) => ({ [key]: inner }), value)
}

function insertMember(text, object, key, value) {
  const { start, end, members: [first] } = object
  const open = start + 1
  if (first && !text.slice(open, first.start).includes('\n')) {
    return text.slice(0, first.start) + `${JSON.stringify(key)}: ${JSON.stringify(value)}, ` + text.slice(first.start)
  }
  const eol = lineEnding(text)
  const unit = indentUnit(text)
  const outer = indentAt(text, start)
  const inner = first ? indentAt(text, first.start) : outer + unit
  const line = eol + inner + JSON.stringify(key) + ': ' + JSON.stringify(value, null, unit).replaceAll('\n', eol + inner)
  if (first) {
    const point = open + /^[ \t]*(?:\/\/.*)?/.exec(text.slice(open))[0].length
    return text.slice(0, point) + line + ',' + text.slice(point)
  }
  const inside = text.slice(open, end - 1)
  return text.slice(0, open) + line + (inside.trim() ? inside : eol + outer) + text.slice(end - 1)
}

function setJson(text, path, entry) {
  if (!text.trim()) return JSON.stringify(nest(path, entry), null, 2) + '\n'
  let node = scan(text)
  for (const [depth, key] of path.entries()) {
    const found = node.members.findLast(m => m.key === key)
    if (!found) return insertMember(text, node, key, nest(path.slice(depth + 1), entry))
    node = found.value
  }
  const body = JSON.stringify(entry, null, indentUnit(text)).replaceAll('\n', lineEnding(text) + indentAt(text, node.start))
  return text.slice(0, node.start) + body + text.slice(node.end)
}

function setToml(text, path, entry) {
  const keys = path.map(key => `(?:${key}|"${key}"|'${key}')`).join('\\s*\\.\\s*')
  const ownHeader = new RegExp(`^\\s*\\[\\s*${keys}\\s*[.\\]]`)
  const kept = []
  let trailing = []
  let spot
  let own = false
  for (const line of text.split(/(?<=\n)/)) {
    if (/^\s*\[/.test(line)) {
      own = ownHeader.test(line)
      if (own) spot ??= kept.length
      else kept.push(...trailing)
      trailing = []
    }
    if (!own) kept.push(line)
    else if (/^\s*(#|$)/.test(line)) trailing.push(line)
    else trailing = []
  }
  kept.push(...trailing)
  const eol = lineEnding(text)
  const block = stringifyToml(nest(path, entry)).trim().replaceAll('\n', eol) + eol
  if (spot !== undefined) return kept.toSpliced(spot, 0, block).join('')
  const body = text.trimEnd()
  return body ? body + eol + eol + block : block
}

function readYaml(text) {
  const doc = parseDocument(text, { version: '1.1' })
  if (doc.errors.length) throw new SyntaxError('Invalid YAML')
  return doc
}

function setYaml(text, [section, name], entry) {
  const eol = lineEnding(text)
  const root = readYaml(text).contents
  const servers = root?.items.find(pair => pair.key.value === section)
  const items = servers?.value?.items
  const column = items?.length ? indentAt(text, items[0].key.range[0]) : '  '
  const block = stringifyYaml({ [name]: entry }, { version: '1.1', lineWidth: 0 }).trimEnd().replaceAll('\n', eol + column)
  if (!servers) {
    const body = text.trimEnd()
    return (body && body + eol + eol) + `${section}:${eol}  ${block}${eol}`
  }
  const previous = items?.find(pair => pair.key.value === name)
  if (previous) {
    const start = previous.key.range[0]
    const end = previous.value?.range[1] ?? previous.key.range[1]
    return text.slice(0, start) + block + /\s*$/.exec(text.slice(start, end))[0] + text.slice(end)
  }
  if (servers.value.flow) {
    const [start, end] = servers.value.range
    if (!items.length) return text.slice(0, start).trimEnd() + eol + column + block + text.slice(end)
    return text.slice(0, start + 1) + `"${name}": ${JSON.stringify(entry)}, ` + text.slice(start + 1)
  }
  const line = /.*/.exec(text.slice(servers.key.range[0]))[0]
  const point = servers.key.range[0] + line.length
  return text.slice(0, point) + eol + column + block + text.slice(point)
}

const formats = {
  json: { read: text => text.trim() ? JSON.parse(text) : {}, set: setJson },
  json5: { read: text => text.trim() ? scan(text).data : {}, set: setJson },
  toml: { read: text => parseToml(text, { integersAsBigInt: 'asNeeded' }), set: setToml },
  yaml: { read: text => readYaml(text).toJS() ?? {}, set: setYaml }
}

function assign(node, [key, ...rest], entry) {
  return { ...node, [key]: rest.length ? assign(node?.[key], rest, entry) : entry }
}

export function setEntry(format, text, path, merge) {
  const { read, set } = formats[format]
  const before = structuredClone(read(text))
  const previous = path.reduce((node, key) => node?.[key], before)
  const entry = merge(previous)
  if (isDeepStrictEqual(previous, entry)) return text
  const after = set(text, path, entry)
  if (!isDeepStrictEqual(structuredClone(read(after)), assign(before, path, entry))) throw new Error('Unsafe edit')
  return after
}

export function renderEntry(format, path, entry) {
  return formats[format].set('', path, entry)
}
