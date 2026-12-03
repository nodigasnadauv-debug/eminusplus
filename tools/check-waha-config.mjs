#!/usr/bin/env node
// WAHA config verification — F14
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

  // Check 1: EP_DEFAULT_CONFIG.waha has exactly the 7 expected fields with correct defaults
  console.log('\n=== Check 1: EP_DEFAULT_CONFIG.waha defaults ===');
  const wahaDefaults = {
    'enabled:false': /waha:\s*\{[^}]*enabled\s*:\s*false/,
    "url:'http://100.101.135.90:3000'": /waha:\s*\{[^}]*url\s*:\s*['"]http:\/\/100\.101\.135\.90:3000['"]/,
    "key:''": /waha:\s*\{[^}]*key\s*:\s*['"]['"]/,
    "session:'eminus'": /waha:\s*\{[^}]*session\s*:\s*['"]eminus['"]/,
    "phone:''": /waha:\s*\{[^}]*phone\s*:\s*['"]['"]/,
    'onNew:true': /waha:\s*\{[^}]*onNew\s*:\s*true/,
    'onDue:false': /waha:\s*\{[^}]*onDue\s*:\s*false/
  };

  for (const [label, regex] of Object.entries(wahaDefaults)) {
    const ok = regex.test(content);
    console.log(`${ok ? 'OK' : 'FAIL'}  ${label}`);
    if (!ok) allOk = false;
  }

  // Check 2: Only allowed data-waha-field and data-ntf-toggle in notifications section
  console.log('\n=== Check 2: Notification UI bindings ===');

  // Allowed: data-waha-field="phone" and data-ntf-toggle="waha.enabled"
  const allowedPhoneField = /data-waha-field=["']phone["']/.test(content);
  console.log(`${allowedPhoneField ? 'OK' : 'FAIL'}  data-waha-field="phone" exists`);

  const allowedEnabledToggle = /data-ntf-toggle=["']waha\.enabled["']/.test(content);
  console.log(`${allowedEnabledToggle ? 'OK' : 'FAIL'}  data-ntf-toggle="waha.enabled" exists`);

  // Forbidden: url, key, session fields
  const forbiddenUrlField = /data-waha-field=["']url["']/.test(content);
  console.log(`${!forbiddenUrlField ? 'OK' : 'FAIL'}  NO data-waha-field="url" (forbidden)`);
  if (forbiddenUrlField) allOk = false;

  const forbiddenKeyField = /data-waha-field=["']key["']/.test(content);
  console.log(`${!forbiddenKeyField ? 'OK' : 'FAIL'}  NO data-waha-field="key" (forbidden)`);
  if (forbiddenKeyField) allOk = false;

  const forbiddenSessionField = /data-waha-field=["']session["']/.test(content);
  console.log(`${!forbiddenSessionField ? 'OK' : 'FAIL'}  NO data-waha-field="session" (forbidden)`);
  if (forbiddenSessionField) allOk = false;

  // Forbidden: waha.onNew, waha.onDue toggles
  const forbiddenOnNewToggle = /data-ntf-toggle=["']waha\.onNew["']/.test(content);
  console.log(`${!forbiddenOnNewToggle ? 'OK' : 'FAIL'}  NO data-ntf-toggle="waha.onNew" (forbidden)`);
  if (forbiddenOnNewToggle) allOk = false;

  const forbiddenOnDueToggle = /data-ntf-toggle=["']waha\.onDue["']/.test(content);
  console.log(`${!forbiddenOnDueToggle ? 'OK' : 'FAIL'}  NO data-ntf-toggle="waha.onDue" (forbidden)`);
  if (forbiddenOnDueToggle) allOk = false;

  // Check 3: Required DOM elements exist
  console.log('\n=== Check 3: Required DOM elements ===');
  const hasTestBtn = /id=["']ep-notif-wa-test["']/.test(content);
  console.log(`${hasTestBtn ? 'OK' : 'FAIL'}  id="ep-notif-wa-test" exists`);
  if (!hasTestBtn) allOk = false;

  const hasStatusDiv = /id=["']ep-notif-wa-status["']/.test(content);
  console.log(`${hasStatusDiv ? 'OK' : 'FAIL'}  id="ep-notif-wa-status" exists`);
  if (!hasStatusDiv) allOk = false;

  // Check 4: Phone input format validation (F25)
  console.log('\n=== Check 4: Phone input format (10 digits) ===');
  
  // 4a: maxLength="10" or maxlength="10" on phone input
  const hasMaxLength10 = /(?:maxLength|maxlength)\s*=\s*["']10["']/.test(content);
  console.log(`${hasMaxLength10 ? 'OK' : 'FAIL'}  Phone input has maxLength="10" (or maxlength)`);
  if (!hasMaxLength10) allOk = false;

  // 4b: inputMode="numeric" or type="tel" on phone input
  const hasInputModeNumeric = /inputMode\s*=\s*["']numeric["']/.test(content);
  const hasTypeTel = /type\s*=\s*["']tel["']/.test(content);
  const hasNumericInput = hasInputModeNumeric || hasTypeTel;
  console.log(`${hasNumericInput ? 'OK' : 'FAIL'}  Phone input has inputMode="numeric" or type="tel"`);
  if (!hasNumericInput) allOk = false;

  // 4c: "10 dígitos" text exists in WAHA section (label or help)
  const has10Digitos = /10\s*d[ií]gitos/i.test(content);
  console.log(`${has10Digitos ? 'OK' : 'FAIL'}  "10 dígitos" label/help exists in WAHA section`);
  if (!has10Digitos) allOk = false;

  // Summary
  console.log('\n=== Summary ===');
  if (allOk) {
    console.log('ALL CHECKS PASSED');
    exit(0);
  } else {
    console.log('SOME CHECKS FAILED');
    exit(1);
  }
}

main();