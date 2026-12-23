import com.localob.messaging.backend.rust.*
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.security.SecureRandom

internal const val PASSCODE_FILE = "keychain-passcode"
internal const val PENDING_FILE = "keychain-passcode.pending"
internal const val JOIN_FILE = "keychain-join.json"

internal fun newDevicePasscode(random: SecureRandom = SecureRandom()): String =
    random.nextInt(1_000_000).toString().padStart(6, '0')

private fun writePrivate(stateDir: String, name: String, content: String) {
    val dir = File(stateDir).toPath()
    val owner = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))
    val tmp = Files.createTempFile(dir, ".$name", null, owner)
    try {
        Files.writeString(tmp, content)
        Files.move(tmp, dir.resolve(name), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    } finally {
        Files.deleteIfExists(tmp)
    }
}

internal fun stagePasscode(stateDir: String, passcode: String) = writePrivate(stateDir, PENDING_FILE, passcode + "\n")

internal data class JoinOutcome(val state: String, val reason: String? = null, val via: String? = null) {
    fun fields(): Map<String, Any?> = mapOf("keychain" to state, "keychain_reason" to reason, "keychain_via" to via)
}

internal fun recordJoin(stateDir: String, outcome: JoinOutcome) =
    writePrivate(stateDir, JOIN_FILE, JSONObject(mapOf("reason" to outcome.reason, "via" to outcome.via)).toString() + "\n")

internal fun recordedJoin(stateDir: String): Map<String, Any?> {
    val file = File(stateDir, JOIN_FILE)
    val saved = runCatching { JSONObject(file.readText()) }.getOrNull() ?: return emptyMap()
    return listOf("reason", "via").associateWith { saved.optString(it).takeIf { value -> value.isNotEmpty() } }
        .filterValues { it != null }
}

internal fun joinReason(error: Throwable): String {
    val message = error.message.orEmpty()
    return when {
        "Circle is over" in message -> "circle_over"
        "Token missing" in message -> "token_missing"
        "Credential is not verified" in message -> "credential_not_verified"
        "Not in clique" in message -> "not_in_clique"
        else -> "exception:" + error.javaClass.name.substringAfterLast('.').replace('$', '.')
    }
}

internal fun confirmPasscode(stateDir: String) {
    val dir = File(stateDir).toPath()
    Files.move(dir.resolve(PENDING_FILE), dir.resolve(PASSCODE_FILE),
        StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
}

internal fun reconcilePasscode(stateDir: String, joined: Boolean) {
    if (joined && !File(stateDir, PASSCODE_FILE).exists() && File(stateDir, PENDING_FILE).isFile) confirmPasscode(stateDir)
}

internal fun keychainError(error: Throwable): String {
    val message = error.message.orEmpty()
    return when {
        "Credential is not verified" in message -> "wrong_passcode"
        "Token missing" in message -> "keychain_token_missing"
        "Circle is over" in message -> "keychain_proximity"
        else -> "keychain_failed"
    }
}

internal class KeychainError(val code: String, val reason: String? = null) : Exception(code)

internal class Keychain(private val handle: SharedPushStateHandle, private val stateDir: String) {
    private var bottles: List<ViableBottle> = emptyList()

    suspend fun status(): Map<String, Any?> {
        val available = hasKeychain(handle)
        val joined = available && isInClique(handle)
        reconcilePasscode(stateDir, joined)
        val reason = when {
            joined -> emptyMap()
            !available -> mapOf("reason" to "no_keychain")
            else -> recordedJoin(stateDir)
        }
        return mapOf("available" to available, "joined" to joined) + reason
    }

    suspend fun joinAtSignIn(circle: CircleSession?): JoinOutcome {
        val outcome = attemptJoin(circle)
        if (outcome.state != "joined") try { recordJoin(stateDir, outcome) } catch (_: Throwable) {}
        return outcome
    }

    private suspend fun attemptJoin(circle: CircleSession?): JoinOutcome {
        val via = if (circle != null) "circle" else "previous_device"
        try {
            if (!hasKeychain(handle)) return JoinOutcome("unavailable", "no_keychain")
            if (isInClique(handle)) return JoinOutcome("joined")
            val passcode = newDevicePasscode()
            stagePasscode(stateDir, passcode)
            val joined = if (circle != null) circleSetupClique(handle, passcode)
                else joinCliqueWithPreviousDevice(handle, passcode)
            if (!joined) return JoinOutcome("needs_unlock", "${via}_declined", via)
            if (!isInClique(handle)) return JoinOutcome("needs_unlock", "not_in_clique", via)
            confirmPasscode(stateDir)
            return JoinOutcome("joined", via = via)
        } catch (e: Throwable) {
            return JoinOutcome("needs_unlock", joinReason(e), via)
        }
    }

    suspend fun devices(): List<Map<String, Any?>> {
        if (!hasKeychain(handle)) throw KeychainError("keychain_unavailable")
        bottles = getBottles(handle)
        return bottles.mapIndexed { index, bottle ->
            mapOf("index" to index, "name" to bottle.deviceName, "model" to bottle.modelClass,
                "digits" to bottle.numericLength.toLong())
        }
    }

    suspend fun join(index: Int, device: String, passcode: String) {
        if (isInClique(handle)) return reconcilePasscode(stateDir, true)
        val bottle = bottles.getOrNull(index) ?: throw KeychainError("unknown_device")
        if (bottle.deviceName != device) throw KeychainError("devices_changed")
        val devicePasscode = newDevicePasscode()
        stagePasscode(stateDir, devicePasscode)
        try {
            joinCliqueWithBottle(handle, bottle.escrow, passcode, devicePasscode)
        } catch (e: Throwable) {
            throw KeychainError(keychainError(e), joinReason(e))
        }
        if (!isInClique(handle)) throw KeychainError("keychain_failed", "not_in_clique")
        confirmPasscode(stateDir)
        File(stateDir, JOIN_FILE).delete()
    }
}
