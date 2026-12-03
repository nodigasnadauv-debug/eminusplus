// Verificación automática del núcleo WAHA en background.js
// Uso: node tools/check-bg-waha.mjs

import fs from 'fs';

const FILE = 'dist/background.js';

function fail(msg) {
  console.log(`FAIL: ${msg}`);
  return false;
}

function pass(msg) {
  console.log(`OK: ${msg}`);
  return true;
}

function checkFile() {
  if (!fs.existsSync(FILE)) {
    console.log(`FAIL: Archivo no encontrado: ${FILE}`);
    process.exit(1);
  }
  return fs.readFileSync(FILE, 'utf8');
}

function main() {
  const code = checkFile();
  let allOk = true;
  const gaps = [];

  // Helper: extrae el cuerpo completo de una función contando llaves desde su inicio
  function extractFunctionBody(code, fnName) {
    // Buscar el inicio de la función (declaración o expresión)
    const fnStartRegex = new RegExp(`(?:function\\s+${fnName}\\s*\\(|const\\s+${fnName}\\s*=|${fnName}\\s*:\\s*function)`);
    const startMatch = code.match(fnStartRegex);
    if (!startMatch) return null;

    const startIdx = startMatch.index;
    // Encontrar la primera '{' después del inicio de la función
    const braceStart = code.indexOf('{', startIdx);
    if (braceStart === -1) return null;

    // Contar llaves para encontrar la que cierra la función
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
    if (depth !== 0) return null; // no se cerró correctamente

    return code.slice(startIdx, i + 1);
  }

  // 1. Constantes internas WAHA
  console.log('\n=== 1. Constantes internas WAHA ===');
  
  const hasUrlInterno = /WAHA_URL_INTERNO\s*=\s*['"]http:\/\/100\.101\.135\.90:3000['"]/.test(code);
  if (hasUrlInterno) {
    allOk &= pass('WAHA_URL_INTERNO = "http://100.101.135.90:3000"');
  } else {
    allOk &= fail('WAHA_URL_INTERNO no existe como constante');
    gaps.push('WAHA_URL_INTERNO (constante)');
  }

  const hasKeyInterno = /WAHA_KEY_INTERNO\s*=\s*['"]85b7e205[0-9a-f]+['"]/i.test(code);
  if (hasKeyInterno) {
    // Verificar longitud: aceptar entre 32 y 64 hex (clave real de este despliegue: 48)
    const m = code.match(/WAHA_KEY_INTERNO\s*=\s*['"](85b7e205[0-9a-f]+)['"]/i);
    const len = m ? m[1].length : 0;
    if (len >= 32 && len <= 64) {
      allOk &= pass(`WAHA_KEY_INTERNO (${len} hex, empieza 85b7e205)`);
    } else {
      allOk &= fail(`WAHA_KEY_INTERNO longitud inválida: ${len} hex (esperado 32-64)`);
      gaps.push(`WAHA_KEY_INTERNO longitud ${len} fuera de rango 32-64`);
    }
  } else {
    allOk &= fail('WAHA_KEY_INTERNO no existe como constante');
    gaps.push('WAHA_KEY_INTERNO (constante)');
  }

  const hasSessionInterno = /WAHA_SESSION_INTERNO\s*=\s*['"]eminus['"]/.test(code);
  if (hasSessionInterno) {
    allOk &= pass('WAHA_SESSION_INTERNO = "eminus"');
  } else {
    allOk &= fail('WAHA_SESSION_INTERNO no existe como constante');
    gaps.push('WAHA_SESSION_INTERNO (constante)');
  }

  // 2. Función epnSanitizePhone
  console.log('\n=== 2. Función epnSanitizePhone ===');
  const hasSanitizePhone = /function\s+epnSanitizePhone\s*\(/.test(code) || /const\s+epnSanitizePhone\s*=/.test(code) || /epnSanitizePhone\s*:\s*function/.test(code);
  if (hasSanitizePhone) {
    allOk &= pass('epnSanitizePhone existe');
  } else {
    allOk &= fail('epnSanitizePhone no encontrada');
    gaps.push('epnSanitizePhone');
  }

  // 3. Función epnSendWaha
  console.log('\n=== 3. Función epnSendWaha ===');
  const hasSendWaha = /function\s+epnSendWaha\s*\(/.test(code) || /const\s+epnSendWaha\s*=/.test(code) || /epnSendWaha\s*:\s*function/.test(code);
  if (hasSendWaha) {
    allOk &= pass('epnSendWaha existe');
  } else {
    allOk &= fail('epnSendWaha no encontrada');
    gaps.push('epnSendWaha');
  }

  // 4. epnSendWaha referencias internas
  console.log('\n=== 4. Referencias en epnSendWaha ===');
  
  const hasApiSendText = /\/api\/sendText/.test(code);
  allOk &= hasApiSendText ? pass('Referencia /api/sendText') : fail('Falta /api/sendText');

  const hasXApiKey = /X-Api-Key/.test(code);
  allOk &= hasXApiKey ? pass('Header X-Api-Key') : fail('Falta X-Api-Key');

  const hasChatIdCus = /@c\.us/.test(code);
  allOk &= hasChatIdCus ? pass('chatId con @c.us') : fail('Falta @c.us en chatId');

  const hasAbortController = /AbortController/.test(code);
  allOk &= hasAbortController ? pass('AbortController (timeout)') : fail('Falta AbortController');

  // 5. Guardado en chrome.storage.local de ep_waha_last_v1
  console.log('\n=== 5. Storage ep_waha_last_v1 ===');
  const hasStorageWahaLast = /ep_waha_last_v1/.test(code);
  if (hasStorageWahaLast) {
    allOk &= pass('ep_waha_last_v1 en chrome.storage.local');
  } else {
    allOk &= fail('ep_waha_last_v1 no encontrado en storage');
    gaps.push('ep_waha_last_v1 storage');
  }

  // 6. Handler epNotifTest incluye 'waha' en respuesta
  console.log('\n=== 6. epNotifTest incluye waha ===');
  // Buscar que epNotifTest use waha en sendResponse (puede estar en callback async)
  const hasNotifTestWaha = /epNotifTest[\s\S]{0,1000}?sendResponse\([\s\S]{0,200}?waha/.test(code);
  if (hasNotifTestWaha) {
    allOk &= pass('epNotifTest incluye waha en respuesta');
  } else {
    allOk &= fail('epNotifTest no incluye waha');
    gaps.push('epNotifTest waha response');
  }

  // 7. epnSanitizePhone — lógica de prefijo canónico México (521)
  console.log('\n=== 7. epnSanitizePhone: prefijo canónico México (521) ===');
  const sanitizePhoneBody = extractFunctionBody(code, 'epnSanitizePhone');
  if (sanitizePhoneBody) {
    const has521 = /521/.test(sanitizePhoneBody);
    allOk &= has521 ? pass('epnSanitizePhone contiene "521" (prefijo canónico México)') : fail('epnSanitizePhone NO contiene "521"');
    if (!has521) gaps.push('epnSanitizePhone 521');
  } else {
    allOk &= fail('epnSanitizePhone no encontrada para check de 521');
    gaps.push('epnSanitizePhone 521 (función no hallada)');
  }

  // 8. epnSendWaha — referencias a check-exists y numberExists
  console.log('\n=== 8. epnSendWaha: referencias check-exists / numberExists ===');
  const sendWahaBody = extractFunctionBody(code, 'epnSendWaha');
  if (sendWahaBody) {
    const hasCheckExists = /check-exists/.test(sendWahaBody);
    const hasNumberExists = /numberExists/.test(sendWahaBody);
    allOk &= hasCheckExists ? pass('epnSendWaha referencia "check-exists"') : fail('epnSendWaha NO referencia "check-exists"');
    allOk &= hasNumberExists ? pass('epnSendWaha referencia "numberExists"') : fail('epnSendWaha NO referencia "numberExists"');
    if (!hasCheckExists) gaps.push('epnSendWaha check-exists');
    if (!hasNumberExists) gaps.push('epnSendWaha numberExists');

    // 9. epnSendWaha — await antes de check-exists
    console.log('\n=== 9. epnSendWaha: await antes de check-exists ===');
    // Buscar await seguido de fetch/check-exists en la misma función
    const hasAwaitCheckExists = /await\s+.*check-exists|fetch\([^)]*check-exists[^)]*\)/.test(sendWahaBody);
    allOk &= hasAwaitCheckExists ? pass('epnSendWaha usa await antes de check-exists') : fail('epnSendWaha NO usa await antes de check-exists');
    if (!hasAwaitCheckExists) gaps.push('epnSendWaha await check-exists');
  } else {
    allOk &= fail('epnSendWaha no encontrada para checks de check-exists/numberExists/await');
    gaps.push('epnSendWaha check-exists');
    gaps.push('epnSendWaha numberExists');
    gaps.push('epnSendWaha await check-exists');
  }

  // 10. Eminus auto-login: función eminusAutoLogin existe
  console.log('\n=== 10. Eminus auto-login: función eminusAutoLogin ===');
  const hasAutoLoginFn = /eminusAutoLogin/.test(code);
  if (hasAutoLoginFn) {
    allOk &= pass('eminusAutoLogin existe');
  } else {
    allOk &= fail('eminusAutoLogin no encontrada');
    gaps.push('eminusAutoLogin (función)');
  }

  // 11. Eminus auto-login: POST JSON con campo contrasena
  console.log('\n=== 11. Eminus auto-login: POST con contrasena ===');
  const hasContrasena = /contrasena/.test(code);
  if (hasContrasena) {
    allOk &= pass('Cuerpo POST incluye "contrasena"');
  } else {
    allOk &= fail('Cuerpo POST NO incluye "contrasena"');
    gaps.push('auto-login contrasena');
  }

  // 12. Eminus auto-login: persiste token ep_eminus_token
  console.log('\n=== 12. Eminus auto-login: persiste ep_eminus_token ===');
  const hasEminusToken = /ep_eminus_token/.test(code);
  if (hasEminusToken) {
    allOk &= pass('ep_eminus_token persistido');
  } else {
    allOk &= fail('ep_eminus_token NO persistido');
    gaps.push('ep_eminus_token');
  }

  // 13. Eminus auto-login: re-pushea WAHA tras login (epnPushAccount)
  console.log('\n=== 13. Eminus auto-login: epnPushAccount tras login ===');
  // Buscar epnPushAccount en el cuerpo de la función eminusAutoLogin
  const autoLoginBody = extractFunctionBody(code, 'eminusAutoLogin');
  let hasPushAccountAfterLogin = false;
  if (autoLoginBody) {
    hasPushAccountAfterLogin = /epnPushAccount/.test(autoLoginBody);
  }
  if (hasPushAccountAfterLogin) {
    allOk &= pass('epnPushAccount llamado tras auto-login');
  } else {
    allOk &= fail('epnPushAccount NO llamado tras auto-login');
    gaps.push('epnPushAccount post-login');
  }

  // 14. Eminus auto-login: POST incluye ambos nombres de credenciales
  console.log('\n=== 14. Eminus auto-login: POST {usuario, contrasena, username, password} ===');
  let hasBothCredentialNames = false;
  if (autoLoginBody) {
    const hasUsuario = /usuario/.test(autoLoginBody);
    const hasContrasenaBody = /contrasena/.test(autoLoginBody);
    const hasUsername = /username/.test(autoLoginBody);
    const hasPassword = /password/.test(autoLoginBody);
    hasBothCredentialNames = hasUsuario && hasContrasenaBody && hasUsername && hasPassword;
    if (hasBothCredentialNames) {
      allOk &= pass('POST incluye usuario, contrasena, username, password');
    } else {
      allOk &= fail('POST NO incluye los cuatro nombres de credencial');
      gaps.push('auto-login 4 credenciales');
    }
  } else {
    allOk &= fail('eminusAutoLogin no encontrada para check de credenciales');
    gaps.push('auto-login 4 credenciales (función no hallada)');
  }

  // Resumen
  console.log('\n=== RESUMEN ===');
  if (gaps.length > 0) {
    console.log('GAPS (constantes/funciones no encontradas como esperadas):');
    gaps.forEach(g => console.log(`  - ${g}`));
    console.log('\nNota: F12 (fallback en epnReadSettings) puede estar en vuelo;');
    console.log('las constantes WAHA_*_INTERNO podrían no existir aún como tales.');
  }

  process.exit(allOk ? 0 : 1);
}

main();