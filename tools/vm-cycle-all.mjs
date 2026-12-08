// language: JavaScript, file: tools/vm-cycle-all.mjs — Multi-tenant VM fan-out
// Ciclo horario 07-23 + renovación condicional por teléfono 5 min antes de 2 h.
//
//   node tools/vm-cycle-all.mjs         → sync Eminus por phone + /api/wa/cycle + WAHA
//   node tools/vm-cycle-all.mjs renew   → sólo renovación condicional por phone (*/5)
//   node tools/vm-cycle-all.mjs check   → counts sin secretos
//
// Scheduling cron (CRON_TZ=America/Mexico_City), reemplazando ep-cycle/ep-renew single:
//   0 7-23 * * *   node tools/vm-cycle-all.mjs
//   */5 7-23 * * * node tools/vm-cycle-all.mjs renew
//
// Requisitos relay (X-VM-Key): VM_CYCLE_SECRET; relay URL; WAHA; EMINUS_TOKEN no global.
// Credenciales por phone: waAccts/<phone>.eminususer + eminuspass; fallback global
// `eminus-auto-renew` getCredentials()/waConfig/eminusCreds; legacy eminusToken.

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { renewPhone, jwtExp } from "./eminus-auto-renew.mjs"

const REQUIRED_ENV = ['VM_CYCLE_SECRET', 'WAHA_API_KEY'];
const EMINUS_BASE = 'https://eminus.uv.mx/eminusapi/api';
const ORIGIN = 'chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf';
const SESSION_TTL = 7200;   // 2 horas
const RENEW_BEFORE = 300;   // 5 minutos antes

function getEnv({ needWaha = true } = {}) {
  const required = needWaha ? REQUIRED_ENV : ['VM_CYCLE_SECRET'];
  const missing = required.filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error(`Faltan variables de entorno requeridas: ${missing.join(', ')}`);
    process.exit(2);
  }
  return {
    VM_CYCLE_SECRET: process.env.VM_CYCLE_SECRET,
    WAHA_URL: process.env.WAHA_URL || 'http://localhost:3000',
    WAHA_API_KEY: process.env.WAHA_API_KEY,
    RELAY_URL: (process.env.RELAY_URL || 'https://eminusplus.vercel.app').replace(/\/+$/, ''),
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  finally { clearTimeout(id); }
}

function relayHeaders(env) {
  return { 'X-VM-Key': env.VM_CYCLE_SECRET, 'Content-Type': 'application/json', 'Origin': ORIGIN };
}

function sessionFile() {
  return process.env.EP_SESSIONS_FILE || path.join(os.homedir(), '.ep-eminus-sessions.json');
}

function loadSessions() {
  try { return JSON.parse(fs.readFileSync(sessionFile(), 'utf8')) || {}; } catch { return {}; }
}

function saveSessions(session) {
  try { fs.writeFileSync(sessionFile(), JSON.stringify(session, null, 2), { mode: 0o600 }); try { fs.chmodSync(sessionFile(), 0o600); } catch {} } catch {}
}

async function relayGet(env, route) {
  const r = await fetchWithTimeout(env.RELAY_URL + route, { headers: relayHeaders(env) }, 20000);
  if (!r.ok) throw new Error(`${route}: HTTP ${r.status}`);
  return r.json().catch(() => ({}));
}

async function relayPost(env, route, body, bestEffort = false) {
  try {
    const r = await fetchWithTimeout(env.RELAY_URL + route, { method: 'POST', headers: relayHeaders(env), body: JSON.stringify(body || {}) }, 30000);
    if (!r.ok && !bestEffort) throw new Error(`${route}: HTTP ${r.status} ${await r.text().catch(() => '')}`);
    return r.json().catch(() => ({}));
  } catch (e) { if (bestEffort) { console.warn(route + ' error (best-effort):', e.message); return {}; } throw e; }
}

async function listAccounts(env) {
  const j = await relayGet(env, '/api/wa/accounts');
  const accounts = Array.isArray(j.accounts) ? j.accounts : [];
  return accounts.filter(a => a.phone);
}

async function emGet(url, jwt) {
  const r = await fetchWithTimeout(url, { headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' }, method: 'GET' }, 20000);
  return { ok: r.ok, status: r.status, data: r.ok ? await r.json().catch(() => []) : null, text: r.ok ? null : await r.text().catch(() => '') };
}

function pickCourse(item) {
  const c = item?.curso ?? item ?? {};
  const id = c.idCurso ?? c.id ?? c.cursoId ?? c.ID ?? c.Id;
  return { idCurso: id, nombre: c.nombre || c.nombreCurso || c.nombreMateria || c.materia || `Curso ${id}` };
}

function pickActivities(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.actividades)) return data.actividades;
  if (Array.isArray(data?.contenido)) return data.contenido;
  return [];
}

// renovación + fetch Eminus + POST /api/wa/data para UN phone. session muta por referencia.
async function syncPhone(env, phone, session, acct = {}, { ifNeeded = true } = {}) {
  let jwt = null;

  // 1) renovación condicional por phone (5 min antes de que venzan las 2 h)
  try {
    const r = await renewPhone(phone, { ifNeeded, session: session[phone] || null });
    if (r.session?.jwt) session[phone] = { jwt: r.session.jwt, exp: r.session.exp || jwtExp(r.session.jwt) };
    jwt = r.jwt || session[phone]?.jwt || null;
  } catch (e) {
    console.warn(`[${phone}] renovación Eminus falló: ${e.message}`);
  }

  // 2) fallbacks: sesión cacheada / token legacy
  if (!jwt) jwt = session[phone]?.jwt || acct.eminusToken || null;
  if (!jwt) { console.warn(`[${phone}] sin sesión Eminus; saltando (recordatorios puros siguen).`); return { ok: false, phone }; }

  // 3) cursos + actividades
  let courses = [], activities = [];
  try {
    const rc = await emGet(`${EMINUS_BASE}/Cursos/getAllCourses`, jwt);
    if (rc.ok && Array.isArray(rc.data)) { const out=[]; for (const item of rc.data) { const p=pickCourse(item); if (p.idCurso != null) out.push(p); } courses = out; }
    else console.warn(`[${phone}] getAllCourses: ${rc.status}`);
  } catch (e) { console.warn(`[${phone}] getAllCourses error: ${e.message}`); }

  for (const c of courses) {
    try {
      const ra = await emGet(`${EMINUS_BASE}/Actividad/getActividadesEstudiante/${c.idCurso}`, jwt);
      if (ra.ok) { for (const a of pickActivities(ra.data)) activities.push({ ...a, idCurso: a.idCurso ?? c.idCurso }); }
      else console.warn(`[${phone}] getActividadesEstudiante/${c.idCurso}: ${ra.status}`);
    } catch (e) { console.warn(`[${phone}] actividades ${c.idCurso} error: ${e.message}`); }
  }

  // 4) reporta al cerebro
  const okReport = await relayPost(env, '/api/wa/data', { phone, courses, activities }, true);
  console.log(`[${phone}] ${courses.length} cursos, ${activities.length} actividades ${okReport ? '→ cerebro' : ''}`);
  return { ok: true, phone, courses: courses.length, activities: activities.length };
}

// condicional renovación por phone sin tocar Eminus
async function renewOnly() {
  const env = getEnv({ needWaha: false });
  const session = loadSessions();
  let accounts = [];
  try { accounts = await listAccounts(env); } catch (e) { console.error('No se pudo listar cuentas:', e.message); process.exit(1); }
  for (const acct of accounts) {
    const phone = acct.phone;
    try {
      const r = await renewPhone(phone, { ifNeeded: true, session: session[phone] || null });
      if (r.session?.jwt) session[phone] = { jwt: r.session.jwt, exp: r.session.exp || jwtExp(r.session.jwt) };
      console.log(`[${phone}] renewed=${r.renewed}` + (r.renewed ? ` remaining=${(r.exp||0)-Math.floor(Date.now()/1000)}s` : ` remaining=${(session[phone]?.exp||0)-Math.floor(Date.now()/1000)}s`));
    } catch (e) { console.warn(`[${phone}] renovación falló: ${e.message}`); }
  }
  saveSessions(session);
}

async function check() {
  const env = getEnv({ needWaha: false });
  let accounts = [];
  try { accounts = await listAccounts(env); } catch (e) { console.error('No se pudo listar cuentas:', e.message); process.exit(1); }
  const session = loadSessions();
  const n = accounts.length;
  const sessCount = Object.keys(session).length;
  const withOwn = accounts.filter(a => a.hasEminusCreds).length;
  const withToken = accounts.filter(a => a.hasEminusToken).length;
  const onNew = accounts.filter(a => a.onNew).length;
  const onDue = accounts.filter(a => a.onDue).length;
  console.log(`multi check: ${n} usuarios | conCreds=${withOwn} | legacyToken=${withToken} | onNew=${onNew} | onDue=${onDue} | sesionesCache=${sessCount}`);
}

async function runCycleOnce() {
  const env = getEnv();
  const session = loadSessions();
  let accounts = [];
  try { accounts = await listAccounts(env); } catch (e) { console.error('No se pudo listar cuentas:', e.message); process.exit(1); }

  // registrados incluyen usuarios con sólo recordatorios; todos reciben cola por phone
  for (const acct of accounts) { await syncPhone(env, acct.phone, session, acct); }
  saveSessions(session);

  // ciclo global (cerebro itera todos los waAccts; lee waRaw por phone;
  // recuerda `onNew`, `onDue`, recordatorios + `waSeen`, `waRemFired` por phone;
  // campana/recordatorios conservados en registro por merge). 
  let queue = [];
  try {
    const cycleResp = await relayPost(env, '/api/wa/cycle', {});
    queue = Array.isArray(cycleResp) ? cycleResp : (Array.isArray(cycleResp?.queue) ? cycleResp.queue : []);
  } catch (e) { console.error(`Error consultando ciclo: ${e.message}`); process.exit(1); }

  const results = []; let ok = 0, fail = 0;
  for (const item of queue) {
    const { phone, text } = item;
    const meta = { seenKeys: Array.isArray(item.seenKeys) ? item.seenKeys : [], firedKey: item.firedKey || '' };
    if (!phone || !text) { results.push({ phone: phone || 'unknown', ok: false, error: 'phone o text faltante', ...meta }); fail++; continue; }
    try {
      const sendRes = await fetchWithTimeout(`${env.WAHA_URL}/api/sendText`, {
        method: 'POST', headers: { 'X-Api-Key': env.WAHA_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: 'eminus', chatId: `${phone}@c.us`, text })
      }, 15000);
      if (sendRes.ok) { results.push({ phone, ok: true, ...meta }); ok++; }
      else { results.push({ phone, ok: false, error: `WAHA ${sendRes.status}`, ...meta }); fail++; }
    } catch (e) { results.push({ phone, ok: false, error: e.message, ...meta }); fail++; }
  }

  await relayPost(env, '/api/wa/cycle-done', { results }, true);
  console.log(`multi: ${accounts.length} users, ${queue.length} mensajes, ok ${ok}, fail ${fail}`);
}

const mode = process.argv[2] || '';
if (mode === 'renew') await renewOnly();
else if (mode === 'check') await check();
else await runCycleOnce();

