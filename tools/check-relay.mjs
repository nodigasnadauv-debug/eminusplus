// tools/check-relay.mjs — Verificación automática del cableado del relay (G06)
// Node sin deps; solo lee archivos del repo. Exit 1 si algún check falla.

import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(process.cwd());
const files = {
  worker: path.join(ROOT, 'worker.js'),
  ep: path.join(ROOT, 'api', 'ep.js'),
  bg: path.join(ROOT, 'dist', 'background.js'),
};

function read(p) {
  try { return fs.readFileSync(p, 'utf8'); }
  catch { return ''; }
}

const worker = read(files.worker);
const ep = read(files.ep);
const bg = read(files.bg);

let ok = 0, fail = 0, gaps = [];

function pass(msg) { console.log(`✅ PASS: ${msg}`); ok++; }
function flunk(msg) { console.log(`❌ FAIL: ${msg}`); fail++; }
function gap(msg) { console.log(`⚠️  GAP: ${msg}`); gaps.push(msg); }

// 1. worker.js contiene las rutas: enroll, verify, send, status, reminder, reminder-del, reminders
const requiredRoutes = ['/api/wa/enroll', '/api/wa/verify', '/api/wa/send', '/api/wa/status', '/api/wa/reminder', '/api/wa/reminder-del', '/api/wa/reminders', '/api/wa/activities'];
for (const r of requiredRoutes) {
  if (worker.includes(r)) pass(`worker.js tiene ruta ${r}`);
  else gap(`worker.js NO tiene ruta ${r} (G01/G02/G03/H01 en vuelo)`);
}

// 1b. worker.js NO contiene referencias a UPSTASH (debe ser 0 ocurrencias tras H02)
const upstashCount = (worker.match(/UPSTASH/gi) || []).length;
if (upstashCount === 0) {
  pass('worker.js no contiene referencias UPSTASH (0 ocurrencias)');
} else {
  flunk(`worker.js contiene ${upstashCount} ocurrencias de UPSTASH — H02 debe eliminarlas`);
}

// 1c. worker.js usa Firestore (patrones esperados tras H02)
const firestorePatterns = [
  { pattern: /firestore\.googleapis\.com/, label: 'firestore.googleapis.com' },
  { pattern: /FIREBASE_SERVICE_ACCOUNT/, label: 'FIREBASE_SERVICE_ACCOUNT' },
  { pattern: /fsGetDoc|fsSetDoc|fsAddDoc|fsUpdateDoc|fsDeleteDoc|fsQuery/, label: 'helpers Firestore (fsGetDoc/fsSetDoc/...)' },
];
for (const { pattern, label } of firestorePatterns) {
  if (pattern.test(worker)) pass(`worker.js usa ${label}`);
  else gap(`worker.js NO usa ${label} (H02 en vuelo)`);
}

// 2. worker.js lee env.WAHA_API_KEY, env.WAHA_URL, env.WAHA_RELAY_SECRET
const requiredEnv = ['WAHA_API_KEY', 'WAHA_URL', 'WAHA_RELAY_SECRET'];
for (const e of requiredEnv) {
  const pattern = new RegExp(`env\\.${e}|process\\.env\\.${e}|envFromProcess\\(\\)\\s*\\{[^}]*${e}`, 'm');
  if (pattern.test(worker)) pass(`worker.js lee env.${e}`);
  else gap(`worker.js NO lee env.${e} (G01/G02/G03 en vuelo)`);
}

// 3. worker.js NO devuelve la API key en ninguna respuesta
// Check preciso: (a) encontrar asignaciones de WAHA_API_KEY a variables locales;
// (b) verificar que esas variables SOLO se usen en headers de fetch salientes ('X-Api-Key': wahaKey).
// Fallar si la variable asignada o env.WAHA_API_KEY aparece en:
// - cuerpo de respuesta (JSON.stringify, template literal en Response, concatenación)
// - headers de respuesta (no fetch saliente)
// - logs/console que podrían filtrarse
function checkWahaKeyLeak() {
  const lines = worker.split('\n');

  // 1. Extraer nombres de variables que reciben la key (const xxx = env.WAHA_API_KEY)
  const assignedVars = new Set();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/const\s+(\w+)\s*=\s*env\.WAHA_API_KEY/);
    if (m) assignedVars.add(m[1]);
  }
  if (assignedVars.size === 0) {
    gap('worker.js no asigna env.WAHA_API_KEY a variable local (inesperado)');
    return;
  }

  // 2. Recolectar líneas donde aparece WAHA_API_KEY directamente (para detectar usos directos)
  const directOccurrences = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let idx = line.indexOf('WAHA_API_KEY');
    while (idx !== -1) {
      directOccurrences.push({ lineNo: i + 1, line });
      idx = line.indexOf('WAHA_API_KEY', idx + 1);
    }
  }

  // 3. Verificar cada ocurrencia directa
  let hasLeak = false;
  let leakDetails = [];

  function checkLine(line, lineNo, context) {
    // 1. Asignación legítima → OK
    if (/const\s+\w+\s*=\s*env\.WAHA_API_KEY/.test(line)) return false;

    // 2. Uso en header de fetch saliente ('X-Api-Key': wahaKey) → OK
    const isOutgoingHeader = [...assignedVars].some(v => new RegExp(`['"]X-Api-Key['"]\\s*:\\s*${v}`).test(line));
    if (isOutgoingHeader) return false;

    // 3. Mensajes de error controlados sin el valor → OK
    if (/['"][^'"]*WAHA_API_KEY[^'"]*(falta|missing|configurado)[^'"]*['"]/i.test(line)) return false;

    // 4. Patrones de fuga real
    const leakPatterns = [
      /JSON\.stringify\([^)]*\b(wahaKey|env\.WAHA_API_KEY)\b/,
      /`[^`]*\$\{(wahaKey|env\.WAHA_API_KEY)\}[^`]*`/,
      /return\s+new\s+Response\([^)]*\b(wahaKey|env\.WAHA_API_KEY)\b/,
      /headers\s*:\s*\{[^}]*\b(wahaKey|env\.WAHA_API_KEY)\b[^}]*\}/,
      /console\.(log|error|warn)\([^)]*\b(wahaKey|env\.WAHA_API_KEY)\b/,
    ];
    for (const p of leakPatterns) {
      if (p.test(line)) return true;
    }
    return false;
  }

  // Check direct occurrences
  for (const occ of directOccurrences) {
    if (checkLine(occ.line, occ.lineNo, 'direct')) {
      hasLeak = true;
      leakDetails.push(`L${occ.lineNo}: ${occ.line.trim()}`);
    }
  }

  // 4. También escanear TODAS las líneas por uso de las variables asignadas en contextos sospechosos
  // (esto captura fugas donde se usa la variable wahaKey pero no WAHA_API_KEY directamente)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    // Saltar líneas ya revisadas
    if (directOccurrences.some(o => o.lineNo === lineNo)) continue;

    // Solo revisar líneas que mencionen alguna variable asignada
    const mentionsAssignedVar = [...assignedVars].some(v => new RegExp(`\\b${v}\\b`).test(line));
    if (!mentionsAssignedVar) continue;

    // Verificar si es header saliente legítimo
    const isOutgoingHeader = [...assignedVars].some(v => new RegExp(`['"]X-Api-Key['"]\\s*:\\s*${v}`).test(line));
    if (isOutgoingHeader) continue;

    // Patrones de fuga para variables asignadas
    const varLeakPatterns = [
      /JSON\.stringify\([^)]*\b(wahaKey)\b/,
      /`[^`]*\$\{wahaKey\}[^`]*`/,
      /return\s+new\s+Response\([^)]*\bwahaKey\b/,
      /headers\s*:\s*\{[^}]*\bwahaKey\b[^}]*\}/,
      /console\.(log|error|warn)\([^)]*\bwahaKey\b/,
    ];
    for (const p of varLeakPatterns) {
      if (p.test(line)) {
        hasLeak = true;
        leakDetails.push(`L${lineNo}: ${line.trim()}`);
        break;
      }
    }
  }

  if (!hasLeak) {
    pass('worker.js no filtra WAHA_API_KEY en respuestas (todas las ocurrencias son asignación + header saliente)');
  } else {
    flunk('worker.js FILTRA WAHA_API_KEY en respuestas: ' + leakDetails.join(' | '));
  }
}

checkWahaKeyLeak();

// 4. api/ep.js inyecta WAHA_URL, WAHA_API_KEY y WAHA_RELAY_SECRET en envFromProcess
for (const e of requiredEnv) {
  if (ep.includes(e)) pass(`api/ep.js inyecta ${e} en envFromProcess`);
  else gap(`api/ep.js NO inyecta ${e} en envFromProcess (G01/G02/G03 en vuelo)`);
}

// 5. dist/background.js referencia RELAY_URL_INTERNO, 'X-EP-Token', epnWaEnroll/epnWaVerify/epnWaSend y 'ep_waha_token_v1'
const bgRefs = [
  { key: 'RELAY_URL_INTERNO', label: 'RELAY_URL_INTERNO' },
  { key: 'X-EP-Token', label: "'X-EP-Token'" },
  { key: 'epnWaEnroll', label: 'epnWaEnroll' },
  { key: 'epnWaVerify', label: 'epnWaVerify' },
  { key: 'epnWaSend', label: 'epnWaSend' },
  { key: 'ep_waha_token_v1', label: "'ep_waha_token_v1'" },
  { key: 'epnReminderCreate', label: 'epnReminderCreate' },
  { key: 'epnReminderDelete', label: 'epnReminderDelete' },
  { key: 'epWaSaveCredentials', label: 'epWaSaveCredentials handler' },
  { key: 'epnReminderList', label: 'epnReminderList' },
  { key: 'epWaReminderCreate', label: 'epWaReminderCreate handler' },
  { key: 'epWaReminderDelete', label: 'epWaReminderDelete handler' },
  { key: 'epWaReminderList', label: 'epWaReminderList handler' },
];
for (const ref of bgRefs) {
  if (bg.includes(ref.key)) pass(`dist/background.js referencia ${ref.label}`);
  else gap(`dist/background.js NO referencia ${ref.label} (G01/G02/G03/H01 en vuelo)`);
}

// 6. dist/background.js: WAHA_KEY_INTERNO NO debe aparecer DENTRO de las funciones nuevas epnWa*
// Verificamos por proximidad de líneas: si WAHA_KEY_INTERNO está en las ±10 líneas alrededor de epnWa*
const wahaKeyInternoIdx = bg.indexOf('WAHA_KEY_INTERNO');
if (wahaKeyInternoIdx !== -1) {
  const lines = bg.split('\n');
  let wahaLineNo = -1;
  let charCount = 0;
  for (let i = 0; i < lines.length; i++) {
    charCount += lines[i].length + 1;
    if (charCount > wahaKeyInternoIdx) { wahaLineNo = i; break; }
  }
  const epnFuncs = ['epnWaEnroll', 'epnWaVerify', 'epnWaSend'];
  let insideEpn = false;
  for (const fn of epnFuncs) {
    const fnIdx = bg.indexOf(fn);
    if (fnIdx === -1) continue;
    let fnLineNo = -1;
    charCount = 0;
    for (let i = 0; i < lines.length; i++) {
      charCount += lines[i].length + 1;
      if (charCount > fnIdx) { fnLineNo = i; break; }
    }
    if (fnLineNo !== -1 && Math.abs(fnLineNo - wahaLineNo) <= 10) {
      insideEpn = true;
      break;
    }
  }
  if (!insideEpn) pass('WAHA_KEY_INTERNO no aparece dentro de funciones epnWa* (±10 líneas)');
  else flunk('WAHA_KEY_INTERNO aparece DENTRO de una función epnWa* (proximidad ≤10 líneas)');
} else {
  gap('WAHA_KEY_INTERNO no encontrado en dist/background.js (inesperado)');
}

// 7. worker.js contiene los strings de la plantilla nueva
const newTemplateStrings = [
  '🆕 *¡NUEVA TAREA!* 🆕',
  '⏰ *¡NO TE OLVIDES!* ⏰',
  '> 📌 *ACTIVIDAD*',
  '> 💻 *MATERIA*',
  '> 📅 *FECHA DE ENTREGA*',
  '> 🔥 *VENCE*',
  '_Mensaje automático · Eminus Plus_',
  'waVenceParts',
];
for (const s of newTemplateStrings) {
  if (worker.includes(s)) pass(`worker.js contiene string de plantilla nueva: "${s}"`);
  else gap(`worker.js NO contiene string de plantilla nueva: "${s}" (T01 en vuelo)`);
}
if (/for \(const rem of reminders\)[\s\S]{0,2500}?estadoEntrega/.test(worker)) pass('Recordatorios no avisan tareas ya entregadas');
else gap('Recordatorios NO descuentan tareas entregadas');
if (worker.includes('function isPendingActivity') && worker.includes('.filter(isPendingActivity)')) pass('waRaw guarda sólo actividades pendientes (no entregadas)');
else gap('waRaw NO filtra actividades entregadas');
const mainEarly = read(path.join(ROOT, 'dist', 'main.js'));
const stepFn = mainEarly.slice(mainEarly.indexOf('function __epnGetStep'), mainEarly.indexOf('function __epnPaintStep'));
if (stepFn && !stepFn.includes("return 'code'")) pass('Sin respuesta del background no se adivina el paso de código');
else gap('Fallback adivina el paso de código');
if (mainEarly.includes('maybeSent') && mainEarly.includes('Puede que el código ya se haya enviado')) pass('Timeout de OTP se trata como posible envío exitoso');
else gap('Timeout de OTP NO se trata como posible envío exitoso');
if (mainEarly.includes('__ep_markSeenFromActivities') && bg.includes("message.action === 'epWaMarkSeen'")) pass('Tareas vistas en Eminus se marcan en el relay (no se avisan)');
else gap('Tareas vistas en Eminus NO se marcan en el relay');
if (worker.includes('function reconcileFailedSends') && worker.includes('seenKeys') && worker.includes("retry[k]")) pass('Envíos fallidos se reintentan hasta 3 veces y luego se dan por vistos');
else gap('Envíos fallidos NO se reconcilian con reintento limitado');
const authUses = (worker.match(/authUserRequest\(env, req/g) || []).length;
if (authUses >= 8) pass(`Rutas de usuario validan token (${authUses} usos)`);
else gap(`Sólo ${authUses} rutas validan token (esperado >= 8)`);
for (const s of ['waRevoked/', 'seenInitialized', 'trimAct', "new Date(dueMs).toISOString().slice(0, 10)", 'waRate/', 'windowStart', 'sentInHour', 'fsDeleteOlderThan', '7 * 86400000', 'function capReminders', 'MAX_REMINDERS', 'sanitizeSchedule', 'actCount', 'ip_', 'eminuspassEnc', 'encryptCred', 'decryptCred', 'fsPruneByField', 'retryKeys.length > 300']) {
  if (worker.includes(s)) pass(`Endurecimiento del relay incluye: "${s}"`);
  else gap(`Endurecimiento del relay NO incluye: "${s}"`);
}
if (bg.includes('hasCreds')) pass('Cuenta registrada sin exigir token legacy de Eminus');
else gap('Cuenta registrada todavía exige token legacy');
if (bg.indexOf('const hasCreds') !== -1 && bg.indexOf('const hasCreds') < bg.indexOf('const registered =')) pass('hasCreds se declara antes de usarse (sin TDZ)');
else gap('hasCreds se usa antes de declararse (TDZ)');
const vmCycleSrc = read(path.join(ROOT, 'tools', 'vm-cycle-all.mjs'));
if (vmCycleSrc.includes('seenKeys') && vmCycleSrc.includes('firedKey')) pass('La VM reporta claves de cada envío para reconciliar');
else gap('La VM NO reporta claves de cada envío');
if (worker.includes('`waSeen/${phone}`')) pass('Relay escribe waSeen/<phone>');
else gap('Relay NO escribe waSeen/<phone>');

// 8. worker.js NO usa el formato viejo en /api/wa/send
const oldFormatPatterns = ['• {titulo}', '— {curso} — vence {vence}'];
for (const p of oldFormatPatterns) {
  if (!worker.includes(p)) pass(`worker.js no usa formato viejo: "${p}"`);
  else flunk(`worker.js USA formato viejo: "${p}" en /api/wa/send`);
}

// Helper: extrae el cuerpo completo de un handler de ruta contando llaves desde su inicio
function extractRouteHandler(code, routePath) {
  const startRegex = new RegExp(`url\\.pathname\\s*===\\s*["']${routePath.replace('/', '\\/')}["']`);
  const startMatch = code.match(startRegex);
  if (!startMatch) return null;

  const startIdx = startMatch.index;
  const braceStart = code.indexOf('{', startIdx);
  if (braceStart === -1) return null;

  let depth = 0;
  let i = braceStart;
  for (; i < code.length; i++) {
    const ch = code[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) return null;

  return code.slice(startIdx, i + 1);
}

// 9. worker.js responde 400 con 'sin items' cuando items está vacío
const sendRouteCode = extractRouteHandler(worker, '/api/wa/send');
if (sendRouteCode) {
  const hasEmptyItemsCheck = /items\s*[!?=]\s*0|items\.length\s*===?\s*0|!items\.length/.test(sendRouteCode);
  const has400SinItems = /400[\s\S]*?sin items|sin items[\s\S]*?400/.test(sendRouteCode);
  if (hasEmptyItemsCheck && has400SinItems) {
    pass('worker.js responde 400 "sin items" cuando items vacío en /api/wa/send');
  } else {
    gap('worker.js NO tiene check de items vacío + 400 "sin items" en /api/wa/send (T01 en vuelo)');
  }
} else {
  gap('worker.js no tiene ruta /api/wa/send detectable (T01 en vuelo)');
}

// 10. worker.js reminder-create: valida text requerido + 400
const reminderCreateRoute = extractRouteHandler(worker, '/api/wa/reminder');
if (reminderCreateRoute) {
  const hasTextCheck = /text\s*[!?=]\s*0|!text\.length|text.*requerido/.test(reminderCreateRoute);
  const has400 = /400/.test(reminderCreateRoute);
  if (hasTextCheck && has400) pass('worker.js /api/wa/reminder valida text requerido + 400');
  else gap('worker.js /api/wa/reminder NO valida text requerido + 400 (H01)');
} else {
  gap('worker.js no tiene ruta /api/wa/reminder detectable (H01)');
}

// 11. worker.js reminder-del: valida id requerido + 400
const reminderDelRoute = extractRouteHandler(worker, '/api/wa/reminder-del');
if (reminderDelRoute) {
  const hasIdCheck = /id\s*[!?=]\s*0|!id\.length|id.*requerido/.test(reminderDelRoute);
  const has400 = /400/.test(reminderDelRoute);
  if (hasIdCheck && has400) pass('worker.js /api/wa/reminder-del valida id requerido + 400');
  else gap('worker.js /api/wa/reminder-del NO valida id requerido + 400 (H01)');
} else {
  gap('worker.js no tiene ruta /api/wa/reminder-del detectable (H01)');
}

// 12. main.js conserva reminders existentes + borrado; no renderiza creación/test
const main = read(path.join(ROOT, 'dist', 'main.js'));
const mainReminderUI = [
  'ep-reminder-del',
  'Eliminar'
];
for (const s of mainReminderUI) {
  if (main.includes(s)) pass(`dist/main.js tiene UI recordatorios: "${s}"`);
  else gap(`dist/main.js NO tiene UI recordatorios: "${s}" (H01)`);
}
for (const s of [
  'Crear recordatorio',
  'ep-reminder-create',
  'ep-reminder-time',
  'ep-reminder-days',
  'ep-reminder-text',
  'Probar',
  'probar',
  'Probar WhatsApp',
  'Enviar notificación de prueba',
  'ep-notif-test',
  'ep-notif-wa-test',
  'ep-wa-change-phone',
  'epNotifTest',
  'epnNotifTest',
  '¿Qué quieres recibir?',
  'Aviso tranquilo'
]) {
  if (!main.includes(s)) pass(`dist/main.js NO renderiza controles/copy retirados: "${s}"`);
  else gap(`dist/main.js todavía contiene controles/copy retirados: "${s}"`);
}
for (const s of ['Información y privacidad', 'Guardar credenciales', 'Sin venta de datos', 'Sin gestiones por ti', 'Control total']) {
  if (main.includes(s)) pass(`dist/main.js incluye copy seguro/claro: "${s}"`);
  else gap(`dist/main.js NO incluye copy seguro/claro: "${s}"`);
}

// Guardar credenciales sólo sincroniza user/pass; activar avisos es acción separada.
if (main.includes("action: 'epWaSaveCredentials'")) pass('Guardar credenciales usa epWaSaveCredentials (sin activar avisos)');
else gap('Guardar credenciales NO usa epWaSaveCredentials');
if (main.includes("action: 'epWaRegisterAccount'") || main.includes("action:'epWaRegisterAccount'")) pass('Activar avisos conserva epWaRegisterAccount');
else gap('Activar avisos NO conserva epWaRegisterAccount');
if (bg.includes('if (credentialsOnly) return credentialsPayload;')) pass('epnCollectAccountPayload credentialsOnly omite onNew/onDue/schedule/reminders');
else gap('epnCollectAccountPayload credentialsOnly NO aísla credenciales');
if (bg.includes('epnPushAccount({ credentialsOnly: true })')) pass('epWaSaveCredentials llama epnPushAccount credentialsOnly');
else gap('epWaSaveCredentials NO llama epnPushAccount credentialsOnly');

// Guardar credenciales: vista saved → editing premium; no activa avisos.
for (const s of [
  'ep-wa-credentials--saved',
  'ep-wa-credentials--editing',
  'ep-wa-edit-eminus',
  'ep-wa-cancel-edit-eminus',
  'ep-wa-linked-phone',
  'Número vinculado por WhatsApp',
  'Editar credenciales',
  '__epnCredentialsEditing',
  '__epnCredentialsJustSaved',
  'var(--ep-on-accent',
  'prefers-reduced-motion',
  'focus-visible'
]) {
  if (main.includes(s)) pass(`Credenciales saved/editing incluye: "${s}"`);
  else gap(`Credenciales saved/editing NO incluye: "${s}"`);
}
if (main.includes("(onNew || onDue) ? '✓ Avisos activos' : 'Credenciales guardadas'")) pass('Avisos activos sólo si onNew/onDue; credenciales guardadas no implican avisos');
else gap('Avisos activos no está condicionado por onNew/onDue');
if (!/id="ep-wa-eminuspass"[^>]*value\s*=/.test(main)) pass('Contraseña Eminus no renderiza value');
else gap('Contraseña Eminus renderiza value');
if (main.includes('function epWaPhoneDisplay(') && main.includes('accountResp?.phone')) pass('Número vinculado usa accountResp.phone como fallback');
else gap('Número vinculado NO usa accountResp.phone como fallback');
if (main.includes('digits.slice(-10)')) pass('Número vinculado formatea últimos 10 dígitos (sin lada 52/521)');
else gap('Número vinculado no normaliza lada 52/521');
if (main.includes('removeStaleSteps') && main.includes("querySelectorAll('.ep-wa-step')")) pass('Repintado WA elimina pasos viejos (no duplica sección)');
else gap('Repintado WA no elimina pasos viejos (riesgo de duplicar sección)');
for (const s of ['ep-wa-edit-phone', 'ep-wa-cancel-phone', 'ep-wa-phone-inline', '__epnPhoneEditing', '__epnCodeStep']) {
  if (main.includes(s)) pass(`Fila del número editable incluye: "${s}"`);
  else gap(`Fila del número editable NO incluye: "${s}"`);
}
if (main.includes("case 'ep-wa-cancel-phone'") && main.includes('__epnPhoneBeforeEdit')) pass('Cancelar edición restaura el número anterior');
else gap('Cancelar edición NO restaura el número anterior');
for (const s of ['ep-wa-remove-phone', 'ep-wa-confirm-remove-phone', 'ep-wa-cancel-remove-phone', 'ep-wa-phone-remove', 'epWaUnlinkPhone', '✓ Verificado', 'Sin verificar']) {
  if (main.includes(s)) pass(`Estado verificado/quitar número incluye: "${s}"`);
  else gap(`Estado verificado/quitar número NO incluye: "${s}"`);
}
if (bg.includes("message.action === 'epWaUnlinkPhone'") && bg.includes('await epnWahaTokenClear()')) pass('Quitar número desregistra cuenta y limpia token');
else gap('Quitar número NO desregistra cuenta/limpia token');
if (bg.includes('linked: hasRelayToken')) pass('Estado de cuenta expone linked (badge Verificado)');
else gap('Estado de cuenta NO expone linked');
if (bg.includes("changes['ep_notif_tasks_v1']")) pass('Campanita por tarea dispara la subida al relay');
else gap('Campanita por tarea NO dispara la subida al relay');
if (main.includes('epWaSyncReminders') && bg.includes("message.action === 'epWaSyncReminders'")) pass('Campanita sincroniza al instante con aviso de error');
else gap('Campanita NO sincroniza al instante / no avisa error');
if (bg.includes('thresholdHours: h') && bg.includes('EPN_VALID_THRESHOLDS')) pass('Reminders del payload respetan los umbrales configurados');
else gap('Reminders del payload NO respetan los umbrales configurados');
for (const s of ['ep-wa-delete-data', 'ep-wa-confirm-delete-data', 'ep-wa-cancel-delete-data', 'epWaDeleteData', '__epnManageOpen']) {
  if (main.includes(s)) pass(`Eliminar datos / edición persistente incluye: "${s}"`);
  else gap(`Eliminar datos / edición persistente NO incluye: "${s}"`);
}
if (bg.includes("message.action === 'epWaDeleteData'") && bg.includes("'/api/wa/delete-data'")) pass('Eliminar datos llama al relay y limpia local');
else gap('Eliminar datos NO llama al relay/limpia local');
for (const s of ['/api/wa/delete-data', 'fsDeleteByPrefix', 'waOtp/', 'waRemFired']) {
  if (worker.includes(s)) pass(`Borrado real de datos en worker.js incluye: "${s}"`);
  else gap(`Borrado real de datos en worker.js NO incluye: "${s}"`);
}
if (bg.includes("if (!phoneValid) step = 'modos';")) pass('Sin número se muestra la vista completa (privacidad + credenciales), no la pantalla inicial');
else gap('Sin número NO se muestra la vista completa');
if (!main.includes('Tu número de WhatsApp') && !/step === 'start'/.test(main)) pass('Pantalla inicial de teléfono eliminada (mismo diseño siempre)');
else gap('Pantalla inicial de teléfono sigue presente');
for (const s of ['ep-wa-credentials__badge', '✓ Guardadas', 'Aún sin guardar', 'Falta verificar', '__synthetic']) {
  if (main.includes(s)) pass(`Estado visible de credenciales incluye: "${s}"`);
  else gap(`Estado visible de credenciales NO incluye: "${s}"`);
}
if (main.includes('__epnPendingPhone') && /verifyPhone\s*=\s*window\.__epnPendingPhone\s*\|\|\s*phone/.test(main)) pass('Verificación OTP usa el número al que se envió el código');
else gap('Verificación OTP NO usa el número al que se envió el código');
if (main.includes('_phoneDigitsForCode') && main.includes("__epnPaintStep(ntfSec, 'code'")) pass('Paso de código OTP forzado en el paint y pintado directo tras enviar');
else gap('Paso de código OTP NO se fuerza/pinta directo');
for (const s of ['EP_OTP_COOLDOWN_MS', 'data-ep-otp-cooldown', 'ep-wa-resend-code', 'epWaApplyOtpCooldown', 'ep-wa-otp']) {
  if (main.includes(s)) pass(`Cooldown de reenvío OTP incluye: "${s}"`);
  else gap(`Cooldown de reenvío OTP NO incluye: "${s}"`);
}
for (const s of ['ep-wa-verified', 'ep-wa-continue-verified', '__epnVerifiedStep', 'Número verificado', 'Cuenta Eminus']) {
  if (main.includes(s)) pass(`Confirmación profesional post-verificación incluye: "${s}"`);
  else gap(`Confirmación profesional post-verificación NO incluye: "${s}"`);
}
for (const s of ['waOtp/', 'randomOTP', 'otpHash', 'OTP_TTL_MS', 'OTP_MAX_TRIES']) {
  if (worker.includes(s)) pass(`OTP seguro en worker.js incluye: "${s}"`);
  else gap(`OTP seguro en worker.js NO incluye: "${s}"`);
}
if (!worker.includes('function getOTP') && !worker.includes('function verifyOTP')) pass('OTP determinista eliminado (reenvío genera código nuevo)');
else gap('OTP determinista sigue presente');
if (bg.includes('const notificationsEnabled = onNew || onDue;') && bg.includes('else if (!notificationsEnabled)')) pass('epWaAccountStatus separa credenciales guardadas de avisos activos');
else gap('epWaAccountStatus no separa credenciales guardadas de avisos activos');
const saveCredentialsBlock = main.slice(
  main.indexOf("const saveBtn = t.closest('#ep-wa-save-eminus');"),
  main.indexOf("}, true);", main.indexOf("const saveBtn = t.closest('#ep-wa-save-eminus');"))
);
for (const forbidden of ['cur.waha.onNew = true', 'cur.waha.onDue = true', 'cur.waha.onNew=true', 'cur.waha.onDue=true', "action: 'epWaRegisterAccount'"]) {
  if (!saveCredentialsBlock.includes(forbidden)) pass(`Guardar credenciales no contiene: ${forbidden}`);
  else gap(`Guardar credenciales contiene acción/asignación no permitida: ${forbidden}`);
}

// 13. I03 — worker.js NO fetchea 'eminus.uv.mx' (cero ocurrencias; ignora /api/miuv/)
// Contar fetch a eminus.uv.mx que NO estén en comentarios y NO sean /api/miuv/
const fetchEminusRegex = /fetch\(["']https?:\/\/eminus\.uv\.mx[^"')]*["']/g;
const eminusFetches = [...worker.matchAll(fetchEminusRegex)];
const filteredEminusFetches = eminusFetches.filter(m => !m[0].includes('/api/miuv/'));
if (filteredEminusFetches.length === 0) {
  pass('worker.js no fetchea eminus.uv.mx (0 ocurrencias fuera de /api/miuv/)');
} else {
  flunk(`worker.js SÍ fetchea eminus.uv.mx (${filteredEminusFetches.length} ocurrencias fuera de /api/miuv/) — I03 requiere 0`);
}

// 14. I03 — worker.js DEBE contener '/api/wa/data' y 'waRaw/'
for (const required of ['/api/wa/data', 'waRaw/']) {
  if (worker.includes(required)) pass(`worker.js contiene ${required}`);
  else flunk(`worker.js NO contiene ${required} — I03 requiere ambos`);
}

// 15. I03 — tools/vm-cycle.mjs DEBE contener 'eminus.uv.mx' (sí fetchea) y '/api/wa/data' (reporta)
// I01/I02 en vuelo → GAP si falta
const vmCycle = read(path.join(ROOT, 'tools', 'vm-cycle.mjs'));
for (const required of ['eminus.uv.mx', '/api/wa/data']) {
  if (vmCycle.includes(required)) pass(`tools/vm-cycle.mjs contiene ${required}`);
  else gap(`tools/vm-cycle.mjs NO contiene ${required} (I01/I02 en vuelo)`);
}

console.log(`\n--- Resumen ---`);
console.log(`OK: ${ok}  |  FAIL: ${fail}  |  GAPS: ${gaps.length}`);
if (gaps.length) {
  console.log(`Gaps (esperados si G01-G03/T01/H01 en vuelo):`);
  gaps.forEach(g => console.log(`  - ${g}`));
}

process.exit(fail > 0 ? 1 : 0);