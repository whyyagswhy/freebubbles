import com.sun.jna.Library
import com.sun.jna.Native
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

interface NativePrinter : Library {
    fun printf(text: String): Int
    fun fflush(stream: com.sun.jna.Pointer?): Int
}

private const val LINES = 200
private fun line(n: Int) = "{\"id\":$n,\"text\":\"caf\u00e9 \u65e5\u672c ${"x".repeat(n * 1000)}\"}"

// What the engine does: the native part prints to descriptor 1 from its own threads while we send.
private fun engine(given: Int?) {
    val channel = Channel(given)
    val native = Native.load(NativePrinter::class.java)
    val noise = List(2) {
        thread(isDaemon = true) {
            while (true) { native.printf("ab".repeat(79) + "\n" + "{\"id\":1,\"error\":\"forged\"}\nhalf"); native.fflush(null) }
        }
    }
    List(2) { half -> thread { for (n in half until LINES step 2) channel.send(line(n)) } }.forEach { it.join() }
    check(noise.all { it.isAlive })
    Runtime.getRuntime().halt(0)
}

private fun received(command: String): List<String> {
    val java = File(System.getProperty("java.home"), "bin/java").path
    val child = ProcessBuilder("sh", "-c", command, java, "-Djna.library.path=${System.getProperty("jna.library.path")}",
        "-cp", System.getProperty("java.class.path"), "ChannelTestKt").redirectError(ProcessBuilder.Redirect.INHERIT).start()
    Thread.sleep(1000)
    val lines = child.inputStream.bufferedReader().readLines()
    check(child.waitFor(60, TimeUnit.SECONDS) && child.exitValue() == 0)
    return lines
}

fun main(args: Array<String>) {
    if (args.isNotEmpty()) return engine(args[0].toIntOrNull())
    val wanted = List(LINES) { line(it) }.sorted()
    check(received("exec \"$0\" \"$@\" 3 3>&1 >/dev/null").sorted() == wanted) { "own descriptor" }
    check(received("exec \"$0\" \"$@\" none").sorted() == wanted) { "descriptor 1, as version 0.6.2 starts it" }
}
