import com.sun.jna.Library
import com.sun.jna.Native
import com.sun.jna.NativeLong

internal interface Posix : Library {
    fun dup(fd: Int): Int
    fun dup2(from: Int, to: Int): Int
    fun open(path: String, flags: Int): Int
    fun write(fd: Int, bytes: ByteArray, count: NativeLong): NativeLong
}

private const val WRITE_ONLY = 1
private const val INTERRUPTED = 4

// The native library prints to descriptor 1, also what may be keys. Our frames use another descriptor, and 1 leads nowhere.
// Up to version 0.6.2 the caller reads descriptor 1 and names no other. It can start this file after an update, until it restarts.
internal class Channel(given: Int?) {
    private val posix = Native.load(Posix::class.java)
    private val fd = given ?: posix.dup(1)

    init {
        check(fd > 2 && posix.dup2(posix.open("/dev/null", WRITE_ONLY), 1) == 1)
    }

    @Synchronized
    fun send(line: String) {
        var rest = (line + "\n").toByteArray()
        while (rest.isNotEmpty()) {
            val written = posix.write(fd, rest, NativeLong(rest.size.toLong())).toInt()
            if (written < 0 && Native.getLastError() != INTERRUPTED) return
            if (written > 0) rest = rest.copyOfRange(written, rest.size)
        }
    }
}
