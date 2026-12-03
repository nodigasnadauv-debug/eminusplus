# Runbook de despliegue del túnel y secretos

## Arquitectura actual (VM fetchea, cerebro evalúa)

### Flujo de datos
```
VM (cron 07-23, hora en punto, America/Mexico_City)
    │
    ├─► fetch Eminus (curl -k  /  NODE_TLS_REJECT_UNAUTHORIZED=0)
    │       └─► courses + activities  (EMINUS_TOKEN en header)
    │
    ├─► POST /api/wa/data  (VM_CYCLE_SECRET en header)
    │       └─► Firestore  waRaw/<phone>  (documento por usuario)
    │
    └─► /api/wa/cycle  (cerebro)
            └─► lee waRaw, evalúa, arma cola
            └─► POST localhost:3000/api/send  (WAHA)
                    └─► WhatsApp
```

### Por qué este diseño
- **Eminus (eminus.uv.mx) usa certificado self-signed**.
- **Vercel Edge rechaza el fetch** con "internal error" (no permite `NODE_TLS_REJECT_UNAUTHORIZED=0`).
- **La VM (GCP) sí puede** con `curl -k` o `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- Separación de responsabilidades: la VM solo recolecta y reporta; el cerebro solo evalúa desde `waRaw` y envía la cola.

### Qué requiere el crontab (VM)
| Variable                  | Origen / Notas                              | Obligatoria |
|---------------------------|---------------------------------------------|-------------|
| `EMINUS_TOKEN`            | Token de acceso a la API de Eminus          | **Sí** (sin token solo funcionan recordatorios puros) |
| `VM_CYCLE_SECRET`         | Shared secret para autenticar `POST /api/wa/data` | Sí |
| `WAHA_API_KEY`            | API key de WAHA (para health checks internos) | Sí |
| `RELAY_URL`               | URL del relay (Worker/Vercel) para reportar | Sí |

Cron (cada hora en punto, 07-23, zona `America/Mexico_City`):
```cron
0 7-23 * * * /usr/local/bin/vm-cycle.sh >> /var/log/vm-cycle.log 2>&1
```

### Renovación del token Eminus
- El token expira / se renueva al **tocar un chip en la extensión del navegador** del usuario.
- Eso refresca el token en la cuenta Firestore (`waAccts/<phone>.eminusToken`).
- El crontab debe leer el token actualizado desde **`/etc/ep-eminus-token`** (archivo que la VM sincroniza/puebla) o actualizarse manualmente.
- Sin `EMINUS_TOKEN` vigente, el ciclo de la VM solo procesa recordatorios internos; **no trae cursos/actividades nuevos**.

---

## 1. Objetivo
WAHA vive en una VM sin IP pública; el relay (Worker de Cloudflare / Vercel) necesita alcanzarlo por HTTPS. Se usa **Cloudflare Tunnel (cloudflared) quick tunnel**, gratis y sin cuenta.

---

## 2. VM — Levantar el túnel rápido

### Instalar cloudflared (Debian/Ubuntu)
```bash
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared bookworm main" | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt update && sudo apt install -y cloudflared
```

### Ejecutar quick tunnel
```bash
cloudflared tunnel --url http://localhost:3000
```

La salida imprime una URL efímera:
```
https://xxxxxxxx.trycloudflare.com
```

> **Nota:** Esa URL cambia si se reinicia el túnel. Para URL fija, usar túnel nombrado con dominio propio en Cloudflare (opcional, no cubierto aquí).

---

## 3. Secretos — Qué guardar y dónde

| Secreto               | Origen / Generación                              | Dónde se usa |
|-----------------------|--------------------------------------------------|--------------|
| `WAHA_URL`            | La URL del túnel (`https://xxxx.trycloudflare.com`) | Worker / Vercel |
| `WAHA_API_KEY`        | La API key de WAHA (solo el servidor la conoce)  | Worker / Vercel |
| `WAHA_RELAY_SECRET`   | `openssl rand -hex 32` (32 bytes hex)            | Worker / Vercel |

---

## 4. Cloudflare Worker — Poner secretos y redesplegar

```bash
wrangler secret put WAHA_URL
# pega la URL del túnel (ej. https://abc123.trycloudflare.com)

wrangler secret put WAHA_API_KEY
# pega la API key de WAHA

wrangler secret put WAHA_RELAY_SECRET
# pega el hex de 32 bytes generado con openssl

# Redesplegar
wrangler deploy
```

---

## 5. Vercel — Poner secretos y redesplegar

En **Project Settings → Environment Variables** (Production + Preview):

| Nombre               | Valor                                   |
|----------------------|-----------------------------------------|
| `WAHA_URL`           | `https://xxxx.trycloudflare.com` (ejemplo) |
| `WAHA_API_KEY`       | `<tu WAHA_API_KEY>`                     |
| `WAHA_RELAY_SECRET`  | `<hex 32 bytes de openssl rand -hex 32>` |

Luego **Redeploy** desde la UI o CLI (`vercel --prod`).

> `api/ep.js` ya inyecta estas variables al entorno del handler.

---

## 6. Prueba de humo

```bash
# 1. Estado del relay
node tools/relay-check.mjs status

# 2. Flujo completo: enroll → verify → send
node tools/relay-check.mjs enroll
node tools/relay-check.mjs verify
node tools/relay-check.mjs send
```

Verificar que no hay errores y que los códigos de estado son 2xx.

---

## 7. Persistencia del túnel — systemd (recomendado)

### Método recomendado: script `vm-tunnel.sh` (auto-sanación + reporte automático)

```bash
curl -sO https://raw.githubusercontent.com/nodigasnadauv-debug/eminusplus/main/tools/vm-tunnel.sh
sudo bash vm-tunnel.sh
```

El script:
- Instala y configura el servicio systemd **`ep-tunnel`** (reinicia solo si se cae).
- Escribe la URL actual del túnel en **`/etc/ep-tunnel-url`**.
- **Ya no hace falta actualizar `WAHA_URL` a mano**: la VM reporta la URL al cerebro cada hora (`vm-cycle` → `POST /api/wa/tunnel-url`) y Vercel la usa si no tiene `WAHA_URL` configurado.

> **Nota:** El método systemd manual (abajo) sigue funcionando, pero requiere actualizar `WAHA_URL` manualmente al cambiar la URL del quick tunnel.

---

### Método manual (alternativo): systemd directo

Crear `/etc/systemd/system/cloudflared-waha.service`:

```ini
[Unit]
Description=Cloudflare Tunnel for WAHA
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
ExecStart=/usr/bin/cloudflared tunnel --url http://localhost:3000
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

Habilitar y arrancar:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cloudflared-waha
sudo journalctl -u cloudflared-waha -f   # ver la URL impresa
```

---

## 8. Seguridad

- **Filtración de la URL del túnel:** sin `WAHA_API_KEY` no sirve de nada; el relay rechaza peticiones sin firma válida.
- **Rotación de secretos:**
  - `WAHA_API_KEY`: regenerar en WAHA y actualizar en Worker/Vercel.
  - `WAHA_RELAY_SECRET`: nuevo `openssl rand -hex 32` y actualizar en ambos lados.
  - `WAHA_URL`: si se usa quick tunnel, cambia al reiniciar; con túnel nombrado es fija.
- **Principio de menor privilegio:** el túnel solo expone el puerto 3000 de WAHA; no hay SSH ni puertos extra abiertos en la VM.

---

## 9. Operación — Cambio de URL del quick tunnel (ahora automático)

Con el script `vm-tunnel.sh` (sección 7), **el cambio de URL es automático**:

- El servicio `ep-tunnel` se auto-repara (reinicia solo si se cae).
- La VM reporta la nueva URL al cerebro cada hora vía `vm-cycle` → `POST /api/wa/tunnel-url`.
- Vercel la consume automáticamente si no tiene `WAHA_URL` fijado en sus variables de entorno.

**Verificación:**
```bash
# Opción 1: desde local
node tools/relay-check.mjs status

# Opción 2: en la VM (ver URL actual y logs)
cat /etc/ep-tunnel-url
sudo journalctl -u ep-tunnel -f
```

> **Nota:** Si usas el método systemd manual (sin el script), el procedimiento manual anterior sigue aplicando.

---

## 10. Firebase — Configuración y migración desde Upstash

### 10.1 Crear / usar proyecto en Firebase Console

1. Ir a [console.firebase.google.com](https://console.firebase.google.com) → crear proyecto nuevo o seleccionar uno existente.
2. **Configuración del proyecto** → **Cuentas de servicio** → **Generar nueva clave privada** → descarga un archivo JSON.
3. En Vercel → **Environment Variables** → agregar `FIREBASE_SERVICE_ACCOUNT` con **el contenido completo del JSON en una sola línea**. Marcar **Production**.
4. Activar **Firestore** en el proyecto (modo producción, región `us-central1` o la más cercana).

### 10.2 Migración desde Upstash (si aplica)

Si venís de Upstash:

```bash
# Dry-run (sin cambios, solo reporte)
node tools/migrate-to-firestore.mjs --dry-run

# Aplicar migración (requiere variables de Upstash en el entorno)
node tools/migrate-to-firestore.mjs --apply
```

### 10.3 Redeploy

Tras configurar `FIREBASE_SERVICE_ACCOUNT` y/o migrar datos:

```bash
vercel --prod
```

---