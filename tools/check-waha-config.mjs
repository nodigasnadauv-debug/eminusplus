#!/usr/bin/env node
// WAHA config verification — unified flow design (D01/D02/D03)
// Verifies dist/main.js matches the expected WAHA config shape and UI bindings.
// Run: node tools/check-waha-config.mjs

import { readFileSync } from 'node:fs';
import { exit } from 'node:process';

const FILE = 'dist/main.js';

function main() {
  let content;
  try {
    content = readFileSync(FILE, 'utf8');
  } catch (e) {
    console.error(`FAIL: Cannot read ${FILE}: ${e.message}`);
    exit(1);
  }

  let allOk = true;
  let gaps = [];

  function check(label, regex, shouldExist = true, isGap = false) {
    const ok = regex.test(content);
    const status = ok ? 'OK' : (isGap ? 'GAP' : 'FAIL');
    console.log(`${status}  ${label}`);
    if (!ok) {
      if (isGap) gaps.push(label);
      else allOk = false;
    }
    return ok;
  }

  function checkForbidden(label, regex) {
    const ok = !regex.test(content);
    const status = ok ? 'OK' : 'FAIL';
    console.log(`${status}  NO ${label} (forbidden)`);
    if (!ok) allOk = false;
    return ok;
  }

  // Check 1: EP_DEFAULT_CONFIG.waha with NEW required defaults (onNew:false, onDue:false)
  console.log('\n=== Check 1: EP_DEFAULT_CONFIG.waha new required defaults ===');
  const wahaNewDefaults = {
    "onNew:false": /waha:\s*\{[^}]*onNew\s*:\s*false/,
    "onDue:false": /waha:\s*\{[^}]*onDue\s*:\s*false/,
    "phone:''": /waha:\s*\{[^}]*phone\s*:\s*['"]['"]/,
  };

  for (const [label, regex] of Object.entries(wahaNewDefaults)) {
    check(label, regex);
  }

  // Check 2: Notification UI bindings — unified flow (chips + steps, no master toggle)
  console.log('\n=== Check 2: Notification UI bindings (unified flow) ===');

  // Required: data-waha-field="phone" (only phone field remains)
  check('data-waha-field="phone" exists', /data-waha-field=["']phone["']/);

  // Forbidden in UI: old master toggle waha.enabled (removed by U01)
  checkForbidden('data-ntf-toggle="waha.enabled"', /data-ntf-toggle=["']waha\.enabled["']/);

  // Forbidden in UI: url, key, session fields (from old design)
  checkForbidden('data-waha-field="url"', /data-waha-field=["']url["']/);
  checkForbidden('data-waha-field="key"', /data-waha-field=["']key["']/);
  checkForbidden('data-waha-field="session"', /data-waha-field=["']session["']/);

  // Required: chip marker for the two modes
  check('ep-wa-chip marker exists', /ep-wa-chip/);

  // Check 3: Required DOM elements and step texts (unified flow)
  console.log('\n=== Check 3: Required DOM elements & step texts (unified flow) ===');
  check('id="ep-notif-wa-status" exists', /id=["']ep-notif-wa-status["']/);
  check('id="ep-wa-account-status" exists', /id=["']ep-wa-account-status["']/);
  check('"Enviarme el código" text exists', /Enviarme el c[oó]digo/);
  check('"Verificar" text exists', /\bVerificar\b/);
  check('"Activar avisos" text exists', /Activar avisos/);
  check('"Desactivar" text exists', /\bDesactivar\b/);
  check('"Tareas nuevas" text exists', /Tareas nuevas/);
  check('"Recordatorios" text exists', /Recordatorios/);

  // Check 4: Forbidden scheduling UI & legacy labels (old design)
  console.log('\n=== Check 4: Forbidden scheduling UI & legacy labels ===');
  checkForbidden('data-wa-sched attribute', /data-wa-sched\s*=/);
  checkForbidden('data-wa-sched="days"', /data-wa-sched=["']days["']/);
  checkForbidden('"Resumen diario" text', /Resumen diario/);
  checkForbidden('"servidor" text in WAHA section', /data-waha-field=["']url["'][\s\S]{0,100}servidor|servidor[\s\S]{0,100}data-waha-field=["']url["']/i);
  checkForbidden('"WAHA" visible text in WAHA section', /\bWAHA\b/);

  // Check 5: Phone input format validation (F25)
  console.log('\n=== Check 5: Phone input format (10 digits, numeric) ===');
  check('Phone input has maxLength="10" (or maxlength)', /(?:maxLength|maxlength)\s*=\s*["']10["']/);
  const hasInputModeNumeric = /inputMode\s*=\s*["']numeric["']/.test(content);
  const hasTypeTel = /type\s*=\s*["']tel["']/.test(content);
  check('Phone input has inputMode="numeric" or type="tel"', new RegExp(hasInputModeNumeric || hasTypeTel ? '' : 'a^'));

  // Check 6: Old design elements that MUST NOT be required (removed by D01)
  console.log('\n=== Check 6: Old design elements removed (must be absent) ===');
  checkForbidden('data-ntf-toggle="waha.onNew"', /data-ntf-toggle=["']waha\.onNew["']/);
  checkForbidden('data-ntf-toggle="waha.onDue"', /data-ntf-toggle=["']waha\.onDue["']/);
  checkForbidden('id="ep-wa-account-register"', /id=["']ep-wa-account-register["']/);

  // Summary
  console.log('\n=== Summary ===');
  if (gaps.length > 0) {
    console.log(`GAPS (pending work): ${gaps.join(', ')}`);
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