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