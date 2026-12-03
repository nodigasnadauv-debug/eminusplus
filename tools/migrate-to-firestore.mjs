#!/usr/bin/env node
// Migration script: Upstash Redis → Firestore
// Usage:
//   node tools/migrate-to-firestore.mjs --dry-run   (default, shows what would migrate)
//   node tools/migrate-to-firestore.mjs --apply     (actually writes to Firestore)
//   node tools/migrate-to-firestore.mjs --help      (shows this help)

import { parseArgs } from 'node:util';
import { exit } from 'node:process';
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'dry-run': { type: 'boolean', default: true },
    apply: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  },
  allowPositionals: true
});

function printUsageAndExit(code = 1) {
  console.error(`
Uso: node tools/migrate-to-firestore.mjs [--dry-run|--apply] [--help]

Modos:
  --dry-run    (default) Lista lo que se migraría sin escribir en Firestore
  --apply      Escribe realmente en Firestore
  --help, -h   Muestra esta ayuda

Variables de entorno requeridas:
  UPSTASH_REDIS_REST_URL       URL REST de Upstash Redis
  UPSTASH_REDIS_REST_TOKEN     Token de autenticación Upstash
  FIREBASE_SERVICE_ACCOUNT     JSON de la service account de Firebase (string o ruta a archivo)

Ejemplos:
  node tools/migrate-to-firestore.mjs --dry-run
  node tools/migrate-to-firestore.mjs --apply
`);
  exit(code);
}

if (values.help || positionals.length > 0) {
  printUsageAndExit(values.help ? 0 : 1);
}

const dryRun = !values.apply;
const apply = values.apply === true;

const upstashUrl = process.env.UPSTASH_REDIS_REST_URL;
const upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN;
const firebaseSaEnv = process.env.FIREBASE_SERVICE_ACCOUNT;

if (!upstashUrl || !upstashToken) {
  console.error('Error: UPSTASH_REDIS_REST_URL y UPSTASH_REDIS_REST_TOKEN son requeridos');
  exit(1);
}

if (!firebaseSaEnv) {
  console.error('Error: FIREBASE_SERVICE_ACCOUNT es requerido (JSON string o ruta a archivo)');
  exit(1);
}

let firebaseSA;
try {
  if (firebaseSaEnv.trim().startsWith('{')) {
    firebaseSA = JSON.parse(firebaseSaEnv);
  } else {
    firebaseSA = JSON.parse(readFileSync(firebaseSaEnv, 'utf8'));
  }
} catch (e) {
  console.error(`Error parseando FIREBASE_SERVICE_ACCOUNT: ${e.message}`);
  exit(1);
}

const projectId = firebaseSA.project_id;
const clientEmail = firebaseSA.client_email;
const privateKey = firebaseSA.private_key;

if (!projectId || !clientEmail || !privateKey) {
  console.error('Error: Service account inválido (falta project_id, client_email o private_key)');
  exit(1);
}

const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;

let accessToken = null;
let tokenExpiresAt = 0;

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (accessToken && now < tokenExpiresAt - 60) return accessToken;

  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  };

  const b64Header = Buffer.from(JSON.stringify(header)).toString('base64url');
  const b64Claim = Buffer.from(JSON.stringify(claim)).toString('base64url');
  const signingInput = `${b64Header}.${b64Claim}`;

  const sign = createSign('RSA-SHA256');
  sign.update(signingInput);
  sign.end();
  const signature = sign.sign(privateKey, 'base64url');

  const jwt = `${signingInput}.${signature}`;

  const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });

  if (!tokenResp.ok) {
    const errText = await tokenResp.text().catch(() => '');
    throw new Error(`Token exchange failed: ${tokenResp.status} ${errText}`);
  }

  const tokenData = await tokenResp.json();
  accessToken = tokenData.access_token;
  tokenExpiresAt = now + (tokenData.expires_in || 3600);
  return accessToken;
}

async function upstashGet(key) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${upstashUrl}/get/${encodeURIComponent(key)}`, {
      headers: { 'Authorization': `Bearer ${upstashToken}` },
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

async function upstashSMembers(key) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${upstashUrl}/smembers/${encodeURIComponent(key)}`, {
      headers: { 'Authorization': `Bearer ${upstashToken}` },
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

async function firestoreSet(collection, docId, data) {
  const token = await getAccessToken();
  const url = `${FIRESTORE_BASE}/${collection}/${docId}`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(url, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      // Firestore REST espera { fields: { campo: <valor> } } — NO { fields: { mapValue... } }
      body: JSON.stringify({ fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toFirestoreValue(v)])) }),
      signal: controller.signal
    });
    clearTimeout(t);
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Firestore write failed: ${resp.status} ${errText}`);
    }
    return true;
  } catch (e) {
    clearTimeout(t);
    throw e;
  }
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'number') return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFirestoreValue) } };
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { nullValue: null };
}

function parseJSONSafe(str) {
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

async function main() {
  console.log(`=== Migración Upstash → Firestore (${dryRun ? 'DRY-RUN' : 'APPLY'}) ===`);
  console.log(`Proyecto: ${projectId}`);
  console.log('');

  const stats = {
    waAccts: { migrated: 0, skipped: 0 },
    waSeen: { migrated: 0, skipped: 0 },
    waRems: { migrated: 0, skipped: 0 },
    waConfig: { migrated: 0, skipped: 0 }
  };

  // 1. Migrar wa:accts → waAccts/<phone>
  console.log('--- wa:accts → waAccts ---');
  const phones = await upstashSMembers('wa:accts');
  for (const phone of phones) {
    const acct = await upstashGet(`wa:acct:${phone}`);
    if (!acct) {
      stats.waAccts.skipped++;
      continue;
    }
    const parsed = parseJSONSafe(acct);
    if (!parsed) {
      stats.waAccts.skipped++;
      continue;
    }
    console.log(`  ${phone}: ${dryRun ? '[dry-run] ' : ''}migrar`);
    if (!dryRun) {
      try {
        await firestoreSet('waAccts', phone, parsed);
        stats.waAccts.migrated++;
      } catch (e) {
        console.error(`    Error: ${e.message}`);
        stats.waAccts.skipped++;
      }
    } else {
      stats.waAccts.migrated++;
    }
  }

  // 2. Migrar wa:seen:<phone> → waSeen/<phone>
  console.log('--- wa:seen:<phone> → waSeen ---');
  for (const phone of phones) {
    const seenKey = `wa:seen:${phone}`;
    const seenMembers = await upstashSMembers(seenKey);
    if (!seenMembers.length) {
      stats.waSeen.skipped++;
      continue;
    }
    console.log(`  ${phone}: ${seenMembers.length} entradas ${dryRun ? '[dry-run] ' : ''}migrar`);
    if (!dryRun) {
      try {
        await firestoreSet('waSeen', phone, { keys: seenMembers, updatedAt: Date.now() });
        stats.waSeen.migrated++;
      } catch (e) {
        console.error(`    Error: ${e.message}`);
        stats.waSeen.skipped++;
      }
    } else {
      stats.waSeen.migrated++;
    }
  }

  // 3. Migrar wa:rem:<phone>:<id> → waRems/<phone>_<id>
  console.log('--- wa:rem:<phone>:<id> → waRems ---');
  for (const phone of phones) {
    const remSetKey = `wa:rem:${phone}`;
    const remIds = await upstashSMembers(remSetKey);
    for (const remId of remIds) {
      const rem = await upstashGet(`${remSetKey}:${remId}`);
      if (!rem) {
        stats.waRems.skipped++;
        continue;
      }
      const parsed = parseJSONSafe(rem);
      if (!parsed) {
        stats.waRems.skipped++;
        continue;
      }
      const docId = `${phone}_${remId}`;
      console.log(`  ${docId}: ${dryRun ? '[dry-run] ' : ''}migrar`);
      if (!dryRun) {
        try {
          await firestoreSet('waRems', docId, parsed);
          stats.waRems.migrated++;
        } catch (e) {
          console.error(`    Error: ${e.message}`);
          stats.waRems.skipped++;
        }
      } else {
        stats.waRems.migrated++;
      }
    }
  }

  // 4. Migrar wa:tunnel:url → waConfig/tunnel
  console.log('--- wa:tunnel:url → waConfig/tunnel ---');
  const tunnelUrl = await upstashGet('wa:tunnel:url');
  if (tunnelUrl) {
    console.log(`  tunnel: ${dryRun ? '[dry-run] ' : ''}migrar`);
    if (!dryRun) {
      try {
        await firestoreSet('waConfig', 'tunnel', { url: tunnelUrl, updatedAt: Date.now() });
        stats.waConfig.migrated++;
      } catch (e) {
        console.error(`    Error: ${e.message}`);
        stats.waConfig.skipped++;
      }
    } else {
      stats.waConfig.migrated++;
    }
  } else {
    stats.waConfig.skipped++;
  }

  // 5. Migrar wa:lastcycle → waConfig/lastcycle
  console.log('--- wa:lastcycle → waConfig/lastcycle ---');
  const lastCycle = await upstashGet('wa:lastcycle');
  if (lastCycle) {
    const parsed = parseJSONSafe(lastCycle);
    if (parsed) {
      console.log(`  lastcycle: ${dryRun ? '[dry-run] ' : ''}migrar`);
      if (!dryRun) {
        try {
          await firestoreSet('waConfig', 'lastcycle', parsed);
          stats.waConfig.migrated++;
        } catch (e) {
          console.error(`    Error: ${e.message}`);
          stats.waConfig.skipped++;
        }
      } else {
        stats.waConfig.migrated++;
      }
    } else {
      stats.waConfig.skipped++;
    }
  } else {
    stats.waConfig.skipped++;
  }

  // Resumen
  console.log('');
  console.log('=== RESUMEN ===');
  for (const [coll, s] of Object.entries(stats)) {
    console.log(`  ${coll}: ${s.migrated} migrados, ${s.skipped} omitidos`);
  }
  console.log('');
  if (dryRun) {
    console.log('DRY-RUN completado. Ejecuta con --apply para escribir en Firestore.');
  } else {
    console.log('Migración completada.');
  }
}

main().catch(e => {
  console.error(`Error fatal: ${e.message}`);
  exit(1);
});