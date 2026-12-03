// api/ep.js — Handler Vercel (Edge runtime) que reexporta la MISMA lógica de worker.js.
// Fuente única: worker.js se queda exacto (mismo archivo vive en Cloudflare durante la
// transición). Vercel ejecuta Web APIs estándar (fetch/Request/Response/AbortController/atob),
// así que el handler solo inyecta el objeto env que el módulo espera.
import ep from '../worker.js';

export const config = { runtime: 'edge' };

function envFromProcess() {
  return {
    GROQ_API_KEY: (process.env && process.env.GROQ_API_KEY) || undefined,
    EP_URL_KEY: (process.env && process.env.EP_URL_KEY) || undefined,
    EP_URL_KEY_VER: (process.env && process.env.EP_URL_KEY_VER) || undefined,
    DISCORD_WEBHOOK_URL: (process.env && process.env.DISCORD_WEBHOOK_URL) || undefined,
    DISCORD_SUGGEST_WEBHOOK: (process.env && process.env.DISCORD_SUGGEST_WEBHOOK) || undefined,
    WAHA_URL: (process.env && process.env.WAHA_URL) || undefined,
    WAHA_API_KEY: (process.env && process.env.WAHA_API_KEY) || undefined,
    WAHA_RELAY_SECRET: (process.env && process.env.WAHA_RELAY_SECRET) || undefined,
    WM_VM_SECRET: (process.env && process.env.WM_VM_SECRET) || undefined,
    EP_VM_SECRET: (process.env && process.env.EP_VM_SECRET) || undefined,
    UPSTASH_REDIS_REST_URL: (process.env && process.env.UPSTASH_REDIS_REST_URL) || undefined,
    UPSTASH_REDIS_REST_TOKEN: (process.env && process.env.UPSTASH_REDIS_REST_TOKEN) || undefined,
  };
}

export default function handler(request) {
  // Defensa anti-rewrite: si el runtime entregara el path de destino (/api/ep) en vez
  // del path original del cliente, lo dejamos visible en logs (perdón: 404s migración).
  try {
    const p = new URL(request.url).pathname;
    if (p === '/api/ep') console.warn('[ep] rewrite altero request.url -> revisar rutas /api/*');
  } catch {}
  return ep.fetch(request, envFromProcess());
}
