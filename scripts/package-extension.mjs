// Package only public Chrome extension files for Chrome Web Store.
// node scripts/package-extension.mjs
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.cwd()
const release = path.join(root, 'release')
const stage = path.join(release, 'store-package')
const zipPath = path.join(release, 'eminus-plus-store.zip')

// verify first
const check = spawnSync(process.execPath, ['tools/check-store-ready.mjs'], { stdio: 'inherit' })
if (check.status !== 0) process.exit(check.status || 1)

fs.rmSync(stage, { recursive: true, force: true })
fs.mkdirSync(stage, { recursive: true })

// minimal package: manifest + dist + assets. Exclude tools/docs/tests.
for (const item of ['manifest.json', 'dist', 'assets']) {
  const src = path.join(root, item)
  const dest = path.join(stage, item)
  if (!fs.existsSync(src)) continue
  fs.cpSync(src, dest, { recursive: true, filter: (p) => !p.endsWith('.map') })
}

// strip accidental local files from copied dirs
for (const bad of ['.eminus-token', '.relay-token.json', '.env', '.env.local']) {
  const p = path.join(stage, bad); if (fs.existsSync(p)) fs.rmSync(p)
}

fs.rmSync(zipPath, { force: true })

let zipped = false
if (process.platform === 'win32') {
  // Windows 10+ ships bsdtar; Compress-Archive fallback
  const tar = spawnSync('tar', ['-a', '-c', '-f', zipPath, '-C', stage, '.'], { stdio: 'inherit' })
  zipped = tar.status === 0
  if (!zipped) {
    const ps = `Compress-Archive -Path '${stage}\\*' -DestinationPath '${zipPath}' -Force`
    const pw = spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'inherit' })
    zipped = pw.status === 0
  }
} else {
  const tar = spawnSync('zip', ['-r', zipPath, '.'], { cwd: stage, stdio: 'inherit' })
  zipped = tar.status === 0
  if (!zipped) {
    const t = spawnSync('tar', ['-a', '-c', '-f', zipPath, '-C', stage, '.'], { stdio: 'inherit' })
    zipped = t.status === 0
  }
}

if (!zipped) {
  console.error('No se pudo crear zip. Staging listo en', stage)
  console.error('Podés comprimir manualmente el contenido de esa carpeta.')
  process.exit(1)
}
console.log('Paquete:', zipPath)
