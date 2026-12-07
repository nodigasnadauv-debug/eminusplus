# Chrome Web Store — checklist de publicación

## Packaging

```bash
node tools/check-store-ready.mjs
node scripts/package-extension.mjs
```

Paquete: `release/eminus-plus-store.zip`. Sólo incluye `manifest.json`, `dist/`, `assets/`. Excluye `tools/`, `docs/`, `node_modules`, tests, `.eminus-token`, `.relay-token.json`, `.env`, logs, service accounts.

## CWS metadata

- Nombre: **Eminus Plus**
- Descripción breve + detallada: Eminus tareas/exámenes/foros; WhatsApp avisos multiusuario; recordatorios; credenciales Eminus por usuario; backend necesario.
- Categoría: productividad / herramientas educativas.
- Idioma: español.
- Iconos 16/32/48/128.
- Screenshots reales.
- Sitio de soporte + contacto.
- Política de privacidad pública (`docs/privacy-policy.md` → publicar URL).
- **No incluir `update_url`.**
- CSP `script-src 'self'; object-src 'none'`; sin remote JS.

## Permissions justification

| Permission | Motivo verificar |
|---|---|
| `tabs` | localizar página Eminus activa, widget, navegación |
| `storage` | configuración, credenciales locales, recordatorios, cache |
| `cookies` | operación en Eminus con sesión de usuario |
| `unlimitedStorage` | cache amplia / datos de cursos; revisar si se puede reducir |
| `declarativeNetRequest` | ajustes de red/frames sobre Eminus si aplica |
| `alarms` | recordatorios/refresh periódico |
| `notifications` | notificaciones de tareas |
| `https://eminus.uv.mx/*`, UV/Eminus hosts | inyectar widget + API Eminus |
| `https://eminusplus.vercel.app/*` | relay servidor |
| `https://eminus.uvplus.workers.dev/*` | relay alternativo; quitar si no se usa |

Quitar `http://100.101.135.90:3000/*`, `http://localhost:3000`, `http://100.101.135.90`, `<all_urls>`. WAHA directo no requerido; sólo relay.

## Backend / infraestructura para público

- Firestore por phone; no usar cuentas globales.
- `waConfig/eminusCreds` fallback apagado; `EP_ALLOW_GLOBAL_EMINUS_FALLBACK=0` / no definido.
- Requiere `waAccts/<phone>.eminususer` + `.eminuspass` o token fallback propio.
- `waConfig` otra infra; `FIREBASE_SERVICE_ACCOUNT`, `WAHA_API_KEY`, `VM_CYCLE_SECRET`, `WAHA_RELAY_SECRET`, OTP secret **solo servidor**.
- VM + WAHA session `eminus` + número sender + WAHA policy/quota.
- Público multiusuario: VM `vm-cycle-all`, cron `0 7-23` + `*/5`; por phone; `waRaw`, `waSeen`, `waRems`, `waRemFired`.
- **Rotación obligatoria** de secretos ya expuestos en historial git/logs/chat: `WAHA_API_KEY`, `VM_CYCLE_SECRET`, `WAHA_RELAY_SECRET`, OTP secret, Firebase SA, tokens Eminus, claves viejas. `gitignore` no limpia history. Rotar antes de publicar.
- Escanar historial + paquete; `tools/vault.js check`; `tools/check-store-ready.mjs`.
- Privacy + retention + deletion + re-auth + consentimiento explícito para contraseña Eminus + transparencia WhatsApp.
- Single shared WAHA sender no aísla WAHA session; sí aísla Firestore/reminders por phone; revisar políticas WhatsApp/UV.

## Tests antes de subir

```bash
npm run check
npm run check:bg
npm run check:manifest
npm run check:relay
npm run check:sched
npm run check:wa-flow
node tools/check-store-ready.mjs
node scripts/package-extension.mjs
```

Pruebas con 2 usuarios reales; separación de datos; unregister; contraseña no aparece en output/logs; tareas nuevas/recordatorios por phone. 
CWS checklist: trafficking en datos sensibles, deceptive permissions, remote code, secretos, privacy URL, account/support, review notes.

## Review notes para CWS

Explicar backend requerido, por qué `eminususer/eminuspass`, dónde se guarda, renovación, borrado, fallbacks apagados, no secretos embebidos, no acceso a otros usuarios. Si el backend es privado/demo, no publicar público sin infra.
