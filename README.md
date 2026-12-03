# Notificaciones por WhatsApp (WAHA) — arquitectura con relay

## Flujo para el usuario final

1. Abrir ajustes de la extensión → sección Notificaciones WhatsApp.
2. Ingresar **Teléfono** (10 dígitos nacionales, sin lada; la lada 52 se agrega automáticamente).
3. Pulsar **"Enviar código"**: llega un código de 6 dígitos por WhatsApp.
4. Ingresar el código en la extensión → **Vinculado**.

**Modos de aviso** (configurables):
- **Instantáneo**: cada evento dispara su notificación.
- **Resumen diario**: un solo mensaje a la hora y días configurados.

> La **API key ya no vive en la extensión**; reside en el servidor relay (Cloudflare Worker / Vercel). El usuario final solo vincula su WhatsApp con el código.

## Acceso al panel/QR (solo operador)

- Instalar **Tailscale** en la máquina del operador y mantenerlo conectado.
- Abrir `http://<ip-tailscale>:3000` → sesión `eminus` para ver QR, estado y logs.
- **Tailscale NO es necesario para usuarios finales**.

## Despliegue del relay

Ver **runbook**: `docs/deploy-runbook.md` (túnel Tailscale, variables de entorno / secretos, health-check).

---

> **Nota:** el campo Teléfono se usa tal cual (solo dígitos, sin +, 10 dígitos nacionales).