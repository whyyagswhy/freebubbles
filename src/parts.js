import { kindOf } from './attachments.js'

// A message is a row of bubbles. Each file is one, and so is the text next to it. A reaction or a reply is about one bubble, by its number.
// `start` and `end` are its place in the whole message, where a file counts as one character. NaN means that the place is not known.

const isText = ({ type }) => type === 'text' || type === 'mention'
const listed = files => files.map((file, i) => typeof file === 'string' ? { part: i, name: file } : { ...file, part: file.part ?? i })

// An import stores files apart from the text, and does not say which part the text is. It is the part after the files if they come first.
// With a file on both sides there can be more text, and then its part is not known.
export function textPart(others) {
  const used = new Set(others)
  return used.has(0) ? (Math.max(...used) < used.size ? used.size : null) : 0
}

// Whether the stored parts are all parts of the message. After an import they lack the files.
export function isWhole(items, files, gone) {
  const stored = (type, idx) => items.some(item => item.type === type && item.idx === idx)
  return listed(files).every(({ part }) => stored('attachment', part)) && gone.every(part => stored('unsent', part))
}

function wholeBubbles(items) {
  const found = new Map()
  let at = 0
  for (const item of items) {
    const same = found.get(item.idx)
    const length = isText(item) ? item.text.length : 1
    if (item.type === 'unsent') at = NaN
    else if (same && isText(item)) {
      same.text += item.text
      same.end = at + length
    }
    else found.set(item.idx, { part: item.idx, start: at, end: at + length, ...(isText(item) ? { text: item.text } : item.type === 'attachment' && { file: item }) })
    at += length
  }
  return [...found.values()]
}

function importedBubbles(text, files, gone) {
  const row = files.map(file => ({ part: file.part, file }))
  if (text !== null) row.push({ part: textPart([...files.map(({ part }) => part), ...gone]) ?? undefined, text })
  row.sort((a, b) => (a.part ?? Infinity) - (b.part ?? Infinity))
  let at = 0
  return row.map((bubble, i) => {
    // Text before a file can be text from both sides of it.
    if (bubble.part !== i || (bubble.file === undefined && i < row.length - 1)) at = NaN
    const start = at
    at += bubble.text?.length ?? 1
    return { ...bubble, start, end: at }
  })
}

export function bubbles({ sender, text, files, parts = [], unsent_parts = [], events = [] }) {
  const gone = [...unsent_parts, ...events.filter(event => event.kind === 'unsend' && event.sender === sender).map(({ data }) => data.part)]
  return parts.length && isWhole(parts, files, gone) ? wholeBubbles(parts) : importedBubbles(text, listed(files), gone)
}

export const hasContent = ({ text, file }) => Boolean(file || text?.trim())
export const partNumber = reply_part => /^\d+/.test(reply_part ?? '') ? Number.parseInt(reply_part, 10) : undefined

// What the engine's own app sends: the part, and where its bubble starts and ends. If the place is not known, it sends the part alone.
export function replyRange(message, part) {
  const { start, end } = bubbles(message).find(bubble => bubble.part === part) ?? {}
  return Number.isInteger(start) ? `${part}:${start}:${end}` : String(part)
}

// Says to the owner which bubble a request is about, also when it has no words.
export function describeBubble(message, part, writer) {
  const all = bubbles(message).filter(hasContent)
  const { text, file } = all.find(bubble => bubble.part === part) ?? {}
  if (!file) return !text ? `a message without text from ${writer}, sent ${message.time}` : `${all.length > 1 ? 'the text ' : ''}${JSON.stringify(text)}`
  const named = file.name ? ` ${JSON.stringify(file.name)}` : ''
  const kind = message.voice ? 'voice message' : kindOf(file) ?? 'file'
  const alike = all.filter(bubble => bubble.file && kindOf(bubble.file) === kindOf(file))
  const which = alike.length > 1 ? `${kind} ${alike.findIndex(bubble => bubble.part === part) + 1} of ${alike.length}` : `the ${kind}`
  const caption = all.find(bubble => bubble.text)?.text
  return `${which}${named} from ${writer}${caption ? `, sent with ${JSON.stringify(caption)}` : ''}`
}
