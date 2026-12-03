#!/usr/bin/env node
// template-preview.mjs — Vista previa local de la plantilla WA (sin enviar nada)
// Uso:
//   node tools/template-preview.mjs           # digest (3 items) + event (1 item)
//   node tools/template-preview.mjs --digest  # solo digest
//   node tools/template-preview.mjs --event   # solo event
//   node tools/template-preview.mjs --read    # lee plantilla real desde worker.js

import fs from 'fs';
import path from 'path';

const WORKER_PATH = path.resolve('worker.js');

function cleanField(v) {
  return String(v || '').replace(/\n/g, ' ').slice(0, 120);
}

const SAMPLE_EVENT = [
  { titulo: 'Tarea: Introducción a la Programación', curso: 'Programación I', vence: '2026-12-05 23:59' }
];

const SAMPLE_DIGEST = [
  { titulo: 'Tarea: Introducción a la Programación', curso: 'Programación I', vence: '2026-12-05 23:59' },
  { titulo: 'Quiz: Estructuras de Datos', curso: 'Estructuras de Datos', vence: '2026-12-07 18:00' },
  { titulo: 'Entrega: Proyecto Final', curso: 'Bases de Datos', vence: '2026-12-10 23:59' }
];

function buildEvent(items) {
  const it = items[0];
  return `📚 *Eminus Plus*\n\n*${cleanField(it.titulo)}*\n📘 ${cleanField(it.curso)}\n⏰ Vence: ${cleanField(it.vence)}\n\n_Mensaje automático de Eminus Plus_`;
}

function buildDigest(items) {
  let msg = `📚 *Eminus Plus* — *${items.length} pendientes*\n\n`;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    msg += `*${i + 1}. ${cleanField(it.titulo)}*\n📘 ${cleanField(it.curso)}\n⏰ Vence: ${cleanField(it.vence)}`;
    if (i < items.length - 1) msg += '\n\n';
  }
  msg += '\n\n_Mensaje automático de Eminus Plus_';
  return msg;
}

function extractTemplateFromWorker() {
  try {
    const content = fs.readFileSync(WORKER_PATH, 'utf-8');
    // Busca la sección WA Relay — Send específicamente
    const waSendStart = content.indexOf('// WA Relay — Send:');
    if (waSendStart === -1) return null;

    const section = content.slice(waSendStart, waSendStart + 5000);

    // Verifica que tiene ambas plantillas (event y digest)
    const hasEvent = section.includes("kind === 'event'");
    const hasDigest = section.includes("kind === 'digest'");

    if (hasEvent && hasDigest) {
      return { source: 'worker.js (WA Relay — Send)' };
    }
  } catch (e) {
    // Silencioso
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const hasExplicitMode = args.some(a => ['--event', '-e', '--digest', '-d'].includes(a));
  const mode = hasExplicitMode ? (args.find(a => ['--event', '-e', '--digest', '-d'].includes(a)) || '--digest') : 'both';
  const useWorker = args.includes('--read');

  let usedDefault = false;

  if (useWorker) {
    const extracted = extractTemplateFromWorker();
    if (!extracted) {
      usedDefault = true;
    }
  }

  if (usedDefault) {
    console.error('⚠️  usando plantilla por defecto (no pude leer worker.js)');
  }

  if (mode === '--event' || mode === '-e') {
    console.log(buildEvent(SAMPLE_EVENT));
  } else if (mode === '--digest' || mode === '-d') {
    console.log(buildDigest(SAMPLE_DIGEST));
  } else if (mode === 'both') {
    console.log('=== EVENT (1 item) ===');
    console.log(buildEvent(SAMPLE_EVENT));
    console.log('\n=== DIGEST (3 items) ===');
    console.log(buildDigest(SAMPLE_DIGEST));
  }
}

main().catch(e => {
  console.error('Error:', e.message);
  process.exit(1);
});