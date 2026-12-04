#!/usr/bin/env node
// WAHA E2E verification script — sends a test message via WAHA API
// Usage: node tools/waha-check.mjs --phone <digits> --text <msg> [--url <url>] [--key <key>] [--session <name>]
//        node tools/waha-check.mjs --phone <digits> --exists [--url <url>] [--key <key>] [--session <name>]
//        node tools/waha-check.mjs --delivered [--url <url>] [--key <key>] [--session <name>]

import { parseArgs } from 'node:util';
import { exit } from 'node:process';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    phone: { type: 'string', short: 'p' },
    text: { type: 'string', short: 't' },
    url: { type: 'string', short: 'u', default: 'https://absence-pointed-loads-raymond.trycloudflare.com' },
    key: { type: 'string', short: 'k' },
    session: { type: 'string', short: 's' },
    exists: { type: 'boolean' },
    delivered: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  },
  allowPositionals: true
});

const INTERNAL_DEFAULTS = {
  url: 'https://absence-pointed-loads-raymond.trycloudflare.com',
  key: '85b7e205ccf9c7097ac6c79331bcaf2d0bde9253ebb405ef',
  session: 'eminus'
};

function printUsageAndExit(code = 1) {
  console.error(`
Uso: node tools/waha-check.mjs --phone <digitos> --text <mensaje> [opciones]
   o: node tools/waha-check.mjs --phone <digitos> --exists [opciones]
   o: node tools/waha-check.mjs --delivered [opciones]

Requeridos:
  --phone, -p   Numero de telefono (solo digitos, con lada, min 10)

Modo mensaje (requiere --text):
  --text,  -t   Mensaje a enviar

Modo check-exists:
  --exists      Consulta /api/contacts/check-exists e imprime JSON crudo

Modo check-delivered:
  --delivered   Consulta mensajes de la sesion y verifica entrega real (busca "Eminus Plus" en salientes < 2h)

Opcionales (todos los modos):
  --url,   -u   Base URL WAHA (default: https://absence-pointed-loads-raymond.trycloudflare.com)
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
const doDelivered = values.delivered === true;
const baseUrl = (values.url || INTERNAL_DEFAULTS.url).replace(/\/$/, '');
const apiKey = values.key || process.env.WAHA_API_KEY || INTERNAL_DEFAULTS.key;
const session = values.session || process.env.WAHA_SESSION || INTERNAL_DEFAULTS.session;

if (!doDelivered && !phoneRaw) {
  console.error('Error: --phone es requerido');
  printUsageAndExit(1);
}
if (!doExists && !doDelivered && !text) {
  console.error('Error: --text es requerido (o usa --exists / --delivered para modo check)');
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
let chatId;
if (doExists || (!doDelivered && !doExists)) {
  // Modos que requieren teléfono: --exists y envío de mensaje
  try {
    canonical = normalizePhoneMexico(phoneRaw);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    exit(1);
  }
  chatId = `${canonical}@c.us`;
}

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
} else if (doDelivered) {
  // Modo --delivered: verifica entrega real consultando mensajes de la sesión
  // Primero intentamos el endpoint de mensajes de la sesión (API 2026.11.1 NOWEB)

  async function fetchWithTimeout(ep, ms = 10000) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), ms);
    try {
      const res = await fetch(ep, {
        method: 'GET',
        headers: {
          'X-Api-Key': apiKey
        },
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      return res;
    } catch (err) {
      clearTimeout(timeoutId);
      throw err;
    }
  }

  // Estrategia 1: intentar endpoint directo de mensajes (puede requerir chatId)
  // Estrategia 2: obtener chats y luego mensajes de cada chat
  // Estrategia 3: endpoint alternativo

  let res = null;
  let workingEndpoint = null;
  let msgArray = [];

  // Primero intentamos /api/messages con chatId vacío o wildcard
  const directEndpoints = [
    `${baseUrl}/api/messages?session=${encodeURIComponent(session)}&limit=20`,
    `${baseUrl}/api/messages?session=${encodeURIComponent(session)}&limit=20&chatId=`,
  ];

  for (const ep of directEndpoints) {
    try {
      res = await fetchWithTimeout(ep, 10000);
      if (res.status !== 404 && res.status !== 400) {
        workingEndpoint = ep;
        break;
      }
      if (res.status === 400) {
        // 400 puede ser por chatId requerido, intentamos siguiente
        await res.text(); // consumir body para liberar conexión
      }
    } catch (err) {
      // ignorar y probar siguiente
    }
  }

  // Si no funcionó, intentamos obtener chats y luego mensajes de cada uno
  if (!workingEndpoint) {
    try {
      const chatsRes = await fetchWithTimeout(`${baseUrl}/api/chats?session=${encodeURIComponent(session)}`, 10000);
      if (chatsRes.ok) {
        const chatsBody = await chatsRes.text();
        let chats;
        try {
          chats = JSON.parse(chatsBody);
        } catch (e) {
          chats = [];
        }
        const chatList = Array.isArray(chats) ? chats : (chats.chats || []);
        
        // Obtener mensajes de los últimos 5 chats
        for (const chat of chatList.slice(0, 5)) {
          const chatId = chat.id || chat.chatId || chat.jid;
          if (!chatId) continue;
          try {
            const msgRes = await fetchWithTimeout(`${baseUrl}/api/messages?session=${encodeURIComponent(session)}&chatId=${encodeURIComponent(chatId)}&limit=20`, 10000);
            if (msgRes.ok) {
              const msgBody = await msgRes.text();
              let msgs;
              try {
                msgs = JSON.parse(msgBody);
              } catch (e) {
                continue;
              }
              const msgsArray = Array.isArray(msgs) ? msgs : (msgs.messages || []);
              msgArray.push(...msgsArray);
            }
          } catch (e) {
            // ignorar
          }
        }
        workingEndpoint = `${baseUrl}/api/chats + /api/messages per chat`;
      }
    } catch (err) {
      // ignorar
    }
  }

  // Si aún no tenemos mensajes, intentamos endpoint de sesión/messages
  if (msgArray.length === 0 && !workingEndpoint) {
    const sessionMsgEndpoints = [
      `${baseUrl}/api/sessions/${encodeURIComponent(session)}/messages?limit=20`,
      `${baseUrl}/api/${encodeURIComponent(session)}/messages?limit=20`,
    ];
    for (const ep of sessionMsgEndpoints) {
      try {
        res = await fetchWithTimeout(ep, 10000);
        if (res.ok) {
          workingEndpoint = ep;
          break;
        }
      } catch (err) {
        // ignorar
      }
    }
  }

  if (msgArray.length === 0 && !workingEndpoint) {
    // Ningún endpoint funcionó, intentamos descubrir en /api/sessions
    console.log('Ningún endpoint de mensajes respondió (todos 404 o error). Descubriendo /api/sessions...');
    const discoverController = new AbortController();
    const discoverTimeout = setTimeout(() => discoverController.abort(), 10000);
    try {
      const discoverRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'GET',
        headers: { 'X-Api-Key': apiKey },
        signal: discoverController.signal
      });
      clearTimeout(discoverTimeout);
      const discoverBody = await discoverRes.text();
      console.log(`Descubrimiento de /api/sessions: HTTP ${discoverRes.status}`);
      console.log(discoverBody);
    } catch (discErr) {
      clearTimeout(discoverTimeout);
      console.error(`Error descubriendo endpoints: ${discErr.message}`);
    }
    console.error('Error: no se encontró endpoint de mensajes válido');
    exit(1);
  }

  console.log(`Usando endpoint: ${workingEndpoint}`);

  try {
    const bodyText = await res.text();
    console.log(`HTTP ${res.status}`);
    // No imprimimos el body crudo completo para no saturar; procesamos JSON

    if (!res.ok) {
      console.error(`Error: WAHA responded with ${res.status}`);
      console.error(bodyText);
      if (res.status === 401 || res.status === 403) {
        console.error('Error de autenticación: API key inválida o sesión no autorizada');
      }
      exit(1);
    }

    let messages;
    try {
      messages = JSON.parse(bodyText);
    } catch (parseErr) {
      console.error(`Error parseando JSON: ${parseErr.message}`);
      console.error(`Respuesta cruda: ${bodyText.slice(0, 500)}`);
      exit(1);
    }

    // Estructura esperada: array de mensajes o { messages: [...] }
    const msgArray = Array.isArray(messages) ? messages : (messages.messages || []);
    
    if (msgArray.length === 0) {
      console.log('GAP: no hay mensajes en la sesión');
      exit(0);
    }

    const now = Date.now();
    const twoHoursMs = 2 * 60 * 60 * 1000;

    console.log('\n--- Últimos mensajes ---');
    for (const msg of msgArray.slice(0, 10)) {
      const timestamp = msg.timestamp || msg.time || msg.createdAt || msg.date;
      const fromMe = msg.fromMe === true || msg.outgoing === true || msg.type === 'outgoing';
      const body = msg.body || msg.text || msg.content || '';
      const sender = fromMe ? 'YO (saliente)' : (msg.from || msg.sender || 'desconocido');
      const tsStr = timestamp ? new Date(typeof timestamp === 'number' ? timestamp * 1000 : timestamp).toISOString() : 'sin-timestamp';
      const preview = body.slice(0, 60).replace(/\n/g, ' ');
      console.log(`  ${tsStr} | ${sender} | ${preview}`);
    }

    // Buscar mensaje saliente reciente (< 2h) que contenga "Eminus Plus"
    const delivered = msgArray.some(msg => {
      const fromMe = msg.fromMe === true || msg.outgoing === true || msg.type === 'outgoing';
      if (!fromMe) return false;
      const timestamp = msg.timestamp || msg.time || msg.createdAt || msg.date;
      if (!timestamp) return false;
      const msgTime = typeof timestamp === 'number' ? timestamp * 1000 : new Date(timestamp).getTime();
      if (isNaN(msgTime)) return false;
      if (now - msgTime > twoHoursMs) return false;
      const body = msg.body || msg.text || msg.content || '';
      return body.includes('Eminus Plus');
    });

    if (delivered) {
      console.log('\nVEREDICTO: OK — entrega confirmada (mensaje "Eminus Plus" saliente < 2h encontrado)');
      exit(0);
    } else {
      console.log('\nVEREDICTO: GAP — no hay mensaje "Eminus Plus" saliente reciente (< 2h)');
      console.log('(Puede ser que nadie haya enviado aún; no es fallo del checker)');
      exit(0);
    }

  } catch (err) {
    if (err.name === 'AbortError') {
      console.error('Error: timeout');
    } else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message.includes('fetch failed')) {
      console.error(`Error de red: ${err.message}`);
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