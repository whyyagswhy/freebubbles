import com.localob.messaging.backend.rust.*
import org.json.JSONObject

private const val ME = "mailto:me@example.invalid"
private const val PEER = "mailto:friend@example.invalid"
private const val PHONE = "tel:+15550100001"

fun main() {
    val conversation = ConversationData(listOf(PHONE, ME, PEER, PHONE), "Team", "GROUP", null)
    val receipt = MessageInst("TARGET", PEER, conversation, PushChatMessage.Delivered,
        1_797_889_000_123uL, null, false, false, null)
    val envelope = JSONObject("""
        {"id":"TARGET","sender":"$PEER","members":["$PEER","$PHONE"],"title":"Team",
         "isGroup":true,"conversation":"GROUP","time":"2026-12-21T21:36:40.123Z","own":"$ME"}
    """.trimIndent())
    fun assertFrame(message: PushChatMessage, expected: String) {
        val payload = JSONObject(expected)
        val frame = JSONObject(checkNotNull(receipt.copy(message = message).intakeFrame(listOf(ME))))
        val wanted = JSONObject(envelope.toString())
        for (key in payload.keys()) wanted.put(key, payload.get(key))
        check(frame.similar(wanted)) { "expected $wanted, got $frame" }
    }

    val bold = IndexedMessagePart(MessagePart.Text("Hello", TextFormat.Flags(TextFlags(true, false, false, false))), 0u, null)
    val animated = IndexedMessagePart(MessagePart.Text("!", TextFormat.Effect(TextEffect.BLOOM)), 1u, null)
    val mention = IndexedMessagePart(MessagePart.Mention(PEER, "Friend"), 2u, null)
    val mmcs = listOf(
        MmcsFile(byteArrayOf(1, 2), "one", "https://example.invalid/one", byteArrayOf(3), 5u),
        MmcsFile(byteArrayOf(4), "two", "https://example.invalid/two", byteArrayOf(5, 6), 7u))
    val remote = MessageAttachment(AttachmentType.Mmcs(mmcs), 3u, "public.data",
        "application/octet-stream", "file.bin", true)
    val inline = MessageAttachment(AttachmentType.Inline(byteArrayOf(7, 8, 9)), 4u, "public.data",
        "application/octet-stream", "inline.bin", false)
    val parts = listOf(bold, animated, mention, IndexedMessagePart(MessagePart.Attachment(remote), 3u, null),
        IndexedMessagePart(MessagePart.Attachment(inline), 4u, null))
    val normal = NormalMessage(parts, "raw-effect", "REPLY", "1:2", MessageType.Sms(true, PHONE, PEER),
        "Subject", null, null, true, ScheduleMode(12345u, true), null)
    assertFrame(PushChatMessage.Message(normal), """
        {"event":"message","service":"sms","sms":{"is_phone":true,"using_number":"$PHONE","from_handle":"$PEER"},
         "effect":"raw-effect","subject":"Subject","reply_to":"REPLY","reply_part":"1:2","voice":true,"scheduled":12345,
         "parts":[
           {"type":"text","idx":0,"text":"Hello","format":["bold"]},
           {"type":"text","idx":1,"text":"!","animation":"bloom"},
           {"type":"mention","idx":2,"handle":"$PEER","text":"Friend"},
           {"type":"attachment","idx":3,"name":"file.bin","mime":"application/octet-stream","uti":"public.data",
            "size":12,"iris":true,"source":{"mmcs":[
              {"signature":"AQI=","object":"one","url":"https://example.invalid/one","key":"Aw==","size":5},
              {"signature":"BA==","object":"two","url":"https://example.invalid/two","key":"BQY=","size":7}]}},
           {"type":"attachment","idx":4,"name":"inline.bin","mime":"application/octet-stream","uti":"public.data",
            "size":3,"source":{"inline":"BwgJ"}}
         ]}
    """.trimIndent())
    val self = receipt.copy(sender = ME, message = PushChatMessage.Message(normal), verificationFailed = true)
    val selfFrame = JSONObject(checkNotNull(self.intakeFrame(listOf(ME))))
    check(selfFrame.getString("sender") == "me" && selfFrame.getBoolean("verification_failed"))
    check(self.copy(sender = null).intakeFrame(listOf(ME)) == null)
    val both = listOf(ME, PHONE)
    check(receipt.intakeFrame(both)!!["own"] == PHONE)
    check(self.intakeFrame(both)!!["own"] == ME)
    val addressed = CertifiedContext(1u, byteArrayOf(), PEER, ME, byteArrayOf(), byteArrayOf())
    check(receipt.copy(certifiedContext = addressed).intakeFrame(both)!!["own"] == ME)
    val selfChat = self.copy(conversation = ConversationData(listOf(ME), null, null, null))
    val selfChatFrame = JSONObject(checkNotNull(selfChat.intakeFrame(listOf(ME))))
    check(selfChatFrame.getJSONArray("members").getString(0) == ME)
    check(!selfChatFrame.getBoolean("isGroup") && !selfChatFrame.has("conversation") && !selfChatFrame.has("title"))
    check(!selfChatFrame.has("ack"))

    fun react(kind: Reaction, enable: Boolean) =
        PushChatMessage.React(ReactMessage("REACTION_TARGET", 2u, ReactMessageType.React(kind, enable), "", null))
    assertFrame(react(Reaction.Heart, true),
        """{"event":"react","target":"REACTION_TARGET","part":2,"reaction":"heart","enable":true}""")
    assertFrame(react(Reaction.Emoji("🎉"), false),
        """{"event":"react","target":"REACTION_TARGET","part":2,"reaction":"emoji","emoji":"🎉","enable":false}""")
    assertFrame(PushChatMessage.Edit(EditMessage("EDIT_TARGET", 0u, listOf(bold))),
        """{"event":"edit","target":"EDIT_TARGET","part":0,"parts":[{"type":"text","idx":0,"text":"Hello","format":["bold"]}]}""")
    assertFrame(PushChatMessage.Unsend(UnsendMessage("UNSEND_TARGET", 1u)),
        """{"event":"unsend","target":"UNSEND_TARGET","part":1}""")
    assertFrame(PushChatMessage.RenameMessage(ChatRenameMessage("New name")),
        """{"event":"rename_message","name":"New name"}""")
    assertFrame(PushChatMessage.ChangeParticipants(ChangeParticipantMessage(listOf(PHONE, ME), 3u)),
        """{"event":"change_participants","participants":["$PHONE","$ME"],"group_version":3}""")
    assertFrame(PushChatMessage.IconChange(IconChangeMessage(null, 4u)),
        """{"event":"icon_change","removed":true,"group_version":4}""")
    assertFrame(PushChatMessage.Typing(false, TypingApp("invalid.example.app", byteArrayOf(99))),
        """{"event":"typing","typing":false,"app":"invalid.example.app"}""")
    assertFrame(PushChatMessage.EnableSmsActivation(true), """{"event":"enable_sms_activation","enabled":true}""")
    check(receipt.copy(message = PushChatMessage.EnableSmsActivation(true), verificationFailed = true)
        .intakeFrame(listOf(ME))?.get("verification_failed") == true)
    assertFrame(PushChatMessage.SmsConfirmSent(false), """{"event":"sms_confirm_sent","ok":false}""")
    check(receipt.copy(message = PushChatMessage.SmsConfirmSent(true), verificationFailed = true)
        .intakeFrame(listOf(ME))?.get("verification_failed") == true)
    assertFrame(PushChatMessage.Delivered, """{"event":"delivered"}""")
    assertFrame(PushChatMessage.Read, """{"event":"read"}""")
    for (kind in listOf(PushChatMessage.Delivered, PushChatMessage.Read)) {
        val report = receipt.copy(conversation = null, message = kind, certifiedContext = addressed)
        val peer = JSONObject(checkNotNull(report.intakeFrame(both)))
        check(peer.getString("sender") == PEER && peer.getJSONArray("members").toList() == listOf(PEER) && peer.getString("own") == ME)
        check(!peer.has("verification_failed") && !peer.has("conversation"))
        check(JSONObject(checkNotNull(report.copy(sender = PHONE).intakeFrame(both))).getString("sender") == "me")
        check(JSONObject(checkNotNull(report.copy(verificationFailed = true).intakeFrame(both))).getBoolean("verification_failed"))
        check(report.copy(sender = null).intakeFrame(both) == null)
    }
    assertFrame(PushChatMessage.MessageReadOnDevice, """{"event":"message_read_on_device"}""")
    assertFrame(PushChatMessage.MarkUnread, """{"event":"mark_unread"}""")
    assertFrame(PushChatMessage.Error(ErrorMessage("FAILED", 12u, "Reason")),
        """{"event":"error","target":"FAILED","status":12,"reason":"Reason"}""")
    assertFrame(PushChatMessage.MoveToRecycleBin(MoveToRecycleBinMessage(DeleteTarget.Messages(listOf("OLD")), 123u)),
        """{"event":"move_to_recycle_bin","messages":["OLD"]}""")
    val deletedChat = OperatedChat(listOf(PHONE), "GROUP", "OLD_CHAT", true, true)
    assertFrame(PushChatMessage.PermanentDelete(PermanentDeleteMessage(DeleteTarget.Chat(deletedChat), false)),
        """{"event":"permanent_delete","chat":{"participants":["$PHONE"],"group_id":"GROUP","guid":"OLD_CHAT"},"scheduled":false}""")
    assertFrame(PushChatMessage.ShareProfile(ShareProfileMessage(byteArrayOf(99), "fixture-record", null)),
        """{"event":"share_profile"}""")
    assertFrame(PushChatMessage.SetTranscriptBackground(SetTranscriptBackgroundMessage.Remove(1u, 2u, "GROUP", true)),
        """{"event":"set_transcript_background","removed":true}""")

    val requestJson = """
        {"kind":"message","participants":["$PEER"],"reply_to":"REPLY","reply_part":"0:0",
         "effect":"raw-effect","subject":"Subject",
         "parts":[{"type":"text","idx":0,"text":"Hello","format":["bold","italic"]},
                  {"type":"mention","idx":1,"handle":"$PEER","text":"Friend"},
                  {"type":"text","idx":2,"text":"!","animation":"jitter"}]}
    """.trimIndent()
    val request = JSONObject(requestJson)
    val sent = (pushMessage(request) as PushChatMessage.Message).v1
    check(sent.service == MessageType.IMessage && sent.replyGuid == "REPLY" && sent.replyPart == "0:0")
    check(sent.effect == "raw-effect" && sent.subject == "Subject")
    check(sent.app == null && sent.linkMeta == null && sent.scheduled == null && sent.embeddedProfile == null && !sent.voice)
    val inputParts = request.getJSONArray("parts")
    check(sent.parts.size == inputParts.length())
    for ((i, part) in sent.parts.withIndex()) {
        check(JSONObject(part.partJson()).similar(inputParts.getJSONObject(i)))
    }
    val sentFrame = JSONObject(checkNotNull(self.copy(message = PushChatMessage.Message(sent), verificationFailed = false)
        .intakeFrame(listOf(ME))))
    check(sentFrame.getString("service") == "imessage")
    check(listOf("sms", "app", "voice", "scheduled", "verification_failed").none { sentFrame.has(it) })

    val uploaded = MessageAttachment(AttachmentType.Mmcs(listOf(mmcs[0])), 0u, "public.png", "image/png", "map.png", false)
    val withFile = JSONObject("""
        {"kind":"message","participants":["$PEER"],
         "parts":[{"type":"attachment","idx":0,"upload":"TOKEN"},{"type":"text","idx":1,"text":"See attached"}]}
    """.trimIndent())
    val delivered = (pushMessage(withFile, pushParticipants(withFile)) { if (it == "TOKEN") uploaded else null }
        as PushChatMessage.Message).v1
    val attachmentPart = delivered.parts[0].part as MessagePart.Attachment
    check(attachmentPart.v1.name == "map.png" && attachmentPart.v1.mime == "image/png" && attachmentPart.v1.part == 0uL)
    check(attachmentPart.v1.aType is AttachmentType.Mmcs)
    val onlyFile = JSONObject(withFile.toString()).apply { getJSONArray("parts").remove(1) }
    check(pushMessage(onlyFile, pushParticipants(onlyFile)) { uploaded } is PushChatMessage.Message)
    check(runCatching { pushMessage(withFile) }.exceptionOrNull() is IllegalArgumentException)
    val uploads = Uploads()
    val abandoned = (1..200).map { uploads.hold(uploaded) }
    val fresh = (1..10).map { uploads.hold(uploaded) }
    check(abandoned.count { uploads.take(it) != null } == 54)
    check(fresh.all { uploads.take(it) == uploaded } && fresh.all { uploads.take(it) == null })
    val roundTrip = mmcsFromJson(JSONObject(
        """{"signature":"AQI=","object":"one","url":"https://example.invalid/one","key":"Aw==","size":5}"""))
    check(roundTrip.signature.contentEquals(byteArrayOf(1, 2)) && roundTrip.key.contentEquals(byteArrayOf(3)) && roundTrip.size == 5uL)

    val home = phoneRegion(listOf(ME, "tel:+14165550199"))
    check(home == "CA" && phoneRegion(listOf(ME)) == null)
    check(listOf("(416) 555-0123", "1 416 555 0123", "+1 416-555-0123", "011 1 416 555 0123").all { phoneHandle(it, home) == "tel:+14165550123" })
    check(phoneRegion(listOf("tel:+447400123456", "tel:+14165550199")) == null)
    check(phoneRegion(listOf("tel:+14165550199", "tel:+12079460958")) == "CA")
    check(phoneHandle("0171 1234567", phoneRegion(listOf("tel:+491711234567"))) == "tel:+491711234567")
    check(phoneHandle("+49 171 1234567", home) == "tel:+491711234567")
    check(phoneHandle("(416) 555-0123", null) == "tel:4165550123")
    check(phoneHandle("72345", home) == "tel:72345" && phoneHandle("555-0123", home) == "tel:5550123" && phoneHandle("n/a", home) == null)

    val smsRequest = JSONObject("""
        {"kind":"message","service":"sms","participants":["$PHONE"],"parts":[{"type":"text","idx":0,"text":"Plain"}]}
    """.trimIndent())
    val smsSent = (pushMessage(smsRequest, sender = ME) as PushChatMessage.Message).v1
    val smsType = smsSent.service as MessageType.Sms
    check(!smsType.isPhone && smsType.usingNumber == ME && smsType.fromHandle == null)
    val smsFrame = JSONObject(checkNotNull(self.copy(message = PushChatMessage.Message(smsSent), verificationFailed = false)
        .intakeFrame(listOf(ME))))
    check(smsFrame.getString("service") == "sms" && !smsFrame.getJSONObject("sms").getBoolean("is_phone"))
    fun rejectsSms(edit: JSONObject.() -> Unit, sender: String? = ME) {
        val invalid = JSONObject(smsRequest.toString()).apply(edit)
        check(runCatching { pushMessage(invalid, sender = sender) }.exceptionOrNull() is IllegalArgumentException)
    }
    rejectsSms({}, sender = null)
    for (numbers in listOf(listOf(PHONE), listOf(PHONE, "tel:+15550100002"))) {
        val mms = JSONObject(withFile.toString()).put("service", "sms").put("participants", numbers)
        val photo = (pushMessage(mms, pushParticipants(mms), PHONE) { uploaded } as PushChatMessage.Message).v1
        check(photo.service is MessageType.Sms && (photo.parts[0].part as MessagePart.Attachment).v1.aType is AttachmentType.Mmcs)
    }
    rejectsSms({ put("participants", listOf(PEER)) })
    rejectsSms({ put("participants", listOf(PHONE, PEER)) })
    rejectsSms({ put("effect", "raw-effect") })
    rejectsSms({ put("subject", "Subject") })
    rejectsSms({ put("reply_to", "REPLY") })
    rejectsSms({ getJSONArray("parts").getJSONObject(0).put("format", listOf("bold")) })
    rejectsSms({ getJSONArray("parts").getJSONObject(0).put("animation", "bloom") })
    rejectsSms({ put("parts", listOf(JSONObject("""{"type":"mention","idx":0,"handle":"$PHONE","text":"x"}"""))) })

    val direct = pushConversation(JSONObject("""{"participants":["$PEER"]}"""), listOf(PEER), listOf(ME), ME)
    check(direct.participants == listOf(PEER) && direct.cvName == null && direct.senderGuid == null && !direct.isGroupChat())
    val groupJson = JSONObject("""{"group_name":" Team ","group_id":"0a1b2c3d-0000-4000-8000-000000000001"}""")
    val group = pushConversation(groupJson, listOf(PHONE, PEER), listOf(ME), ME)
    check(group.participants == listOf(PHONE, PEER, ME) && group.cvName == "Team")
    check(group.senderGuid == "0a1b2c3d-0000-4000-8000-000000000001" && group.isGroupChat())
    val exact = "0A1B2C3D-0000-4000-8000-000000000001"
    check(pushConversation(JSONObject(mapOf("group_id" to exact)), listOf(PHONE, PEER), listOf(ME), ME).senderGuid == exact)
    val groupFrame = JSONObject(checkNotNull(self.copy(conversation = group,
        message = PushChatMessage.Message(sent), verificationFailed = false).intakeFrame(listOf(ME))))
    check(groupFrame.getString("sender") == "me" && groupFrame.getBoolean("isGroup") &&
        groupFrame.getString("title") == "Team" && groupFrame.getString("conversation") == group.senderGuid)
    check(groupFrame.getJSONArray("members").toList() == listOf(PEER, PHONE))
    val unnamed = pushConversation(JSONObject("""{}"""), listOf(PHONE, PEER), listOf(ME), ME)
    check(unnamed.cvName == null && unnamed.senderGuid != null && unnamed.participants.size == 3)
    check(pushConversation(JSONObject("""{}"""), listOf(PHONE, PEER), listOf(ME), ME).senderGuid != unnamed.senderGuid)
    val named = pushConversation(JSONObject("""{"group_name":"Solo"}"""), listOf(PEER), listOf(ME), ME)
    check(named.participants == listOf(PEER, ME) && named.cvName == "Solo" && named.isGroupChat())
    val smsGroup = pushConversation(JSONObject("""{"service":"sms"}"""), listOf(PHONE, "tel:+15550100002"), listOf(ME), ME)
    check(smsGroup.participants.size == 3 && smsGroup.cvName == null && smsGroup.senderGuid == null)
    fun rejectsConversation(json: String, participants: List<String>) {
        check(runCatching { pushConversation(JSONObject(json), participants, listOf(ME), ME) }
            .exceptionOrNull() is IllegalArgumentException)
    }
    rejectsConversation("{}", listOf(PHONE, ME))
    rejectsConversation("{}", listOf(PHONE, PHONE))
    rejectsConversation("""{"group_id":"not-a-guid"}""", listOf(PHONE, PEER))
    rejectsConversation("""{"service":"sms","group_name":"Name"}""", listOf(PHONE, PEER))
    rejectsConversation("""{"service":"sms","group_id":"0a1b2c3d-0000-4000-8000-000000000001"}""", listOf(PHONE, PEER))

    fun rejects(edit: JSONObject.() -> Unit) {
        val invalid = JSONObject(requestJson).apply(edit)
        check(runCatching { pushMessage(invalid) }.exceptionOrNull() is IllegalArgumentException)
    }
    rejects { put("kind", "react") }
    rejects { put("kind", "read") }
    rejects { put("kind", "typing") }
    rejects { put("service", "sms") }
    rejects { put("participants", listOf("bad@example.invalid")) }
    rejects { put("participants", emptyList<String>()) }
    rejects { put("parts", emptyList<JSONObject>()) }
    rejects { getJSONArray("parts").getJSONObject(0).put("text", " "); getJSONArray("parts").getJSONObject(2).put("text", "") }
    rejects { getJSONArray("parts").getJSONObject(1).put("type", "attachment") }
    rejects { getJSONArray("parts").getJSONObject(0).put("text", 27) }

    fun push(json: String) = JSONObject("""{"participants":["$PEER"],$json}""")
    val heart = pushMessage(push(""""kind":"react","target":"T","part":1,"reaction":"heart","text":"Hello"""")) as PushChatMessage.React
    check(heart.v1.toUuid == "T" && heart.v1.toPart == 1uL && heart.v1.toText == "Hello")
    check((heart.v1.reaction as ReactMessageType.React).let { it.reaction == Reaction.Heart && it.enable })
    val removal = pushMessage(push(""""kind":"react","target":"T","reaction":"emoji","emoji":"🎉","enable":false""")) as PushChatMessage.React
    check(removal.v1.toPart == 0uL && removal.v1.toText == "")
    check((removal.v1.reaction as ReactMessageType.React).let { it.reaction == Reaction.Emoji("🎉") && !it.enable })
    for (kind in listOf("like", "dislike", "laugh", "emphasize", "question")) {
        check(pushMessage(push(""""kind":"react","target":"T","reaction":"$kind"""")) is PushChatMessage.React)
    }
    check(pushMessage(push(""""kind":"read","target":"T"""")) == PushChatMessage.Read)
    check(pushId(push(""""kind":"read","target":"T""""), PushChatMessage.Read) == "T")
    val chosen = "0F8FAD5B-D9CB-469F-A165-70867728950E"
    for (uuid in listOf(chosen, chosen.lowercase())) {
        check(pushId(push(""""kind":"typing","typing":true,"uuid":"$uuid""""), PushChatMessage.Typing(true, null)) == chosen)
    }
    val replaced = pushId(push(""""kind":"typing","typing":true,"uuid":"not-a-uuid""""), PushChatMessage.Typing(true, null))
    check(replaced != "NOT-A-UUID" && java.util.UUID.fromString(replaced).toString().uppercase() == replaced)
    check(pushId(push(""""kind":"read","target":"T","uuid":"$chosen""""), PushChatMessage.Read) == "T")
    val typing = pushMessage(push(""""kind":"typing","typing":false""")) as PushChatMessage.Typing
    check(!typing.v1 && typing.v2 == null)
    check(PushChatMessage.React(heart.v1).awaitsConfirmation() && PushChatMessage.Message(sent).awaitsConfirmation())
    check(!PushChatMessage.Read.awaitsConfirmation() && !typing.awaitsConfirmation())
    for (bad in listOf(
        """"kind":"react","reaction":"heart"""", """"kind":"react","target":"T"""", """"kind":"react","target":"T","reaction":"sticker"""",
        """"kind":"react","target":"T","reaction":"emoji"""", """"kind":"react","target":"T","reaction":"emoji","emoji":" """",
        """"kind":"react","target":"T","reaction":"heart","emoji":"x"""", """"kind":"react","target":"T","reaction":"heart","part":-1""",
        """"kind":"react","target":"T","reaction":"heart","enable":"no"""", """"kind":"read"""", """"kind":"typing"""",
        """"kind":"typing","typing":"yes"""")) {
        check(runCatching { pushMessage(push(bad)) }.exceptionOrNull() is IllegalArgumentException) { bad }
    }
    check(runCatching { pushMessage(JSONObject("""{"kind":"read","target":"T","participants":["nobody"]}""")) }
        .exceptionOrNull() is IllegalArgumentException)
    confirmsStoredMessages()
    confirmsDuringRequests()
}

// Apple hears of a message once, after it is stored, and a short command finishes that before it ends.
private fun confirmsStoredMessages() {
    val log = java.util.Collections.synchronizedList(mutableListOf<String>())
    val acknowledger = Acknowledger { log += "stored $it" }
    for (id in listOf("a", "fails", "b", "not stored")) acknowledger.expect(id) {
        kotlinx.coroutines.delay(100)
        if (id == "fails") error("Apple did not answer")
        log += "confirmed $id"
    }
    for (id in listOf("a", "a", "fails", "b", "no receipt")) acknowledger.ack(id)
    acknowledger.close()
    acknowledger.ack("not stored")
    check(log.filter { it.startsWith("confirmed") } == listOf("confirmed a", "confirmed b")) { log }
    check(log.indexOf("stored a") < log.indexOf("confirmed a") && "stored no receipt" in log && "stored not stored" !in log) { log }
}

// Nobody takes a request here, as while a long one runs. The confirmations behind it still go out, in order, but not behind a push.
private fun confirmsDuringRequests() {
    val acked = java.util.concurrent.LinkedBlockingQueue<String>()
    val input = java.io.PipedWriter()
    val pushes = java.util.concurrent.atomic.AtomicInteger()
    val waiting = requests(java.io.PipedReader(input).buffered(), pushes) { if (it == "fails") error("not stored") else acked += it }
    fun say(line: String) = input.write(line + "\n").also { input.flush() }
    say("""{"id":1,"method":"download"}""")
    for (id in listOf("a", "fails", "b")) say("""{"method":"ack","event":"$id"}""")
    say("""{"method":"ack"}""")
    say("not JSON")
    say("""{"id":2,"method":"status"}""")
    say("""{"method":"ack","event":"c"}""")
    val confirmed = List(3) { acked.poll(5, java.util.concurrent.TimeUnit.SECONDS) }
    check(confirmed == listOf("a", "b", "c")) { confirmed }
    say("""{"id":3,"method":"push"}""")
    say("""{"method":"ack","event":"held"}""")
    say("""{"id":4,"method":"status"}""")
    fun take() = kotlinx.coroutines.runBlocking { waiting.receive() }
    val left = List(6) { take()?.let { it.opt("event") ?: it.getInt("id") } }
    check(left == listOf(1, null, 2, 3, "held", 4) && acked.isEmpty()) { left }
    pushes.decrementAndGet()
    say("""{"method":"ack","event":"d"}""")
    check(acked.poll(5, java.util.concurrent.TimeUnit.SECONDS) == "d")
    input.close()
    check(kotlinx.coroutines.runBlocking { waiting.receiveCatching() }.isClosed)
}
