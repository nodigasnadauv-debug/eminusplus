# Runbook del programador en la VM

## 1. Arquitectura en una línea

La VM despierta cada hora (7am–11pm horario de México) → llama `POST /api/wa/cycle` en Vercel → Vercel revisa las cuentas en Firestore, detecta nuevas/recordatorios → devuelve cola → la VM manda por WAHA local. La PC puede estar apagada. **Nota: los datos viven en Firestore (Firebase), no en la VM: si la VM se reinicia, nada se pierde**.

## 2. Variables de entorno

### En la VM (systemd `Environment=`)

| Variable | Descripción |
|----------|-------------|
| `VM_CYCLE_SECRET` | Secreto único por VM (generar con `openssl rand -hex 32`) |
| `WAHA_API_KEY` | API key de la instancia WAHA local |
| `RELAY_URL` | URL del relay en Vercel (default: `https://eminusplus.vercel.app`) |
| `EMINUS_TOKEN` | Token de sesión de Eminus (accessToken). Se obtiene del localStorage del navegador en `eminus.uv.mx` (clave `accessToken`) o con `curl -sk https://eminus.uv.mx/...`. La VM lo usa para descargar cursos/actividades (la VM **sí** valida el certificado self-signed); el cerebro en Vercel **no** puede por el mismo certificado. |

### En Vercel (Project Settings → Environment Variables)

| Variable | Descripción |
|----------|-------------|
| `WM_VM_SECRET` | **EL MISMO valor** que `VM_CYCLE_SECRET` |
| `FIREBASE_SERVICE_ACCOUNT` | JSON completo de la service account Firebase (project_id, client_email, private_key) en una línea, marcado Production |

> **Configurar Firestore**: Firebase Console → Project Settings → Service Accounts → Generate new private key → copiar el JSON completo a `FIREBASE_SERVICE_ACCOUNT` (una línea, Production). Los datos viven en Firestore (Firebase), no en la VM: si la VM se reinicia, nada se pierde.

## 3. Crontab con TZ México

La VM corre en UTC. Para ejecutar a horas locales de México (America/Mexico_City) se usa `CRON_TZ`:

```bash
CRON_TZ=America/Mexico_City
VM_CYCLE_SECRET=<secreto>
WAHA_API_KEY=<api-key>
RELAY_URL=https://eminusplus.vercel.app
EMINUS_TOKEN=<token de Eminus del usuario>
0 7-23 * * * cd /ruta/repo && /usr/bin/node tools/vm-cycle.mjs >> /var/log/ep-cycle.log 2>&1
*/5 7-23 * * * /usr/bin/node tools/eminus-auto-renew.mjs --file /etc/ep-eminus-token --if-needed >> /var/log/ep-cycle.log 2>&1  # renueva 5 min antes de que venzan las 2 h
```

**Por qué hace falta**: `cron` usa la zona horaria del sistema (UTC en la VM). `CRON_TZ` le dice a cron que interprete `7-23` en la zona indicada. Alternativa: ejecutar `node` con `TZ=America/Mexico_City node tools/vm-cycle.mjs` dentro del comando.

### Rediseño del ciclo (VM → Cerebro)

El ciclo ahora **descarga cursos/actividades desde Eminus dentro de la VM** y se las manda al cerebro (Vercel) en la respuesta de `/api/wa/cycle`.

- **Por qué en la VM**: la VM **sí** puede validar el certificado self-signed de `eminus.uv.mx` (tiene la CA local / `curl -sk` funciona). El cerebro en Vercel **no** puede por el mismo certificado (no hay forma de inyectar CA en el runtime de Vercel).
- **Flujo**: VM despierta → usa `EMINUS_TOKEN` para llamar a la API de Eminus → obtiene cursos/actividades → hace `POST /api/wa/cycle` con ese payload → Vercel procesa y devuelve cola de WA → VM envía por WAHA local.

### Renovación del token

El `EMINUS_TOKEN` expira con la sesión de Eminus (~días/semanas). Para renovarlo:

1. **Método manual**: tocar cualquier chip en la extensión de Chrome → la extensión refresca el token en la cuenta → copiar el nuevo `accessToken` del localStorage → actualizar el crontab (o `/etc/ep-eminus-token`).
2. **Método con archivo (recomendado)**: guardar el token en `/etc/ep-eminus-token` (solo root, `chmod 600`) y en el crontab leerlo así:
   ```bash
   EMINUS_TOKEN=$(cat /etc/ep-eminus-token)
   ```
   Así basta actualizar el archivo sin editar el crontab.

## 4. Alternativa systemd timer

### Renovación automática del token (sesión Eminus ~2 h)

- `tools/eminus-auto-renew.mjs` renueva el JWT contra `https://eminus.uv.mx/eminusapi/api/auth`
  (login con usuario+contraseña; contraseña cifrada con PBKDF2-SHA1 100 + AES-CBC, patrón stn.os).
- `--if-needed` renueva **sólo si al token le quedan menos de 300 s (5 min antes de vencer)**.
- Scheduling: cron `*/5 7-23 * * *` + `0 7-23 * * *`. Sesión fresca cada 2 h; sesión activa 07:00–23:00.
- Credenciales Eminus (`eminususer` + `eminuspass`): **Firestore `eminusplus` `waConfig/eminusCreds`**,
  servidas por `GET /api/wa/eminus-creds` del cerebro con `X-VM-Key`. No se usa ningún Firebase externo.
- Fallback: `EMINUS_USERNAME` + `EMINUS_PASSWORD` en env; si la renovación falla, se conserva el token
  existente y sigue el flujo por chip de la extensión (re-pushea `waAccts.eminusToken`).

### `/etc/systemd/system/ep-cycle.service`

```ini
[Unit]
Description=EminusPlus VM cycle
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
WorkingDirectory=/ruta/repo
Environment=VM_CYCLE_SECRET=xxx
Environment=WAHA_API_KEY=yyy
Environment=RELAY_URL=https://eminusplus.vercel.app
ExecStart=/usr/bin/node tools/vm-cycle.mjs
StandardOutput=append:/var/log/ep-cycle.log
StandardError=append:/var/log/ep-cycle.log
```

### `/etc/systemd/system/ep-cycle.timer`

```ini
[Unit]
Description=Run ep-cycle hourly 7am-11pm Mexico time

[Timer]
OnCalendar=*-*-* 07..23:00:00
Timezone=America/Mexico_City
Persistent=true
RandomizedDelaySec=30

[Install]
WantedBy=timers.target
```

Activar:
```bash
systemctl daemon-reload
systemctl enable --now ep-cycle.timer
systemctl status ep-cycle.timer
```

## 5. Logs y health

### Ver logs
```bash
tail -f /var/log/ep-cycle.log
journalctl -u ep-cycle.service -f
```

### Health check desde la VM
```bash
curl -H "X-VM-Key: $VM_CYCLE_SECRET" https://eminusplus.vercel.app/api/wa/state
```
Respuesta esperada: `{ "ok": true, "accounts": N, "lastCycle": { "ts": "...", "sent": ..., "failed": ... } | null }`

> **Nota**: El ciclo horario también reporta la URL del tubo Cloudflare (`/api/wa/tunnel-url`), así el cerebro siempre tiene la URL vigente aunque el túnel se reinicie. Si cambiás la URL a mano, no hace falta tocar Vercel: al próximo ciclo se actualiza sola.

## 6. Troubleshooting

| Síntoma | Causa probable | Acción |
|---------|----------------|--------|
| `403 Forbidden` en `/api/wa/cycle` | `WM_VM_SECRET` ≠ `VM_CYCLE_SECRET` | Igualar ambos valores y redeploy |
| `503 Service Unavailable` | Falta configurar Firestore (Service Account) | Agregar `FIREBASE_SERVICE_ACCOUNT` (JSON completo) en Vercel |
| Token Eminus expirado / sin mensajes | La extensión no ha re-registrado la sesión | Abrir WhatsApp Web en la PC; la extensión re-registra al cargar |
| Ejecuta a hora distinta a 7am–11pm México | Zona horaria mal configurada | Verificar `CRON_TZ` en crontab o `Timezone=` en systemd timer; `timedatectl` en la VM |
| `ECONNREFUSED` a WAHA | WAHA no está arriba en la VM | `systemctl status waha` / `docker ps` |
| Log vacío / sin output | `node` no en `/usr/bin/node` | `which node` y ajustar ruta en crontab/service |

---

**Verificación rápida completa**:
```bash
# 1. Secretos coinciden
grep VM_CYCLE_SECRET /etc/systemd/system/ep-cycle.service
vercel env ls | grep WM_VM_SECRET

# 2. Firestore configurado
vercel env ls | grep FIREBASE_SERVICE_ACCOUNT

# 3. Timer activo y próxima ejecución
systemctl list-timers ep-cycle.timer

# 4. Health check responde
curl -H "X-VM-Key: $VM_CYCLE_SECRET" https://eminusplus.vercel.app/api/wa/state
```