const _cache = new Map(); // Cache LRU de respuestas reales de Groq (evita gastar cuota + colisión slice(0,200))
const _suggestLimit = new Map(); // ip -> { count, firstTs, lastTs }
const _summLimit = new Map(); // ip -> { count, firstTs, lastTs } para /api/summarize
// WA Relay — rate limits por teléfono
const _waEnrollLimit = new Map(); // phone -> { count, firstTs } máx 3/hora
const _waSendHourLimit = new Map(); // phone -> { count, firstTs } máx 30/hora
const _waSendDayLimit = new Map(); // phone -> { count, firstTs } máx 200/día
// FIX SISTÉMICO: hash rápido para cache key (evita colisión prefijo 200)
function hashKey(s){ let h=0; for(let i=0;i<s.length;i++){ h=(h*31 + s.charCodeAt(i))|0; } return String(h) + '_' + s.length + '_' + s.slice(0,30); }
function lruSet(map, key, val, max=400){ if(map.size>=max){ const first=map.keys().next().value; map.delete(first); } map.set(key,val); }
function isThinkingLeak(s){ return /The user wants a one-sentence summary|Based on the provided context|Key elements to include|Here.?s a thinking process|Analyze the Request|system-reminder|Your operational mode|operational mode|read-only|build mode|markdown format|encabezados y listas cuando ayude/i.test(s || ""); }

// WA Relay helpers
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
async function verifyToken(secret, token) {
  const [p, sig] = (token || '').split('.');
  if (!p || !sig) return null;
  const expected = await hmacSHA256Hex(secret, p);
  // Comparación a tiempo constante: byte a byte sobre Uint8Array
  const a = new Uint8Array(sig.length);
  const b = new Uint8Array(expected.length);
  for (let i = 0; i < sig.length; i++) a[i] = sig.charCodeAt(i);
  for (let i = 0; i < expected.length; i++) b[i] = expected.charCodeAt(i);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  if (diff !== 0) return null;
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
    const EXT_ID = 'chrome-extension://hhmkanfafjomoffacpahenjnehfcnhaj';
    const GRACE_UNTIL = Date.parse('2026-10-23T00:00:00Z');
    if (url.pathname.startsWith("/api/")) {
      const legacyOk = !origin || origin.includes('uv.mx') || origin.startsWith('chrome-extension://') || origin.includes('workers.dev') || origin.includes('localhost');
      if (origin !== EXT_ID) {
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
        version: "3.13.3",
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
          "/api/unlock": "GET - Entrega EP_URL_KEY solo a extension oficial"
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
        const wahaUrl = env.WAHA_URL;
        const wahaKey = env.WAHA_API_KEY;
        if (!wahaUrl || !wahaKey) return new Response(JSON.stringify({ ok: false, error: 'servicio no configurado' }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 10000);
        try {
          const resp = await fetch(`${wahaUrl}/api/sendText`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Api-Key': wahaKey },
            body: JSON.stringify({ session: 'eminus', chatId: phone + '@c.us', text: `Eminus Plus: tu código de verificación es ${otp}. Caduca en 10 minutos.` }),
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
        const wahaUrl = env.WAHA_URL;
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