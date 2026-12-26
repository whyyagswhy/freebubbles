import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

private class Trial(var seen: Seen = Seen.NONE, var reachable: Reach = Reach.NO) {
    var time = 0L
    private var checked = CountDownLatch(1)
    private val link = Link({ seen }, { time }) { reachable.also { checked.countDown() } }

    fun at(ms: Long): Verdict {
        time = ms
        checked = CountDownLatch(1)
        val verdict = link.verdict()
        if (seen == Seen.NONE) checked.await(1, TimeUnit.SECONDS)
        Thread.sleep(20)
        return verdict
    }
}

private fun same(actual: Any?, wanted: Any?, what: String) = check(actual == wanted) { "$what: $actual instead of $wanted" }

private fun verdicts() {
    val cut = Trial()
    same(cut.at(0), Verdict.CHECKING, "first empty look")
    same(cut.at(1000), Verdict.CHECKING, "too early to say")
    same(cut.at(3000), Verdict.OFFLINE, "no connection and no way to Apple")
    cut.seen = Seen.PUSH
    same(cut.at(4000), Verdict.FINE, "back again")
    cut.seen = Seen.NONE
    cut.reachable = Reach.YES
    cut.at(5000)
    same(cut.at(7000), Verdict.UNCONFIRMED, "443 answered but push has not reconnected")
    same(cut.at(15000), Verdict.OFFLINE, "Apple answers, but the engine does not get its connection back")
    cut.seen = Seen.PUSH
    same(cut.at(16000), Verdict.FINE, "back again without a restart")

    var time = 0L
    val release = CountDownLatch(1)
    val unanswered = Link({ Seen.NONE }, { time }) { release.await(); Reach.YES }
    try {
        same(unanswered.verdict(), Verdict.CHECKING, "waiting for an answer")
        time = 10000
        same(unanswered.verdict(), Verdict.UNCONFIRMED, "no answer before the deadline")
    } finally {
        release.countDown()
    }

    val slow = Trial(reachable = Reach.TIMEOUT)
    slow.at(0)
    same(slow.at(9000), Verdict.CHECKING, "no answer yet, the engine may still get through")
    slow.seen = Seen.PUSH
    same(slow.at(9500), Verdict.FINE, "a slow connection that succeeds")
    slow.seen = Seen.NONE
    slow.at(10000)
    same(slow.at(19000), Verdict.CHECKING, "a slow reconnect")
    same(slow.at(20000), Verdict.OFFLINE, "packets lead nowhere")

    val blip = Trial(Seen.PUSH)
    for (n in 0L until 20) {
        blip.seen = if (n % 2 == 0L) Seen.PUSH else Seen.NONE
        check(blip.at(n * 15000) != Verdict.OFFLINE) { "each loss starts a new count" }
    }

    val early = Trial()
    early.at(0)
    early.reachable = Reach.YES
    early.at(4000)
    early.at(5000)
    early.reachable = Reach.NO
    early.at(9000)
    same(early.at(10000), Verdict.CHECKING, "a short loss right after a start without a network")
    same(early.at(13000), Verdict.OFFLINE, "a longer one")

    val otherPort = Trial(reachable = Reach.YES)
    otherPort.at(0)
    same(otherPort.at(3_600_000), Verdict.FINE, "a port that we do not know")
    val proxy = Trial(Seen.OTHER)
    proxy.at(0)
    same(proxy.at(3_600_000), Verdict.FINE, "only a proxy leads to Apple")
    proxy.seen = Seen.PUSH
    same(proxy.at(3_601_000), Verdict.FINE, "push connection seen")
    proxy.seen = Seen.OTHER
    same(proxy.at(3_602_000), Verdict.UNCONFIRMED, "a possible change to a proxy")
    same(proxy.at(3_622_000), Verdict.UNCONFIRMED, "a different port is not proof of failure")
    proxy.seen = Seen.PUSH
    same(proxy.at(3_623_000), Verdict.FINE, "push connection seen again")
    val hidden = Trial(Seen.UNKNOWN)
    hidden.at(0)
    same(hidden.at(3_600_000), Verdict.FINE, "/proc cannot be read")
    hidden.seen = Seen.PUSH
    hidden.at(3_601_000)
    hidden.seen = Seen.UNKNOWN
    same(hidden.at(3_602_000), Verdict.UNCONFIRMED, "lost visibility is not a confirmed outage")
}

private fun looks() {
    same(look(Files.createTempDirectory("no-proc")), Seen.UNKNOWN, "no /proc")
    val before = look()
    check(before != Seen.PUSH && before != Seen.UNKNOWN)
    for (address in listOf("127.0.0.1", "::1")) {
        val server = try { ServerSocket(5223, 5, InetAddress.getByName(address)) } catch (e: java.io.IOException) {
            check(address == "::1") { e }
            println("This machine has no IPv6.")
            continue
        }
        server.use {
            val other = ProcessBuilder("bash", "-c", "exec 3<>/dev/tcp/$address/5223; echo; sleep 60").start()
            other.inputStream.read()
            same(look(), before, "a connection of another process")
            other.destroyForcibly()
            Socket(address, 5223).use { same(look(), Seen.PUSH, "our own connection to $address") }
            same(look(), before, "after it closed")
        }
    }
}

fun main() {
    verdicts()
    looks()
}
