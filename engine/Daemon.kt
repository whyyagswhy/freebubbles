import com.localob.messaging.backend.rust.*
import com.localob.messaging.app.contacts.CardDavClient
import com.localob.messaging.app.contacts.parseVCard
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.net.URI
import java.time.Instant
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.system.exitProcess

private val protocol = System.out

private fun emit(vararg fields: Pair<String, Any?>) {
    protocol.println(JSONObject(mapOf(*fields)).toString())
    protocol.flush()
}

internal fun ConversationData.isGroupChat(): Boolean =
    participants.distinct().size > 2 || !cvName.isNullOrBlank()

private class Session(
    val handle: SharedPushStateHandle,
    val handles: List<String>
) : MessageReceiver {
    private val confirmations = ConcurrentHashMap<String, CompletableDeferred<Boolean>>()

    override fun onMessage(id: String, event: PushEvent) {
        when (event) {
            is PushEvent.Message -> message(event.v1)
            is PushEvent.SendConfirm -> {
                val ok = event.error == null
                emit("event" to "send_confirm", "uuid" to event.uuid, "ok" to ok)
                confirmations[event.uuid]?.complete(ok)
            }
            else -> Unit
        }
    }

    private fun message(instance: MessageInst) {
        val normal = (instance.message as? PushChatMessage.Message)?.v1 ?: return
        val sender = instance.sender ?: return
        val participants = instance.conversation?.participants.orEmpty()
        val peers = (participants + sender).distinct().filterNot { it in handles }.sorted()
        val members = peers.ifEmpty { listOf(participants.firstOrNull() ?: sender) }
        val text = normal.parts.mapNotNull { (it.part as? MessagePart.Text)?.v1 }.joinToString("")
        val time = Instant.ofEpochMilli((instance.sentTimestamp / 1_000_000uL).toLong())
        emit("event" to "message", "id" to instance.id, "members" to members,
            "sender" to if (sender in handles) "me" else sender, "time" to time.toString(),
            "text" to text, "title" to instance.conversation?.cvName,
            "isGroup" to (instance.conversation?.isGroupChat() == true),
            "conversation" to instance.conversation?.senderGuid)
    }

    suspend fun contacts(): List<Map<String, String>> {
        val client = CardDavClient(URI("https://contacts.icloud.com/"), { getContactsHeaders(handle) }, true)
        val names = mutableMapOf<String, String>()
        for (book in client.discover()) {
            val changes = client.changes(book, null)
            check(changes.complete)
            val urls = changes.cards.filterNot { it.deleted }.map { it.href }
            for (batch in urls.chunked(100)) {
                val rows = client.download(book, batch)
                for (row in rows.values) {
                    val card = parseVCard(row.vcard) ?: continue
                    val name = card.name?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                    for (email in card.emails) names["mailto:${email.trim().lowercase()}"] = name
                    for (phone in card.phones) {
                        val number = phone.filter { it.isDigit() || it == '+' }
                        if (number.isNotEmpty()) names["tel:$number"] = name
                    }
                }
            }
        }
        return names.map { (key, value) -> mapOf("handle" to key, "name" to value) }
    }

    suspend fun send(request: JSONObject) {
        val address = request.getString("address")
        val text = request.getString("text")
        require((address.startsWith("tel:") || address.startsWith("mailto:")) && text.isNotBlank())
        val sender = handles.firstOrNull { it == address } ?: handles.first()
        val format = TextFormat.Flags(TextFlags(false, false, false, false))
        val part = IndexedMessagePart(MessagePart.Text(text, format), 0u, null)
        val normal = NormalMessage(listOf(part), null, null, null, MessageType.IMessage,
            null, null, null, false, null, null)
        val conversation = ConversationData(listOf(address), null, null, null)
        val instance = newMsg(conversation, sender, PushChatMessage.Message(normal)).copy(
            id = UUID.randomUUID().toString().uppercase(),
            sentTimestamp = (System.currentTimeMillis() * 1_000_000L).toULong(), target = null)
        val confirm = CompletableDeferred<Boolean>()
        confirmations[instance.id] = confirm
        try {
            sendMessage(handle, instance)
            when (withTimeoutOrNull(30_000) { confirm.await() }) {
                true -> {
                    message(instance)
                    emit("id" to request.getLong("id"), "result" to mapOf("message" to instance.id, "confirmed" to true))
                }
                false -> emit("id" to request.getLong("id"), "error" to "send_failed")
                null -> emit("id" to request.getLong("id"), "error" to "unconfirmed")
            }
        } finally {
            confirmations.remove(instance.id)
        }
    }
}

// First-time enrollment: activation code from a Mac + Apple ID sign-in + 2FA + IDS registration.
private class Enrollment(val stateDir: String, val pipeline: EventPipeline) {
    var cfg: JoinedOsConfig? = null
    var identity: NgmIdentity? = null
    var conn: ApsConnection? = null
    var anisette: AnisetteClient? = null
    var account: AppleAccountHandle? = null
    var circle: CircleSession? = null
    var watcher: PushWatcher? = null
    var idms: IdmsListener? = null
    var verifyBody: VerifyBody? = null

    private fun decodeCode(code: String): JoinedOsConfig {
        val decoded = Base64.getMimeDecoder().decode(code.trim())
        val raw = if (decoded.size > 5 && String(decoded, 0, 4, Charsets.US_ASCII) == "OABS") decoded.copyOfRange(5, decoded.size) else decoded
        return configFromEncoded(raw)
    }

    private suspend fun icloud(account: AppleAccountHandle): IdsUser? {
        var user: IdsUser? = null
        var attempt = 0
        while (user == null && attempt < 5) {
            attempt++
            try {
                user = tryIcloudLogin(stateDir, cfg!!, account)
            } catch (e: Throwable) {
                if (attempt >= 5) throw e
                delay(20_000)
            }
        }
        return user
    }

    suspend fun begin(code: String, email: String, password: String): Map<String, Any?> {
        val config = try { decodeCode(code) } catch (_: Throwable) { return mapOf("state" to "invalid_code") }
        val identity0 = newNgmIdentity()
        val pushed = setupPush(config, identity0, null, stateDir)
        val connection = pushed.connection ?: return mapOf("state" to "engine_error")
        val client = makeAnisette(stateDir, config, connection)
        cfg = config; identity = identity0; conn = connection; anisette = client
        var auth: AuthResult? = null
        var attempt = 0
        while (auth == null && attempt < 6) {
            attempt++
            try {
                auth = tryAuth(stateDir, config, connection, client, email.trim().lowercase(), password)
            } catch (e: Throwable) {
                if (attempt >= 6) return mapOf("state" to "auth_error")
                delay(20_000)
            }
        }
        val result = auth ?: return mapOf("state" to "auth_error")
        account = result.account
        return when (val s = result.state) {
            is LoginResult.LoggedIn -> return finish(result.account, null)
            is LoginResult.NeedsDevice2Fa -> {
                watcher = subscribeConn(connection)
                idms = makeIdms(connection)
                val d = send2faToDevices(result.account, connection)
                circle = d.session
                mapOf("state" to if (d.state is LoginResult.NeedsSms2Fa) "needs_2fa" else "needs_code")
            }
            is LoginResult.Needs2FaVerification -> {
                watcher = subscribeConn(connection)
                idms = makeIdms(connection)
                try {
                    val d = send2faToDevices(result.account, connection)
                    circle = d.session
                } catch (_: Throwable) {}
                mapOf("state" to "needs_code")
            }
            is LoginResult.NeedsSms2Fa -> mapOf("state" to "needs_sms")
            is LoginResult.NeedsSmsVerification -> mapOf("state" to "needs_sms")
            is LoginResult.NeedsExtraStep -> mapOf("state" to "needs_extra", "message" to s.message)
            is LoginResult.NeedsLogin -> mapOf("state" to "auth_error")
            else -> mapOf("state" to "auth_error")
        }
    }

    suspend fun submit(code: String): Map<String, Any?> {
        val account0 = account ?: return mapOf("state" to "not_enrolling")
        val config = cfg ?: return mapOf("state" to "not_enrolling")
        val answer: TwoFaVerifyResult = try {
            val body = verifyBody
            if (body != null && circle == null) verify2faSms(stateDir, account0, config, body, code.trim())
            else verify2fa(stateDir, circle!!, config, account0, watcher!!, idms!!, code.trim())
        } catch (_: Throwable) {
            return mapOf("state" to "bad_code")
        }
        return when (val s = answer.state) {
            is LoginResult.LoggedIn -> finish(account0, answer.user)
            is LoginResult.NeedsSmsVerification -> {
                verifyBody = s.body
                circle = null
                mapOf("state" to "needs_sms_code")
            }
            is LoginResult.NeedsDevice2Fa, is LoginResult.Needs2FaVerification -> mapOf("state" to "needs_code")
            is LoginResult.NeedsSms2Fa -> mapOf("state" to "needs_sms")
            else -> mapOf("state" to "bad_code")
        }
    }

    private suspend fun finish(account0: AppleAccountHandle, user0: IdsUser?): Map<String, Any?> {
        val config = cfg ?: return mapOf("state" to "engine_error")
        val connection = conn ?: return mapOf("state" to "engine_error")
        val client = anisette ?: return mapOf("state" to "engine_error")
        val identity0 = identity ?: return mapOf("state" to "engine_error")
        val user = user0 ?: icloud(account0) ?: return mapOf("state" to "icloud_error")
        val users = listOf(duplicateUser(user))
        val registered = try {
            registerIds(stateDir, config, connection, identity0, users)
        } catch (_: Throwable) {
            return mapOf("state" to "register_error")
        }
        if (registered.alert != null) return mapOf("state" to "needs_support")
        var list = registered.users ?: users
        if (registered.facetimeFailure != null) {
            try { continueWithoutFacetime(stateDir, list) } catch (_: Throwable) {}
        }
        val handle = try {
            startSession(stateDir, config, connection, client, account0, list, identity0, circle, pipeline)
        } catch (_: Throwable) {
            return mapOf("state" to "session_error")
        }
        return mapOf("state" to "done", "handle" to handle)
    }
}

private suspend fun serve(state: String) {
    doFirstTimeInit(state)
    setupSoftwareKeystore(state)
    val pipeline = EventPipeline(File(state, "journal").path)
    var session: Session? = null
    var enrollment: Enrollment? = null
    val restored = try { restoreSession(state, pipeline) } catch (_: Throwable) { null }
    if (restored != null) {
        session = Session(restored, getHandles(restored))
        pipeline.setReceiver(session)
    }
    val input = System.`in`.bufferedReader()
    while (true) {
        val line = input.readLine() ?: break
        val request = try { JSONObject(line) } catch (_: Exception) {
            emit("error" to "invalid_request")
            continue
        }
        val id = request.optLong("id", -1)
        try {
            when (request.getString("method")) {
                "enroll" -> {
                    if (session != null) { emit("id" to id, "error" to "already_signed_in"); continue }
                    val active = Enrollment(state, pipeline)
                    enrollment = active
                    val result = active.begin(request.getString("code"), request.getString("email"), request.getString("password"))
                    if (result["state"] == "done") {
                        val handle = result["handle"] as SharedPushStateHandle
                        val s = Session(handle, getHandles(handle))
                        session = s
                        pipeline.setReceiver(s)
                        emit("id" to id, "result" to mapOf("state" to "done", "handles" to s.handles))
                    } else {
                        emit("id" to id, "result" to result)
                    }
                }
                "enroll-code" -> {
                    val active = enrollment ?: run { emit("id" to id, "error" to "not_enrolling"); continue }
                    val result = active.submit(request.getString("code"))
                    if (result["state"] == "done") {
                        val handle = result["handle"] as SharedPushStateHandle
                        val s = Session(handle, getHandles(handle))
                        session = s
                        pipeline.setReceiver(s)
                        emit("id" to id, "result" to mapOf("state" to "done", "handles" to s.handles))
                    } else {
                        emit("id" to id, "result" to result)
                    }
                }
                "status" -> {
                    val s = session
                    if (s == null) emit("id" to id, "result" to mapOf("connected" to false, "handles" to emptyList<String>()))
                    else emit("id" to id, "result" to mapOf("connected" to true, "handles" to s.handles))
                }
                "handles" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    emit("id" to id, "result" to mapOf("handles" to s.handles))
                }
                "contacts-sync" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    emit("id" to id, "result" to mapOf("contacts" to s.contacts()))
                }
                "history-chats", "history-messages" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    try {
                        val cursor = request.optString("token").takeIf { it.isNotEmpty() }
                        if (cursor == null) {
                            if (!hasIcloudServices(s.handle) || !hasKeychain(s.handle) || !isInClique(s.handle)) {
                                emit("id" to id, "error" to "history_locked")
                                continue
                            }
                            if (getCloudQuota(s.handle).messagesBytes == 0uL) {
                                emit("id" to id, "error" to "history_empty")
                                continue
                            }
                        }
                        emit("id" to id, "result" to historyPage(s.handle, s.handles,
                            request.getString("method") == "history-chats", cursor))
                    } catch (_: Throwable) {
                        emit("id" to id, "error" to "history_failed")
                    }
                }
                "send" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    s.send(request)
                }
                else -> emit("id" to id, "error" to "invalid_request")
            }
        } catch (_: Throwable) {
            emit("id" to id, "error" to "engine_error")
        }
    }
}

fun main(args: Array<String>) {
    System.setOut(System.err)
    try {
        val (state, lockPath) = args
        RandomAccessFile(lockPath, "rw").use { file ->
            val lock = file.channel.tryLock() ?: return emit("error" to "engine_busy")
            lock.use { runBlocking { serve(state) } }
        }
    } catch (_: Throwable) {
        emit("error" to "engine_error")
        exitProcess(1)
    }
    exitProcess(0)
}
