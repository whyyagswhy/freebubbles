import { bare } from './people.js'
import { isUnplaced } from './unplaced.js'
import { bubbles, partNumber } from './parts.js'

export const isoSeconds = time => time?.replace(/\.\d+(?=Z|[+-])/, '')
const compact = fields => Object.fromEntries(Object.entries(fields)
  .filter(([, value]) => value != null && value !== false && !(Array.isArray(value) && !value.length)))

function clip(text, length, around = '') {
  if (!text || text.length <= length) return { text }
  const at = around ? text.toLowerCase().indexOf(around.toLowerCase()) : 0
  const start = Math.max(0, Math.min(at - length / 2, text.length - length))
  const end = start + length
  return { text: (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : ''), truncated: true }
}

const receipts = ({ delivered, read }) => compact({ delivered: isoSeconds(delivered), read: isoSeconds(read) })

const files = list => list.map((file, i) => typeof file === 'string' ? { part: i, name: file } :
  compact({ part: file.part ?? i, name: file.name, mime: file.mime, size: file.size, live_photo: file.live_photo }))

const preview = ({ text, reacted, files }) => text ?? (reacted ? `reacted ${reacted}` : files ? `[${files.map(file => file.name).join(', ')}]` : '')

export function messageView(row, people, { length = 1000, around, chat = true } = {}) {
  const { text, truncated } = clip(row.text, length, around)
  const where = chat && people.chat(row.chat)
  const removed = row.reaction?.startsWith('-')
  return compact({
    id: row.id, chat: where && row.chat, chat_name: where && people.title(where),
    from: people.name(row.sender), time: isoSeconds(row.time), text, truncated,
    ...(row.reaction ? { [removed ? 'unreacted' : 'reacted']: row.reaction.replace(/^-/, ''), to: row.reply_to }
      : { reply_to: row.reply_to }),
    files: files(row.files), voice: Boolean(row.voice && row.files.length), service: row.service === 'sms' ? 'sms' : null,
    edited: Boolean(row.edited), unsent: Boolean(row.unsent), failed: Boolean(row.failed), ...(row.sender === 'me' && receipts(row))
  })
}

export function chatView(row, people) {
  const group = people.isGroup(row)
  const last = row.last && messageView(row.last, people, { length: 120, chat: false })
  return compact({
    chat: row.id, name: people.title(row),
    members: group && row.members.slice(0, 20).map(member => people.name(member)),
    history_only: isUnplaced(row.id), unread: row.unread || null,
    last: last && compact({ id: last.id, from: last.from, time: last.time, text: preview(last), ...receipts(row.last),
      my_reaction: row.last.my_reaction, service: last.service, unsent: last.unsent, failed: last.failed })
  })
}

export function unreadView(row, people) {
  const view = messageView(row, people, { chat: false })
  if (!row.parent) return view
  const part = partNumber(row.reply_part)
  const parent = quotedView(row.parent, part, people, 80)
  const unsent = row.parent.unsent_parts.includes(part)
  return { ...view, quote: compact({ from: parent.from, text: unsent ? '[unsent]' : preview(parent), unsent }) }
}

// A part is only named if the message has several, or if it is not the first one.
const partOf = (message, part) => part > 0 || bubbles(message).length > 1 ? part : undefined

// The message that this one is about. Only the ID links them. If a part is known, the text is that of the part.
function quotedView(message, part, people, length) {
  const { text = null, file } = part === undefined ? { text: message.text } : bubbles(message).find(bubble => bubble.part === part) ?? {}
  const files = part === undefined ? message.files : file ? [file] : []
  return messageView({ ...message, text, files }, people, { length, chat: false })
}

function quoteOf({ message, part }, people) {
  if (!message) return { quote_missing: true }
  const shown = quotedView(message, part, people, 300)
  return { quote: compact({ from: shown.from, time: shown.time, text: clip(preview(shown), 300).text || null, part: partOf(message, part), unsent: shown.unsent }) }
}

export function replyView(row, message, people) {
  const { reply_to, ...view } = messageView(row, people, { length: 300, chat: false })
  return compact({ ...view, to_part: partOf(message, partNumber(row.reply_part)) })
}

export function messageDetail(row, people, { parent, replies = [], older_replies } = {}) {
  const edits = row.events.filter(event => event.kind === 'edit').map(({ time, data }) =>
    compact({ time: isoSeconds(time), was: data.previous?.map(part => part.text ?? '').join('') || null }))
  const view = messageView(row, people, { length: Infinity })
  return compact({
    ...view, text_part: view.files && bubbles(row).find(({ text }) => text?.trim())?.part, ...(parent && quoteOf(parent, people)), effect: row.effect, subject: row.subject,
    reactions: row.reactions.map(({ sender, reaction, part }) => compact({ from: people.name(sender), reaction, part: partOf(row, part) })), edits,
    replies, older_replies, ...receipts(row)
  })
}

export function contactView({ handle }, people) {
  const chat = people.direct(handle)
  return compact({ name: people.saved(handle) ?? bare(handle), handle: bare(handle), chat: chat?.id, last: chat && isoSeconds(people.last(chat.id)) })
}

const unconfirmed = 'It may have been sent. Check get_request with the same request_id and read_chat for the right chat. Absence from the chat does not prove non-delivery. Do not send it again while uncertain.'
const unconfirmedSms = `${unconfirmed} The iPhone has not confirmed this SMS. Check get_status: if sms is not on, pass sms_next to the owner.`
const arrived = 'It arrived: the address of the other person reported it. Do not send it again.'
export const unconfirmedTapback = 'The tapback may have gone out. Check get_request with the same request_id and get_message for the target. Absence does not prove non-delivery. Do not send it again while uncertain.'

const states = {
  pending: ['needs_approval', (id, demo) => `Ask the owner to run freebubbles ${demo ? '--mode demo ' : ''}approve in a terminal within 5 minutes. Then check the request.`],
  preparing: ['unconfirmed', () => 'The sender may still be working. Check this request again before retrying.'],
  sending: ['unconfirmed', () => unconfirmed],
  unknown: ['unconfirmed', () => unconfirmed],
  accepted: ['sent'], simulated: ['simulated', () => 'Demo only. Nothing left this machine.'],
  denied: ['denied', () => 'The owner said no. Do not send it again unless they ask.'],
  expired: ['expired', () => 'Nothing was sent. Send again with a new request_id if it still matters.'],
  failed: ['failed', () => 'It was not delivered. Send it again with a new request_id, or tell the owner.']
}

export function requestView(item, people, provider) {
  const { chat, message, sms } = item.result ?? {}
  // The chat and its people as they were when this was asked, never as they are now. A demo group from version 0.5 has them in the action itself.
  const { destination = item.action } = item.action
  const [state, next] = item.state === 'accepted' && sms === 'pending' ? ['unconfirmed', () => unconfirmedSms] : states[item.state]
  const reported = provider.requestReceipts(item)
  const advice = state === 'unconfirmed' && (reported.delivered || reported.read) ? () => arrived : next
  return compact({
    state, request_id: item.id,
    to: destination.id ? people.title(destination) : destination.members?.map(member => people.name(member)).join(', '),
    chat, message, sms, ...receipts(reported), expires: item.state === 'pending' && isoSeconds(new Date(item.expires).toISOString()),
    next: item.action.kind === 'tapback' && state === 'unconfirmed' ? unconfirmedTapback : advice?.(item.id, provider.mode === 'demo')
  })
}
