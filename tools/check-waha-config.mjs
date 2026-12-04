#!/usr/bin/env node
// WAHA live config checker — verifies WAHA service and "eminus" session status
// Also validates UI config strings in dist/main.js: "Activar avisos", "onNew", "onDue"
// Run: node tools/check-waha-config.mjs

import { exit } from 'node:process';
import fs from 'fs';
import path from 'path';

const WAHA_URL = process.env.WAHA_URL || 'https://absence-pointed-loads-raymond.trycloudflare.com';
const WAHA_API_KEY = process.env.WAHA_API_KEY || '85b7e205ccf9c7097ac6c79331bcaf2d0bde9253ebb405ef';
const SESSION_NAME = 'eminus';
const MAIN_JS_PATH = path.join(process.cwd(), 'dist', 'main.js');

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(id);
  }
}

function checkMainJsString(label, searchString) {
  try {
    if (!fs.existsSync(MAIN_JS_PATH)) {
      return { status: 'GAP', label, reason: 'dist/main.js not found' };
    }
    const content = fs.readFileSync(MAIN_JS_PATH, 'utf-8');
    if (content.includes(searchString)) {
      return { status: 'OK', label };
    } else {
      return { status: 'GAP', label, reason: `string "${searchString}" not found in dist/main.js` };
    }
  } catch (e) {
    return { status: 'GAP', label, reason: `error reading dist/main.js: ${e.message}` };
  }
}

async function main() {
  let allOk = true;
  let gaps = [];

  function log(status, label) {
    console.log(`${status}  ${label}`);
  }

  // Static UI string checks (GAP-only, don't fail the overall check)
  console.log('\n=== Static UI String Checks (dist/main.js) ===');
  const uiChecks = [
    { label: 'UI string "Activar avisos"', search: 'Activar avisos' },
    { label: 'UI string "onNew"', search: 'onNew' },
    { label: 'UI string "onDue"', search: 'onDue' },
  ];

  for (const c of uiChecks) {
    const result = checkMainJsString(c.label, c.search);
    if (result.status === 'OK') {
      log('OK', result.label);
    } else {
      log('GAP', `${result.label} — ${result.reason}`);
      gaps.push(result.label);
    }
  }

  // Check 1: WAHA version endpoint
  console.log('\n=== Check 1: WAHA version endpoint ===');
  try {
    const res = await fetchWithTimeout(`${WAHA_URL}/api/version`, {
      headers: { 'X-Api-Key': WAHA_API_KEY },
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      log('OK', `GET /api/version → 200 (version: ${data.version || 'unknown'})`);
    } else {
      log('FAIL', `GET /api/version → ${res.status} ${res.statusText}`);
      allOk = false;
    }
  } catch (e) {
    if (e.code === 'ECONNREFUSED' || e.name === 'AbortError' || e.message.includes('fetch failed')) {
      log('FAIL', 'WAHA no responde — revisar ep-tunnel y servicio WAHA en la VM');
    } else {
      log('FAIL', `GET /api/version → error: ${e.message}`);
    }
    allOk = false;
  }

  // Check 2: Sessions list - eminus session exists and is WORKING/CONNECTED
  console.log('\n=== Check 2: Session "eminus" status ===');
  try {
    const res = await fetchWithTimeout(`${WAHA_URL}/api/sessions`, {
      headers: { 'X-Api-Key': WAHA_API_KEY },
    });
    if (!res.ok) {
      log('FAIL', `GET /api/sessions → ${res.status} ${res.statusText}`);
      allOk = false;
    } else {
      const sessions = await res.json().catch(() => []);
      const session = sessions.find(s => s.name === SESSION_NAME);
      if (!session) {
        log('FAIL', `Session "${SESSION_NAME}" no existe en WAHA`);
        allOk = false;
      } else {
        const state = session.status || session.state || 'unknown';
        const workingStates = ['WORKING', 'CONNECTED'];
        if (workingStates.includes(state)) {
          log('OK', `Session "${SESSION_NAME}" existe y está ${state}`);
        } else {
          log('GAP', `Session "${SESSION_NAME}" existe pero está ${state} (no WORKING/CONNECTED)`);
          gaps.push(`session-${SESSION_NAME}-state-${state}`);
        }
      }
    }
  } catch (e) {
    if (e.code === 'ECONNREFUSED' || e.name === 'AbortError' || e.message.includes('fetch failed')) {
      log('FAIL', 'WAHA no responde — revisar ep-tunnel y servicio WAHA en la VM');
    } else {
      log('FAIL', `GET /api/sessions → error: ${e.message}`);
    }
    allOk = false;
  }

  // Summary
  console.log('\n=== Summary ===');
  if (gaps.length > 0) {
    console.log(`GAPS (pending action): ${gaps.join(', ')}`);
  }
  if (allOk) {
    console.log('ALL CHECKS PASSED');
    exit(0);
  } else {
    console.log('SOME CHECKS FAILED');
    exit(1);
  }
}

main();