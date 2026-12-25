import com.localob.messaging.backend.rust.*
import java.io.File
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.TimeUnit
import kotlin.random.Random

private fun Path.tree(): Map<String, List<Byte>> = toFile().walkTopDown().filter { it.isFile }
    .associate { it.relativeTo(toFile()).path to it.readBytes().toList() }

private fun oldState(parent: Path, bytes: Int = 1000): Path {
    val state = Files.createDirectory(parent.resolve("state"))
    for (name in listOf("account.plist", "hw_info.plist", "journal/0001", "logs/java_rCURRENT.log")) {
        val file = state.resolve(name)
        Files.createDirectories(file.parent)
        Files.write(file, Random.nextBytes(bytes))
    }
    return state
}

private fun start(state: Path): Process = ProcessBuilder(
    ProcessHandle.current().info().command().get(), "-cp", System.getProperty("java.class.path"), "KeptStateTestKt", state.toString()
).inheritIO().start()

fun main(args: Array<String>) {
    args.firstOrNull()?.let { return keepOldState(Path.of(it)) }
    val root = Files.createTempDirectory("kept-state")
    fun folder(name: String) = Files.createDirectory(root.resolve(name))
    try {
        // The first start copies the state, without the logs. A later start leaves both alone.
        val first = oldState(folder("first"))
        val before = first.tree()
        val kept = first.resolveSibling("state-before-209")
        val unrelated = oldState(first.resolveSibling("state-before-209.partial").let { Files.createDirectory(it) })
        val untouched = unrelated.tree()
        keepOldState(first)
        check(unrelated.tree() == untouched)
        check(kept.tree() == before - "logs/java_rCURRENT.log")
        check(Files.getPosixFilePermissions(kept) == PosixFilePermissions.fromString("rwx------"))
        check(kept.toFile().walkTopDown().filter { it.isFile }.all { PosixFilePermissions.toString(Files.getPosixFilePermissions(it.toPath())) == "rw-------" })
        check(first.tree() - "state-version" == before)
        Files.writeString(first.resolve("hw_info.plist"), "rewritten by the new engine")
        keepOldState(first)
        check(kept.tree() == before - "logs/java_rCURRENT.log")

        // A finished copy stays, also when a restore of it was cut short. The same state is not copied twice.
        val again = oldState(folder("again"))
        keepOldState(again)
        val good = again.resolveSibling("state-before-209")
        val complete = good.tree()
        Files.delete(again.resolve("state-version"))
        Files.setPosixFilePermissions(good, PosixFilePermissions.fromString("rwxr-xr-x"))
        keepOldState(again)
        check(PosixFilePermissions.toString(Files.getPosixFilePermissions(good)) == "rwx------")
        check(again.parent.toFile().list()!!.toSet() == setOf("state", "state-before-209"))
        Files.delete(again.resolve("state-version"))
        Files.delete(again.resolve("hw_info.plist"))
        keepOldState(again)
        check(good.tree() == complete)
        check(again.resolveSibling("state-before-209-2").tree() == complete - "hw_info.plist")

        // A new sign-in has nothing to go back to, also after it is complete.
        val fresh = Files.createDirectory(folder("fresh").resolve("state"))
        keepOldState(fresh)
        Files.writeString(fresh.resolve("account.plist"), "signed in with the new engine")
        keepOldState(fresh)
        check(!Files.exists(fresh.resolveSibling("state-before-209")))
        val migrated = oldState(folder("migrated"))
        Files.createFile(migrated.resolve("identity_migrated"))
        keepOldState(migrated)
        check(!Files.exists(migrated.resolveSibling("state-before-209")))

        // Without room for the copy nothing changes, and a later start with room works. CI gives a small file system.
        System.getenv("SMALL_DISK")?.let { disk ->
            val state = oldState(Path.of(disk), 600_000)
            val content = state.tree()
            check(runCatching { keepOldState(state) }.exceptionOrNull() is java.io.IOException)
            check(state.tree() == content)
            check(File(disk).list()!!.toList() == listOf("state"))
            Files.delete(state.resolve("logs/java_rCURRENT.log"))
            Files.delete(state.resolve("journal/0001"))
            keepOldState(state)
            check(state.resolveSibling("state-before-209").tree() == content - "logs/java_rCURRENT.log" - "journal/0001")
            println("A full disk changed nothing.")
        }

        // Killed at any moment, the state stays as it was, and the next start has a whole copy.
        val stages = mutableMapOf<String, Int>()
        for (round in 0 until 30) {
            val state = oldState(folder("kill$round"), 3_000_000)
            val content = state.tree()
            val copy = state.resolveSibling("state-before-209")
            val child = start(state)
            child.waitFor(60L + round * 12, TimeUnit.MILLISECONDS)
            child.destroyForcibly().waitFor()
            check(state.tree() - "state-version" - "state-version.partial" == content)
            val marked = Files.exists(state.resolve("state-version"))
            if (marked) check(copy.tree() == content - "logs/java_rCURRENT.log")
            val stage = when {
                marked -> "after"
                Files.exists(copy) || Files.exists(state.resolve("state-version.partial")) -> "during"
                else -> "before"
            }
            stages.merge(stage, 1, Int::plus)
            keepOldState(state)
            check(copy.tree() == content - "logs/java_rCURRENT.log")
            check(state.parent.toFile().list()!!.toSet() == setOf("state", "state-before-209"))
            state.parent.toFile().deleteRecursively()
        }
        println("Killed $stages")
    } finally {
        root.toFile().deleteRecursively()
    }
}
