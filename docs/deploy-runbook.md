# Runbook de despliegue del túnel y secretos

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

## 9. Operación — Cambio de URL del quick tunnel

Cuando la URL del quick tunnel cambia (reinicio de VM, caída del túnel, reconexión):

1. En la VM, reconectar el túnel:
   ```bash
   cloudflared tunnel --url http://localhost:3000
   ```
2. Copiar la nueva URL `https://xxxxxxxx.trycloudflare.com` que imprime la salida.
3. En Vercel, actualizar la variable de entorno `WAHA_URL` con la nueva URL (Project Settings → Environment Variables → Production + Preview).
4. Redesplegar en Vercel (UI → Redeploy o CLI `vercel --prod`).
5. Verificar el relay:
   ```bash
   node tools/relay-check.mjs status
   ```

> **Nota:** Para evitar rotaciones de URL, se recomienda usar un túnel nombrado con dominio propio en Cloudflare o ejecutar `cloudflared` como servicio systemd (ver sección **Persistencia del túnel — systemd**).