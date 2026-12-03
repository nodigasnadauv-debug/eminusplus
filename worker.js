const _cache = new Map(); // Cache LRU de respuestas reales de Groq (evita gastar cuota + colisión slice(0,200))
const _suggestLimit = new Map(); // ip -> { count, firstTs, lastTs }
const _summLimit = new Map(); // ip -> { count, firstTs, lastTs } para /api/summarize
// WA Relay — rate limits por teléfono
const _waEnrollLimit = new Map(); // phone -> { count, firstTs } máx 3/hora
const _waSendHourLimit = new Map(); // phone -> { count, firstTs } máx 30/hora
const _waSendDayLimit = new Map(); // phone -> { count, firstTs } máx 200/día

// Upstash Redis REST helpers
async function upGet(env, key) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
      headers: { 'Authorization': `Bearer ${token}` },
      signal: controller.signal
    });
    clearTimeout(t);
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    return data?.result ?? null;
  } catch {
    clearTimeout(t);
    return null;
  }
}
async function upSet(env, key, value) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${url}/set/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
      signal: controller.signal
    });
    clearTimeout(t);
    return resp.ok;
  } catch {
    clearTimeout(t);
    return false;
  }
}
async function upSAdd(env, key, member) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${url}/sadd/${encodeURIComponent(key)}/${encodeURIComponent(member)}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` },
      signal: controller.signal
    });
    clearTimeout(t);
    return resp.ok;
  } catch {
    clearTimeout(t);
    return false;
  }
}
async function upSMembers(env, key) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return [];
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${url}/smembers/${encodeURIComponent(key)}`, {
      headers: { 'Authorization': `Bearer ${token}` },
      signal: controller.signal
    });
    clearTimeout(t);
    if (!resp.ok) return [];
    const data = await resp.json().catch(() => ({ result: [] }));
    return data?.result ?? [];
  } catch {
    clearTimeout(t);
    return [];
  }
}
async function upSRem(env, key, member) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${url}/srem/${encodeURIComponent(key)}/${encodeURIComponent(member)}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` },
      signal: controller.signal
    });
    clearTimeout(t);
    return resp.ok;
  } catch {
    clearTimeout(t);
    return false;
  }
}
async function upDel(env, key) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${url}/del/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` },
      signal: controller.signal
    });
    clearTimeout(t);
    return resp.ok;
  } catch {
    clearTimeout(t);
    return false;
  }
}
async function upLPush(env, key, value) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${url}/lpush/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
      signal: controller.signal
    });
    clearTimeout(t);
    return resp.ok;
  } catch {
    clearTimeout(t);
    return false;
  }
}
async function upLTrim(env, key, start, stop) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(`${url}/ltrim/${encodeURIComponent(key)}/${start}/${stop}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` },
      signal: controller.signal
    });
    clearTimeout(t);
    return resp.ok;
  } catch {
    clearTimeout(t);
    return false;
  }
}
// FIX SISTÉMICO: hash rápido para cache key (evita colisión prefijo 200)
function hashKey(s){ let h=0; for(let i=0;i<s.length;i++){ h=(h*31 + s.charCodeAt(i))|0; } return String(h) + '_' + s.length + '_' + s.slice(0,30); }
function lruSet(map, key, val, max=400){ if(map.size>=max){ const first=map.keys().next().value; map.delete(first); } map.set(key,val); }
function isThinkingLeak(s){ return /The user wants a one-sentence summary|Based on the provided context|Key elements to include|Here.?s a thinking process|Analyze the Request|system-reminder|Your operational mode|operational mode|read-only|build mode|markdown format|encabezados y listas cuando ayude/i.test(s || ""); }

// WA Relay helpers
function wahaBase(env) {
  const direct = env.WAHA_URL;
  if (direct && direct.trim()) return direct.trim();
  return null; // Upstash fallback happens at call sites to avoid extra latency when direct is set
}
async function wahaBaseAsync(env) {
  const direct = env.WAHA_URL;
  if (direct && direct.trim()) return direct.trim();
  const stored = await upGet(env, 'wa:tunnel:url');
  return stored || null;
}
function normalizePhoneMX(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return '521' + d;
  if (d.length === 12 && d.startsWith('52')) return '521' + d.slice(2);
  if (d.length === 13 && d.startsWith('521')) return d;
  return null;
}
async function hmacSHA256Hex(secret, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function getOTP(secret, phone, windowOffset = 0) {
  const window = Math.floor(Date.now() / 600000) + windowOffset; // 10-min windows
  return hmacSHA256Hex(secret, phone + ':' + window).then(h => h.replace(/\D/g, '').slice(0, 6).padStart(6, '0'));
}
async function verifyOTP(secret, phone, code) {
  for (let w = -1; w <= 1; w++) {
    const otp = await getOTP(secret, phone, w);
    if (otp === String(code).padStart(6, '0')) return true;
  }
  return false;
}
function base64url(data) {
  return btoa(JSON.stringify(data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
async function makeToken(secret, phone) {
  const payload = { phone, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 };
  const p = base64url(payload);
  const sig = await hmacSHA256Hex(secret, p);
  return p + '.' + sig;
}
// Comparación a tiempo constante: byte a byte sobre Uint8Array (sin early-exit)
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
function checkRateLimit(map, key, max, windowMs) {
  const now = Date.now();
  let rec = map.get(key);
  if (!rec || now - rec.firstTs > windowMs) rec = { count: 0, firstTs: now };
  if (rec.count >= max) return { allowed: false, rec };
  rec.count++; map.set(key, rec);
  return { allowed: true, rec };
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

// Hash rápido para id de recordatorio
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
  // Modelos Groq developer/free tier (2026): los llama y mixtral pasaron a Enterprise/decommissioned.
  // gpt-oss-120b = mejor calidad; gpt-oss-20b = mas rapido y barato; qwen3.8 = fallback preview.
  const models = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
  const errs = [];
  // FIX vercel: presupuesto TOTAL de la cascada (~22s). En Vercel Edge una cascada puede morir a mitad.
  const t0 = Date.now();
  const BUDGET_MS = 22000;
  for (const m of models) {
    if (Date.now() - t0 > BUDGET_MS) { errs.push(`groq budget ${m} (skip)`); continue; }
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort("timeout"), 20000);
    try {
      const r = await fetch(`https://api.groq.com/openai/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${env.GROQ_API_KEY}`
        },
        body: JSON.stringify({
          model: m,
          messages: [
            { role: "system", content: sys },
            { role: "user", content: prompt }
          ],
          max_tokens: isQA ? 2048 : 800,
          temperature: 0.4,
          stream: false
        }),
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
      // Sanea bloques de instructivo (cerrados o sin cerrar): nunca son parte de la respuesta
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
    // FIX SISTÉMICO: CORS restringido + candado por ID (ver abajo): /api/* solo
    // extension oficial tras la gracia; unveiled: eminus.uv.mx, workers.dev, localhost.
    const allowed = !origin || origin.includes('eminus.uv.mx') || origin.includes('uv.mx') || origin.startsWith('chrome-extension://') || origin.includes('workers.dev') || origin.includes('localhost');
    const cors = {
      "Access-Control-Allow-Origin": allowed ? (origin || "*") : "https://eminus.uv.mx",
      "Access-Control-Allow-Methods": "POST, OPTIONS, GET",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Credentials": "true",
      "Vary": "Origin"
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    // Candado por instalacion: solo la extension oficial desbloquea /api/*.
    // Gracia hasta GRACE_UNTIL para versiones ya instaladas; despues, 403.
    // Acepta AMBOS IDs (coexistencia durante la migración): viejo + nuevo.
    const EXT_IDS = new Set([
      'chrome-extension://hhmkanfafjomoffacpahenjnehfcnhaj',      // viejo
      'chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf'       // nuevo (actual)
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
          headers: {
            'Cookie': cookie,
            'Referer': referer,
            'User-Agent': userAgent,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'es-419,es-US;q=0.9,es;q=0.8',
          },
          credentials: 'include',
          redirect: 'follow',
          signal: controller.signal
        });
        clearTimeout(t);
        const html = await resp.text();
        // Detecta redirect a login o www.uv.mx
        const finalUrl = resp.url;
        if (finalUrl.includes('www.uv.mx') || finalUrl.toLowerCase().includes('login')) {
          return new Response(JSON.stringify({ error: 'SESSION_EXPIRED', redirectUrl: finalUrl }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        }
        // FIX 503: el upstream (dsiapes) respondió 5xx/4xx/503 — NO se entrega como 200.
        // Antes una página de error IIS/dsiapes salía como HTML "exitoso" y la extensión
        // la cacheaba como horario/calificaciones válidas.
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
    // (el candado de arriba ya verifico el origen). Requiere secreto EP_URL_KEY.
    if (url.pathname === "/api/unlock") {
      if (req.method !== "GET") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { ...cors, "Content-Type": "application/json" } });
      if (!env.EP_URL_KEY) return new Response(JSON.stringify({ error: "unlock no configurado" }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ key: env.EP_URL_KEY, ver: env.EP_URL_KEY_VER || "1" }), { headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    // WA Relay — Healthcheck
    if (url.pathname === "/api/wa/status" && req.method === "GET") {
      return new Response(JSON.stringify({ ok: true, service: 'eminus-wa-relay' }), { headers: { ...cors, "Content-Type": "application/json" } });
    }
    // WA Relay — Account: guarda cuenta con schedule, reminders y dos interruptores onNew/onDue (origen = extensión, candado EXT_ID)
    if (url.pathname === "/api/wa/account" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const eminusToken = String(body.eminusToken || '').trim();
        if (!eminusToken) return new Response(JSON.stringify({ ok: false, error: 'eminusToken requerido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const schedule = body.schedule || {};
        const reminders = Array.isArray(body.reminders) ? body.reminders : [];
        // Interruptores: onNew = avisar de nuevas actividades, onDue = avisar de recordatorios/digest
        const onNew = Boolean(body.onNew);
        const onDue = Boolean(body.onDue);
        if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const account = {
          phone,
          eminusToken,
          schedule,
          reminders,
          onNew,
          onDue,
          updatedAt: Date.now()
        };
        await upSet(env, `wa:acct:${phone}`, account);
        await upSAdd(env, 'wa:accts', phone);
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Unregister: elimina cuenta del set y del hash (origen = extensión, candado EXT_ID)
    if (url.pathname === "/api/wa/unregister" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        await upDel(env, `wa:acct:${phone}`);
        await upSRem(env, 'wa:accts', phone);
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Reminder Create: POST /api/wa/reminder (bajo candado EXT_ID)
    if (url.pathname === "/api/wa/reminder" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const token = String(body.token || '').trim(); // X-EP-Token (identifica el phone)
        if (!token) return new Response(JSON.stringify({ ok: false, error: 'token requerido' }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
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

        if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }

        const id = reminderId(phone, time, text);
        const key = `wa:rem:${phone}:${id}`;
        const rem = { id, time, days, text, titulo, curso, createdAt: Date.now() };
        await upSet(env, key, rem);
        await upSAdd(env, `wa:rem:${phone}`, id);

        return new Response(JSON.stringify({ ok: true, id }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Reminder Delete: POST /api/wa/reminder-del (bajo candado EXT_ID)
    if (url.pathname === "/api/wa/reminder-del" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const token = String(body.token || '').trim();
        if (!token) return new Response(JSON.stringify({ ok: false, error: 'token requerido' }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        const id = String(body.id || '').trim();
        if (!id) return new Response(JSON.stringify({ ok: false, error: 'id requerido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });

        if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }

        await upDel(env, `wa:rem:${phone}:${id}`);
        await upSRem(env, `wa:rem:${phone}`, id);

        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — List Reminders: GET /api/wa/reminders?phone= (X-EP-Token deriva phone)
    if (url.pathname === "/api/wa/reminders" && req.method === "GET") {
      try {
        const token = req.headers.get('X-EP-Token') || '';
        if (!token) return new Response(JSON.stringify({ ok: false, error: 'token requerido' }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        const secret = env.WAHA_RELAY_SECRET;
        if (!secret) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const payload = await verifyToken(secret, token);
        if (!payload) return new Response(JSON.stringify({ ok: false, error: 'token inválido' }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        const phone = payload.phone;

        if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }

        const ids = await upSMembers(env, `wa:rem:${phone}`);
        const reminders = [];
        for (const id of ids) {
          const rem = await upGet(env, `wa:rem:${phone}:${id}`);
          if (rem) reminders.push(rem);
        }
        return new Response(JSON.stringify({ ok: true, reminders }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Cycle: ejecutado por VM con X-VM-Key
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
        if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const phones = await upSMembers(env, 'wa:accts');
        const queue = [];
        const now = Date.now();
        const mexicoTZ = 'America/Mexico_City';
        for (const phone of phones) {
          const acct = await upGet(env, `wa:acct:${phone}`);
          if (!acct) continue;
          const { eminusToken, schedule, reminders, onNew = false, onDue = false } = acct;
          // Fetch cursos + actividades
          let courses = [];
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 10000);
            const resp = await fetch('https://eminus.uv.mx/eminusapi/api/Cursos/getAllCourses', {
              headers: { 'Authorization': `Bearer ${eminusToken}` },
              signal: ctrl.signal
            });
            clearTimeout(t);
            if (resp.status === 401) {
              acct.tokenExpired = true;
              await upSet(env, `wa:acct:${phone}`, acct);
              continue;
            }
            if (resp.ok) {
              const data = await resp.json().catch(() => ({}));
              courses = data?.data || data?.courses || [];
            }
          } catch {
            continue;
          }
          // Para cada curso, obtener actividades
          const allActivities = [];
          for (const course of courses) {
            const idCurso = course.idCurso || course.id;
            if (!idCurso) continue;
            try {
              const ctrl = new AbortController();
              const t = setTimeout(() => ctrl.abort(), 10000);
              const resp = await fetch(`https://eminus.uv.mx/eminusapi/api/Actividad/getActividadesEstudiante/${idCurso}`, {
                headers: { 'Authorization': `Bearer ${eminusToken}` },
                signal: ctrl.signal
              });
              clearTimeout(t);
              if (!resp.ok) continue;
              const data = await resp.json().catch(() => ({}));
              const acts = data?.data || data?.actividades || [];
              for (const act of acts) {
                allActivities.push({ ...act, idCurso, curso: course.nombre || course.name || 'Sin nombre' });
              }
            } catch {
              continue;
            }
          }
          // Detectar NUEVAS: estadoEntrega vacío y fechaTermino futura (solo si onNew === true)
          const seen = await upSMembers(env, `wa:seen:${phone}`);
          const seenSet = new Set(seen);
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
          if (newActivities.length) {
            await upSAdd(env, `wa:seen:${phone}`, ...newActivities.map(a => a.key));
          }
          // Evaluar RECORDATORIOS de Eminus (solo si onDue === true)
          if (onDue) {
            for (const rem of reminders) {
              const { idActividad, thresholdHours = 24, mode = 'due' } = rem;
              if (mode === 'due') {
                // due: vence dentro de thresholdHours y no notificado
                for (const act of allActivities) {
                  if (act.idActividad !== idActividad && act.id !== idActividad) continue;
                  const fechaTermino = act.fechaTermino || act.fechaEntrega || act.dueDate || '';
                  if (!fechaTermino) continue;
                  const dueMs = Date.parse(fechaTermino);
                  if (isNaN(dueMs) || dueMs <= now) continue;
                  const diffHours = (dueMs - now) / 3600000;
                  if (diffHours <= thresholdHours && diffHours > 0) {
                    const firedKey = `wa:remfired:${phone}:${idActividad}:${thresholdHours}`;
                    const alreadyFired = await upGet(env, firedKey);
                    if (!alreadyFired) {
                      await upSet(env, firedKey, { firedAt: now });
                      const vence = formatVence(fechaTermino, mexicoTZ);
                      queue.push({ phone, kind: 'due', items: [{ titulo: act.titulo || act.nombre || 'Actividad', curso: act.curso, vence }] });
                    }
                  }
                }
              } else if (mode === 'daily') {
                // daily: hora local México dentro de ventana y no notificado hoy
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
                  const todayKey = `wa:remfired:${phone}:daily:${nowMX.toISOString().slice(0,10)}`;
                  const alreadyFired = await upGet(env, todayKey);
                  if (!alreadyFired) {
                    const pending = allActivities.filter(a => {
                      const estadoEntrega = a.estadoEntrega || a.status || '';
                      return (!estadoEntrega || estadoEntrega === 'Pendiente' || estadoEntrega === 'pendiente');
                    });
                    if (pending.length) {
                      await upSet(env, todayKey, { firedAt: now });
                      const items = pending.map(a => ({
                        titulo: a.titulo || a.nombre || 'Actividad',
                        curso: a.curso,
                        vence: formatVence(a.fechaTermino || a.fechaEntrega || a.dueDate || '', mexicoTZ)
                      }));
                      queue.push({ phone, kind: 'digest', items });
                    }
                  }
                }
              }
            }
          }
          // Evaluar RECORDATORIOS PUROS (sin token de Eminus, solo número+hora+días+texto)
          // Estos NO tocan wa:seen ni el token de Eminus
          const remIds = await upSMembers(env, `wa:rem:${phone}`);
          for (const remId of remIds) {
            const rem = await upGet(env, `wa:rem:${phone}:${remId}`);
            if (!rem) continue;
            const { time, days, text, titulo, curso } = rem;
            // Verificar día de la semana (0=dom, 1=lun...6=sáb)
            const nowMX = new Date(now);
            const todayIdx = nowMX.getDay(); // 0-6
            const allowedDays = String(days).split(',').map(d => parseInt(d.trim(), 10)).filter(d => d >= 0 && d <= 6);
            if (!allowedDays.includes(todayIdx)) continue;
            // Verificar hora exacta (HH:MM en zona México)
            const mxTime = nowMX.toLocaleTimeString('es-MX', { timeZone: mexicoTZ, hour12: false, hour: '2-digit', minute: '2-digit' });
            if (mxTime !== time) continue;
            // Evitar repetir en el mismo día
            const firedKey = `wa:remfired:${phone}:${remId}:${nowMX.toISOString().slice(0,10).replace(/-/g, '')}`;
            const alreadyFired = await upGet(env, firedKey);
            if (alreadyFired) continue;
            await upSet(env, firedKey, { firedAt: now });
            queue.push({ phone, kind: 'due', items: [{ titulo: titulo || text, curso: curso || 'Recordatorio', vence: 'recordatorio' }] });
          }
          // Eventos: actividades nuevas (solo si onNew === true)
          if (onNew && newActivities.length) {
            const items = newActivities.map(a => ({
              titulo: a.titulo || a.nombre || 'Actividad',
              curso: a.curso,
              vence: formatVence(a.fechaTermino || a.fechaEntrega || a.dueDate || '', mexicoTZ)
            }));
            queue.push({ phone, kind: 'event', items });
          }
        }
        return new Response(JSON.stringify({ ok: true, queue }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Tunnel URL: guarda URL del túnel cloudflared (origen VM, X-VM-Key)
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
        if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const body = await req.json().catch(() => ({}));
        const urlStr = String(body.url || '').trim();
        if (!urlStr.startsWith('https://')) {
          return new Response(JSON.stringify({ ok: false, error: 'URL debe empezar con https://' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        }
        await upSet(env, 'wa:tunnel:url', urlStr);
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Cycle done: log resultados (origen VM, X-VM-Key)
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
        if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const body = await req.json().catch(() => ({}));
        const results = Array.isArray(body.results) ? body.results : [];
        const logEntry = { ts: Date.now(), results };
        await upLPush(env, 'wa:log', logEntry);
        await upSet(env, 'wa:lastcycle', logEntry); // snapshot legible con GET para /api/wa/state
        await upLTrim(env, 'wa:log', 0, 49);
        return new Response(JSON.stringify({ ok: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — State: estado del scheduler (origen VM, X-VM-Key)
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
        if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
          return new Response(JSON.stringify({ ok: false, error: 'almacenamiento no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        }
        const phones = await upSMembers(env, 'wa:accts');
        const snapshot = await upGet(env, 'wa:lastcycle');
        let log = null;
        if (snapshot && snapshot.result != null) {
          const raw = snapshot.result;
          if (typeof raw === 'string') { try { log = JSON.parse(raw); } catch { log = null; } }
          else log = raw;
        }
        const lastCycle = log?.result?.[0] || null;
        return new Response(JSON.stringify({
          ok: true,
          accounts: phones.length,
          lastCycle: lastCycle ? { ts: lastCycle.ts, sent: lastCycle.results?.filter(r => r.ok).length || 0, failed: lastCycle.results?.filter(r => !r.ok).length || 0 } : null
        }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Envcheck: diagnóstico de entorno (origen = extensión, candado EXT_ID)
    if (url.pathname === "/api/wa/envcheck" && req.method === "GET") {
      return new Response(JSON.stringify({
        ok: true,
        env: {
          vmSecret: !!env.WM_VM_SECRET,
          epSecret: !!env.EP_VM_SECRET,
          upstashUrl: !!env.UPSTASH_REDIS_REST_URL,
          upstashToken: !!env.UPSTASH_REDIS_REST_TOKEN,
          wahaUrl: !!env.WAHA_URL,
          wahaKey: !!env.WAHA_API_KEY,
          relaySecret: !!env.WAHA_RELAY_SECRET
        }
      }), { headers: { ...cors, "Content-Type": "application/json" } });
    }
    // WA Relay — Enroll: genera y envía OTP
    if (url.pathname === "/api/wa/enroll" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        // Rate limit 3/hora por phone
        const rl = checkRateLimit(_waEnrollLimit, phone, 3, 3600000);
        if (!rl.allowed) return new Response(JSON.stringify({ ok: false, error: 'límite de envíos alcanzado, espera 1 hora' }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        const secret = env.WAHA_RELAY_SECRET;
        if (!secret) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const otp = await getOTP(secret, phone);
        // Envía por WAHA
        const wahaUrl = await wahaBaseAsync(env);
        const wahaKey = env.WAHA_API_KEY;
        if (!wahaUrl || !wahaKey) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 10000);
        try {
          const resp = await fetch(`${wahaUrl}/api/sendText`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Api-Key': wahaKey },
            body: JSON.stringify({ session: 'eminus', chatId: phone + '@c.us', text: `📚 *Eminus Plus*\n\nTu código de verificación es *${otp}*.\nCaduca en 10 minutos.\n\n_Mensaje automático de Eminus Plus_` }),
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
    // WA Relay — Verify: valida OTP y emite token
    if (url.pathname === "/api/wa/verify" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const phoneRaw = String(body.phone || '').trim();
        const code = String(body.code || '').trim();
        const phone = normalizePhoneMX(phoneRaw);
        if (!phone) return new Response(JSON.stringify({ ok: false, error: 'teléfono inválido' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        const secret = env.WAHA_RELAY_SECRET;
        if (!secret) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const valid = await verifyOTP(secret, phone, code);
        if (!valid) return new Response(JSON.stringify({ ok: false, error: 'código inválido' }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        const token = await makeToken(secret, phone);
        return new Response(JSON.stringify({ ok: true, token }), { headers: { ...cors, "Content-Type": "application/json" } });
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    // WA Relay — Send: valida token, rate limits, plantilla fija, envía
    if (url.pathname === "/api/wa/send" && req.method === "POST") {
      try {
        const body = await req.json().catch(() => ({}));
        const token = String(body.token || '').trim();
        const kind = String(body.kind || '').trim();
        const items = Array.isArray(body.items) ? body.items : [];
        if (!token) return new Response(JSON.stringify({ ok: false, error: 'token requerido', relink: true }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        const secret = env.WAHA_RELAY_SECRET;
        if (!secret) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado', relink: true }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const payload = await verifyToken(secret, token);
        if (!payload) return new Response(JSON.stringify({ ok: false, error: 'token inválido', relink: true }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
        const phone = payload.phone;
        // Rate limits por phone del token: 30/hora, 200/día
        const rlH = checkRateLimit(_waSendHourLimit, phone, 30, 3600000);
        if (!rlH.allowed) return new Response(JSON.stringify({ ok: false, error: 'límite horario alcanzado (30/h)' }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        const rlD = checkRateLimit(_waSendDayLimit, phone, 200, 86400000);
        if (!rlD.allowed) return new Response(JSON.stringify({ ok: false, error: 'límite diario alcanzado (200/d)' }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        // Valida items
        if (!items.length) return new Response(JSON.stringify({ ok: false, error: 'sin items' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        for (const it of items) {
          if (!it.titulo || !it.curso || !it.vence) return new Response(JSON.stringify({ ok: false, error: 'item inválido (requiere titulo, curso, vence)' }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        }
        // Construye mensaje con PLANTILLA FIJA (anti-rebranding) — formato profesional
        const cleanField = (s) => String(s == null ? '' : s).replace(/\n/g, ' ').trim().slice(0, 120);
        let msg = '📚 *Eminus Plus*';
        if (kind === 'digest') msg += ` — *${items.length} pendientes*`;
        msg += '\n\n';
        if (kind === 'digest') {
          items.forEach((it, i) => {
            msg += `*${i + 1}. ${cleanField(it.titulo)}*\n📘 ${cleanField(it.curso)}\n⏰ Vence: ${cleanField(it.vence)}\n\n`;
          });
        } else {
          for (const it of items) {
            msg += `*${cleanField(it.titulo)}*\n📘 ${cleanField(it.curso)}\n⏰ Vence: ${cleanField(it.vence)}\n\n`;
          }
        }
        msg += '_Mensaje automático de Eminus Plus_';
        // Envía por WAHA
        const wahaUrl = await wahaBaseAsync(env);
        const wahaKey = env.WAHA_API_KEY;
        if (!wahaUrl || !wahaKey) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 10000);
        let wahaId = null;
        try {
          const resp = await fetch(`${wahaUrl}/api/sendText`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Api-Key': wahaKey },
            body: JSON.stringify({ session: 'eminus', chatId: phone + '@c.us', text: msg }),
            signal: controller.signal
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
    // Buzón sugerencias — POST /api/suggest (anti-spam profesional, sin exponer webhook)
    if (url.pathname === "/api/suggest") {
      if (req.method !== "POST") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { ...cors, "Content-Type": "application/json" } });
      try {
        const ip = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
        const body = await req.json().catch(()=>({}));
        const type = String(body.type||"").trim().toLowerCase();
        const message = String(body.message||"").trim();
        const email = String(body.email||"").trim().slice(0,120);
        const page = String(body.page||"").trim().slice(0,300);
        const hp = String(body.hp||"").trim(); // honeypot
        const ts = Number(body.ts||0);
        // honeypot
        if (hp) return new Response(JSON.stringify({ error: "Spam detectado" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        // validaciones
        if (!["idea","bug","otro"].includes(type)) return new Response(JSON.stringify({ error: "Tipo inválido" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (message.length < 10) return new Response(JSON.stringify({ error: "Mensaje muy corto" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (message.length > 1000) return new Response(JSON.stringify({ error: "Mensaje muy largo" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return new Response(JSON.stringify({ error: "Email inválido" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        // timestamp anti-bypass (debe ser reciente 2min)
        if (ts && Math.abs(Date.now()-ts) > 120000) return new Response(JSON.stringify({ error: "Timestamp inválido" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        // rate limit
        const now = Date.now();
        let rec = _suggestLimit.get(ip);
        if (!rec || now - rec.firstTs > 3600000) rec = { count:0, firstTs: now, lastTs: 0 };
        if (now - rec.lastTs < 60000) return new Response(JSON.stringify({ error: "Espera 60s entre envíos" }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        if (rec.count >= 5) return new Response(JSON.stringify({ error: "Límite 5/hora alcanzado" }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
        // contenido spam: demasiados links
        const linkCount = (message.match(/https?:\/\//g)||[]).length;
        if (linkCount > 3) return new Response(JSON.stringify({ error: "Demasiados enlaces" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
        // webhook secreto
        const webhook = env.DISCORD_WEBHOOK_URL || env.DISCORD_SUGGEST_WEBHOOK;
        if (!webhook) return new Response(JSON.stringify({ error: "Buzón no configurado" }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        // construye embed Discord profesional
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
          method:"POST",
          headers:{ "Content-Type":"application/json" },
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
    // FIX SISTÉMICO: rate-limit para /api/summarize — evita spam que trababa por 429 free tier
    if (url.pathname === "/api/summarize" || url.pathname === "/api/description") {
      const ipS = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
      const nowS = Date.now();
      let recS = _summLimit.get(ipS);
      if (!recS || nowS - recS.firstTs > 60000) recS = { count:0, firstTs: nowS };
      if (recS.count >= 30) return new Response(JSON.stringify({ error: "Rate limit 30/min — espera 1 min" }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
      recS.count++; _summLimit.set(ipS, recS);
      // Limpieza periódica del map para no crecer infinito
      if(_summLimit.size>500){ const k=_summLimit.keys().next().value; _summLimit.delete(k); }
    }
    // Solo POST /api/*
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
      // Limpia HTML + system-reminder (evita que el modelo lo incluya en thinking)
      const clean = input.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 4000);

      // Detecta si es Q&A (contiene Pregunta:) o resumen — todo pasa por Groq
      const isQA = /Pregunta\s*:/i.test(clean);
      const prompt = isQA ? clean : `Resume en 1 frase en español máximo 25 palabras: ${clean}`;
      let lastErr = null;

      // Solo Groq: único proveedor, sin nada local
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
      // Groq falló: se sirve caché de una respuesta real anterior, si existe; si no, error real
      const hk2=hashKey(clean);
      if (_cache.has(hk2)) {
        return new Response(JSON.stringify({ summary: _cache.get(hk2), cached: true }), { headers: { ...cors, "Content-Type": "application/json" } });
      }
      // DEBUG: loguea el error real de Groq en Vercel Functions Logs
      console.error('[GROQ-ERROR]', lastErr, '| cache?', _cache.has(hk2), '| clean[:80]', clean.slice(0,80));
      return new Response(JSON.stringify({ error: "IA no disponible — Groq falló, reintenta en unos segundos", lastErr }), { status: 502, headers: { ...cors, "Content-Type": "application/json" } });

    } catch (e) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), { status: 500, headers: { ...cors, "Content-Type": "application/json" } });
    }
  }
}