import com.localob.messaging.backend.rust.*
import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.security.SecureRandom

fun main() {
    val peer = "friend@example.invalid"
    val me = "mailto:me@example.invalid"
    val group = CloudChat(43, 0, 0, 3, "chat42", "TEAM", "iMessage", "", null,
        listOf(CloudParticipant(me), CloudParticipant(peer), CloudParticipant("other@example.invalid")),
        CloudProp001(0u), 0, me, "groupGuid", null, null, null, false)
    val chat = checkNotNull(group.historyChat(listOf(me)))
    check(chat["id"] == "group:team")
    check((chat["members"] as List<*>).size == 2)
    check(chat["own"] == me && chat["group_id"] == null)
    val exact = "0A1B2C3D-0000-4000-8000-000000000009"
    val numbered = group.copy(groupId = exact, lastAddressedHandle = "+15550100009").historyChat(listOf(me))!!
    check(numbered["id"] == "group:${exact.lowercase()}" && numbered["group_id"] == exact && numbered["own"] == "tel:+15550100009")
    val renumbered = group.copy(groupId = exact, originalGroupId = "first", properties = CloudChatProperties(null, null, null, null, null, null,
        listOf("second", exact, "first", ""), null, null)).historyChat(listOf(me))!!
    check(renumbered["keys"] == listOf("chat42", "groupGuid", exact) && renumbered["old_keys"] == listOf("first", "second"))
    val alone = group.copy(chatIdentifier = "", participants = listOf(CloudParticipant(me))).historyChat(listOf(me))!!
    check(alone["id"] == "group:team" && alone["members"] == emptyList<String>())
    check(group.copy(chatIdentifier = "", groupId = "").historyChat(listOf(me)) == null)
    val business = "urn:biz:0a1b2c3d"
    val shop = group.copy(style = 45, chatIdentifier = business, participants = listOf(CloudParticipant(business))).historyChat(listOf(me))!!
    check(shop["id"] == business && shop["members"] == listOf(business) && business in shop["keys"] as List<*>)
    check(ConversationData(listOf(me, peer, "other"), null, "group", null).isGroupChat())
    check(ConversationData(listOf(me, peer), "Title", "group", null).isGroupChat())
    check(!ConversationData(listOf(me, peer), null, "direct", null).isGroupChat())

    val caption = "a".repeat(6)
    val proto = MessageProto(1u, null, caption, null, null, null, null, null, null, null, null, null,
        null, null, null, null, null)
    val body = CloudMessageBody.Message(false, proto, null, null, null)
    val row = CloudMessage(null, 0, "iMessage;-;$peer", peer, 0, "", 4, "out", "iMessage", body)
    check(row.historyMessage()!!["time"] == "2001-01-01T00:00:00Z")
    check(row.historyMessage()!!["sender"] == "me")
    check(row.historyMessage()!!["service"] == "imessage")
    check(row.copy(chatId = "iMessage;-;$business", sender = business, flags = 0).historyMessage()!!["sender"] == business)
    check(row.copy(sender = "", flags = 0).historyMessage() == null)
    check(row.historyMessage()!!["kind"] == "message")
    check(row.copy(service = "SMS").historyMessage()!!["service"] == "sms")
    check(row.copy(service = "", chatId = "SMS;-;$peer").historyMessage()!!["service"] == "sms")
    check(row.copy(service = "").historyMessage()!!["service"] == "imessage")
    check(row.copy(message = body.copy(reaction = true)).historyMessage() == null)
    check(group.copy(serviceName = "SMS").historyChat(listOf(me))!!["service"] == "sms")

    val liked = row.copy(message = body.copy(proto = proto.copy(associatedMessageType = 2001u,
        associatedMessageGuid = "p:0/target"))).historyMessage()!!
    check(liked["kind"] == "reaction" && liked["reaction"] == "like" && liked["reply_to"] == "target" && liked["part"] == 0)
    val second = row.copy(message = body.copy(proto = proto.copy(associatedMessageType = 2000u,
        associatedMessageGuid = "p:2/target"))).historyMessage()!!
    check(second["reaction"] == "love" && second["part"] == 2)
    val removed = row.copy(message = body.copy(reaction = true, proto = proto.copy(associatedMessageType = 3006u,
        associatedMessageGuid = "bp:target"), proto4 = MessageProto4(associatedMessageEmoji = "x"))).historyMessage()!!
    check(removed["reaction"] == "-x" && removed["reply_to"] == "target")
    check(reactionName(2000, null) == "love" && reactionName(3005, null) == "-question")
    check(reactionName(2007, null) == "sticker" && reactionName(2006, "") == null && reactionName(0, null) == null)
    val reply = row.copy(message = body.copy(proto2 = MessageProto2(reply = "r:0:0:origin"))).historyMessage()!!
    check(reply["reply_to"] == "origin")

    val renamed = row.copy(message = CloudMessageBody.TitleChange(GroupTitleChange(groupTitle = "Trip"))).historyMessage()!!
    check(renamed["kind"] == "event" && renamed["event"] == "rename_message" && (renamed["data"] as Map<*, *>)["name"] == "Trip")
    val added = row.copy(message = CloudMessageBody.Participants(
        ParticipantChange(participantChangeType = 0, otherHandle = peer), ExtraSummaryInfo())).historyMessage()!!
    check(added["event"] == "change_participants" && (added["data"] as Map<*, *>)["added"] == listOf("mailto:$peer"))

    fun mapped(text: String, data: ByteArray? = null) =
        row.copy(message = body.copy(proto = proto.copy(text = text, attributedBody = data))).historyMessage()
    check(mapped("\uFFFC") == null)
    check(mapped("\uFFFC$caption")!!["text"] == caption)
    val file = AttributedRun(1u, "file", 0, null, null, null, null, null, null, null, null)
    val words = file.copy(length = caption.length.toUInt(), attachmentGuid = null, messagePart = 1)
    val rich = encodeAttributedBody(AttributedBody("\uFFFC$caption", listOf(file, words)), false)
    check(mapped("", rich)!!["text"] == caption)
    val attachment = encodeAttributedBody(AttributedBody("\uFFFC", listOf(file)), false)
    val photo = mapped("", attachment)!!
    check(photo["text"] == null && photo["files"] == listOf(mapOf("id" to "file", "part" to 0)))
    check(mapped("", rich)!!["files"] == listOf(mapOf("id" to "file", "part" to 0)))

    val meta = AttachmentMeta(mimeType = "image/jpeg", startDate = 0, totalBytes = 5, transferState = 5, isSticker = false,
        guid = "file", hideAttachment = false, userInfo = null, filename = "~/Library/Messages/a/IMG_1.jpeg",
        extras = null, isOutgoing = false, transferName = "", version = 1, uti = "public.jpeg", createdDate = 0,
        pathc = null, md5 = null)
    val described = CloudAttachment(meta).historyAttachment("record")!!
    check(described["record"] == "record" && described["id"] == "file" && described["name"] == "IMG_1.jpeg")
    check(described["mime"] == "image/jpeg" && described["size"] == 5L && described["md5"] == null)
    check(CloudAttachment(meta.copy(md5 = "0A1B2C3D4E5F6071")).historyAttachment("record")!!["md5"] == "0A1B2C3D4E5F6071")
    check(CloudAttachment(meta.copy(guid = "")).historyAttachment("record") == null)

    val codes = (1..200).map { newDevicePasscode(SecureRandom()) }
    check(codes.all { it.length == 6 && it.all(Char::isDigit) } && codes.toSet().size > 1)
    val state = Files.createTempDirectory("keychain").toFile()
    try {
        val saved = File(state, PASSCODE_FILE)
        stagePasscode(state.path, "012345")
        reconcilePasscode(state.path, false)
        check(!saved.exists())
        reconcilePasscode(state.path, true)
        check(saved.readText() == "012345\n")
        stagePasscode(state.path, "123456")
        reconcilePasscode(state.path, true)
        check(saved.readText() == "012345\n")
        confirmPasscode(state.path)
        check(saved.readText() == "123456\n")
        check(PosixFilePermissions.toString(Files.getPosixFilePermissions(saved.toPath())) == "rw-------")
        check(state.list()!!.toList() == listOf(PASSCODE_FILE))
        check(recordedJoin(state.path).isEmpty())
        recordJoin(state.path, JoinOutcome("needs_unlock", "circle_over", "circle"))
        check(recordedJoin(state.path) == mapOf("reason" to "circle_over", "via" to "circle"))
        check(PosixFilePermissions.toString(Files.getPosixFilePermissions(File(state, JOIN_FILE).toPath())) == "rw-------")
        check(JoinOutcome("needs_unlock", "circle_over", "circle").fields() ==
            mapOf("keychain" to "needs_unlock", "keychain_reason" to "circle_over", "keychain_via" to "circle"))
    } finally {
        state.deleteRecursively()
    }
    check(keychainError(Exception("Credential is not verified")) == "wrong_passcode")
    check(keychainError(Exception("Token missing")) == "keychain_token_missing")
    check(keychainError(Exception("Circle is over!")) == "keychain_proximity")
    check(keychainError(Exception()) == "keychain_failed")
    check(joinReason(Exception("Circle is over! +15551234567")) == "circle_over")
    check(joinReason(Exception("Token missing")) == "token_missing")
    check(joinReason(Exception("Credential is not verified")) == "credential_not_verified")
    check(joinReason(IllegalStateException("secret detail")) == "exception:IllegalStateException")
    val secret = "0A1B-record https://files.example.invalid/key"
    for ((message, reason) in mapOf(
        "No record found? $secret" to "no_record", "No Asset!" to "no_asset", "No bundled asset!" to "no_asset",
        "PCS key failed: $secret" to "no_key", "Ford chunk has no key! $secret" to "file_format",
        "task 57 panicked with message \"called `Result::unwrap()` on an `Err` value: $secret\"" to "file_format",
        "HTTP status client error (404 Not Found) for url ($secret)" to "http:status_404",
        "Response error 503 Service Unavailable" to "http:status_503", "HTTP error: $secret" to "http:unreachable",
        "Cloudkit error $secret" to "cloudkit_error", "MMCS GET failed Some($secret)" to "file_refused",
        "Too many requests!" to "too_many_requests", "410 $secret" to "exception:IllegalStateException"
    )) check(downloadReason(IllegalStateException(message)) == reason) { reason }
}
