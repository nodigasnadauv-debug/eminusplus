#!/usr/bin/env node
// flow-sim.mjs — Simulacro E2E del flujo completo WA (PC operador, sin navegador)
// Uso: node tools/flow-sim.mjs --phone <num> [--secret <secret>] [--vmsecret <vmsecret>] [--code <otp>] [--skip-send] [--help]

import crypto from 'crypto';
// fetch is global in Node.js 18+

const DEFAULT_EXT_ID = 'nihoflbdkeoanlblkbfpneoecllcpocf'; // nuevo ID
const DEFAULT_ORIGIN = `chrome-extension://${DEFAULT_EXT_ID}`;
const RELAY_URL = 'https://eminusplus.vercel.app';

// Simple argument parser
function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {};
  let positional = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        opts[key] = next;
        i++;
      } else {
        opts[key] = true;
      }
    } else if (!positional) {
      positional = arg;
    }
  }
  if (positional) opts._cmd = positional;
  return opts;
}

function printHelp() {
  console.log(`
Uso: node tools/flow-sim.mjs [comando] [opciones]

Comandos:
  (sin comando)        E2E flow completo: enroll → verify → account → send → unregister → state (VM)
  data                 Simula paso VM→datos→ciclo: POST /api/wa/data → GET/POST /api/wa/cycle

E2E flow (sin comando):
  Requerido:
    --phone <number>     Teléfono (ej. 5512345678 o +52 1 55 1234 5678)
  Opcional:
    --secret <string>    WAHA_RELAY_SECRET (HMAC secret para OTP/token)
    --vmsecret <string>  VM secret para /api/wa/state (X-VM-Key)
    --code <string>      Código OTP a usar en lugar de calcular (si no hay --secret)
    --skip-send          Saltar paso /api/wa/send (no envía WhatsApp real)
    --origin <string>    Origen extensión (default: ${DEFAULT_ORIGIN})
    --relay-url <string> URL base del relay (default: ${RELAY_URL})
    --help, -h           Mostrar esta ayuda

Modo data:
  Requerido (variables de entorno):
    VM_CYCLE_SECRET      Secreto VM para X-VM-Key en /api/wa/data y /api/wa/cycle
    RELAY_URL            URL base del relay (override --relay-url)
  Opcional:
    --relay-url <string> URL base del relay (default: ${RELAY_URL})

Variables de entorno alternativas (E2E flow):
  RELAY_OTP_SECRET, WAHA_RELAY_SECRET  → --secret
  VM_SECRET, WM_VM_SECRET, EP_VM_SECRET → --vmsecret

Variables de entorno (modo data):
  EP_SIM=1               Activa modo data (alternativa al comando 'data')
  VM_CYCLE_SECRET        Secreto VM (requerido)
  RELAY_URL              URL base (requerido)
`);
}

const opts = parseArgs();

// Detectar modo data: comando 'data' o variable EP_SIM=1
const IS_DATA_MODE = opts._cmd === 'data' || process.env.EP_SIM === '1';

const BASE_URL = opts.relayUrl || opts['relay-url'] || process.env.RELAY_URL || RELAY_URL;

if (IS_DATA_MODE) {
  // Modo data: requiere VM_CYCLE_SECRET y RELAY_URL
  const VM_CYCLE_SECRET = process.env.VM_CYCLE_SECRET;
  if (!VM_CYCLE_SECRET) {
    console.error('❌ Falta VM_CYCLE_SECRET (requerido para modo data)');
    process.exit(2);
  }
  if (!BASE_URL || BASE_URL === RELAY_URL) {
    // Allow default RELAY_URL but warn if not explicitly set via env
    if (!process.env.RELAY_URL) {
      console.error('❌ Falta RELAY_URL en variables de entorno (requerido para modo data)');
      process.exit(2);
    }
  }
  runDataMode(BASE_URL, VM_CYCLE_SECRET).catch(e => {
    console.error('Error fatal:', e);
    process.exit(1);
  });
} else {
  // Modo E2E original: requiere --phone
  const PHONE = normalizePhoneMX(opts.phone);
  if (!PHONE) {
    console.error('❌ Teléfono inválido. Usa formato 5512345678 o +52 1 55 1234 5678');
    process.exit(1);
  }

  const SECRET = opts.secret || process.env.RELAY_OTP_SECRET || process.env.WAHA_RELAY_SECRET;
  const VM_SECRET = opts.vmsecret || process.env.VM_SECRET || process.env.WM_VM_SECRET || process.env.EP_VM_SECRET;
  const OTP_CODE = opts.code;
  const SKIP_SEND = opts.skipSend === true || opts.skipSend === 'true' || opts['skip-send'] === true || opts['skip-send'] === 'true';
  const ORIGIN = opts.origin || DEFAULT_ORIGIN;

  run(SECRET, VM_SECRET, OTP_CODE, SKIP_SEND, ORIGIN, BASE_URL, PHONE).catch(e => {
    console.error('Error fatal:', e);
    process.exit(1);
  });
}

function normalizePhoneMX(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return '521' + d;
  if (d.length === 12 && d.startsWith('52')) return '521' + d.slice(2);
  if (d.length === 13 && d.startsWith('521')) return d;
  return null;
}

async function hmacSHA256Hex(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function getOTP(secret, phone, windowOffset = 0) {
  const window = Math.floor(Date.now() / 600000) + windowOffset; // 10-min windows
  return hmacSHA256Hex(secret, phone + ':' + window).then(h => h.replace(/\D/g, '').slice(0, 6).padStart(6, '0'));
}

async function verifyOTP(secret, phone, code) {
  for (let w = -1; w <= 1; w++) {
    const otp = await getOTP(secret, phone, w);
    if (otp === String(code).padStart(6, '0')) return true;
  }
  return false;
}

function base64url(data) {
  return Buffer.from(JSON.stringify(data)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

async function makeToken(secret, phone) {
  const payload = { phone, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 };
  const p = base64url(payload);
  const sig = await hmacSHA256Hex(secret, p);
  return p + '.' + sig;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ua = Buffer.from(a);
  const ub = Buffer.from(b);
  let diff = ua.length ^ ub.length;
  const len = Math.min(ua.length, ub.length);
  for (let i = 0; i < len; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

function makePost(baseUrl, origin) {
  return async function post(path, body, extraHeaders = {}, timeoutMs = 10000) {
    const url = `${baseUrl}${path}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': origin,
          ...extraHeaders
        },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const text = await res.text().catch(() => '');
      let json;
      try { json = JSON.parse(text); } catch { json = { raw: text }; }
      return { status: res.status, ok: res.ok, json, raw: text };
    } catch (e) {
      if (e.name === 'AbortError' || e.code === 'ECONNABORTED') {
        return { status: 0, ok: false, json: { error: 'timeout' }, raw: 'timeout' };
      }
      throw e;
    } finally {
      clearTimeout(timeout);
    }
  };
}

function makeGet(baseUrl, origin) {
  return async function get(path, extraHeaders = {}, timeoutMs = 10000) {
    const url = `${baseUrl}${path}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: {
          'Origin': origin,
          ...extraHeaders
        },
        signal: controller.signal
      });
      const text = await res.text().catch(() => '');
      let json;
      try { json = JSON.parse(text); } catch { json = { raw: text }; }
      return { status: res.status, ok: res.ok, json, raw: text };
    } catch (e) {
      if (e.name === 'AbortError' || e.code === 'ECONNABORTED') {
        return { status: 0, ok: false, json: { error: 'timeout' }, raw: 'timeout' };
      }
      throw e;
    } finally {
      clearTimeout(timeout);
    }
  };
}

async function runDataMode(baseUrl, vmCycleSecret) {
  const origin = DEFAULT_ORIGIN;
  const post = makePost(baseUrl, origin);
  const get = makeGet(baseUrl, origin);

  let step = 0;
  let failedStep = null;
  const results = [];

  function logStepLocal(name, ok, status, body) {
    step++;
    const mark = ok ? '✅' : '❌';
    const label = `${mark} Paso ${step}: ${name} — HTTP ${status}`;
    console.log(label);
    const bodyStr = typeof body === 'object' ? JSON.stringify(body) : String(body || '');
    const truncated = bodyStr.length > 200 ? bodyStr.slice(0, 200) + '…' : bodyStr;
    if (truncated) console.log(truncated);
    results.push({ step, name, ok, status, body });
    if (!ok) failedStep = name;
  }

  console.log('=== Simulador VM→datos→ciclo ===');
  console.log(`Relay: ${baseUrl}`);
  console.log('');

  // Paso 1: POST /api/wa/data (reporte VM)
  console.log('--- Paso 1: POST /api/wa/data (reporte VM) ---');
  const futureDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const dataPayload = {
    phone: '5212283119258',
    courses: [{ idCurso: 1, nombre: 'Curso simulado' }],
    activities: [{
      idCurso: 1,
      idActividad: 'sim-1',
      titulo: 'Tarea simulada',
      fechaTermino: futureDate,
      estadoEntrega: 'Pendiente'
    }]
  };
  const dataRes = await post('/api/wa/data', dataPayload, { 'X-VM-Key': vmCycleSecret }, 15000);
  logStepLocal('data', dataRes.ok, dataRes.status, dataRes.json);

  // Paso 2: GET /api/wa/cycle (consultar ciclo)
  console.log('\n--- Paso 2: GET /api/wa/cycle (consultar ciclo) ---');
  const cycleGetRes = await get('/api/wa/cycle', { 'X-VM-Key': vmCycleSecret }, 10000);
  logStepLocal('cycle-get', cycleGetRes.ok, cycleGetRes.status, cycleGetRes.json);

  // Paso 3: POST /api/wa/cycle (ejecutar ciclo)
  console.log('\n--- Paso 3: POST /api/wa/cycle (ejecutar ciclo) ---');
  const cyclePostRes = await post('/api/wa/cycle', {}, { 'X-VM-Key': vmCycleSecret }, 15000);
  logStepLocal('cycle-post', cyclePostRes.ok, cyclePostRes.status, cyclePostRes.json);

  // Verificar si la cola contiene el mensaje esperado
  console.log('\n--- Verificación: cola contiene mensaje esperado ---');
  let queueOk = false;
  let queueDetail = '';
  if (cyclePostRes.ok && cyclePostRes.json && cyclePostRes.json.queue) {
    const queue = cyclePostRes.json.queue;
    const expected = queue.find(m => m.kind === 'event' || m.kind === 'due');
    if (expected && expected.items && expected.items.length > 0) {
      queueOk = true;
      queueDetail = `Encontrado: kind=${expected.kind}, items=${expected.items.length}`;
    } else {
      queueDetail = 'Cola vacía o sin mensaje kind event/due con items';
    }
  } else if (cycleGetRes.ok && cycleGetRes.json && cycleGetRes.json.queue) {
    const queue = cycleGetRes.json.queue;
    const expected = queue.find(m => m.kind === 'event' || m.kind === 'due');
    if (expected && expected.items && expected.items.length > 0) {
      queueOk = true;
      queueDetail = `Encontrado (GET): kind=${expected.kind}, items=${expected.items.length}`;
    } else {
      queueDetail = 'Cola vacía o sin mensaje kind event/due con items (GET)';
    }
  } else {
    queueDetail = 'No se pudo obtener cola del ciclo';
  }
  logStepLocal('queue-check', queueOk, queueOk ? 200 : 404, queueDetail);

  // Resumen final
  console.log('\n=== RESUMEN ===');
  const allOk = results.every(r => r.ok);
  for (const r of results) {
    const mark = r.ok ? '✅' : '❌';
    console.log(`${mark} ${r.name}: HTTP ${r.status}`);
  }
  if (allOk) {
    console.log('\n🎉 Data mode OK');
    process.exit(0);
  } else {
    console.log(`\n💥 Data mode FALLÓ en ${failedStep}`);
    process.exit(1);
  }
}

async function run(SECRET, VM_SECRET, OTP_CODE, SKIP_SEND, ORIGIN, BASE_URL, PHONE) {
  const post = makePost(BASE_URL, ORIGIN);
  const get = makeGet(BASE_URL, ORIGIN);

  let step = 0;
  let failedStep = null;
  const results = [];

  function logStep(name, ok, status, body) {
    step++;
    const mark = ok ? '✅' : '❌';
    const label = `${mark} Paso ${step}: ${name} — HTTP ${status}`;
    console.log(label);
    const bodyStr = typeof body === 'object' ? JSON.stringify(body) : String(body || '');
    const truncated = bodyStr.length > 200 ? bodyStr.slice(0, 200) + '…' : bodyStr;
    if (truncated) console.log(truncated);
    results.push({ step, name, ok, status, body });
    if (!ok) failedStep = name;
  }

  console.log('=== E2E Flow Simulator ===');
  console.log(`Teléfono: ${PHONE}`);
  console.log(`Origen: ${ORIGIN}`);
  console.log(`Relay: ${BASE_URL}`);
  console.log(`Secret: ${SECRET ? 'SET' : 'NOT SET (needs --code for verify)'}`);
  console.log(`VM Secret: ${VM_SECRET ? 'SET' : 'NOT SET (state will fail)'}`);
  console.log(`Skip send: ${SKIP_SEND ? 'YES' : 'NO'}`);
  console.log('');

  // Paso 1: enroll
  console.log('--- Paso 1: enroll ---');
  const enrollRes = await post('/api/wa/enroll', { phone: PHONE }, {}, 15000);
  logStep('enroll', enrollRes.ok, enrollRes.status, enrollRes.json);

  // Paso 2: verify
  console.log('\n--- Paso 2: verify ---');
  let otp = OTP_CODE;
  let token = null;
  if (!otp) {
    if (!SECRET) {
      logStep('verify', false, 0, { error: 'No secret available and no --code provided. Provide --secret or --code.' });
    } else {
      otp = await getOTP(SECRET, PHONE);
      console.log(`  Calculated OTP: ${otp}`);
    }
  }
  if (otp) {
    const verifyRes = await post('/api/wa/verify', { phone: PHONE, code: otp }, {}, 10000);
    logStep('verify', verifyRes.ok, verifyRes.status, verifyRes.json);
    if (verifyRes.ok && verifyRes.json.token) {
      token = verifyRes.json.token;
    }
  }

  // Paso 3: account
  console.log('\n--- Paso 3: account ---');
  if (token) {
    const accountPayload = {
      phone: PHONE,
      eminusToken: 'demo-token-' + Date.now(),
      schedule: { time: '09:00', days: ['lun', 'mar', 'mié', 'jue', 'vie'] },
      reminders: [
        { idActividad: 'demo-act-1', thresholdHours: 24, mode: 'due' }
      ],
      onNew: true,
      onDue: true
    };
    const accountRes = await post('/api/wa/account', accountPayload, { Authorization: `Bearer ${token}` }, 10000);
    logStep('account', accountRes.ok, accountRes.status, accountRes.json);
  } else {
    logStep('account', false, 0, { error: 'No token from verify step' });
  }

  // Paso 4: send (probar)
  console.log('\n--- Paso 4: send ---');
  if (SKIP_SEND) {
    logStep('send', true, 0, { skipped: true, reason: '--skip-send flag' });
  } else if (token) {
    const sendPayload = {
      token,
      kind: 'event',
      items: [
        { titulo: 'Test E2E Flow', curso: 'Simulación', vence: 'hoy 23:59' }
      ]
    };
    const sendRes = await post('/api/wa/send', sendPayload, {}, 15000);
    logStep('send', sendRes.ok, sendRes.status, sendRes.json);
  } else {
    logStep('send', false, 0, { error: 'No token from verify step' });
  }

  // Paso 5: unregister
  console.log('\n--- Paso 5: unregister ---');
  if (token) {
    const unregRes = await post('/api/wa/unregister', { phone: PHONE }, { Authorization: `Bearer ${token}` }, 10000);
    logStep('unregister', unregRes.ok, unregRes.status, unregRes.json);
  } else {
    logStep('unregister', false, 0, { error: 'No token from verify step' });
  }

  // Paso 6: state (VM)
  console.log('\n--- Paso 6: state (VM) ---');
  if (VM_SECRET) {
    const stateRes = await get('/api/wa/state', { 'X-VM-Key': VM_SECRET }, 10000);
    logStep('state', stateRes.ok, stateRes.status, stateRes.json);
  } else {
    logStep('state', false, 0, { error: 'No VM secret (--vmsecret or VM_SECRET env)' });
  }

  // Resumen final
  console.log('\n=== RESUMEN ===');
  const allOk = results.every(r => r.ok);
  for (const r of results) {
    const mark = r.ok ? '✅' : '❌';
    console.log(`${mark} ${r.name}: HTTP ${r.status}`);
  }
  if (allOk) {
    console.log('\n🎉 E2E OK');
    process.exit(0);
  } else {
    console.log(`\n💥 E2E FALLÓ en ${failedStep}`);
    process.exit(1);
  }
}