#!/usr/bin/env node
// Firestore smoke test — writes, reads, deletes a test document
// Usage: node tools/check-firestore.mjs [--file <service-account.json>]
// Env: FIREBASE_SERVICE_ACCOUNT (JSON string or path to file)

import { parseArgs } from 'node:util';
import { exit } from 'node:process';
import { readFileSync } from 'node:fs';
import { createSign, createVerify } from 'node:crypto';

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
Uso: node tools/check-firestore.mjs [--file <service-account.json>]

Requerido (uno de los dos):
  --file, -f              Ruta a archivo JSON de service account
  env FIREBASE_SERVICE_ACCOUNT  JSON string o ruta a archivo

Ejemplos:
  node tools/check-firestore.mjs --file ./sa.json
  FIREBASE_SERVICE_ACCOUNT="$(cat sa.json)" node tools/check-firestore.mjs
  FIREBASE_SERVICE_ACCOUNT='{"type":"service_account",...}' node tools/check-firestore.mjs
`);
  exit(values.help ? 0 : 1);
}

function loadServiceAccount() {
  const envVal = process.env.FIREBASE_SERVICE_ACCOUNT;
  const fileArg = values.file;

  if (!envVal && !fileArg) {
    console.error('FAIL: Missing credentials. Provide --file <path> or set env FIREBASE_SERVICE_ACCOUNT');
    exit(1);
  }

  let raw;
  if (fileArg) {
    try {
      raw = readFileSync(fileArg, 'utf8');
    } catch (e) {
      console.error(`FAIL: Cannot read --file "${fileArg}": ${e.message}`);
      exit(1);
    }
  } else if (envVal) {
    // If envVal looks like a file path, try to read it
    if (envVal.endsWith('.json') && !envVal.startsWith('{')) {
      try {
        raw = readFileSync(envVal, 'utf8');
      } catch {
        // Not a file, treat as JSON string
        raw = envVal;
      }
    } else {
      raw = envVal;
    }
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

async function firestoreWrite(projectId, token) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/waSmoke/test`;
  const payload = {
    fields: {
      ts: { timestampValue: new Date().toISOString() },
      ok: { booleanValue: true }
    }
  };

  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  const bodyText = await res.text();
  if (!res.ok) {
    console.error(`FAIL  write: HTTP ${res.status}`);
    console.error(bodyText);
    exit(1);
  }
  console.log('OK    write: document created');
}

async function firestoreRead(projectId, token) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/waSmoke/test`;

  const res = await fetch(url, {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${token}` }
  });

  const bodyText = await res.text();
  if (!res.ok) {
    console.error(`FAIL  read: HTTP ${res.status}`);
    console.error(bodyText);
    exit(1);
  }

  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    console.error('FAIL  read: Invalid JSON response');
    console.error(bodyText);
    exit(1);
  }

  const ok = body.fields?.ok?.booleanValue === true;
  if (!ok) {
    console.error('FAIL  read: Document missing or ok !== true');
    console.error(bodyText);
    exit(1);
  }
  console.log('OK    read: document verified');
}

async function firestoreDelete(projectId, token) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/waSmoke/test`;

  const res = await fetch(url, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` }
  });

  const bodyText = await res.text();
  if (!res.ok && res.status !== 404) {
    console.error(`FAIL  delete: HTTP ${res.status}`);
    console.error(bodyText);
    exit(1);
  }
  console.log('OK    delete: document removed');
}

async function checkWaRawCollection(projectId, token) {
  console.log('\n=== waRaw Collection Check ===\n');
  
  const phone = '5212283119258';
  const docUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/waRaw/${phone}`;
  const listUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/waRaw?pageSize=1`;

  let hasDoc = false;
  let docData = null;
  let docUpdateTime = null;

  // Try to read the specific document first
  try {
    const res = await fetch(docUrl, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}` }
    });

    if (res.ok) {
      const bodyText = await res.text();
      const body = JSON.parse(bodyText);
      hasDoc = true;
      docData = body.fields;
      docUpdateTime = body.updateTime;
      console.log(`OK    waRaw/${phone}: document exists`);
    } else if (res.status === 404) {
      console.log(`GAP   waRaw/${phone}: document not found, checking collection...`);
    } else {
      const bodyText = await res.text();
      console.error(`FAIL  waRaw/${phone}: HTTP ${res.status}`);
      console.error(bodyText);
      exit(1);
    }
  } catch (err) {
    console.error(`FAIL  waRaw/${phone}: Network error - ${err.message}`);
    exit(1);
  }

  // If specific doc not found, list collection to check for any docs
  if (!hasDoc) {
    try {
      const res = await fetch(listUrl, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${token}` }
      });

      if (res.ok) {
        const bodyText = await res.text();
        const body = JSON.parse(bodyText);
        if (body.documents && body.documents.length > 0) {
          hasDoc = true;
          const firstDoc = body.documents[0];
          docData = firstDoc.fields;
          docUpdateTime = firstDoc.updateTime;
          const docName = firstDoc.name.split('/').pop();
          console.log(`OK    waRaw/${docName}: document exists (collection has >=1 doc)`);
        } else {
          console.error('FAIL  waRaw: collection is empty (no documents)');
          exit(1);
        }
      } else {
        const bodyText = await res.text();
        console.error(`FAIL  waRaw list: HTTP ${res.status}`);
        console.error(bodyText);
        exit(1);
      }
    } catch (err) {
      console.error(`FAIL  waRaw list: Network error - ${err.message}`);
      exit(1);
    }
  }

  // Check updatedAt freshness (< 2 hours)
  const twoHoursMs = 2 * 60 * 60 * 1000;
  const now = Date.now();
  
  if (docUpdateTime) {
    const updateMs = new Date(docUpdateTime).getTime();
    const ageMs = now - updateMs;
    const ageHours = (ageMs / (1000 * 60 * 60)).toFixed(2);
    
    if (ageMs < twoHoursMs) {
      console.log(`OK    updatedAt: fresh (${ageHours}h ago)`);
    } else {
      console.log(`GAP   updatedAt: stale (${ageHours}h ago, threshold 2h)`);
    }
  } else {
    console.log('GAP   updatedAt: field missing or not set');
  }

  // Check courses and activities arrays exist
  if (docData) {
    const hasCourses = docData.courses && docData.courses.arrayValue !== undefined;
    const hasActivities = docData.activities && docData.activities.arrayValue !== undefined;
    
    if (hasCourses) {
      const courseCount = docData.courses.arrayValue?.values?.length || 0;
      console.log(`OK    courses: array exists (${courseCount} items)`);
    } else {
      console.log('GAP   courses: field missing or not an array');
    }
    
    if (hasActivities) {
      const activityCount = docData.activities.arrayValue?.values?.length || 0;
      console.log(`OK    activities: array exists (${activityCount} items)`);
    } else {
      console.log('GAP   activities: field missing or not an array');
    }
  }

  console.log('\n=== waRaw Summary ===');
  exit(0);
}

async function main() {
  console.log('=== Firestore Smoke Test ===\n');

  const sa = loadServiceAccount();
  console.log(`Project: ${sa.project_id}`);
  console.log(`Client:  ${sa.client_email}\n`);

  console.log('--- Step 1: Get OAuth2 access token ---');
  const token = await getAccessToken(sa);

  console.log('\n--- Step 2: Write test document ---');
  await firestoreWrite(sa.project_id, token);

  console.log('\n--- Step 3: Read test document ---');
  await firestoreRead(sa.project_id, token);

  console.log('\n--- Step 4: Delete test document ---');
  await firestoreDelete(sa.project_id, token);

  console.log('\n=== ALL STEPS PASSED ===');
  
  console.log('\n--- Step 5: waRaw Collection Check ---');
  await checkWaRawCollection(sa.project_id, token);
}

main().catch(err => {
  console.error(`FAIL  Uncaught error: ${err.message}`);
  exit(1);
});