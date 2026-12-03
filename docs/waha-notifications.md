# Guía de Setup — Notificaciones WhatsApp vía WAHA

## Qué hace
La extensión envía mensajes de WhatsApp a través de WAHA cuando hay tareas nuevas o por vencer.

## Requisitos previos
- VM con WAHA (motor NOWEB) alcanzable por Tailscale
- Sesión de WhatsApp emparejada y en estado `WORKING`
- Extensión cargada en el navegador

## Arquitectura (usuarios finales)
```
Extensión (worker de fondo) 
  → Relay (worker/Vercel, candado por ID de extensión + token + OTP + rate-limit)
    → Cloudflare Tunnel
      → WAHA en la VM (NOWEB)
```

- **La extensión NO contiene la API key de WAHA**. El relay valida cada petición con: ID de extensión registrado, token firmado (HMAC-SHA256) válido 30 días, OTP de vinculación, y rate-limit por IP/extensión.
- **Todas las notificaciones salen con plantilla fija "Eminus Plus"** (no rebrandeable). El texto, formato y remitente son inmutables desde la extensión.

## Configuración del usuario
Campos en la UI de opciones (se guardan en `ep_cfg`):

| Campo | Formato | Ejemplo | Estado |
|-------|---------|---------|--------|
| Servidor URL | `http://<ip-tailscale>:3000` | `http://100.101.135.90:3000` | **solo servidor** |
| API Key | string | `tu-api-key-secreta` | **solo servidor** |
| Sesión | nombre de sesión WAHA | `default` | **solo servidor** |
| Teléfono | **10 dígitos nacionales, SIN lada (la lada 52 y el 1 se agregan solos)** | `9511231163` | *usuario final* |
| Activa | `true` / `false` | `true` | *usuario final* |
| Programación: Modo | `event` / `daily` | `daily` | *usuario final* |
| Programación: Hora | `HH:MM` (24h) | `08:00` | *usuario final* |
| Programación: Días | 0-6 (0=Dom, 6=Sáb), CSV | `1,2,3,4,5` | *usuario final* |

> **Teléfono:** sin `+`, sin espacios, sin guiones. Solo 10 dígitos nacionales; la lada `52` y el `1` de México los agrega la extensión automáticamente.
>
> **Servidor / API Key / Sesión:** son de solo lectura para el usuario final; los gestiona el relay/backend. El usuario solo ve su teléfono y las preferencias de notificación.

## Vinculación por código (OTP)
1. En la UI de opciones: botón **Vincular WhatsApp** → la extensión genera `enroll_id` y lo envía al relay.
2. El relay responde con un **código de 6 dígitos** que se envía por WhatsApp al teléfono configurado (usa WAHA `sendText` con plantilla "Eminus Plus").
3. El usuario introduce el código en la UI → la extensión hace `verify` con `enroll_id` + código.
4. Si verifica OK: el relay emite un **token firmado (HMAC-SHA256) válido 30 días** (claims: `ext_id`, `phone`, `exp`). La extensión lo guarda en `ep_token` y marca vinculado.
5. **Si el token caduca o se revoca:** la UI muestra "Sesión expirada" y habilita **Re-vincular** (borra `ep_token`, repite desde paso 1). No hay renovación silenciosa; siempre requiere OTP fresco.

## Programar envíos
Dos modos, mutuamente excluyentes (el usuario elige uno en la UI):

| Modo | Cuándo se envía | Qué incluye |
|------|-----------------|-------------|
| **Instantáneo (event)** | En el momento del evento (`onNew` / `onDue`) | Solo la notificación del evento disparador |
| **Resumen diario (daily)** | A la **Hora** configurada, solo en los **Días** seleccionados | • Pendientes por vencer en < 24 h<br>• Nuevos creados desde el último resumen enviado |

- En modo `daily`, si no hay contenido para el resumen, **no se envía nada** (silencio intencional).
- El "último resumen enviado" se persiste en `ep_last_digest_v1` (timestamp ISO). Al cambiar de `daily` a `event`, se limpia ese estado.

## Prueba
1. En la UI de opciones: botón **Probar WhatsApp** (envía mensaje de prueba con plantilla "Eminus Plus").
2. Script local (valida relay + túnel + WAHA end-to-end):
   ```bash
   node tools/relay-check.mjs --phone 9511231163 --text hola
   ```
3. **Formato nuevo del mensaje (plantilla "Eminus Plus"):**

    **Evento (instantáneo):**
    ```
    📚 *Eminus Plus*

    *Tarea: Introducción a la Programación*
    📘 Programación I
    ⏰ Vence: mañana

    _Mensaje automático de Eminus Plus_
    ```

    **Digest (resumen diario):**
    ```
    📚 *Eminus Plus* — *3 pendientes*

    *1. Tarea: Introducción a la Programación*
    📘 Programación I
    ⏰ Vence: mañana

    *2. Ensayo de Ética*
    📘 Ética
    ⏰ Vence: vie 5 dic, 23:59

    _Mensaje automático de Eminus Plus_
    ```

    - Cabecera con `📚 *Eminus Plus*` (digest añade ` — *N pendientes*`)
    - Título en negrita con `*` (evento: una línea; digest: numerado `*1. ...*`)
    - 📘 curso y ⏰ vence sin etiquetas en negrita
    - Footer exacto: `_Mensaje automático de Eminus Plus_`
4. **Vista previa sin enviar:**
   ```bash
   node tools/template-preview.mjs
   ```

## Troubleshooting

| Síntoma | Causa probable | Solución |
|---------|----------------|----------|
| Error 401 / "relink" | Token firmado (HMAC-SHA256) válido 30 días expirado o revocado | Botón **Re-vincular** en la UI → nuevo OTP por WhatsApp → verify → token fresco 30 días |
| "Enroll no envía código" | WAHA no responde / túnel caído / sesión no `WORKING` | 1) Verificar `node tools/relay-check.mjs --health`<br>2) En WAHA: `GET /api/sessions` → estado `WORKING`<br>3) Cloudflare Tunnel: logs en dashboard → `cloudflared` corriendo |
| Error de red / timeout | Tailscale desconectado | Verificar `tailscale status` y conectividad a `100.101.135.90:3000` |
| Error 4xx de WAHA | Sesión no está en `WORKING` | En WAHA: `GET /api/sessions` → re-emparejar si es `FAILED` |
| `host_permission` denegado | Manifest no cubre la IP de Tailscale | El manifest actual **ya incluye** `http://100.101.135.90:3000/*` |
| Silencio total | Config no guardada | Revisar `ep_cfg` en DevTools → Application → Storage → Local Storage |
| Mensaje no llega (WAHA 201) | Número mal formado / JID inválido | Ver `Por qué a veces no llega el mensaje`; diagnosticar con `node tools/waha-diagnose.mjs --phone <10 dígitos>` |

## Por qué a veces no llega el mensaje

- **WAHA devuelve 201 cuando ACEPTA el envío, no cuando entrega.** Un 201 solo confirma que la petición entró a la cola de WAHA.
- **Si el número estaba mal formado (p. ej. sin el `1` de México) el mensaje se pierde en silencio.** WAHA no devuelve error; el mensaje nunca llega al destinatario.
- **Ahora la extensión resuelve el JID canónico con `check-exists` antes de enviar.** Esto valida que el número existe en WhatsApp y construye el JID correcto (`521XXXXXXXXXX@c.us`) previo al `sendText`.
- **Diagnóstico:** usar `node tools/waha-diagnose.mjs --phone <10 dígitos>` cuando exista; si no existe aún, citar `check-exists` vía el script E2E de la extensión.

## Estado persistente
- `ep_cfg`: configuración del usuario (teléfono, activa, programación).
- `ep_token`: token firmado (HMAC-SHA256) válido 30 días de vinculación, **solo lectura**; se renueva vía re-vinculación.
- `ep_last_digest_v1`: timestamp ISO del último resumen diario enviado (solo modo `daily`).
- `ep_waha_last_v1`: última respuesta cruda de WAHA (localStorage). Útil para depurar envíos fallidos.

## Arquitectura técnica (referencia interna)
- **Service worker** (`dist/background.js`): ejecuta peticiones al relay (`POST /api/notify`) con header `Authorization: Bearer <ep_token>`; maneja colas, reintentos y programación.
- **UI de opciones**: solo persiste `ep_cfg` y dispara `enroll`/`verify`/`relink` contra el relay.
- **Relay** (worker/Vercel): valida `ext_id` + token + rate-limit; resuelve JID vía WAHA `check-exists`; envía a WAHA `sendText` con plantilla fija "Eminus Plus"; emite/rotá tokens firmados (HMAC-SHA256) válidos 30 días.
- Sin lógica de negocio en la UI; el SW + relay son los únicos que hablan con WAHA.

## Revisión desde el servidor (funciona con la PC apagada)

### Cómo funciona
Una **VM programada** (cron hourly 07:00–23:00, zona horaria México/General) ejecuta el *scheduler* que:
1. Lee las cuentas registradas (token firmado HMAC-SHA256 válido 30 días + teléfono + ext_id).
2. Para cada cuenta: pide al relay (Vercel) la lista de pendientes/por vencer → el relay escribe trabajos en **Upstash Queue**.
3. Un *worker* consumidor en la VM lee la cola y envía los mensajes a **WAHA** (NOWEB) usando la plantilla fija "Eminus Plus".
4. El resultado (éxito/fallo) se registra en logs de la VM; no hay notificación al usuario salvo error crítico.

> **Clave:** la PC del usuario puede estar apagada. El flujo completo corre en la nube (VM → Vercel → Upstash → WAHA).

### Qué hace el usuario
| Acción | Cuándo / Frecuencia | Detalle |
|--------|---------------------|---------|
| **Registrar cuenta** | Una vez al crear la cuenta | En la UI de opciones: botón **Registrar cuenta** → envía `ext_id` + teléfono + token actual al relay; el relay valida y almacena la cuenta para el scheduler. |
| **Mantener sesión abierta** | Ocasional (≈ cada 2–3 semanas) | Abrir la extensión/página de Eminus con la sesión iniciada refresca silenciosamente el token firmado (HMAC-SHA256) antes de que caduque a los 30 días. Si el token expira, el scheduler deja de procesar esa cuenta hasta que se refresca. |

### Troubleshooting (scheduler)

| Síntoma | Causa probable | Solución |
|---------|----------------|----------|
| **Error 403 desde la VM** | Secretos de la VM (`WAHA_API_KEY`, `RELAY_HMAC_SECRET`, `UPSTASH_*`) no coinciden con los del relay/WAHA | Verificar que los secretos en la VM (`.env` o gestor de secretos) sean **idénticos** a los desplegados en Vercel/WAHA. Re-desplegar VM si hubo rotación. |
| **Error 503 / "queue unavailable"** | Upstash Queue no configurado o credenciales inválidas en la VM | 1) Confirmar `UPSTASH_URL` y `UPSTASH_TOKEN` en `.env` de la VM<br>2) `curl $UPSTASH_URL/health` → 200 OK<br>3) Re-desplegar worker consumidor tras corregir credenciales. |
| **Token expirado (cuenta no procesada)** | Token HMAC-SHA256 de 30 días caducó sin refresco | Usuario: abrir Eminus con sesión iniciada → token se refresca automáticamente → la siguiente pasada del scheduler (hourly) retoma la cuenta. Si urge: botón **Re-vincular** en UI → nuevo OTP → token fresco. |

### Referencia
- `docs/vm-scheduler.md` — especificación técnica del scheduler (cron, worker consumidor, colas Upstash, rotación de secretos, logs y alertas).

## Referencias
- `docs/deploy-runbook.md` — despliegue de relay, túnel, WAHA, secretos.
- `tools/relay-check.mjs` — health-check end-to-end (relay → túnel → WAHA) y envío de prueba.
- `docs/vm-scheduler.md` — especificación técnica del scheduler VM (cron, worker, Upstash, secretos).