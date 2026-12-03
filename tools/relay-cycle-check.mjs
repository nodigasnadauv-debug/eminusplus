// relay-cycle-check.mjs — Checker del ciclo VM ↔ cerebro
// Uso: node tools/relay-cycle-check.mjs
// Valida contenido de archivos en disco (sin red). Exit 1 solo en FAIL.

import fs from 'fs';

const VM_CYCLE = 'tools/vm-cycle.mjs';
const WORKER = 'worker.js';

function read(p) {
  try { return fs.readFileSync(p, 'utf8'); }
  catch { return ''; }
}

function check(label, predicate, isGap = false) {
  const ok = predicate();
  const status = ok ? 'OK' : (isGap ? 'GAP' : 'FAIL');
  console.log(`  ${status}: ${label}`);
  return { label, status, ok };
}

function main() {
  const vm = read(VM_CYCLE);
  const wk = read(WORKER);

  const results = [];

  // 1. OK si vm-cycle.mjs contiene 'getAllCourses' (fetchea cursos)
  results.push(check(
    "vm-cycle.mjs contiene 'getAllCourses'",
    () => vm.includes('getAllCourses')
  ));

  // 2. OK si vm-cycle.mjs contiene 'getActividadesEstudiante' (fetchea actividades por curso)
  results.push(check(
    "vm-cycle.mjs contiene 'getActividadesEstudiante'",
    () => vm.includes('getActividadesEstudiante')
  ));

  // 3. OK si worker.js contiene fsGetDoc(env, 'waRaw/'+phone) o variante; GAP si no (I02 en vuelo)
  const waRawPattern = /fsGetDoc\s*\(\s*env\s*,\s*['"`]waRaw\/.*phone.*['"`]/;
  const waRawAltPattern = /fsGetDoc\s*\(\s*env\s*,\s*['"`]waRaw\/[^'"`]*['"`]/;
  results.push(check(
    "worker.js lee waRaw/<phone> con fsGetDoc",
    () => waRawPattern.test(wk) || waRawAltPattern.test(wk),
    true // GAP, no FAIL
  ));

  // 4. OK si worker.js tiene 4 queue.push con text: buildWaText( ; FAIL si algún push quedó sin text
  const pushMatches = wk.match(/queue\.push\s*\(/g) || [];
  const pushWithText = wk.match(/queue\.push\s*\(\s*\{[^}]*text\s*:\s*buildWaText\(/g) || [];
  const hasFourPushes = pushMatches.length >= 4;
  const allFourHaveText = pushWithText.length >= 4;
  results.push(check(
    "worker.js: 4 queue.push con text: buildWaText(",
    () => hasFourPushes && allFourHaveText
  ));

  // 5. OK si vm-cycle.mjs consume item.text de la cola
  results.push(check(
    "vm-cycle.mjs consume item.text de la cola",
    () => vm.includes('item.text') || vm.includes('const { phone, text }') || vm.includes('destructuring.*text')
  ));

  // Summary
  const fails = results.filter(r => r.status === 'FAIL').length;
  const gaps = results.filter(r => r.status === 'GAP').length;
  const oks = results.filter(r => r.status === 'OK').length;

  console.log(`\nResumen: OK=${oks} GAP=${gaps} FAIL=${fails}`);

  if (fails > 0) {
    process.exit(1);
  }
}

main();