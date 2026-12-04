#!/usr/bin/env node
// End-to-end check for "tareas nuevas" with real data
// Reads waRaw/5212283119258, applies exact cycle filters, reports verdict
// Usage: node tools/wa-new-check.mjs [--file <service-account.json>]
// Default service account: C:/Users/Yezer/Downloads/eminusplus-firebase-adminsdk-fbsvc-120e5db56a.json

import { parseArgs } from 'node:util';
import { exit } from 'node:process';
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';

const DEFAULT_SA_PATH = 'C:/Users/Yezer/Downloads/eminusplus-firebase-adminsdk-fbsvc-120e5db56a.json';
const PHONE = '5212283119258';
const VM_KEY = 'ef51ca2ae1ba43631beb52c85d43950767ca1d919ba715bb9b97c5c61d30372c';
const CYCLE_URL = 'https://eminus.uv.mx/api/wa/cycle';
const ORIGIN = 'chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    file: { type: 'string', short: 'f' },
    help: { type: 'boolean', short: 'h' }
  },
  allowPositionals: true
});

if (values.help || positionals.length > 0) {
  console.error(`
Uso: node tools/wa-new-check.mjs [--file <service-account.json>]

Requerido (uno de los dos):
  --file, -f              Ruta a archivo JSON de service account
  env FIREBASE_SERVICE_ACCOUNT  JSON string o ruta a archivo

Por defecto usa: ${DEFAULT_SA_PATH}

Ejemplos:
  node tools/wa-new-check.mjs
  node tools/wa-new-check.mjs --file ./sa.json
`);
  exit(values.help ? 0 : 1);
}

function loadServiceAccount() {
  const envVal = process.env.FIREBASE_SERVICE_ACCOUNT;
  const fileArg = values.file || DEFAULT_SA_PATH;

  let raw;
  try {
    raw = readFileSync(fileArg, 'utf8');
  } catch (e) {
    console.error(`FAIL: Cannot read service account file "${fileArg}": ${e.message}`);
    exit(1);
  }

  let sa;
  try {
    sa = JSON.parse(raw);
  } catch (e) {
    console.error(`FAIL: Invalid JSON in service account: ${e.message}`);
    exit(1);
  }

  const required = ['project_id', 'client_email', 'private_key'];
  for (const field of required) {
    if (!sa[field]) {
      console.error(`FAIL: Service account missing required field: ${field}`);
      exit(1);
    }
  }

  return sa;
}

function base64urlEncode(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

function signJwtRS256(payload, privateKey) {
  const header = { alg: 'RS256', typ: 'JWT' };
  const encodedHeader = base64urlEncode(JSON.stringify(header));
  const encodedPayload = base64urlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const sign = createSign('RSA-SHA256');
  sign.update(signingInput);
  sign.end();
  const signature = sign.sign(privateKey);

  return `${signingInput}.${base64urlEncode(signature)}`;
}

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  };

  const jwt = signJwtRS256(payload, sa.private_key);

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });

  const bodyText = await res.text();
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    body = bodyText;
  }

  if (!res.ok) {
    console.error(`FAIL  getAccessToken: HTTP ${res.status}`);
    console.error(bodyText);
    exit(1);
  }

  if (!body.access_token) {
    console.error('FAIL  getAccessToken: No access_token in response');
    console.error(bodyText);
    exit(1);
  }

  console.log(`OK    getAccessToken: token acquired (expires in ~${body.expires_in}s)`);
  return body.access_token;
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

async function fsGetDoc(token, projectId, path) {
  const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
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

async function fsSetDoc(token, projectId, path, obj) {
  const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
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

async function main() {
  console.log('=== WA New Activities Check ===\n');

  const sa = loadServiceAccount();
  console.log(`Project: ${sa.project_id}`);
  console.log(`Client:  ${sa.client_email}`);
  console.log(`Phone:   ${PHONE}\n`);

  console.log('--- Step 1: Get OAuth2 access token ---');
  const token = await getAccessToken(sa);

  console.log('\n--- Step 2: Read waRaw document ---');
  const rawDoc = await fsGetDoc(token, sa.project_id, `waRaw/${PHONE}`);
  
  if (!rawDoc) {
    console.error(`FAIL  waRaw/${PHONE}: document not found`);
    exit(1);
  }

  const courses = rawDoc.courses || [];
  const activities = rawDoc.activities || [];
  console.log(`OK    waRaw/${PHONE}: ${activities.length} activities, ${courses.length} courses`);

  console.log('\n--- Step 3: Read waSeen document ---');
  const seenDoc = await fsGetDoc(token, sa.project_id, `waSeen/${PHONE}`);
  const seenSet = new Set(seenDoc?.ids || []);
  console.log(`OK    waSeen/${PHONE}: ${seenSet.size} seen keys`);

  console.log('\n--- Step 4: Apply cycle filters (EXACT replica) ---');
  const now = Date.now();
  
  // Build course map for nombre lookup
  const courseMap = new Map();
  for (const c of courses) {
    courseMap.set(String(c.idCurso), c.nombre || 'Sin nombre');
  }

  let total = activities.length;
  let hasFechaTermino = 0;
  let parseableDate = 0;
  let futureDate = 0;
  let pendingStatus = 0;
  let notSeen = 0;
  const newActivities = [];
  const filterStats = {
    noFechaTermino: [],
    unparseableDate: [],
    pastDate: [],
    notPending: [],
    alreadySeen: [],
    passed: []
  };

  for (const act of activities) {
    const estadoEntrega = act.estadoEntrega || act.status || '';
    const fechaTermino = act.fechaTermino || act.fechaEntrega || act.dueDate || '';
    const idActividad = act.idActividad || act.id;
    const curso = courseMap.get(String(act.idCurso)) || 'Sin nombre';

    if (!fechaTermino) {
      filterStats.noFechaTermino.push({ idActividad, estadoEntrega, curso, raw: act });
      continue;
    }
    hasFechaTermino++;

    const dueMs = Date.parse(fechaTermino);
    if (isNaN(dueMs)) {
      filterStats.unparseableDate.push({ idActividad, fechaTermino, estadoEntrega, curso, raw: act });
      continue;
    }
    parseableDate++;

    if (dueMs <= now) {
      filterStats.pastDate.push({ idActividad, fechaTermino, estadoEntrega, curso, dueMs, raw: act });
      continue;
    }
    futureDate++;

    if (estadoEntrega && estadoEntrega !== 'Pendiente' && estadoEntrega !== 'pendiente') {
      filterStats.notPending.push({ idActividad, fechaTermino, estadoEntrega, curso, raw: act });
      continue;
    }
    pendingStatus++;

    const key = `${idActividad}:${fechaTermino}`;
    if (seenSet.has(key)) {
      filterStats.alreadySeen.push({ idActividad, fechaTermino, estadoEntrega, curso, key, raw: act });
      continue;
    }
    notSeen++;

    newActivities.push({ 
      ...act, 
      key, 
      dueMs, 
      curso,
      estadoEntrega: estadoEntrega || '(vacío)',
      titulo: act.titulo || act.nombre || 'Actividad'
    });
    filterStats.passed.push({ idActividad, fechaTermino, estadoEntrega: estadoEntrega || '(vacío)', curso, dueMs });
    seenSet.add(key);
  }

  // Print filter cascade
  console.log('\n=== FILTER CASCADE ===');
  console.log(`Total activities:                    ${total}`);
  console.log(`Have fechaTermino:                   ${hasFechaTermino}  (dropped ${filterStats.noFechaTermino.length})`);
  console.log(`Parseable date:                      ${parseableDate}  (dropped ${filterStats.unparseableDate.length})`);
  console.log(`Future date (dueMs > now):           ${futureDate}  (dropped ${filterStats.pastDate.length})`);
  console.log(`Pending status (Pendiente/pendiente/empty): ${pendingStatus}  (dropped ${filterStats.notPending.length})`);
  console.log(`Not in seenSet:                      ${notSeen}  (dropped ${filterStats.alreadySeen.length})`);
  console.log(`\n✅ FINAL: ${newActivities.length} activities pass ALL filters`);

  // Print 5 examples of passed
  if (filterStats.passed.length > 0) {
    console.log('\n=== PASSED EXAMPLES (first 5) ===');
    for (const ex of filterStats.passed.slice(0, 5)) {
      const due = new Date(ex.dueMs);
      const dueStr = due.toLocaleString('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
      console.log(`  • idActividad: ${ex.idActividad}`);
      console.log(`    fechaTermino: ${ex.fechaTermino} (→ ${dueStr})`);
      console.log(`    estadoEntrega: ${ex.estadoEntrega}`);
      console.log(`    curso: ${ex.curso}`);
      console.log('');
    }
  }

  // Print 5 examples of each drop reason
  const dropReasons = [
    ['noFechaTermino', 'Missing fechaTermino'],
    ['unparseableDate', 'Unparseable fechaTermino'],
    ['pastDate', 'Past due date (dueMs <= now)'],
    ['notPending', 'Non-pending estadoEntrega'],
    ['alreadySeen', 'Already in waSeen']
  ];

  for (const [key, label] of dropReasons) {
    const arr = filterStats[key];
    if (arr.length > 0) {
      console.log(`=== DROPPED: ${label} (${arr.length}) - first 3 ===`);
      for (const ex of arr.slice(0, 3)) {
        const extra = ex.dueMs ? ` dueMs=${ex.dueMs}` : '';
        const keyInfo = ex.key ? ` key=${ex.key}` : '';
        console.log(`  • idActividad: ${ex.idActividad}${extra}${keyInfo}`);
        console.log(`    fechaTermino: ${ex.fechaTermino || 'N/A'}`);
        console.log(`    estadoEntrega: ${ex.estadoEntrega || 'N/A'}`);
        console.log(`    curso: ${ex.curso}`);
        console.log('');
      }
    }
  }

  console.log('\n--- Step 5: Verdict & Action ---');
  
  if (newActivities.length === 0) {
    console.log('\n❌ VERDICT: NO new activities detected');
    console.log('   Reason: All activities filtered out. Breakdown:');
    console.log(`     - Missing fechaTermino: ${filterStats.noFechaTermino.length}`);
    console.log(`     - Unparseable date: ${filterStats.unparseableDate.length}`);
    console.log(`     - Past due date: ${filterStats.pastDate.length}`);
    console.log(`     - Non-pending status: ${filterStats.notPending.length}`);
    console.log(`     - Already seen: ${filterStats.alreadySeen.length}`);
    console.log('\n   This means the user has NO pending future activities.');
    console.log('   The system is working correctly — no false positives.');
    
    // Check if there are any activities at all with future dates but wrong status
    const futureButNotPending = filterStats.notPending.filter(x => {
      const dueMs = Date.parse(x.fechaTermino);
      return !isNaN(dueMs) && dueMs > now;
    });
    if (futureButNotPending.length > 0) {
      console.log(`\n   Note: ${futureButNotPending.length} activities have future dates but non-pending status (Entregado/Cancelado/etc).`);
    }
    
    exit(0);
  }

  console.log(`\n✅ VERDICT: ${newActivities.length} NEW activities detected — would trigger WhatsApp (kind: event)`);

  // Write waSeen with updated keys
  console.log('\n--- Step 6: Write waSeen with new keys ---');
  const okSeen = await fsSetDoc(token, sa.project_id, `waSeen/${PHONE}`, { ids: [...seenSet] });
  if (!okSeen) {
    console.error('FAIL  waSeen write failed');
    exit(1);
  }
  console.log(`OK    waSeen/${PHONE}: updated with ${seenSet.size} total keys`);

  // Call POST /api/wa/cycle
  console.log('\n--- Step 7: Call POST /api/wa/cycle ---');
  const cycleRes = await fetch(CYCLE_URL, {
    method: 'POST',
    headers: {
      'X-VM-Key': VM_KEY,
      'Origin': ORIGIN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({})
  });

  const cycleText = await cycleRes.text();
  let cycleData;
  try {
    cycleData = JSON.parse(cycleText);
  } catch {
    cycleData = { raw: cycleText };
  }

  if (!cycleRes.ok) {
    console.error(`FAIL  /api/wa/cycle: HTTP ${cycleRes.status}`);
    console.error(cycleText);
    exit(1);
  }

  console.log(`OK    /api/wa/cycle: HTTP ${cycleRes.status}`);
  console.log(`Queue length: ${cycleData.queue?.length || 0}`);
  
  if (cycleData.queue && cycleData.queue.length > 0) {
    for (const q of cycleData.queue) {
      console.log(`  • phone: ${q.phone}, kind: ${q.kind}, items: ${q.items?.length || 0}`);
      if (q.kind === 'event') {
        console.log(`    ✅ EVENT message queued (this is the "tareas nuevas" notification)`);
        for (const item of q.items.slice(0, 3)) {
          console.log(`      - ${item.titulo} | ${item.curso} | Vence: ${item.vence}`);
        }
      }
    }
  } else {
    console.log('  ⚠️  Queue is EMPTY — something unexpected happened');
  }

  if (cycleData.debug) {
    console.log('\n=== DEBUG from cycle ===');
    console.log(`  nowMX: ${cycleData.debug.nowMX}`);
    console.log(`  nowDay: ${cycleData.debug.nowDay}`);
    console.log(`  accounts: ${cycleData.debug.accounts}`);
    console.log(`  remindersFound: ${cycleData.debug.remindersFound}`);
    console.log(`  dataUpdatedAt: ${cycleData.debug.dataUpdatedAt}`);
    console.log(`  activitiesCount: ${cycleData.debug.activitiesCount}`);
  }

  console.log('\n=== SUCCESS ===');
  console.log(`New activities detected: ${newActivities.length}`);
  console.log(`WhatsApp event message queued: ${cycleData.queue?.some(q => q.kind === 'event') ? 'YES' : 'NO'}`);
}

main().catch(err => {
  console.error(`FAIL  Uncaught error: ${err.message}`);
  console.error(err.stack);
  exit(1);
});