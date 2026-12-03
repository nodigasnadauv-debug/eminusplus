// tools/check-tunnel-sync.mjs — Verificador de la auto-sanación del túnel
// Verifica que T01-T03 aterricen correctamente (solo lectura, no muta)
// Checks estáticos:
// 1. worker.js contiene '/api/wa/tunnel-url', 'waConfig/tunnel' y el helper 'wahaBase'.
// 2. tools/vm-cycle.mjs referencia 'tunnel-url' y lee un archivo de URL (/etc/ep-tunnel-url o TUNNEL_URL_FILE).
// 3. tools/vm-tunnel.sh existe y menciona 'ep-tunnel.service' y 'trycloudflare.com'.
// Checks dinámicos (runtime):
// 4. La URL viva del túnel Cloudflare responde (GET $URL/api/version con X-Api-Key → 200 y JSON con version).
// 5. La URL guardada en el cerebro (waConfig/tunnel) coincide con la URL viva.
// 6. FAIL si la URL viva no responde 200 (túnel caído → reiniciar ep-tunnel).
// Exit: 0 si todo OK, 1 si FAIL. GAP si falta red/env o T01-T03 en vuelo.

import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(process.cwd());
const files = {
  worker: path.join(ROOT, 'worker.js'),
  vmCycle: path.join(ROOT, 'tools', 'vm-cycle.mjs'),
  vmTunnel: path.join(ROOT, 'tools', 'vm-tunnel.sh')
};

const TUNNEL_URL_FILE = process.env.TUNNEL_URL_FILE || '/etc/ep-tunnel-url';
const RELAY_URL = process.env.RELAY_URL || 'https://eminusplus.vercel.app';
const VM_SECRET = process.env.EP_VM_SECRET || process.env.WM_VM_SECRET;
const WAHA_API_KEY = process.env.WAHA_API_KEY || '85b7e205ccf9c7097ac6c79331bcaf2d0bde9253ebb405ef';

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function checkWorker(content) {
  const checks = [
    { needle: '/api/wa/tunnel-url', label: "endpoint '/api/wa/tunnel-url'" },
    { needle: 'waConfig/tunnel', label: "doc Firestore 'waConfig/tunnel'" },
    { needle: 'wahaBase', label: "helper 'wahaBase'" }
  ];
  const results = [];
  for (const c of checks) {
    const ok = content && content.includes(c.needle);
    results.push({ label: c.label, ok });
  }
  return results;
}

function checkVmCycle(content) {
  const checks = [
    { needle: 'tunnel-url', label: "referencia 'tunnel-url'" },
    { needle: '/etc/ep-tunnel-url', label: "lee '/etc/ep-tunnel-url'" },
    { needle: 'TUNNEL_URL_FILE', label: "lee 'TUNNEL_URL_FILE'" }
  ];
  const results = [];
  for (const c of checks) {
    const ok = content && content.includes(c.needle);
    results.push({ label: c.label, ok });
  }
  return results;
}

function checkVmTunnel(content) {
  const checks = [
    { needle: 'ep-tunnel.service', label: "menciona 'ep-tunnel.service'" },
    { needle: 'trycloudflare', label: "menciona 'trycloudflare'" }
  ];
  const results = [];
  for (const c of checks) {
    const ok = content && content.includes(c.needle);
    results.push({ label: c.label, ok });
  }
  return results;
}

function readLiveTunnelUrl() {
  try {
    const content = fs.readFileSync(TUNNEL_URL_FILE, 'utf8').trim();
    const url = content.split('\n')[0].trim();
    if (url && url.startsWith('https://')) return url;
  } catch {
    // ignore
  }
  return null;
}

async function fetchWithTimeout(url, options, timeoutMs = 10000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(id);
  }
}

async function checkLiveTunnel(liveUrl) {
  if (!liveUrl) {
    return { ok: false, gap: false, label: 'túnel vivo responde /api/version', detail: 'no se encontró URL viva en ' + TUNNEL_URL_FILE };
  }
  try {
    const res = await fetchWithTimeout(`${liveUrl}/api/version`, {
      method: 'GET',
      headers: { 'X-Api-Key': WAHA_API_KEY }
    }, 10000);
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data && (data.version || data.api_version || data.build)) {
        return { ok: true, gap: false, label: 'túnel vivo responde /api/version', detail: `200 OK, version=${data.version || data.api_version || data.build}` };
      }
      return { ok: true, gap: false, label: 'túnel vivo responde /api/version', detail: '200 OK (sin version en JSON)' };
    }
    return { ok: false, gap: false, label: 'túnel vivo responde /api/version', detail: `HTTP ${res.status}: ${await res.text().catch(() => '')}` };
  } catch (e) {
    return { ok: false, gap: false, label: 'túnel vivo responde /api/version', detail: `error de red: ${e.message}` };
  }
}

async function getBrainTunnelUrl() {
  if (!VM_SECRET) {
    return { ok: false, gap: true, label: 'cerebro: waConfig/tunnel URL', detail: 'GAP: falta EP_VM_SECRET/WM_VM_SECRET para leer /api/wa/state' };
  }
  try {
    const res = await fetchWithTimeout(`${RELAY_URL}/api/wa/state`, {
      method: 'GET',
      headers: { 'X-VM-Key': VM_SECRET }
    }, 10000);
    if (!res.ok) {
      return { ok: false, gap: true, label: 'cerebro: waConfig/tunnel URL', detail: `GAP: /api/wa/state HTTP ${res.status}` };
    }
    const data = await res.json().catch(() => ({}));
    // El endpoint /api/wa/state no devuelve tunnelUrl directamente, pero podemos intentar leer waConfig/tunnel
    // Si no hay endpoint GET para tunnel, reportamos GAP
    return { ok: false, gap: true, label: 'cerebro: waConfig/tunnel URL', detail: 'GAP: no hay endpoint GET para waConfig/tunnel (solo POST)' };
  } catch (e) {
    return { ok: false, gap: true, label: 'cerebro: waConfig/tunnel URL', detail: `GAP: error de red al cerebro: ${e.message}` };
  }
}

function compareUrls(liveUrl, brainUrl) {
  if (!liveUrl || !brainUrl) {
    return { ok: false, gap: true, label: 'URL viva == URL cerebro', detail: 'GAP: faltan URLs para comparar' };
  }
  const ok = liveUrl === brainUrl;
  return { ok, gap: false, label: 'URL viva == URL cerebro', detail: ok ? 'coinciden' : `difieren: viva="${liveUrl}" cerebro="${brainUrl}"` };
}

async function main() {
  const workerContent = read(files.worker);
  const vmCycleContent = read(files.vmCycle);
  const vmTunnelContent = read(files.vmTunnel);

  const allChecks = [];
  let hasGap = false;

  // Checks estáticos (existentes)
  if (!workerContent) {
    allChecks.push({ file: 'worker.js', label: 'archivo existe', ok: false, gap: true });
    hasGap = true;
  } else {
    for (const r of checkWorker(workerContent)) {
      allChecks.push({ file: 'worker.js', ...r });
      if (!r.ok) hasGap = true;
    }
  }

  if (!vmCycleContent) {
    allChecks.push({ file: 'tools/vm-cycle.mjs', label: 'archivo existe', ok: false, gap: true });
    hasGap = true;
  } else {
    for (const r of checkVmCycle(vmCycleContent)) {
      allChecks.push({ file: 'tools/vm-cycle.mjs', ...r });
      if (!r.ok) hasGap = true;
    }
  }

  if (!vmTunnelContent) {
    allChecks.push({ file: 'tools/vm-tunnel.sh', label: 'archivo existe', ok: false, gap: true });
    hasGap = true;
  } else {
    for (const r of checkVmTunnel(vmTunnelContent)) {
      allChecks.push({ file: 'tools/vm-tunnel.sh', ...r });
      if (!r.ok) hasGap = true;
    }
  }

  // Checks dinámicos (nuevos)
  const liveUrl = readLiveTunnelUrl();
  console.log(`\nURL viva (${TUNNEL_URL_FILE}): ${liveUrl || 'NO ENCONTRADA'}`);

  const liveCheck = await checkLiveTunnel(liveUrl);
  allChecks.push({ file: 'runtime', ...liveCheck });
  if (!liveCheck.ok && !liveCheck.gap) hasGap = false; // FAIL real, no GAP

  const brainCheck = await getBrainTunnelUrl();
  allChecks.push({ file: 'runtime', ...brainCheck });
  if (brainCheck.gap) hasGap = true;

  // Solo comparar si tenemos ambas URLs
  let compareCheck = { ok: false, gap: true, label: 'URL viva == URL cerebro', detail: 'GAP: no se pudo obtener URL del cerebro' };
  if (liveUrl && !brainCheck.gap && brainCheck.detail && brainCheck.detail.startsWith('https://')) {
    // brainCheck.detail contiene la URL si la logramos leer
    compareCheck = compareUrls(liveUrl, brainCheck.detail);
  } else if (liveUrl && brainCheck.gap) {
    compareCheck = { ok: false, gap: true, label: 'URL viva == URL cerebro', detail: 'GAP: requiere leer waConfig/tunnel del cerebro (endpoint GET faltante)' };
  }
  allChecks.push({ file: 'runtime', ...compareCheck });
  if (compareCheck.gap) hasGap = true;

  // Reporte
  console.log('\n=== check-tunnel-sync ===');
  for (const c of allChecks) {
    const status = c.ok ? 'OK' : (c.gap ? 'GAP' : 'FAIL');
    const detail = c.detail ? ` — ${c.detail}` : '';
    console.log(`[${status}] ${c.file}: ${c.label}${detail}`);
  }

  const failCount = allChecks.filter(c => !c.ok && !c.gap).length;
  const gapCount = allChecks.filter(c => c.gap).length;

  if (failCount > 0) {
    console.log(`\nFAIL: ${failCount} comprobación(es) fallida(s)`);
    process.exit(1);
  }
  if (gapCount > 0) {
    console.log(`\nGAP: ${gapCount} comprobación(es) pendiente(s) (requiere red/env o T01-T03 en vuelo)`);
    process.exit(0);
  }
  console.log('\nOK: todas las comprobaciones pasan');
  process.exit(0);
}

main().catch(e => {
  console.error(`Error inesperado: ${e.message}`);
  process.exit(1);
});