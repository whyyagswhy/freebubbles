import java.net.InetAddress
import java.net.NetworkInterface
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import java.util.HexFormat
import kotlin.concurrent.thread
import kotlin.io.path.exists
import kotlin.io.path.readLines

internal enum class Seen { PUSH, OTHER, NONE, UNKNOWN }

private const val PUSH_PORT = 5223
private const val ESTABLISHED = "01"

private fun address(hex: String): InetAddress = InetAddress.getByAddress(
    hex.chunked(8).flatMap { HexFormat.of().parseHex(it).reversed() }.toByteArray())

// After a cable or Wi-Fi goes away the kernel keeps the connection, but its own address is gone.
private fun alive(address: InetAddress) = NetworkInterface.getByInetAddress(address)?.isUp == true

// The connections of this process. The engine has no call that says whether its connection to Apple stands.
internal fun look(process: Path = Path.of("/proc/self")): Seen = try {
    val own = Files.newDirectoryStream(process.resolve("fd")).use { files ->
        files.mapNotNull { try { Files.readSymbolicLink(it).toString() } catch (_: java.io.IOException) { null } }.toSet()
    }
    val ports = listOf("tcp", "tcp6").map { process.resolve("net/$it") }.filter { it.fileName.toString() == "tcp" || it.exists() }
        .flatMap { it.readLines().drop(1) }.map { it.trim().split(Regex("\\s+")) }
        .filter { it[3] == ESTABLISHED && "socket:[${it[9]}]" in own && alive(address(it[1].substringBefore(':'))) }
        .map { it[2].substringAfter(':').toInt(16) }
    if (PUSH_PORT in ports) Seen.PUSH else if (ports.isEmpty()) Seen.NONE else Seen.OTHER
} catch (_: Exception) { Seen.UNKNOWN }

internal enum class Reach { YES, NO, TIMEOUT }

internal enum class Verdict { FINE, CHECKING, OFFLINE }

// Only a claim that holds for a while counts, so a short reconnect stays silent. In doubt there is no claim.
internal class Link(private val look: () -> Seen, private val now: () -> Long = { System.nanoTime() / 1_000_000 },
    private val reach: () -> Reach) {
    private var pushed = false
    private var since: Long? = null
    @Volatile private var reachable: Reach? = null
    private var check: Thread? = null

    fun verdict(): Verdict {
        val seen = look()
        if (seen == Seen.PUSH) pushed = true
        // Without a connection to the usual port so far, any other one may be the way to Apple, such as a proxy.
        if (seen == Seen.PUSH || seen == Seen.UNKNOWN || (seen == Seen.OTHER && !pushed)) {
            since = null
            reachable = null
            return Verdict.FINE
        }
        val start = since ?: now().also { since = it }
        if (check?.isAlive != true) check = thread(isDaemon = true, name = "apple-reach") { reachable = reach() }
        val waited = now() - start
        // Apple answers and the engine never had its connection: nothing to claim, so a later loss counts from its own start.
        if (reachable == Reach.YES && !pushed) since = null
        return when (reachable) {
            Reach.YES -> if (pushed && waited >= RECONNECT_MS) Verdict.OFFLINE else Verdict.FINE
            Reach.NO -> if (waited >= UNREACHABLE_MS) Verdict.OFFLINE else Verdict.CHECKING
            // A slow network looks the same at first, and the engine may still get through.
            Reach.TIMEOUT -> if (waited >= RECONNECT_MS) Verdict.OFFLINE else Verdict.CHECKING
            null -> if (waited < RECONNECT_MS) Verdict.CHECKING else Verdict.FINE
        }
    }

    companion object {
        const val UNREACHABLE_MS = 3_000L
        const val RECONNECT_MS = 10_000L
    }
}
