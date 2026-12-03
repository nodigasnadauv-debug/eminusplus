#!/usr/bin/env node
// WAHA config verification — U06 (updated for two-mode design, no programming)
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

  // Check 1: EP_DEFAULT_CONFIG.waha has NEW required defaults (onNew:false, onDue:false)
  // Legacy fields (enabled, url, key, session) may still exist but are not required by new design
  console.log('\n=== Check 1: EP_DEFAULT_CONFIG.waha new required defaults ===');
  const wahaNewDefaults = {
    "onNew:false": /waha:\s*\{[^}]*onNew\s*:\s*false/,
    "onDue:false": /waha:\s*\{[^}]*onDue\s*:\s*false/,
    "phone:''": /waha:\s*\{[^}]*phone\s*:\s*['"]['"]/,
  };

  for (const [label, regex] of Object.entries(wahaNewDefaults)) {
    check(label, regex);
  }

  // Check 2: Notification UI bindings — new design (two modes, no master toggle)
  console.log('\n=== Check 2: Notification UI bindings (new design) ===');

  // Required: data-waha-field="phone" (only phone field remains in new design)
  check('data-waha-field="phone" exists', /data-waha-field=["']phone["']/);

  // Required: data-ntf-toggle="waha.onNew" and "waha.onDue" (two modes)
  check('data-ntf-toggle="waha.onNew" exists', /data-ntf-toggle=["']waha\.onNew["']/);
  check('data-ntf-toggle="waha.onDue" exists', /data-ntf-toggle=["']waha\.onDue["']/);

  // Forbidden in UI: old master toggle waha.enabled (removed by U01)
  checkForbidden('data-ntf-toggle="waha.enabled"', /data-ntf-toggle=["']waha\.enabled["']/);

  // Forbidden in UI: url, key, session fields (from old design)
  checkForbidden('data-waha-field="url"', /data-waha-field=["']url["']/);
  checkForbidden('data-waha-field="key"', /data-waha-field=["']key["']/);
  checkForbidden('data-waha-field="session"', /data-waha-field=["']session["']/);

  // Check 3: Required DOM elements and text labels
  console.log('\n=== Check 3: Required DOM elements & labels ===');
  check('id="ep-notif-wa-status" exists', /id=["']ep-notif-wa-status["']/);
  check('"Enviarme el código" text exists', /Enviarme el c[oó]digo/);
  check('"Verificar" text exists', /\bVerificar\b/);
  check('"Probar WhatsApp" text exists', /Probar WhatsApp/);

  // Check 4: Account registration UI (may be GAP if U01/U02 not landed)
  console.log('\n=== Check 4: Account registration UI (U01/U02) ===');
  check('id="ep-wa-account-register" exists', /id=["']ep-wa-account-register["']/, true, true);
  check('id="ep-wa-account-status" exists', /id=["']ep-wa-account-status["']/, true, true);
  check('"Quitar registro" text exists', /Quitar registro/, true, true);

  // Check 5: Forbidden scheduling UI (old design)
  console.log('\n=== Check 5: Forbidden scheduling UI (old design) ===');
  checkForbidden('data-wa-sched="time"', /data-wa-sched=["']time["']/);
  checkForbidden('data-wa-sched="days"', /data-wa-sched=["']days["']/);
  checkForbidden('"Resumen diario" text', /Resumen diario/);

  // Check 6: Phone input format validation (F25)
  console.log('\n=== Check 6: Phone input format (10 digits) ===');
  check('Phone input has maxLength="10" (or maxlength)', /(?:maxLength|maxlength)\s*=\s*["']10["']/);
  const hasInputModeNumeric = /inputMode\s*=\s*["']numeric["']/.test(content);
  const hasTypeTel = /type\s*=\s*["']tel["']/.test(content);
  check('Phone input has inputMode="numeric" or type="tel"', new RegExp(hasInputModeNumeric || hasTypeTel ? '' : 'a^'));
  check('"10 dígitos" label/help exists in WAHA section', /10\s*d[ií]gitos/i);

  // Summary
  console.log('\n=== Summary ===');
  if (gaps.length > 0) {
    console.log(`GAPS (U01/U02 pending): ${gaps.join(', ')}`);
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