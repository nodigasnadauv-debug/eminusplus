# H01 — Recordatorios puros: Resumen de implementación

## Cambios realizados

### 1. worker.js (cerebro / API)
- **Nueva ruta** `POST /api/wa/reminder` (bajo candado EXT_ID): crea recordatorio puro `{phone, token, time:'HH:MM', days:'1,2,3,4,5', text, titulo?, curso?}` → guarda en Upstash `wa:rem:<phone>:<id>` (id = hash corto phone+time+text) y agrega id al set `wa:rem:<phone>`.
- **Nueva ruta** `POST /api/wa/reminder-del` `{phone, token, id}` → elimina clave y quita del set.
- **Nueva ruta** `GET /api/wa/reminders` (X-EP-Token deriva phone) → lista recordatorios del usuario.
- **Ciclo** `/api/wa/cycle`: además de revisar cuentas Eminus, recorre `wa:rem:<phone>` y si la hora local México (America/Mexico_City) coincide con `time` exacto (HH:MM) y hoy está en `days` → encola mensaje con plantilla fija `{kind:'due', items:[{titulo, curso, vence:'recordatorio'}]}`; marca `wa:remfired:<phone>:<id>:<YYYYMMDD>` para no repetir en el día. **Los recordatorios NO tocan wa:seen ni el token de Eminus.**

### 2. dist/background.js (extensión)
- `epnReminderCreate({time, days, text, titulo, curso})` → POST /api/wa/reminder con X-EP-Token (el token del usuario identifica el phone; NO se necesita eminusToken).
- `epnReminderDelete(id)` → POST /api/wa/reminder-del.
- `epnReminderList()` → GET /api/wa/reminders con X-EP-Token.
- Handlers de mensajes: `epWaReminderCreate`, `epWaReminderDelete`, `epWaReminderList`.

### 3. dist/main.js (UI)
- En paso `'activo'` (sección "Recordatorios"): inputs para hora (HH:MM), días (texto "1,2,3,4,5"), texto del recordatorio, botón "Crear recordatorio".
- Lista de recordatorios guardados (desde `cfg.waha.reminders` local) con botón "Eliminar" al lado.
- Persistencia local en `cfg.waha.reminders` para pintar la lista sin consultar siempre al servidor.
- Delegación de eventos existente para `.ep-reminder-create` y `.ep-reminder-del`.

### 4. Tools/Verificación
- `tools/check-relay.mjs`: +7 checks nuevos (rutas reminder, reminder-del, reminders; funciones bg epnReminderCreate/Delete/List + handlers; UI main.js).
- `tools/check-scheduler.mjs`: sin cambios, sigue OK.

## Verificación

```
node --check worker.js           ✅ (sin errores)
node --check dist/background.js  ✅ (sin errores)
node --check dist/main.js        ✅ (sin errores)
node tools/check-relay.mjs       ✅ 43/43 PASS, 0 FAIL, 0 GAPS
node tools/check-scheduler.mjs   ✅ 7/7 OK, EXIT 0
```

## Prueba real (pendiente entorno con secrets)

```bash
# 1. Crear recordatorio para AHORA (hora México) vía curl
curl -X POST https://eminusplus.vercel.app/api/wa/reminder \
  -H "Origin: chrome-extension://nihoflbdkeoanlblkbfpneoecllcpocf" \
  -H "Content-Type: application/json" \
  -d '{"phone":"5215512345678","token":"<X-EP-Token>","time":"14:30","days":"0,1,2,3,4,5,6","text":"Test recordatorio ahora"}'

# 2. Correr ciclo de la VM (requiere VM_CYCLE_SECRET, WAHA_URL, WAHA_API_KEY)
node tools/vm-cycle.mjs
# Debe salir 1 mensaje en queue y llegar WhatsApp con plantilla fija
```

## Gaps conocidos
- La prueba real de ciclo requiere secrets de entorno (VM_CYCLE_SECRET, WAHA_API_KEY, Upstash, WAHA) que no están en este entorno de desarrollo.
- El ciclo horario corre en punto (cada hora exacta); el recordatorio sale en el minuto exacto configurado — documentado en el código.
- La UI usa input `type="time"` para hora y texto libre para días (formato "1,2,3,4,5"); podría añadirse selector visual de checkboxes Dom..Sáb como mejora futura.