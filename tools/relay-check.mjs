#!/usr/bin/env node
// Relay E2E verification script — tests relay WhatsApp API from operator PC
// Usage:
//   node tools/relay-check.mjs [--url <url>]                           # status check
//   node tools/relay-check.mjs --phone <digits> [--url <url>]         # enroll (request OTP)
//   node tools/relay-check.mjs --phone <digits> --code <code> [--url] # verify (save token)
//   node tools/relay-check.mjs --text [--url <url>]                   # send test event (needs .relay-token.json)

import { parseArgs } from 'node:util';
import { exit } from 'node:process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    url: { type: 'string', short: 'u', default: 'https://eminusplus.vercel.app' },
    phone: { type: 'string', short: 'p' },
    code: { type: 'string', short: 'c' },
    text: { type: 'boolean', short: 't' },
    contract: { type: 'boolean', short: 'k' },
    help: { type: 'boolean', short: 'h' }
  },
  allowPositionals: true
});

const TOKEN_FILE = resolve('.relay-token.json');
const DEFAULT_URL = 'https://eminusplus.vercel.app';
// Nuevo ID de la extensión (actualizado tras rebuild/migración). Comentario: el viejo era hhmkanfafjomoffacpahenjnehfcnhaj.
const EXT_ORIGIN = 'chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf'; // el backend exige el origen de la extensión

function printUsageAndExit(code = 1) {
  console.error(`
Uso:
  node tools/relay-check.mjs [--url <url>]                                    # status check
  node tools/relay-check.mjs --phone <digitos> [--url <url>]                  # enroll (pide OTP)
  node tools/relay-check.mjs --phone <digitos> --code <codigo> [--url <url>]  # verify (guarda token)
  node tools/relay-check.mjs --text [--url <url>]                             # envía evento prueba (requiere token)
  node tools/relay-check.mjs --contract [--url <url>]                         # verifica contrato VM→cerebro (static analysis)

Requeridos por modo:
  status:     (nada)
  enroll:     --phone
  verify:     --phone --code
  send:       --text (y .relay-token.json existente)
  contract:   (nada, usa worker.js y tools/vm-cycle.mjs locales)

Opcionales:
  --url, -u        Base URL relay (default: ${DEFAULT_URL})
  --phone, -p      Numero de teléfono México (solo dígitos, con lada)
  --code, -c       Código OTP recibido por WhatsApp
  --text, -t       Envía evento de prueba
  --contract, -k   Verifica contrato VM→cerebro
  --help, -h       Muestra esta ayuda
`);
  exit(code);
}

if (values.help || positionals.length > 0) {
  printUsageAndExit(values.help ? 0 : 1);
}

const baseUrl = (values.url || DEFAULT_URL).replace(/\/$/, '');
const hasPhone = values.phone !== undefined;
const hasCode = values.code !== undefined;
const hasText = values.text === true;
const hasContract = values.contract === true;

async function main() {
  // Modo contract: --contract
  if (hasContract) {
    await runContract();
    return;
  }

  // Modo status: sin --phone
  if (!hasPhone && !hasCode && !hasText) {
    await runStatus(baseUrl);
    return;
  }

  // Modo enroll: --phone sin --code
  if (hasPhone && !hasCode && !hasText) {
    await runEnroll(baseUrl, values.phone);
    return;
  }

  // Modo verify: --phone y --code
  if (hasPhone && hasCode && !hasText) {
    await runVerify(baseUrl, values.phone, values.code);
    return;
  }

  // Modo send: --text (requiere token file)
  if (hasText && !hasPhone && !hasCode) {
    await runSend(baseUrl);
    return;
  }

  // Combinaciones inválidas
  console.error('Error: combinación de flags inválida');
  printUsageAndExit(1);
}

main().catch(err => {
  console.error(`Error inesperado: ${err.message}`);
  exit(1);
});

// Normalización canónica México: igual que tools/waha-check.mjs
function normalizePhoneMexico(input) {
  const d = input.replace(/\D/g, '');
  if (d.length === 10) {
    // Nacional 10 dígitos → 521 + d
    return '521' + d;
  }
  if (d.length === 12 && d.startsWith('52')) {
    // 52 + 10 dígitos (sin el 1) → 521 + d.slice(2)
    return '521' + d.slice(2);
  }
  if (d.length === 13 && d.startsWith('521')) {
    // Ya canónico
    return d;
  }
  if (d.length >= 14) {
    // Tomar últimos 13 y validar que empiecen 521
    const last13 = d.slice(-13);
    if (last13.startsWith('521')) {
      return last13;
    }
  }
  throw new Error(`teléfono inválido "${input}" — no coincide con formato México canónico`);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timeoutId);
    return res;
  } catch (err) {
    clearTimeout(timeoutId);
    throw err;
  }
}

async function runStatus(baseUrl) {
  const endpoint = `${baseUrl}/api/wa/status`;
  try {
    const res = await fetchWithTimeout(endpoint, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json', 'Origin': EXT_ORIGIN }
    });
    const bodyText = await res.text();
    console.log(`HTTP ${res.status}`);
    if (bodyText) console.log(bodyText);
    if (res.ok) {
      console.log('ok');
      exit(0);
    } else if (res.status === 403) {
      console.error('Origen rechazado: este probador ya imita el origen de la extensión; si persiste, revisa EXT_ID en worker.js');
      console.error(`Error: relay responded with ${res.status}`);
      exit(1);
    } else {
      console.error(`Error: relay responded with ${res.status}`);
      exit(1);
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error('Error: timeout (10s)');
    } else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message.includes('fetch failed')) {
      console.error(`Error de red: ${err.message}`);
    } else {
      console.error(`Error: ${err.message}`);
    }
    exit(1);
  }
}

async function runEnroll(baseUrl, phoneRaw) {
  let canonical;
  try {
    canonical = normalizePhoneMexico(phoneRaw);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    exit(1);
  }

  const endpoint = `${baseUrl}/api/wa/enroll`;
  const payload = { phone: canonical };

  try {
    const res = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': EXT_ORIGIN },
      body: JSON.stringify(payload)
    });
    const bodyText = await res.text();
    console.log(`HTTP ${res.status}`);
    if (bodyText) console.log(bodyText);

    if (res.ok) {
      console.log('ok: OTP enviado por WhatsApp');
      exit(0);
    } else if (res.status === 403) {
      console.error('Origen rechazado: este probador ya imita el origen de la extensión; si persiste, revisa EXT_ID en worker.js');
      console.error(`Error: relay responded with ${res.status}`);
      exit(1);
    } else {
      console.error(`Error: relay responded with ${res.status}`);
      exit(1);
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error('Error: timeout (10s)');
    } else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message.includes('fetch failed')) {
      console.error(`Error de red: ${err.message}`);
    } else {
      console.error(`Error: ${err.message}`);
    }
    exit(1);
  }
}

async function runVerify(baseUrl, phoneRaw, code) {
  let canonical;
  try {
    canonical = normalizePhoneMexico(phoneRaw);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    exit(1);
  }

  const endpoint = `${baseUrl}/api/wa/verify`;
  const payload = { phone: canonical, code };

  try {
    const res = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': EXT_ORIGIN },
      body: JSON.stringify(payload)
    });
    const bodyText = await res.text();
    console.log(`HTTP ${res.status}`);
    if (bodyText) console.log(bodyText);

    if (res.ok) {
      let data;
      try {
        data = JSON.parse(bodyText);
      } catch {
        console.error('Error: respuesta verify no es JSON válido');
        exit(1);
      }
      if (!data.token) {
        console.error('Error: token no recibido en respuesta');
        exit(1);
      }
      const tokenData = {
        token: data.token,
        phone: canonical,
        ts: Date.now()
      };
      writeFileSync(TOKEN_FILE, JSON.stringify(tokenData, null, 2));
      console.log('token guardado');
      exit(0);
    } else if (res.status === 403) {
      console.error('Origen rechazado: este probador ya imita el origen de la extensión; si persiste, revisa EXT_ID en worker.js');
      console.error(`Error: relay responded with ${res.status}`);
      exit(1);
    } else {
      console.error(`Error: relay responded with ${res.status}`);
      exit(1);
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error('Error: timeout (10s)');
    } else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message.includes('fetch failed')) {
      console.error(`Error de red: ${err.message}`);
    } else {
      console.error(`Error: ${err.message}`);
    }
    exit(1);
  }
}

async function runSend(baseUrl) {
  if (!existsSync(TOKEN_FILE)) {
    console.error('Error: .relay-token.json no existe — ejecuta enroll+verify primero');
    exit(1);
  }

  let tokenData;
  try {
    tokenData = JSON.parse(readFileSync(TOKEN_FILE, 'utf8'));
  } catch {
    console.error('Error: .relay-token.json corrupto — bórralo y repite enroll+verify');
    exit(1);
  }

  if (!tokenData.token || !tokenData.phone) {
    console.error('Error: token o teléfono faltante en .relay-token.json');
    exit(1);
  }

  const endpoint = `${baseUrl}/api/wa/send`;
  const payload = {
    token: tokenData.token,
    kind: 'event',
    items: [{ titulo: 'prueba', curso: 'Eminus Plus', vence: 'hoy' }]
  };

  try {
    const res = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': EXT_ORIGIN },
      body: JSON.stringify(payload)
    });
    const bodyText = await res.text();
    console.log(`HTTP ${res.status}`);
    if (bodyText) console.log(bodyText);

    if (res.ok) {
      let data;
      try {
        data = JSON.parse(bodyText);
      } catch {
        console.error('Error: respuesta send no es JSON válido');
        exit(1);
      }
      if (data.id) console.log(data.id);
      exit(0);
    } else if (res.status === 403) {
      console.error('Origen rechazado: este probador ya imita el origen de la extensión; si persiste, revisa EXT_ID en worker.js');
      console.error(`Error: relay responded with ${res.status}`);
      exit(1);
    } else if (res.status === 401) {
      console.error('Error 401: token inválido o expirado — revincular: borra .relay-token.json y repite enroll');
      exit(1);
    } else {
      console.error(`Error: relay responded with ${res.status}`);
      exit(1);
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error('Error: timeout (10s)');
    } else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message.includes('fetch failed')) {
      console.error(`Error de red: ${err.message}`);
    } else {
      console.error(`Error: ${err.message}`);
    }
    exit(1);
  }
}

async function runContract() {
  const ROOT = resolve('..');
  const WORKER = resolve(ROOT, 'worker.js');
  const VM_CYCLE = resolve(ROOT, 'tools', 'vm-cycle.mjs');

  let worker = '';
  let vmCycle = '';

  try {
    worker = readFileSync(WORKER, 'utf8');
  } catch {
    console.error('Error: no se pudo leer worker.js');
    exit(1);
  }

  try {
    vmCycle = readFileSync(VM_CYCLE, 'utf8');
  } catch {
    console.error('Error: no se pudo leer tools/vm-cycle.mjs');
    exit(1);
  }

  let pass = 0, fail = 0, gap = 0;

  function ok(label, detail = '') { console.log(`✅ ${label}${detail ? ' — ' + detail : ''}`); pass++; }
  function bad(label, detail) { console.log(`❌ ${label} — ${detail}`); fail++; }
  function gapMsg(label, detail) { console.log(`⚠️  ${label} — ${detail}`); gap++; }

  console.log('\n=== CHECK: Contrato VM→cerebro (/api/wa/data) ===');

  // Encontrar el handler real de la ruta (no solo menciones en comentarios/diag)
  const routeMatch = worker.match(/url\.pathname\s*===\s*["']\/api\/wa\/data["']/);
  const apiWaDataIdx = routeMatch ? routeMatch.index : worker.indexOf('/api/wa/data');

  // 1. worker.js contiene '/api/wa/data' y valida X-VM-Key cerca de la ruta
  if (apiWaDataIdx !== -1) {
    // Buscar X-VM-Key en un rango razonable alrededor de la ruta (±800 chars)
    const contextStart = Math.max(0, apiWaDataIdx - 200);
    const contextEnd = Math.min(worker.length, apiWaDataIdx + 800);
    const context = worker.slice(contextStart, contextEnd);
    if (context.includes('X-VM-Key')) {
      ok('worker.js contiene /api/wa/data y valida X-VM-Key en esa ruta');
    } else {
      bad('worker.js tiene /api/wa/data pero NO valida X-VM-Key cerca de la ruta');
    }
  } else {
    bad('ruta /api/wa/data ausente — contrato VM→cerebro roto');
  }

  // 2. worker.js valida phone en /api/wa/data (normalizePhoneMX o equivalente)
  if (apiWaDataIdx !== -1) {
    const contextStart = Math.max(0, apiWaDataIdx - 200);
    const contextEnd = Math.min(worker.length, apiWaDataIdx + 1200);
    const context = worker.slice(contextStart, contextEnd);
    const hasNormalize = /normalizePhoneMX|normalizePhone|cleanPhone|sanitizePhone/.test(context);
    if (hasNormalize) {
      ok('worker.js valida/normaliza phone en /api/wa/data (normalizePhoneMX o equivalente)');
    } else {
      // Buscar en todo el archivo como fallback
      if (/normalizePhoneMX/.test(worker)) {
        gapMsg('normalizePhoneMX existe en worker.js pero no confirmado cerca de /api/wa/data (contexto ampliado)');
      } else {
        bad('worker.js NO valida phone en /api/wa/data (sin normalizePhoneMX ni equivalente)');
      }
    }
  } else {
    bad('ruta /api/wa/data ausente — contrato VM→cerebro roto');
  }

  // 3. worker.js guarda 'waRaw/' con fsSetDoc y updatedAt en el contexto de /api/wa/data
  if (apiWaDataIdx !== -1) {
    const contextStart = Math.max(0, apiWaDataIdx - 200);
    const contextEnd = Math.min(worker.length, apiWaDataIdx + 2000);
    const context = worker.slice(contextStart, contextEnd);
    const hasWaRaw = context.includes('waRaw/');
    const hasFsSetDoc = context.includes('fsSetDoc');
    const hasUpdatedAt = /updatedAt\s*:\s*Date\.now\(\)/.test(context) || /updatedAt\s*:\s*\d+/.test(context);
    if (hasWaRaw && hasFsSetDoc && hasUpdatedAt) {
      ok('worker.js guarda waRaw/ con fsSetDoc y updatedAt', 'en /api/wa/data');
    } else if (hasWaRaw && hasFsSetDoc) {
      gapMsg('worker.js guarda waRaw/ con fsSetDoc', 'en /api/wa/data pero updatedAt no confirmado en el patrón');
    } else if (hasWaRaw) {
      bad('worker.js referencia waRaw/', 'en /api/wa/data pero NO usa fsSetDoc para guardar');
    } else {
      bad('worker.js NO guarda waRaw/ con fsSetDoc y updatedAt', 'en /api/wa/data');
    }
  } else {
    bad('ruta /api/wa/data ausente', '— contrato VM→cerebro roto');
  }

  // 4. El cuerpo esperado incluye courses y activities (buscar body.courses / body.activities en contexto de /api/wa/data)
  if (apiWaDataIdx !== -1) {
    const contextStart = Math.max(0, apiWaDataIdx - 200);
    const contextEnd = Math.min(worker.length, apiWaDataIdx + 2000);
    const context = worker.slice(contextStart, contextEnd);
    const hasBodyCourses = /body\.courses/.test(context);
    const hasBodyActivities = /body\.activities/.test(context);
    if (hasBodyCourses && hasBodyActivities) {
      ok('worker.js espera body.courses y body.activities', 'en /api/wa/data');
    } else if (hasBodyCourses || hasBodyActivities) {
      bad(`worker.js espera ${hasBodyCourses ? 'body.courses' : ''} ${hasBodyActivities ? 'body.activities' : ''}`, 'en /api/wa/data pero FALTA el otro');
    } else {
      bad('worker.js NO espera body.courses y body.activities', 'en /api/wa/data');
    }
  } else {
    bad('ruta /api/wa/data ausente', '— contrato VM→cerebro roto');
  }

  // 5. tools/vm-cycle.mjs hace POST a /api/wa/data con X-VM-Key y body con courses+activities
  const vmHasPost = vmCycle.includes('/api/wa/data');
  const vmHasXVMKey = vmCycle.includes('X-VM-Key');
  const vmHasCourses = /body:.*JSON\.stringify.*\{[^}]*courses/.test(vmCycle) || /courses.*activities/.test(vmCycle);
  const vmHasActivities = /activities/.test(vmCycle);
  if (vmHasPost && vmHasXVMKey && vmHasCourses && vmHasActivities) {
    ok('tools/vm-cycle.mjs hace POST a /api/wa/data con X-VM-Key y body {courses, activities}');
  } else {
    const missing = [];
    if (!vmHasPost) missing.push('POST /api/wa/data');
    if (!vmHasXVMKey) missing.push('X-VM-Key header');
    if (!vmHasCourses) missing.push('courses en body');
    if (!vmHasActivities) missing.push('activities en body');
    bad(`tools/vm-cycle.mjs FALTA: ${missing.join(', ')}`);
  }

  console.log('\n=== RESUMEN CONTRATO ===');
  console.log(`✅ PASS: ${pass}`);
  console.log(`❌ FAIL: ${fail}`);
  console.log(`⚠️  GAP:  ${gap}`);

  if (fail > 0) {
    console.log('\n🚨 CONTRATO ROTO — hay FAILs que bloquean el flujo VM→cerebro.');
    process.exit(1);
  } else if (gap > 0) {
    console.log('\n⚠️  CONTRATO OK con GAPs — revisar items marcados.');
    process.exit(0);
  } else {
    console.log('\n✅ CONTRATO OK — todos los checks pasan.');
    process.exit(0);
  }
}