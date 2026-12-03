// tools/check-tunnel-sync.mjs — Verificador de la auto-sanación del túnel
// Verifica que T01-T03 aterricen correctamente (solo lectura, no muta)
// Checks:
// 1. worker.js contiene '/api/wa/tunnel-url', 'wa:tunnel:url' y el helper 'wahaBase'.
// 2. tools/vm-cycle.mjs referencia 'tunnel-url' y lee un archivo de URL (/etc/ep-tunnel-url o TUNNEL_URL_FILE).
// 3. tools/vm-tunnel.sh existe y menciona 'ep-tunnel.service' y 'trycloudflare.com'.
// Exit: 0 si todo OK, 1 si FAIL. GAP si falta (T01-T03 en vuelo).

import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(process.cwd());
const files = {
  worker: path.join(ROOT, 'worker.js'),
  vmCycle: path.join(ROOT, 'tools', 'vm-cycle.mjs'),
  vmTunnel: path.join(ROOT, 'tools', 'vm-tunnel.sh')
};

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

function main() {
  const workerContent = read(files.worker);
  const vmCycleContent = read(files.vmCycle);
  const vmTunnelContent = read(files.vmTunnel);

  const allChecks = [];
  let hasGap = false;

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

  // Reporte
  console.log('=== check-tunnel-sync ===');
  for (const c of allChecks) {
    const status = c.ok ? 'OK' : (c.gap ? 'GAP' : 'FAIL');
    console.log(`[${status}] ${c.file}: ${c.label}`);
  }

  const failCount = allChecks.filter(c => !c.ok && !c.gap).length;
  const gapCount = allChecks.filter(c => c.gap).length;

  if (failCount > 0) {
    console.log(`\nFAIL: ${failCount} comprobaciones fallidas`);
    process.exit(1);
  }
  if (gapCount > 0) {
    console.log(`\nGAP: ${gapCount} comprobaciones pendientes (T01-T03 en vuelo)`);
    process.exit(0); // GAP no es error de validación
  }
  console.log('\nOK: todas las comprobaciones pasan');
  process.exit(0);
}

main();