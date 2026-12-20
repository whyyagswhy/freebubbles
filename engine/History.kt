import com.localob.messaging.backend.rust.*
import org.json.JSONObject
import java.time.Instant
import java.util.Base64

private fun address(value: String): String? {
    val raw = value.trim().removePrefix("mailto:").removePrefix("tel:")
    return when {
        '@' in raw -> "mailto:${raw.lowercase()}"
        raw.removePrefix("+").let { it.isNotEmpty() && it.all(Char::isDigit) } -> "tel:$raw"
        else -> null
    }
}

internal fun CloudChat.historyChat(handles: List<String>): Map<String, Any?>? {
    if (serviceName != "iMessage" || chatIdentifier.isBlank()) return null
    val peers = participants.mapNotNull { address(it.uri) }.distinct().sorted()
    val group = style == 43L || chatIdentifier.startsWith("chat") && '@' !in chatIdentifier
    val members = if (group) peers.filterNot { it in handles }
        else listOf(address(chatIdentifier) ?: peers.singleOrNull() ?: return null)
    if (members.isEmpty()) return null
    val id = if (group) "group:${groupId.ifBlank { chatIdentifier }.lowercase()}" else members.single()
    return mapOf("id" to id, "members" to members, "title" to displayName,
        "keys" to listOf(chatIdentifier, guid, groupId, originalGroupId).filter { it.isNotBlank() }.distinct())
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

internal fun CloudMessage.historyMessage(): Map<String, Any?>? {
    val body = message as? CloudMessageBody.Message ?: return null
    if (body.reaction || guid.isBlank() || guid.startsWith("temp-")) return null
    val parts = chatId.split(';', limit = 3)
    if (parts.size == 3 && parts.first() != "iMessage") return null
    val services = listOfNotNull(service, body.proto4?.service).filterNot { it.isBlank() }
    if (services.any { it != "iMessage" } || (services.isEmpty() && parts.size != 3)) return null
    val key = parts.last().ifBlank { return null }
    val from = if (flags and 4L != 0L) "me" else address(sender) ?: return null
    val raw = body.proto.attributedBody?.let { runCatching { decodeAttributedBody(it).plainText() }.getOrNull() }
        ?: body.proto.text ?: return null
    val text = raw.replace("\uFFFC", "").takeUnless { it.isBlank() } ?: return null
    val sent = Instant.ofEpochMilli(978307200000L + time / 1_000_000L)
    val direct = if (parts.size == 3 && parts[1] == "-") address(key) else null
    return mapOf("id" to guid, "chat" to key, "direct" to direct, "sender" to from,
        "time" to sent.toString(), "text" to text)
}

internal suspend fun historyPage(
    handle: SharedPushStateHandle, handles: List<String>, chats: Boolean, cursor: String?
): Map<String, Any?> {
    val token = cursor?.let { Base64.getDecoder().decode(it) }
    val (items, state, next) = if (chats) {
        val page = syncCloudChats(handle, token)
        Triple(page.items.values.mapNotNull { it?.historyChat(handles) }, page.state, page.token)
    } else {
        val page = syncCloudMessages(handle, token)
        Triple(page.items.values.mapNotNull { it?.historyMessage() }, page.state, page.token)
    }
    val more = state != 3
    if (more) check(next.isNotEmpty() && !next.contentEquals(token))
    return mapOf("items" to items, "next" to if (more) Base64.getEncoder().encodeToString(next) else JSONObject.NULL)
}
