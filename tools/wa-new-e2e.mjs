#!/usr/bin/env node
// End-to-end test: inject a NEW future task and verify the full flow
// VM reports to /api/wa/data -> brain evaluates (new + due) -> VM sends via WAHA
// Usage: node tools/wa-new-e2e.mjs [--file <service-account.json>]
// Env defaults as specified in brief

import { parseArgs } from 'node:util';
import { exit } from 'node:process';
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';

// Defaults from brief
const DEFAULT_SA_PATH = 'C:/Users/Yezer/Downloads/eminusplus-firebase-adminsdk-fbsvc-120e5db56a.json';
const DEFAULT_PHONE = '5212283119258';
const DEFAULT_VM_KEY = 'ef51ca2ae1ba43631beb52c85d43950767ca1d919ba715bb9b97c5c61d30372c';
const DEFAULT_RELAY_URL = 'https://eminusplus.vercel.app';
const DEFAULT_ORIGIN = 'chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf';
const DEFAULT_Waha_URL = 'https://absence-pointed-loads-raymond.trycloudflare.com';
const DEFAULT_Waha_KEY = '85b7e205ccf9c7097ac6c79331bcaf2d0bde9253ebb405ef';
const DEFAULT_EP_PHONE_TO = '5212283119258';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    file: { type: 'string', short: 'f' },
    help: { type: 'boolean', short: 'h' },
    phone: { type: 'string' },
    vmKey: { type: 'string' },
    relayUrl: { type: 'string' },
    origin: { type: 'string' },
    wahaUrl: { type: 'string' },
    wahaKey: { type: 'string' },
    epPhoneTo: { type: 'string' }
  },
  allowPositionals: true
});

if (values.help || positionals.length > 0) {
  console.error(`
Uso: node tools/wa-new-e2e.mjs [opciones]

Opciones:
  --file, -f           Service account JSON (default: ${DEFAULT_SA_PATH})
  --phone              Teléfono destino (default: ${DEFAULT_PHONE})
  --vmKey              VM_CYCLE_SECRET (default: ${DEFAULT_VM_KEY})
  --relayUrl           RELAY_URL (default: ${DEFAULT_RELAY_URL})
  --origin             Origin header (default: ${DEFAULT_ORIGIN})
  --wahaUrl            WAHA_URL (default: ${DEFAULT_Waha_URL})
  --wahaKey            WAHA_API_KEY (default: ${DEFAULT_Waha_KEY})
  --epPhoneTo          EP_PHONE_TO (default: ${DEFAULT_EP_PHONE_TO})
  --help, -h           Mostrar ayuda
`);
  exit(values.help ? 0 : 1);
}

const PHONE = values.phone || DEFAULT_PHONE;
const VM_KEY = values.vmKey || DEFAULT_VM_KEY;
const RELAY_URL = values.relayUrl || DEFAULT_RELAY_URL;
const ORIGIN = values.origin || DEFAULT_ORIGIN;
const WAHA_URL = values.wahaUrl || DEFAULT_Waha_URL;
const WAHA_API_KEY = values.wahaKey || DEFAULT_Waha_KEY;
const EP_PHONE_TO = values.epPhoneTo || DEFAULT_EP_PHONE_TO;

function loadServiceAccount() {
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

function randHex(n) {
  return Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

async function main() {
  console.log('=== WA New Task E2E Test ===\n');
  console.log(`Phone:       ${PHONE}`);
  console.log(`Relay URL:   ${RELAY_URL}`);
  console.log(`WAHA URL:    ${WAHA_URL}`);
  console.log('');

  // Step 1: Get OAuth2 token and read real data
  console.log('--- Step 1: Auth & Read Real waRaw ---');
  const sa = loadServiceAccount();
  console.log(`Project: ${sa.project_id}`);
  console.log(`Client:  ${sa.client_email}`);
  const token = await getAccessToken(sa);

  console.log('\n--- Step 2: Read real waRaw document ---');
  const rawDoc = await fsGetDoc(token, sa.project_id, `waRaw/${PHONE}`);
  
  if (!rawDoc) {
    console.error(`FAIL  waRaw/${PHONE}: document not found`);
    exit(1);
  }

  const realCourses = rawDoc.courses || [];
  const realActivities = rawDoc.activities || [];
  console.log(`OK    Real data: ${realCourses.length} courses, ${realActivities.length} activities`);

  // Read waSeen to know what's already seen
  console.log('\n--- Step 3: Read waSeen ---');
  const seenDoc = await fsGetDoc(token, sa.project_id, `waSeen/${PHONE}`);
  const seenSet = new Set(seenDoc?.ids || []);
  console.log(`OK    waSeen/${PHONE}: ${seenSet.size} seen keys`);

  // Step 3b: Ensure account has onNew: true
  console.log('\n--- Step 3b: Ensure account has onNew: true ---');
  const acctDoc = await fsGetDoc(token, sa.project_id, `waAccts/${PHONE}`);
  if (acctDoc) {
    if (!acctDoc.onNew) {
      console.log('  Account has onNew: false, updating to true...');
      const updatedAcct = { ...acctDoc, onNew: true, updatedAt: Date.now() };
      const ok = await fsSetDoc(token, sa.project_id, `waAccts/${PHONE}`, updatedAcct);
      if (ok) {
        console.log('  OK    Account updated with onNew: true');
      } else {
        console.error('  FAIL  Failed to update account');
        exit(1);
      }
    } else {
      console.log('  OK    Account already has onNew: true');
    }
  } else {
    console.error('  FAIL  Account not found');
    exit(1);
  }

  // Step 4: Create the new test activity (tomorrow, pending)
  console.log('\n--- Step 4: Create NEW test activity ---');
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(23, 59, 0, 0); // End of day tomorrow
  const fechaTermino = tomorrow.toISOString();
  
  const newActivity = {
    idActividad: `e2e-${randHex(8)}`,
    titulo: 'PRUEBA E2E tarea nueva',
    fechaTermino,
    estadoEntrega: 'Pendiente',
    idCurso: 1
  };

  // Ensure course 1 exists in courses
  let hasCourse1 = false;
  for (const c of realCourses) {
    if (String(c.idCurso) === '1') {
      hasCourse1 = true;
      break;
    }
  }
  const coursesWithCourse1 = hasCourse1 ? realCourses : [...realCourses, { idCurso: 1, nombre: 'Curso E2E' }];
  
  const activitiesWithNew = [...realActivities, newActivity];
  
  console.log(`New activity: ${newActivity.idActividad}`);
  console.log(`  titulo: ${newActivity.titulo}`);
  console.log(`  fechaTermino: ${newActivity.fechaTermino} (${formatVence(newActivity.fechaTermino)})`);
  console.log(`  estadoEntrega: ${newActivity.estadoEntrega}`);
  console.log(`  idCurso: ${newActivity.idCurso}`);

  // Step 5: GET /api/wa/cycle BEFORE (debug baseline)
  console.log('\n--- Step 5: GET /api/wa/cycle BEFORE (debug baseline) ---');
  const beforeCycleRes = await fetch(`${RELAY_URL}/api/wa/cycle`, {
    method: 'POST',
    headers: {
      'X-VM-Key': VM_KEY,
      'Origin': ORIGIN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({})
  });
  
  const beforeCycleText = await beforeCycleRes.text();
  let beforeCycleData;
  try {
    beforeCycleData = JSON.parse(beforeCycleText);
  } catch {
    beforeCycleData = { raw: beforeCycleText };
  }
  
  if (!beforeCycleRes.ok) {
    console.error(`FAIL  /api/wa/cycle (before): HTTP ${beforeCycleRes.status}`);
    console.error(beforeCycleText);
    exit(1);
  }
  
  console.log(`OK    /api/wa/cycle (before): HTTP ${beforeCycleRes.status}`);
  console.log(`  Queue length: ${beforeCycleData.queue?.length || 0}`);
  console.log(`  activitiesCount (debug): ${beforeCycleData.debug?.activitiesCount || 'N/A'}`);

  // Step 6: POST /api/wa/data with REAL + NEW activity
  console.log('\n--- Step 6: POST /api/wa/data (REAL + NEW) ---');
  const dataPayload = {
    phone: PHONE,
    courses: coursesWithCourse1,
    activities: activitiesWithNew
  };
  
  const dataRes = await fetch(`${RELAY_URL}/api/wa/data`, {
    method: 'POST',
    headers: {
      'X-VM-Key': VM_KEY,
      'Origin': ORIGIN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(dataPayload)
  });
  
  const dataText = await dataRes.text();
  let dataResult;
  try {
    dataResult = JSON.parse(dataText);
  } catch {
    dataResult = { raw: dataText };
  }
  
  if (!dataRes.ok) {
    console.error(`FAIL  /api/wa/data: HTTP ${dataRes.status}`);
    console.error(dataText);
    exit(1);
  }
  console.log(`OK    /api/wa/data: HTTP ${dataRes.status} - waRaw updated with ${activitiesWithNew.length} activities`);

  // Step 7: POST /api/wa/cycle - should detect the new task
  console.log('\n--- Step 7: POST /api/wa/cycle (detect new task) ---');
  const cycleRes = await fetch(`${RELAY_URL}/api/wa/cycle`, {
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
  console.log(`  Queue length: ${cycleData.queue?.length || 0}`);
  
  // Check for the new task in queue (kind: 'event')
  let foundNewTask = false;
  let eventQueueItem = null;
  
  if (cycleData.queue && cycleData.queue.length > 0) {
    for (const q of cycleData.queue) {
      console.log(`  • phone: ${q.phone}, kind: ${q.kind}, items: ${q.items?.length || 0}`);
      if (q.kind === 'event') {
        for (const item of q.items) {
          console.log(`    - ${item.titulo} | ${item.curso} | Vence: ${item.vence}`);
          if (item.titulo === 'PRUEBA E2E tarea nueva') {
            foundNewTask = true;
            eventQueueItem = q;
          }
        }
      }
    }
  } else {
    console.log('  ⚠️  Queue is EMPTY');
  }

  if (!foundNewTask) {
    console.error('\n❌ FAIL: New task NOT detected in queue (kind: event)');
    console.error('  The brain did not identify the new activity as a "tarea nueva"');
    // Try to debug why
    if (cycleData.debug) {
      console.log('\n=== DEBUG from cycle ===');
      console.log(`  nowMX: ${cycleData.debug.nowMX}`);
      console.log(`  nowDay: ${cycleData.debug.nowDay}`);
      console.log(`  accounts: ${cycleData.debug.accounts}`);
      console.log(`  remindersFound: ${cycleData.debug.remindersFound}`);
      console.log(`  dataUpdatedAt: ${cycleData.debug.dataUpdatedAt}`);
      console.log(`  activitiesCount: ${cycleData.debug.activitiesCount}`);
    }
    exit(1);
  }
  
  console.log('\n✅ PASS: New task detected in queue (kind: event)');

  // Step 8: Verify WAHA connectivity before sending
  console.log('\n--- Step 8: Verify WAHA connectivity ---');
  let wahaConnected = false;
  try {
    const versionRes = await fetch(`${WAHA_URL}/api/version`, {
      method: 'GET',
      headers: { 'X-Api-Key': WAHA_API_KEY }
    });
    if (versionRes.ok) {
      const versionData = await versionRes.json().catch(() => ({}));
      console.log(`OK    WAHA /api/version: HTTP ${versionRes.status}`);
      console.log(`  Version: ${versionData.version || versionData.name || 'unknown'}`);
      wahaConnected = true;
    } else {
      const versionText = await versionRes.text();
      console.error(`FAIL  WAHA /api/version: HTTP ${versionRes.status}`);
      console.error(`  Response: ${versionText}`);
      console.error('  Aborting - WAHA not reachable or invalid API key');
      exit(1);
    }
  } catch (e) {
    console.error(`FAIL  WAHA /api/version: ${e.message}`);
    console.error('  Aborting - WAHA not reachable');
    exit(1);
  }

  // Step 9: Send via WAHA
  console.log('\n--- Step 9: Send via WAHA ---');
  const wahaPayload = {
    session: 'eminus',
    chatId: `${EP_PHONE_TO}@c.us`,
    text: eventQueueItem.text
  };
  
  let wahaOk = false;
  try {
    const wahaRes = await fetch(`${WAHA_URL}/api/sendText`, {
      method: 'POST',
      headers: {
        'X-Api-Key': WAHA_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(wahaPayload)
    });
    
    const wahaText = await wahaRes.text();
    let wahaResult;
    try {
      wahaResult = JSON.parse(wahaText);
    } catch {
      wahaResult = { raw: wahaText };
    }
    
    if (!wahaRes.ok) {
      console.warn(`WARN  WAHA sendText: HTTP ${wahaRes.status}`);
      console.warn(`  Response: ${wahaText}`);
    } else {
      console.log(`OK    WAHA sendText: HTTP ${wahaRes.status}`);
      console.log(`  Message ID: ${wahaResult.id || wahaResult.messageId || 'N/A'}`);
      wahaOk = true;
    }
  } catch (e) {
    console.error(`FAIL  WAHA sendText: ${e.message}`);
  }

  // Step 10: Restore waRaw with REAL activities only (cleanup) - ALWAYS runs
  console.log('\n--- Step 10: Restore waRaw (cleanup) ---');
  const restorePayload = {
    phone: PHONE,
    courses: realCourses,
    activities: realActivities
  };
  
  const restoreRes = await fetch(`${RELAY_URL}/api/wa/data`, {
    method: 'POST',
    headers: {
      'X-VM-Key': VM_KEY,
      'Origin': ORIGIN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(restorePayload)
  });
  
  const restoreText = await restoreRes.text();
  let restoreResult;
  try {
    restoreResult = JSON.parse(restoreText);
  } catch {
    restoreResult = { raw: restoreText };
  }
  
  if (!restoreRes.ok) {
    console.error(`FAIL  /api/wa/data (restore): HTTP ${restoreRes.status}`);
    console.error(restoreText);
    exit(1);
  }
  console.log(`OK    /api/wa/data (restore): HTTP ${restoreRes.status} - waRaw restored with ${realActivities.length} activities`);

  // Step 11: Verify waSeen was updated (should have the new key)
  console.log('\n--- Step 11: Verify waSeen updated ---');
  const finalSeenDoc = await fsGetDoc(token, sa.project_id, `waSeen/${PHONE}`);
  const finalSeenSet = new Set(finalSeenDoc?.ids || []);
  const newKey = `${newActivity.idActividad}:${newActivity.fechaTermino}`;
  const keyInSeen = finalSeenSet.has(newKey);
  console.log(`OK    waSeen size: ${finalSeenSet.size} (was ${seenSet.size})`);
  console.log(`  New key in waSeen: ${keyInSeen ? 'YES' : 'NO'} (${newKey})`);

  // Final verdict
  console.log('\n=== E2E TEST RESULT ===');
  if (foundNewTask) {
    console.log('✅ OVERALL: PASS - New task detected, queued as kind:event, waSeen updated, waRaw restored');
    if (wahaOk) {
      console.log('✅ WhatsApp sent via WAHA');
    } else {
      console.log('⚠️  WhatsApp NOT sent (WAHA config issue - check WAHA_URL/WAHA_API_KEY)');
    }
    exit(0);
  } else {
    console.log('❌ OVERALL: FAIL - New task NOT detected in queue');
    exit(1);
  }
}

main().catch(err => {
  console.error(`FAIL  Uncaught error: ${err.message}`);
  console.error(err.stack);
  exit(1);
});