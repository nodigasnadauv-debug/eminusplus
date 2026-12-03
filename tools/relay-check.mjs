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