#!/usr/bin/env node
// template-preview.mjs — Vista previa local de la plantilla WA (sin enviar nada)
// Uso:
//   node tools/template-preview.mjs           # nueva tarea + recordatorio + digest
//   node tools/template-preview.mjs --new     # solo tarea nueva
//   node tools/template-preview.mjs --due     # solo recordatorio
//   node tools/template-preview.mjs --digest  # solo digest
//
// La plantilla vive SOLO en worker.js: este preview extrae buildWaText de ahí,
// así nunca se desincroniza del mensaje real.

import fs from 'fs';
import path from 'path';

const WORKER_PATH = path.resolve('worker.js');

const SAMPLE_NEW = [{ titulo: 'Proyecto final', curso: 'Programación', vence: 'vie 12 dic, 23:59' }];
const SAMPLE_DUE = [{ titulo: 'Proyecto final', curso: 'Programación', vence: 'hoy 23:59' }];
const SAMPLE_DIGEST = [
  { titulo: 'Tarea 3 · Límites', curso: 'Cálculo Diferencial', vence: 'lun 8 dic, 23:59' },
  { titulo: 'Ensayo de Ética', curso: 'Ética', vence: 'vie 5 dic, 23:59' },
  { titulo: 'Entrega: Proyecto final', curso: 'Bases de Datos', vence: 'jue 10 dic, 23:59' }
];

function loadBuilder() {
  const content = fs.readFileSync(WORKER_PATH, 'utf-8');
  const start = content.indexOf('// Plantilla fija de mensajes');
  const end = content.indexOf('function formatVence', start);
  if (start === -1 || end === -1) return null;
  const code = content.slice(start, end) + '\nreturn buildWaText;';
  try {
    return new Function(code)();
  } catch {
    return null;
  }
}

function main() {
  const args = process.argv.slice(2);
  const buildWaText = loadBuilder();
  if (!buildWaText) {
    console.error('No pude leer buildWaText desde worker.js');
    process.exit(1);
  }
  const mode = args.includes('--new') ? 'new' : args.includes('--due') ? 'due' : args.includes('--digest') ? 'digest' : 'both';
  if (mode === 'new') console.log(buildWaText('new', SAMPLE_NEW));
  else if (mode === 'due') console.log(buildWaText('due', SAMPLE_DUE));
  else if (mode === 'digest') console.log(buildWaText('digest', SAMPLE_DIGEST));
  else {
    console.log('=== TAREA NUEVA ===');
    console.log(buildWaText('new', SAMPLE_NEW));
    console.log('\n=== RECORDATORIO ===');
    console.log(buildWaText('due', SAMPLE_DUE));
    console.log('\n=== DIGEST ===');
    console.log(buildWaText('digest', SAMPLE_DIGEST));
  }
}

main();
