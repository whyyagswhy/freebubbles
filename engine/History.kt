import com.localob.messaging.backend.rust.*
import org.json.JSONObject
import java.time.Instant
import java.util.Base64

private fun address(value: String?): String? {
    val raw = value.orEmpty().trim().removePrefix("mailto:").removePrefix("tel:")
    return when {
        '@' in raw -> "mailto:${raw.lowercase()}"
        raw.removePrefix("+").let { it.isNotEmpty() && it.all(Char::isDigit) } -> "tel:$raw"
        else -> null
    }
}

// Businesses and some SMS senders have neither a phone number nor an email.
private fun addressOrName(value: String): String? = address(value) ?: value.trim().takeIf { it.isNotEmpty() }

private fun service(vararg names: String?): String? =
    names.firstOrNull { !it.isNullOrBlank() && it != "any" }?.lowercase()

internal fun CloudChat.historyChat(handles: List<String>): Map<String, Any?>? {
    val group = style == 43L || chatIdentifier.startsWith("chat") && '@' !in chatIdentifier
    val name = if (group) groupId.ifBlank { chatIdentifier } else chatIdentifier
    if (name.isBlank()) return null
    val peers = participants.mapNotNull { address(it.uri) }.distinct().sorted()
    val members = if (group) peers.filterNot { it in handles }
        else listOf(address(chatIdentifier) ?: peers.singleOrNull() ?: chatIdentifier)
    val id = if (group) "group:${name.lowercase()}" else members.single()
    val keys = listOf(chatIdentifier, guid, groupId).filter { it.isNotBlank() }.distinct()
    val old = listOf(originalGroupId) + properties?.legacyGroupIdentifiers.orEmpty()
    return mapOf("id" to id, "members" to members, "title" to displayName, "service" to service(serviceName),
        "group_id" to groupId.takeIf { group && groupIdShape.matches(it.lowercase()) }, "own" to address(lastAddressedHandle),
        "keys" to keys, "old_keys" to old.filter { it.isNotBlank() && it !in keys }.distinct())
}

private fun AttributedBody.plainText() = buildString {
    var start = 0
    for (run in runs) {
        val end = start + minOf(run.length.toLong(), (text.length - start).toLong()).toInt()
        if (run.attachmentGuid == null) append(text, start, end)
        start = end
    }
    append(text, start, text.length)
}

private val tapbacks = listOf("love", "like", "dislike", "laugh", "emphasize", "question")

internal fun reactionName(type: Int, emoji: String?): String? {
    val name = when (type % 1000) {
        in 0..5 -> tapbacks[type % 1000]
        6 -> emoji?.takeIf { it.isNotBlank() }
        7 -> "sticker"
        else -> null
    } ?: return null
    return when (type / 1000) {
        2 -> name
        3 -> "-$name"
        else -> null
    }
}

private fun targetGuid(value: String): String? =
    value.substringAfter('/').removePrefix("bp:").takeIf { it.isNotBlank() && ':' !in it }

private fun targetPart(value: String): Int =
    if (value.startsWith("p:")) value.substringAfter("p:").substringBefore('/').toIntOrNull() ?: 0 else 0

private fun CloudMessageBody.Message.content(): Map<String, Any?>? {
    val type = proto.associatedMessageType?.toInt() ?: 0
    val reaction = reactionName(type, proto4?.associatedMessageEmoji)
    if (reaction != null || this.reaction) {
        val associated = proto.associatedMessageGuid ?: return null
        val target = targetGuid(associated) ?: return null
        return mapOf("kind" to "reaction", "reaction" to (reaction ?: return null), "reply_to" to target,
            "part" to targetPart(associated))
    }
    val decoded = proto.attributedBody?.let { runCatching { decodeAttributedBody(it) }.getOrNull() }
    val raw = decoded?.plainText() ?: proto.text.orEmpty()
    val text = raw.replace("\uFFFC", "").takeUnless { it.isBlank() }
    val files = decoded?.runs.orEmpty().filter { !it.attachmentGuid.isNullOrBlank() }.distinctBy { it.attachmentGuid }
        .mapIndexed { index, run -> mapOf("id" to run.attachmentGuid, "part" to (run.messagePart?.toInt() ?: index)) }
    if (text == null && files.isEmpty()) return null
    val reply = proto2?.reply?.takeIf { it.startsWith("r:") }?.substringAfterLast(':')?.takeIf { it.isNotBlank() }
    return mapOf("kind" to "message", "text" to text, "files" to files, "reply_to" to reply)
}

private fun event(name: String, target: String? = null, vararg data: Pair<String, Any?>): Map<String, Any?> =
    mapOf("kind" to "event", "event" to name, "target" to target, "data" to mapOf(*data).filterValues { it != null })

internal fun CloudMessage.historyMessage(): Map<String, Any?>? {
    if (guid.isBlank() || guid.startsWith("temp-")) return null
    val parts = chatId.split(';', limit = 3)
    val key = parts.last().ifBlank { return null }
    val from = if (flags and 4L != 0L) "me" else addressOrName(sender) ?: return null
    val sent = Instant.ofEpochMilli(978307200000L + time / 1_000_000L)
    val direct = if (parts.size == 3 && parts[1] == "-") address(key) else null
    val body = message
    val kind = when (body) {
        is CloudMessageBody.Message -> body.content()
        is CloudMessageBody.TitleChange -> event("rename_message", null, "name" to body.proto.groupTitle)
        is CloudMessageBody.Participants -> {
            val handle = listOfNotNull(address(body.proto.otherHandle))
            when (body.proto.participantChangeType) {
                0L -> event("change_participants", null, "added" to handle)
                1L -> event("change_participants", null, "removed" to handle)
                else -> event("change_participants", null, "code" to body.proto.participantChangeType, "handle" to handle)
            }
        }
        is CloudMessageBody.GroupEvent -> event("group_action", null, "code" to body.proto.groupActionType,
            "handle" to address(body.proto.otherHandle))
        is CloudMessageBody.Action -> event("message_action", body.proto.originalMessageGuid?.takeIf { it.isNotBlank() },
            "code" to body.proto.messageActionType)
        is CloudMessageBody.LocationShare -> event("location_share", null, "code" to body.proto.shareStatus)
        else -> null
    } ?: return null
    val format = (body as? CloudMessageBody.Message)?.proto4?.service
    return mapOf("id" to guid, "chat" to key, "direct" to direct, "sender" to from, "time" to sent.toString(),
        "service" to service(this.service, format, parts.first().takeIf { parts.size == 3 })) + kind
}

internal fun CloudAttachment.historyAttachment(record: String): Map<String, Any?>? {
    val meta = meta
    if (record.isBlank() || meta.guid.isBlank()) return null
    val name = meta.transferName.orEmpty().ifBlank { meta.filename.orEmpty().substringAfterLast('/') }
    return mapOf("record" to record, "id" to meta.guid, "name" to name.takeIf { it.isNotBlank() },
        "mime" to meta.mimeType?.takeIf { it.isNotBlank() }, "uti" to meta.uti?.takeIf { it.isNotBlank() },
        "size" to meta.totalBytes, "md5" to meta.md5?.takeIf { it.isNotBlank() },
        "hidden" to meta.hideAttachment, "sticker" to meta.isSticker)
}

private val refusal = Regex("""(?:Response error |error \()([45]\d\d)\b""")

// A message of the engine can name a record or hold a link. So only these fixed words leave here.
internal fun downloadReason(error: Throwable): String {
    val message = error.message.orEmpty()
    val status = refusal.find(message)?.groupValues?.get(1)
    return when {
        "No record" in message -> "no_record"
        listOf("No Asset", "No bundled asset", "No signature", "No body").any { it in message } -> "no_asset"
        "PCS" in message -> "no_key"
        "Ford" in message || "bad chunk type" in message -> "file_format"
        // The engine crashed on the keys of a large file.
        "panicked" in message && "unwrap()" in message -> "file_format"
        "Too many requests" in message -> "too_many_requests"
        status != null -> "http:status_$status"
        "HTTP error" in message -> "http:unreachable"
        "Cloudkit error" in message -> "cloudkit_error"
        "MMCS GET failed" in message -> "file_refused"
        else -> joinReason(error)
    }
}

internal suspend fun historyPage(
    handle: SharedPushStateHandle, handles: List<String>, kind: String, cursor: String?
): Map<String, Any?> {
    val token = cursor?.let { Base64.getDecoder().decode(it) }
    val (items, state, next) = when (kind) {
        "history-chats" -> syncCloudChats(handle, token).let { page ->
            Triple(page.items.values.mapNotNull { it?.historyChat(handles) }, page.state, page.token) }
        "history-messages" -> syncCloudMessages(handle, token).let { page ->
            Triple(page.items.values.mapNotNull { it?.historyMessage() }, page.state, page.token) }
        else -> syncCloudAttachments(handle, token).let { page ->
            Triple(page.items.mapNotNull { (record, item) -> item?.historyAttachment(record) }, page.state, page.token) }
    }
    val more = state != 3
    if (more) check(next.isNotEmpty() && !next.contentEquals(token))
    val latest = if (next.isEmpty()) JSONObject.NULL else Base64.getEncoder().encodeToString(next)
    return mapOf("items" to items, "next" to if (more) latest else JSONObject.NULL, "token" to latest)
}
