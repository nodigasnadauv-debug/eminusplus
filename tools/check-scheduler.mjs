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
    '/api/wa/tunnel-url',
    'wahaBase',
    'onNew',
    'onDue',
    'X-VM-Key',
    'WM_VM_SECRET',
    'firestore.googleapis.com',
    'FIREBASE_SERVICE_ACCOUNT',
    'America/Mexico_City',
    'getActividadesEstudiante'
  ]},
  // worker.js — I08: debe leer waRaw/ y NO fetchear eminus.uv.mx
  { file: 'worker.js', custom: 'i08WorkerCheck' },

  // api/ep.js
  { file: 'api/ep.js', patterns: [
    'FIREBASE_SERVICE_ACCOUNT'
  ]},

  // tools/vm-cycle.mjs — rediseño VM-fetch (I08)
  { file: 'tools/vm-cycle.mjs', patterns: [
    'X-VM-Key',
    '/api/wa/cycle',
    '/api/sendText',
    'VM_CYCLE_SECRET',
    'eminus.uv.mx',         // 1. VM fetchea Eminus
    '/api/wa/data',         // 2. Reporta al cerebro
    'EMINUS_TOKEN',         // 3. Menciona EMINUS_TOKEN (env o /etc/ep-eminus-token)
    '/etc/ep-eminus-token'  // 3b. Ruta archivo token
  ]},

  // dist/background.js
  { file: 'dist/background.js', patterns: [
    'epWaRegisterAccount',
    'epWaUnregisterAccount',
    '/api/wa/account',
    'onNew: false'
  ]},

  // dist/main.js — flujo unificado de 4 pasos (D01)
  { file: 'dist/main.js', patterns: [
    'Activar avisos',
    'Desactivar'
  ] },

  // docs/vm-scheduler.md (existence only)
  { file: 'docs/vm-scheduler.md', patterns: [] },

  // tools/check-waha-config.mjs — U06 strings (checker de UI; no incluye rutas de API)
  { file: 'tools/check-waha-config.mjs', patterns: [
    'Activar avisos',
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

// Custom check for worker.js I08: must read waRaw/ and NOT fetch eminus.uv.mx
function i08WorkerCheck(filepath) {
  const fullPath = path.join(ROOT, filepath);
  if (!fs.existsSync(fullPath)) {
    return { status: 'GAP', missing: ['FILE_NOT_FOUND'] };
  }
  const content = fs.readFileSync(fullPath, 'utf-8');
  
  // Check for waRaw/ presence (reads reported data)
  const hasWaRaw = content.includes('waRaw/');
  
  // Check for eminus.uv.mx fetch OUTSIDE comments
  // Remove single-line and multi-line comments first
  const codeOnly = content
    .replace(/\/\/.*$/gm, '')           // Remove // comments
    .replace(/\/\*[\s\S]*?\*\//g, '');  // Remove /* */ comments
  
  // Look for fetch patterns to eminus.uv.mx in code (not comments)
  const fetchPatterns = [
    /fetch\s*\(\s*['"`]https?:\/\/eminus\.uv\.mx/,
    /fetch\s*\(\s*['"`]https?:\/\/[^'"`]*eminus\.uv\.mx/,
    /eminus\.uv\.mx\/eminusapi/,
    /eminus\.uv\.mx\/eminus4/
  ];
  
  let hasEminusFetch = false;
  for (const pattern of fetchPatterns) {
    if (pattern.test(codeOnly)) {
      hasEminusFetch = true;
      break;
    }
  }
  
  // Decision logic per spec:
  // - OK if has waRaw/ (reads reported data)
  // - FAIL if has eminus.uv.mx fetch in code (0 occurrences outside comments)
  // - GAP if neither waRaw/ nor eminus.uv.mx fetch (I02 in flight)
  
  if (hasWaRaw && !hasEminusFetch) {
    return { status: 'OK', results: [{ pattern: 'waRaw/ (reads)', found: true }, { pattern: 'eminus.uv.mx fetch (none)', found: true }] };
  }
  if (hasEminusFetch) {
    return { status: 'FAIL', results: [{ pattern: 'waRaw/ (reads)', found: hasWaRaw }, { pattern: 'eminus.uv.mx fetch in code (FORBIDDEN)', found: true }] };
  }
  // Neither present - I02 in flight
  return { status: 'GAP', results: [{ pattern: 'waRaw/ (reads)', found: false }, { pattern: 'eminus.uv.mx fetch', found: false }] };
}

async function main() {
  let hasFail = false;
  const summary = [];

  for (const check of checks) {
    let result;
    if (check.custom === 'i08WorkerCheck') {
      result = i08WorkerCheck(check.file);
    } else {
      const { file, patterns, orMode } = check;
      result = checkFile(file, patterns, { orMode });
    }
    
    let line = '';
    if (result.status === 'OK') {
      line = `OK  ${check.file}`;
    } else if (result.status === 'GAP') {
      const missing = result.missing || result.results.filter(r => !r.found).map(r => r.pattern);
      line = `GAP ${check.file} — ${missing.join(', ')}`;
    } else {
      line = `FAIL ${check.file}`;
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