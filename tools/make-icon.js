'use strict'

/**
 * Generates build/icon.ico from the official DeepSeek whale.
 *
 * The mark is vendored at build/whale.svg (copied verbatim from
 * @deepseek-ai/dsh-web-frontend's dist/favicon.svg) and rendered through
 * Electron itself — the toolchain already depends on Chromium, so no SVG
 * rasterizer needs to join the dependency list. Smaller sizes are downscales
 * of one 512px master rather than re-renders, then the ICO is packed by hand
 * with PNG payloads (Windows has accepted PNG-in-ICO since Vista, and
 * electron-builder wants a 256px entry present).
 *
 *   npm run icon
 */

const { app, BrowserWindow, nativeImage } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { resolveDshFile, DSH_FAVICON } = require('../src/dsh-paths')

const BUILD_DIR = path.join(__dirname, '..', 'build')
const LOCAL_SVG = path.join(BUILD_DIR, 'whale.svg')
const OUT_FILE = path.join(BUILD_DIR, 'icon.ico')

/** Rendered once at 2x the largest target so every downscale has pixels to spare. */
const MASTER = 512
const SIZES = [256, 128, 64, 48, 32, 24, 16]

/** DeepSeek brand blue, matching the plate on their own app icon. */
const PLATE = '#4D6BFE'
/** Fraction of the plate the whale occupies, and the plate's corner rounding. */
const GLYPH_SCALE = 0.62
const CORNER_RADIUS = 0.22

/**
 * The mark is DeepSeek's, so this repo does not carry a copy of it: the icon
 * is generated against whatever dsh is installed on the build machine, which
 * also keeps it in step with that version. A `build/whale.svg` you drop in
 * yourself wins — useful for offline builds or a custom mark.
 */
function locateWhale() {
  if (fs.existsSync(LOCAL_SVG)) return LOCAL_SVG
  const installed = resolveDshFile(DSH_FAVICON)
  if (installed) return installed
  throw new Error(
    '找不到图标素材。请先安装 dsh（npm i -g @deepseek-ai/dsh），\n' +
    `或自备一份 SVG 放到 ${LOCAL_SVG}`,
  )
}

function readWhalePath() {
  const file = locateWhale()
  const svg = fs.readFileSync(file, 'utf8')
  // The source ships one path with a prefers-color-scheme rule; take the
  // geometry and set our own fill so the icon never depends on OS theme.
  const match = /\sd="([^"]+)"/.exec(svg)
  if (!match) throw new Error(`no path data found in ${file}`)
  const viewBox = /viewBox="([^"]+)"/.exec(svg)?.[1] ?? '0 0 50 50'
  return { d: match[1], viewBox, source: file }
}

function buildPage({ d, viewBox }) {
  const inset = ((1 - GLYPH_SCALE) / 2) * 100
  return `<!DOCTYPE html>
<meta charset="utf-8">
<style>
  html, body { margin: 0; width: ${MASTER}px; height: ${MASTER}px; background: transparent; }
  .plate {
    position: absolute; inset: 0; background: ${PLATE};
    border-radius: ${CORNER_RADIUS * 100}%;
  }
  svg { position: absolute; inset: ${inset}%; width: ${GLYPH_SCALE * 100}%; height: ${GLYPH_SCALE * 100}%; }
</style>
<div class="plate"></div>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" fill="none">
  <path d="${d}" fill="#ffffff" fill-rule="nonzero"/>
</svg>`
}

/** ICONDIR + one ICONDIRENTRY per image + the PNG payloads, in that order. */
function packIco(images) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)              // reserved
  header.writeUInt16LE(1, 2)              // type: icon
  header.writeUInt16LE(images.length, 4)

  const directory = Buffer.alloc(16 * images.length)
  let offset = header.length + directory.length

  images.forEach(({ size, png }, index) => {
    const at = index * 16
    // 256 is encoded as 0 in the single-byte dimension fields.
    directory.writeUInt8(size >= 256 ? 0 : size, at)
    directory.writeUInt8(size >= 256 ? 0 : size, at + 1)
    directory.writeUInt8(0, at + 2)       // palette size
    directory.writeUInt8(0, at + 3)       // reserved
    directory.writeUInt16LE(1, at + 4)    // colour planes
    directory.writeUInt16LE(32, at + 6)   // bits per pixel
    directory.writeUInt32LE(png.length, at + 8)
    directory.writeUInt32LE(offset, at + 12)
    offset += png.length
  })

  return Buffer.concat([header, directory, ...images.map((image) => image.png)])
}

async function main() {
  const whale = readWhalePath()

  const win = new BrowserWindow({
    width: MASTER,
    height: MASTER,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    useContentSize: true,
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false },
  })

  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildPage(whale))}`)
  // One frame after load so the rounded plate and glyph are both composited.
  await new Promise((resolve) => setTimeout(resolve, 400))

  const master = await win.webContents.capturePage()
  win.destroy()

  if (master.isEmpty()) throw new Error('capturePage returned an empty image')

  const images = SIZES.map((size) => ({
    size,
    png: size === MASTER
      ? master.toPNG()
      : master.resize({ width: size, height: size, quality: 'best' }).toPNG(),
  }))

  fs.mkdirSync(BUILD_DIR, { recursive: true })
  fs.writeFileSync(OUT_FILE, packIco(images))

  const kb = (fs.statSync(OUT_FILE).size / 1024).toFixed(1)
  console.log(`source: ${whale.source}`)
  console.log(`wrote ${OUT_FILE} (${kb} KB, sizes: ${SIZES.join(', ')})`)
}

app.disableHardwareAcceleration()
app.whenReady()
  .then(main)
  .then(() => app.exit(0))
  .catch((error) => {
    console.error(error)
    app.exit(1)
  })
