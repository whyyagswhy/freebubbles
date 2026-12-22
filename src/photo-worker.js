import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import Vips from 'wasm-vips'

const most = 100000
const heic = /^ftyp(?:hei[csmx]|hev[cmsx]|mif1|msf1)/

async function openHeic(vips, bytes) {
  const { HeifDecoder } = createRequire(import.meta.url)('libheif-js/wasm-bundle')
  const images = new HeifDecoder().decode(bytes)
  const image = images.find(item => item.is_primary?.()) ?? images[0]
  const width = image.get_width()
  const height = image.get_height()
  if (width * height > 100e6) throw new Error('Too many pixels.')
  const data = await new Promise((resolve, reject) => image.display({ data: new Uint8ClampedArray(width * height * 4), width, height },
    shown => shown ? resolve(shown.data) : reject(new Error('Not readable.'))))
  const pixels = vips.Image.newFromMemory(data, width, height, 4, 'uchar').copy({ interpretation: 'srgb' })
  return size => pixels.thumbnailImage(size, { height: size, size: 'down' })
}

const [, , source, target] = process.argv
const bytes = readFileSync(source)
const vips = await Vips({ dynamicLibraries: [] })
const fit = heic.test(bytes.toString('latin1', 4, 12)) ? await openHeic(vips, bytes) :
  size => vips.Image.thumbnailBuffer(bytes, size, { height: size, size: 'down' })
let photo
for (const [size, Q] of target ? [[4096, 90]] : [[1568, 80], [1568, 60], [1200, 60], [900, 50], [600, 40], [300, 40]]) {
  const image = fit(size)
  photo = (image.hasAlpha() ? image.flatten({ background: [255, 255, 255] }) : image).jpegsaveBuffer({ Q, keep: 'none' })
  if (photo.length <= most) break
}
if (target) writeFileSync(target, photo, { mode: 0o600 })
else process.stdout.write(photo)
