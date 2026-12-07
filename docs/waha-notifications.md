# Guía de Setup — Notificaciones WhatsApp vía WAHA

## Qué hace
La extensión envía mensajes de WhatsApp cuando hay tareas nuevas o por vencer.

## Requisitos previos
- Tener WhatsApp activo y la extensión instalada.

## Cómo funciona por dentro
```
Extensión (worker de fondo) 
  → Relay (worker/Vercel, candado por ID de extensión + token + OTP + rate-limit)
    → Cloudflare Tunnel
      → WAHA en la VM (NOWEB)
```

- **La extensión NO contiene la API key de WAHA**. El relay valida cada petición con: ID de extensión registrado, token firmado (HMAC-SHA256) válido 30 días, OTP de vinculación, y rate-limit por IP/extensión.
- **Todas las notificaciones salen con plantilla fija "Eminus Plus"** (no rebrandeable). El texto, formato y remitente son inmutables desde la extensión.

## Configuración del usuario (flujo unificado en 4 pasos)
La UI guía al usuario pantalla por pantalla:

| Paso | Qué ve el usuario | Acción |
|------|-------------------|--------|
| 1 | **"Poné tu número (10 dígitos, sin lada)"** | Ingresa 10 dígitos nacionales (sin `+`, sin espacios, sin guiones; la lada `52` y el `1` de México los agrega la extensión) → botón **Enviarme el código** |
| 2 | **"Ingresá el código de 6 dígitos que llega por WhatsApp"** | Escribe el código de 6 dígitos recibido → botón **Verificar** |
| 3 | **"Elegí qué querés recibir: Tareas nuevas y/o Recordatorios"** | Chips de selección (ambos **apagados por omisión**) → botón **Activar avisos** |
| 4 | **"Listo: avisos activos"** | Confirmación final. Desde aquí: **Desactivar** (apaga todo y desvincula) o **Probar** (envía un mensaje de prueba) |

> **Nota:** funciona con la PC apagada. El registro en la nube es automático al completar el paso 3.
> **WAHA / relay / VM:** solo en sección "Solo para el operador" / arquitectura.

## Vinculación por código (OTP)
1. En la UI de opciones: botón **Enviarme el código** → la extensión genera `enroll_id` y lo envía al servicio.
2. El servicio responde con un **código de 6 dígitos** que se envía por WhatsApp al teléfono configurado (usa plantilla "Eminus Plus").
3. El usuario introduce el código en la UI → botón **Verificar** → la extensión hace `verify` con `enroll_id` + código.
4. Si verifica OK: el servicio emite un **token firmado (HMAC-SHA256) válido 30 días** (claims: `ext_id`, `phone`, `exp`). La extensión lo guarda en `ep_token` y marca vinculado.
5. **Si el token caduca o se revoca:** la UI muestra "Sesión expirada" y habilita **Enviarme el código** de nuevo (borra `ep_token`, repite desde paso 1). No hay renovación silenciosa; siempre requiere OTP fresco.

## Registro / Quita de registro (funciona con la PC apagada)
Un servicio programado en la nube revisa tus pendientes aunque tu computadora esté apagada. Todo corre en la nube, sin que tengas que hacer nada más.

| Acción | Cuándo | Detalle |
|--------|--------|---------|
| **Registrar cuenta** | Una vez al crear la cuenta | En la UI de opciones: botón **Registrar cuenta** → envía tu ID de extensión + teléfono + token actual al servicio; el servicio valida y almacena la cuenta para que la revisión automática la procese. |
| **Quitar registro** | Cuando quieras dejar de recibir avisos con la PC apagada | En la UI de opciones: botón **Quitar registro** → elimina tu cuenta del programador en la nube. La extensión sigue vinculada para envíos instantáneos; solo se detiene la revisión automática en la nube. |
| **Mantener sesión abierta** | Ocasional (≈ cada 2–3 semanas) | Abrir la extensión/página de Eminus con la sesión iniciada refresca silenciosamente el token antes de que caduque a los 30 días. Si el token expira, la revisión en la nube deja de procesar esa cuenta hasta que se refresca. |

## Prueba
Activa un aviso desde Eminus. Si recibes el mensaje en WhatsApp, todo funciona.

**Formato del mensaje (plantilla "Eminus Plus"):**

**Tarea nueva:**
```
🆕 *¡NUEVA TAREA!* 🆕
_Eminus Plus tiene algo para ti_
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔

> 📌 *ACTIVIDAD*
> *Proyecto final*

> 💻 *MATERIA*
> _Programación_

> 📅 *FECHA DE ENTREGA*
> *Vie 12 dic* · `23:59 h`

▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁
🚀 _Organízate desde hoy y entrega sin estrés_

_Mensaje automático · Eminus Plus_
```

**Recordatorio:**
```
⏰ *¡NO TE OLVIDES!* ⏰
_Eminus Plus te recuerda_
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔

> 📌 *ACTIVIDAD*
> *Proyecto final*

> 💻 *MATERIA*
> _Programación_

> 🔥 *VENCE*
> *HOY* · `23:59 h`

▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁
⚡ _Entrégalo a tiempo y evita sorpresas_

_Mensaje automático · Eminus Plus_
```

**Digest (resumen diario):**
```
🗂️ *Eminus Plus · Resumen*
_3 pendientes_
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔

> 📌 *1. Tarea 3 · Límites*
> 💻 _Cálculo Diferencial_
> 📅 *Lun 8 dic · 23:59 h*

▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁
_Mensaje automático · Eminus Plus_
```

- La plantilla vive sólo en `worker.js` (`buildWaText`); `tools/template-preview.mjs` la lee de ahí.
- `vence` se parte en fecha y hora (`hoy`, `mañana`, día, o `VENCIDA`).
- Footer exacto: `_Mensaje automático de Eminus Plus_` + aviso de privacidad

## Troubleshooting

| Síntoma | Causa probable | Solución |
|---------|----------------|----------|
| Error 401 / "relink" | Tu sesión de 30 días expiró o fue revocada | Botón **Enviarme el código** en la UI → nuevo OTP por WhatsApp → **Verificar** → sesión fresca 30 días |
| No llega el código al vincular | El servicio no pudo enviar el WhatsApp | Revisá que tu número esté bien (10 dígitos) y volvé a presionar **Enviarme el código** |
| No me llega el código por WhatsApp | El servicio de códigos está temporalmente caído | Probá en unos minutos. Si sigue, avisale a quien administra la extensión |
| Error de red / timeout | Sin conexión a la red privada | Verificá tu conexión a internet e intentá de nuevo |
| `host_permission` denegado | El navegador bloquea la conexión | El permiso ya está incluido; recargá la extensión |
| Silencio total (no llega nada) | La configuración no se guardó | Revisá los ajustes, guardá y probá de nuevo |
| El mensaje no llega (el servicio dice 201) | El número tiene formato inválido | Ver `Por qué a veces no llega el mensaje` |

### Solo para el operador

- VM con WAHA (motor NOWEB) alcanzable por Tailscale
- Sesión de WhatsApp emparejada y en estado `WORKING`

| Síntoma técnico | Causa | Diagnóstico / Solución |
|-----------------|-------|------------------------|
| "Enroll no envía código" | WAHA no responde / túnel caído / sesión no `WORKING` | 1) `node tools/relay-check.mjs --health`<br>2) En WAHA: `GET /api/sessions` → estado `WORKING`<br>3) Cloudflare Tunnel: logs en dashboard → `cloudflared` corriendo |
| Enrol devuelve 502 | Tubo (ep-tunnel) caído o URL desactualizada | 1) `systemctl status ep-tunnel`<br>2) `journalctl -u ep-tunnel \| grep trycloudflare`<br>3) Confirmá que la URL reportada aparece en el cerebro: `GET /api/wa/state` con `X-VM-Key` muestra…<br>o `node tools/relay-check.mjs`<br>Con el servicio ep-tunnel ya no hay que actualizar WAHA_URL a mano |
| Error 4xx | Sesión WAHA no está en `WORKING` | En WAHA: `GET /api/sessions` → re-emparejar si es `FAILED` |
| Error de red / timeout (interno) | Tailscale desconectado | `tailscale status` y conectividad a la IP de Tailscale |
| Mensaje no llega (201) | Número mal formado / JID inválido | Diagnosticar con `node tools/waha-diagnose.mjs --phone <10 dígitos>` |
| "Avisar tareas nuevas" activo pero nunca llega WhatsApp; ciclo devuelve cola vacía; debug muestra eminusStatus 0 / error "internal error" | Vercel Edge rechaza fetch a Eminus (certificado self-signed de eminus.uv.mx); la VM fetchea y reporta al cerebro | 1) VM: `curl -sk -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $TOKEN" https://eminus.uv.mx/eminusapi/api/Cursos/getAllCourses` → debe dar 200<br>2) Si 401: token expirado → tocar chip en extensión (refresca waAccts) y actualizar EMINUS_TOKEN del crontab<br>3) Si doc `waRaw/<phone>` no existe o `updatedAt` viejo: VM no reporta → revisar crontab y `~/ep-cycle.log` |

## Por qué a veces no llega el mensaje

- El servicio te dice si un número no es válido **antes de enviar** (resuelve el JID canónico y valida que existe en WhatsApp).
- **Un 201 solo confirma que la petición entró a la cola, no que se entregó.**
- Si el número está mal formado (p. ej. faltando el `1` de México), el mensaje se pierde en silencio: no hay error, pero nunca llega.

## Qué se guarda
- Tu número de teléfono y tus preferencias de aviso (tareas nuevas, recordatorios, activo/apagado).
- Tu sesión de 30 días (token firmado) para enviar mensajes sin volver a vincular.
- La hora del último resumen diario enviado (solo si usás modo resumen).
- La última respuesta del servicio (solo para depuración interna).

## Arquitectura técnica (referencia interna)
- **Service worker** (`dist/background.js`): ejecuta peticiones al relay (`POST /api/notify`) con header `Authorization: Bearer <ep_token>`; maneja colas, reintentos y programación.
- **UI de opciones**: solo persiste `ep_cfg` y dispara `enroll`/`verify`/`relink` contra el relay.
- **Relay** (worker/Vercel): valida `ext_id` + token + rate-limit; resuelve JID vía `check-exists`; envía plantilla fija "Eminus Plus"; emite/rota tokens firmados (HMAC-SHA256) válidos 30 días.
- Sin lógica de negocio en la UI; el SW + relay son los únicos que hablan con el backend.

## Referencias
- `docs/deploy-runbook.md` — despliegue de relay, túnel, WAHA, secretos.
- `tools/relay-check.mjs` — health-check end-to-end (relay → túnel → WAHA) y envío de prueba.
- `docs/vm-scheduler.md` — especificación técnica del scheduler VM (cron, worker, Upstash, secretos).