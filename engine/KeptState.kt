import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.COPY_ATTRIBUTES
import java.nio.file.StandardOpenOption.READ
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.PosixFilePermissions

// Since v2.0.0+207 the engine rewrites the saved sign-in on its first start, and v2.0.0+206 cannot read the result.
// So before that start one copy is kept next to the state. Only the holder of the state lock may call this.
// The mark comes last. Until then the state is as the old engine left it, so a start that was cut short can begin again.
internal fun keepOldState(state: Path) {
    val mark = state.resolve("state-version")
    if (Files.exists(mark, NOFOLLOW_LINKS)) return
    val next = state.resolve("state-version.partial")
    Files.deleteIfExists(next)
    if (Files.exists(state.resolve("account.plist")) && !Files.exists(state.resolve("identity_migrated"))) {
        val name = "${state.fileName}-before-209"
        val partial = state.resolveSibling("$name.partial")
        deleteTree(partial)
        // A finished copy is never replaced. After going back, the state can be an unfinished restore, and an older copy the only good one.
        val copies = generateSequence(1) { it + 1 }.map { state.resolveSibling(if (it == 1) name else "$name-$it") }
        if (copies.takeWhile { Files.exists(it, NOFOLLOW_LINKS) }.none { same(state, it) }) {
            try {
                copyPrivate(state, partial)
                Files.move(partial, copies.first { !Files.exists(it, NOFOLLOW_LINKS) }, ATOMIC_MOVE)
            } catch (error: Exception) {
                try { deleteTree(partial) } catch (_: Exception) {}
                throw error
            }
            flush(state.toAbsolutePath().parent)
        }
    }
    Files.writeString(next, "209\n")
    flush(next)
    Files.move(next, mark, ATOMIC_MOVE)
    flush(state)
}

// The logs of the engine hold the text of messages, and no engine reads them again.
private fun copyPrivate(from: Path, to: Path) {
    val folder = PosixFilePermissions.fromString("rwx------")
    val file = PosixFilePermissions.fromString("rw-------")
    Files.walkFileTree(from, object : SimpleFileVisitor<Path>() {
        override fun preVisitDirectory(dir: Path, attrs: BasicFileAttributes): FileVisitResult {
            if (dir == from.resolve("logs")) return FileVisitResult.SKIP_SUBTREE
            Files.createDirectory(to.resolve(from.relativize(dir)), PosixFilePermissions.asFileAttribute(folder))
            return FileVisitResult.CONTINUE
        }

        override fun visitFile(source: Path, attrs: BasicFileAttributes): FileVisitResult {
            val target = to.resolve(from.relativize(source))
            Files.copy(source, target, COPY_ATTRIBUTES, NOFOLLOW_LINKS)
            if (attrs.isRegularFile) {
                Files.setPosixFilePermissions(target, file)
                flush(target)
            }
            return FileVisitResult.CONTINUE
        }

        override fun postVisitDirectory(dir: Path, error: IOException?): FileVisitResult {
            if (error != null) throw error
            flush(to.resolve(from.relativize(dir)))
            return FileVisitResult.CONTINUE
        }
    })
}

private fun files(root: Path): Map<Path, Path> = Files.walk(root).use { paths ->
    paths.filter { Files.isRegularFile(it, NOFOLLOW_LINKS) && !it.startsWith(root.resolve("logs")) }.toList().associateBy { root.relativize(it) }
}

private fun same(state: Path, copy: Path): Boolean = try {
    val kept = files(copy)
    val now = files(state)
    now.keys == kept.keys && now.all { (name, file) -> Files.mismatch(file, kept.getValue(name)) == -1L }
} catch (_: Exception) { false }

private fun deleteTree(root: Path) {
    if (!Files.exists(root, NOFOLLOW_LINKS)) return
    Files.walk(root).use { paths -> paths.sorted(Comparator.reverseOrder()).forEach(Files::delete) }
}

private fun flush(path: Path) = FileChannel.open(path, READ).use { it.force(true) }
