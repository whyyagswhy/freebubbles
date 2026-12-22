import com.localob.messaging.backend.rust.decodeHeif
import java.awt.image.BufferedImage
import java.awt.image.DataBufferInt
import java.io.File
import javax.imageio.IIOImage
import javax.imageio.ImageIO
import javax.imageio.ImageWriteParam

private const val LONGEST_EDGE = 4096u

// Runs in its own process, so a damaged photo cannot stop the messaging session.
fun main(args: Array<String>) {
    System.setProperty("java.awt.headless", "true")
    val (source, target) = args
    heicToJpeg(source, target)
}

internal fun heicToJpeg(source: String, target: String) {
    val photo = decodeHeif(source, LONGEST_EDGE)
    val rgba = photo.premultipliedRgba
    val image = BufferedImage(photo.width.toInt(), photo.height.toInt(), BufferedImage.TYPE_INT_RGB)
    val pixels = (image.raster.dataBuffer as DataBufferInt).data
    for (i in pixels.indices) {
        val at = i * 4
        pixels[i] = (rgba[at].toInt() and 255 shl 16) or (rgba[at + 1].toInt() and 255 shl 8) or (rgba[at + 2].toInt() and 255)
    }
    val writer = ImageIO.getImageWritersByFormatName("jpeg").next()
    ImageIO.createImageOutputStream(File(target)).use { output ->
        writer.output = output
        val quality = writer.defaultWriteParam.apply {
            compressionMode = ImageWriteParam.MODE_EXPLICIT
            compressionQuality = 0.9f
        }
        writer.write(null, IIOImage(image, null, null), quality)
    }
}
