import com.localob.messaging.backend.rust.*
import com.localob.messaging.app.contacts.CardDavClient
import com.localob.messaging.app.contacts.parseVCard
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel as RequestQueue
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.RandomAccessFile
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.system.exitProcess

private lateinit var channel: Channel

private fun emit(vararg fields: Pair<String, Any?>) = emit(mapOf(*fields))

private fun emit(fields: Map<String, Any?>) = channel.send(JSONObject(fields).toString(0))

internal fun ConversationData.isGroupChat(): Boolean =
    participants.distinct().size > 2 || !cvName.isNullOrBlank()

private object NoProgress : AttachmentProgressCallback {
    override fun onProgress(transferred: ULong, total: ULong) {}
}

// Apple keeps a message for us, and sends only the oldest ones again, until we confirm that we have it.
// So a confirmation goes out as soon as Node has stored the message, and never before that.
internal class Acknowledger(private val journaled: (String) -> Unit) {
    private val journal = worker("pipeline-ack")
    private val apple = worker("apple-confirm")
    private val receipts = ConcurrentHashMap<String, suspend () -> Unit>()

    private fun worker(name: String) = Executors.newSingleThreadExecutor {
        Thread(it, name).apply { isDaemon = true }
    }

    fun expect(id: String, confirm: suspend () -> Unit) { receipts[id] = confirm }

    fun ack(id: String) {
        try {
            journal.execute { try { journaled(id) } catch (_: Exception) {} }
            val confirm = receipts.remove(id) ?: return
            apple.execute { try { runBlocking { withTimeoutOrNull(20_000) { confirm() } } } catch (_: Exception) {} }
        } catch (_: RejectedExecutionException) {}
    }

    fun close() {
        journal.shutdown()
        apple.shutdown()
        val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(8)
        for (worker in listOf(journal, apple)) worker.awaitTermination(end - System.nanoTime(), TimeUnit.NANOSECONDS)
    }
}

// A request can take minutes, and Apple waits for the confirmations. So those go ahead, and the requests stay in order.
// Only a push keeps them behind it: the engine takes any answer from Apple for the answer to the message it sends.
// A null is a line that is not JSON.
internal fun requests(input: BufferedReader, pushes: AtomicInteger, ack: (String) -> Unit): ReceiveChannel<JSONObject?> {
    val waiting = RequestQueue<JSONObject?>(RequestQueue.UNLIMITED)
    Thread({
        try {
            input.forEachLine { line ->
                val request = try { JSONObject(line) } catch (_: Exception) { null }
                val method = request?.opt("method")
                if (method == "push") pushes.incrementAndGet()
                if (method != "ack" || pushes.get() > 0) waiting.trySend(request)
                else try { ack(request.getString("event")) } catch (_: Throwable) {}
            }
            waiting.close()
        } catch (e: Throwable) { waiting.close(e) }
    }, "requests").apply { isDaemon = true }.start()
    return waiting
}

// The iPhone may answer before the SMS itself is out. The answer then waits, so that it always comes second.
private class SmsRelay(val id: String, val sender: String, val conversation: ConversationData) {
    private var announced = false
    private var early: Pair<String, MessageInst>? = null

    @Synchronized
    fun hold(ack: String, answer: MessageInst): Boolean {
        if (!announced) early = ack to answer
        return !announced
    }

    @Synchronized
    fun announce(): Pair<String, MessageInst>? {
        announced = true
        return early
    }
}

private const val PHONE_REFRESH_MS = 600_000L

private class Session(
    val handle: SharedPushStateHandle,
    val handles: List<String>,
    private val acknowledger: Acknowledger,
    state: String
) : MessageReceiver {
    val keychain = Keychain(handle, state)
    private val confirmations = ConcurrentHashMap<String, CompletableDeferred<Boolean>>()
    private val uploads = Uploads()
    private val relays = ConcurrentHashMap<String, SmsRelay>()
    private val phoneRefreshed = mutableMapOf<String, Long>()

    override fun onMessage(id: String, event: PushEvent) {
        when (event) {
            is PushEvent.Message -> {
                event.v1.certifiedContext?.let { receipt ->
                    acknowledger.expect(id) { certifyDelivery(handle, receipt, false) }
                }
                try {
                    val answer = event.v1.message is PushChatMessage.SmsConfirmSent && !event.v1.verificationFailed
                    val relay = if (answer) relays[event.v1.id] else null
                    if (relay != null) {
                        if (!relay.hold(id, event.v1)) forwardAnswer(relay, id, event.v1)
                        return
                    }
                    val received = if (answer && event.v1.sender == null) event.v1.copy(sender = handles.first()) else event.v1
                    val frame = received.intakeFrame(handles)
                    if (frame == null) acknowledger.ack(id) else emit(frame + ("ack" to id))
                } catch (_: Throwable) {}
            }
            is PushEvent.SendConfirm -> {
                val ok = event.error == null
                emit("event" to "send_confirm", "uuid" to event.uuid, "ok" to ok, "ack" to id)
                confirmations[event.uuid]?.complete(ok)
            }
            else -> acknowledger.ack(id)
        }
    }

    suspend fun contacts(): List<Map<String, String>> {
        val client = CardDavClient(URI("https://contacts.icloud.com/"), { getContactsHeaders(handle) }, true)
        val names = mutableMapOf<String, String>()
        val region = phoneRegion(handles)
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
                    for (phone in card.phones) phoneHandle(phone, region)?.let { names[it] = name }
                }
            }
        }
        return names.map { (key, value) -> mapOf("handle" to key, "name" to value) }
    }

    suspend fun download(id: Long, request: JSONObject) {
        val path = requireNotNull(request.stringOrNull("path"))
        val limit = requireNotNull((request.opt("limit") as? Number)?.toLong())
        val source = requireNotNull(request.optJSONObject("source"))
        val file = File(path)
        require(limit > 0 && file.isAbsolute && !file.exists())
        if (source.has("inline")) {
            val bytes = Base64.getDecoder().decode(requireNotNull(source.stringOrNull("inline")))
            if (bytes.size > limit) return emit("id" to id, "error" to "too_large")
            file.writeBytes(bytes)
        } else {
            val variants = requireNotNull(source.optJSONArray("mmcs"))
            require(variants.length() > 0)
            val largest = (0 until variants.length()).map { mmcsFromJson(requireNotNull(variants.optJSONObject(it))) }
                .maxByOrNull { it.size }!!
            if (largest.size > limit.toULong()) return emit("id" to id, "error" to "too_large")
            try {
                downloadMmcsFile(handle, largest, path, NoProgress)
            } catch (_: Throwable) {
                return emit("id" to id, "error" to "download_failed")
            }
        }
        val size = file.length()
        if (size > limit) return emit("id" to id, "error" to "too_large")
        emit("id" to id, "result" to mapOf("size" to size))
    }

    suspend fun upload(id: Long, request: JSONObject) {
        val path = requireNotNull(request.stringOrNull("path"))
        val file = File(path)
        require(file.isAbsolute && file.isFile)
        val attachment = try {
            uploadMmcsAttachment(handle, path, requireNotNull(request.stringOrNull("mime")),
                requireNotNull(request.stringOrNull("uti")), requireNotNull(request.stringOrNull("name")), NoProgress)
        } catch (_: Throwable) {
            return emit("id" to id, "error" to "upload_failed")
        }
        emit("id" to id, "result" to mapOf("upload" to uploads.hold(attachment), "size" to file.length()))
    }

    fun releaseUploads(id: Long, request: JSONObject) {
        val tokens = requireNotNull(request.optJSONArray("uploads"))
        val released = (0 until tokens.length()).count { uploads.take(requireNotNull(tokens.opt(it) as? String)) != null }
        emit("id" to id, "result" to mapOf("released" to released))
    }

    // The phone that owns the number. The device list is cached, so look again for a phone that signed in later.
    private suspend fun phoneFor(number: String): MessageTarget? {
        getSmsForwardTarget(handle, number)?.let { return it }
        val now = System.nanoTime() / 1_000_000
        if (phoneRefreshed[number]?.let { now - it < PHONE_REFRESH_MS } == true) return null
        getSmsTargets(handle, number, true)
        phoneRefreshed[number] = now
        return getSmsForwardTarget(handle, number)
    }

    suspend fun smsStatus(id: Long, request: JSONObject) {
        val asked = request.stringOrNull("number")
        var failed = false
        val numbers = handles.filter { it.startsWith("tel:") && (asked == null || it == asked) }.filter {
            try { phoneFor(it) != null } catch (_: Throwable) { failed = true; false }
        }
        if (failed && numbers.isEmpty()) emit("id" to id, "error" to "phone_lookup_failed")
        else emit("id" to id, "result" to mapOf("numbers" to numbers))
    }

    suspend fun push(id: Long, request: JSONObject) {
        require((request.opt("id") as? Number)?.toString()?.toLongOrNull() != null)
        val participants = pushParticipants(request)
        val requestedSender = request.opt("sender")
        require(request.isNull("sender") || requestedSender is String)
        val sender = if (requestedSender is String) requireNotNull(handles.firstOrNull { it == requestedSender })
            else handles.firstOrNull { it in participants } ?: handles.first()
        val phone = if (request.stringOrNull("service") != "sms") null else {
            require(sender.startsWith("tel:"))
            val found = try { phoneFor(sender) } catch (_: Throwable) {
                return emit("id" to id, "error" to "phone_lookup_failed")
            }
            found ?: return emit("id" to id, "error" to "no_sms_phone")
        }
        val message = pushMessage(request, participants, sender, uploads::take)
        val conversation = pushConversation(request, participants, handles, sender)
        val instance = newMsg(conversation, sender, message).copy(
            id = pushId(request, message),
            sentTimestamp = System.currentTimeMillis().toULong(), target = phone?.let { listOf(it) })
        if (!message.awaitsConfirmation()) {
            sendMessage(handle, instance)
            emit("id" to id, "result" to mapOf("message" to instance.id, "sent" to true))
            return
        }
        val relay = if ((message as? PushChatMessage.Message)?.v1?.service is MessageType.Sms)
            SmsRelay(instance.id, sender, conversation) else null
        val confirm = CompletableDeferred<Boolean>()
        confirmations[instance.id] = confirm
        if (relay != null) relays[instance.id] = relay
        try {
            sendMessage(handle, instance)
            when (withTimeoutOrNull(30_000) { confirm.await() }) {
                true -> {
                    emit(checkNotNull(instance.intakeFrame(handles)))
                    emit("id" to id, "result" to mapOf("message" to instance.id, "confirmed" to true, "sms" to relay?.let { "pending" }))
                }
                false -> emit("id" to id, "error" to "send_failed")
                null -> emit("id" to id, "error" to "unconfirmed")
            }
        } finally {
            confirmations.remove(instance.id)
            relay?.announce()?.let { (ack, answer) -> forwardAnswer(relay, ack, answer) }
        }
    }

    private fun forwardAnswer(relay: SmsRelay, ack: String, received: MessageInst) {
        relays.remove(relay.id)
        val frame = received.copy(sender = received.sender ?: relay.sender, conversation = relay.conversation)
            .intakeFrame(handles)
        if (frame == null) acknowledger.ack(ack) else emit(frame + mapOf("ack" to ack, "target" to relay.id))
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
        return mapOf("state" to "done", "handle" to handle) + Keychain(handle, stateDir).joinAtSignIn(circle).fields()
    }
}

private fun appleReachable(): Boolean = try {
    Socket().use { it.connect(InetSocketAddress("courier.push.apple.com", 443), 3_000) }
    true
} catch (_: Throwable) { false }

private suspend fun signedOut(session: Session): Boolean {
    val registration = try { getRegState(session.handle) } catch (_: Throwable) { null }
    return registration is RegisterState.Failed && registration.retryWait == null
}

private suspend fun status(session: Session?, state: String): Map<String, Any?> {
    if (session == null) return mapOf("connected" to false, "handles" to emptyList<String>(), "problem" to when {
        !File(state, "account.plist").isFile -> null
        appleReachable() -> "restore_failed"
        else -> "offline"
    })
    return mapOf("connected" to true, "handles" to session.handles, "problem" to "signed_out".takeIf { signedOut(session) })
}

private suspend fun serve(state: String) {
    doFirstTimeInit(state)
    setupSoftwareKeystore(state)
    val pipeline = EventPipeline(File(state, "journal").path)
    val acknowledger = Acknowledger(pipeline::ack)
    var session: Session? = null
    var enrollment: Enrollment? = null
    val restored = try { restoreSession(state, pipeline) } catch (_: Throwable) { null }
    if (restored != null) {
        session = Session(restored, getHandles(restored), acknowledger, state)
        pipeline.setReceiver(session)
    }
    val pushes = AtomicInteger()
    for (request in requests(System.`in`.bufferedReader(), pushes, acknowledger::ack)) {
        if (request == null) {
            emit("error" to "invalid_request")
            continue
        }
        val id = request.optLong("id", -1)
        try {
            when (request.getString("method")) {
                "ack" -> try { acknowledger.ack(request.getString("event")) } catch (_: Throwable) {}
                "enroll" -> {
                    if (session?.let { !signedOut(it) } == true) { emit("id" to id, "error" to "already_signed_in"); continue }
                    val active = Enrollment(state, pipeline)
                    enrollment = active
                    val result = active.begin(request.getString("code"), request.getString("email"), request.getString("password"))
                    if (result["state"] == "done") {
                        val handle = result["handle"] as SharedPushStateHandle
                        val s = Session(handle, getHandles(handle), acknowledger, state)
                        session = s
                        pipeline.setReceiver(s)
                        emit("id" to id, "result" to mapOf("state" to "done", "handles" to s.handles,
                            "keychain" to result["keychain"], "keychain_reason" to result["keychain_reason"],
                            "keychain_via" to result["keychain_via"]))
                    } else {
                        emit("id" to id, "result" to result)
                    }
                }
                "enroll-code" -> {
                    val active = enrollment ?: run { emit("id" to id, "error" to "not_enrolling"); continue }
                    val result = active.submit(request.getString("code"))
                    if (result["state"] == "done") {
                        val handle = result["handle"] as SharedPushStateHandle
                        val s = Session(handle, getHandles(handle), acknowledger, state)
                        session = s
                        pipeline.setReceiver(s)
                        emit("id" to id, "result" to mapOf("state" to "done", "handles" to s.handles,
                            "keychain" to result["keychain"], "keychain_reason" to result["keychain_reason"],
                            "keychain_via" to result["keychain_via"]))
                    } else {
                        emit("id" to id, "result" to result)
                    }
                }
                "status" -> emit("id" to id, "result" to status(session, state))
                "handles" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    emit("id" to id, "result" to mapOf("handles" to s.handles))
                }
                "contacts-sync" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    emit("id" to id, "result" to mapOf("contacts" to s.contacts()))
                }
                "history-chats", "history-messages", "history-attachments" -> {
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
                        emit("id" to id, "result" to historyPage(s.handle, s.handles, request.getString("method"), cursor))
                    } catch (_: Throwable) {
                        emit("id" to id, "error" to "history_failed")
                    }
                }
                "history-download" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    val files = request.getJSONObject("files")
                    val targets = files.keySet().associateWith { files.getString(it) }
                    require(targets.isNotEmpty() && targets.values.all { File(it).isAbsolute })
                    try {
                        downloadCloudAttachments(s.handle, targets)
                        emit("id" to id, "result" to mapOf("downloaded" to targets.values.count { File(it).isFile }))
                    } catch (e: Throwable) {
                        emit("id" to id, "error" to "download_failed", "reason" to downloadReason(e))
                    }
                }
                "keychain-status" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    try {
                        emit("id" to id, "result" to s.keychain.status())
                    } catch (e: Throwable) {
                        emit("id" to id, "error" to "keychain_failed", "reason" to joinReason(e))
                    }
                }
                "clique-bottles", "clique-join" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    try {
                        if (request.getString("method") == "clique-bottles") {
                            emit("id" to id, "result" to mapOf("devices" to s.keychain.devices()))
                        } else {
                            s.keychain.join(request.getInt("index"), request.getString("device"), request.getString("passcode"))
                            emit("id" to id, "result" to mapOf("state" to "joined"))
                        }
                    } catch (e: KeychainError) {
                        emit("id" to id, "error" to e.code, "reason" to e.reason)
                    } catch (e: Throwable) {
                        emit("id" to id, "error" to "keychain_failed", "reason" to joinReason(e))
                    }
                }
                "sms-status" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    s.smsStatus(id, request)
                }
                "push" -> try {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    s.push(id, request)
                } catch (_: IllegalArgumentException) {
                    emit("id" to id, "error" to "invalid_request")
                } finally {
                    pushes.decrementAndGet()
                }
                "download", "upload", "release-uploads" -> {
                    val s = session ?: run { emit("id" to id, "error" to "not_signed_in"); continue }
                    try {
                        when (request.getString("method")) {
                            "download" -> s.download(id, request)
                            "upload" -> s.upload(id, request)
                            else -> s.releaseUploads(id, request)
                        }
                    } catch (_: IllegalArgumentException) {
                        emit("id" to id, "error" to "invalid_request")
                    }
                }
                else -> emit("id" to id, "error" to "invalid_request")
            }
        } catch (_: Throwable) {
            emit("id" to id, "error" to "engine_error")
        }
    }
    acknowledger.close()
}

fun main(args: Array<String>) {
    channel = Channel(args.getOrNull(2)?.toInt())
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
