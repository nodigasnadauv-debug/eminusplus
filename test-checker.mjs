#!/usr/bin/env node
// tools/check-flow-contract.mjs
// Verificador de contrato del flujo (pre-flight automático)
// Detecta ANTES de probar: funciones inexistentes, ids sin handler, acciones SW sin handler, orígenes no permitidos, binds frágiles.

import fs from 'fs';
import path from 'path';

const __filename = new URL(import.meta.url).pathname;
const __dirname = path.dirname(__filename.replace(/^\/?([A-Za-z]:)/, '$1'));
const ROOT = path.resolve(__dirname, '..');
const MAIN = path.join(ROOT, 'dist', 'main.js');
const BG = path.join(ROOT, 'dist', 'background.js');
const WORKER = path.join(ROOT, 'worker.js');

const main = fs.readFileSync(MAIN, 'utf8');
const bg = fs.readFileSync(BG, 'utf8');
const worker = fs.readFileSync(WORKER, 'utf8');

let pass = 0, fail = 0, gap = 0;

function ok(label, detail = '') { console.log(`✅ ${label}${detail ? ' — ' + detail : ''}`); pass++; }
function bad(label, detail) { console.log(`❌ ${label} — ${detail}`); fail++; }
function gapMsg(label, detail) { console.log(`⚠️  ${label} — ${detail}`); gap++; }

// ============================================================
// CHECK 1: Funciones referenciadas vs definidas en main.js
// ============================================================
console.log('\n=== CHECK 1: Funciones referenciadas vs definidas (main.js) ===');

// Extraer nombres de funciones DEFINIDAS: function name(...) o const name = (async )? function|=> 
const definedFn = new Set();
const fnDefRegex = /(?:function\s+(\w+)\s*\(|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:function|\([^)]*\)\s*=>))/g;
let m;
while ((m = fnDefRegex.exec(main)) !== null) {
  const name = m[1] || m[2];
  if (name) definedFn.add(name);
}

// Lista de funciones del flujo que DEBEN existir (del brief)
// NOTA: epnSetStatus no existe (es setStatus local en __epWaHandleClick)
// NOTA: __epnHandle* son GAP esperados (G01/G02 en vuelo)
const requiredFns = [
  { name: 'loadEpConfig', required: true },
  { name: 'saveEpConfig', required: true },
  { name: '__epnPaint', required: true },
  { name: '__epnPaintStep', required: true },
  { name: '__epnGetStep', required: true },
  { name: '__epWaHandleClick', required: true },
  { name: '__epWaHandleChipClick', required: true }, // nombre real es __epWaHandleChipClick
  { name: 'setStatus', required: true }, // local function inside __epWaHandleClick
  { name: '__epnHandleVerify', required: false, gap: true },
  { name: '__epnHandleRegister', required: false, gap: true },
  { name: '__epnHandleUnregister', required: false, gap: true },
  { name: '__epnHandleEnroll', required: false, gap: true },
  { name: '__epnHandleTest', required: false, gap: true }
];

for (const { name, required, gap } of requiredFns) {
  if (definedFn.has(name)) {
    ok(`Función definida: ${name}`);
  } else {
    // Buscar si se USA en el código (referenciada)
    const used = new RegExp(`\\b${name}\\s*\\(`).test(main) || new RegExp(`\\b${name}\\b`).test(main);
    if (used && required) {
      bad(`Función REQUERIDA usada pero NO definida: ${name}`);
    } else if (used && !required) {
      gapMsg(`Función referenciada pero no definida (GAP esperado): ${name}`);
    } else if (gap) {
      gapMsg(`Función no referenciada (GAP esperado si G01/G02 en vuelo): ${name}`);
    } else {
      // No usada y no requerida = ok silencioso
    }
  }
}

// ============================================================
// CHECK 2: IDs de controles del flujo ↔ handlers en main.js
// ============================================================
console.log('\n=== CHECK 2: IDs de controles ↔ handlers (main.js) ===');

const flowIds = [
  'ep-wa-enroll', 'ep-wa-verify', 'ep-wa-back-phone', 'ep-wa-change-phone',
  'ep-wa-register-account', 'ep-wa-unregister',
  'ep-notif-wa-test', 'ep-notif-wa-status', 'ep-wa-account-status',
  'ep-wa-step-card',
  'ep-wa-otp' // input del código
  // input del teléfono usa data-waha-field="phone", no id fijo
];

// HTML "pintado" — buscamos en los template literals del paint
const paintedIds = new Set();
const idInPaintRegex = /id\s*=\s*["']([^"']+)["']/g;
let mm;
while ((mm = idInPaintRegex.exec(main)) !== null) {
  paintedIds.add(mm[1]);
}

// Handler/selector references: 
// - querySelector('#id'), getElementById('id')
// - switch cases: case 'ep-wa-xxx':
// - btnId.startsWith('ep-wa-') covers all ep-wa-* buttons via delegation
const referencedIds = new Set();

// querySelector/getElementById
const refRegex1 = /(?:querySelector|getElementById)\s*\(\s*['"]#([^'"]+)['"]\s*\)/g;
while ((mm = refRegex1.exec(main)) !== null) {
  referencedIds.add(mm[1]);
}

// Switch case handlers: case 'ep-wa-xxx:' and case 'ep-notif-xxx:'
const refRegex2 = /case\s+['"]((?:ep-wa-|ep-notif-)[^'"]+)['"]\s*:/g;
while ((mm = refRegex2.exec(main)) !== null) {
  referencedIds.add(mm[1]);
}

// btnId.startsWith('ep-wa-') — delegation covers all ep-wa-* buttons
if (/btnId\.startsWith\(['"]ep-wa-['"]\)/.test(main)) {
  // All ep-wa-* buttons are handled via delegation
  flowIds.filter(id => id.startsWith('ep-wa-')).forEach(id => referencedIds.add(id));
}

// ep-notif-wa-test is explicitly checked in delegation condition
if (/btnId\s*===\s*['"]ep-notif-wa-test['"]/.test(main)) {
  referencedIds.add('ep-notif-wa-test');
}

// data-waha-field="phone" for phone input
if (/data-waha-field\s*=\s*["']phone["']/.test(main)) {
  referencedIds.add('phone-input');
}

for (const id of flowIds) {
  const inPaint = paintedIds.has(id);
  const inLogic = referencedIds.has(id);
  if (inPaint && inLogic) {
    ok(`ID conectado: ${id} (pintado + referenciado)`);
  } else if (inPaint && !inLogic) {
    bad(`ID pintado SIN handler/logic: ${id}`);
  } else if (!inPaint && inLogic) {
    bad(`ID referenciado en lógica PERO NO pintado: ${id}`);
  } else {
    gapMsg(`ID no encontrado ni en paint ni en logic (GAP esperado si G01/G02 pendientes): ${id}`);
  }
}

// ============================================================
// CHECK 3: Acciones del SW ↔ handlers en background.js
// ============================================================
console.log('\n=== CHECK 3: Acciones SW ↔ handlers (background.js) ===');

const swActions = [
  'epWaEnroll', 'epWaVerify', 'epWaRegisterAccount',
  'epWaUnregisterAccount', 'epWaAccountStatus', 'epNotifTest'
];

for (const action of swActions) {
  // background.js usa: if (message.action === 'epWaEnroll') {
  const hasHandler = new RegExp(`message\\.action\\s*===?\\s*['"]${action}['"]`).test(bg);
  if (hasHandler) {
    ok(`Acción SW con handler: ${action}`);
  } else {
    bad(`Acción SW SIN handler en background.js: ${action}`);
  }
}

// ============================================================
// CHECK 4: Orígenes permitidos
// ============================================================
console.log('\n=== CHECK 4: Orígenes permitidos ===');

const EXT_ID = 'chrome-extension://hhmkanfafjomoffacpahenjnehfcnhaj';
const EXT_ID_SHORT = 'hhmkanfafjomoffacpahenjnehfcnhaj';

// worker.js: debe permitir EXT_ID o tener ALLOWED_EXT_IDS
const workerAllows = worker.includes(EXT_ID) || worker.includes(EXT_ID_SHORT) || /ALLOWED_EXT_IDS/.test(worker);
if (workerAllows) {
  ok('worker.js permite ID de extensión (EXT_ID o ALLOWED_EXT_IDS)');
} else {
  bad('worker.js NO permite el ID de extensión activo');
}

// background.js: debe construir EP_EXT_ORIGIN con chrome.runtime.id (o fallback al ID nuevo)
const bgBuildsOrigin = /EP_EXT_ORIGIN\s*=.*chrome\.runtime\.id/.test(bg) || bg.includes(EXT_ID);
if (bgBuildsOrigin) {
  ok('background.js construye EP_EXT_ORIGIN con chrome.runtime.id o fallback');
} else {
  bad('background.js NO construye EP_EXT_ORIGIN correctamente');
}

// ============================================================
// CHECK 5: Sin binds frágiles (delegación en document + flag)
// ============================================================
console.log('\n=== CHECK 5: Sin binds frágiles (delegación) ===');

// Buscar addEventListener sobre document para botones del flujo
const hasDelegation = /document\.addEventListener\s*\(/.test(main) && /__epWaDelegationBound/.test(main);
if (hasDelegation) {
  ok('Delegación en document + flag __epWaDelegationBound presente');
} else {
  // Verificar si hay addEventListener directo sobre nodos de botones ep-wa-
  const fragile = /document\.querySelector.*ep-wa-.*\.addEventListener|getElementById.*ep-wa-.*\.addEventListener/.test(main);
  if (fragile) {
    bad('Binds frágiles detectados: addEventListener directo en nodos ep-wa-');
  } else {
    gapMsg('No se detecta delegación ni binds frágiles (puede ser GAP si código no aterrizado)');
  }
}

// ============================================================
// RESUMEN
// ============================================================
console.log('\n=== RESUMEN ===');
console.log(`✅ PASS: ${pass}`);
console.log(`❌ FAIL: ${fail}`);
console.log(`⚠️  GAP:  ${gap}`);

if (fail > 0) {
  console.log('\n🚨 CONTRATO ROTO — hay FAILs que bloquean el flujo.');
  process.exit(1);
} else if (gap > 0) {
  console.log('\n⚠️  CONTRATO OK con GAPs — revisar items marcados (G01/G02 pueden estar en vuelo).');
  process.exit(0);
} else {
  console.log('\n✅ CONTRATO OK — todos los checks pasan.');
  process.exit(0);
}