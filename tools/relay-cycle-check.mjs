// tools/relay-cycle-check.mjs
// Diagnóstico real del ciclo relay: enroll → verify → account → state
// Corre en Node (sin deps) contra producción. Uso: node tools/relay-cycle-check.mjs --phone 2283119258 [--code 123456]

import { createHmac } from 'crypto';

const RELAY_URL = 'https://eminusplus.vercel.app';
const PHONE = process.argv.includes('--phone')
  ? process.argv[process.argv.indexOf('--phone') + 1]
  : (process.env.EP_TEST_PHONE || '2283119258');
const CODE = process.argv.includes('--code')
  ? process.argv[process.argv.indexOf('--code') + 1]
  : (process.env.EP_TEST_CODE || '');

function sanitizePhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (d.length === 10) return '521' + d;
  if (d.length === 12 && d.startsWith('52')) return '521' + d.slice(2);
  if (d.length === 13 && d.startsWith('521')) return d;
  if (d.length > 13) {
    const last13 = d.slice(-13);
    return last13.startsWith('521') ? last13 : '';
  }
  return '';
}

const CLEAN_PHONE = sanitizePhone(PHONE);

async function post(path, body, token = null) {
  const headers = { 
    'Content-Type': 'application/json',
    'Origin': 'chrome-extension://hhmkanfafjomoffacpahenjnehfcnhaj'
  };
  if (token) headers['X-EP-Token'] = token;
  const res = await fetch(RELAY_URL + path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json, headers: Object.fromEntries(res.headers) };
}

async function enroll() {
  console.log('\n=== STEP 1: enroll ===');
  console.log('Phone:', CLEAN_PHONE);
  const res = await post('/api/wa/enroll', { phone: CLEAN_PHONE });
  console.log('Status:', res.status, res.ok ? 'OK' : 'FAIL');
  console.log('Body:', JSON.stringify(res.json, null, 2));
  return res;
}

async function verify(enrollRes) {
  if (!CODE) {
    console.log('\n=== STEP 2: verify ===');
    console.log('SKIPPED: no --code provided. Set EP_TEST_CODE or pass --code <OTP>');
    return null;
  }
  console.log('\n=== STEP 2: verify ===');
  console.log('Code:', CODE);
  const res = await post('/api/wa/verify', { phone: CLEAN_PHONE, code: CODE });
  console.log('Status:', res.status, res.ok ? 'OK' : 'FAIL');
  console.log('Body:', JSON.stringify(res.json, null, 2));
  return res;
}

async function account(token) {
  console.log('\n=== STEP 3: account (register) ===');
  // Simula epnCollectAccountPayload con datos mínimos
  const payload = {
    phone: CLEAN_PHONE,
    eminusToken: 'test-token-' + Date.now(), // token dummy; el server validará
    schedule: { mode: 'event', time: '08:00', days: '1,2,3,4,5' },
    reminders: [],
    onNew: false,
    onDue: false
  };
  console.log('Payload:', JSON.stringify(payload, null, 2));
  const res = await post('/api/wa/account', payload, token);
  console.log('Status:', res.status, res.ok ? 'OK' : 'FAIL');
  console.log('Body:', JSON.stringify(res.json, null, 2));
  return res;
}

async function state(token) {
  console.log('\n=== STEP 4: state ===');
  // No hay endpoint /api/wa/state en el relay actual; simulamos consultando account status
  // o usamos un endpoint genérico si existe. Por ahora solo log.
  console.log('(No hay endpoint /state en relay; omitido)');
  return { skipped: true };
}

async function main() {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║  relay-cycle-check — diagnóstico contra producción           ║');
  console.log('║  Relay:', RELAY_URL.padEnd(52), '║');
  console.log('║  Phone:', PHONE, '→', CLEAN_PHONE.padEnd(48), '║');
  console.log('╚══════════════════════════════════════════════════════════════╝');

  if (!CLEAN_PHONE) {
    console.error('❌ Teléfono inválido:', PHONE);
    process.exit(1);
  }

  try {
    const e = await enroll();
    const v = await verify(e);
    const token = v?.json?.token || null;
    await account(token);
    await state(token);

    console.log('\n╔══════════════════════════════════════════════════════════════╗');
    console.log('║  RESUMEN                                                      ║');
    console.log('║  enroll:', (e.ok ? '✅ OK' : '❌ FAIL (' + e.status + ')').padEnd(52), '║');
    console.log('║  verify:', (v ? (v.ok ? '✅ OK' : '❌ FAIL (' + v.status + ')') : '⏭️  SKIP (no code)').padEnd(52), '║');
    console.log('║  account:', (token ? '✅ attempted' : '❌ no token').padEnd(52), '║');
    console.log('╚══════════════════════════════════════════════════════════════╝');

    if (!e.ok) {
      console.log('\n⚠️  enroll falló — el relay puede estar caído o el teléfono no válido.');
      process.exit(1);
    }
    if (v && !v.ok) {
      console.log('\n⚠️  verify falló — código OTP inválido o expirado.');
      process.exit(1);
    }
  } catch (err) {
    console.error('\n💥 Error de red/inesperado:', err);
    process.exit(1);
  }
}

main();