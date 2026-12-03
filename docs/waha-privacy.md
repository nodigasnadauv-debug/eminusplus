# Nota de exposición/rotación de la clave interna (WAHA)

## Contexto
La build de la extensión incluye el servidor WAHA, la API key y el nombre de sesión como valores internos para que el usuario final solo capture su teléfono.

El campo de teléfono solo acepta 10 dígitos nacionales; la lada 52 y el 1 se agregan internamente; el número se completa contra check-exists para usar siempre el JID canónico.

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