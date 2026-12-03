# Runbook del programador en la VM

## 1. Arquitectura en una línea

La VM despierta cada hora (7am–11pm horario de México) → llama `POST /api/wa/cycle` en Vercel → Vercel revisa las cuentas en Upstash, detecta nuevas/recordatorios → devuelve cola → la VM manda por WAHA local. La PC puede estar apagada.

## 2. Variables de entorno

### En la VM (systemd `Environment=`)

| Variable | Descripción |
|----------|-------------|
| `VM_CYCLE_SECRET` | Secreto único por VM (generar con `openssl rand -hex 32`) |
| `WAHA_API_KEY` | API key de la instancia WAHA local |
| `RELAY_URL` | URL del relay en Vercel (default: `https://eminusplus.vercel.app`) |

### En Vercel (Project Settings → Environment Variables)

| Variable | Descripción |
|----------|-------------|
| `WM_VM_SECRET` | **EL MISMO valor** que `VM_CYCLE_SECRET` |
| `UPSTASH_REDIS_REST_URL` | REST URL de la base Redis en Upstash (cuenta gratuita) |
| `UPSTASH_REDIS_REST_TOKEN` | REST TOKEN de la base Redis en Upstash |

> **Crear base en Upstash**: Console → Create database → Redis → Free tier → copiar `UPSTASH_REDIS_REST_URL` y `UPSTASH_REDIS_REST_TOKEN`.

## 3. Crontab con TZ México

La VM corre en UTC. Para ejecutar a horas locales de México (America/Mexico_City) se usa `CRON_TZ`:

```bash
CRON_TZ=America/Mexico_City
0 7-23 * * * cd /ruta/repo && /usr/bin/node tools/vm-cycle.mjs >> /var/log/ep-cycle.log 2>&1
```

**Por qué hace falta**: `cron` usa la zona horaria del sistema (UTC en la VM). `CRON_TZ` le dice a cron que interprete `7-23` en la zona indicada. Alternativa: ejecutar `node` con `TZ=America/Mexico_City node tools/vm-cycle.mjs` dentro del comando.

## 4. Alternativa systemd timer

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
| `503 Service Unavailable` | Falta configurar Upstash (URL/TOKEN) | Agregar `UPSTASH_REDIS_REST_URL` y `UPSTASH_REDIS_REST_TOKEN` en Vercel |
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

# 2. Upstash configurado
vercel env ls | grep UPSTASH

# 3. Timer activo y próxima ejecución
systemctl list-timers ep-cycle.timer

# 4. Health check responde
curl -H "X-VM-Key: $VM_CYCLE_SECRET" https://eminusplus.vercel.app/api/wa/state
```