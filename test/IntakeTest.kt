import com.localob.messaging.backend.rust.*
import org.json.JSONObject

private const val ME = "mailto:me@example.invalid"
private const val PEER = "mailto:friend@example.invalid"
private const val PHONE = "tel:+15550100001"

fun main() {
    val conversation = ConversationData(listOf(PHONE, ME, PEER, PHONE), "Team", "GROUP", null)
    val receipt = MessageInst("TARGET", PEER, conversation, PushChatMessage.Delivered,
        1_234_567_890uL, null, false, false, null)
    val envelope = JSONObject("""
        {"id":"TARGET","sender":"$PEER","members":["$PEER","$PHONE"],"title":"Team",
         "isGroup":true,"conversation":"GROUP","time":"1970-01-01T00:00:01.234Z"}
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
    assertFrame(PushChatMessage.Delivered, """{"event":"delivered"}""")
    assertFrame(PushChatMessage.Read, """{"event":"read"}""")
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
    rejects { put("service", "sms") }
    rejects { put("participants", listOf("bad@example.invalid")) }
    rejects { put("participants", emptyList<String>()) }
    rejects { put("parts", emptyList<JSONObject>()) }
    rejects { getJSONArray("parts").getJSONObject(0).put("text", " "); getJSONArray("parts").getJSONObject(2).put("text", "") }
    rejects { getJSONArray("parts").getJSONObject(1).put("type", "attachment") }
    rejects { getJSONArray("parts").getJSONObject(0).put("text", 27) }
}
