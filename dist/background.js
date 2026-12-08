// Eminus Plus (c) 2026 - Todos los derechos reservados.
// Prohibida su copia, reproduccion o uso no autorizado. Ver LICENSE.
// Background script for the Eminus extension — v3.0 robusto sin reintentos-contador
// ROBUSTEZ: sesión MiUV asegurada ANTES de pedir datos (ensure), no después del error.
// Credenciales en espejo session+local, flag de sesión, single-flight global, timeouts cortos.

// Dual storage: session (efímera) + local (respaldo ante reinicio del SW)
async function credsWrite(creds) {
  const payload = { ep_miuv_creds: creds };
  try { if (chrome.storage.session) await chrome.storage.session.set(payload); } catch {}
  try { await chrome.storage.local.set(payload); } catch {}
}
async function credsRead() {
  try {
    if (chrome.storage.session) {
      const s = await chrome.storage.session.get(['ep_miuv_creds']).catch(()=>null);
      if (s && s.ep_miuv_creds && s.ep_miuv_creds.username) return s.ep_miuv_creds;
    }
  } catch {}
  try {
    const l = await chrome.storage.local.get(['ep_miuv_creds']).catch(()=>null);
    if (l && l.ep_miuv_creds && l.ep_miuv_creds.username) {
      // Rehidrata session si se perdió por reinicio del SW
      try { if (chrome.storage.session) await chrome.storage.session.set({ ep_miuv_creds: l.ep_miuv_creds }); } catch {}
      return l.ep_miuv_creds;
    }
  } catch {}
  return null;
}
async function credsClear() {
  try { if (chrome.storage.session) await chrome.storage.session.remove(['ep_miuv_creds']); } catch {}
  try { await chrome.storage.local.remove(['ep_miuv_creds']); } catch {}
}

// Flag de sesión MiUV válida (memoria + persistido para sobrevivir reinicios del SW)
let _miuvSessionOk = false;
let _miuvSessionTs = 0;
const MIUV_SESSION_TTL = 30 * 60 * 1000;
async function loadSessionFlag() {
  try {
    const d = await chrome.storage.local.get(['ep_miuv_session']).catch(()=>null);
    if (d && d.ep_miuv_session && d.ep_miuv_session.ok) {
      _miuvSessionOk = true;
      _miuvSessionTs = d.ep_miuv_session.ts || 0;
    }
  } catch {}
}
async function setSessionFlag(ok) {
  _miuvSessionOk = ok;
  _miuvSessionTs = ok ? Date.now() : 0;
  try {
    if (ok) await chrome.storage.local.set({ ep_miuv_session: { ok: true, ts: _miuvSessionTs } });
    else await chrome.storage.local.remove(['ep_miuv_session']);
  } catch {}
}
function isSessionFresh() {
  return _miuvSessionOk && (Date.now() - _miuvSessionTs) < MIUV_SESSION_TTL;
}
loadSessionFlag();

// TAXONOMÍA ÚNICA de errores (sin contadores): el caller no reintenta, solo clasifica.
function classifyMiuvError(msg) {
  const m = String(msg || '');
  if (/context (is )?invalid|extensioncontext|Extension context/i.test(m)) return 'CTX_INVALIDATED';
  if (/Credenciales inválidas|INVALID_CREDS/i.test(m)) return 'INVALID_CREDS';
  if (/captcha|bloquead|NEEDS_MANUAL|redirigió|sitio principal|verificación manual|contenido inesperado|no confirmó la sesión/i.test(m)) return 'NEEDS_MANUAL';
  if (/sesión|No hay sesión|SESSION/i.test(m)) return 'SESSION';
  if (/Failed to fetch|NetworkError|aborted|HTTP|NETWORK/i.test(m)) return 'NETWORK';
  return 'UNKNOWN';
}

// FIX: Limpia credenciales cuando Eminus cierra sesión — evita persistencia huérfana
async function clearStoredCreds() {
  try {
    await credsClear();
    await setSessionFlag(false);
    console.log('[EP] Credenciales MiUV limpiadas (sesión Eminus terminada)');
  } catch (e) { console.warn('[EP] clear creds error', e); }
  // FIX SISTÉMICO: Limpiar también caché de horario + MiUV (todos los periodos dinámicos) para no mostrar datos de usuario anterior tras logout
  try {
    const all = await chrome.storage.local.get();
    const toRemove = Object.keys(all).filter(k => k.startsWith('ep_grades') || k.startsWith('ep_avance') || k.startsWith('ep_schedule') || k.startsWith('ep_exams') || k === 'ep_miuv_session');
    if (toRemove.length) await chrome.storage.local.remove(toRemove);
    console.log('[EP] Cachés MiUV limpiados tras logout', toRemove.length);
  } catch {}
}

async function getStoredCreds() {
  return credsRead();
}

async function storeCreds(username, password) {
  try {
    const prev = await credsRead().catch(()=>null);
    const prevUser = prev ? prev.username : null;
    await credsWrite({ username, password, ts: Date.now() });
    console.log('[EP] Credenciales capturadas localmente para auto-login MiUV (usuario:', username, ')');
    // FIX: Si cambió de usuario, invalidar caché de horario + MiUV anterior (todos los periodos dinámicos)
    if (prevUser && prevUser !== username) {
      try {
        const all = await chrome.storage.local.get();
        const toRemove = Object.keys(all).filter(k => k.startsWith('ep_grades') || k.startsWith('ep_avance') || k.startsWith('ep_schedule') || k.startsWith('ep_exams'));
        if (toRemove.length) await chrome.storage.local.remove(toRemove);
        await setSessionFlag(false);
        console.log('[EP] Usuario cambió — cachés MiUV invalidados', toRemove.length);
      } catch {}
    }
  } catch (e) { console.warn('[EP] store creds error', e); }
}

// FIX SISTÉMICO: mutex single-flight para auto-login — evita storm 3 tabs paralelas que trababa y bloqueaba cuenta
let _miuvLoginInflight = null;
let _eminusLoginInflight = null;
// Deduplicación de fetches concurrentes al mismo path (widgets piden a la vez)
const _fetchInflight = new Map();

// FIX SISTÉMICO: Extrae inputs hidden genéricos sin DOMParser (no disponible en SW)
function extractHiddenFields(html) {
  const fields = {};
  const re = /<input[^>]+type=["']hidden["'][^>]*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const nameMatch = tag.match(/name=["']([^"']+)["']/i);
    const valueMatch = tag.match(/value=["']([^"']*)["']/i);
    if (nameMatch) {
      const n = nameMatch[1];
      const v = valueMatch ? valueMatch[1] : '';
      fields[n] = v;
    }
  }
  return fields;
}

function extractSubmitName(html) {
  const m = html.match(/<input[^>]*type=["']submit["'][^>]*name=["']([^"']+)["'][^>]*>/i);
  if (m) return m[1];
  const m2 = html.match(/<button[^>]*type=["']submit["'][^>]*name=["']([^"']+)["'][^>]*>/i);
  if (m2) return m2[1];
  return 'btnLogin';
}

// FIX: Login Eminus con credenciales capturadas — intenta refrescar token 401
async function eminusAutoLogin(username, password){
  if(_eminusLoginInflight) return _eminusLoginInflight;
  _eminusLoginInflight = (async ()=>{
  const loginUrl = 'https://eminus.uv.mx/';
  console.log('[EP] Intentando auto-login Eminus para', username);
  const c1 = new AbortController(); const t1=setTimeout(()=>c1.abort(), 10000);
  try{
    const res = await fetch(loginUrl, {method:'GET', credentials:'include', signal:c1.signal});
    const html = await res.text();
    // intenta extraer endpoint de login del HTML (Angular suele usar /eminusapi/api/Autenticacion)
    const m = html.match(/\/eminusapi\/api\/[^"']*login[^"']*/i) || html.match(/\/eminusapi\/api\/[^"']*autentic/i);
    let apiUrl = m ? 'https://eminus.uv.mx' + m[0] : 'https://eminus.uv.mx/eminusapi/api/Autenticacion/login';
    // intenta POST JSON con credenciales
    const c2 = new AbortController(); const t2=setTimeout(()=>c2.abort(), 10000);
    try{
      const r = await fetch(apiUrl, {method:'POST', credentials:'include', headers:{'Content-Type':'application/json'}, body: JSON.stringify({usuario: username, contrasena: password, username, password}), signal:c2.signal});
      if(r.ok){
        const j = await r.json().catch(()=>null);
        if(j && (j.token || j.accessToken || j.access_token)){
          // EP notif: persiste el token para que el check desde el SW pueda fetch sin pestaña abierta
          try { const _tok = String(j.token || j.accessToken || j.access_token).replace(/^Bearer /,''); if (_tok) await chrome.storage.local.set({ ep_eminus_token: { t: _tok, ts: Date.now() } }); } catch {}
          console.log('[EP] Auto-login Eminus OK (JSON)');
          // Auto re-push de cuenta WAHA al refrescar token Eminus (S05)
          try { epnPushAccount().catch(() => {}); } catch {}
          return true;
        }
      }
    }finally{ clearTimeout(t2); }
    // fallback: intenta form POST clásico
    const hidden = extractHiddenFields(html);
    const params = new URLSearchParams();
    Object.entries(hidden).forEach(([k,v])=> params.append(k,v));
    params.set('username', username); params.set('password', password);
    params.set('txtUser', username); params.set('txtPassword', password);
    const c3 = new AbortController(); const t3=setTimeout(()=>c3.abort(), 10000);
    try{
      const r2 = await fetch(loginUrl, {method:'POST', credentials:'include', headers:{'Content-Type':'application/x-www-form-urlencoded'}, body: params.toString(), signal:c3.signal});
      if(r2.ok && !r2.url.includes('login')){ console.log('[EP] Auto-login Eminus OK (form)'); return true; }
    }finally{ clearTimeout(t3); }
    throw new Error('No se pudo refrescar sesión Eminus');
  }finally{ clearTimeout(t1); }
  })().finally(()=>{ _eminusLoginInflight=null; });
  return _eminusLoginInflight;
}
// ROBUSTO: un solo login autoritativo bien hecho (sin loop). Lanza INVALID_CREDS / NEEDS_MANUAL / SESSION.
async function miuvLoginSingle(username, password) {
  await epEnsureUrls();
  const loginUrl = new URL(EP_URLS.bases[0]).origin + '/' + EP_P('login');
  console.log('[EP] Auto-login MiUV (único, autoritativo) para', username);
  // 1. GET login page para ViewState fresco
  const c1 = new AbortController();
  const t1 = setTimeout(() => c1.abort(), 10000);
  let html;
  try {
    const res = await fetch(loginUrl, { method: 'GET', credentials: 'include', redirect: 'follow', signal: c1.signal });
    html = await res.text();
  } finally { clearTimeout(t1); }

  const hidden = extractHiddenFields(html);
  const submitName = extractSubmitName(html);

  // 2. Build form — réplica exacta del payload capturado (incluye hdm*)
  const params = new URLSearchParams();
  Object.entries(hidden).forEach(([k, v]) => params.append(k, v));
  params.set('__EVENTTARGET', '');
  params.set('__EVENTARGUMENT', '');
  params.set('hdmNavega', 'Chrome');
  params.set('hdmSO', 'Windows');
  params.set('hdmDispo', 'Computadora');
  params.set('hdmModCel', '');
  params.set('txtUser', username);
  params.set('txtPassword', password);
  Object.keys(hidden).forEach(k => {
    if (k.toLowerCase().includes('txtuser')) params.set(k, username);
    if (k.toLowerCase().includes('txtpassword')) params.set(k, password);
  });
  // btnValidacion exacto como en captura del usuario
  if (params.has('btnValidacion')) params.set('btnValidacion', 'Iniciar sesión');
  else params.set(submitName, 'Iniciar sesión');

  // 3. POST login (una sola vez). Cadena real verificada en captura:
  // POST login -> 302 con ticket -> portal escritorio. Las cookies
  // viajan solas con credentials:include por ser el navegador real.
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';
  const c2 = new AbortController();
  const t2 = setTimeout(() => c2.abort(), 15000);
  try {
    const postRes = await fetch(loginUrl, {
      method: 'POST',
      credentials: 'include',
      redirect: 'follow',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'User-Agent': UA
      },
      referrer: loginUrl,
      body: params.toString(),
      signal: c2.signal
    });
    const postHtml = await postRes.text();
    const finalUrl = String(postRes.url || '');
    const stillLogin = postHtml.includes('txtUser') || postHtml.includes('txtPassword') || new RegExp('/' + EP_P('login').replace(/\./g, '\\.') + '(\\?|$)', 'i').test(finalUrl);
    const invalid = /contrase.*incorrect|usuario.*no existe|credenciales.*inválid|datos.*incorrectos/i.test(postHtml);
    if (invalid) throw new Error('Credenciales inválidas en MiUV');
    const captcha = /captcha|verificaci[oó]n.*humano|intentos.*excedidos|cuenta.*bloqueada/i.test(postHtml);
    if (captcha) throw new Error('MiUV pide verificación manual (captcha/bloqueo) — abre MiUV una vez');
    if (stillLogin) throw new Error('No hay sesión activa en MiUV');
    // Un POST aceptado pero rebotado a www.uv.mx NO es éxito (no hubo ticket de sesión).
    if (looksUvHomepage(postHtml, finalUrl)) throw new Error('MiUV redirigió al sitio principal tras login — abre MiUV una vez en el navegador');
    // Éxito = cadena del ticket completa: termina en smutiles/escritorio dentro del portal.
    const landedDesk = /smutiles|escritorio/i.test(finalUrl) || new RegExp('smutiles|escritorio|' + EP_URLS.paths.toks + '|divTileHr|span-periodo|cerrar.*sesi|bienvenid', 'i').test(postHtml);
    const inPortal = (() => { try { const o = new URL(finalUrl).origin; return EP_URLS.bases.some(b => { try { return new URL(b).origin === o; } catch { return false; } }); } catch { return /uv\.mx/i.test(finalUrl); } })();
    if (!inPortal || !landedDesk) throw new Error('MiUV no confirmó la sesión — abre MiUV una vez en el navegador');
    if (postHtml.length < 2000) throw new Error('No hay sesión activa en MiUV');
    console.log('[EP] Auto-login MiUV OK');
    await setSessionFlag(true);
    return true;
  } finally { clearTimeout(t2); }
}

// Compat: antes se llamaba miuvAutoLogin desde main.js; ahora es single-flight hacia el login único.
async function miuvAutoLogin(username, password) {
  if (_miuvLoginInflight) return _miuvLoginInflight;
  _miuvLoginInflight = (async () => {
    const u = username, p = password;
    if (!u || !p) {
      const c = await getStoredCreds();
      if (!c || !c.username) throw new Error('Sin credenciales — inicia sesión en Eminus');
      return miuvLoginSingle(c.username, c.password);
    }
    return miuvLoginSingle(u, p);
  })().finally(() => { _miuvLoginInflight = null; });
  return _miuvLoginInflight;
}

// Asegura sesión válida ANTES de pedir datos: si el flag está fresco pasa directo,
// si no hace UN solo login con credenciales guardadas. Sin contadores ni loops.
async function ensureMiuvSession() {
  if (isSessionFresh()) return true;
  if (_miuvLoginInflight) return _miuvLoginInflight;
  const creds = await getStoredCreds();
  if (!creds || !creds.username || !creds.password) throw new Error('Sin credenciales — inicia sesión en Eminus');
  return miuvAutoLogin(creds.username, creds.password);
}

// FIX MIGRACIÓN: worker movido a Vercel (install primario), Cloudflare workers.dev queda
// de respaldo durante la transición. probeWorkerBase() hace ping de salud (GET / ok:true)
// al arrancar el SW, fija el base activo y lo persiste (ep_worker_base, cola lenta-positiva).
const WORKER_URLS = ['https://eminusplus.vercel.app', 'https://eminus.uvplus.workers.dev'];
// ID dinámico: usa chrome.runtime.id (la extensión conoce su propio ID) con fallback al nuevo.
const EP_EXT_ORIGIN = 'chrome-extension://' + (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id ? chrome.runtime.id : 'nihoflbdkeoanlblkbfpneoecllcpocf');
let WORKER_URL = WORKER_URLS[0];
// Al despertar el SW: base persistido al instante (sin esperar el probe HTTP).
// Así la primera request ya sale al base bueno; el probe queda solo como health-check.
try { chrome.storage.local.get(['ep_worker_base']).then(c => { const b = c && c['ep_worker_base']; if (b && WORKER_URLS.indexOf(b) !== -1) WORKER_URL = b; }).catch(() => {}); } catch {}
let _workerProbe = null;
function probeWorkerBase() {
  // Memo con TTL de 60 s (antes se anulaba en cada finally → sondeo HTTP en CADA request)
  if (_workerProbe && (Date.now() - _workerProbe.ts) < 60000) return _workerProbe.p;
  const p = (async () => {
    // Arranca con el último base que respondió bien (si el SW se reinició a mitad de sesión)
    let persisted = null;
    try {
      const c = await chrome.storage.local.get(['ep_worker_base']);
      const b = c && c['ep_worker_base'];
      if (b && WORKER_URLS.indexOf(b) !== -1) { persisted = b; WORKER_URL = b; }
    } catch {}
    // FIX ping-pong: se prueba PRIMERO el base persistido (si el unlock ya eligió el
    // respaldo por estar sano, no hay que revertir a la primaria solo porque su / responde)
    const order = [];
    if (persisted) order.push(persisted);
    for (const b of WORKER_URLS) if (b !== persisted) order.push(b);
    for (const base of order) {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 4000);
      try {
        const r = await fetch(base + '/', { signal: ctl.signal });
        if (r.ok) {
          const j = await r.json().catch(() => null);
          if (j && j.ok) {
            WORKER_URL = base;
            try { await chrome.storage.local.set({ 'ep_worker_base': base }); } catch {}
            break;
          }
        }
      } catch {}
      finally { clearTimeout(t); }
    }
    if (WORKER_URL !== WORKER_URLS[0]) try { await chrome.storage.local.set({ 'ep_worker_base': WORKER_URL }); } catch {}
    return WORKER_URL;
  })();
  _workerProbe = { p, ts: Date.now() };
  return p;
}

// Resumen IA vía Worker proxy (key nunca en cliente)
// El Worker guarda GEMINI_API_KEY como secret y llama a Gemini
// timeoutMs paramétrico: el asistente (cascada de modelos) necesita más aire que un resumen
async function summarizeViaWorker(description, timeoutMs) {
  // Health-check en paralelo, NUNCA bloqueando: el sondeo podía clavar 0-8 s antes de
  // llamar a Gemini. WORKER_URL ya viene del storage (arranque del SW); si el base está
  // muerto, la cascada de abajo prueba el otro igual.
  try { probeWorkerBase().catch(() => {}); } catch {}
  const payload = JSON.stringify({ description });
  // Un intento completo en un base: /api/summarize primero, /api/description por
  // compat SOLO en 404/405. Mismo timeoutMs por intento (presupuesto simple).
  const attemptBase = async (base) => {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs || 9000);
    try {
      let res = await fetch(`${base}/api/summarize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: EP_EXT_ORIGIN },
        body: payload,
        signal: controller.signal
      });
      if (!res.ok && (res.status===404 || res.status===405)) {
        // FIX: solo fallback en 404/405 (compat) — antes hacía doble fetch incluso en 400/429 desperdiciando 12s y trabando
        res = await fetch(`${base}/api/description`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: EP_EXT_ORIGIN },
          body: payload,
          signal: controller.signal
        });
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        try {
          const ej = JSON.parse(errBody);
          const detail = ej.lastErr || ej.error || errBody;
          throw new Error('Worker HTTP ' + res.status + ' — ' + String(detail).slice(0, 300));
        } catch (e) {
          if (e.message && e.message.startsWith('Worker HTTP')) throw e;
          throw new Error('Worker HTTP ' + res.status + ' — ' + errBody.slice(0, 300));
        }
      }
      const raw = await res.text();
      try {
        const j = JSON.parse(raw);
        if (j.summary) return String(j.summary).trim();
        if (j.answer) return String(j.answer).trim();
        return raw.trim() || 'Sin descripción';
      } catch { return raw.trim() || 'Sin descripción'; }
    } finally { clearTimeout(t); }
  };
  // FIX RESUMEN 13-nov-2026: Vercel puede tener / y /api/unlock sanos pero
  // /api/summarize sin GEMINI_API_KEY (500 'no configurada'). En ese caso prueba UNA
  // vez el/los otros bases (en orden, saltando el que falló). Si el respaldo funciona,
  // fija y persiste el base (mismo patrón que unlock). El probe/unlock siguen volviendo
  // solos a Vercel cuando esté sano, así que no hay ping-pong.
  // FIX TIMEOUT 13-nov-2026: un abort por timeout (AbortError) es transitorio igual que
  // un 5xx — el otro base puede responder. 4xx real (400/429) sigue sin reintentar.
  const isTimeoutErr = (err) => {
    if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) return true;
    const msg = String((err && err.message) || '').toLowerCase();
    return msg.indexOf('abort') !== -1 || msg.indexOf('timeout') !== -1;
  };
  const deservesFallback = (err) => {
    const msg = String((err && err.message) || '');
    const m = msg.match(/^Worker HTTP (\d{3})/);
    const status = m ? parseInt(m[1], 10) : 0;
    // 4xx real del Worker (400/429/…): nunca reintentar, aunque el detalle mencione timeout
    if (m && status < 500) return false;
    return status >= 500 || isTimeoutErr(err) || msg.indexOf('no-gemini-key') !== -1 || msg.indexOf('no configurada') !== -1;
  };
  const order = [WORKER_URL];
  for (const b of WORKER_URLS) { if (b !== WORKER_URL) order.push(b); }
  let lastErr = null;
  // Carrera escalonada: principal primero; si a los 3.5 s no hay respuesta, el respaldo
  // corre en paralelo y gana el primero que conteste. En el caso común (principal sano)
  // NO hay segunda llamada; en frío lento corta la cola en vez de esperar el timeout.
  const persistFallback = (base) => {
    console.log('[EP] summarize fallback a respaldo: ' + base);
    WORKER_URL = base;
    try { chrome.storage.local.set({ 'ep_worker_base': base }).catch(() => {}); } catch {}
  };
  const race = () => new Promise((resolve, reject) => {
    let settled = false, hedge = false;
    const settle = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
    const startHedge = () => {
      if (hedge || settled || order.length < 2) return;
      hedge = true;
      attemptBase(order[1]).then(out => { persistFallback(order[1]); settle(resolve, out); })
        .catch(e2 => { lastErr = e2; settle(reject, e2); });
    };
    attemptBase(order[0]).then(out => settle(resolve, out))
      .catch(e => {
        lastErr = e;
        // Error no-rescatable (4xx real): muere sin gastar el respaldo, como antes
        if (!deservesFallback(e)) { settle(reject, e); return; }
        startHedge();
      });
    setTimeout(() => { if (!settled) startHedge(); }, 3500);
  });
  try {
    return await race();
  } catch (e) {
    lastErr = e;
  }
  // Todos los bases fallaron: propaga el ÚLTIMO error (misma forma 'Worker HTTP ...').
  // Si fue timeout/abort en ambos bases, el mensaje final es accionable para el usuario
  // (main.js muestra cualquier texto que NO empiece por 'IA no disponible').
  if (isTimeoutErr(lastErr) && !/^Worker HTTP/.test(String((lastErr && lastErr.message) || ''))) {
    throw new Error('IA tardó demasiado (timeout) — reintenta');
  }
  throw lastErr;
}

// Rutas internas protegidas: solo existen descifradas en memoria tras validar
// la instalacion contra el servidor. Nunca en claro en disco ni en consola.
const EP_URLS_VER = '1';
const EP_URLS_ENC = {
  b0: 'WC4mJwkXbR4dKxoCfjRBAy5KYh8sJG5qERwLRygpVzUfPyEjD0krUBcsFhB/',
  b1: 'WC4mJwkXbR4dKxoCICREAzZEYz8dXnUsNCUcQD0wVi9RNCYyCQIyXgssEg81MhhIMEY4NgwQVjEEAFY=',
  horc: 'QyA7PxVfIR8YKwMb',
  calif: 'QyA7JxtOIwNXOQATKA==',
  avance: 'QyA7JxtBIR8YKwMb',
  examen: 'QyA7NR9ObFAKKAs=',
  login: 'XTMnIVVIMVILMQcMIihYAi9dKjsLX1k2EQs=',
  detalle: 'YwAbBzthAQNXGSAzCA==',
  toks: 'QyA7PxVfIU0KIhoTMSJWUTBIJCIEHVs5EgkQUSwm',
};
const EP_URLKEY_CACHE = 'ep_urlkey';
const EP_URLKEY_TTL = 30 * 24 * 3600 * 1000;
let EP_URLS = null;
function epXor(b64, key) {
  const bin = atob(b64);
  const kb = String(key);
  let out = '';
  for (let i = 0; i < bin.length; i++) out += String.fromCharCode(bin.charCodeAt(i) ^ kb.charCodeAt(i % kb.length));
  return out;
}
function epTryDecrypt(key) {
  try {
    const d = {};
    for (const k of Object.keys(EP_URLS_ENC)) d[k] = epXor(EP_URLS_ENC[k], key);
    if (typeof d.b0 !== 'string' || !d.b0.startsWith('https://') || !d.horc.endsWith('.aspx')) return null;
    // FIX 02-nov-2026: los valores cifrados traen bases viejas (dsia -> errorpage,
    // MiUVestudiantes -> 404). La base real de las 5 paginas de widgets:
    d.b0 = 'https://dsiapes.uv.mx/MIUV/Portales/Estudiantes/';
    d.b1 = d.b0;
    return { bases: [d.b0, d.b1], paths: d, ver: EP_URLS_VER };
  } catch { return null; }
}
// Obtiene la clave (cache 30 dias) o la pide al servidor, que solo la
// entrega a instalaciones validas. Descifra una vez: cero costo por request.
async function epEnsureUrls() {
  if (EP_URLS) return EP_URLS;
  try {
    const raw = await chrome.storage.local.get([EP_URLKEY_CACHE]);
    const c = raw[EP_URLKEY_CACHE];
    if (c && c.key && (Date.now() - (c.ts || 0)) < EP_URLKEY_TTL) {
      const d = epTryDecrypt(c.key);
      if (d) { EP_URLS = d; return d; }
    }
  } catch {}
  // Rotacion automatica: la guardada ya no abre -> pide la vigente.
  try { await chrome.storage.local.remove([EP_URLKEY_CACHE]); } catch {}
  await probeWorkerBase();
  // FIX MIGRACIÓN: el unlock decide, no el probe de /. Vercel puede tener / sano pero
  // EP_URL_KEY sin migrar (unlock 503) — en ese caso se prueba el respaldo (workers.dev)
  // antes de morir, para que los widgets sigan vivos durante toda la transición.
  // ORDEN FIJO primario→respaldo: cuando Vercel reciba sus secrets, la extensión vuelve
  // sola a Vercel (y el fix no depende de que el usuario limpie ep_worker_base).
  const _unlockCandidates = [WORKER_URLS[0]];
  for (const b of WORKER_URLS) { if (b !== WORKER_URLS[0]) _unlockCandidates.push(b); }
  let _unlockLastErr = 'Unlock sin respuesta';
  for (const base of _unlockCandidates) {
    let r;
    try {
      r = await fetch(base + '/api/unlock', { method: 'GET', credentials: 'omit', headers: { Origin: EP_EXT_ORIGIN } });
    } catch (e) {
      // Transporte caído a esta base: NO propagar el TypeError crudo ("Failed to fetch")
      // hasta los widgets — probar la otra base y reportar la base concreta para que
      // el mensaje del widget distinga red-real de rechazo por ID/permisos.
      _unlockLastErr = 'Unlock sin red @ ' + base + ' (' + (e && e.message || e) + ') origen=' + EP_EXT_ORIGIN;
      continue;
    }
    if (!r.ok) { _unlockLastErr = 'Unlock HTTP ' + r.status + ' @ ' + base + ' origen=' + EP_EXT_ORIGIN; continue; }
    const j = await r.json().catch(() => ({}));
    if (!j.key) { _unlockLastErr = 'Unlock sin clave @ ' + base; continue; }
    const nc = { key: String(j.key), ver: String(j.ver || EP_URLS_VER), ts: Date.now() };
    try { await chrome.storage.local.set({ [EP_URLKEY_CACHE]: nc }); } catch {}
    const d2 = epTryDecrypt(nc.key);
    if (!d2) { _unlockLastErr = 'Clave vigente invalida @ ' + base; continue; }
    // Base buena encontrada: fíjala y persiste el cambio si es distinta al probe inicial
    if (base !== WORKER_URL) {
      WORKER_URL = base;
      try { await chrome.storage.local.set({ 'ep_worker_base': base }); } catch {}
    }
    EP_URLS = d2;
    return d2;
  }
  throw new Error(_unlockLastErr);
}
function EP_P(k) { try { return (EP_URLS && EP_URLS.paths[k]) || ''; } catch { return ''; } }
// Recuerda qué base respondió bien por clave, para que los POST con ViewState
// vayan al MISMO host que entregó el HTML base.
const _miuvBaseUsed = new Map();
function miuvBaseFor(key) {
  try { return _miuvBaseUsed.get(key) || (EP_URLS && EP_URLS.bases[0]) || ''; } catch { return ''; }
}
function looksLoginMiuv(html, url) {
  if (url && String(url).toLowerCase().includes('login')) return true;
  if (!html) return false;
  if (html.includes('txtUser') && html.includes('txtPassword')) return true;
  if (html.includes('id="txtUser"') || html.includes('name="txtUser"')) return true;
  return false;
}
// HALLAZGO PRUEBA REAL (14-oct-2026): MiUV a veces responde con la homepage de www.uv.mx
// (34KB, sin login ni datos). Sin este filtro se marcaba sesión OK y el horario quedaba vacío.
function looksUvHomepage(html, url) {
  if (url && /^https?:\/\/(www\.)?uv\.mx\/?($|[?#])/i.test(String(url))) return true;
  if (!html) return false;
  if (/CollegeOrUniversity/i.test(html) && !/divTile|span-periodo|wucCali|wucAvan|lblMateria|MiUV/i.test(html)) return true;
  return false;
}
function looksMiuvContent(html, path) {
  if (!html) return false;
  const toks = (EP_URLS && EP_URLS.paths.toks) ? EP_URLS.paths.toks : 'divTile|span-periodo';
  if (new RegExp('divTile|span-periodo|lblMateria|wucCali|wucAvan|lblBgPor|dlAvance|lblTituArea|' + toks + '|MiUV', 'i').test(html)) return true;
  return false;
}
// Cap global de concurrencia MiUV (máx 3): horario+califs+avance+exám ya no hacen
// storm de 4 HTML pesados a la vez; el 4º espera slot en cola FIFO. El LOGIN nunca
// espera slot (prioritario). Sin contadores de reintento.
const MIUV_MAX_SLOTS = 3;
let _miuvSlotsUsed = 0;
const _miuvSlotQueue = [];
function pumpMiuvSlot() {
  while (_miuvSlotsUsed < MIUV_MAX_SLOTS && _miuvSlotQueue.length) {
    const run = _miuvSlotQueue.shift();
    try { run(); } catch {}
  }
}
function withMiuvSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      _miuvSlotsUsed++;
      Promise.resolve().then(fn).then(
        v => { _miuvSlotsUsed--; pumpMiuvSlot(); resolve(v); },
        e => { _miuvSlotsUsed--; pumpMiuvSlot(); reject(e); }
      );
    };
    if (_miuvSlotsUsed < MIUV_MAX_SLOTS) run();
    else _miuvSlotQueue.push(run);
  });
}
async function fetchMiuvDirect(pathKey, timeoutMs) {
  // Prueba la base vigente y luego el respaldo legacy: las cookies son por host,
  // una puede tener sesión aunque la otra no. Deadline 7s por base (SWR/cache cubre).
  const path = EP_P(pathKey) || pathKey;
  let sawSession = false;
  // FIX 503: recuerda el status HTTP real del upstream. Antes un 503 caía en 'continue'
  // y terminaba reportándose como "MiUV redirigió al sitio principal" (NEEDS_MANUAL),
  // lo que disparaba logins con credenciales y decía "abre MiUV una vez" durante cortes.
  let lastStatus = 0;
  for (const base of EP_URLS.bases) {
    const target = base + path;
    try {
      const got = await withMiuvSlot(async () => {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), timeoutMs || 7000);
        try {
          const resp = await fetch(target, {
            method: 'GET',
            credentials: 'include',
            redirect: 'follow',
            headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
            signal: controller.signal
          });
          const h = await resp.text();
          return { h, url: resp.url, ok: resp.ok, status: resp.status };
        } finally { clearTimeout(t); }
      });
      const html = got.h, url = got.url, ok = got.ok;
      if (looksLoginMiuv(html, url)) { sawSession = true; continue; }
      if (looksUvHomepage(html, url)) continue;
      if (!ok) { lastStatus = got.status || lastStatus; continue; }
      if (!html || html.length < 500) continue;
      if (!looksMiuvContent(html, path)) continue;
      _miuvBaseUsed.set(pathKey, base);
      return html;
    } catch (e) {
      // Error de red en esta base: si el mensaje ya clasifica como sesión, anótalo;
      // si no, se intenta la siguiente base. La última propaga.
      if (/sesi[oó]n/i.test(e.message || '')) sawSession = true;
      else if (base === EP_URLS.bases[EP_URLS.bases.length - 1]) throw e;
    }
  }
  if (sawSession) throw new Error('No hay sesión activa en MiUV');
  // FIX 503: status HTTP real del upstream (502/503...) clasifica como NETWORK,
  // no como sesión. Ni login ni "abre MiUV una vez": solo worker/cache/retry.
  if (lastStatus) throw new Error('MiUV HTTP ' + lastStatus);
  throw new Error('MiUV redirigió al sitio principal — abre MiUV una vez en el navegador');
}
// Worker proxy: plan B cuando el directo falla por red/CORS/redirect. Lleva las cookies
// reales de dsiapes vía chrome.declarativeNetRequest (regla de sesión modifyHeaders).
// FIX CRÍTICO: el header Cookie es "forbidden header" en fetch() del SW — Chrome lo
// descarta silenciosamente, así que ANTES el worker pedía a dsiapes SIN cookies y
// siempre rebotaba a login (401 SESSION_EXPIRED). El plan B era un número invertido.
async function ensureDnrWorkerCookieRule(cookieHeader) {
  try {
    if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateSessionRules) return;
    // FIX MIGRACIÓN: el filtro sigue al worker ACTIVO (Vercel primario, Cloudflare respaldo).
    // El probe ya corrió (siempre se llega aquí vía epEnsureUrls → fetchMiuvHtmlInternal).
    let _dnrHost = 'eminusplus.vercel.app';
    try { _dnrHost = new URL(WORKER_URL).host || _dnrHost; } catch {}
    const rule = {
      id: 1,
      priority: 1,
      condition: {
        urlFilter: '||' + _dnrHost + '/api/miuv/',
        resourceTypes: ['xmlhttprequest']
      },
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Cookie', operation: 'set', value: cookieHeader }
        ]
      }
    };
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1], addRules: [rule] });
  } catch (e) {
    console.warn('[EP] DNR cookie rule error', e && e.message);
  }
}
async function fetchMiuvViaWorker(pathKey) {
  return withMiuvSlot(async () => {
  const path = EP_P(pathKey) || pathKey;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    // Cookies de ambas bases (la sesión vive en la vigente tras el login con ticket)
    const _o0 = new URL(EP_URLS.bases[0]).origin, _o1 = new URL(EP_URLS.bases[1]).origin;
    const [c1, c2] = await Promise.all([
      chrome.cookies.getAll({ url: _o0 }).catch(() => []),
      chrome.cookies.getAll({ url: _o1 }).catch(() => [])
    ]);
    const seen = new Set();
    const cookieHeader = [...c1, ...c2].filter(c => !seen.has(c.name) && seen.add(c.name)).map(c => `${c.name}=${c.value}`).join('; ');
    // FIX: sin cookies de sesión el proxy no tiene nada que reenviar — error de sesión
    // inmediato en lugar de gastar el timeout en un 401 seguro.
    if (!cookieHeader) throw new Error('No hay sesión activa en MiUV');
    // PUT real de cookies: la regla DNR de sesión las viaja al Worker aunque fetch() no permita Cookie
    await ensureDnrWorkerCookieRule(cookieHeader);
    let response;
    try {
      response = await fetch(`${WORKER_URL}/api/miuv/${path}`, {
        method: 'GET',
        headers: {
          'Referer': 'https://eminus.uv.mx/eminus4/page/course/list',
          Origin: EP_EXT_ORIGIN,
        },
        signal: controller.signal
      });
    } catch (e) {
      // Igual que unlock: nombrar la base caída en vez de soltar "Failed to fetch" a secas
      throw new Error('Worker sin red @ ' + WORKER_URL + ' (' + (e && e.message || e) + ')');
    }
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      if (err.error === 'SESSION_EXPIRED') throw new Error('No hay sesión activa en MiUV');
      if (err.error === 'UPSTREAM_HTTP' || err.error === 'UPSTREAM_EMPTY') {
        // FIX: el worker ya valida el upstream — 502 = portal caído/resp vacía, NO sesión
        throw new Error('MiUV HTTP ' + (err.upstream || 502));
      }
      throw new Error('Worker HTTP ' + response.status);
    }
    const html = await response.text();
    if (looksLoginMiuv(html, '')) throw new Error('No hay sesión activa en MiUV');
    if (looksUvHomepage(html, '')) throw new Error('MiUV redirigió al sitio principal — abre MiUV una vez en el navegador');
    if (!html || html.length < 500) throw new Error('MiUV HTTP vacío');
    return html;
  } finally { clearTimeout(t); }
  });
}
async function fetchMiuvHtmlInternal(pathKey) {
  if (_fetchInflight.has(pathKey)) return _fetchInflight.get(pathKey);
  const job = (async () => {
    await epEnsureUrls();
    try {
      try {
        const html = await fetchMiuvDirect(pathKey, 7000);
        await setSessionFlag(true);
        return html;
      } catch (e) {
        const code = classifyMiuvError(e.message);
        // SESSION o rebote al sitio principal: UN solo login + UN solo re-GET directo.
        // (Si el login mismo rebota, miuvLoginSingle lanza NEEDS_MANUAL terminal.)
        const sessionLike = code === 'SESSION' || /redirigió|inesperado/i.test(e.message || '');
        if (sessionLike) {
          // Sesión expirada: UN solo login + UN solo re-GET directo.
          await ensureMiuvSession();
          try {
            const html2 = await fetchMiuvDirect(pathKey, 7000);
            await setSessionFlag(true);
            return html2;
          } catch (e2) {
            // El re-GET directo falló por red tras loguear: una pasada por Worker con la sesión fresca.
            if (classifyMiuvError(e2.message) !== 'SESSION') {
              const htmlW = await fetchMiuvViaWorker(pathKey);
              await setSessionFlag(true);
              return htmlW;
            }
            throw e2;
          }
        }
        if (code === 'NETWORK' || code === 'UNKNOWN') {
          // El directo no llegó (CORS/redirect/VPN): una pasada por Worker, sin login extra.
          const htmlW = await fetchMiuvViaWorker(pathKey);
          await setSessionFlag(true);
          return htmlW;
        }
        throw e;
      }
    } finally {
      _fetchInflight.delete(pathKey);
    }
  })();
  _fetchInflight.set(pathKey, job);
  return job;
}

async function fetchScheduleHtmlInternal() {
  return fetchMiuvHtmlInternal('horc');
}

// FIX SISTÉMICO: Helper caché genérico MiUV (24h) — mismo TTL que horario para offline instantáneo
// FIX 503: getMiuvCache ahora también VALIDA el cached.html — si alguna vez entró una
// página de error al caché, deja de servirse (auto-limpieza) y el widget muestra la UI de error real.
async function getMiuvCache(cacheKey) {
  try {
    const data = await chrome.storage.local.get([cacheKey]);
    const cached = data[cacheKey];
    if (cached && cached.html && (Date.now() - cached.ts) < 24*60*60*1000) {
      if (looksMiuvCacheable(cached.html)) return cached;
      console.warn('[EP] Caché MiUV corrupto, limpiando:', cacheKey);
      try { await chrome.storage.local.remove([cacheKey]); } catch {}
    }
  } catch {}
  return null;
}
async function setMiuvCache(cacheKey, html) {
  // FIX 503: nunca cachear basura. Antes se guardaba CUALQUIER html "exitoso" (200),
  // incluidas páginas de error del portal y las que llegan vía Worker — quedaban 24h
  // "pintadas" y recargar no cambiaba nada. Solo HTML con marcadores internos del
  // portal y sin firmas de login/homepage/página de error entra en caché.
  if (!looksMiuvCacheable(html)) {
    console.warn('[EP] setMiuvCache rechazado (contenido no válido del portal):', cacheKey);
    return;
  }
  try {
    const periodMatch = html.match(/span-periodo[^>]*>([^<]+)</i) || html.match(/lblPeri[^>]*>([^<]+)</i);
    const period = periodMatch ? periodMatch[1].trim() : '';
    await chrome.storage.local.set({ [cacheKey]: { html, period, ts: Date.now() } });
  } catch {}
}
// Validador de caché: igual que looksMiuvContent PERO sin el comodín 'MiUV'
// (una página de error/login del portal menciona MiUV) y exige markers reales.
function looksMiuvCacheable(html) {
  if (!html || html.length < 500) return false;
  if (looksLoginMiuv(html, '')) return false;
  if (looksUvHomepage(html, '')) return false;
  const core = 'divTile|span-periodo|lblMateria|wucCali|wucAvan|lblBgPor|dlAvance|lblTituArea';
  if (!new RegExp(core, 'i').test(html)) return false;
  // firmas típicas de página de error ASP.NET/IIS/app-pool, nunca son contenido válido
  if (/Excepci[oó]n no controlada|Runtime Error|Service Unavailable|Servicio no disponible|No se puede mostrar la p[aá]gina|temporariamente no disponible/i.test(html)) return false;
  return true;
}
// FIX: Extrae opciones de periodo de calificaciones (value -> label) — dinámico para N periodos
function extractPeriodOptions(html) {
  const opts = [];
  const selMatch = html.match(/<select[^>]*id="content_wucCali_ddlPeriodo"[^>]*>([\s\S]*?)<\/select>/i);
  if (!selMatch) return opts;
  const inner = selMatch[1];
  const re = /<option[^>]*value="([^"]+)"[^>]*>([^<]+)<\/option>/gi;
  let m;
  while ((m = re.exec(inner)) !== null) {
    const val = m[1].trim();
    const label = m[2].trim().replace(/\s+/g,' ');
    if (val) opts.push({ value: val, label });
  }
  return opts;
}
// Genera candidatos para descubrir periodos ocultos (si el select solo trae 2 recientes) — cubre intersemestrales 01/02/51/52/53
function generatePeriodCandidates(existing) {
  const existingSet = new Set(existing.map(o=>o.value));
  const candidates = [];
  const now = new Date();
  const currentYear = now.getFullYear() + 1;
  const suffixes = ['01','02','51','52','53','54'];
  for (let y = currentYear; y >= 2015; y--) {
    for (const suffix of suffixes) {
      const val = `${y}${suffix}`;
      if (!existingSet.has(val)) candidates.push(val);
    }
  }
  return candidates;
}
// FIX: POST periodo para calificaciones — replica __doPostBack exacta del portal
async function fetchGradesForPeriod(htmlBase, periodValue) {
  await epEnsureUrls();
  const hidden = extractHiddenFields(htmlBase);
  const params = new URLSearchParams();
  Object.entries(hidden).forEach(([k,v]) => params.append(k, v));
  params.set('__EVENTTARGET', 'ctl00$content$wucCali$ddlPeriodo');
  params.set('__EVENTARGUMENT', '');
  params.set('__LASTFOCUS', '');
  // ctl00$content$wucCali$ddlPeriodo es el select
  params.set('ctl00$content$wucCali$ddlPeriodo', periodValue);
  // Asegura hdnApp
  if (!params.has('ctl00$hdnApp')) params.set('ctl00$hdnApp', '_357uD14Nt35%');
  if (!params.has('ctl00$hdnAppConfig')) params.set('ctl00$hdnAppConfig', '_357uD14Nt35%');
  // Mismo host que entregó el HTML base (el ViewState solo vale ahí).
  // El timeout corre DENTRO del slot para no contar el tiempo en cola.
  const resp = await withMiuvSlot(async () => {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 7000);
    try {
      return await fetch(miuvBaseFor('calif') + EP_P('calif'), {
        method: 'POST',
        credentials: 'include',
        redirect: 'follow',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        signal: controller.signal
      });
    } finally { clearTimeout(t); }
  });
  if (resp.url && resp.url.toLowerCase().includes('login')) throw new Error('No hay sesión activa en MiUV');
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const html = await resp.text();
  if (html.includes('txtUser') && html.includes('txtPassword')) throw new Error('No hay sesión activa en MiUV');
  return html;
}

// Listen for tab updates to detect URL changes
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url && tab.url.includes('eminus.uv.mx')) {
    chrome.tabs.sendMessage(tabId, { action: 'urlChange' }).catch(() => {});
  }
});

chrome.runtime.onInstalled.addListener(() => {
  console.log('Eminus Tareas Pendientes extension installed v2.1.4');
});

// Keep the service worker alive + credential + schedule handling
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'ping') {
    sendResponse({ action: 'pong' });
    return true;
  }

  if (message.action === 'storeCredentials') {
    const { username, password } = message;
    if (username && password) {
      storeCreds(username, password).then(() => sendResponse({ ok: true })).catch(e => sendResponse({ error: e.message }));
    } else {
      sendResponse({ error: 'Credenciales vacías' });
    }
    return true;
  }

  if (message.action === 'clearCredentials') {
    clearStoredCreds().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.action === 'getCredentials') {
    getStoredCreds().then(c => sendResponse({ creds: c })).catch(e => sendResponse({ error: e.message }));
    return true;
  }

  if (message.action === 'miuvAutoLogin') {
    const { username, password } = message;
    miuvAutoLogin(username, password)
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ error: e.message, code: classifyMiuvError(e.message) }));
    return true;
  }
  // Precalienta sesión MiUV al capturar credenciales / al abrir widgets: asegura 1 login único.
  if (message.action === 'ensureMiuvSession') {
    (async () => {
      try {
        if (message.username && message.password) {
          await miuvAutoLogin(message.username, message.password);
        } else {
          await ensureMiuvSession();
        }
        sendResponse({ ok: true, fresh: isSessionFresh() });
      } catch (e) {
        sendResponse({ error: e.message, code: classifyMiuvError(e.message) });
      }
    })();
    return true;
  }
  if (message.action === 'getSessionStatus') {
    sendResponse({ ok: _miuvSessionOk, fresh: isSessionFresh(), age: _miuvSessionOk ? Date.now() - _miuvSessionTs : -1 });
    return true;
  }
  if (message.action === 'eminusAutoLogin') {
    const { username, password } = message;
    eminusAutoLogin(username, password)
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ error: e.message }));
    return true;
  }

  if (message.action === 'aiAsk') {
    const { question, context, meta } = message;
    // Usa solo Worker proxy (con secret), nunca fetch directo desde la extensión
    (async () => {
      const stripHtml = (s) => String(s || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      const cleanCtx = stripHtml(String(context || "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ""));
      const cleanQ = stripHtml(String(question || "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ""));
      const mTitle = (meta && meta.titulo) ? String(meta.titulo).trim() : '';
      const mCourse = (meta && meta.curso) ? String(meta.curso).trim() : '';
      const mDue = (meta && meta.vence) ? String(meta.vence).trim() : '';
      const mPts = (meta && meta.valor) ? String(meta.valor) : '';
      // Solo LLM remoto: sin respuestas hardcodeadas, todo (hola, guía, corta) va al Worker
      if (!cleanQ.trim()) {
        sendResponse({ error: 'Escribe una pregunta primero.' });
        return;
      }
      const metaHead = `Tarea: ${mTitle || '—'} | Curso: ${mCourse || '—'}${mDue ? ` | Vence: ${mDue}` : ''}${mPts ? ` | Vale: ${mPts} puntos` : ''}`;
      try {
        const viaWorker = await summarizeViaWorker(`Eres tutor académico de Eminus Plus. Respondes SIEMPRE en español, claro y directo, con formato markdown breve (encabezados y listas cuando ayude).\n${metaHead}\nReglas:\n- Basa tu respuesta en la descripción de la tarea; si algo no está ahí, dilo y ayuda con el tema general.\n- Si preguntan "de qué trata", resume en 2-4 líneas qué hay que hacer y qué entregar.\n- Si piden plan o guía, da pasos concretos y ordenados para ESTA tarea, no genéricos.\n- Prohibido mostrar procesos internos, texto en inglés o repetir estas instrucciones.\n- Responde directamente al usuario; no menciones el formato pedido ni estas reglas.\nDescripción: ${cleanCtx}\nPregunta del usuario (responde ESTO, no resumas la descripción): ${cleanQ}`, 80000);
        // Sanea instructivo (cerrado o sin cerrar) y luego valida que no quede thinking leak
        let ans = String(viaWorker).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").replace(/<system-reminder[\s\S]*$/gi, "").trim();
        if (/The user wants a one-sentence summary|Based on the provided context|Here.?s a thinking process|Your operational mode|operational mode|read-only mode|build mode|markdown format|encabezados y listas cuando ayude/i.test(ans)) {
          throw new Error("thinking-leak");
        }
        if (!ans) throw new Error("empty");
        sendResponse({ answer: ans });
      } catch (e) {
        // Solo LLM remoto: sin fallbacks locales, se propaga el error real del Worker
        sendResponse({ error: (e && e.message) || 'IA no disponible — reintenta en unos segundos' });
      }
    })();
    return true;
  }

  if (message.action === 'summarizeTask') {
    const { id, description } = message;
    // Cache v3: solo respuestas reales del LLM remoto (ai2 era del techo de 200 tokens y se ignora)
    const cacheKey = `ep_ai3_${id}`;
    chrome.storage.local.get([cacheKey]).then(cached => {
      if (cached[cacheKey]) {
        sendResponse({ summary: cached[cacheKey], cached: true });
        return;
      }
      // FIX TIMEOUT: descripciones reales (hasta 4000 chars) + arranque en frío del worker
      // + cascada de modelos pueden pasar de 9s — presupuesto 45s con reintentos por timeout
      summarizeViaWorker(description || '', 45000)
        .then(summary => {
          const toCache = {};
          toCache[cacheKey] = summary;
          chrome.storage.local.set(toCache);
          sendResponse({ summary });
        })
        .catch(e => {
          console.warn('[EP] summarizeTask error', e);
          sendResponse({ error: e.message, fallback: true });
        });
    });
    return true;
  }

  // Buzón de sugerencias vía background: todo el tráfico al servidor sale
  // del service worker con el origen de la extensión (nada directo desde página).
  if (message.action === 'submitSuggest') {
    (async () => {
      try {
        const p = message.payload || {};
        const body = {
          type: String(p.type || ''),
          message: String(p.message || '').slice(0, 1000),
          page: String(p.page || '').slice(0, 300),
          hp: '',
          ts: Date.now()
        };
        if (p.email) body.email = String(p.email).slice(0, 120);
        await probeWorkerBase();
        const r = await fetch(WORKER_URL + '/api/suggest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: EP_EXT_ORIGIN },
          body: JSON.stringify(body)
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) sendResponse({ error: j.error || ('HTTP ' + r.status) });
        else sendResponse({ ok: true, id: j.id });
      } catch (e) { sendResponse({ error: (e && e.message) || 'error' }); }
    })();
    return true;
  }

  // ROBUSTO: fetchMiuv interno ya asegura sesión una vez. Aquí NO hay segundo login ni contadores.
  // Si falla: INVALID → limpiar + pedir re-login; NEEDS_MANUAL → abrir MiUV; resto → caché offline.
  if (message.action === 'fetchSchedule') {
    (async () => {
      const CACHE_KEY = 'ep_schedule_cache';
      try {
        const html = await fetchScheduleHtmlInternal();
        await setMiuvCache(CACHE_KEY, html);
        sendResponse({ html });
      } catch (err) {
        const msg = err.message || '';
        const code = classifyMiuvError(msg);
        if (code === 'INVALID_CREDS') {
          await clearStoredCreds();
          sendResponse({ error: 'Credenciales inválidas en MiUV — vuelve a iniciar sesión en Eminus', code });
          return;
        }
        const cached = await getMiuvCache(CACHE_KEY);
        if (cached) {
          console.log('[EP] Horario con caché offline (age ' + Math.round((Date.now()-cached.ts)/60000) + 'm) causa: ' + code);
          sendResponse({ html: cached.html, cached: true, cacheAge: Date.now() - cached.ts, error: msg, code });
          return;
        }
        console.error('Schedule fetch error:', code, msg);
        sendResponse({ error: msg, code });
      }
    })();
    return true;
  }

  // ROBUSTO: idéntico a fetchSchedule — el login único vive dentro de fetchMiuvHtmlInternal.
  async function handleMiuvFetch(path, cacheKey, label, sendResponse) {
    try {
      const html = await fetchMiuvHtmlInternal(path);
      await setMiuvCache(cacheKey, html);
      sendResponse({ html });
    } catch (err) {
      const msg = err.message || '';
      const code = classifyMiuvError(msg);
      if (code === 'INVALID_CREDS') {
        await clearStoredCreds();
        sendResponse({ error: 'Credenciales inválidas en MiUV — vuelve a iniciar sesión en Eminus', code });
        return;
      }
      const cached = await getMiuvCache(cacheKey);
      if (cached) {
        console.log(`[EP] ${label} con caché offline (age ${Math.round((Date.now()-cached.ts)/60000)}m) causa: ${code}`);
        sendResponse({ html: cached.html, cached: true, cacheAge: Date.now() - cached.ts, error: msg, code });
        return;
      }
      console.error(`${label} fetch error:`, code, msg);
      sendResponse({ error: msg, code });
    }
  }

  if (message.action === 'fetchGrades') {
    (async () => {
      // Si piden all periods, devuelve todos; si no, mantiene compat con html único
      if (message.all) {
        const CACHE_ALL = 'ep_grades_all';
        // FIX: getMiuvCache exige .html, pero CACHE_ALL se guarda como {periods, ts} —
        // el cache-first nunca llegó a funcionar (dead code) y cada apertura del widget
        // hacía la cadena completa GET+POSTs al portal. Lectura dedicada + SWR en fondo.
        async function readGradesAllCache() {
          try {
            const rawAll = await chrome.storage.local.get([CACHE_ALL]);
            const c = rawAll && rawAll[CACHE_ALL];
            if (c && c.periods && c.ts && (Date.now() - c.ts) < 24*60*60*1000) return c;
          } catch {}
          return null;
        }
        // FIX SWR: revalida ep_grades_all en fondo tras servir el caché — la próxima
        // apertura del widget ve datos frescos sin que "recargar" sea un noop.
        let _gradesAllReval = false;
        async function revalidateGradesAll(PATCHED) {
          if (_gradesAllReval) return;
          _gradesAllReval = true;
          try {
            const c = PATCHED;
            const baseHtml = await fetchMiuvHtmlInternal('calif');
            if (!baseHtml || !looksMiuvCacheable(baseHtml)) return;
            const opts = extractPeriodOptions(baseHtml);
            if (!opts || !opts.length) return;
            const selectedMatch = baseHtml.match(/<option[^>]*selected[^>]*value="([^"]+)"[^>]*>([^<]+)<\/option>/i);
            const selectedVal = selectedMatch ? selectedMatch[1] : opts[0].value;
            let changed = false;
            // 1) Refresca el periodo seleccionado (el que ve el usuario)
            const haveSel = c.periods.find(p => p.value === selectedVal);
            if (haveSel) {
              try {
                const fresh = await fetchGradesForPeriod(baseHtml, selectedVal);
                if (fresh && fresh.length > 1000 && fresh !== haveSel.html) {
                  haveSel.html = fresh; haveSel.selected = true; changed = true;
                  try { await chrome.storage.local.set({ ['ep_grades_'+selectedVal]: { html: fresh, label: haveSel.label, ts: Date.now() } }); } catch {}
                }
              } catch {}
            }
            // 2) Completa periodos que faltan en un payload parcial anterior (máx 3: sin storm)
            const missing = opts.filter(o => !c.periods.find(p => p.value === o.value)).slice(0, 3);
            for (const o of missing) {
              try {
                // ViewState per-POST: base fresca cada vez (el inflight dedup abarata los GET)
                const fb = await fetchMiuvHtmlInternal('calif');
                const fresh = await fetchGradesForPeriod(fb, o.value);
                if (fresh && fresh.length > 1000) {
                  c.periods.push({ value: o.value, label: o.label || ('Periodo ' + o.value), html: fresh });
                  try { await chrome.storage.local.set({ ['ep_grades_'+o.value]: { html: fresh, label: o.label, ts: Date.now() } }); } catch {}
                  changed = true;
                }
              } catch {}
            }
            if (changed) {
              c.periods.sort((a,b)=> parseInt(b.value,10) - parseInt(a.value,10));
              await chrome.storage.local.set({ [CACHE_ALL]: { periods: c.periods, ts: Date.now() } });
              console.log('[EP] ep_grades_all revalidado en fondo');
            }
          } catch (e) {
            console.warn('[EP] revalidación ep_grades_all falló (se conserva caché)', e && e.message);
          } finally { _gradesAllReval = false; }
        }
        try {
          // Intenta cache all (instantáneo) y revalida en fondo
          const cachedAll = await readGradesAllCache();
          if (cachedAll && cachedAll.periods) {
            sendResponse({ periods: cachedAll.periods, cached: true, cacheAge: Date.now() - cachedAll.ts });
            try { revalidateGradesAll(cachedAll); } catch {}
            return;
          }
        } catch {}
        try {
          let baseHtml = await fetchMiuvHtmlInternal('calif');
          await setMiuvCache('ep_grades_cache', baseHtml);
          const opts = extractPeriodOptions(baseHtml);
          if (opts.length === 0) {
            // fallback a single
            sendResponse({ html: baseHtml, periods: [{ value: '', label: 'Actual', html: baseHtml }] });
            return;
          }
          // Identifica selected
          const selectedMatch = baseHtml.match(/<option[^>]*selected[^>]*value="([^"]+)"[^>]*>([^<]+)<\/option>/i);
          const selectedVal = selectedMatch ? selectedMatch[1] : opts[0].value;
          const periods = [];
          // Agrega base como selected
          const selOpt = opts.find(o=>o.value===selectedVal) || opts[0];
          periods.push({ value: selOpt.value, label: selOpt.label, html: baseHtml, selected: true });
          // Para los demás del select, POST en paralelo con base propia (cadenas independientes)
          // FIX velocidad: antes era serial (N periodos × POST lento = decenas de segundos sin respuesta)
          const restOpts = opts.filter(o => o.value !== selectedVal);
          let chainBase = baseHtml;
          // RÁPIDO: responde con seleccionado + 2 recientes de inmediato; el resto se completa en fondo y queda en caché.
          const fastOpts = restOpts.slice(0, 2);
          const slowOpts = restOpts.slice(2);
          for (let ck = 0; ck < fastOpts.length; ck += 2) {
            const chunk = fastOpts.slice(ck, ck + 2);
            const settled = await Promise.allSettled(chunk.map(async (o) => {
              const freshBase = await fetchMiuvHtmlInternal('calif');
              const html = await fetchGradesForPeriod(freshBase, o.value);
              return { html };
            }));
            for (let k = 0; k < chunk.length; k++) {
              const o = chunk[k];
              const r = settled[k];
              if (r.status === 'fulfilled' && r.value && r.value.html && r.value.html.length > 1000) {
                periods.push({ value: o.value, label: o.label, html: r.value.html });
                chainBase = r.value.html;
                try { await chrome.storage.local.set({ ['ep_grades_'+o.value]: { html: r.value.html, label: o.label, ts: Date.now() } }); } catch {}
              } else {
                try {
                  const html = await fetchGradesForPeriod(chainBase, o.value);
                  periods.push({ value: o.value, label: o.label, html });
                  chainBase = html;
                  await chrome.storage.local.set({ ['ep_grades_'+o.value]: { html, label: o.label, ts: Date.now() } });
                } catch (e) {
                  console.warn('[EP] fetchGrades period', o.value, 'failed', e.message);
                  try {
                    const c = await chrome.storage.local.get(['ep_grades_'+o.value]);
                    if (c['ep_grades_'+o.value]) periods.push({ value: o.value, label: o.label, html: c['ep_grades_'+o.value].html, cached:true });
                  } catch {}
                }
              }
            }
          }
          baseHtml = chainBase;
          periods.sort((a,b)=> parseInt(b.value,10) - parseInt(a.value,10));
          // Respuesta inmediata con los visibles (Test A: rápido)
          try { await chrome.storage.local.set({ [CACHE_ALL]: { periods, ts: Date.now() } }); } catch {}
          sendResponse({ periods, partial: true, hasMore: slowOpts.length > 0 });
          // Completa el resto sin bloquear (actualiza caché para la próxima apertura)
          if (slowOpts.length) {
            (async () => {
              try {
                for (const o of slowOpts) {
                  try {
                    const freshBase = await fetchMiuvHtmlInternal('calif');
                    const html = await fetchGradesForPeriod(freshBase, o.value);
                    if (html && html.length > 1000) {
                      periods.push({ value: o.value, label: o.label, html });
                      try { await chrome.storage.local.set({ ['ep_grades_'+o.value]: { html, label: o.label, ts: Date.now() } }); } catch {}
                    }
                  } catch {}
                }
                periods.sort((a,b)=> parseInt(b.value,10) - parseInt(a.value,10));
                try { await chrome.storage.local.set({ [CACHE_ALL]: { periods, ts: Date.now() } }); } catch {}
              } catch {}
            })();
          }
          // Descubrimiento en background sin bloquear (no retrasa la UI)
          // FIX velocidad: solo si el select trae pocos periodos; topa hallazgos e intentos
          if (opts.length < 3) {
            (async () => {
            try {
              const candidates = generatePeriodCandidates(opts);
              let discovered = 0, fails = 0;
              let bgBase = baseHtml;
              for (const candVal of candidates) {
                if (discovered >= 4 || fails >= 10) break;
                if (periods.find(p=>p.value===candVal)) continue;
                try {
                  let freshBase;
                  try { freshBase = await fetchMiuvHtmlInternal('calif'); } catch { freshBase = bgBase; }
                  const html = await fetchGradesForPeriod(freshBase, candVal);
                  const selMatch = html.match(/<option[^>]*selected[^>]*value="([^"]+)"/i);
                  const returnedVal = selMatch ? selMatch[1] : null;
                  const hasTiles = html.includes('divTile') || html.includes('lblMateria');
                  if (returnedVal !== candVal) continue;
                  if (!hasTiles) continue;
                  const labelMatch = html.match(/<span[^>]*id="content_wucCali_lblPeri"[^>]*>([^<]+)<\/span>/i) || html.match(/span-periodo[^>]*>([^<]+)</i);
                  const label = labelMatch ? labelMatch[1].trim() : `Periodo ${candVal}`;
                  if (label && label.length > 5) {
                    periods.push({ value: candVal, label, html });
                    bgBase = html;
                    await chrome.storage.local.set({ ['ep_grades_'+candVal]: { html, label, ts: Date.now() } });
                    discovered++;
                  }
                } catch { fails++; }
              }
              if (discovered) {
                periods.sort((a,b)=> parseInt(b.value,10) - parseInt(a.value,10));
                try { await chrome.storage.local.set({ [CACHE_ALL]: { periods, ts: Date.now() } }); } catch {}
                console.log(`[EP] Periodos ocultos descubiertos en background: +${discovered} (total ${periods.length})`);
              }
            } catch {}
          })();
          }
        } catch (err) {
          const msg = err.message || '';
          const code = classifyMiuvError(msg);
          if (code === 'INVALID_CREDS') {
            await clearStoredCreds();
            sendResponse({ error: 'Credenciales inválidas en MiUV — vuelve a iniciar sesión en Eminus', code });
            return;
          }
          // Fallback cache (el login único ya ocurrió dentro de fetchMiuv; aquí no se reintenta)
          try {
            // FIX: CACHE_ALL es {periods, ts} — usar la lectura dedicada (getMiuvCache exigía .html y nunca servía)
            const cachedAll = await readGradesAllCache();
            if (cachedAll && cachedAll.periods) { sendResponse({ periods: cachedAll.periods, cached:true, cacheAge: Date.now()-cachedAll.ts, error: msg, code }); return; }
            const c = await getMiuvCache('ep_grades_cache');
            if (c) { sendResponse({ html: c.html, cached:true, cacheAge: Date.now()-c.ts, error: msg, code }); return; }
          } catch {}
          sendResponse({ error: msg, code });
        }
      } else {
        await handleMiuvFetch('calif', 'ep_grades_cache', 'Calificaciones', sendResponse);
      }
    })();
    return true;
  }
  if (message.action === 'fetchAvance') {
    (async () => { await handleMiuvFetch('avance', 'ep_avance_cache', 'Avance', sendResponse); })();
    return true;
  }
  if (message.action === 'fetchExams') {
    (async () => { await handleMiuvFetch('examen', 'ep_exams_cache', 'Exámenes', sendResponse); })();
    return true;
  }

  // FIX SISTÉMICO: Detalle de avance por área — POST __doPostBack con ViewState (mismo patrón sin login extra)
  const AVANCE_DETAIL_MAP = {
    'BG': 'ctl00$content$wucAvan$lblBgPor',
    'ID': 'ctl00$content$wucAvan$lblIdPor',
    'FD': 'ctl00$content$wucAvan$lblFdPor',
    'FT': 'ctl00$content$wucAvan$lblFtPor',
    'EL': 'ctl00$content$wucAvan$lblElPor',
    // Aliases por nombre visible
    'GENERAL': 'ctl00$content$wucAvan$lblBgPor',
    'INICIACION': 'ctl00$content$wucAvan$lblIdPor',
    'INICIACION A LA DISCIPLINA': 'ctl00$content$wucAvan$lblIdPor',
    'DISCIPLINARIA': 'ctl00$content$wucAvan$lblFdPor',
    'TERMINAL': 'ctl00$content$wucAvan$lblFtPor',
    'ELECCION LIBRE': 'ctl00$content$wucAvan$lblElPor'
  };
  async function fetchAvanceDetailHtml(area) {
    const key = String(area || '').trim().toUpperCase();
    const eventTarget = AVANCE_DETAIL_MAP[key] || AVANCE_DETAIL_MAP[key.replace(/[^A-Z]/g,'')] || null;
    if (!eventTarget) throw new Error('Área no reconocida: ' + area);
    // 1. Base SIEMPRE fresca: el ViewState cacheado (hasta 24h) muere por validación
    // MAC en ASP.NET y el POST falla. fetchMiuvHtmlInternal ya asegura sesión + GET fresco.
    const baseHtml = await fetchMiuvHtmlInternal('avance');
    if (baseHtml && ((baseHtml.includes('txtUser') && baseHtml.includes('txtPassword')) || baseHtml.includes('id="txtUser"') || baseHtml.includes('name="txtUser"'))) throw new Error('No hay sesión activa en MiUV');
    const hidden = extractHiddenFields(baseHtml);
    if (!hidden['__VIEWSTATE']) throw new Error('MiUV no entregó formulario — abre MiUV una vez en el navegador');
    const params = new URLSearchParams();
    Object.entries(hidden).forEach(([k,v]) => params.append(k, v));
    params.set('__EVENTTARGET', eventTarget);
    params.set('__EVENTARGUMENT', '');
    // 2. POST de avance — sigue redirect a detalle (?a= -> ?c=ticket).
    // Timeout dentro del slot; mismo host que entregó el HTML base.
    const resp = await withMiuvSlot(async () => {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 7000);
      try {
        return await fetch(miuvBaseFor('avance') + EP_P('avance'), {
          method: 'POST',
          credentials: 'include',
          redirect: 'follow',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
          signal: controller.signal
        });
      } finally { clearTimeout(t); }
    });
    {
      if (resp.url && resp.url.toLowerCase().includes('login')) throw new Error('No hay sesión activa en MiUV');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      let html = await resp.text();
      // Si POST devolvió aún avance sin detalle (sin dlAvanceCubierto), intenta detectar c en respuesta y GET directo
      if (!html.includes('dlAvanceCubierto') && !html.includes('lblTituArea')) {
        // Busca link de detalle en la respuesta
        const m = html.match(new RegExp(EP_P('detalle').replace(/\./g, '\\.') + '\\?c=([^"\'&]+)', 'i'));
        if (m) {
          const detailUrl = `${miuvBaseFor('avance')}${EP_P('detalle')}?c=${m[1]}`;
          html = await withMiuvSlot(async () => {
            const c2 = new AbortController(); const t2 = setTimeout(() => c2.abort(), 8000);
            try {
              const r2 = await fetch(detailUrl, { method: 'GET', credentials: 'include', redirect: 'follow', signal: c2.signal });
              if (r2.ok) return await r2.text();
              return html;
            } finally { clearTimeout(t2); }
          });
        }
      }
      if (html.includes('txtUser') && html.includes('txtPassword')) throw new Error('No hay sesión activa en MiUV');
      return html;
    }
  }
  if (message.action === 'fetchAvanceDetail') {
    (async () => {
      const area = message.area || 'BG';
      const cacheKey = 'ep_avance_detail_' + String(area).toUpperCase().replace(/[^A-Z]/g,'').slice(0,2);
      // Intenta cache corto (6h) para detalle
      try {
        const data = await chrome.storage.local.get([cacheKey]);
        const cached = data[cacheKey];
        if (cached && cached.html && cached.ts && (Date.now() - cached.ts) < 6*60*60*1000) {
          sendResponse({ html: cached.html, cached: true, cacheAge: Date.now() - cached.ts });
          return;
        }
      } catch {}
      try {
        const html = await fetchAvanceDetailHtml(area);
        try { await chrome.storage.local.set({ [cacheKey]: { html, ts: Date.now() } }); } catch {}
        sendResponse({ html });
      } catch (err) {
        const msg = err.message || '';
        const code = classifyMiuvError(msg);
        if (code === 'INVALID_CREDS') {
          await clearStoredCreds();
          sendResponse({ error: 'Credenciales inválidas en MiUV — vuelve a iniciar sesión en Eminus', code });
          return;
        }
        // Fallback cache aunque expirado (sin segundo login: ya ocurrió dentro del fetch)
        try {
          const data = await chrome.storage.local.get([cacheKey]);
          const cached = data[cacheKey];
          if (cached && cached.html) {
            sendResponse({ html: cached.html, cached: true, cacheAge: Date.now() - cached.ts, error: msg, code });
            return;
          }
        } catch {}
        sendResponse({ error: msg, code });
      }
    })();
    return true;
  }

  if (message.action === 'fetchProfile') {
    const { url, token } = message;
    (async () => {
      const ctrlP = new AbortController(); const tP=setTimeout(()=>ctrlP.abort(), 10000);
      try {
        if (!url || !url.includes('eminusapi/profiles')) throw new Error('URL inválida');
        const endpoint = url.replace('https://eminus.uv.mx','');
        const res = await fetch(url, {
          headers: {
            'Authorization': 'Bearer ' + (token || ''),
            'referer': 'https://eminus.uv.mx/eminus4/page/messages/0',
            'path': endpoint,
            'accept': 'image/*,*/*'
          },
          credentials: 'include',
          signal: ctrlP.signal
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        if (!blob.type.startsWith('image/')) throw new Error('No es imagen: ' + blob.type);
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = '';
        // chunk to avoid call stack overflow for large images
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          const chunk = bytes.subarray(i, i + chunkSize);
          binary += String.fromCharCode.apply(null, chunk);
        }
        const base64 = btoa(binary);
        const dataUrl = `data:${blob.type};base64,${base64}`;
        sendResponse({ dataUrl });
      } catch (e) {
        console.warn('[EP] fetchProfile error', e);
        sendResponse({ error: e.message });
      } finally { clearTimeout(tP); }
    })();
    return true;
  }

  // ===== EP notificaciones: estado y prueba (la campana vive en cada tarjeta) =====
  if (message.action === 'epNotifStatus') {
    epnReadSettings().then(s => sendResponse({ settings: s })).catch(e => sendResponse({ error: e && e.message }));
    return true;
  }
  if (message.action === 'epNotifTest') {
    try {
      epnNotify('epn-test-' + Date.now(), 'Notificaciones activas', 'Eminus Plus te avisará cuando una tarea esté por vencer.', { kind: 'test' });
      // Relay test send (usa token del usuario, igual que notificaciones reales)
      (async () => {
        try {
          const s = await epnReadSettings();
          const waha = s.waha;
          // Flujo unificado: el gate real es el token del relay (epnWaSend lo valida).
          // El viejo interruptor waha.enabled quedó obsoleto; solo se respeta si está explícitamente en false.
          if (waha && waha.relayEnabled === false) {
            sendResponse({ ok: false, waha: { ok: false, error: 'avisos desactivados', code: 'disabled' } });
            return;
          }
          // Item de demo para el relay (formato {titulo, curso, vence})
          const demoItem = { titulo: 'Prueba de Eminus Plus', curso: 'Eminus Plus', vence: 'ahora' };
          const result = await epnWaSend('event', [demoItem]);
          if (!result.ok) {
            // Mapear códigos de error accionables para la UI
            let code = 'error';
            if (result.relink || result.reason === 'sin vincular') code = 'relink';
            else if (result.status === 429) code = 'limite';
            else if (result.status === 0) code = 'red';
            sendResponse({ ok: false, waha: { ok: false, error: result.json?.error || result.error || result.reason, code } });
            return;
          }
          sendResponse({ ok: true, waha: { ok: true, ...result.json } });
        } catch (e) {
          sendResponse({ ok: false, waha: { ok: false, error: String(e), code: 'red' } });
        }
      })();
    } catch (e) { sendResponse({ ok: false, error: (e && e.message) || 'error' }); }
    return true;
  }
  if (message.action === 'epNotifCheck') {
    checkDueTasks('manual').then(() => sendResponse({ ok: true })).catch(e => sendResponse({ error: e && e.message }));
    return true;
  }
  // Instantáneo: la pestaña de Eminus ya trajo la lista fresca de tareas (el fetch del widget);
  // se la pasa al SW para detectar nuevas SIN llamar de nuevo al API.
  if (message.action === 'epNotifActivitiesFresh') {
    const items = Array.isArray(message.items) ? message.items : null;
    if (items && items.length) {
      try { checkDueTasks('fresh-tab', items).catch(() => {}); } catch {}
      sendResponse({ ok: true });
    } else sendResponse({ ok: false });
    return true;
  }

  // Relay UI handlers: enrol/verify/status
  if (message.action === 'epWaEnroll') {
    (async () => {
      try {
        const phone = String(message.phone || '').trim();
        if (!phone) { sendResponse({ ok: false, error: 'phone_invalido', code: 'phone_invalido' }); return; }
        // Check Eminus session first
        const eminusToken = await chrome.storage.local.get(['ep_eminus_token']);
        if (!eminusToken || !eminusToken.ep_eminus_token) {
          sendResponse({ ok: false, error: 'no_session', code: 'no_session' });
          return;
        }
        const res = await epnWaEnroll(phone);
        // Map relay errors to UI codes
        if (!res.ok) {
          const status = res.status || 0;
          const json = res.json || {};
          let code = 'red';
          if (status === 401) code = 'codigo_invalido';
          else if (status === 429) code = 'limite';
          else if (json.numberExists === false) code = 'numero_inexistente';
          sendResponse({ ok: false, error: json.error || 'Error en enrol', code });
          return;
        }
        sendResponse(res);
      } catch (e) { sendResponse({ ok: false, error: String(e), code: 'red' }); }
    })();
    return true;
  }
  if (message.action === 'epWaVerify') {
    (async () => {
      try {
        const phone = String(message.phone || '').trim();
        const code = String(message.code || '').trim();
        try{ console.debug('[EP-bg] epWaVerify request', { phone, code }); }catch{}
        if (!phone || !code) { sendResponse({ ok: false, error: 'phone_invalido', code: 'phone_invalido' }); return; }
        // Check Eminus session first
        const eminusToken = await chrome.storage.local.get(['ep_eminus_token']);
        if (!eminusToken || !eminusToken.ep_eminus_token) {
          sendResponse({ ok: false, error: 'no_session', code: 'no_session' });
          return;
        }
        const res = await epnWaVerify(phone, code);
        try{ console.debug('[EP-bg] epWaVerify response', res); }catch{}
        // Map relay errors to UI codes
        if (!res.ok) {
          const status = res.status || 0;
          const json = res.json || {};
          let code = 'red';
          if (status === 401) code = 'codigo_invalido';
          else if (status === 429) code = 'limite';
          else if (json.numberExists === false) code = 'numero_inexistente';
          sendResponse({ ok: false, error: json.error || 'Código inválido', code });
          return;
        }
        sendResponse(res);
      } catch (e) { try{ console.error('[EP-bg] epWaVerify error', e); }catch{} sendResponse({ ok: false, error: String(e), code: 'red' }); }
    })();
    return true;
  }
  if (message.action === 'epWaStatus') {
    (async () => {
      try {
        const tok = await epnWahaTokenGet();
        let last = null;
        try { const r = await chrome.storage.local.get(['ep_waha_last_v1']); last = r && r.ep_waha_last_v1; } catch {}
        sendResponse({ linked: !!tok, phone: tok?.phone || null, last });
      } catch (e) { sendResponse({ linked: false, phone: null, last: null, error: String(e) }); }
    })();
    return true;
  }
  // Guardar credenciales NO cambia avisos: sólo sincroniza eminususer/eminuspass.
  if (message.action === 'epWaSaveCredentials') {
    (async () => {
      try {
        const tok = await epnWahaTokenGet();
        if (!tok || !tok.token) return sendResponse({ ok: false, error: 'sin verificar', code: 'relink' });
        const res = await epnPushAccount({ credentialsOnly: true });
        if (!res.ok) {
          const status = res.status || 0;
          let code = 'error';
          if (status === 0) code = 'red';
          else if (status === 401) code = 'relink';
          else if (status === 429) code = 'limite';
          return sendResponse({ ok: false, error: res.json?.error || res.error || 'No se pudo guardar', code });
        }
        sendResponse(res);
      } catch (e) {
        sendResponse({ ok: false, error: String(e), code: 'red' });
      }
    })();
    return true;
  }

  // Reporta actividades vistas en Eminus: guarda pendientes en waRaw y las marca en waSeen.
  if (message.action === 'epWaMarkSeen') {
    (async () => {
      try {
        const tok = await epnWahaTokenGet();
        if (!tok || !tok.token) return sendResponse({ ok: false, error: 'relink', code: 'relink' });
        const activities = Array.isArray(message.activities) ? message.activities : [];
        if (!activities.length) return sendResponse({ ok: true, stored: 0, seenAdded: 0 });
        const res = await epnRelayPost('/api/wa/activities', { activities }, tok.token);
        sendResponse({ ok: res.ok, status: res.status, stored: res.json?.stored || 0, seenAdded: res.json?.seenAdded || 0, error: res.json?.error });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
  // Sincroniza al relay los recordatorios de campanita tras un toggle.
  if (message.action === 'epWaSyncReminders') {
    (async () => {
      try { sendResponse(await epnPushAccount()); }
      catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
  // Registro de cuenta para revisión del servidor (S05); separado de credenciales.
  // Activar avisos usa epWaRegisterAccount + onNew/onDue explícitos, nunca guardar credenciales.
  if (message.action === 'epWaRegisterAccount') {
    (async () => {
      try {
        // 1) Exige ep_waha_token_v1 (usuario verificado 30 días)
        const tok = await epnWahaTokenGet();
        if (!tok || !tok.token) {
          return sendResponse({ ok: false, error: 'sin verificar', code: 'relink' });
        }
        // 2) Push real — epnPushAccount ya usa epnRelayPost con X-EP-Token y timeout 10s
        // epnCollectAccountPayload valida credenciales (user+pass O token)
        const res = await epnPushAccount();
        // Mapea códigos de error accionables
        if (!res.ok) {
          const status = res.status || 0;
          let code = 'error';
          if (status === 0) code = 'red';           // red / timeout / abort
          else if (status === 401) code = 'relink'; // token relay expirado/revocado
          else if (status === 429) code = 'limite';
          // otros status: code='error' con mensaje del relay
          return sendResponse({ ok: false, error: res.json?.error || res.error || 'Error en registro', code });
        }
        sendResponse(res);
      } catch (e) {
        sendResponse({ ok: false, error: String(e), code: 'red' });
      }
    })();
    return true;
  }
  // Desregistro de cuenta WAHA del relay (U03)
  if (message.action === 'epWaUnregisterAccount') {
    (async () => {
      try {
        const res = await epnUnregisterAccount();
        sendResponse(res);
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
  // Quitar número vinculado: desregistra la cuenta Y limpia el token del relay,
  // para que el número deje de estar vinculado (no sólo se apaguen avisos).
  if (message.action === 'epWaUnlinkPhone') {
    (async () => {
      try {
        const tok = await epnWahaTokenGet();
        if (!tok || !tok.token) {
          return sendResponse({ ok: true, alreadyUnlinked: true });
        }
        const res = await epnUnregisterAccount();
        if (!res.ok) return sendResponse({ ok: false, error: res.error || res.json?.error || 'No se pudo quitar el número' });
        await epnWahaTokenClear();
        try { await chrome.storage.local.remove(['ep_waha_account_v1', 'ep_waha_last_v1']); } catch {}
        sendResponse({ ok: true });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
  // Eliminar TODOS los datos del usuario: borra en el relay (número, credenciales,
  // sesión, datos de Eminus, recordatorios) y limpia el estado local.
  if (message.action === 'epWaDeleteData') {
    (async () => {
      try {
        const tok = await epnWahaTokenGet();
        if (!tok || !tok.token) {
          try { await chrome.storage.local.remove(['ep_waha_account_v1', 'ep_waha_last_v1', 'ep_eminus_token']); } catch {}
          return sendResponse({ ok: true, alreadyUnlinked: true });
        }
        const res = await epnRelayPost('/api/wa/delete-data', {}, tok.token);
        if (!res.ok) return sendResponse({ ok: false, error: res.json?.error || res.error || 'No se pudieron eliminar los datos' });
        await epnWahaTokenClear();
        try { await chrome.storage.local.remove(['ep_waha_account_v1', 'ep_waha_last_v1', 'ep_eminus_token']); } catch {}
        sendResponse({ ok: true, deleted: res.json?.deleted || null });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
  // Estado de registro de cuenta (S05/U03) — devuelve step enum para UI
  if (message.action === 'epWaAccountStatus') {
    (async () => {
      try {
        const r = await chrome.storage.local.get(['ep_waha_account_v1', 'ep_eminus_token', 'ep_waha_token_v1', 'ep_waha_last_v1', 'ep_cfg']);
        const acc = r?.ep_waha_account_v1;
        const hasEminusToken = !!r?.ep_eminus_token;
        const tok = r?.ep_waha_token_v1;
        const cfg = r?.ep_cfg;
        const WAHA_TOKEN_TTL = 30 * 24 * 3600 * 1000;
        const hasRelayToken = !!(tok?.token && (Date.now() - (tok.ts || 0)) < WAHA_TOKEN_TTL);
        const recent = acc && (Date.now() - (acc.ts || 0)) < 48 * 3600 * 1000;
        // Registrada = número verificado + credenciales (usuario/contraseña o token legacy).
        const hasCreds = (!!String(cfg?.waha?.eminususer || '').trim() && !!String(cfg?.waha?.eminuspass || '').trim()) || hasEminusToken;
        const registered = !!acc && recent && hasCreds && hasRelayToken;
        const phone = epnSanitizePhone(tok?.phone || cfg?.waha?.phone || '');
        const phoneValid = !!phone;
        const onNew = !!cfg?.waha?.onNew;
        const onDue = !!cfg?.waha?.onDue;
        const notificationsEnabled = onNew || onDue;
        let last = null;
        try { const lr = await chrome.storage.local.get(['ep_waha_last_v1']); last = lr?.ep_waha_last_v1; } catch {}
        let step = 'modos';
        if (!phoneValid) step = 'modos';
        else if (!hasRelayToken) { step = 'code'; if (!hasCreds) return sendResponse({ ok: true, step, phone, mods: { onNew, onDue }, last, error: 'no_session', code: 'no_session' }); }
        else if (!registered) step = 'modos';
        else if (!notificationsEnabled) step = 'modos'; // credenciales guardadas NO significan avisos activos
        else step = 'activo';
        sendResponse({ ok: true, step, phone, mods: { onNew, onDue }, last, linked: hasRelayToken });
      } catch (e) { sendResponse({ ok: false, step: 'modos', phone: null, mods: { onNew: false, onDue: false }, last: null, error: String(e) }); }
    })();
    return true;
  }
  // Recordatorios puros: crear
  if (message.action === 'epWaReminderCreate') {
    (async () => {
      try {
        const { time, days, text, titulo, curso } = message;
        const res = await epnReminderCreate({ time, days, text, titulo, curso });
        sendResponse(res);
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
  // Recordatorios puros: eliminar
  if (message.action === 'epWaReminderDelete') {
    (async () => {
      try {
        const { id } = message;
        const res = await epnReminderDelete(id);
        sendResponse(res);
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }
  // Recordatorios puros: listar
  if (message.action === 'epWaReminderList') {
    (async () => {
      try {
        const res = await epnReminderList();
        sendResponse(res);
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }

  return true;
});

// ═══════════════════════════════════════════════════════════════════════════════
// EP Notificaciones — vence pronto (campana) + tareas nuevas
// Pipeline: chrome.alarms (15 min) + onStartup despiertan el SW → checkDueTasks():
// token (storage/cookie → auto-login) → cursos+actividades → pendientes →
// diff de nuevas (idActividad) + umbrales de vencimiento (24/6/1 h editables).
// Chrome totalmente cerrado = el proceso de la extensión no corre (límite MV3).
// ═══════════════════════════════════════════════════════════════════════════════
const EP_EMINUS_BASE = 'https://eminus.uv.mx';
const EPN_ALARM = 'ep-due-check';
const EPN_ALARM_STARTUP_RETRY = 'ep-due-check-startup-retry';
const EPN_DEF_THRESHOLDS = [24, 6, 1];
const EPN_VALID_THRESHOLDS = [1, 6, 12, 24];
// Valores internos de despliegue WAHA (fallback cuando el usuario no los configura)
// FEATURE CWS — paquete público sin secretos ni IP privada.
// Sin valores integrados: relay por defecto; acceso WAHA directo SOLO opcional
// con URL/key/session que el usuario local configure (relay recomendado).
const WAHA_URL_INTERNO = 'http://localhost:3000';
const WAHA_KEY_INTERNO = '';
const WAHA_SESSION_INTERNO = 'eminus';
// Relay (Cloudflare Worker): enrol/verify/send por OTP — funciona en cualquier máquina
const RELAY_URL_INTERNO = 'https://eminusplus.vercel.app'; // Vercel primero; el Worker de Cloudflare queda como alternativo vía ajustes
const RELAY_ACCOUNT_PATH = '/api/wa/account';

async function epnReadSettings() {
  let c = {};
  try { const r = await chrome.storage.local.get(['ep_cfg']); if (r && r.ep_cfg && typeof r.ep_cfg === 'object') c = r.ep_cfg; } catch {}
  let th = Array.isArray(c.notifThresholds)
    ? [...new Set(c.notifThresholds.map(Number).filter(h => EPN_VALID_THRESHOLDS.includes(h)))]
    : null;
  // Campana por tarjeta: mapa idActividad → true (escrito por el content script)
  let tasks = {};
  try {
    const r = await chrome.storage.local.get(['ep_notif_tasks_v1']);
    const t = r && r.ep_notif_tasks_v1;
    if (t && typeof t === 'object' && !Array.isArray(t)) tasks = t;
  } catch {}
  // WAHA (WhatsApp) sub-config — incluye relay (default ON) y programación de digest
  const wahaCfg = c.waha || {};
  const waha = {
    enabled: !!wahaCfg.enabled,
    url: wahaCfg.url || WAHA_URL_INTERNO,
    key: wahaCfg.key || WAHA_KEY_INTERNO,
    session: wahaCfg.session || WAHA_SESSION_INTERNO,
    phone: wahaCfg.phone || '',
    onNew: !!wahaCfg.onNew,
    onDue: !!wahaCfg.onDue,
    eminususer: wahaCfg.eminususer || '',
    eminuspass: wahaCfg.eminuspass || '',
    // Relay: por defecto TRUE — usa worker en vez de WAHA directo (solo operador usa WAHA directo)
    relayEnabled: wahaCfg.relayEnabled !== false,
    relayUrl: wahaCfg.relayUrl || RELAY_URL_INTERNO,
    // Programación de digest diario
    schedule: wahaCfg.schedule || { mode: 'event', time: '08:00', days: '1,2,3,4,5' }
  };
  return {
    bell: !!c.notifBell,
    // Default = activado (igual que EP_DEFAULT_CONFIG): sin config guardada, avisa tareas nuevas
    newTasks: c.notifNew === undefined ? true : !!c.notifNew,
    tasks,
    thresholds: (th && th.length) ? th.sort((a, b) => b - a) : EPN_DEF_THRESHOLDS.slice(),
    waha
  };
}

// WAHA helpers
function epnSanitizePhone(p) {
  // JID canónico México = 52 + 1 + 10 dígitos
  const d = String(p || '').replace(/\D/g, '');
  if (d.length === 10) return '521' + d;
  if (d.length === 12 && d.startsWith('52')) return '521' + d.slice(2);
  if (d.length === 13 && d.startsWith('521')) return d;
  if (d.length > 13) {
    const last13 = d.slice(-13);
    return last13.startsWith('521') ? last13 : '';
  }
  return '';
}

// FEATURE LEGAL-UX — aviso tranquilo + transparencia también en modo WAHA directo.
const EP_WA_DISCLOSURE = [
  '*Información y privacidad*',
  'Eminus Plus solo informa. No modifica ni entrega tareas por ti. No vendemos tus datos; los usamos para enviarte avisos. Confirma la fecha original en Eminus o con tu recordatorio. Apaga o borra avisos en la extensión.'
].join('\n');

function epnAddWaDisclosure(text) {
  const base = String(text || '').trim();
  if (!base) return EP_WA_DISCLOSURE;
  if (base.includes('*Información y privacidad*')) return base;
  return base + '\n\n' + EP_WA_DISCLOSURE;
}

async function epnSendWaha(text, waha) {
  if (!waha || !waha.enabled || !waha.key || !waha.url || !waha.session) return { skipped: true };
  text = epnAddWaDisclosure(text);
  const phone = epnSanitizePhone(waha.phone);
  if (!phone) return { skipped: true };

  // Check if number exists on WhatsApp before sending
  let chatId = phone + '@c.us';
  try {
    const checkCtl = new AbortController();
    const checkTimeout = setTimeout(() => checkCtl.abort(), 3000);
    const checkRes = await fetch(`${waha.url}/api/contacts/check-exists?session=${waha.session}&phone=${phone}`, {
      signal: checkCtl.signal
    });
    clearTimeout(checkTimeout);
    if (checkRes.ok) {
      const checkData = await checkRes.json().catch(() => ({}));
      if (checkData.numberExists === true && checkData.chatId) {
        chatId = checkData.chatId;
      } else if (checkData.numberExists === false) {
        return { ok: false, error: 'número no existe en WhatsApp' };
      }
      // else: fallback to phone + '@c.us'
    }
    // else: check-exists failed (404/network), fallback to phone + '@c.us'
  } catch {
    // check-exists failed (timeout/network), fallback to phone + '@c.us'
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`${waha.url}/api/sendText`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': waha.key
      },
      body: JSON.stringify({
        session: waha.session,
        chatId,
        text
      }),
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      return { ok: true, res: data };
    }
    const errText = await res.text().catch(() => '');
    return { ok: false, error: `HTTP ${res.status} — ${errText}`.slice(0, 300) };
  } catch (e) {
    clearTimeout(timeout);
    return { ok: false, error: String(e) };
  }
}

// ====== Relay helpers (OTP enrol/verify/send) ======
// POST al relay con headers Content-Type + X-EP-Token + Origin (requerido por Vercel)
async function epnRelayPost(path, body, token) {
  try {
    const controller = new AbortController();
    // 20 s: el envío de OTP por WAHA puede tardar más de 10 s y abortar antes de tiempo.
    const timeout = setTimeout(() => controller.abort(), 20000);
    const headers = {
      'Content-Type': 'application/json',
      'Origin': EP_EXT_ORIGIN
    };
    if (token) headers['X-EP-Token'] = token;
    const res = await fetch(RELAY_URL_INTERNO + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    clearTimeout(timeout);
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    return { ok: false, status: 0, json: { error: String(e) } };
  }
}

// Token relay en chrome.storage.local (clave separada, NO en ep_cfg)
async function epnWahaTokenGet() {
  try {
    const r = await chrome.storage.local.get(['ep_waha_token_v1']);
    return r && r.ep_waha_token_v1 ? r.ep_waha_token_v1 : null;
  } catch { return null; }
}
async function epnWahaTokenSet(token, phone) {
  try {
    await chrome.storage.local.set({ ep_waha_token_v1: { token, phone, ts: Date.now() } });
    // Auto re-push de cuenta WAHA al vincular token relay (S05)
    try { epnPushAccount().catch(() => {}); } catch {}
    return true;
  } catch { return false; }
}
async function epnWahaTokenClear() {
  try { await chrome.storage.local.remove(['ep_waha_token_v1']); } catch {}
}

// Enrol: pide OTP al WhatsApp del usuario
async function epnWaEnroll(phone) {
  const clean = epnSanitizePhone(phone);
  if (!clean) return { ok: false, error: 'Teléfono inválido' };
  return epnRelayPost('/api/wa/enroll', { phone: clean }, null);
}

// Verify: valida OTP y guarda token
async function epnWaVerify(phone, code) {
  const clean = epnSanitizePhone(phone);
  if (!clean) return { ok: false, error: 'Teléfono inválido' };
  const res = await epnRelayPost('/api/wa/verify', { phone: clean, code: String(code).trim() }, null);
  if (res.ok && res.json && res.json.token) {
    await epnWahaTokenSet(res.json.token, clean);
    return { ok: true, token: res.json.token };
  }
  return { ok: false, error: res.json?.error || 'Código inválido', status: res.status };
}

// Send: usa token guardado; si 401 con relink:true → limpia token y avisa
async function epnWaSend(kind, items) {
  const tok = await epnWahaTokenGet();
  if (!tok || !tok.token) return { ok: false, skipped: true, reason: 'sin vincular' };
  const res = await epnRelayPost('/api/wa/send', { token: tok.token, kind, items }, tok.token);
  if (res.status === 401 && res.json && res.json.relink) {
    await epnWahaTokenClear();
    return { ok: false, relink: true };
  }
  return { ok: res.ok, status: res.status, json: res.json };
}

// Recopila payload para registro de cuenta WAHA en relay
// phone: JID canónico 521+10 (reusa epnSanitizePhone)
// eminusToken: string del token desde chrome.storage.local 'ep_eminus_token' (campo .t o string directo)
// schedule: desde settings waha.schedule (FRESCO, no copia stale)
// reminders: desde 'ep_notif_tasks_v1' -> array de {idActividad, thresholdHours: 24, mode: 'due'}
// onNew/onDue: booleanos desde settings.waha (FRESCOS); options.credentialsOnly sólo envía credenciales.
// ep_eminus_token legacy NO se exige; eminususer/eminuspass o eminusToken pueden satisfacer hasCreds.
async function epnCollectAccountPayload(phone, options = {}) {
  const cleanPhone = epnSanitizePhone(phone);
  if (!cleanPhone) return { ok: false, error: 'Teléfono inválido', code: 'phone_invalido' };
  const credentialsOnly = !!options.credentialsOnly;

  // Eminus token: sigue leyendo ep_eminus_token como hoy (eminusToken), pero NO exigirlo
  let eminusToken = '';
  try {
    const r = await chrome.storage.local.get(['ep_eminus_token']);
    const t = r && r.ep_eminus_token;
    if (t && t.t) eminusToken = String(t.t);
    else if (typeof t === 'string' && t) eminusToken = t;
  } catch {}

  // Lee settings FRESCOS desde storage (no usar estado en memoria)
  const settings = await epnReadSettings();
  const eminususer = String(settings?.waha?.eminususer || '').trim();
  const eminuspass = String(settings?.waha?.eminuspass || '').trim();
  if (!eminususer && !eminuspass && !eminusToken) return { ok: false, error: 'ingresa tus credenciales de Eminus', code: 'no_session' };

  const credentialsPayload = { ok: true, phone: cleanPhone, eminususer, eminuspass, eminusToken };
  if (credentialsOnly) return credentialsPayload;

  const schedule = settings?.waha?.schedule || { mode: 'event', time: '08:00', days: '1,2,3,4,5' };
  const onNew = !!(settings?.waha?.onNew);
  const onDue = !!(settings?.waha?.onDue);

  // Reminders desde ep_notif_tasks_v1: cada campana activa se registra por cada
  // umbral configurado (24 · 6 · 1 h por defecto), igual que promete la UI.
  let reminders = [];
  try {
    const r = await chrome.storage.local.get(['ep_notif_tasks_v1']);
    const tasksMap = r && r.ep_notif_tasks_v1;
    if (tasksMap && typeof tasksMap === 'object' && !Array.isArray(tasksMap)) {
      const ths = (Array.isArray(settings?.thresholds) && settings.thresholds.length)
        ? settings.thresholds.map(Number).filter(h => EPN_VALID_THRESHOLDS.includes(h))
        : [];
      const hours = ths.length ? [...new Set(ths)] : [24];
      reminders = Object.keys(tasksMap).flatMap(id =>
        hours.map(h => ({ idActividad: id, thresholdHours: h, mode: 'due' }))
      );
    }
  } catch {}

  return { ...credentialsPayload, schedule, reminders, onNew, onDue };
}

// Push de cuenta al relay: POST RELAY_URL_INTERNO + '/api/wa/account'
// Header X-EP-Token (token del usuario relay), payload del helper arriba
// Guarda resultado en ep_waha_account_v1; devuelve {ok,...}
// NO lanza excepciones: try/catch con respuesta mapeada
async function epnPushAccount(options = {}) {
  try {
    const tok = await epnWahaTokenGet();
    if (!tok || !tok.token) return { ok: false, status: 401, error: 'sin token relay (vincula WhatsApp primero)', code: 'relink' };

    const payload = await epnCollectAccountPayload(tok.phone, options);
    if (!payload.ok) return { ok: false, status: payload.code === 'no_session' ? 401 : 400, error: payload.error, code: payload.code || 'error' };

    // Usa epnRelayPost que ya incluye X-EP-Token y timeout 10s
    const res = await epnRelayPost(RELAY_ACCOUNT_PATH, payload, tok.token);
    // Persistir último registro de cuenta
    try {
      await chrome.storage.local.set({
        ep_waha_account_v1: { ts: Date.now(), ok: res.ok, error: res.error || res.json?.error || null, phone: payload.phone }
      });
    } catch {}
    // Mapea código de error accionable si falló
    if (!res.ok) {
      const status = res.status || 0;
      let code = 'error';
      if (status === 0) code = 'red';
      else if (status === 401) code = 'relink';
      else if (status === 429) code = 'limite';
      return { ok: false, status: res.status, error: res.json?.error || res.error || 'Error en registro', code };
    }
    return { ok: true, status: res.status, json: res.json };
  } catch (e) {
    return { ok: false, status: 0, error: String(e), code: 'red' };
  }
}

// Unregister cuenta WAHA del relay: POST a RELAY_URL_INTERNO + '/api/wa/unregister'
// con X-EP-Token y body {phone}, timeout 10s; al ok, limpia ep_waha_account_v1
async function epnUnregisterAccount() {
  try {
    const tok = await epnWahaTokenGet();
    if (!tok || !tok.token) return { ok: false, error: 'sin token relay (vincula WhatsApp primero)' };
    if (!tok.phone) return { ok: false, error: 'teléfono no disponible en token' };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(RELAY_URL_INTERNO + '/api/wa/unregister', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': EP_EXT_ORIGIN,
          'X-EP-Token': tok.token
        },
        body: JSON.stringify({ phone: tok.phone }),
        signal: controller.signal
      });
      clearTimeout(timeout);
      const json = await res.json().catch(() => ({}));
      const result = { ok: res.ok, status: res.status, json };
      if (res.ok) {
        try { await chrome.storage.local.remove(['ep_waha_account_v1']); } catch {}
      }
      return result;
    } catch (e) {
      clearTimeout(timeout);
      return { ok: false, error: String(e) };
    }
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

// ====== Reminder helpers (recordatorios puros: sin token Eminus, solo número+hora+días+texto) ======
// Crea recordatorio: POST /api/wa/reminder con X-EP-Token (el token del usuario ya basta: identifica el phone)
async function epnReminderCreate({ time, days, text, titulo, curso }) {
  const tok = await epnWahaTokenGet();
  if (!tok || !tok.token) return { ok: false, error: 'sin token relay (vincula WhatsApp primero)', code: 'relink' };
  const phone = tok.phone;
  if (!phone) return { ok: false, error: 'teléfono no disponible en token' };
  const timeRaw = String(time || '').trim();
  const tm = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(timeRaw);
  if (!tm) return { ok: false, error: 'hora inválida (HH:MM 00:00-23:59)' };
  const timeNorm = String(tm[1]).padStart(2, '0') + ':' + String(tm[2]).padStart(2, '0');

  const daysRaw = String(days || '').trim();
  const dayVals = daysRaw.split(',').map(s => s.trim()).filter(Boolean).map(Number);
  if (!dayVals.length || dayVals.some(d => !Number.isInteger(d) || d < 0 || d > 6)) return { ok: false, error: 'días inválidos (0-6 separados por comas)' };
  const daysNorm = [...new Set(dayVals)].sort((a, b) => a - b).join(',');
  if (!String(text || '').trim()) return { ok: false, error: 'text requerido' };
  const res = await epnRelayPost('/api/wa/reminder', {
    phone,
    token: tok.token,
    time: timeNorm,
    days: daysNorm,
    text: String(text).trim(),
    titulo: titulo ? String(titulo).trim() : '',
    curso: curso ? String(curso).trim() : ''
  }, tok.token);
  if (res.status === 401 && res.json && res.json.relink) {
    await epnWahaTokenClear();
    return { ok: false, relink: true };
  }
  return { ok: res.ok, status: res.status, json: res.json };
}

// Elimina recordatorio: POST /api/wa/reminder-del con X-EP-Token
async function epnReminderDelete(id) {
  const tok = await epnWahaTokenGet();
  if (!tok || !tok.token) return { ok: false, error: 'sin token relay (vincula WhatsApp primero)', code: 'relink' };
  const phone = tok.phone;
  if (!phone) return { ok: false, error: 'teléfono no disponible en token' };
  if (!String(id || '').trim()) return { ok: false, error: 'id requerido' };
  const res = await epnRelayPost('/api/wa/reminder-del', { phone, token: tok.token, id: String(id).trim() }, tok.token);
  if (res.status === 401 && res.json && res.json.relink) {
    await epnWahaTokenClear();
    return { ok: false, relink: true };
  }
  return { ok: res.ok, status: res.status, json: res.json };
}

// Lista recordatorios: GET /api/wa/reminders con X-EP-Token
async function epnReminderList() {
  const tok = await epnWahaTokenGet();
  if (!tok || !tok.token) return { ok: false, error: 'sin token relay (vincula WhatsApp primero)', code: 'relink' };
  const phone = tok.phone;
  if (!phone) return { ok: false, error: 'teléfono no disponible en token' };
  // Usa epnRelayPost con GET simulado (el worker acepta GET en /api/wa/reminders)
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(RELAY_URL_INTERNO + '/api/wa/reminders', {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Origin': EP_EXT_ORIGIN,
        'X-EP-Token': tok.token
      },
      signal: controller.signal
    });
    clearTimeout(timeout);
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && json && json.relink) {
      await epnWahaTokenClear();
      return { ok: false, relink: true };
    }
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    return { ok: false, status: 0, json: { error: String(e) } };
  }
}

// Formatea item para el relay: {titulo, curso, vence} con fecha legible
function epnFormatItem(item) {
  const due = Date.parse(item.fechaEntrega || item.fechaTermino || '') || 0;
  const d = due ? new Date(due) : null;
  let vence = '';
  if (d) {
    const dias = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
    const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
    const hoy = new Date();
    const esHoy = d.getDate() === hoy.getDate() && d.getMonth() === hoy.getMonth() && d.getFullYear() === hoy.getFullYear();
    const manana = new Date(hoy);
    manana.setDate(hoy.getDate() + 1);
    const esManana = d.getDate() === manana.getDate() && d.getMonth() === manana.getMonth() && d.getFullYear() === manana.getFullYear();
    const esPasada = d < new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate());
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const diaSem = dias[d.getDay()];
    const dia = d.getDate();
    const mes = meses[d.getMonth()];
    if (esHoy) vence = `hoy ${hh}:${mm}`;
    else if (esManana) vence = `mañana ${hh}:${mm}`;
    else if (esPasada) vence = `vencida (${diaSem} ${dia} ${mes})`;
    else vence = `${diaSem} ${dia} ${mes}, ${hh}:${mm}`;
  }
  return {
    titulo: String(item.titulo || 'Actividad'),
    curso: String(item.courseName || item.course || 'Eminus'),
    vence
  };
}

// Copy centralizada de notificaciones (premium, sin emojis): la tarea en el título,
// dato puro en el mensaje, categoría en contextMessage, botón único "Abrir tarea".
function epnTrunc(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}

// Nid enrutable: epn-{new|due}-{courseId}-{idActividad}[-{umbral}] — sobrevive al sleep
// del SW (el clic se parsea del id, sin storage intermedio).
function epnNotify(id, title, message, meta) {
  try {
    const m = meta || {};
    const kindCtx = { new: 'Eminus Plus · Nueva tarea', due: 'Eminus Plus · Recordatorio', test: 'Eminus Plus' }[m.kind] || 'Eminus Plus';
    const opts = {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('assets/icon128.png'),
      title: epnTrunc(title, 64),
      message: String(message || ''),
      contextMessage: kindCtx,
      priority: (m.kind === 'due' && Number(m.leftMs) <= 6 * 3600 * 1000) ? 2 : 1
    };
    if (m.courseId != null && m.idActividad != null) opts.buttons = [{ title: 'Abrir tarea' }];
    chrome.notifications.create(String(id), opts, () => { void chrome.runtime.lastError; });
  } catch {}
  // WAHA / Relay hook: fire-and-forget, never blocks notification flow
  (async () => {
    try {
      const s = await epnReadSettings();
      const waha = s.waha;
      if (!waha || !waha.enabled) return;
      const kind = m.kind;
      if (kind === 'new' && !waha.onNew) return;
      if (kind === 'due' && !waha.onDue) return;

      // Modo relay (default): usa worker relay en vez de WAHA directo
      if (waha.relayEnabled) {
        const item = epnFormatItem(m);
        const result = await epnWaSend('event', [item]);
        try {
          await chrome.storage.local.set({ ep_waha_last_v1: { ts: Date.now(), ok: result.ok, error: result.error || result.reason || null, kind: 'event', relink: result.relink || false } });
        } catch {}
        if (result.relink || (result.ok === false && result.reason === 'sin vincular')) {
          // Sin token guardado: guardar para retry posterior
          try { await chrome.storage.local.set({ ep_waha_last_v1: { ...(await chrome.storage.local.get(['ep_waha_last_v1'])).ep_waha_last_v1, pendingEvent: item } }); } catch {}
        }
        return;
      }

      // Fallback WAHA directo (solo operador con relayEnabled===false)
      const text = String(message || '');
      const result = await epnSendWaha(text, waha);
      try {
        await chrome.storage.local.set({ ep_waha_last_v1: { ts: Date.now(), ok: result.ok, error: result.error || null, text } });
      } catch {}
    } catch {}
  })();
}

function epnFmtLeft(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return m + ' min';
  if (m < 48 * 60) {
    const h = Math.floor(m / 60), rem = m % 60;
    return rem ? (h + ' h ' + rem + ' min') : (h + ' h');
  }
  return Math.round(m / 1440) + ' días';
}

// Decodifica el exp del JWT (base64url, segundos). 0 si no se puede.
function epnJwtExp(tok) {
  try {
    const parts = String(tok || '').split('.');
    if (parts.length < 3) return 0;
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const j = JSON.parse(atob(b64));
    const e = j && (j.exp || j.expires || j.expire);
    return e ? Number(e) * 1000 : 0;
  } catch { return 0; }
}

async function epnGetToken() {
  // 1) token capturado por el auto-login. Preciso: el vencimiento REAL del JWT manda;
  //    si no se puede decodificar, cae a la ventana de confianza de 12 h desde su captura.
  try {
    const r = await chrome.storage.local.get(['ep_eminus_token']);
    const t = r && r.ep_eminus_token;
    if (t && t.t) {
      const exp = epnJwtExp(t.t);
      if (exp) { if (Date.now() < exp - 60 * 1000) return String(t.t); }
      else if ((Date.now() - (t.ts || 0)) < 12 * 60 * 60 * 1000) return String(t.t);
    }
  } catch {}
  // 2) cookie del portal (misma heurística que getBearerTokenFromCookies)
  try {
    const cookies = await chrome.cookies.getAll({ url: EP_EMINUS_BASE });
    const c = cookies.find(k => k.name === 'EminusAuth' || k.name === 'Authorization' || k.name === 'token' || (k.value || '').includes('Bearer'));
    if (c) {
      let t = String(c.value || '');
      if (t.startsWith('Bearer ')) t = t.slice(7);
      if (t) return t;
    }
  } catch {}
  return null;
}

async function epnLoginRefresh() {
  try {
    const creds = await getStoredCreds();
    if (creds && creds.username && creds.password) {
      console.log('[EP] notif: refresca sesión Eminus con', creds.username);
      await eminusAutoLogin(creds.username, creds.password);
    }
  } catch (e) { console.warn('[EP] notif: auto-login falló', e && e.message); }
}

async function epnApi(tok, path, referer) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort('timeout'), 12000);
  try {
    return await fetch(EP_EMINUS_BASE + path, {
      method: 'GET',
      credentials: 'include',
      headers: {
        'authorization': 'Bearer ' + tok,
        'referer': referer || EP_EMINUS_BASE + '/eminus4/page/course/list',
        'accept': 'application/json, text/plain, */*'
      },
      signal: ctrl.signal
    });
  } finally { clearTimeout(t); }
}

// Cursos activos → actividades pendientes por curso (misma semántica que el widget:
// archivado===0, fechaTermino > now-30d; !estadoEntrega; la lista filtra vencidas aparte)
async function epnFetchPendingActivities() {
  let tok = await epnGetToken();
  if (!tok) { await epnLoginRefresh(); tok = await epnGetToken(); }
  if (!tok) { console.log('[EP] notif: sin token y sin credenciales útiles — imposible revisar sin pestaña abierta'); return null; }
  let courses = null;
  try {
    let r = await epnApi(tok, '/eminusapi/api/Cursos/getAllCourses');
    if (r.status === 401) {
      console.log('[EP] notif: 401 → refresca sesión y reintenta');
      await epnLoginRefresh();
      tok = await epnGetToken();
      if (tok) r = await epnApi(tok, '/eminusapi/api/Cursos/getAllCourses');
      else console.log('[EP] notif: refresh no produjo token nuevo');
    }
    if (r && r.ok) courses = await r.json().catch(() => null);
  } catch (e) { console.log('[EP] notif: error de red en getAllCourses:', e && e.message); }
  if (!Array.isArray(courses) || !courses.length) return null;
  const now = Date.now();
  const active = courses.filter(cw => {
    const c = cw && cw.curso;
    if (!c) return false;
    if (c.archivado !== 0) return false;
    const end = Date.parse(c.fechaTermino || '') || 0;
    return end > now - 30 * 24 * 60 * 60 * 1000;
  }).slice(0, 20);
  const out = [];
  for (const cw of active) {
    try {
      const r = await epnApi(tok, '/eminusapi/api/Actividad/getActividadesEstudiante/' + encodeURIComponent(cw.curso.idCurso), EP_EMINUS_BASE + '/eminus4/page/course/activity');
      if (!r.ok) continue;
      const txt = await r.text();
      if (!txt.trim()) continue;
      const arr = JSON.parse(txt);
      if (Array.isArray(arr)) for (const a of arr) out.push({ ...a, courseId: cw.curso.idCurso, courseName: cw.curso.nombre, course: cw.curso.nombre, type: 'activity' });
    } catch {}
  }
  return out;
}

// Pendiente = no entregado y deadline a futuro (vencidas no notifican)
function epnPending(list) {
  const now = Date.now();
  return (list || []).filter(a => {
    const submitted = !(!a.estadoEntrega || a.estadoEntrega === 0 || a.estadoEntrega === null) ;
    if (submitted) return false;
    const t = Date.parse(a.fechaEntrega || a.fechaTermino || '') || 0;
    return t > now;
  });
}

let _epnChecking = false;
let _epnLastFreshAt = 0;   // última corrida con datos frescos (tab inyectado o fetch propio)
const EPN_MAX_PER_RUN = 8; // tope anti-avalancha: máx notificaciones por corrida

// Fingerprint barato de la lista de pendientes (id:due:estado ordenado). Lista idéntica
// a la última procesada = nada nuevo que revisar → skip (recargas del widget cuestan ~cero).
function epnFingerprint(list) {
  try {
    return (list || []).map(a =>
      String(a.idActividad) + ':' + (Date.parse(a.fechaEntrega || a.fechaTermino || '') || 0) + ':' + (a.estadoEntrega || 0)
    ).sort().join('|');
  } catch { return ''; }
}

async function checkDueTasks(cause, injectedRaw) {
  // Cooldown por STORAGE (60 s), no timers: el SW MV3 se duerme a ~30 s de idle y un
  // setTimeout pendiente MUERE con él (el debounce trailing anterior nunca disparaba).
  // El PRIMER trigger de pestaña corre AL INSTANTE; los siguientes dentro de 60 s se descartan.
  if (cause === 'fresh-tab') {
    console.log('[EP] notif: fresh-tab trigger recibido');
    try {
      const r = await chrome.storage.local.get(['ep_notif_last_fresh_v1']);
      const last = (r && r.ep_notif_last_fresh_v1) || 0;
      if (Date.now() - last < 60000) { console.log('[EP] notif: fresh-tab en cooldown, descartado'); return; }
      await chrome.storage.local.set({ ep_notif_last_fresh_v1: Date.now() });
    } catch {}
    console.log('[EP] notif: fresh-tab trigger → check inmediato');
    return checkDueTasks('fresh-tab-run', injectedRaw);
  }
  if (_epnChecking) return;
  _epnChecking = true;
  try {
    const s = await epnReadSettings();
    const bellMap = s.tasks || {};
    const bellCount = Object.keys(bellMap).length;
    if (!s.newTasks && !bellCount) return;
    let raw = Array.isArray(injectedRaw) && injectedRaw.length ? injectedRaw : null;
    let rawIsFresh = !!raw;
    if (!raw) {
      // Ahorro: si la pestaña trajo datos frescos hace <5 min, el alarm se salta su fetch
      // (los umbrales de campana no cruzan nada nuevo con datos de <5 min).
      if (cause === 'alarm' && (Date.now() - _epnLastFreshAt) < 5 * 60 * 1000) return;
      raw = await epnFetchPendingActivities();
      rawIsFresh = !!raw;
      if (!raw) {
        // Fallback: snapshot cacheado por el content script (las fechas siguen sirviendo)
        try {
          const c = await chrome.storage.local.get(['ep_acts_cache_v1']);
          const cc = c && c.ep_acts_cache_v1;
          if (cc && Array.isArray(cc.items)) { raw = cc.items; rawIsFresh = false; }
        } catch {}
      }
    }
    if (!raw) { console.log('[EP] notif: sin datos (sesión no disponible ni snapshot) — check abortado'); return; }
    const pending = epnPending(raw);
    const now = Date.now();
    if (rawIsFresh) _epnLastFreshAt = now;

    // Skip por fingerprint SOLO en triggers de pestaña (su misión es detectar nuevas;
    // el cruce de umbrales lo cubre el alarm cada 15 min, que nunca se salta por fp).
    if (cause === 'fresh-tab-run') {
      let lastFp = '';
      try { const r = await chrome.storage.local.get(['ep_notif_last_fp_v1']); lastFp = (r && r.ep_notif_last_fp_v1) || ''; } catch {}
      const fp = epnFingerprint(pending);
      if (fp && fp === lastFp) return;
      if (fp) { try { await chrome.storage.local.set({ ep_notif_last_fp_v1: fp }); } catch {} }
    }

    let fired = {};
    try { const r = await chrome.storage.local.get(['ep_notif_fired_v1']); fired = (r && r.ep_notif_fired_v1) || {}; } catch {}
    let seen = { ids: [], baselined: false };
    try { const r = await chrome.storage.local.get(['ep_seen_tasks_v1']); if (r && r.ep_seen_tasks_v1) seen = r.ep_seen_tasks_v1; } catch {}
    const seenSet = new Set((seen.ids || []).map(String));
    let seenScreen = [];
    try { const r = await chrome.storage.local.get(['ep_seen_on_screen_v1']); const v = r && r.ep_seen_on_screen_v1; if (v && Array.isArray(v.ids)) seenScreen = v.ids; } catch {}
    const screenSet = new Set(seenScreen.map(String));
    let budget = EPN_MAX_PER_RUN;

    // 1) Tareas nuevas: idActividad fuera del set visto y no ya vista en pantalla.
    //    Primera corrida = baseline silencioso (no avalancha).
    if (s.newTasks) {
      const news = pending.filter(a => { const id = String(a.idActividad); return !seenSet.has(id) && !screenSet.has(id); });
      if (!seen.baselined) {
        seen.baselined = true;
        console.log('[EP] notif: baseline de tareas (' + pending.length + '), sin notificar');
      } else {
        for (const a of news) {
          if (budget <= 0) break; // el resto queda en el set visto (sin notificar, sin repetir)
          const id = String(a.idActividad);
          const due = Date.parse(a.fechaEntrega || a.fechaTermino || '') || 0;
          const leftMs = due - now;
          epnNotify('epn-new-' + (a.courseId || a.idCurso || 0) + '-' + id,
            (a.titulo || 'Actividad'),
            (a.courseName || a.course || 'Eminus') + ' · vence en ' + epnFmtLeft(Math.max(0, leftMs)),
            { kind: 'new', courseId: (a.courseId || a.idCurso || 0), idActividad: a.idActividad, leftMs,
              titulo: a.titulo, courseName: a.courseName, course: a.course,
              fechaEntrega: a.fechaEntrega, fechaTermino: a.fechaTermino });
          budget--;
          // nace con <24 h: el umbral de 24 ya está cubierto por este aviso (sin doble notificación)
          if (leftMs <= 24 * 3600 * 1000 && leftMs > 0) {
            fired[id] = [...new Set([...(fired[id] || []), 24])];
          }
        }
        if (news.length) console.log('[EP] notif: ' + Math.min(news.length, EPN_MAX_PER_RUN) + ' tarea(s) nueva(s)' + (news.length > EPN_MAX_PER_RUN ? ' (' + (news.length - EPN_MAX_PER_RUN) + ' sin avisar por tope)' : ''));
      }
    }
    for (const a of pending) seenSet.add(String(a.idActividad));

    // 2) Vence pronto (campana POR TARJETA): solo tareas marcadas con la campana;
    //    el umbral más estricto cruzado dispara UN aviso. Opt-in explícito: ignora visto-en-pantalla.
    if (bellCount) {
      for (const a of pending) {
        if (budget <= 0) break;
        const id = String(a.idActividad);
        if (!bellMap[id]) continue;
        const due = Date.parse(a.fechaEntrega || a.fechaTermino || '') || 0;
        const leftMs = due - now;
        const done = new Set(fired[id] || []);
        const crossed = s.thresholds.filter(h => leftMs <= h * 3600 * 1000 && !done.has(h)).sort((x, y) => x - y);
        if (!crossed.length) continue;
        epnNotify('epn-due-' + (a.courseId || a.idCurso || 0) + '-' + id + '-' + crossed[0],
          (a.titulo || 'Actividad'),
          (a.courseName || a.course || 'Eminus') + ' · vence en ' + epnFmtLeft(Math.max(0, leftMs)),
          { kind: 'due', courseId: (a.courseId || a.idCurso || 0), idActividad: a.idActividad, leftMs,
            titulo: a.titulo, courseName: a.courseName, course: a.course,
            fechaEntrega: a.fechaEntrega, fechaTermino: a.fechaTermino });
        budget--;
        fired[id] = [...new Set([...(fired[id] || []), ...crossed])];
      }
      // Poda del mapa: tareas ya entregadas/vencidas dejan de necesitar campana (solo con datos frescos)
      if (rawIsFresh) {
        const liveIds = new Set(pending.map(a => String(a.idActividad)));
        const pruned = {};
        let changed = false;
        for (const k of Object.keys(bellMap)) {
          if (liveIds.has(k)) pruned[k] = true; else changed = true;
        }
        if (changed) { try { await chrome.storage.local.set({ ep_notif_tasks_v1: pruned }); } catch {} }
      }
    }

    // Persistencia: set visto (cap 1000) + fired recortado a ids actuales
    const keepFired = {};
    for (const a of pending) { const id = String(a.idActividad); if (fired[id]) keepFired[id] = fired[id]; }
    try {
      await chrome.storage.local.set({
        ep_seen_tasks_v1: { ids: [...seenSet].slice(-1000), baselined: true, ts: now },
        ep_notif_fired_v1: keepFired
      });
    } catch {}
  } catch (e) {
    console.warn('[EP] notif: check error', e && e.message);
  } finally { _epnChecking = false; }
}

function ensureEpNotifAlarm() {
  return new Promise((resolve) => {
    try {
      chrome.alarms.get(EPN_ALARM, (a) => {
        // 15 min: si no existe O el período difiere (upgrade desde 30), recrear —
        // chrome.alarms.create con el mismo nombre reemplaza.
        try {
          if (a && a.scheduledTime && a.periodInMinutes === 15) { resolve(); return; }
        } catch {}
        try { chrome.alarms.create(EPN_ALARM, { periodInMinutes: 15, delayInMinutes: 2 }); } catch {}
        resolve();
      });
    } catch { try { chrome.alarms.create(EPN_ALARM, { periodInMinutes: 15, delayInMinutes: 2 }); } catch {} resolve(); }
  });
}

// Alarm para digest diario de WhatsApp (ep-wa-digest)
const EP_WA_DIGEST_ALARM = 'ep-wa-digest';
async function ensureWaDigestAlarm() {
  try {
    const s = await epnReadSettings();
    const waha = s.waha;
    const schedule = waha?.schedule || { mode: 'event', time: '08:00', days: '1,2,3,4,5' };
    if (schedule.mode !== 'daily') {
      try { await chrome.alarms.clear(EP_WA_DIGEST_ALARM); } catch {}
      return;
    }
    const [hh, mm] = String(schedule.time || '08:00').split(':').map(Number);
    const days = String(schedule.days || '1,2,3,4,5').split(',').map(d => parseInt(d.trim(), 10)).filter(d => d >= 0 && d <= 6);
    if (!days.length) { try { await chrome.alarms.clear(EP_WA_DIGEST_ALARM); } catch {}; return; }
    // Calcula la próxima ocurrencia (zona local del SW)
    const now = new Date();
    let next = new Date(now);
    next.setHours(hh, mm, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    // Avanza hasta caer en un día permitido
    while (!days.includes(next.getDay())) next.setDate(next.getDate() + 1);
    const delayInMinutes = Math.max(1, Math.round((next.getTime() - now.getTime()) / 60000));
    try { await chrome.alarms.create(EP_WA_DIGEST_ALARM, { delayInMinutes, periodInMinutes: 24 * 60 }); } catch {}
  } catch (e) { console.warn('[EP] ensureWaDigestAlarm error', e && e.message); }
}

ensureEpNotifAlarm();
ensureWaDigestAlarm();

chrome.alarms.onAlarm.addListener((al) => {
  try {
    if (al && al.name === EPN_ALARM) checkDueTasks('alarm');
    // Reintento de arranque: al abrir Chrome la red/cookies pueden no estar listas y el
    // check de startup falla en silencio — esta alarm (resistente al sleep del SW) repite.
    else if (al && al.name === EPN_ALARM_STARTUP_RETRY) checkDueTasks('startup-retry');
    // Digest diario WhatsApp
    else if (al && al.name === EP_WA_DIGEST_ALARM) sendWaDigest();
  } catch {}
});

// Envía digest diario: construye items desde pendientes (nuevos desde último digest o <24h)
async function sendWaDigest() {
  try {
    const s = await epnReadSettings();
    const waha = s.waha;
    if (!waha || !waha.enabled || !waha.relayEnabled) return;
    const raw = await epnFetchPendingActivities();
    if (!raw) return;
    const pending = epnPending(raw);
    if (!pending.length) return;

    // Último digest guardado
    let last = null;
    try {
      const r = await chrome.storage.local.get(['ep_wa_last_digest_v1']);
      last = r && r.ep_wa_last_digest_v1;
    } catch {}

    let items;
    if (last && Array.isArray(last.ids) && last.ids.length) {
      // Solo items nuevos (idActividad no en último digest)
      const lastIds = new Set(last.ids.map(String));
      items = pending.filter(a => !lastIds.has(String(a.idActividad))).map(epnFormatItem);
    } else {
      // Sin previo: items que vencen en <24h
      const now = Date.now();
      items = pending.filter(a => {
        const due = Date.parse(a.fechaEntrega || a.fechaTermino || '') || 0;
        return due > now && (due - now) <= 24 * 3600 * 1000;
      }).map(epnFormatItem);
    }

    if (!items.length) return;

    const result = await epnWaSend('digest', items);
    const ids = items.map(i => i.titulo); // fallback simple; idealmente usar idActividad
    try {
      await chrome.storage.local.set({ ep_wa_last_digest_v1: { ids: pending.map(a => String(a.idActividad)), ts: Date.now() } });
    } catch {}
    console.log('[EP] wa digest sent:', result.ok ? 'ok' : 'fail', result);
  } catch (e) {
    console.warn('[EP] sendWaDigest error', e && e.message);
  }
}
chrome.runtime.onStartup.addListener(() => {
  try {
    console.log('[EP] notif: Chrome abrió → check de tareas nuevas');
    ensureEpNotifAlarm();
    checkDueTasks('startup').catch(() => {}).finally(() => {
      try { chrome.alarms.create(EPN_ALARM_STARTUP_RETRY, { delayInMinutes: 1 }); } catch {}
    });
  } catch {}
});
chrome.runtime.onInstalled.addListener(() => { try { ensureEpNotifAlarm(); } catch {} });

// Enrutamiento de clics (cuerpo y botón "Abrir tarea"):
// - Con pestaña de Eminus viva → la enfoca y le manda epnOpenTask (la página ejecuta
//   su propio navigateToActivity con localStorage + SPA).
// - Sin pestaña → abre /activity/delivery con parámetros; el content script
//   (document_start) los convierte en el mismo config de navegación.
function epnOpenTaskTarget(courseId, activityId) {
  const actUrl = EP_EMINUS_BASE + '/eminus4/page/course/activity/delivery?epnCourse=' +
    encodeURIComponent(courseId) + '&epnAct=' + encodeURIComponent(activityId);
  try {
    chrome.tabs.query({ url: 'https://eminus.uv.mx/*' }, (tabs) => {
      try {
        if (tabs && tabs.length) {
          const t = tabs[0];
          chrome.tabs.update(t.id, { active: true });
          if (t.windowId != null) { try { chrome.windows.update(t.windowId, { focused: true }); } catch {} }
          try { chrome.tabs.sendMessage(t.id, { action: 'epnOpenTask', courseId: courseId, activityId: activityId }, () => { void chrome.runtime.lastError; }); } catch {}
        } else chrome.tabs.create({ url: actUrl });
      } catch { try { chrome.tabs.create({ url: actUrl }); } catch {} }
    });
  } catch { try { chrome.tabs.create({ url: actUrl }); } catch {} }
}

function epnOpenListTarget() {
  try {
    chrome.tabs.query({ url: 'https://eminus.uv.mx/*' }, (tabs) => {
      try {
        if (tabs && tabs.length) {
          const t = tabs[0];
          chrome.tabs.update(t.id, { active: true });
          if (t.windowId != null) { try { chrome.windows.update(t.windowId, { focused: true }); } catch {} }
        } else chrome.tabs.create({ url: EP_EMINUS_BASE + '/eminus4/page/course/list' });
      } catch { try { chrome.tabs.create({ url: EP_EMINUS_BASE + '/eminus4/page/course/list' }); } catch {} }
    });
  } catch { try { chrome.tabs.create({ url: EP_EMINUS_BASE + '/eminus4/page/course/list' }); } catch {} }
}

try {
  chrome.notifications.onClicked.addListener((nid) => {
    try {
      if (!String(nid || '').startsWith('epn-')) return;
      const m = String(nid).match(/^epn-(?:new|due)-(\d+)-(\d+)/);
      if (m && Number(m[1]) > 0) { epnOpenTaskTarget(m[1], m[2]); return; }
      epnOpenListTarget(); // epn-test-* y formatos legados
    } catch {}
  });
  chrome.notifications.onButtonClicked.addListener((nid, btnIdx) => {
    try {
      if (btnIdx !== 0) return;
      const m = String(nid || '').match(/^epn-(?:new|due)-(\d+)-(\d+)/);
      if (m && Number(m[1]) > 0) epnOpenTaskTarget(m[1], m[2]);
    } catch {}
  });
} catch {}

// Auto re-push sólo si cambian campos relevantes; credenciales nunca implican activar avisos.
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let pushOptions = null;
    if (changes['ep_eminus_token']) pushOptions = {};
    // La campanita por tarea cambia ep_notif_tasks_v1: forma parte del payload de
    // cuenta (reminders), así que también debe subirse al relay.
    if (changes['ep_notif_tasks_v1']) pushOptions = {};
    if (changes['ep_cfg']) {
      const oldValue = changes['ep_cfg'].oldValue || {};
      const newValue = changes['ep_cfg'].newValue || {};
      const oldWaha = oldValue.waha || {};
      const newWaha = newValue.waha || {};
      const changed = key => JSON.stringify(oldWaha[key] ?? null) !== JSON.stringify(newWaha[key] ?? null);
      const fullSync = ['onNew', 'onDue', 'schedule', 'phone'].some(changed);
      const credentialsSync = ['eminususer', 'eminuspass'].some(changed);
      if (fullSync) pushOptions = {};
      else if (credentialsSync && !pushOptions) pushOptions = { credentialsOnly: true };
    }
    if (!pushOptions) return;
    // Debounce simple: evitar storm si cambian varias claves a la vez
    clearTimeout(window._epnAccountPushDebounce);
    window._epnAccountPushDebounce = setTimeout(() => {
      try { epnPushAccount(pushOptions).catch(() => {}); } catch {}
    }, 500);
  });
} catch {}
