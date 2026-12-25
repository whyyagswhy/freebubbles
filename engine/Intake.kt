import com.google.i18n.phonenumbers.NumberParseException
import com.google.i18n.phonenumbers.PhoneNumberUtil
import com.localob.messaging.backend.rust.*
import org.json.JSONObject
import java.time.Instant
import java.util.Base64
import java.util.UUID

internal fun MessageInst.intakeFrame(handles: List<String>): Map<String, Any?>? {
    val sender = sender ?: return null
    val participants = conversation?.participants.orEmpty()
    val peers = (participants + sender).distinct().filterNot { it in handles }.sorted()
    val members = peers.ifEmpty { listOf(participants.firstOrNull() ?: sender) }
    val own = sender.takeIf { it in handles } ?: certifiedContext?.target?.takeIf { it in handles }
        ?: participants.firstOrNull { it in handles }
    val time = Instant.ofEpochMilli(sentTimestamp.toLong())
    val envelope = mapOf(
        "id" to id, "members" to members, "sender" to if (sender in handles) "me" else sender,
        "time" to time.toString(), "title" to conversation?.cvName,
        "isGroup" to (conversation?.isGroupChat() == true), "conversation" to conversation?.senderGuid, "own" to own)
    return envelope + when (val body = message) {
        is PushChatMessage.ChangeParticipants -> mapOf("event" to "change_participants",
            "participants" to body.v1.newParticipants, "group_version" to body.v1.groupVersion.jsonNumber())
        is PushChatMessage.Delivered -> mapOf("event" to "delivered")
        is PushChatMessage.Edit -> mapOf("event" to "edit", "target" to body.v1.tuuid,
            "part" to body.v1.editPart.jsonNumber(), "parts" to body.v1.newParts.map { it.partJson() })
        is PushChatMessage.EnableMessagesIniCloud -> mapOf("event" to "enable_messages_ini_cloud", "enabled" to body.v1)
        is PushChatMessage.EnableSmsActivation -> mapOf("event" to "enable_sms_activation", "enabled" to body.v1,
            "verification_failed" to true.takeIf { verificationFailed })
        is PushChatMessage.Error -> mapOf("event" to "error", "target" to body.v1.forUuid,
            "status" to body.v1.status.jsonNumber(), "reason" to body.v1.statusStr)
        is PushChatMessage.IconChange -> mapOf("event" to "icon_change", "removed" to (body.v1.file == null),
            "group_version" to body.v1.groupVersion.jsonNumber())
        PushChatMessage.MarkUnread -> mapOf("event" to "mark_unread")
        is PushChatMessage.Message -> body.v1.messageJson(verificationFailed)
        is PushChatMessage.MessageReadOnDevice -> mapOf("event" to "message_read_on_device")
        is PushChatMessage.MoveToRecycleBin -> mapOf("event" to "move_to_recycle_bin") + body.v1.target.deleteJson()
        PushChatMessage.NotifyAnyways -> mapOf("event" to "notify_anyways")
        PushChatMessage.PeerCacheInvalidate -> mapOf("event" to "peer_cache_invalidate")
        is PushChatMessage.PermanentDelete -> mapOf("event" to "permanent_delete",
            "scheduled" to body.v1.isScheduled) + body.v1.target.deleteJson()
        is PushChatMessage.React -> body.v2.reactionJson()
        is PushChatMessage.Read -> mapOf("event" to "read")
        is PushChatMessage.RecoverChat -> mapOf("event" to "recover_chat", "chat" to body.v1.chatJson())
        PushChatMessage.RecoverProfile -> mapOf("event" to "recover_profile")
        is PushChatMessage.RenameMessage -> mapOf("event" to "rename_message", "name" to body.v1.newName)
        is PushChatMessage.SetTranscriptBackground -> mapOf("event" to "set_transcript_background",
            "removed" to when (val background = body.v1) {
                is SetTranscriptBackgroundMessage.Remove -> background.remove
                is SetTranscriptBackgroundMessage.Set -> false
            })
        is PushChatMessage.ShareProfile -> mapOf("event" to "share_profile")
        is PushChatMessage.SmsConfirmSent -> mapOf("event" to "sms_confirm_sent", "ok" to (body.v1 != null),
            "verification_failed" to true.takeIf { verificationFailed })
        is PushChatMessage.SmsReachabilityQuery, is PushChatMessage.SmsReachabilityResponse -> return null
        is PushChatMessage.Typing -> mapOf("event" to "typing", "typing" to body.v1, "app" to body.v2?.bundleId)
        PushChatMessage.Unschedule -> mapOf("event" to "unschedule")
        is PushChatMessage.Unsend -> mapOf("event" to "unsend", "target" to body.v1.tuuid,
            "part" to body.v1.editPart.jsonNumber())
        is PushChatMessage.UpdateExtension -> mapOf("event" to "update_extension", "target" to body.v1.forUuid)
        is PushChatMessage.UpdateProfile -> mapOf("event" to "update_profile")
        is PushChatMessage.UpdateProfileSharing -> mapOf("event" to "update_profile_sharing")
    }
}

private fun NormalMessage.messageJson(verificationFailed: Boolean): Map<String, Any?> = mapOf(
    "event" to "message", "parts" to parts.map { it.partJson() },
    "effect" to effect, "subject" to subject, "reply_to" to replyGuid, "reply_part" to replyPart,
    "app" to app?.let { mapOf("name" to it.name, "bundle_id" to it.bundleId) },
    "voice" to true.takeIf { voice }, "scheduled" to scheduled?.takeIf { it.schedule }?.ms?.jsonNumber(),
    "verification_failed" to true.takeIf { verificationFailed }) + when (val type = service) {
        MessageType.IMessage -> mapOf("service" to "imessage")
        is MessageType.Sms -> mapOf("service" to "sms", "sms" to mapOf(
            "is_phone" to type.isPhone, "using_number" to type.usingNumber, "from_handle" to type.fromHandle))
    }

private fun ReactMessage.reactionJson(): Map<String, Any?> =
    mapOf("event" to "react", "target" to toUuid, "part" to toPart?.jsonNumber()) + when (val type = reaction) {
        is ReactMessageType.Extension -> mapOf("reaction" to "extension", "enable" to true, "app" to type.spec.bundleId)
        is ReactMessageType.React -> {
            val name = when (type.reaction) {
                Reaction.Heart -> "heart"
                Reaction.Like -> "like"
                Reaction.Dislike -> "dislike"
                Reaction.Laugh -> "laugh"
                Reaction.Emphasize -> "emphasize"
                Reaction.Question -> "question"
                is Reaction.Emoji -> "emoji"
                is Reaction.Sticker -> "sticker"
            }
            mapOf("reaction" to name, "enable" to type.enable, "emoji" to (type.reaction as? Reaction.Emoji)?.v1)
        }
    }

private fun DeleteTarget.deleteJson(): Map<String, Any?> = when (this) {
    is DeleteTarget.Chat -> mapOf("chat" to v1.chatJson())
    is DeleteTarget.Messages -> mapOf("messages" to v1)
}

private fun OperatedChat.chatJson(): Map<String, Any?> =
    mapOf("participants" to participants, "group_id" to groupId, "guid" to guid)

internal fun IndexedMessagePart.partJson(): Map<String, Any?> =
    mapOf("idx" to idx?.jsonNumber()) + when (val body = part) {
        is MessagePart.Text -> mapOf("type" to "text", "text" to body.v1) + when (val format = body.v2) {
            is TextFormat.Effect -> mapOf("animation" to format.v1.name.lowercase())
            is TextFormat.Flags -> mapOf("format" to format.v1.flagNames().takeIf { it.isNotEmpty() })
        }
        is MessagePart.Mention -> mapOf("type" to "mention", "handle" to body.v1, "text" to body.v2)
        is MessagePart.Object -> mapOf("type" to "object", "object" to body.v1)
        is MessagePart.Attachment -> body.v1.attachmentJson()
    }

private fun TextFlags.flagNames(): List<String> = buildList {
    if (bold) add("bold")
    if (italic) add("italic")
    if (underline) add("underline")
    if (strikethrough) add("strikethrough")
}

private fun MessageAttachment.attachmentJson(): Map<String, Any?> {
    val encoder = Base64.getEncoder()
    val (size, source) = when (val data = aType) {
        is AttachmentType.Inline -> data.v1.size to mapOf("inline" to encoder.encodeToString(data.v1))
        is AttachmentType.Mmcs -> data.v1.sumOf { it.size }.jsonNumber() to mapOf("mmcs" to data.v1.map {
            mapOf("signature" to encoder.encodeToString(it.signature), "object" to it.`object`,
                "url" to it.url, "key" to encoder.encodeToString(it.key), "size" to it.size.jsonNumber())
        })
    }
    return mapOf("type" to "attachment", "name" to name, "mime" to mime, "uti" to utiType,
        "size" to size, "iris" to true.takeIf { iris }, "source" to source)
}

private fun ULong.jsonNumber(): Number =
    if (this <= Long.MAX_VALUE.toULong()) toLong() else toString().toBigInteger()

internal fun JSONObject.stringOrNull(name: String): String? =
    if (isNull(name)) null else requireNotNull(opt(name) as? String)

internal fun mmcsFromJson(file: JSONObject): MmcsFile {
    val decoder = Base64.getDecoder()
    return MmcsFile(decoder.decode(requireNotNull(file.stringOrNull("signature"))), requireNotNull(file.stringOrNull("object")),
        requireNotNull(file.stringOrNull("url")), decoder.decode(requireNotNull(file.stringOrNull("key"))),
        requireNotNull(requireNotNull(file.opt("size") as? Number).toString().toULongOrNull()))
}

internal fun partFromJson(part: JSONObject, uploads: (String) -> MessageAttachment? = { null }): IndexedMessagePart {
    val idx = if (part.isNull("idx")) null else {
        val number = requireNotNull(part.opt("idx") as? Number)
        requireNotNull(number.toString().toULongOrNull())
    }
    val body = when (part.opt("type")) {
        "text" -> MessagePart.Text(requireNotNull(part.stringOrNull("text")), part.textFormat())
        "mention" -> MessagePart.Mention(requireNotNull(part.stringOrNull("handle")), requireNotNull(part.stringOrNull("text")))
        "attachment" -> {
            val uploaded = requireNotNull(uploads(requireNotNull(part.stringOrNull("upload"))))
            MessagePart.Attachment(if (idx == null) uploaded else uploaded.copy(part = idx))
        }
        else -> throw IllegalArgumentException("Unsupported part type")
    }
    return IndexedMessagePart(body, idx, null)
}

private fun JSONObject.textFormat(): TextFormat {
    val flags = if (isNull("format")) emptySet() else {
        val format = requireNotNull(optJSONArray("format"))
        (0 until format.length()).map { requireNotNull(format.opt(it) as? String) }.toSet()
    }
    val animation = stringOrNull("animation")
    if (animation != null) {
        require(flags.isEmpty())
        return TextFormat.Effect(requireNotNull(TextEffect.entries.find { it.name.lowercase() == animation }))
    }
    require(setOf("bold", "italic", "underline", "strikethrough").containsAll(flags))
    return TextFormat.Flags(TextFlags("bold" in flags, "italic" in flags, "underline" in flags, "strikethrough" in flags))
}

internal class Uploads(private val limit: Int = 64) {
    private val held = object : LinkedHashMap<String, MessageAttachment>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, MessageAttachment>) = size > limit
    }

    fun hold(attachment: MessageAttachment): String = UUID.randomUUID().toString().also { held[it] = attachment }

    fun take(token: String): MessageAttachment? = held.remove(token)
}

internal fun pushParticipants(request: JSONObject): List<String> {
    val participants = requireNotNull(request.optJSONArray("participants"))
    return (0 until participants.length()).map { requireNotNull(participants.opt(it) as? String) }
}

private val phones = PhoneNumberUtil.getInstance()

private fun parsePhone(number: String, region: String?) =
    try { phones.parse(number, region) } catch (_: NumberParseException) { null }

// Contacts are often saved the way they are dialled at home, so the owner's own numbers say which country is meant, if they agree.
internal fun phoneRegion(handles: List<String>): String? = handles.filter { it.startsWith("tel:") }
    .mapNotNull { parsePhone(it.removePrefix("tel:"), null) }
    .takeIf { own -> own.distinctBy { it.countryCode }.size == 1 }?.firstNotNullOfOrNull(phones::getRegionCodeForNumber)

internal fun phoneHandle(number: String, region: String?): String? {
    val parsed = parsePhone(number, region)?.takeIf(phones::isValidNumber)
    val digits = parsed?.let { phones.format(it, PhoneNumberUtil.PhoneNumberFormat.E164) } ?: number.filter { it.isDigit() || it == '+' }
    return digits.takeIf { it.isNotEmpty() }?.let { "tel:$it" }
}

internal val groupIdShape = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

private fun JSONObject.service(): String = stringOrNull("service") ?: "imessage"

private fun IndexedMessagePart.isPlainText(): Boolean {
    val text = part as? MessagePart.Text ?: return false
    val format = text.v2 as? TextFormat.Flags ?: return false
    return !format.v1.bold && !format.v1.italic && !format.v1.underline && !format.v1.strikethrough
}

internal fun pushMessage(
    request: JSONObject,
    participants: List<String> = pushParticipants(request),
    sender: String? = null,
    uploads: (String) -> MessageAttachment? = { null }
): PushChatMessage {
    require(participants.isNotEmpty() && participants.all { it.startsWith("tel:") || it.startsWith("mailto:") })
    return when (request.opt("kind")) {
        "message" -> {
            val array = requireNotNull(request.optJSONArray("parts"))
            val parts = (0 until array.length()).map { partFromJson(requireNotNull(array.optJSONObject(it)), uploads) }
            require(parts.any { (it.part as? MessagePart.Text)?.v1?.isNotBlank() == true || it.part is MessagePart.Attachment })
            val effect = request.stringOrNull("effect")
            val replyGuid = request.stringOrNull("reply_to")
            val subject = request.stringOrNull("subject")
            val service = when (request.service()) {
                "imessage" -> MessageType.IMessage
                "sms" -> {
                    require(participants.all { it.startsWith("tel:") } && parts.all { it.isPlainText() || it.part is MessagePart.Attachment })
                    require(effect == null && replyGuid == null && subject == null)
                    MessageType.Sms(false, requireNotNull(sender), null, false)
                }
                else -> throw IllegalArgumentException("Unsupported service")
            }
            PushChatMessage.Message(NormalMessage(
                parts, effect, replyGuid, request.stringOrNull("reply_part"),
                service, subject, null, null, false, null, null))
        }
        "react" -> {
            val part = if (request.isNull("part")) 0uL else
                requireNotNull((request.opt("part") as? Number)?.toString()?.toULongOrNull())
            val enable = if (request.isNull("enable")) true else requireNotNull(request.opt("enable") as? Boolean)
            val emoji = request.stringOrNull("emoji")
            val reaction = when (request.stringOrNull("reaction")) {
                "heart" -> Reaction.Heart
                "like" -> Reaction.Like
                "dislike" -> Reaction.Dislike
                "laugh" -> Reaction.Laugh
                "emphasize" -> Reaction.Emphasize
                "question" -> Reaction.Question
                "emoji" -> Reaction.Emoji(requireNotNull(emoji?.takeIf { it.isNotBlank() }))
                else -> throw IllegalArgumentException("Unsupported reaction")
            }
            require(emoji == null || reaction is Reaction.Emoji)
            PushChatMessage.React(MessageType.IMessage, ReactMessage(requireNotNull(request.stringOrNull("target")?.takeIf { it.isNotEmpty() }),
                part, false, ReactMessageType.React(reaction, enable), request.stringOrNull("text") ?: "", null))
        }
        "read" -> {
            require(!request.stringOrNull("target").isNullOrEmpty())
            PushChatMessage.Read(false)
        }
        "typing" -> PushChatMessage.Typing(requireNotNull(request.opt("typing") as? Boolean), null)
        else -> throw IllegalArgumentException("Unsupported push kind")
    }
}

internal fun PushChatMessage.awaitsConfirmation(): Boolean = this is PushChatMessage.Message || this is PushChatMessage.React

internal fun pushId(request: JSONObject, message: PushChatMessage): String =
    if (message is PushChatMessage.Read) requireNotNull(request.stringOrNull("target"))
    else request.stringOrNull("uuid")?.uppercase()?.takeIf { groupIdShape.matches(it.lowercase()) } ?: UUID.randomUUID().toString().uppercase()

internal fun pushConversation(request: JSONObject, participants: List<String>, handles: List<String>, sender: String): ConversationData {
    val name = request.stringOrNull("group_name")?.trim()?.takeIf { it.isNotEmpty() }
    val id = request.stringOrNull("group_id")
    require(id == null || groupIdShape.matches(id.lowercase()))
    if (participants.size == 1 && name == null && id == null) return ConversationData(participants, null, null, null)
    require(participants.distinct().size == participants.size && participants.none { it in handles })
    if (request.service() == "sms") {
        require(name == null && id == null)
        return ConversationData(participants + sender, null, null, null)
    }
    return ConversationData(participants + sender, name, id ?: UUID.randomUUID().toString().uppercase(), null)
}
