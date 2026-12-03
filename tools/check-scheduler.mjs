// check-scheduler.mjs — Verificación del cableado del scheduler (estrategia f)
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();

const checks = [
  // worker.js
  { file: 'worker.js', patterns: [
    '/api/wa/account',
    '/api/wa/cycle',
    '/api/wa/cycle-done',
    '/api/wa/state',
    '/api/wa/unregister',
    'onNew',
    'onDue',
    'X-VM-Key',
    'WM_VM_SECRET',
    'UPSTASH_REDIS_REST_URL',
    'America/Mexico_City',
    'getActividadesEstudiante'
  ]},

  // api/ep.js
  { file: 'api/ep.js', patterns: [
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN'
  ]},

  // tools/vm-cycle.mjs
  { file: 'tools/vm-cycle.mjs', patterns: [
    'X-VM-Key',
    '/api/wa/cycle',
    '/api/sendText',
    'VM_CYCLE_SECRET'
  ]},

  // dist/background.js
  { file: 'dist/background.js', patterns: [
    'epWaRegisterAccount',
    'epWaUnregisterAccount',
    '/api/wa/account',
    'onNew: false'
  ]},

  // dist/main.js — OR condition: either "Revisión del servidor" OR "Registrar cuenta"
  { file: 'dist/main.js', patterns: [
    'Revisión del servidor',
    'Registrar cuenta',
    'Quitar registro'
  ], orMode: true },

  // docs/vm-scheduler.md (existence only)
  { file: 'docs/vm-scheduler.md', patterns: [] },

  // tools/check-waha-config.mjs — U06 strings (checker de UI; no incluye rutas de API)
  { file: 'tools/check-waha-config.mjs', patterns: [
    'Quitar registro',
    'onNew"',
    'onDue"'
  ]}
];

function checkFile(filepath, patterns, options = {}) {
  const fullPath = path.join(ROOT, filepath);
  if (!fs.existsSync(fullPath)) {
    return { status: 'GAP', missing: patterns.length > 0 ? patterns : ['FILE_NOT_FOUND'] };
  }
  const content = fs.readFileSync(fullPath, 'utf-8');
  const results = [];
  for (const p of patterns) {
    if (content.includes(p)) {
      results.push({ pattern: p, found: true });
    } else {
      results.push({ pattern: p, found: false });
    }
  }
  if (patterns.length === 0) return { status: 'OK', results: [] };
  
  if (options.orMode) {
    const anyFound = results.some(r => r.found);
    if (anyFound) return { status: 'OK', results };
    return { status: 'FAIL', results };
  }
  
  const allFound = results.every(r => r.found);
  const anyFound = results.some(r => r.found);
  if (allFound) return { status: 'OK', results };
  if (anyFound) return { status: 'FAIL', results };
  return { status: 'FAIL', results };
}

async function main() {
  let hasFail = false;
  const summary = [];

  for (const { file, patterns, orMode } of checks) {
    const result = checkFile(file, patterns, { orMode });
    let line = '';
    if (result.status === 'OK') {
      line = `OK  ${file}`;
    } else if (result.status === 'GAP') {
      line = `GAP ${file} — ${result.missing.join(', ')}`;
    } else {
      line = `FAIL ${file}`;
      hasFail = true;
      for (const r of result.results) {
        if (!r.found) line += `\n      MISSING: ${r.pattern}`;
      }
    }
    console.log(line);
    summary.push(line);
  }

  console.log('\n--- SUMMARY ---');
  for (const s of summary) console.log(s);

  if (hasFail) {
    console.log('\nEXIT 1');
    process.exit(1);
  } else {
    console.log('\nEXIT 0');
    process.exit(0);
  }
}

main();