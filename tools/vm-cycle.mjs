// vm-cycle.mjs — VM cycle runner for eminusplus
// Usage: node vm-cycle.mjs
// Env: VM_CYCLE_SECRET (required), WAHA_URL (default http://localhost:3000), WAHA_API_KEY (required), RELAY_URL (default https://eminusplus.vercel.app)
//      EMINUS_TOKEN (optional) — token de sesión Eminus para descargar cursos/actividades (self-signed cert)
//      EP_PHONE (optional) — teléfono destino (default 5212283119258)
// Certificado self-signed: Node ignora validación TLS
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const REQUIRED_ENV = ['VM_CYCLE_SECRET', 'WAHA_API_KEY'];
const DEFAULTS = {
  WAHA_URL: 'http://localhost:3000',
  RELAY_URL: 'https://eminusplus.vercel.app'
};

async function readTokenFromFile() {
  const paths = ['/tmp/ep-token', '/etc/ep-eminus-token'];
  const fs = await import('fs');
  for (const p of paths) {
    try {
      const t = fs.readFileSync(p, 'utf8').trim();
      if (t) return t;
    } catch { /* ignore */ }
  }
  return null;
}

function getEnv() {
  const missing = REQUIRED_ENV.filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error(`Faltan variables de entorno requeridas: ${missing.join(', ')}`);
    process.exit(2);
  }
  return {
    VM_CYCLE_SECRET: process.env.VM_CYCLE_SECRET,
    WAHA_URL: process.env.WAHA_URL || DEFAULTS.WAHA_URL,
    WAHA_API_KEY: process.env.WAHA_API_KEY,
    RELAY_URL: process.env.RELAY_URL || DEFAULTS.RELAY_URL
  };
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(id);
  }
}

async function main() {
  const env = getEnv();
  // El backend exige el origen de la extensión en todas las rutas /api/*

  // PASO 0: Fetch cursos y actividades de Eminus (antes del ciclo normal)
  const token = process.env.EMINUS_TOKEN || await readTokenFromFile();
  if (token) {
    const eminusBase = 'https://eminus.uv.mx/eminusapi/api';
    const eminusHeaders = { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' };
    let courses = [];
    let activities = [];

    try {
      // 0a) Obtener todos los cursos
      const coursesRes = await fetchWithTimeout(`${eminusBase}/Cursos/getAllCourses`, {
        method: 'GET',
        headers: eminusHeaders
      }, 20000);

      if (coursesRes.ok) {
        const coursesData = await coursesRes.json().catch(() => []);
        if (Array.isArray(coursesData)) {
          courses = coursesData.map(item => {
            const c = item.curso ?? item;
            const id = c.idCurso ?? c.id ?? c.cursoId ?? c.ID ?? c.Id;
            return { idCurso: id, nombre: c.nombre || c.nombreCurso || c.nombreMateria || c.materia || `Curso ${id}` };
          }).filter(c => c.idCurso != null);
        }
      } else {
        console.warn(`Eminus getAllCourses: ${coursesRes.status} ${await coursesRes.text().catch(() => '')}`);
      }
    } catch (e) {
      console.warn(`Eminus getAllCourses error: ${e.message}`);
    }

    // 0b) Obtener actividades por cada curso
    for (const c of courses) {
      try {
        const actRes = await fetchWithTimeout(`${eminusBase}/Actividad/getActividadesEstudiante/${c.idCurso}`, {
          method: 'GET',
          headers: eminusHeaders
        }, 20000);

        if (actRes.ok) {
          const actData = await actRes.json().catch(() => []);
          if (Array.isArray(actData)) {
            activities.push(...actData.map(a => ({ ...a, idCurso: c.idCurso })));
          }
        } else {
          console.warn(`Eminus getActividadesEstudiante/${c.idCurso}: ${actRes.status} ${await actRes.text().catch(() => '')}`);
        }
      } catch (e) {
        console.warn(`Eminus getActividadesEstudiante/${c.idCurso} error: ${e.message}`);
      }
    }

    // 0c) POST al cerebro con cursos y actividades (best-effort)
    const phone = process.env.EP_PHONE || '5212283119258';
    const relayHeaders = { 'X-VM-Key': env.VM_CYCLE_SECRET, 'Content-Type': 'application/json', 'Origin': 'chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf' };
    try {
      const dataRes = await fetchWithTimeout(`${env.RELAY_URL}/api/wa/data`, {
        method: 'POST',
        headers: relayHeaders,
        body: JSON.stringify({ phone, courses, activities })
      }, 20000);

      if (!dataRes.ok) {
        console.warn(`POST /api/wa/data: ${dataRes.status} ${await dataRes.text().catch(() => '')}`);
      } else {
        console.log(`Eminus sync: ${courses.length} cursos, ${activities.length} actividades → cerebro OK`);
      }
    } catch (e) {
      console.warn(`POST /api/wa/data error (best-effort, continuando): ${e.message}`);
    }
  } else {
    console.log('Sin EMINUS_TOKEN — saltando sync Eminus, ciclo normal continúa');
  }

  // 1) Fetch cycle queue from brain
  // Nuevo ID (actualizado tras rebuild/migración). Comentario: el viejo era hhmkanfafjomoffacpahenjnehfcnhaj.
  const headers = { 'X-VM-Key': env.VM_CYCLE_SECRET, 'Content-Type': 'application/json', 'Origin': 'chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf' };

  // 1) Fetch cycle queue from brain
  let cycleRes;
  try {
    cycleRes = await fetchWithTimeout(`${env.RELAY_URL}/api/wa/cycle`, {
      method: 'POST',
      headers
    }, 30000);
  } catch (e) {
    console.error(`Error de red contactando al cerebro: ${e.message}`);
    process.exit(1);
  }

  if (!cycleRes.ok) {
    if (cycleRes.status === 403) {
      console.error('secreto incorrecto');
    } else {
      console.error(`Cerebro respondió ${cycleRes.status}: ${await cycleRes.text().catch(() => '')}`);
    }
    process.exit(1);
  }

  let queue;
  try {
    queue = await cycleRes.json();
  } catch (e) {
    console.error(`Respuesta del cerebro no es JSON válido: ${e.message}`);
    process.exit(1);
  }

  // El cerebro responde {ok:true, queue:[...]}
  if (queue && !Array.isArray(queue) && Array.isArray(queue.queue)) {
    queue = queue.queue;
  }
  if (!Array.isArray(queue)) {
    console.error('Cerebro no devolvió una cola válida (array esperado)');
    process.exit(1);
  }

  // 2) Send each message via WAHA
  const results = [];
  let ok = 0, fail = 0;

  for (const item of queue) {
    const { phone, text } = item;
    if (!phone || !text) {
      results.push({ phone: phone || 'unknown', ok: false, error: 'phone o text faltante' });
      fail++;
      continue;
    }

    try {
      const sendRes = await fetchWithTimeout(`${env.WAHA_URL}/api/sendText`, {
        method: 'POST',
        headers: { 'X-Api-Key': env.WAHA_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: 'eminus',
          chatId: `${phone}@c.us`,
          text
        })
      }, 15000);

      if (sendRes.ok) {
        results.push({ phone, ok: true });
        ok++;
      } else {
        const errText = await sendRes.text().catch(() => '');
        results.push({ phone, ok: false, error: `WAHA ${sendRes.status}: ${errText}` });
        fail++;
      }
    } catch (e) {
      results.push({ phone, ok: false, error: e.message });
      fail++;
    }
  }

  // 3) Report results back to brain (best-effort)
  try {
    await fetchWithTimeout(`${env.RELAY_URL}/api/wa/cycle-done`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ results })
    }, 10000);
  } catch (e) {
    console.warn(`Warning: no se pudo reportar cycle-done al cerebro: ${e.message}`);
  }

  // 4) Report tunnel URL if available (best-effort)
  const tunnelUrlFile = process.env.TUNNEL_URL_FILE || '/etc/ep-tunnel-url';
  try {
    const fs = await import('fs');
    const url = fs.readFileSync(tunnelUrlFile, 'utf8').trim().split('\n')[0];
    if (url && url.startsWith('http')) {
      try {
        await fetchWithTimeout(`${env.RELAY_URL}/api/wa/tunnel-url`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ url })
        }, 8000);
      } catch (e) {
        console.warn(`Warning: no se pudo reportar tunnel-url al cerebro: ${e.message}`);
      }
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.warn(`Warning: error leyendo tunnel-url: ${e.message}`);
    }
  }

  // 5) Summary
  console.log(`cycle: ${queue.length} mensajes, ok ${ok}, fail ${fail}`);
  process.exit(0);
}

main().catch(e => {
  console.error(`Error inesperado: ${e.message}`);
  process.exit(1);
});

// CRONTAB (VM) — la VM debe ejecutar este script cada 15 min con EMINUS_TOKEN:
// # /etc/cron.d/ep-cycle
// */15 * * * * root EMINUS_TOKEN=$(cat /etc/ep-eminus-token) VM_CYCLE_SECRET=... WAHA_API_KEY=... RELAY_URL=https://eminusplus.vercel.app /usr/bin/node /opt/eminusplus/tools/vm-cycle.mjs >> /var/log/ep-cycle.log 2>&1
//
// Alternativa si el token está en variable de entorno del sistema:
// */15 * * * * root VM_CYCLE_SECRET=... WAHA_API_KEY=... RELAY_URL=https://eminusplus.vercel.app EMINUS_TOKEN=$EMINUS_TOKEN /usr/bin/node /opt/eminusplus/tools/vm-cycle.mjs >> /var/log/ep-cycle.log 2>&1