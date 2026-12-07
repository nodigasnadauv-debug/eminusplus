// language: JavaScript, file: tools/eminus-auto-renew.mjs, target: Node 20+, run: node tools/eminus-auto-renew.mjs --help
// Renovación automática del token de Eminus (patrón verificado de stn.os)
// Exports: emLogin, emEncryptPassword, jwtExp, renewPhone, getCredentialsForPhone
// CLI: node tools/eminus-auto-renew.mjs [--file <path>] [--docId <docId>] [--check] [--stdout-token]

import fs from "node:fs"
import path from "node:path"
import https from "node:https"
import { fileURLToPath } from "node:url"
import { webcrypto as nodeCrypto } from "node:crypto"

// Node 18 no expone `crypto` global sin flag; usamos webcrypto de node:crypto
const crypto = globalThis.crypto || nodeCrypto

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "..")
const CERT_PATH = path.resolve(HERE, "certs", "uv-fixed-ca.pem")

// Constantes (idem stn.os gateway.mjs líneas 1358-1362)
const EM_BASE = "https://eminus.uv.mx"
const EM_API4 = EM_BASE + "/eminusapi/api"
const EM_SECRET_APP_KEY = "ow7dxys8glfor9tnc2ansdfo1etkgjcv"
const EM_PVBKDF2_ITER = 100

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36"

// Firebase del proyecto Eminus Plus (eminusplus): las credenciales viven en
// Firestore `waConfig/eminusCreds`. La VM no tiene acceso admin; pedimos las
// credenciales al cerebro (worker.js) con X-VM-Key, igual que hace el resto
// del sistema. Proyecto anterior yezer-e9532 NO se usa.
const RELAY_URL = (process.env.RELAY_URL || process.env.EP_RELAY_URL || "https://eminusplus.vercel.app").replace(/\/+$/, "")
const VM_KEY = process.env.VM_CYCLE_SECRET || process.env.EP_VM_SECRET || process.env.WM_VM_SECRET || ""

// FEATURE CWS — multiusuario público. Por defecto NO usar credenciales globales.
// Fallback global `waConfig/eminusCreds` sólo con EP_ALLOW_GLOBAL_EMINUS_FALLBACK=1.
const ALLOW_GLOBAL_EMINUS_FALLBACK = process.env.EP_ALLOW_GLOBAL_EMINUS_FALLBACK === '1'

let UV_CA = null
try {
  UV_CA = fs.readFileSync(CERT_PATH, "utf8")
} catch {
  // certificado no encontrado — se usará fallback rejectUnauthorized:false
}

function emB64(bytes) {
  return Buffer.from(bytes).toString("base64")
}

// idem encryptData() del bundle oficial / stn.os línea 1456
async function emEncryptPassword(plain) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(16))
  const enc = new TextEncoder()
  const base = await crypto.subtle.importKey("raw", enc.encode(EM_SECRET_APP_KEY), "PBKDF2", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-1", salt, iterations: EM_PVBKDF2_ITER }, base, 256)
  const key = await crypto.subtle.importKey("raw", bits, { name: "AES-CBC" }, false, ["encrypt"])
  const ct = await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, enc.encode(plain))
  const out = new Uint8Array(32 + ct.byteLength)
  out.set(salt, 0); out.set(iv, 16); out.set(new Uint8Array(ct), 32)
  return emB64(out)
}

// TLS pineando CA + fallback (idem stn.os uvFetchStrict línea 1414)
async function uvFetchStrict(urlStr, init) {
  if (UV_CA) {
    try {
      const u = new URL(urlStr)
      const strict = await new Promise((resolve, reject) => {
        const req = https.request({
          hostname: u.hostname, path: u.pathname + u.search,
          method: init.method || "GET", servername: u.hostname,
          timeout: 20000, headers: init.headers || {},
          ca: [UV_CA], rejectUnauthorized: true,
        }, (res) => {
          const chunks = []
          res.on("data", (d) => chunks.push(d))
          res.on("end", () => resolve({
            status: res.statusCode,
            ok: (res.statusCode >= 200 && res.statusCode < 300),
            text: () => Promise.resolve(Buffer.concat(chunks).toString("utf8")),
            arrayBuffer: () => Promise.resolve(Buffer.concat(chunks).buffer.slice(0)),
            url: urlStr,
            headers: res.headers,
            getSetCookieList: res.headers["set-cookie"] || [],
          }))
        })
        req.setTimeout(20000, () => { req.destroy(new Error("TLS request timeout")) })
        req.on("error", reject)
        if (init.body !== undefined && init.body !== null) req.write(init.body)
        req.end()
      })
      return strict
    } catch (e) {
      if (process.env.TLS_STRICT === "1") throw e
    }
  }
  return uvFetch(urlStr, init)
}

async function uvFetch(urlStr, init) {
  const u = new URL(urlStr)
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search,
      method: init.method || "GET", servername: u.hostname,
      timeout: 20000, headers: init.headers || {},
      rejectUnauthorized: false,
    }, (res) => {
      const chunks = []
      res.on("data", (d) => chunks.push(d))
      res.on("end", () => resolve({
        status: res.statusCode,
        ok: (res.statusCode >= 200 && res.statusCode < 300),
        text: () => Promise.resolve(Buffer.concat(chunks).toString("utf8")),
        arrayBuffer: () => Promise.resolve(Buffer.concat(chunks).buffer.slice(0)),
        url: urlStr,
        headers: res.headers,
        getSetCookieList: res.headers["set-cookie"] || [],
      }))
    })
    req.setTimeout(20000, () => { req.destroy(new Error("TLS request timeout")) })
    req.on("error", reject)
    if (init.body !== undefined && init.body !== null) req.write(init.body)
    req.end()
  })
}

function emJarMerge(jar, res) {
  const out = { ...(jar || {}) }
  try {
    const set = res.getSetCookieList
      ? (res.getSetCookieList || [])
      : (res.headers.getSetCookie ? res.headers.getSetCookie() : [])
    for (const c of set) {
      const pair = String(c).split(";")[0]
      const i = pair.indexOf("=")
      if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim()
    }
  } catch {}
  return out
}

function emCookieHeader(jar) {
  const ks = Object.keys(jar || {})
  return ks.length ? ks.map(k => k + "=" + jar[k]).join("; ") : ""
}

async function emRaw(method, url, { jwt, jar, body, referer }) {
  const headers = {
    "User-Agent": UA,
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "es-419,es;q=0.9",
    "Accept-Encoding": "identity",
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    "Referer": referer || (EM_BASE + "/eminus4/page/course/activity/review"),
  }
  if (jwt) headers["Authorization"] = "Bearer " + jwt
  const ck = emCookieHeader(jar)
  if (ck) headers["Cookie"] = ck
  const init = { method, headers, redirect: "follow" }
  if (body !== undefined && method !== "GET") {
    headers["Content-Type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  const res = await uvFetchStrict(url, init)
  const jar2 = emJarMerge(jar, res)
  const txt = await res.text()
  return { status: res.status, txt, jar: jar2 }
}

function emParse(txt) {
  const t = (txt || "").trim()
  if (!t) return null
  try { return JSON.parse(t) }
  catch {
    if (t.startsWith("<")) throw new Error("Respuesta HTML inesperada en autenticación")
    return t
  }
}

// login con usuario/contraseña eminus → { jwt, exp, jar }
async function emLogin(user, pass) {
  const passwordWeb = await emEncryptPassword(pass)
  const res = await emRaw("POST", EM_API4 + "/auth", { jar: {}, body: { username: user.trim(), password: passwordWeb } })
  if (res.status === 401) throw new Error("Credenciales Eminus invalidas")
  if (res.status < 200 || res.status >= 300) throw new Error("HTTP " + res.status + " en autenticación Eminus")
  const data = emParse(res.txt) || {}
  if (!data.accessToken) throw new Error("Login Eminus sin accessToken")
  let exp
  try { exp = parseFloat(data.tokenExpirationEpoch) || Date.now() / 1000 + 7000; }
  catch { exp = Date.now() / 1000 + 7000; }
  return { jwt: data.accessToken, exp, jar: res.jar }
}

// credenciales Eminus por phone / global (Firestore `eminusplus` vía relay)

async function emCredsFromDoc(docId) {
  // Credenciales Eminus en Firestore `eminusplus` `waAccts/<phone>` o
  // `waConfig/eminusCreds`, servidas por el cerebro (worker.js) con X-VM-Key.
  // `docId` se conserva por compatibilidad CLI; renewPhone pasa phone.
  if (!VM_KEY) return null
  const headers = { "X-VM-Key": VM_KEY, "Origin": "chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf" }
  let r
  try { r = await fetch(RELAY_URL + "/api/wa/eminus-creds", { headers }) } catch { return null }
  if (!r.ok) return null
  const j = await r.json().catch(() => null)
  if (!j?.ok) return null
  const emUser = String(j.emUser || "").trim()
  const emPass = String(j.emPass || "").trim()
  if (!emUser || !emPass) return null
  return { docId: docId || "eminusplus", emUser, emPass }
}

// obtener credenciales: env → Firestore
async function getCredentials(docIdEnv) {
  // 1) variables de entorno
  if (process.env.EMINUS_USERNAME && process.env.EMINUS_PASSWORD) {
    return {
      emUser: process.env.EMINUS_USERNAME.trim(),
      emPass: process.env.EMINUS_PASSWORD.trim(),
    }
  }
  // 2) Firestore eminusplus `waConfig/eminusCreds` (vía cerebro con X-VM-Key)
  const docId = docIdEnv || null
  const creds = await emCredsFromDoc(docId)
  if (!creds) throw new Error("No hay credenciales Eminus (env EMINUS_USERNAME/EMINUS_PASSWORD ni Firestore eminusplus waConfig/eminusCreds)")
  return { emUser: creds.emUser, emPass: creds.emPass }
}

// renovación condicional: `eminusKvFresh` de stn.os con umbral
// RENEW_BEFORE = 300 (renova 5 minutos antes de que venzan las 2 horas de sesión).
const SESSION_TTL = 7200      // sesión Eminus ~2 h
const RENEW_BEFORE = 300      // renovar 5 min antes de exp

// Multi-tenant: obtener credenciales por teléfono desde el relay
// Orden: 1) relay con query ?phone=  2) fallback global (env/Firestore) SOLO si el phone no tiene creds propias
async function getCredentialsForPhone(phone) {
  // 1) Relay con phone-specific creds
  if (VM_KEY) {
    const headers = { "X-VM-Key": VM_KEY, "Origin": "chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf" }
    try {
      const r = await fetch(RELAY_URL + "/api/wa/eminus-creds?phone=" + encodeURIComponent(phone), { headers })
      if (r.ok) {
        const j = await r.json().catch(() => null)
        if (j?.ok) {
          const emUser = String(j.emUser || "").trim()
          const emPass = String(j.emPass || "").trim()
          if (emUser && emPass) return { emUser, emPass, source: "relay" }
        }
      }
    } catch {}
  }
  // 2) Fallback global SOLO opt-in (EP_ALLOW_GLOBAL_EMINUS_FALLBACK=1).
  // Público/multiusuario: sin creds propias por phone NO se renueva con
  // credenciales de otro usuario (`waConfig/eminusCreds` / env global).
  if (ALLOW_GLOBAL_EMINUS_FALLBACK) {
    const globalCreds = await getCredentials(null)
    return { ...globalCreds, source: "global" }
  }
  throw new Error("Sin credenciales Eminus para este teléfono (waAccts/<phone>.eminususer/eminuspass). Fallback global requiere EP_ALLOW_GLOBAL_EMINUS_FALLBACK=1.")
}

// Renovación por teléfono — API para VM fan-out (no usa CLI)
export async function renewPhone(phone, { ifNeeded = true, session = null } = {}) {
  const now = Math.floor(Date.now() / 1000)
  if (ifNeeded && session?.jwt && session?.exp && (session.exp - now > RENEW_BEFORE)) {
    return { jwt: session.jwt, exp: session.exp, renewed: false, session }
  }
  const creds = await getCredentialsForPhone(phone)
  const { jwt, exp, jar } = await emLogin(creds.emUser, creds.emPass)
  const newSession = { jwt, exp, jar }
  return { jwt, exp, renewed: true, session: newSession, expAt: exp }
}

export { emLogin, emEncryptPassword, jwtExp, getCredentialsForPhone }

function jwtExp(token) {
  try {
    const payloadB = String(token).split(".")[1] || ""
    let padded = payloadB.replace(/-/g, "+").replace(/_/g, "/")
    while (padded.length % 4) padded += "="
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
    const exp = Number(payload.exp || 0)
    return Number.isFinite(exp) ? exp : 0
  } catch { return 0 }
}

// escribir token en archivo con permisos 600 best-effort
function writeTokenFile(filePath, token) {
  fs.writeFileSync(filePath, token, { mode: 0o600 })
  // chmod 600 best-effort en Windows no hace nada, en Unix sí
  try { fs.chmodSync(filePath, 0o600) } catch {}
}

function printHelp() {
  console.log(`Uso: node tools/eminus-auto-renew.mjs [opciones]
Opciones:
  --file <path>       Escribe el token en el archivo (chmod 600 best-effort)
  --docId <docId>     (compat) Id del doc; las credenciales viven en Firestore eminusplus waConfig/eminusCreds
  --phone <P>         Teléfono para credenciales multi-tenant (query al relay ?phone=)
  --check             No imprime el token; imprime metadata: OK token len=N exp=<epoch> user check
  --stdout-token      Imprime el token en stdout (explícito, para piping)
  --if-needed         Renueva sólo si el JWT actual (en --file o EMINUS_TOKEN) vence en <300 s (5 min); si no, no-op
  --help              Muestra esta ayuda
`)
}

async function main() {
  const args = process.argv.slice(2)
  let filePath = null
  let docId = null
  let check = false
  let stdoutToken = false
  let help = false
  let ifNeeded = false

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--file" && i + 1 < args.length) { filePath = args[++i]; continue }
    if (a === "--docId" && i + 1 < args.length) { docId = args[++i]; continue }
    if (a === "--check") { check = true; continue }
    if (a === "--stdout-token") { stdoutToken = true; continue }
    if (a === "--if-needed") { ifNeeded = true; continue }
    if (a === "--help") { help = true; continue }
  }

  if (help || args.length === 0) {
    printHelp()
    process.exit(0)
  }

  try {
    // renovación condicional (mismo criterio que `eminusKvFresh` con umbral
    // RENEW_BEFORE=300s, no `RENEW_BEFORE=180` de stn.os): renueva sólo si el
    // JWT actual le quedan menos de 5 min (o ya venció / no se puede leer).
    if (ifNeeded) {
      let current = ""
      if (filePath) {
        try { current = fs.readFileSync(filePath, "utf8").trim() } catch {}
      } else if (process.env.EMINUS_TOKEN) {
        current = String(process.env.EMINUS_TOKEN).trim()
      }
      const now = Math.floor(Date.now() / 1000)
      const exp = jwtExp(current)
      const remaining = exp ? exp - now : -1
      if (exp && remaining > RENEW_BEFORE) {
        console.log("OK sin renovación; remaining=" + remaining + "s exp=" + exp + " (renova con menos de " + RENEW_BEFORE + "s)")
        process.exit(0)
      }
      console.log("renovar: remaining=" + remaining + "s exp=" + exp + " (umbral " + RENEW_BEFORE + "s)")
    }

    const creds = await getCredentials(docId)
    const { jwt, exp } = await emLogin(creds.emUser, creds.emPass)

    if (filePath) {
      writeTokenFile(filePath, jwt)
      if (!check && !stdoutToken) {
        console.log("Token escrito en " + filePath)
      }
    }

    if (check) {
      console.log("OK token len=" + jwt.length + " exp=" + Math.floor(exp) + " user check")
    } else if (stdoutToken) {
      console.log(jwt)
    } else if (!filePath) {
      // Sin --file ni --check ni --stdout-token: solo metadata
      console.log("OK token len=" + jwt.length + " exp=" + Math.floor(exp))
    }

    process.exit(0)
  } catch (e) {
    const msg = e.message || String(e)
    if (msg.includes("Credenciales Eminus invalidas") || msg.includes("401")) {
      console.error("credenciales Eminus invalidas")
      process.exit(1)
    }
    if (msg.includes("No hay credenciales")) {
      console.error(msg)
      process.exit(2)
    }
    console.error(msg)
    process.exit(1)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()

