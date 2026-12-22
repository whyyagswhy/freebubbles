import java.io.File
import java.util.Base64
import javax.imageio.ImageIO

// 320 by 240 pixels: green top left, blue bottom right, red elsewhere.
private const val PHOTO =
    "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAVZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAA" +
    "AAAERAAAEAAQAAAAABegABAAAAAAAAAeEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAA5waXRtAAAAAAABAAAA1mlwcnAA" +
    "AAC3aXBjbwAAAHhodmNDAQNwAAAAkAAAAAAAPPAA/P34+AAADwNgAAEAGEABDAH//wNwAAADAJAAAAMAAAMAPLoCQGEAAQArQgEBA3AAAAMAkA" +
    "AAAwAAAwA8oAoIDxZbqSSmubgIaDAgAAADAyAAAAMAIWIAAQAHRAHBcrBiQAAAABNjb2xybmNseAABAA0ABoAAAAAUaXNwZQAAAAAAAAFAAAAA" +
    "8AAAABBwaXhpAAAAAAMICAgAAAAXaXBtYQAAAAAAAAABAAEEgQIDBAAAAeltZGF0AAAB3SgBrw7IIcbBLjSDAcnX9K8f//K9H//qFpA1iZtNHR" +
    "5WZ0TU+XDT4+NkOWiTPCPUp7P9N4f7VEf+lSaFGf2IuIhi8lj5Jygq4o+SdSyadkw5O+BwnQTBMaGZlkzF9CJvRBR0OeWTLzfJ/4P2Iu0kWf20" +
    "+TECfVi8gAAWsKMIdMu8M2SCjbcQAqameoX74v1B614zvJ7lGbkKQREua2PCACRtOD0ATOWuqc1JM8pykdy+ImI3f/MODIK84gKVDhwmaM0yhy" +
    "NOjow5H+Zf0fn/n4Fon2nob1jE8PqMEyUiE3GZPVEUOGhk/9ZF2sccSTqT7tagyCsDvmcJYB/CWCrTgoWE3H5nnWCS1MrZNrhs9Y15t4o3ROkm" +
    "E40/KtNDeN6GAAAbqVNLjGEsQBlaQNbugDzUrf4TH3owr+nN80aih6cEz6G7HRP5T1a4nnw66HyAMdqQ/CAsUMhwPj7uF4jk+IN5jS59enVrxW" +
    "LTluAy7qvwWogAAAMAD6iHAAADAAakQAOtviR0Ob5o1FD04Jn0N2Oifynq/CkxAAnj3sF4kaSpSZQr6tcHarn2nf7nmF0oBmHmEQZJNWSLXAAK" +
    "AQdFAhvlEIjDtxGMowlwTvr3KP7rD2p7qAAAAwAAAwDigA=="

fun main() {
    val folder = File.createTempFile("heic", null).apply { delete(); mkdirs() }
    try {
        val source = File(folder, "photo.heic").apply { writeBytes(Base64.getDecoder().decode(PHOTO)) }
        val target = File(folder, "photo.jpg")
        heicToJpeg(source.path, target.path)
        check(target.readBytes().take(3) == listOf(0xff, 0xd8, 0xff).map { it.toByte() })
        val image = ImageIO.read(target)
        check(image.width == 320 && image.height == 240)
        fun strongest(x: Int, y: Int) = image.getRGB(x, y).let { rgb -> listOf(16, 8, 0).maxBy { rgb shr it and 255 } }
        check(strongest(10, 10) == 8 && strongest(310, 230) == 0 && strongest(310, 10) == 16)
        source.writeText("not a photo")
        check(runCatching { heicToJpeg(source.path, target.path) }.isFailure)
    } finally {
        folder.deleteRecursively()
    }
}
