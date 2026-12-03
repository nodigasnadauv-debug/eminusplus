# Nota de exposición/rotación de la clave interna (WAHA)

## Contexto
La build de la extensión incluye el servidor WAHA, la API key y el nombre de sesión como valores internos para que el usuario final solo capture su teléfono.

El campo de teléfono solo acepta 10 dígitos nacionales; la lada 52 y el 1 se agregan internamente; el número se completa contra check-exists para usar siempre el JID canónico.

## Flujo de usuario (4 pasos)
1. **Número** — el usuario ingresa su teléfono (10 dígitos).
2. **Código** — recibe y valida el código de verificación WAHA.
3. **Elegir** — selecciona qué avisos quiere: *Tareas nuevas* y/o *Recordatorios*.
4. **Activar/Desactivar** — activa o desactiva cada tipo de aviso independientemente; ya no existe "Registrar cuenta" como acción suelta, ahora es "Activar avisos" dentro de este paso.

## Riesgo
Quien tenga una copia de la extensión **Y** acceso a tu red Tailscale podría usar esa clave.

## Mitigación real
- La VM no tiene IP pública.
- El puerto 3000 solo es alcanzable por Tailscale.
- No publiques builds en tiendas.

## Rotación (si filtras la build)
1. Genera una API key nueva en WAHA (`WAHA_API_KEY`).
2. Actualiza las 3 constantes:
   - `dist/background.js`: `WAHA_URL_INTERNO`, `WAHA_KEY_INTERNO`, `WAHA_SESSION_INTERNO`
   - `tools/waha-check.mjs`: defaults
3. Recarga la extensión.

## Verificación rápida de quién puede llegar
Desde otra máquina **fuera del tailnet**, `curl` al puerto 3000 debe fallar.

## Datos sensibles que guardamos

| Dato | Qué es | Para qué sirve | Caducidad / Renovación | Quién lo lee |
|------|--------|----------------|------------------------|--------------|
| `eminusToken` (Firestore `waAccts/<phone>`, campo `eminusToken`) | JWT de sesión del usuario en Eminus | Permite al servidor consultar tareas del usuario en Eminus | Expira con la sesión de Eminus; se renueva al tocar el chip en "Avisos activos" de la extensión o por auto-login si se habilita | Solo el cerebro / la VM |
| Token de sesión WhatsApp (`X-EP-Token`, archivo `.relay-token.json`) | Token de autenticación WAHA (30 días) | Mantiene la sesión de WhatsApp Web activa sin re-escanear QR | 30 días; se renueva automáticamente al reconectar | Solo el cerebro / la VM |
| Recordatorios (`waRems`) | Preferencias y horarios de recordatorios del usuario | Programar envíos de recordatorios por WhatsApp | Persistente hasta que el usuario los elimina | Solo el cerebro / la VM |
| Actividades vistas (`waSeen`) | IDs de tareas/actividades ya notificadas | Evitar notificaciones duplicadas | Persistente; se limpia por TTL o manualmente | Solo el cerebro / la VM |

> **Nota de privacidad**: Ningún dato se comparte con terceros. Firestore pertenece al proyecto `eminusplus` (región por defecto). Los mensajes de WhatsApp se envían **solo al número del propio usuario**.

> **Higiene recomendada**: No commitear tokens. El archivo `.eminus-token` está en `.gitignore` para evitar filtraciones accidentales.