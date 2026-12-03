// vm-cycle.mjs — VM cycle runner for eminusplus
// Usage: node vm-cycle.mjs
// Env: VM_CYCLE_SECRET (required), WAHA_URL (default http://localhost:3000), WAHA_API_KEY (required), RELAY_URL (default https://eminusplus.vercel.app)

const REQUIRED_ENV = ['VM_CYCLE_SECRET', 'WAHA_API_KEY'];
const DEFAULTS = {
  WAHA_URL: 'http://localhost:3000',
  RELAY_URL: 'https://eminusplus.vercel.app'
};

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