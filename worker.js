const _cache = new Map(); // Cache LRU de respuestas reales de Groq (evita gastar cuota + colisión slice(0,200))
const _suggestLimit = new Map(); // ip -> { count, firstTs, lastTs }
const _summLimit = new Map(); // ip -> { count, firstTs, lastTs } para /api/summarize

// Firebase Auth: Google service account JWT (RS256) con Web Crypto
let _fbTokenCache = { token: null, exp: 0 };
async function getFbAccessToken(env) {
  const now = Date.now();
  if (_fbTokenCache.token && now < _fbTokenCache.exp) return _fbTokenCache.token;
  const svc = env.FIREBASE_SERVICE_ACCOUNT;
  if (!svc) return null;
  let sa;
  try { sa = typeof svc === 'string' ? JSON.parse(svc) : svc; } catch { return null; }
  const { project_id, client_email, private_key } = sa;
  if (!project_id || !client_email || !private_key) return null;
  const iat = Math.floor(now / 1000);
  const exp = iat + 3600;
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = { iss: client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat, exp };
  const b64 = (obj) => btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  const unsigned = b64(header) + '.' + b64(claim);
  let pk = private_key.replace(/\\n/g, '\n').replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s/g, '');
  const pkDer = Uint8Array.from(atob(pk), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', pkDer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const jwt = unsigned + '.' + btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
      signal: controller.signal
    });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => ({}));
    if (!data.access_token) return null;
    _fbTokenCache = { token: data.access_token, exp: now + (data.expires_in || 3600) * 1000 - 60000 };
    return data.access_token;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// Firestore REST helpers
function fbBase(env) {
  const svc = env.FIREBASE_SERVICE_ACCOUNT;
  if (!svc) return null;
  let sa;
  try { sa = typeof svc === 'string' ? JSON.parse(svc) : svc; } catch { return null; }
  return `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
}
function toFS(v) {
  if (v === null || v === undefined) return { nullValue: null };
  const t = typeof v;
  if (t === 'string') return { stringValue: v };
  if (t === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (t === 'boolean') return { booleanValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFS) } };
  if (t === 'object') return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, val]) => [k, toFS(val)])) } };
  return { stringValue: String(v) };
}
function fromFS(v) {
  if (!v) return null;
  if (v.nullValue != null) return null;
  if (v.stringValue != null) return v.stringValue;
  if (v.integerValue != null) return parseInt(v.integerValue, 10);
  if (v.doubleValue != null) return parseFloat(v.doubleValue);
  if (v.booleanValue != null) return v.booleanValue;
  if (v.arrayValue) return (v.arrayValue.values || []).map(fromFS);
  if (v.mapValue) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, val]) => [k, fromFS(val)]));
  return null;
}
async function fsGetDoc(env, path) {
  const base = fbBase(env); if (!base) return null;
  const token = await getFbAccessToken(env); if (!token) return null;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${base}/${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    return data?.fields ? fromFS({ mapValue: { fields: data.fields } }) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}
async function fsSetDoc(env, path, obj) {
  const base = fbBase(env); if (!base) return false;
  const token = await getFbAccessToken(env); if (!token) return false;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${base}/${path}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, toFS(v)])) }),
      signal: controller.signal
    });
    return resp.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}
async function fsDelDoc(env, path) {
  const base = fbBase(env); if (!base) return false;
  const token = await getFbAccessToken(env); if (!token) return false;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${base}/${path}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
    return resp.ok || resp.status === 404;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}
async function fsQuery(env, collection, field, op, value) {
  const base = fbBase(env); if (!base) return [];
  const token = await getFbAccessToken(env); if (!token) return [];
  // Firestore REST usa el enum del operador (EQUAL), no el '==' del SDK de JS
  const opEnum = { '==': 'EQUAL', '!=': 'NOT_EQUAL', '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL', '>': 'GREATER_THAN', '>=': 'GREATER_THAN_OR_EQUAL', 'array-contains': 'ARRAY_CONTAINS', 'in': 'IN' }[op] || 'EQUAL';
  const body = { structuredQuery: { from: [{ collectionId: collection }], where: { fieldFilter: { field: { fieldPath: field }, op: opEnum, value: toFS(value) } } } };
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${base}:runQuery`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!resp.ok) return [];
    const lines = await resp.json().catch(() => []);
    return lines.map(l => l.document ? fromFS({ mapValue: { fields: l.document.fields } }) : null).filter(Boolean);
  } catch {
    return [];
  } finally {
    clearTimeout(t);
  }
}
async function fsListDocs(env, collection) {
  const base = fbBase(env); if (!base) return [];
  const token = await getFbAccessToken(env); if (!token) return [];
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${base}/${collection}`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
    if (!resp.ok) return [];
    const data = await resp.json().catch(() => ({ documents: [] }));
    return (data.documents || []).map(d => fromFS({ mapValue: { fields: d.fields } })).filter(Boolean);
  } catch {
    return [];
  } finally {
    clearTimeout(t);
  }
}

// Borra por prefijo de ID dentro de una colección (p. ej. waRemFired/<phone>_...).
// Lista paginada, filtra por nombre de documento y acota el escaneo.
async function fsDeleteByPrefix(env, collection, prefix) {
  const base = fbBase(env); if (!base) return { ok: false, deleted: 0 };
  const token = await getFbAccessToken(env); if (!token) return { ok: false, deleted: 0 };
  let pageToken = '', deleted = 0, scanned = 0;
  do {
    const url = new URL(`${base}/${collection}`);
    url.searchParams.set('pageSize', '300');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const resp = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
    if (!resp.ok) return { ok: false, deleted };
    const data = await resp.json().catch(() => ({}));
    for (const d of data.documents || []) {
      scanned++;
      const id = String(d.name || '').split('/').pop();
      if (id.startsWith(prefix) && await fsDelDoc(env, `${collection}/${id}`)) deleted++;
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken && scanned < 5000);
  return { ok: true, deleted };
}

// Borra documentos antiguos de una colección según un campo timestamp (p. ej. waRate, waRevoked).
async function fsPruneByField(env, collection, field, cutoffMs) {
  const base = fbBase(env); if (!base) return 0;
  const token = await getFbAccessToken(env); if (!token) return 0;
  let pageToken = '', deleted = 0, scanned = 0;
  do {
    const url = new URL(`${base}/${collection}`);
    url.searchParams.set('pageSize', '300');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const resp = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
    if (!resp.ok) return deleted;
    const data = await resp.json().catch(() => ({}));
    for (const d of data.documents || []) {
      scanned++;
      const id = String(d.name || '').split('/').pop();
      const f = d.fields && d.fields[field];
      const ts = f ? Number(Object.values(f)[0]) : 0;
      if (ts && ts < cutoffMs && await fsDelDoc(env, `${collection}/${id}`)) deleted++;
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken && scanned < 3000);
  return deleted;
}

// Borra documentos antiguos de una colección cuyos IDs son timestamps (p. ej. waLog).
async function fsDeleteOlderThan(env, collection, cutoffMs) {
  const base = fbBase(env); if (!base) return 0;
  const token = await getFbAccessToken(env); if (!token) return 0;
  let pageToken = '', deleted = 0, scanned = 0;
  do {
    const url = new URL(`${base}/${collection}`);
    url.searchParams.set('pageSize', '300');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const resp = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
    if (!resp.ok) return deleted;
    const data = await resp.json().catch(() => ({}));
    for (const d of data.documents || []) {
      scanned++;
      const id = String(d.name || '').split('/').pop();
      if (/^\d+$/.test(id) && Number(id) < cutoffMs && await fsDelDoc(env, `${collection}/${id}`)) deleted++;
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken && scanned < 3000);
  return deleted;
}

// FIX SISTÉMICO: hash rápido para cache key (evita colisión prefijo 200)
function hashKey(s){ let h=0; for(let i=0;i<s.length;i++){ h=(h*31 + s.charCodeAt(i))|0; } return String(h) + '_' + s.length + '_' + s.slice(0,30); }
function lruSet(map, key, val, max=400){ if(map.size>=max){ const first=map.keys().next().value; map.delete(first); } map.set(key,val); }
function isThinkingLeak(s){ return /The user wants a one-sentence summary|Based on the provided context|Key elements to include|Here.?s a thinking process|Analyze the Request|system-reminder|Your operational mode|operational mode|read-only|build mode|markdown format|encabezados y listas cuando ayude/i.test(s || ""); }

// WA Relay helpers
function wahaBase(env) {
  const direct = env.WAHA_URL;
  if (direct && direct.trim()) return direct.trim();
  return null;
}
async function wahaBaseAsync(env) {
  const direct = env.WAHA_URL;
  if (direct && direct.trim()) return direct.trim();
  const stored = await fsGetDoc(env, 'waConfig/tunnel');
  return stored?.url || null;
}
// Reconcilia envíos fallidos reportados por la VM: reintenta hasta 3 veces y al
// tercer fallo deja la tarea/recordatorio como enviado para no repetirlo indefinidamente.
// El contador vive en waSeen/<phone>.retry (clave = tarea o firedKey).
async function reconcileFailedSends(env, results) {
  const list = Array.isArray(results) ? results : [];
  const MAX = 3;
  const byPhone = new Map();
  for (const r of list) {
    if (!r || !r.phone) continue;
    const phone = normalizePhoneMX(r.phone) || String(r.phone);
    if (!byPhone.has(phone)) byPhone.set(phone, []);
    byPhone.get(phone).push(r);
  }
  for (const [phone, rs] of byPhone) {
    const doc = (await fsGetDoc(env, `waSeen/${phone}`)) || {};
    const ids = Array.isArray(doc.ids) ? [...doc.ids] : [];
    const retry = (doc.retry && typeof doc.retry === 'object' && !Array.isArray(doc.retry)) ? { ...doc.retry } : {};
    let changed = false;
    for (const r of rs) {
      const seenKeys = Array.isArray(r.seenKeys) ? r.seenKeys.map(String).filter(Boolean) : [];
      const firedKey = r.firedKey ? String(r.firedKey) : '';
      for (const k of seenKeys) {
        if (r.ok) { if (retry[k] !== undefined) { delete retry[k]; changed = true; } continue; }
        const n = Number(retry[k] || 0) + 1;
        retry[k] = n; changed = true;
        // Mientras queden intentos se quita de vistas; al tercero se deja (no más reintentos).
        if (n < MAX) { const i = ids.indexOf(k); if (i >= 0) ids.splice(i, 1); }
        else if (!ids.includes(k)) ids.push(k);
      }
      if (firedKey) {
        if (r.ok) { if (retry[firedKey] !== undefined) { delete retry[firedKey]; changed = true; } continue; }
        retry[firedKey] = Number(retry[firedKey] || 0) + 1; changed = true;
      }
    }
    if (changed) await fsSetDoc(env, `waSeen/${phone}`, { ...doc, ids, retry, updatedAt: Date.now() });
    // Tope del mapa de reintentos: no crece sin límite con el tiempo.
    const retryKeys = Object.keys(retry);
    if (retryKeys.length > 300) {
      for (const k of retryKeys.slice(0, retryKeys.length - 300)) delete retry[k];
      await fsSetDoc(env, `waSeen/${phone}`, { ...doc, ids, retry, updatedAt: Date.now() });
    }
    // El doc de "ya enviado" se borra sólo mientras queden intentos; al tercero
    // se deja una lápida para que el recordatorio no se repita.
    for (const r of rs) {
      if (r.ok || !r.firedKey) continue;
      const n = Number(retry[r.firedKey] || 0);
      if (n < MAX) await fsDelDoc(env, r.firedKey);
      else await fsSetDoc(env, r.firedKey, { attempts: n, failedAt: Date.now(), abandoned: true });
    }
  }
}

function normalizePhoneMX(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return '521' + d;
  if (d.length === 12 && d.startsWith('52')) return '521' + d.slice(2);
  if (d.length === 13 && d.startsWith('521')) return d;
  return null;
}
// Sólo se guardan en waRaw/<phone> las actividades pendientes (no entregadas).
// Eminus puede devolver todo el historial del curso; guardar entregadas sólo
// infla Firestore y no sirve para avisos.
function isPendingActivity(a) {
  const estado = String((a && (a.estadoEntrega || a.status)) || '').trim().toLowerCase();
  return !estado || estado === 'pendiente';
}
// Topes anti-abuso de la cuenta: documento acotado y ciclo barato.
const MAX_REMINDERS = 100;
function capReminders(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, MAX_REMINDERS)
    .map(r => ({
      idActividad: String(r?.idActividad ?? '').slice(0, 40),
      thresholdHours: Number(r?.thresholdHours) || 24,
      mode: String(r?.mode || 'due').slice(0, 12),
    }))
    .filter(r => r.idActividad);
}
function sanitizeSchedule(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s.time || '')) ? String(s.time) : '08:00';
  const daysRaw = String(s.days || '1,2,3,4,5').replace(/[^0-6,]/g, '').replace(/,+/g, ',').replace(/^,|,$/g, '').slice(0, 20);
  const days = /\d/.test(daysRaw) ? daysRaw : '1,2,3,4,5';
  return { mode: String(s.mode || 'event').slice(0, 12), time, days };
}
async function hmacSHA256Hex(secret, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}
// OTP de un solo uso: 6 dígitos criptográficos, guardado como HMAC (nunca en claro)
// con expiración de 10 min. Reenviar genera uno nuevo e invalida el anterior.
function randomOTP() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 1000000).padStart(6, '0');
}
function otpHash(secret, phone, code) {
  return hmacSHA256Hex(secret, 'otp:' + phone + ':' + String(code || '').replace(/\D/g, '').padStart(6, '0'));
}
const OTP_TTL_MS = 600000;
const OTP_MAX_TRIES = 5;
// Cifrado en reposo de la contraseña de Eminus (AES-GCM; clave derivada del secreto del relay).
async function credKey(secret) {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ep-cred:' + secret));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function encryptCred(secret, plain) {
  if (!plain) return '';
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await credKey(secret);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(String(plain)));
  const bytes = new Uint8Array(iv.length + ct.byteLength);
  bytes.set(iv); bytes.set(new Uint8Array(ct), iv.length);
  return 'v1:' + btoa(String.fromCharCode(...bytes));
}
async function decryptCred(secret, enc) {
  const s = String(enc || '');
  if (!s.startsWith('v1:')) return '';
  try {
    const bytes = Uint8Array.from(atob(s.slice(3)), c => c.charCodeAt(0));
    const key = await credKey(secret);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
    return new TextDecoder().decode(pt);
  } catch { return ''; }
}
function base64url(data) {
  return btoa(JSON.stringify(data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
async function makeToken(secret, phone) {
  const payload = { phone, iat: Date.now(), exp: Date.now() + 30 * 24 * 60 * 60 * 1000 };
  const p = base64url(payload);
  const sig = await hmacSHA256Hex(secret, p);
  return p + '.' + sig;
}
// Autoriza peticiones de usuario: token válido, no revocado y (si se indica)
// el mismo teléfono. Devuelve { phone } o { resp } con el error listo.
async function authUserRequest(env, req, cors, phone) {
  const jsonHeaders = { ...cors, "Content-Type": "application/json" };
  const secret = env.WAHA_RELAY_SECRET;
  if (!secret) return { resp: new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: jsonHeaders }) };
  let token = req.headers.get('X-EP-Token') || '';
  if (!token) {
    try { token = String((await req.clone().json()).token || ''); } catch {}
  }
  const payload = token ? await verifyToken(secret, token) : null;
  if (!payload || !payload.phone) return { resp: new Response(JSON.stringify({ ok: false, error: 'token inválido', relink: true }), { status: 401, headers: jsonHeaders }) };
  // Revocación tras "Eliminar mis datos": los tokens emitidos antes dejan de valer.
  if (env.FIREBASE_SERVICE_ACCOUNT) {
    const revoked = await fsGetDoc(env, `waRevoked/${payload.phone}`);
    if (revoked && Number(revoked.at || 0) > Number(payload.iat || 0)) {
      return { resp: new Response(JSON.stringify({ ok: false, error: 'sesión revocada, verifica tu número de nuevo', relink: true }), { status: 401, headers: jsonHeaders }) };
    }
  }
  if (phone && phone !== payload.phone) return { resp: new Response(JSON.stringify({ ok: false, error: 'no autorizado para este número' }), { status: 403, headers: jsonHeaders }) };
  return { phone: payload.phone };
}
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ua = new Uint8Array(a.length);
  const ub = new Uint8Array(b.length);
  for (let i = 0; i < a.length; i++) ua[i] = a.charCodeAt(i);
  for (let i = 0; i < b.length; i++) ub[i] = b.charCodeAt(i);
  let diff = ua.length ^ ub.length;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}
async function verifyToken(secret, token) {
  const [p, sig] = (token || '').split('.');
  if (!p || !sig) return null;
  const expected = await hmacSHA256Hex(secret, p);
  if (!safeEqual(sig, expected)) return null;
  let payload;
  try { payload = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; }
  if (payload.exp < Date.now()) return null;
  return payload;
}
// Plantilla fija de mensajes (misma que usa /api/wa/send).
// Diseño definido por el operador: encabezado con emoji, ficha por bloques y pie.
const WA_DIVIDER_TOP = '▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔';
const WA_DIVIDER_BOTTOM = '▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁';
const WA_FOOTER = '_Mensaje automático · Eminus Plus_';

// "hoy 23:59" | "mañana 23:59" | "lun 8 dic, 23:59" | "vencida (08/12/2026, 23:59)"
function waVenceParts(vence) {
  const v = String(vence || '').trim();
  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
  let m = v.match(/^(hoy|mañana)\s+(\d{1,2}:\d{2})$/i);
  if (m) return { fecha: m[1].toUpperCase(), hora: m[2] };
  m = v.match(/^vencida\s*\(([^)]*)\)$/i);
  if (m) return { fecha: 'VENCIDA', hora: (m[1].match(/(\d{1,2}:\d{2})/) || [])[1] || '' };
  m = v.match(/^([^,]+),\s*(\d{1,2}:\d{2})$/);
  if (m) return { fecha: cap(m[1].trim()), hora: m[2] };
  return { fecha: v || 'Sin fecha', hora: '' };
}

function buildWaText(kind, items) {
  const clean = (s) => String(s == null ? '' : s).replace(/\n/g, ' ').trim().slice(0, 120);
  const tituloOf = (it) => clean(it.titulo) || 'Actividad';
  const cursoOf = (it) => clean(it.curso) || 'General';
  const list = Array.isArray(items) ? items : [];

  if (kind === 'digest') {
    let msg = `🗂️ *Eminus Plus · Resumen*\n_${list.length} pendientes_\n${WA_DIVIDER_TOP}\n\n`;
    list.forEach((it, i) => {
      const v = waVenceParts(clean(it.vence));
      msg += `> 📌 *${i + 1}. ${tituloOf(it)}*\n> 💻 _${cursoOf(it)}_\n> 📅 *${v.fecha}${v.hora ? ` · ${v.hora} h` : ''}*\n\n`;
    });
    msg += `${WA_DIVIDER_BOTTOM}\n${WA_FOOTER}`;
    return msg;
  }

  const isDue = kind === 'due';
  const head = isDue
    ? `⏰ *¡NO TE OLVIDES!* ⏰\n_Eminus Plus te recuerda_`
    : `🆕 *¡NUEVA TAREA!* 🆕\n_Eminus Plus tiene algo para ti_`;
  const blocks = list.map((it) => {
    const v = waVenceParts(clean(it.vence));
    const when = v.hora ? `*${v.fecha}* · \`${v.hora} h\`` : `*${v.fecha}*`;
    return [
      '> 📌 *ACTIVIDAD*',
      `> *${tituloOf(it)}*`,
      '',
      '> 💻 *MATERIA*',
      `> _${cursoOf(it)}_`,
      '',
      isDue ? '> 🔥 *VENCE*' : '> 📅 *FECHA DE ENTREGA*',
      `> ${when}`,
    ].join('\n');
  });
  const tail = isDue ? '⚡ _Entrégalo a tiempo y evita sorpresas_' : '🚀 _Organízate desde hoy y entrega sin estrés_';
  return `${head}\n${WA_DIVIDER_TOP}\n\n${blocks.join('\n\n')}\n\n${WA_DIVIDER_BOTTOM}\n${tail}\n\n${WA_FOOTER}`;
}
function formatVence(fechaTermino, tz = 'America/Mexico_City') {
  if (!fechaTermino) return 'sin fecha';
  const due = new Date(fechaTermino);
  if (isNaN(due.getTime())) return fechaTermino;
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('es-MX', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  const dueStr = fmt.format(due);
  const diffDays = Math.floor((due.setHours(0,0,0,0) - now.setHours(0,0,0,0)) / 86400000);
  const timeStr = due.toLocaleTimeString('es-MX', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false });
  if (diffDays < 0) return `vencida (${dueStr})`;
  if (diffDays === 0) return `hoy ${timeStr}`;
  if (diffDays === 1) return `mañana ${timeStr}`;
  const dayNames = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
  const dayName = dayNames[due.getDay()];
  return `${dayName} ${due.getDate()} ${due.toLocaleString('es-MX', { month: 'short', timeZone: tz })}, ${timeStr}`;
}
function reminderId(phone, time, text) {
  let h = 0;
  const s = phone + '|' + time + '|' + text;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).slice(0, 8);
}

// Groq: único proveedor de IA. Requiere secret GROQ_API_KEY.
async function callGroq(env, prompt, isQA) {
  if (!env.GROQ_API_KEY) return { err: "no-groq-key" };
  const sys = "Eres tutor académico de Eminus Plus. Respondes SIEMPRE en español, claro y directo, con formato markdown breve (encabezados y listas cuando ayude). Nunca muestres procesos internos ni texto en inglés.";
  const models = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
  const errs = [];
  const t0 = Date.now();
  const BUDGET_MS = 22000;
  for (const m of models) {
    if (Date.now() - t0 > BUDGET_MS) { errs.push(`groq budget ${m} (skip)`); continue; }
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort("timeout"), 20000);
    try {
      const r = await fetch(`https://api.groq.com/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${env.GROQ_API_KEY}` },
        body: JSON.stringify({ model: m, messages: [{ role: "system", content: sys }, { role: "user", content: prompt }], max_tokens: isQA ? 2048 : 800, temperature: 0.4, stream: false }),
        signal: controller.signal,
      });
      clearTimeout(t);
      if (!r.ok) {
        const body = await r.text().catch(() => "");
        let detail = "";
        try { detail = `: ${JSON.parse(body).error?.message || ""}`.slice(0, 160); } catch { detail = body ? `: ${body.slice(0, 160)}` : ""; }
        errs.push(`groq HTTP ${r.status} ${m}${detail}`);
        continue;
      }
      const j = await r.json().catch(() => ({}));
      if (j.error) { errs.push(`groq ERR ${m}: ${String(j.error.message || j.error).slice(0, 160)}`); continue; }
      let text = j.choices?.[0]?.message?.content?.trim() || "";
      if (!text) { errs.push(`groq empty ${m}`); continue; }
      text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").replace(/<system-reminder[\s\S]*$/gi, "").trim();
      if (!text) { errs.push(`groq reminder-only ${m}`); continue; }
      if (isThinkingLeak(text)) { errs.push(`groq thinking-leak ${m}`); continue; }
      return { text, model: m };
    } catch (e) { clearTimeout(t); const errMsg = e.name === "AbortError" ? "timeout" : (e.message || e); errs.push(`groq ${m}: ${errMsg}`); console.error('[GROQ-MODEL-ERR]', m, errMsg); }
  }
  console.error('[GROQ-ALL-FAILED]', errs.join(' | '));
  return { err: errs.join(" | ") || "groq-failed" };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const allowed = !origin || origin.includes('eminus.uv.mx') || origin.includes('uv.mx') || origin.startsWith('chrome-extension://') || origin.includes('workers.dev') || origin.includes('localhost');
    const cors = {
      "Access-Control-Allow-Origin": allowed ? (origin || "*") : "https://eminus.uv.mx",
      "Access-Control-Allow-Methods": "POST, OPTIONS, GET",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Credentials": "true",
      "Vary": "Origin"
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const EXT_IDS = new Set([
      'chrome-extension://hhmkanfafjomoffacpahenjnehfcnhaj',
      'chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf'
    ]);
    const GRACE_UNTIL = Date.parse('2026-10-23T00:00:00Z');
    if (url.pathname.startsWith("/api/")) {
      const legacyOk = !origin || origin.includes('uv.mx') || origin.startsWith('chrome-extension://') || origin.includes('workers.dev') || origin.includes('localhost');
      if (!EXT_IDS.has(origin)) {
        if (Date.now() < GRACE_UNTIL && legacyOk) {
          cors["X-EP-Grace"] = 'id-required-after-2026-10-23';
        } else {
          return new Response(JSON.stringify({ error: 'FORBIDDEN_ORIGIN' }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
        }
      }
    }
    // Salud + Diagnóstico completo
    if (req.method === "GET" && url.pathname === "/") {
      const diag = {
        ok: true,
        service: "eminus-uvplus-ai",
        version: "3.13.4",
        timestamp: new Date().toISOString(),
        env: {
          GROQ_API_KEY: env.GROQ_API_KEY ? `SET (${env.GROQ_API_KEY.slice(0,8)}...)` : "MISSING ❌",
          EP_URL_KEY: env.EP_URL_KEY ? `SET (v${env.EP_URL_KEY_VER || "1"})` : "MISSING ❌",
          DISCORD_WEBHOOK: (env.DISCORD_WEBHOOK_URL || env.DISCORD_SUGGEST_WEBHOOK) ? "SET" : "MISSING ❌"
        },
        groq: {
          models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"],
          modelsNote: "llama/mixtral retirados o Enterprise en Groq 2026; los actuales son gpt-oss + qwen",
          cacheEntries: _cache.size,
          suggestLimitIPs: _suggestLimit.size,
          summLimitIPs: _summLimit.size
        },
        cors: {
          allowedOrigins: ["eminus.uv.mx", "uv.mx", "chrome-extension://*", "workers.dev", "localhost"],
          extIdLock: "chrome-extension://hhmkanfafjomoffacpahenjnehfcnhaj",
          graceUntil: "2026-10-23T00:00:00Z (expired: " + (Date.now() > Date.parse('2026-10-23T00:00:00Z') ? "YES" : "NO") + ")"
        },
        endpoints: {
          "/api/summarize": "POST - Resumen 1 frase / Q&A via Groq",
          "/api/description": "POST - Alias summarize",
          "/api/suggest": "POST - Buzón sugerencias → Discord (rate-limit 5/h/IP)",
          "/api/miuv/*": "GET/POST - Proxy a dsiapes.uv.mx (anti-CORS, session check)",
          "/api/unlock": "GET - Entrega EP_URL_KEY solo a extension oficial",
          "/api/wa/reminder": "POST - Crear recordatorio puro (phone, time, days, text)",
          "/api/wa/reminder-del": "POST - Eliminar recordatorio",
          "/api/wa/reminders": "GET - Listar recordatorios (X-EP-Token)"
        },
        rateLimits: {
          suggest: "5/hora por IP, 60s entre envíos, honeypot, timestamp ±2min",
          summarize: "30/min por IP, cache LRU 400 entradas"
        },
        deploy: {
          runtime: "Vercel Edge (api/ep.js → worker.js)",
          budget: "22s total cascade, 20s/model timeout",
          thinkingBudget: 0
        }
      };
      return new Response(JSON.stringify(diag, null, 2), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
    }
    // FIX SISTÉMICO: Proxy MiUV — evita CORS redirect a www.uv.mx
    if (url.pathname.startsWith("/api/miuv/")) {
      const path = url.pathname.slice("/api/miuv/".length);
      const search = url.search;
      const targetUrl = `https://dsiapes.uv.mx/MiUVestudiantes/portales/estudiantes/${path}${search}`;
      const cookie = req.headers.get('Cookie') || '';
      const referer = req.headers.get('Referer') || 'https://eminus.uv.mx/eminus4/page/course/list';
      const userAgent = req.headers.get('User-Agent') || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 15000);
      try {
        const resp = await fetch(targetUrl, {
          method: req.method,
          headers: { 'Cookie': cookie, 'Referer': referer, 'User-Agent': userAgent, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'es-419,es-US;q=0.9,es;q=0.8' },
          credentials: 'include', redirect: 'follow', signal: controller.signal
        });
        clearTimeout(t);
        const html = await resp.text();
        const finalUrl = resp.url;
        if (finalUrl.includes('www.uv.mx') || finalUrl.toLowerCase().includes('login')) {
          return new Response(JSON.stringify({ error: 'SESSION_EXPIRED', redirectUrl: finalUrl }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!resp.ok) {
          return new Response(JSON.stringify({ error: 'UPSTREAM_HTTP', upstream: resp.status }), { status: 502, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!html || html.length < 500) {
          return new Response(JSON.stringify({ error: 'UPSTREAM_EMPTY' }), { status: 502, headers: { ...cors, "Content-Type": "application/json" } });
        }
        return new Response(html, { headers: { ...cors, "Content-Type": "text/html; charset=utf-8" } });
      } catch (e) {
        clearTimeout(t);
        return new Response(JSON.stringify({ error: e.message || String(e) }), { status: 502, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // Desbloqueo de rutas: entrega la clave solo a instalaciones validas
    if (url.pathname === "/api/unlock") {
      if (req.method !== "GET") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { ...cors, "Content-Type": "application/json" } });
      if (!env.EP_URL_KEY) return new Response(JSON.stringify({ error: "unlock no configurado" }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ key: env.EP_URL_KEY, ver: env.EP_URL_KEY_VER || "1" }), { headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    // WA Relay — Healthcheck
    if (url.pathname === "/api/wa/status" && req.method === "GET") {
      return new Response(JSON.stringify({ ok: true, service: 'eminus-wa-relay' }), { headers: { ...cors, "Content-Type": "application/json" } });
    }
    // WA Relay — Delete all stored data for the authenticated phone.
    // Borra número, credenciales, sesión, datos de Eminus y recordatorios del usuario.
    if (url.pathname === "/api/wa/delete-data" && req.method === "POST") {
      try {
        const auth = await authUserRequest(env, req, cors);
        if (auth.resp) return auth.resp;
        if (!env.FIREBASE_SERVICE_ACCOUNT) return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const phone = auth.phone;
        let docs = 0;
        for (const p of [`waAccts/${phone}`, `waSessions/${phone}`, `waRaw/${phone}`, `waSeen/${phone}`, `waOtp/${phone}`]) {
          if (await fsDelDoc(env, p)) docs++;
        }
        let rems = 0;
        const remDocs = await fsQuery(env, 'waRems', 'phone', '==', phone);
        for (const r of remDocs) {
          if (r?.id && await fsDelDoc(env, `waRems/${phone}_${r.id}`)) rems++;
        }
        const fired = await fsDeleteByPrefix(env, 'waRemFired', phone + '_');
        // Revoca los tokens emitidos hasta ahora (el doc se conserva a propósito).
        await fsSetDoc(env, `waRevoked/${phone}`, { at: Date.now() });
        return new Response(JSON.stringify({ ok: true, deleted: { docs, rems, fired: fired.deleted } }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Activities: la extensión reporta las actividades que ya mostró
    // en Eminus. Se guardan las pendientes en waRaw/<phone> y se marcan en
    // waSeen/<phone> para que el ciclo no las vuelva a avisar por WhatsApp.
    if (url.pathname === "/api/wa/activities" && req.method === "POST") {
      try {
        const auth = await authUserRequest(env, req, cors);
        if (auth.resp) return auth.resp;
        if (!env.FIREBASE_SERVICE_ACCOUNT) return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const body = await req.json().catch(() => ({}));
        const list = (Array.isArray(body.activities) ? body.activities : [])
          .map(a => ({
            idActividad: String(a?.idActividad ?? a?.id ?? '').slice(0, 40),
            titulo: String(a?.titulo ?? a?.nombre ?? '').slice(0, 200),
            curso: String(a?.curso ?? '').slice(0, 120),
            fechaTermino: String(a?.fechaTermino ?? a?.fechaEntrega ?? a?.dueDate ?? '').slice(0, 40),
            estadoEntrega: String(a?.estadoEntrega ?? a?.status ?? '').slice(0, 40),
          }))
          .filter(a => a.idActividad && a.fechaTermino && isPendingActivity(a))
          .slice(0, 500);
        if (!list.length) return new Response(JSON.stringify({ ok: false, error: 'activities requeridas' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const phone = auth.phone;
        // Contador durable de escrituras (anti-abuso de costo/latencia).
        const actRl = (await fsGetDoc(env, `waRate/${phone}`)) || {};
        const nowAct = Date.now();
        let actStart = Number(actRl.actStart || 0), actCount = Number(actRl.actCount || 0);
        if (nowAct - actStart >= 3600000) { actStart = nowAct; actCount = 0; }
        if (actCount >= 60) return new Response(JSON.stringify({ ok: false, error: 'demasiadas sincronizaciones, espera un rato' }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        await fsSetDoc(env, `waRate/${phone}`, { ...actRl, actStart, actCount: actCount + 1, updatedAt: nowAct });
        const keyOf = a => `${a.idActividad}:${a.fechaTermino}`;
        // Merge con lo ya descargado por la VM (no se pierden otros cursos).
        const rawDoc = (await fsGetDoc(env, `waRaw/${phone}`)) || {};
        const map = new Map((Array.isArray(rawDoc.activities) ? rawDoc.activities : []).map(a => [keyOf(a), a]));
        for (const a of list) map.set(keyOf(a), a);
        const activities = [...map.values()].slice(-800);
        const okRaw = await fsSetDoc(env, `waRaw/${phone}`, { courses: rawDoc.courses || [], activities, updatedAt: Date.now(), source: 'extension' });
        const seenDoc = (await fsGetDoc(env, `waSeen/${phone}`)) || {};
        const set = new Set(Array.isArray(seenDoc.ids) ? seenDoc.ids : []);
        const before = set.size;
        for (const a of list) set.add(keyOf(a));
        const ids = [...set].slice(-2000);
        const okSeen = await fsSetDoc(env, `waSeen/${phone}`, { ids, updatedAt: Date.now() });
        if (!okRaw || !okSeen) return new Response(JSON.stringify({ ok: false, error: 'no se pudo guardar' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        return new Response(JSON.stringify({ ok: true, stored: activities.length, seenAdded: set.size - before, seenTotal: ids.length }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Account: guarda cuenta con schedule, reminders y dos interruptores onNew/onDue
    if (url.pathname === "/api/wa/account" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        // Sólo el dueño del número (token del relay) puede modificar su cuenta.
        const auth = await authUserRequest(env, req, cors, phone);
        if (auth.resp) return auth.resp;
        // FEATURE MT — multi-tenant por número: credenciales de Eminus por usuario
        // (eminususer + eminuspass). Eminus token legacy (JWT) sigue aceptado como
        // fallback, pero no se exige. NUNCA se devuelven contraseñas.
        const eminusToken = String(body.eminusToken || '').trim();
        const eminususer = String(body.eminususer || body.eminusUser || '').trim();
        const eminuspass = String(body.eminuspass || body.eminusPass || '').trim();
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const existing = (await fsGetDoc(env, `waAccts/${phone}`)) || {};
        // Credenciales nuevas O ya guardadas. Una cuenta EXISTENTE puede
        // re-POSTear sólo toggles/recordatorios (onDue/onNew, campana) sin
        // reenviar user/password; merge conserva lo guardado. 
        const existingPass = String(existing.eminuspass || existing.eminusPass || '').trim()
          || (existing.eminuspassEnc ? await decryptCred(env.WAHA_RELAY_SECRET, existing.eminuspassEnc) : '');
        const hasCreds =
          (eminususer && (eminuspass || existingPass)) ||
          (eminusToken) ||
          (String(existing.eminususer || existing.eminusUser || '').trim() && existingPass) ||
          (String(existing.eminusToken || '').trim());
        if (!hasCreds) return new Response(JSON.stringify({ ok: false, error: 'eminususer/eminuspass o eminusToken requerido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        // MERGE: no perder campos previos (recordatorios, campanas, toggles,
        // credenciales, programación) cuando la extensión re-pushea la cuenta.
        // Con topes anti-abuso: documento acotado y ciclo barato.
        const schedule = sanitizeSchedule(body.schedule ?? existing.schedule ?? {});
        const reminders = capReminders(Array.isArray(body.reminders) ? body.reminders : existing.reminders);
        const onNew = body.onNew === undefined ? Boolean(existing.onNew) : Boolean(body.onNew);
        const onDue = body.onDue === undefined ? Boolean(existing.onDue) : Boolean(body.onDue);
        const account = {
          phone,
          eminusToken: (eminusToken || String(existing.eminusToken || '').trim()).slice(0, 4000),
          eminususer: (eminususer || String(existing.eminususer || existing.eminusUser || '').trim()).slice(0, 120),
          // La contraseña nunca se guarda en claro (AES-GCM en reposo).
          eminuspassEnc: await encryptCred(env.WAHA_RELAY_SECRET, (eminuspass || existingPass).slice(0, 200)),
          schedule,
          reminders,
          onNew,
          onDue,
          updatedAt: Date.now(),
        };
        const ok = await fsSetDoc(env, `waAccts/${phone}`, account);
        if (!ok) return new Response(JSON.stringify({ ok: false, error: 'no se pudo guardar la cuenta' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Unregister: elimina cuenta
    if (url.pathname === "/api/wa/unregister" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        // Sólo el dueño del número puede borrar su cuenta.
        const auth = await authUserRequest(env, req, cors, phone);
        if (auth.resp) return auth.resp;
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        await fsDelDoc(env, `waAccts/${phone}`);
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Reminder Create
    if (url.pathname === "/api/wa/reminder" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        // El token identifica al dueño; el teléfono del cuerpo debe coincidir.
        const auth = await authUserRequest(env, req, cors, phone);
        if (auth.resp) return auth.resp;
        const ownerPhone = auth.phone;
        const timeRaw = String(body.time || '').trim();
        const tm = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(timeRaw);
        if (!tm) return new Response(JSON.stringify({ ok: false, error: 'hora inválida (HH:MM 00:00-23:59)' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const time = String(tm[1]).padStart(2, '0') + ':' + String(tm[2]).padStart(2, '0');
        const daysRaw = String(body.days || '').trim();
        const dayVals = daysRaw.split(',').map(s => s.trim()).filter(Boolean).map(Number);
        if (!dayVals.length || dayVals.some(d => !Number.isInteger(d) || d < 0 || d > 6)) return new Response(JSON.stringify({ ok: false, error: 'días inválidos (0-6 separados por comas)' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const days = [...new Set(dayVals)].sort((a, b) => a - b).join(',');
        const text = String(body.text || '').trim();
        if (!text) return new Response(JSON.stringify({ ok: false, error: 'text requerido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const titulo = body.titulo ? String(body.titulo).trim() : '';
        const curso = body.curso ? String(body.curso).trim() : '';
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const id = reminderId(ownerPhone, time, text);
        const rem = { id, phone: ownerPhone, time, days, text, titulo, curso, createdAt: Date.now() };
        const ok = await fsSetDoc(env, `waRems/${ownerPhone}_${id}`, rem);
        if (!ok) return new Response(JSON.stringify({ ok: false, error: 'no se pudo guardar el recordatorio' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        return new Response(JSON.stringify({ ok: true, id }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Reminder Delete
    if (url.pathname === "/api/wa/reminder-del" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const auth = await authUserRequest(env, req, cors, phone);
        if (auth.resp) return auth.resp;
        const ownerPhone = auth.phone;
        const id = String(body.id || '').trim();
        if (!id) return new Response(JSON.stringify({ ok: false, error: 'id requerido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const ok = await fsDelDoc(env, `waRems/${ownerPhone}_${id}`);
        if (!ok) return new Response(JSON.stringify({ ok: false, error: 'no se pudo borrar' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — List Reminders
    if (url.pathname === "/api/wa/reminders" && req.method === "GET") {
      try {
        const auth = await authUserRequest(env, req, cors);
        if (auth.resp) return auth.resp;
        const phone = auth.phone;
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const reminders = await fsQuery(env, 'waRems', 'phone', '==', phone);
        return new Response(JSON.stringify({ ok: true, reminders }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Cycle
    if (url.pathname === "/api/wa/cycle" && req.method === "POST") {
      try {
        const vmKey = req.headers.get('X-VM-Key') || '';
        const VM_KEYS = [env.WM_VM_SECRET, env.EP_VM_SECRET].filter(Boolean);
        if (!VM_KEYS.length) {
          return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!VM_KEYS.some(k => safeEqual(vmKey, k))) {
          return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const accounts = await fsListDocs(env, 'waAccts');
        const queue = [];
        let acctReminderCount = 0;
        let acctReminderDetail = [];
        let lastRawDoc = null;
        let lastActivitiesCount = 0;
        const now = Date.now();
        const mexicoTZ = 'America/Mexico_City';
        for (const acct of accounts) {
          const { phone, schedule, reminders, onNew = false, onDue = false } = acct;
          const rawDoc = await fsGetDoc(env, `waRaw/${phone}`);
          lastRawDoc = rawDoc;
          lastActivitiesCount = (rawDoc?.activities || []).length;
          const courses = rawDoc?.courses || [];
          const allActivities = (rawDoc?.activities || []).map(a => ({
            ...a,
            curso: (courses.find(c => String(c.idCurso) === String(a.idCurso)) || {}).nombre || 'Sin nombre'
          }));
          const seenDoc = await fsGetDoc(env, `waSeen/${phone}`);
          // Línea base: si nunca se ha guardado nada (cuenta nueva o datos borrados),
          // este primer ciclo sólo siembra lo ya existente y no avisa todo el historial.
          const seenInitialized = !!(seenDoc && Array.isArray(seenDoc.ids) && seenDoc.ids.length);
          const seenSet = new Set(seenDoc?.ids || []);
          const newActivities = [];
          for (const act of allActivities) {
            const estadoEntrega = act.estadoEntrega || act.status || '';
            const fechaTermino = act.fechaTermino || act.fechaEntrega || act.dueDate || '';
            if (!fechaTermino) continue;
            const dueMs = Date.parse(fechaTermino);
            if (isNaN(dueMs) || dueMs <= now) continue;
            if (estadoEntrega && estadoEntrega !== 'Pendiente' && estadoEntrega !== 'pendiente') continue;
            const key = `${act.idActividad || act.id}:${fechaTermino}`;
            if (!seenSet.has(key)) {
              newActivities.push({ ...act, key, dueMs });
              seenSet.add(key);
            }
          }
          if (!seenInitialized) newActivities.length = 0;
          if (newActivities.length || !seenInitialized) {
            const okSeen = await fsSetDoc(env, `waSeen/${phone}`, { ids: [...seenSet], updatedAt: Date.now() });
            if (!okSeen) console.warn('[cycle] waSeen write failed for', phone);
          }
          if (onDue) {
            for (const rem of reminders) {
              const { idActividad, thresholdHours = 24, mode = 'due' } = rem;
              if (mode === 'due') {
                for (const act of allActivities) {
                  if (act.idActividad !== idActividad && act.id !== idActividad) continue;
                  const fechaTermino = act.fechaTermino || act.fechaEntrega || act.dueDate || '';
                  if (!fechaTermino) continue;
                  // Si ya la entregaste, no tiene sentido recordártela.
                  const estadoEntrega = act.estadoEntrega || act.status || '';
                  if (estadoEntrega && estadoEntrega !== 'Pendiente' && estadoEntrega !== 'pendiente') continue;
                  const dueMs = Date.parse(fechaTermino);
                  if (isNaN(dueMs) || dueMs <= now) continue;
                  const diffHours = (dueMs - now) / 3600000;
                  if (diffHours <= thresholdHours && diffHours > 0) {
                    const firedKey = `waRemFired/${phone}_${idActividad}_${thresholdHours}_${new Date(dueMs).toISOString().slice(0, 10)}`;
                    const alreadyFired = await fsGetDoc(env, firedKey);
                    if (!alreadyFired) {
                      await fsSetDoc(env, firedKey, { firedAt: now });
                      const vence = formatVence(fechaTermino, mexicoTZ);
                      queue.push({ phone, kind: 'due', text: buildWaText('due', [{ titulo: act.titulo || act.nombre || 'Actividad', curso: act.curso, vence }]), items: [{ titulo: act.titulo || act.nombre || 'Actividad', curso: act.curso, vence }], firedKey });
                    }
                  }
                }
              } else if (mode === 'daily') {
                const nowMX = new Date(now);
                const mxTime = nowMX.toLocaleTimeString('es-MX', { timeZone: mexicoTZ, hour12: false, hour: '2-digit', minute: '2-digit' });
                const [hh, mm] = mxTime.split(':').map(Number);
                const currentMinutes = hh * 60 + mm;
                const scheduleTime = schedule.time || '09:00';
                const [sh, sm] = scheduleTime.split(':').map(Number);
                const scheduleMinutes = sh * 60 + sm;
                const windowStart = scheduleMinutes - 30;
                const windowEnd = scheduleMinutes + 30;
                if (currentMinutes >= windowStart && currentMinutes <= windowEnd) {
                  const todayKey = `waRemFired/${phone}_daily_${nowMX.toISOString().slice(0,10).replace(/-/g, '')}`;
                  const alreadyFired = await fsGetDoc(env, todayKey);
                  if (!alreadyFired) {
                    const pending = allActivities.filter(a => {
                      const estadoEntrega = a.estadoEntrega || a.status || '';
                      return (!estadoEntrega || estadoEntrega === 'Pendiente' || estadoEntrega === 'pendiente');
                    });
                    if (pending.length) {
                      await fsSetDoc(env, todayKey, { firedAt: now });
                      const items = pending.map(a => ({ titulo: a.titulo || a.nombre || 'Actividad', curso: a.curso, vence: formatVence(a.fechaTermino || a.fechaEntrega || a.dueDate || '', mexicoTZ) }));
                      queue.push({ phone, kind: 'digest', text: buildWaText('digest', items), items, firedKey: todayKey });
                    }
                  }
                }
              }
            }
          }
          const remDocs = await fsQuery(env, 'waRems', 'phone', '==', phone);
          acctReminderCount = remDocs.length;
          acctReminderDetail = remDocs.map(r => ({ ph: r.phone, time: r.time, days: r.days, id: r.id }));
          for (const rem of remDocs) {
            const { time, days, text, titulo, curso } = rem;
            const nowMX = new Date(now);
            const todayIdx = nowMX.getDay();
            const allowedDays = String(days).split(',').map(d => parseInt(d.trim(), 10)).filter(d => d >= 0 && d <= 6);
            if (!allowedDays.includes(todayIdx)) continue;
            const mxTime = nowMX.toLocaleTimeString('es-MX', { timeZone: mexicoTZ, hour12: false, hour: '2-digit', minute: '2-digit' });
            if (mxTime !== time) continue;
            const firedKey = `waRemFired/${phone}_${rem.id}_${nowMX.toISOString().slice(0,10).replace(/-/g, '')}`;
            const alreadyFired = await fsGetDoc(env, firedKey);
            if (alreadyFired) continue;
            await fsSetDoc(env, firedKey, { firedAt: now });
            queue.push({ phone, kind: 'due', text: buildWaText('due', [{ titulo: titulo || text, curso: curso || 'Recordatorio', vence: time ? 'hoy ' + time : 'recordatorio' }]), items: [{ titulo: titulo || text, curso: curso || 'Recordatorio', vence: time ? 'hoy ' + time : 'recordatorio' }], firedKey });
          }
          if (onNew && newActivities.length) {
            const items = newActivities.map(a => ({ titulo: a.titulo || a.nombre || 'Actividad', curso: a.curso, vence: formatVence(a.fechaTermino || a.fechaEntrega || a.dueDate || '', mexicoTZ) }));
            queue.push({ phone, kind: 'event', text: buildWaText('event', items), items, seenKeys: newActivities.map(a => a.key) });
          }
        }
        return new Response(JSON.stringify({ ok: true, queue, debug: { nowMX: new Date(now).toLocaleTimeString('es-MX', { timeZone: mexicoTZ, hour12: false, hour: '2-digit', minute: '2-digit' }), nowDay: new Date(now).getDay(), accounts: accounts.length, remindersFound: acctReminderCount, dataUpdatedAt: lastRawDoc?.updatedAt || null, activitiesCount: lastActivitiesCount } }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Tunnel URL
    if (url.pathname === "/api/wa/tunnel-url" && req.method === "POST") {
      try {
        const vmKey = req.headers.get('X-VM-Key') || '';
        const VM_KEYS = [env.WM_VM_SECRET, env.EP_VM_SECRET].filter(Boolean);
        if (!VM_KEYS.length) {
          return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!VM_KEYS.some(k => safeEqual(vmKey, k))) {
          return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const body = await req.json().catch(() => ({}));
        const urlStr = String(body.url || '').trim().replace(/^"+|"+$/g, '');
        if (!urlStr.startsWith('https://')) {
          return new Response(JSON.stringify({ ok: false, error: 'URL debe empezar con https://' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const ok = await fsSetDoc(env, 'waConfig/tunnel', { url: urlStr });
        if (!ok) return new Response(JSON.stringify({ ok: false, error: 'no se pudo guardar la URL' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Tunnel URL (GET)
    if (url.pathname === "/api/wa/tunnel-url" && req.method === "GET") {
      try {
        const vmKey = req.headers.get('X-VM-Key') || '';
        const VM_KEYS = [env.WM_VM_SECRET, env.EP_VM_SECRET].filter(Boolean);
        if (!VM_KEYS.length) {
          return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!VM_KEYS.some(k => safeEqual(vmKey, k))) {
          return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const doc = await fsGetDoc(env, 'waConfig/tunnel');
        if (!doc || !doc.url) {
          return new Response(JSON.stringify({ ok: false, error: 'URL de túnel no configurada' }), { status: 404, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const cleanUrl = String(doc.url || '').replace(/^"+|"+$/g, '').trim();
        return new Response(JSON.stringify({ ok: true, url: cleanUrl, updatedAt: doc.updatedAt || null }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Data ingest from VM (POST /api/wa/data)
    // FEATURE E02 — Credenciales Eminus para renovación automática (VM, X-VM-Key):
    // lee Firestore `waConfig/eminusCreds` { eminususer, eminuspass }.
    // Nunca loguea; la VM usa user+password para renovar su JWT de Eminus
    // contra https://eminus.uv.mx/eminusapi/api/auth (mismo patrón stn.os).
    if (url.pathname === "/api/wa/eminus-creds" && req.method === "GET") {
      try {
        const vmKey = req.headers.get('X-VM-Key') || '';
        const VM_KEYS = [env.WM_VM_SECRET, env.EP_VM_SECRET].filter(Boolean);
        if (!VM_KEYS.length) {
          return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!VM_KEYS.some(k => safeEqual(vmKey, k))) {
          return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        // Multi-tenant: credenciales por teléfono (waAccts/<phone>) con
        // fallback al doc global waConfig/eminusCreds. NUNCA se loguean;
        // respuesta solo para VM con X-VM-Key. 
        const phoneRaw = url.searchParams.get('phone') || '';
        const phone = phoneRaw ? normalizePhoneMX(phoneRaw) : '';
        let emUser = '', emPass = '', source = '';
        if (phone) {
          const acct = await fsGetDoc(env, `waAccts/${phone}`);
          emUser = String(acct?.eminususer || acct?.eminusUser || '').trim();
          emPass = String(acct?.eminuspass || acct?.eminusPass || '').trim()
            || (acct?.eminuspassEnc ? await decryptCred(env.WAHA_RELAY_SECRET, acct.eminuspassEnc) : '');
          if (emUser && emPass) source = `waAccts/${phone}`;
        }
        // Fallback global SOLO opt-in. Público/multiusuario NO renueva con
        // credenciales de otro usuario (waConfig/eminusCreds); el usuario debe
        // registrar eminususer/eminuspass propios. 
        const allowGlobalEminusFallback = env.EP_ALLOW_GLOBAL_EMINUS_FALLBACK === '1';
        if (!emUser || !emPass) {
          if (!phone) {
            const doc = await fsGetDoc(env, 'waConfig/eminusCreds');
            emUser = String(doc?.eminususer || doc?.eminusUser || '').trim();
            emPass = String(doc?.eminuspass || doc?.eminusPass || '').trim()
              || (doc?.eminuspassEnc ? await decryptCred(env.WAHA_RELAY_SECRET, doc.eminuspassEnc) : '');
            if (emUser && emPass) source = 'waConfig/eminusCreds';
          } else if (allowGlobalEminusFallback) {
            const doc = await fsGetDoc(env, 'waConfig/eminusCreds');
            emUser = String(doc?.eminususer || doc?.eminusUser || '').trim();
            emPass = String(doc?.eminuspass || doc?.eminusPass || '').trim()
              || (doc?.eminuspassEnc ? await decryptCred(env.WAHA_RELAY_SECRET, doc.eminuspassEnc) : '');
            if (emUser && emPass) source = 'waConfig/eminusCreds';
          }
        }
        if (!emUser || !emPass) {
          return new Response(JSON.stringify({ ok: false, error: 'credenciales no configuradas en waAccts/<phone> ni waConfig/eminusCreds' }), { status: 404, headers: { ...cors, "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true, emUser, emPass, source }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: 'error interno' }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }

    // FEATURE MT — lista de usuarios (VM scheduler): NUNCA incluir contraseñas/tokens
    if (url.pathname === "/api/wa/accounts" && req.method === "GET") {
      try {
        const vmKey = req.headers.get('X-VM-Key') || '';
        const VM_KEYS = [env.WM_VM_SECRET, env.EP_VM_SECRET].filter(Boolean);
        if (!VM_KEYS.length) {
          return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!VM_KEYS.some(k => safeEqual(vmKey, k))) {
          return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const docs = await fsListDocs(env, 'waAccts');
        const accounts = (Array.isArray(docs) ? docs : []).map(a => ({
          phone: String(a.phone || '').trim(),
          onNew: Boolean(a.onNew),
          onDue: Boolean(a.onDue),
          hasEminusCreds: Boolean(String(a.eminususer || a.eminusUser || '').trim() && String(a.eminuspass || a.eminusPass || '').trim()),
          hasEminusToken: Boolean(String(a.eminusToken || '').trim()),
          updatedAt: a.updatedAt || 0,
        })).filter(a => a.phone);
        return new Response(JSON.stringify({ ok: true, accounts }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: 'error interno' }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }

if (url.pathname === "/api/wa/data" && req.method === "POST") {
      try {
        const vmKey = req.headers.get('X-VM-Key') || '';
        const VM_KEYS = [env.WM_VM_SECRET, env.EP_VM_SECRET].filter(Boolean);
        if (!VM_KEYS.length) {
          return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!VM_KEYS.some(k => safeEqual(vmKey, k))) {
          return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const courses = (Array.isArray(body.courses) ? body.courses : []).slice(0, 200);
        // Recorta cada actividad a lo que el ciclo usa (evita acercarse al límite de 1 MiB por doc).
        const trimAct = (a) => ({
          idActividad: a.idActividad ?? a.id ?? null,
          titulo: a.titulo || a.nombre || '',
          curso: a.curso || '',
          fechaTermino: a.fechaTermino || a.fechaEntrega || a.dueDate || '',
          estadoEntrega: a.estadoEntrega || a.status || '',
        });
        const activities = (Array.isArray(body.activities) ? body.activities : [])
          .filter(isPendingActivity)
          .map(trimAct)
          .filter(a => a.idActividad != null && a.fechaTermino)
          .slice(0, 800);
        const ok = await fsSetDoc(env, `waRaw/${phone}`, { courses, activities, updatedAt: Date.now() });
        if (!ok) return new Response(JSON.stringify({ ok: false, error: 'no se pudo guardar los datos' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Cycle done
    if (url.pathname === "/api/wa/cycle-done" && req.method === "POST") {
      try {
        const vmKey = req.headers.get('X-VM-Key') || '';
        const VM_KEYS = [env.WM_VM_SECRET, env.EP_VM_SECRET].filter(Boolean);
        if (!VM_KEYS.length) {
          return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!VM_KEYS.some(k => safeEqual(vmKey, k))) {
          return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const body = await req.json().catch(() => ({}));
        const results = Array.isArray(body.results) ? body.results : [];
        try { await reconcileFailedSends(env, results); } catch (e) { console.warn('[cycle-done] reconcile failed', e.message || String(e)); }
        const logEntry = { ts: Date.now(), results };
        const ok1 = await fsSetDoc(env, 'waLog/' + Date.now(), logEntry);
        const ok2 = await fsSetDoc(env, 'waConfig/lastcycle', logEntry);
        if (!ok1 || !ok2) console.warn('[cycle-done] write failed', { ok1, ok2 });
        // Retención: los logs con número de teléfono no se guardan para siempre.
        try { await fsDeleteOlderThan(env, 'waLog', Date.now() - 7 * 86400000); } catch {}
        // TTL de contadores y revocaciones (waRevoked se conserva 31 días: los tokens duran 30).
        try { await fsPruneByField(env, 'waRate', 'updatedAt', Date.now() - 30 * 86400000); } catch {}
        try { await fsPruneByField(env, 'waRevoked', 'at', Date.now() - 31 * 86400000); } catch {}
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — State
    if (url.pathname === "/api/wa/state" && req.method === "GET") {
      try {
        const vmKey = req.headers.get('X-VM-Key') || '';
        const VM_KEYS = [env.WM_VM_SECRET, env.EP_VM_SECRET].filter(Boolean);
        if (!VM_KEYS.length) {
          return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!VM_KEYS.some(k => safeEqual(vmKey, k))) {
          return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
        }
        if (!env.FIREBASE_SERVICE_ACCOUNT) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const accounts = await fsListDocs(env, 'waAccts');
        const snapshot = await fsGetDoc(env, 'waConfig/lastcycle');
        const lastCycle = snapshot?.results?.[0] || null;
        return new Response(JSON.stringify({
          ok: true,
          accounts: accounts.length,
          lastCycle: lastCycle ? { ts: lastCycle.ts, sent: lastCycle.results?.filter(r => r.ok).length || 0, failed: lastCycle.results?.filter(r => !r.ok).length || 0 } : null
        }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Envcheck
    if (url.pathname === "/api/wa/envcheck" && req.method === "GET") {
      return new Response(JSON.stringify({
        ok: true,
        env: {
          vmSecret: !!env.WM_VM_SECRET,
          epSecret: !!env.EP_VM_SECRET,
          firebase: !!env.FIREBASE_SERVICE_ACCOUNT,
          wahaUrl: !!env.WAHA_URL,
          wahaKey: !!env.WAHA_API_KEY,
          relaySecret: !!env.WAHA_RELAY_SECRET
        }
      }), { headers: { ...cors, "Content-Type": "application/json" } });
    }
    // WA Relay — Enroll
    if (url.pathname === "/api/wa/enroll" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const secret = env.WAHA_RELAY_SECRET;
        if (!secret) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        if (!env.FIREBASE_SERVICE_ACCOUNT) return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        // Límite durable por IP (hash) para el endpoint abierto de OTP.
        const ipRaw = String(req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || '').split(',')[0].trim();
        if (ipRaw) {
          const ipHash = (await hmacSHA256Hex(secret, 'ip:' + ipRaw)).slice(0, 24);
          const ipDoc = (await fsGetDoc(env, `waRate/ip_${ipHash}`)) || {};
          const nowIp = Date.now();
          let ipStart = Number(ipDoc.start || 0), ipCount = Number(ipDoc.count || 0);
          if (nowIp - ipStart >= 3600000) { ipStart = nowIp; ipCount = 0; }
          if (ipCount >= 10) return new Response(JSON.stringify({ ok: false, error: 'demasiadas solicitudes, espera un rato' }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
          await fsSetDoc(env, `waRate/ip_${ipHash}`, { start: ipStart, count: ipCount + 1, updatedAt: nowIp });
        }
        const otp = randomOTP();
        // Límite durable (no depende de la instancia): 1 min entre envíos y 3 por hora.
        const prevOtp = await fsGetDoc(env, `waOtp/${phone}`);
        const nowOtp = Date.now();
        if (prevOtp && nowOtp - Number(prevOtp.updatedAt || 0) < 60000) {
          return new Response(JSON.stringify({ ok: false, error: 'espera un minuto para reenviar el código' }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const sameHour = prevOtp && nowOtp - Number(prevOtp.windowStart || 0) < 3600000;
        const sentInHour = sameHour ? Number(prevOtp.sentInHour || 0) : 0;
        if (sentInHour >= 3) {
          return new Response(JSON.stringify({ ok: false, error: 'límite de envíos alcanzado, espera 1 hora' }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const saved = await fsSetDoc(env, `waOtp/${phone}`, { h: await otpHash(secret, phone, otp), exp: nowOtp + OTP_TTL_MS, tries: 0, updatedAt: nowOtp, windowStart: sameHour ? Number(prevOtp.windowStart) : nowOtp, sentInHour: sentInHour + 1 });
        if (!saved) return new Response(JSON.stringify({ ok: false, error: 'no se pudo guardar el código' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const wahaUrl = await wahaBaseAsync(env);
        const wahaKey = env.WAHA_API_KEY;
        if (!wahaUrl || !wahaKey) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const controller = new AbortController();
        // 20 s: WAHA a veces tarda; abortar a los 10 s hacía creer que el OTP no salió.
        const t = setTimeout(() => controller.abort(), 20000);
        try {
          const resp = await fetch(`${wahaUrl}/api/sendText`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': wahaKey },
            body: JSON.stringify({ session: 'eminus', chatId: phone + '@c.us', text: `*Eminus Plus*\n\nCódigo de verificación: *${otp}*\nCaduca en 10 minutos.\n\n_No compartas este código. Solo verifica que el número sea tuyo; no modifica tareas ni hace gestiones en Eminus._` }),
            signal: controller.signal
          });
          clearTimeout(t);
          if (!resp.ok) throw new Error('WAHA HTTP ' + resp.status);
        } catch (e) {
          clearTimeout(t);
          return new Response(JSON.stringify({ ok: false, error: 'no se pudo enviar el código' }), { status: 502, headers: { ...cors, "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true, sent: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Verify
    if (url.pathname === "/api/wa/verify" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const code = String(body.code || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const secret = env.WAHA_RELAY_SECRET;
        if (!secret) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        if (!env.FIREBASE_SERVICE_ACCOUNT) return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const rec = await fsGetDoc(env, `waOtp/${phone}`);
        const expired = !rec || !rec.h || Number(rec.exp || 0) < Date.now();
        if (expired) {
          if (rec) await fsDelDoc(env, `waOtp/${phone}`);
          return new Response(JSON.stringify({ ok: false, error: 'código inválido o expirado, pedí otro', code: 'otp_invalido' }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const tries = Number(rec.tries || 0);
        if (tries >= OTP_MAX_TRIES) {
          await fsDelDoc(env, `waOtp/${phone}`);
          return new Response(JSON.stringify({ ok: false, error: 'demasiados intentos, pedí otro código', code: 'otp_tries' }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const valid = safeEqual(await otpHash(secret, phone, code), rec.h);
        if (!valid) {
          await fsSetDoc(env, `waOtp/${phone}`, { ...rec, tries: tries + 1, updatedAt: Date.now() });
          return new Response(JSON.stringify({ ok: false, error: 'código inválido o expirado, pedí otro', code: 'otp_invalido' }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        }
        await fsDelDoc(env, `waOtp/${phone}`);
        const token = await makeToken(secret, phone);
        return new Response(JSON.stringify({ ok: true, token }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Send
    if (url.pathname === "/api/wa/send" && req.method === "POST") {
      try {
        const auth = await authUserRequest(env, req, cors);
        if (auth.resp) return auth.resp;
        const body = await req.json().catch(() => ({}));
        const kind = String(body.kind || '').trim();
        const items = Array.isArray(body.items) ? body.items : [];
        const phone = auth.phone;
        // Límite durable por número (no depende de la instancia serverless).
        const rlDoc = (await fsGetDoc(env, `waRate/${phone}`)) || {};
        const nowRl = Date.now();
        let hourStart = Number(rlDoc.hourStart || 0), hourCount = Number(rlDoc.hourCount || 0);
        let dayStart = Number(rlDoc.dayStart || 0), dayCount = Number(rlDoc.dayCount || 0);
        if (nowRl - hourStart >= 3600000) { hourStart = nowRl; hourCount = 0; }
        if (nowRl - dayStart >= 86400000) { dayStart = nowRl; dayCount = 0; }
        if (hourCount >= 30) return new Response(JSON.stringify({ ok: false, error: 'límite horario alcanzado (30/h)' }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        if (dayCount >= 200) return new Response(JSON.stringify({ ok: false, error: 'límite diario alcanzado (200/d)' }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        await fsSetDoc(env, `waRate/${phone}`, { hourStart, hourCount: hourCount + 1, dayStart, dayCount: dayCount + 1, updatedAt: nowRl });
        if (!items.length) return new Response(JSON.stringify({ ok: false, error: 'sin items' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        for (const it of items) {
          if (!it.titulo || !it.curso || !it.vence) return new Response(JSON.stringify({ ok: false, error: 'item inválido (requiere titulo, curso, vence)' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const cleanField = (s) => String(s == null ? '' : s).replace(/\n/g, ' ').trim().slice(0, 120);
        const msg = buildWaText(kind, items);
        const wahaUrl = await wahaBaseAsync(env);
        const wahaKey = env.WAHA_API_KEY;
        if (!wahaUrl || !wahaKey) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 10000);
        let wahaId = null;
        try {
          const resp = await fetch(`${wahaUrl}/api/sendText`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': wahaKey },
            body: JSON.stringify({ session: 'eminus', chatId: phone + '@c.us', text: msg }), signal: controller.signal
          });
          clearTimeout(t);
          if (!resp.ok) throw new Error('WAHA HTTP ' + resp.status);
          const j = await resp.json().catch(() => ({}));
          wahaId = j.id || j.messageId || null;
        } catch (e) {
          clearTimeout(t);
          return new Response(JSON.stringify({ ok: false, error: 'no se pudo enviar el mensaje' }), { status: 502, headers: { ...cors, "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true, id: wahaId }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // Buzón sugerencias
    if (url.pathname === "/api/suggest") {
      if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { ...cors, "Content-Type": "application/json" } });
      try {
        const ip = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
        const body = await req.json().catch(()=>({}));
        const type = String(body.type||"").trim().toLowerCase();
        const message = String(body.message||"").trim();
        const email = String(body.email||"").trim().slice(0,120);
        const page = String(body.page||"").trim().slice(0,300);
        const hp = String(body.hp||"").trim();
        const ts = Number(body.ts||0);
        if (hp) return new Response(JSON.stringify({ error: "Spam detectado" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (!["idea","bug","otro"].includes(type)) return new Response(JSON.stringify({ error: "Tipo inválido" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (message.length < 10) return new Response(JSON.stringify({ error: "Mensaje muy corto" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (message.length > 1000) return new Response(JSON.stringify({ error: "Mensaje muy largo" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return new Response(JSON.stringify({ error: "Email inválido" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (ts && Math.abs(Date.now()-ts) > 120000) return new Response(JSON.stringify({ error: "Timestamp inválido" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const now = Date.now();
        let rec = _suggestLimit.get(ip);
        if (!rec || now - rec.firstTs > 3600000) rec = { count:0, firstTs: now, lastTs: 0 };
        if (now - rec.lastTs < 60000) return new Response(JSON.stringify({ error: "Espera 60s entre envíos" }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        if (rec.count >= 5) return new Response(JSON.stringify({ error: "Límite 5/hora alcanzado" }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        const linkCount = (message.match(/https?:\/\//g)||[]).length;
        if (linkCount > 3) return new Response(JSON.stringify({ error: "Demasiados enlaces" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const webhook = env.DISCORD_WEBHOOK_URL || env.DISCORD_SUGGEST_WEBHOOK;
        if (!webhook) return new Response(JSON.stringify({ error: "Buzón no configurado" }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const typeEmoji = type==="bug"?"🐞": type==="idea"?"💡":"💬";
        const color = type==="bug"? 15548997 : type==="idea"? 5763719 : 5793266;
        const id = Math.random().toString(36).slice(2,8).toUpperCase();
        const embed = {
          title: `${typeEmoji} Nueva sugerencia [${id}] · ${type}`,
          color,
          description: message.slice(0, 900),
          fields: [
            ...(email ? [{ name:"✉️ Email", value: email.slice(0,100), inline:true }] : []),
            { name:"🌐 Página", value: page ? page.slice(0,200) : "https://eminus.uv.mx", inline:true },
            { name:"📅 Fecha", value: new Date().toLocaleString("es-MX",{ timeZone:"America/Mexico_City" }), inline:true },
            { name:"🛡️ IP", value: ip.slice(0,30), inline:true }
          ],
          footer: { text: `Eminus Plus · ${id} · anti-spam v1` },
          timestamp: new Date().toISOString()
        };
        const discordRes = await fetch(webhook, {
          method:"POST", headers:{ "Content-Type":"application/json" },
          body: JSON.stringify({ embeds:[embed], username:"Eminus Plus Buzón", avatar_url:"https://eminus.uv.mx/favicon.ico" })
        });
        if (!discordRes.ok) {
          const t = await discordRes.text().catch(()=> "");
          return new Response(JSON.stringify({ error:"Discord error "+discordRes.status, detail:t.slice(0,200) }), { status: 502, headers:{ ...cors,"Content-Type":"application/json" } });
        }
        rec.count++; rec.lastTs = now; _suggestLimit.set(ip, rec);
        return new Response(JSON.stringify({ ok:true, id }), { headers:{ ...cors,"Content-Type":"application/json" } });
      } catch(e){
        return new Response(JSON.stringify({ error:e.message||String(e) }), { status:500, headers:{ ...cors,"Content-Type":"application/json" } });
      }
    }
    // Rate-limit para /api/summarize
    if (url.pathname === "/api/summarize" || url.pathname === "/api/description") {
      const ipS = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
      const nowS = Date.now();
      let recS = _summLimit.get(ipS);
      if (!recS || nowS - recS.firstTs > 60000) recS = { count:0, firstTs: nowS };
      if (recS.count >= 30) return new Response(JSON.stringify({ error: "Rate limit 30/min — espera 1 min" }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
      recS.count++; _summLimit.set(ipS, recS);
      if(_summLimit.size>500){ const k=_summLimit.keys().next().value; _summLimit.delete(k); }
    }
    if (req.method !== "POST" || !url.pathname.startsWith("/api/")) {
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { ...cors, "Content-Type": "application/json" } });
    }
    try {
      const body = await req.json().catch(() => ({}));
      const raw = body.description ?? body.text ?? body.prompt ?? "";
      const input = String(raw).slice(0, 8000);
      if (!input.trim()) {
        return new Response(JSON.stringify({ summary: "Sin descripción" }), { headers: { ...cors, "Content-Type": "application/json" } });
      }
      const clean = input.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 4000);
      const isQA = /Pregunta\s*:/i.test(clean);
      const prompt = isQA ? clean : `Resume en 1 frase en español máximo 25 palabras: ${clean}`;
      let lastErr = null;
      if (!env.GROQ_API_KEY) {
        return new Response(JSON.stringify({ error: "GROQ_API_KEY no configurada como secret" }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
      {
        const g = await callGroq(env, prompt, isQA);
        if (g.text) {
          const hk = hashKey(clean); lruSet(_cache, hk, g.text, 400);
          return new Response(JSON.stringify({ summary: g.text, model: g.model || "groq" }), { headers: { ...cors, "Content-Type": "application/json" } });
        }
        lastErr = g.err || "groq-failed";
      }
      const hk2=hashKey(clean);
      if (_cache.has(hk2)) {
        return new Response(JSON.stringify({ summary: _cache.get(hk2), cached: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      }
      console.error('[GROQ-ERROR]', lastErr, '| cache?', _cache.has(hk2), '| clean[:80]', clean.slice(0,80));
      return new Response(JSON.stringify({ error: "IA no disponible — Groq falló, reintenta en unos segundos", lastErr }), { status: 502, headers: { ...cors, "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
    }
  }
}