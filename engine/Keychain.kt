import com.localob.messaging.backend.rust.*
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.security.SecureRandom

internal const val PASSCODE_FILE = "keychain-passcode"
internal const val PENDING_FILE = "keychain-passcode.pending"

internal fun newDevicePasscode(random: SecureRandom = SecureRandom()): String =
    random.nextInt(1_000_000).toString().padStart(6, '0')

internal fun stagePasscode(stateDir: String, passcode: String) {
    val dir = File(stateDir).toPath()
    val owner = PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------"))
    val tmp = Files.createTempFile(dir, ".$PASSCODE_FILE", null, owner)
    try {
        Files.writeString(tmp, passcode + "\n")
        Files.move(tmp, dir.resolve(PENDING_FILE), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    } finally {
        Files.deleteIfExists(tmp)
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

internal class KeychainError(val code: String) : Exception(code)

internal class Keychain(private val handle: SharedPushStateHandle, private val stateDir: String) {
    private var bottles: List<ViableBottle> = emptyList()

    suspend fun status(): Map<String, Any?> {
        val available = hasKeychain(handle)
        val joined = available && isInClique(handle)
        reconcilePasscode(stateDir, joined)
        return mapOf("available" to available, "joined" to joined)
    }

    suspend fun joinAtSignIn(circle: CircleSession?): String {
        try {
            if (!hasKeychain(handle)) return "unavailable"
            if (isInClique(handle)) return "joined"
            val passcode = newDevicePasscode()
            stagePasscode(stateDir, passcode)
            val joined = if (circle != null) circleSetupClique(handle, passcode)
                else joinCliqueWithPreviousDevice(handle, passcode)
            if (!joined || !isInClique(handle)) return "needs_unlock"
            confirmPasscode(stateDir)
            return "joined"
        } catch (_: Throwable) {
            return "needs_unlock"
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
            throw KeychainError(keychainError(e))
        }
        if (!isInClique(handle)) throw KeychainError("keychain_failed")
        confirmPasscode(stateDir)
    }
}
