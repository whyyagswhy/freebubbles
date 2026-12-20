import com.localob.messaging.backend.rust.*

fun main() {
    val peer = "friend@example.invalid"
    val me = "mailto:me@example.invalid"
    val group = CloudChat(43, 0, 0, 3, "chat42", "TEAM", "iMessage", "", null,
        listOf(CloudParticipant(me), CloudParticipant(peer), CloudParticipant("other@example.invalid")),
        CloudProp001(0u), 0, me, "groupGuid", null, null, null, false)
    val chat = checkNotNull(group.historyChat(listOf(me)))
    check(chat["id"] == "group:team")
    check((chat["members"] as List<*>).size == 2)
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
    check(row.copy(service = "SMS").historyMessage() == null)
    check(row.copy(chatId = "SMS;-;$peer").historyMessage() == null)
    check(row.copy(service = "").historyMessage() != null)
    check(row.copy(message = body.copy(reaction = true)).historyMessage() == null)

    fun mapped(text: String, data: ByteArray? = null) =
        row.copy(message = body.copy(proto = proto.copy(text = text, attributedBody = data))).historyMessage()
    check(mapped("\uFFFC") == null)
    check(mapped("\uFFFC$caption")!!["text"] == caption)
    val file = AttributedRun(1u, "file", 0, null, null, null, null, null, null, null, null)
    val words = file.copy(length = caption.length.toUInt(), attachmentGuid = null, messagePart = 1)
    val rich = encodeAttributedBody(AttributedBody("\uFFFC$caption", listOf(file, words)), false)
    check(mapped("", rich)!!["text"] == caption)
    val attachment = encodeAttributedBody(AttributedBody("\uFFFC", listOf(file)), false)
    check(mapped("", attachment) == null)
}
