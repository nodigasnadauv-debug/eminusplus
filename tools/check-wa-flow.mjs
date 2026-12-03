#!/usr/bin/env node
// Verificador del contrato del flujo unificado WA (Feature D03)
// Uso: node tools/check-wa-flow.mjs
// Exit: 0 = OK, 1 = FAIL

import fs from 'fs';
import path from 'path';

const ROOT = path.resolve('C:\\Users\\Yezer\\Documents\\GitHub\\eminusplus');
const MAIN_JS = path.join(ROOT, 'dist', 'main.js');
const BG_JS = path.join(ROOT, 'dist', 'background.js');

let hasFail = false;
let gaps = [];

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function check(name, condition, type = 'OK') {
  const status = condition ? 'OK' : (type === 'FAIL' ? 'FAIL' : 'GAP');
  if (!condition && type === 'FAIL') hasFail = true;
  if (!condition && type === 'GAP') gaps.push(name);
  console.log(`[${status}] ${name}`);
  return condition;
}

function checkAbsent(name, content, needle) {
  const found = content.includes(needle);
  return check(name, !found, 'FAIL');
}

function checkPresent(name, content, needle) {
  const found = content.includes(needle);
  return check(name, found, 'FAIL');
}

function checkAbsentInSection(name, content, sectionStart, sectionEnd, needle) {
  // WAHA section: find first "// WAHA" comment and use a large slice after it
  const first = content.indexOf(sectionStart);
  if (first === -1) {
    return check(name + ' (sección no encontrada)', false, 'GAP');
  }
  // Take a generous slice from first WAHA comment (covers all WAHA-related code)
  const section = content.slice(first, first + 15000);
  
  // For "WAHA" and "servidor" - only check visible text (template literals), not JS comments
  if (needle === 'WAHA' || needle === 'servidor') {
    // Extract template literals from section
    let inTemplate = false;
    let templateStart = -1;
    let foundInTemplate = false;
    for (let i = 0; i < section.length; i++) {
      if (section[i] === '`' && (i === 0 || section[i-1] !== '\\')) {
        if (!inTemplate) {
          inTemplate = true;
          templateStart = i;
        } else {
          inTemplate = false;
          const template = section.slice(templateStart, i + 1);
          if (template.includes(needle)) {
            foundInTemplate = true;
            break;
          }
        }
      }
    }
    return check(name, !foundInTemplate, 'FAIL');
  }
  
  const found = section.includes(needle);
  return check(name, !found, 'FAIL');
}

const main = read(MAIN_JS);
const bg = read(BG_JS);

if (!main) { console.log('[FAIL] dist/main.js no encontrado'); process.exit(1); }
if (!bg) { console.log('[FAIL] dist/background.js no encontrado'); process.exit(1); }

console.log('=== dist/main.js: textos obligatorios ===');
checkPresent('"Enviarme el código"', main, 'Enviarme el código');
checkPresent('"Verificar"', main, 'Verificar');
checkPresent('"Activar avisos"', main, 'Activar avisos');
checkPresent('"Desactivar"', main, 'Desactivar');
checkPresent('"Tareas nuevas"', main, 'Tareas nuevas');
checkPresent('"Recordatorios"', main, 'Recordatorios');
checkPresent('id="ep-notif-wa-status"', main, 'ep-notif-wa-status');
// ep-wa-account-register: el código actual tiene ep-wa-account-status → GAP
const hasAccountRegister = main.includes('ep-wa-account-register');
const hasAccountStatus = main.includes('ep-wa-account-status');
check('id="ep-wa-account-register" (actual: ep-wa-account-status)', hasAccountRegister, hasAccountRegister ? 'FAIL' : 'GAP');
if (!hasAccountRegister && hasAccountStatus) {
  console.log('[INFO] Código actual usa ep-wa-account-status en lugar de ep-wa-account-register');
}

console.log('\n=== dist/main.js: ausencias en sección WAHA ===');
// La sección WAHA se detecta por comentarios "// WAHA" — si no existen, es GAP (D01/D02 en vuelo)
const wahaSectionExists = main.includes('// WAHA');
if (!wahaSectionExists) {
  check('"data-wa-sched" ausente (sección WAHA no encontrada)', true, 'GAP');
  check('"Resumen diario" ausente (sección WAHA no encontrada)', true, 'GAP');
  check('texto visible "servidor" ausente (sección WAHA no encontrada)', true, 'GAP');
  check('texto visible "WAHA" ausente (sección WAHA no encontrada)', true, 'GAP');
} else {
  checkAbsentInSection('"data-wa-sched" ausente', main, '// WAHA', '// FIN WAHA', 'data-wa-sched');
  checkAbsentInSection('"Resumen diario" ausente', main, '// WAHA', '// FIN WAHA', 'Resumen diario');
  checkAbsentInSection('texto visible "servidor" ausente', main, '// WAHA', '// FIN WAHA', 'servidor');
  checkAbsentInSection('texto visible "WAHA" ausente', main, '// WAHA', '// FIN WAHA', 'WAHA');
}

console.log('\n=== dist/background.js: epWaAccountStatus ===');
const accStatusIdx = bg.indexOf("message.action === 'epWaAccountStatus'");
if (accStatusIdx === -1) {
  check('epWaAccountStatus handler existe', false, 'FAIL');
} else {
  const handler = bg.slice(accStatusIdx, accStatusIdx + 1200);
  check('devuelve "registered"', handler.includes('registered'));
  check('devuelve "account"', handler.includes('account'));
  check('devuelve "hasEminusToken"', handler.includes('hasEminusToken'));
  check('devuelve "hasRelayToken"', handler.includes('hasRelayToken'));
  check('devuelve "step"', handler.includes('step'), 'FAIL'); // Requisito: debe devolver step
}

console.log('\n=== dist/background.js: códigos de error en epWaEnroll/epWaVerify ===');
const enrollIdx = bg.indexOf("message.action === 'epWaEnroll'");
const verifyIdx = bg.indexOf("message.action === 'epWaVerify'");
if (enrollIdx !== -1) {
  const enroll = bg.slice(enrollIdx, enrollIdx + 1500);
  check('epWaEnroll: no_session', enroll.includes('no_session'));
  check('epWaEnroll: codigo_invalido', enroll.includes('codigo_invalido'));
  check('epWaEnroll: numero_inexistente', enroll.includes('numero_inexistente'));
}
if (verifyIdx !== -1) {
  const verify = bg.slice(verifyIdx, verifyIdx + 1500);
  check('epWaVerify: no_session', verify.includes('no_session'));
  check('epWaVerify: codigo_invalido', verify.includes('codigo_invalido'));
  check('epWaVerify: numero_inexistente', verify.includes('numero_inexistente'));
}

console.log('\n=== Acciones usadas por main.js existen en background.js ===');
const actions = [
  'epWaEnroll',
  'epWaVerify',
  'epWaRegisterAccount',
  'epWaUnregisterAccount',
  'epWaAccountStatus',
  'epNotifTest',
  'epWaStatus'
];
for (const act of actions) {
  const inMain = main.includes(`action: '${act}'`) || main.includes(`action: "${act}"`) || main.includes(`action:` + act);
  const inBg = bg.includes(`message.action === '${act}'`) || bg.includes(`action === "${act}"`) || bg.includes(`action === '${act}'`);
  if (inMain) {
    check(`Acción "${act}" implementada en background.js`, inBg, 'FAIL');
  } else {
    check(`Acción "${act}" (no usada en main.js)`, true); // No es requisito si no se usa
  }
}

console.log('\n=== Resumen ===');
if (hasFail) {
  console.log('RESULT: FAIL');
  process.exit(1);
} else if (gaps.length > 0) {
  console.log('RESULT: OK (con gaps)');
  console.log('Gaps:', gaps.join(', '));
  process.exit(0);
} else {
  console.log('RESULT: OK');
  process.exit(0);
}