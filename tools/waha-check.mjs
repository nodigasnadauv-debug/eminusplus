#!/usr/bin/env node
// WAHA E2E verification script — sends a test message via WAHA API
// Usage: node tools/waha-check.mjs --phone <digits> --text <msg> [--url <url>] [--key <key>] [--session <name>]
//        node tools/waha-check.mjs --phone <digits> --exists [--url <url>] [--key <key>] [--session <name>]

import { parseArgs } from 'node:util';
import { exit } from 'node:process';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    phone: { type: 'string', short: 'p' },
    text: { type: 'string', short: 't' },
    url: { type: 'string', short: 'u', default: 'http://100.101.135.90:3000' },
    key: { type: 'string', short: 'k' },
    session: { type: 'string', short: 's' },
    exists: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  },
  allowPositionals: true
});

const INTERNAL_DEFAULTS = {
  url: 'http://100.101.135.90:3000',
  key: '85b7e205ccf9c7097ac6c79331bcaf2d0bde9253ebb405ef',
  session: 'eminus'
};

function printUsageAndExit(code = 1) {
  console.error(`
Uso: node tools/waha-check.mjs --phone <digitos> --text <mensaje> [opciones]
   o: node tools/waha-check.mjs --phone <digitos> --exists [opciones]

Requeridos:
  --phone, -p   Numero de telefono (solo digitos, con lada, min 10)

Modo mensaje (requiere --text):
  --text,  -t   Mensaje a enviar

Modo check-exists:
  --exists      Consulta /api/contacts/check-exists e imprime JSON crudo

Opcionales (ambos modos):
  --url,   -u   Base URL WAHA (default: http://100.101.135.90:3000)
  --key,   -k   API Key (o env WAHA_API_KEY, default: clave interna)
  --session, -s Nombre de sesion (o env WAHA_SESSION, default: eminus)
  --help,  -h   Muestra esta ayuda
`);
  exit(code);
}

if (values.help || positionals.length > 0) {
  printUsageAndExit(values.help ? 0 : 1);
}

const phoneRaw = values.phone;
const text = values.text;
const doExists = values.exists === true;
const baseUrl = (values.url || INTERNAL_DEFAULTS.url).replace(/\/$/, '');
const apiKey = values.key || process.env.WAHA_API_KEY || INTERNAL_DEFAULTS.key;
const session = values.session || process.env.WAHA_SESSION || INTERNAL_DEFAULTS.session;

if (!phoneRaw) {
  console.error('Error: --phone es requerido');
  printUsageAndExit(1);
}
if (!doExists && !text) {
  console.error('Error: --text es requerido (o usa --exists para modo check)');
  printUsageAndExit(1);
}
if (!apiKey) {
  console.error('Error: API key requerida (--key o env WAHA_API_KEY)');
  exit(1);
}

// Normalización canónica México: solo dígitos, luego reglas de 10/12/13/14+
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
  throw new Error(`telefono invalido "${input}" — no coincide con formato México canónico`);
}

let canonical;
try {
  canonical = normalizePhoneMexico(phoneRaw);
} catch (err) {
  console.error(`Error: ${err.message}`);
  exit(1);
}

const chatId = `${canonical}@c.us`;

if (doExists) {
  // Modo --exists: GET check-exists
  const endpoint = `${baseUrl}/api/contacts/check-exists?session=${encodeURIComponent(session)}&phone=${encodeURIComponent(canonical)}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'X-Api-Key': apiKey
      },
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    const bodyText = await res.text();
    console.log(`HTTP ${res.status}`);
    console.log(bodyText);

    if (res.ok) {
      exit(0);
    } else {
      console.error(`Error: WAHA responded with ${res.status}`);
      exit(1);
    }
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      console.error('Error: timeout (10s) — ¿Tailscale conectado?');
    } else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message.includes('fetch failed')) {
      console.error(`Error de red: ${err.message} — ¿Tailscale conectado?`);
    } else {
      console.error(`Error: ${err.message}`);
    }
    exit(1);
  }
} else {
  // Modo envío de mensaje (original)
  const endpoint = `${baseUrl}/api/sendText`;
  const payload = { session, chatId, text };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': apiKey
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    const bodyText = await res.text();
    console.log(`HTTP ${res.status}`);
    console.log(bodyText);

    if (res.ok) {
      exit(0);
    } else {
      console.error(`Error: WAHA responded with ${res.status}`);
      exit(1);
    }
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      console.error('Error: timeout (10s) — ¿Tailscale conectado?');
    } else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message.includes('fetch failed')) {
      console.error(`Error de red: ${err.message} — ¿Tailscale conectado?`);
    } else {
      console.error(`Error: ${err.message}`);
    }
    exit(1);
  }
}