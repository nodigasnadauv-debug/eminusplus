#!/usr/bin/env node
// WAHA diagnóstico — salud de sesión + credenciales
// Uso: node tools/waha-diagnose.mjs [--url <url>] [--key <key>] [--session <name>] [--relay <url>] [--vmkey <key>]

import { parseArgs } from 'node:util';
import { exit } from 'node:process';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    url: { type: 'string', short: 'u' },
    key: { type: 'string', short: 'k' },
    session: { type: 'string', short: 's' },
    relay: { type: 'string', short: 'r' },
    vmkey: { type: 'string', short: 'v' },
    help: { type: 'boolean', short: 'h' }
  },
  allowPositionals: true
});

const ENV_DEFAULTS = {
  wahaUrl: 'https://absence-pointed-loads-raymond.trycloudflare.com',
  wahaApiKey: '85b7e205ccf9c7097ac6c79331bcaf2d0bde9253ebb405ef',
  session: 'eminus',
  relayUrl: 'https://eminusplus.vercel.app',
  vmKey: 'ef51ca2ae1ba43631beb52c85d43950767ca1d919ba715bb9b97c5c61d30372c'
};

function printUsageAndExit(code = 1) {
  console.error(`
Uso: node tools/waha-diagnose.mjs [opciones]

Opcionales:
  --url,    -u   WAHA URL (default: ${ENV_DEFAULTS.wahaUrl})
  --key,    -k   WAHA API Key (o env WAHA_API_KEY, default: clave interna)
  --session,-s   Nombre de sesión (o env WAHA_SESSION, default: eminus)
  --relay,  -r   Relay URL (o env RELAY_URL, default: ${ENV_DEFAULTS.relayUrl})
  --vmkey,  -v   X-VM-Key para relay (o env VM_KEY, default: clave interna)
  --help,   -h   Muestra esta ayuda
`);
  exit(code);
}

if (values.help || positionals.length > 0) {
  printUsageAndExit(values.help ? 0 : 1);
}

const WAHA_URL = (values.url || process.env.WAHA_URL || ENV_DEFAULTS.wahaUrl).replace(/\/$/, '');
const WAHA_API_KEY = values.key || process.env.WAHA_API_KEY || ENV_DEFAULTS.wahaApiKey;
const SESSION = values.session || process.env.WAHA_SESSION || ENV_DEFAULTS.session;
const RELAY_URL = (values.relay || process.env.RELAY_URL || ENV_DEFAULTS.relayUrl).replace(/\/$/, '');
const VM_KEY = values.vmkey || process.env.VM_KEY || ENV_DEFAULTS.vmKey;

const TIMEOUT_MS = 8000;
const ORIGIN = 'chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf';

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

function logStep(label, detail = '') {
  console.log(`[${label}] ${detail}`);
}

function logFail(msg) {
  console.error(`[FAIL] ${msg}`);
}

function logGap(msg) {
  console.warn(`[GAP] ${msg}`);
}

function logOk(msg) {
  console.log(`[OK] ${msg}`);
}

async function main() {
  let hardFail = false;
  let hasGap = false;

  // 1. Túnel: GET /api/version con X-Api-Key
  logStep('1/6', `Túnel → ${WAHA_URL}/api/version`);
  try {
    const versionRes = await fetchWithTimeout(`${WAHA_URL}/api/version`, {
      headers: { 'X-Api-Key': WAHA_API_KEY }
    });
    if (!versionRes.ok) {
      if (versionRes.status === 401 || versionRes.status === 403) {
        logFail('WAHA_API_KEY inválida');
        hardFail = true;
      } else {
        logFail(`túnel/WAHA caído — HTTP ${versionRes.status} — revisar ep-tunnel y servicio WAHA`);
        hardFail = true;
      }
    } else {
      const versionData = await versionRes.json().catch(() => ({}));
      logOk(`WAHA responde (engine: ${versionData.engine || 'desconocido'})`);

      // 2. Motor: engine NOWEB esperado
      const engine = versionData.engine;
      if (engine === 'NOWEB') {
        logOk('Engine NOWEB (esperado)');
      } else if (engine) {
        logGap(`Engine inesperado: ${engine} (se esperaba NOWEB)`);
        hasGap = true;
      } else {
        logGap('Engine no reportado en /api/version');
        hasGap = true;
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      logFail('túnel/WAHA caído — timeout (8s) — revisar ep-tunnel y servicio WAHA');
    } else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message.includes('fetch failed')) {
      logFail(`túnel/WAHA caído — ${err.message} — revisar ep-tunnel y servicio WAHA`);
    } else {
      logFail(`túnel/WAHA caído — ${err.message}`);
    }
    hardFail = true;
  }

  if (hardFail) {
    console.log('\n=== RESUMEN ===');
    console.log('FAIL — diagnóstico detenido en primer fallo duro');
    exit(1);
  }

  // 3. Sesión: GET /api/sessions
  logStep('3/6', `Sesión → ${WAHA_URL}/api/sessions`);
  try {
    const sessionsRes = await fetchWithTimeout(`${WAHA_URL}/api/sessions`, {
      headers: { 'X-Api-Key': WAHA_API_KEY }
    });
    if (!sessionsRes.ok) {
      logFail(`Error consultando sesiones: HTTP ${sessionsRes.status}`);
      hardFail = true;
    } else {
      const sessionsData = await sessionsRes.json().catch(() => ([]));
      const sessionData = sessionsData.find(s => s.name === SESSION);
      if (!sessionData) {
        logFail(`Sesión "${SESSION}" no existe en WAHA`);
        hardFail = true;
      } else {
        const status = sessionData.status;
        logOk(`Sesión "${SESSION}" existe (status: ${status})`);
        if (status !== 'WORKING' && status !== 'CONNECTED') {
          logGap(`Sesión deslogueada — re-escanear QR (status actual: ${status})`);
          hasGap = true;
        }
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      logFail('Timeout consultando sesiones (8s)');
    } else {
      logFail(`Error consultando sesiones: ${err.message}`);
    }
    hardFail = true;
  }

  if (hardFail) {
    console.log('\n=== RESUMEN ===');
    console.log('FAIL — diagnóstico detenido en fallo duro');
    exit(1);
  }

  // 4. Motor ya verificado en paso 1 (engine NOWEB)

  // 5. Cerebro: GET /api/wa/tunnel-url desde relay
  logStep('5/6', `Cerebro → ${RELAY_URL}/api/wa/tunnel-url`);
  try {
    const tunnelRes = await fetchWithTimeout(`${RELAY_URL}/api/wa/tunnel-url`, {
      headers: { 'X-VM-Key': VM_KEY, 'Origin': ORIGIN }
    });
    if (!tunnelRes.ok) {
      logGap(`Relay /api/wa/tunnel-url HTTP ${tunnelRes.status} — no se pudo validar URL`);
      hasGap = true;
    } else {
      const tunnelData = await tunnelRes.json().catch(() => ({}));
      const relayUrl = tunnelData.url || tunnelData.tunnelUrl || tunnelData;
      if (relayUrl) {
        const normalizedRelay = relayUrl.replace(/\/$/, '');
        const normalizedWaha = WAHA_URL.replace(/\/$/, '');
        if (normalizedRelay === normalizedWaha) {
          logOk('URL WAHA sincronizada con relay');
        } else {
          logGap(`URL desincronizada: relay="${normalizedRelay}" vs WAHA_URL="${normalizedWaha}"`);
          hasGap = true;
        }
      } else {
        logGap('Relay no devolvió URL de túnel válida');
        hasGap = true;
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      logGap('Timeout consultando relay (8s)');
    } else {
      logGap(`Error consultando relay: ${err.message}`);
    }
    hasGap = true;
  }

  // 6. Resumen final
  console.log('\n=== RESUMEN ===');
  if (hardFail) {
    console.log('FAIL — fallo duro detectado');
    exit(1);
  } else if (hasGap) {
    console.log('GAP — advertencias operativas (ver arriba)');
    exit(0);
  } else {
    console.log('OK — WAHA vivo, sesión eminus WORKING, engine NOWEB, URL sincronizada');
    exit(0);
  }
}

main();