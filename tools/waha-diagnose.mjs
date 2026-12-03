#!/usr/bin/env node
// WAHA diagnostic script — checks session status and contact existence
// Usage: node tools/waha-diagnose.mjs --phone <número> [--url <url>] [--key <key>] [--session <name>]

import { parseArgs } from 'node:util';
import { exit } from 'node:process';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    phone: { type: 'string', short: 'p' },
    url: { type: 'string', short: 'u', default: 'http://100.101.135.90:3000' },
    key: { type: 'string', short: 'k' },
    session: { type: 'string', short: 's' },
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
Uso: node tools/waha-diagnose.mjs --phone <número> [opciones]

Requeridos:
  --phone, -p   Número de teléfono (cualquier formato, se normaliza a México 521+10)

Opcionales:
  --url,   -u   Base URL WAHA (default: http://100.101.135.90:3000)
  --key,   -k   API Key (o env WAHA_API_KEY, default: clave interna)
  --session, -s Nombre de sesión (o env WAHA_SESSION, default: eminus)
  --help,  -h   Muestra esta ayuda
`);
  exit(code);
}

if (values.help || positionals.length > 0) {
  printUsageAndExit(values.help ? 0 : 1);
}

const phoneRaw = values.phone;
const baseUrl = (values.url || INTERNAL_DEFAULTS.url).replace(/\/$/, '');
const apiKey = values.key || process.env.WAHA_API_KEY || INTERNAL_DEFAULTS.key;
const session = values.session || process.env.WAHA_SESSION || INTERNAL_DEFAULTS.session;

if (!phoneRaw) {
  console.error('Error: --phone es requerido');
  printUsageAndExit(1);
}
if (!apiKey) {
  console.error('Error: API key requerida (--key o env WAHA_API_KEY)');
  exit(1);
}

function normalizeMexicoPhone(input) {
  const digits = input.replace(/\D/g, '');
  if (digits.length === 10) {
    return '521' + digits;
  }
  if (digits.length === 12 && digits.startsWith('52')) {
    return '521' + digits.slice(2);
  }
  if (digits.length === 13 && digits.startsWith('521')) {
    return digits;
  }
  if (digits.length > 13) {
    return digits.slice(-13);
  }
  return null;
}

const canonical = normalizeMexicoPhone(phoneRaw);
if (!canonical) {
  console.error(`Error: teléfono inválido "${phoneRaw}" — no se pudo normalizar a formato México (521 + 10 dígitos)`);
  exit(1);
}

const TIMEOUT_MS = 8000;

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timeoutId);
    return res;
  } catch (err) {
    clearTimeout(timeoutId);
    throw err;
  }
}

async function checkSession() {
  const url = `${baseUrl}/api/sessions/${session}`;
  const res = await fetchWithTimeout(url, {
    headers: { 'X-Api-Key': apiKey }
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, data: body };
}

async function checkContact() {
  const url = `${baseUrl}/api/contacts/check-exists?session=${session}&phone=${canonical}`;
  const res = await fetchWithTimeout(url, {
    headers: { 'X-Api-Key': apiKey }
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, data: body };
}

async function main() {
  try {
    // 1. Estado de la sesión
    const sessionResult = await checkSession();
    const sessionStatus = sessionResult.data?.status || 'UNKNOWN';
    const meId = sessionResult.data?.me?.id || sessionResult.data?.id || 'N/A';

    console.log('=== Estado de la sesión ===');
    console.log(`status: ${sessionStatus}`);
    console.log(`me.id: ${meId}`);

    // 2. check-exists
    const contactResult = await checkContact();
    const numberExists = contactResult.data?.numberExists === true;
    const chatId = contactResult.data?.chatId || 'N/A';

    console.log('\n=== check-exists ===');
    console.log(`numberExists: ${numberExists}`);
    console.log(`chatId: ${chatId}`);

    // 3. Veredicto
    console.log('\n=== Veredicto ===');
    if (sessionStatus !== 'WORKING') {
      console.log('la sesión no está conectada (reescanea QR)');
    } else if (!numberExists) {
      console.log('el número no está en WhatsApp');
    } else {
      console.log(`listo para enviar al chatId canónico ${chatId}`);
    }

    exit(0);
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error('Error: timeout (8s) — ¿Tailscale conectado?');
    } else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message.includes('fetch failed')) {
      console.error(`Error de red: ${err.message} — ¿Tailscale conectado?`);
    } else {
      console.error(`Error: ${err.message}`);
    }
    exit(1);
  }
}

main();