#!/usr/bin/env bash
# vm-tunnel.sh — instala cloudflared como servicio systemd permanente
# Ejecutar en la VM: curl -sO <raw-url> && sudo bash vm-tunnel.sh
# Idempotente: re-ejecutar no rompe; la URL se renueva en cada arranque del túnel.

set -euo pipefail

SERVICE_NAME="ep-tunnel.service"
SERVICE_PATH="/etc/systemd/system/${SERVICE_NAME}"
URL_FILE="/etc/ep-tunnel-url"
CAPTURE_PATH="/usr/local/bin/ep-tunnel-capture"
HELPER_PATH="/usr/local/bin/ep-tunnel-url"
MAX_WAIT=30

log() { echo "[vm-tunnel] $*"; }

# ---------------------------------------------------------------------------
# 1) Instalar cloudflared si falta
# ---------------------------------------------------------------------------
if ! command -v cloudflared >/dev/null 2>&1; then
    log "Instalando cloudflared..."
    install -d -m 0755 /usr/share/keyrings
    curl -fsSL "https://pkg.cloudflare.com/cloudflared/pubkey.gpg" \
        | gpg --dearmor -o /usr/share/keyrings/cloudflared.gpg
    echo "deb [signed-by=/usr/share/keyrings/cloudflared.gpg] https://pkg.cloudflare.com/cloudflared $(lsb_release -cs) main" \
        > /etc/apt/sources.list.d/cloudflared.list
    apt-get update -qq
    apt-get install -y -qq cloudflared
    log "cloudflared instalado: $(cloudflared --version)"
else
    log "cloudflared ya instalado: $(cloudflared --version)"
fi

# ---------------------------------------------------------------------------
# 2) Script de captura de URL (se ejecuta como ExecStartPost del servicio).
#    Auto-contenido: lee el journal de systemd y escribe /etc/ep-tunnel-url.
# ---------------------------------------------------------------------------
log "Instalando ${CAPTURE_PATH}..."
cat > "${CAPTURE_PATH}" <<'CAPTURE_EOF'
#!/usr/bin/env bash
# ep-tunnel-capture — espera la URL del túnel y la guarda en /etc/ep-tunnel-url
set -uo pipefail
SVC="ep-tunnel.service"
OUT="/etc/ep-tunnel-url"
TRIES=30
for i in $(seq 1 "$TRIES"); do
    URL=""
    URL="$(journalctl -u "$SVC" --since "40 seconds ago" -o cat 2>/dev/null | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n 1 || true)"
    if [ -n "$URL" ]; then
        printf '%s\n' "$URL" > "$OUT"
        logger -t ep-tunnel "URL capturada: $URL"
        echo "Tubo activo. URL: $URL"
        exit 0
    fi
    sleep 1
done
logger -t ep-tunnel "ADVERTENCIA: no se pudo capturar la URL tras ${TRIES}s"
exit 1
CAPTURE_EOF
chmod +x "${CAPTURE_PATH}"

# ---------------------------------------------------------------------------
# 3) Servicio systemd — unit mínimo y SIN valores multilínea (la lógica está
#    en el script de captura, evitando problemas de quoting de systemd).
# ---------------------------------------------------------------------------
log "Configurando servicio ${SERVICE_NAME}..."
cat > "${SERVICE_PATH}" <<'UNIT_EOF'
[Unit]
Description=ep-tunnel - Cloudflare Tunnel permanente para eminusplus
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/cloudflared tunnel --no-autoupdate --url http://localhost:3000 --metrics 127.0.0.1:20241
Restart=always
RestartSec=5
ExecStartPost=/usr/local/bin/ep-tunnel-capture

[Install]
WantedBy=multi-user.target
UNIT_EOF

# ---------------------------------------------------------------------------
# 4) Helper de lectura
# ---------------------------------------------------------------------------
log "Instalando helper ${HELPER_PATH}..."
cat > "${HELPER_PATH}" <<'HELPER_EOF'
#!/usr/bin/env bash
# ep-tunnel-url — imprime la URL actual del túnel. Uso: ep-tunnel-url
set -euo pipefail
URL_FILE="/etc/ep-tunnel-url"

if [ -f "$URL_FILE" ]; then
    cat "$URL_FILE"
    exit 0
fi

/usr/local/bin/ep-tunnel-capture || true
cat "$URL_FILE" 2>/dev/null || true
HELPER_EOF
chmod +x "${HELPER_PATH}"

# ---------------------------------------------------------------------------
# 5) Activar servicio
# ---------------------------------------------------------------------------
log "Recargando systemd y activando el servicio..."
systemctl daemon-reload
systemctl restart "${SERVICE_NAME}" 2>/dev/null || systemctl enable --now "${SERVICE_NAME}"

# ---------------------------------------------------------------------------
# 6) Esperar la URL
# ---------------------------------------------------------------------------
log "Esperando la URL del túnel (hasta ${MAX_WAIT}s)..."
URL=""
for i in $(seq 1 "${MAX_WAIT}"); do
    if [ -f "${URL_FILE}" ]; then
        URL="$(cat "${URL_FILE}" || true)"
        if [ -n "${URL}" ]; then break; fi
    fi
    URL="$(journalctl -u "${SERVICE_NAME}" --since "40 seconds ago" -o cat 2>/dev/null | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -n 1 || true)"
    if [ -n "${URL}" ]; then break; fi
    sleep 1
done

if [ -n "${URL}" ]; then
    echo "Tubo activo. URL: ${URL}"
    echo "Guardada en ${URL_FILE}. La VM la reporta sola al relay cada hora (vm-cycle)."
    echo "Comando rápido: ep-tunnel-url"
else
    echo "ADVERTENCIA: no se pudo obtener la URL tras ${MAX_WAIT}s."
    echo "Revisá: systemctl status ${SERVICE_NAME} y journalctl -u ${SERVICE_NAME} -f"
    exit 1
fi