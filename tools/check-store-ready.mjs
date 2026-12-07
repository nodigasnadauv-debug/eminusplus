// Chrome Web Store preflight (code-side). Does NOT publish.
// node tools/check-store-ready.mjs
import fs from 'node:fs'
import path from 'node:path'

let okCount = 0, gapCount = 0, failCount = 0
const ok = (m) => { okCount++; console.log('OK   ' + m) }
const gap = (m) => { gapCount++; console.log('GAP  ' + m) }
const fail = (m) => { failCount++; console.log('FAIL ' + m) }

function read(p) { return fs.readFileSync(p, 'utf8') }
function exists(p) { return fs.existsSync(p) }

function walk(dir, acc = []) {
  if (!exists(dir)) return acc
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, acc)
    else acc.push(p)
  }
  return acc
}

// 1. Manifest
let manifest = null
if (!exists('manifest.json')) fail('manifest.json ausente')
else {
  try {
    manifest = JSON.parse(read('manifest.json'))
    ok('manifest.json válido')
  } catch (e) { fail('manifest.json no es JSON: ' + e.message) }
}

if (manifest) {
  if (manifest.manifest_version === 3) ok('MV3'); else fail('manifest_version != 3')
  if (manifest.name) ok('name'); else fail('name ausente')
  if (/^\d+\.\d+\.\d+$/.test(String(manifest.version || ''))) ok('version semver'); else fail('version no semver')
  if (manifest.description) ok('description'); else fail('description ausente')
  if (!manifest.update_url) ok('sin update_url (CWS maneja actualizaciones)'); else fail('update_url presente; quitar para CWS')
  const icons = manifest.icons || {}
  for (const size of ['16','32','48','128']) {
    const p = icons[size]
    if (p && exists(p)) ok(`icon ${size}`); else fail(`icon ${size} ausente`)
  }
  const perms = [...(manifest.permissions || []), ...(manifest.host_permissions || [])]
  if (!perms.includes('<all_urls>') && !perms.includes('*://*/*')) ok('sin acceso total'); else fail('host permission demasiado amplia')
  if (!perms.some(p => String(p).includes('100.101.135.90'))) ok('sin IP privada'); else fail('IP privada en permissions')
  if (!(manifest.host_permissions || []).some(p => String(p).startsWith('http://') && !String(p).includes('localhost'))) ok('host_permissions sin http público'); else gap('host_permissions con http no-localhost; revisar CWS')
  const csp = (manifest.content_security_policy || {}).extension_pages || ''
  if (csp.includes("script-src 'self'")) ok('CSP script-src self'); else fail('CSP script-src no es self')
  if (csp.includes('unsafe-eval')) fail('CSP unsafe-eval'); else ok('sin unsafe-eval')
}

// 2. Package files
const requiredPackage = ['manifest.json', 'dist/background.js', 'dist/main.js', 'assets/icon16.png', 'assets/icon32.png', 'assets/icon48.png', 'assets/icon128.png']
for (const p of requiredPackage) { if (exists(p)) ok('archivo ' + p); else fail('archivo ausente ' + p) }

// content scripts referenciados
for (const cs of (manifest?.content_scripts || [])) {
  for (const js of (cs.js || [])) { if (exists(js)) ok('content_script ' + js); else fail('content_script ausente ' + js) }
  if (String(cs.matches || '').includes('*://*/*')) fail('content script <all_urls>-style')
}

// web accessible resources
for (const war of (manifest?.web_accessible_resources || [])) {
  for (const r of (war.resources || [])) {
    if (r.includes('*') && r.endsWith('*')) { // assets/* ok
      if (exists(r.replace(/\*$/, '')) || r === 'assets/*') ok('war ' + r); else gap('war posiblemente ausente ' + r)
    } else if (exists(r)) ok('war ' + r); else fail('war ausente ' + r)
  }
}

// 3. Scan shipped code for secrets / private infra
const packageFiles = ['manifest.json', ...walk('dist').filter(p => !p.endsWith('.map')), ...walk('assets')]
const secretPatterns = [
  [/85b7e205[0-9a-f]+/i, 'WAHA API key hardcodeada'],
  [/ef51ca2a[0-9a-f]+/i, 'VM_CYCLE_SECRET hardcodeado'],
  [/5823cedc[0-9a-f]+/i, 'relay secret hardcodeado'],
  [/AIzaSy[0-9A-Za-z_-]+/, 'Firebase key pública embebida? revisar'],
  [/-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY-----/, 'private key'],
  [/100\.101\.135\.90/, 'IP privada'],
  [/clients2\.google\.com\/service\/update2\/crx/, 'update_url CWS'],
]
for (const f of packageFiles) {
  if (!/\.(js|mjs|json|html|css|txt|md)$/i.test(f)) continue
  let s = ''
  try { s = read(f) } catch { continue }
  for (const [re, label] of secretPatterns) {
    if (re.test(s)) fail(`${label} en ${f}`)
  }
}
ok('scan básico de secretos / infra privada')

// 4. Known multi-tenant + CWS markers
const bg = exists('dist/background.js') ? read('dist/background.js') : ''
if (/WAHA_KEY_INTERNO\s*=\s*['"]{2}/.test(bg)) ok('WAHA key no embebida'); else fail('WAHA_KEY_INTERNO no está vacía')
if (/eminususer/.test(bg) && /eminuspass/.test(bg)) ok('credenciales por usuario en payload'); else fail('falta eminususer/eminuspass por usuario')

// 5. Store metadata docs
if (exists('docs/chrome-web-store.md')) ok('docs/chrome-web-store.md'); else gap('docs/chrome-web-store.md ausente')
if (exists('docs/privacy-policy.md')) ok('docs/privacy-policy.md'); else gap('docs/privacy-policy.md ausente')

console.log(`\nResumen CWS preflight: OK=${okCount} GAP=${gapCount} FAIL=${failCount}`)
if (failCount > 0) process.exit(1)
