#!/usr/bin/env bash
# vm-tunnel.sh — instala y configura cloudflared como servicio systemd permanente
# Ejecutar en la VM: curl -fsSL <raw-url> | sudo bash
# Idempotente: re-ejecutar no rompe nada, renueva la URL en cada arranque.

set -euo pipefail

CLOUDFLARED_REPO="https://pkg.cloudflare.com/cloudflared"
SERVICE_NAME="ep-tunnel.service"
SERVICE_PATH="/etc/systemd/system/${SERVICE_NAME}"
URL_FILE="/etc/ep-tunnel-url"
HELPER_PATH="/usr/local/bin/ep-tunnel-url"
LOCAL_PORT=3000
METRICS_PORT=20241
MAX_WAIT=30

log() { echo "[vm-tunnel] $*"; }

# 1) Instalar cloudflared si falta
if ! command -v cloudflared >/dev/null 2>&1; then
    log "Instalando cloudflared desde ${CLOUDFLARED_REPO}..."
    curl -fsSL "${CLOUDFLARED_REPO}/pubkey.gpg" | gpg --dearmor -o /usr/share/keyrings/cloudflared.gpg
    echo "deb [signed-by=/usr/share/keyrings/cloudflared.gpg] ${CLOUDFLARED_REPO} $(lsb_release -cs) main" \
        > /etc/apt/sources.list.d/cloudflared.list
    apt-get update -qq
    apt-get install -y -qq cloudflared
else
    log "cloudflared ya instalado: $(cloudflared --version)"
fi

# 2) Crear/actualizar servicio systemd
log "Configurando servicio ${SERVICE_NAME}..."
cat > "${SERVICE_PATH}" <<EOF
[Unit]
Description=ep-tunnel — Cloudflare Tunnel permanente para eminusplus
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/cloudflared tunnel --no-autoupdate --url http://localhost:${LOCAL_PORT} --metrics 127.0.0.1:${METRICS_PORT}
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

# Captura la URL del túnel del journal y la guarda en ${URL_FILE}
ExecStartPost=/bin/bash -c '
    for i in $(seq 1 '${MAX_WAIT}'); do
        URL=$(journalctl -u '${SERVICE_NAME}' --since "30 seconds ago" -o cat 2>/dev/null | grep -oE "https://[a-z0-9-]+\\.trycloudflare\\.com" | tail -1)
        if [[ -n "${URL}" ]]; then
            echo "${URL}" > '${URL_FILE}'
            echo "Tubo activo. URL: ${URL}"
            logger -t ep-tunnel "URL capturada: ${URL}"
            exit 0
        fi
        sleep 1
    done
    logger -t ep-tunnel "ADVERTENCIA: no se pudo capturar la URL tras '${MAX_WAIT}'s"
    exit 1
'

[Install]
WantedBy=multi-user.target
EOF

# 3) Helper ep-tunnel-url
log "Instalando helper ep-tunnel-url en ${HELPER_PATH}..."
cat > "${HELPER_PATH}" <<'HELPER_EOF'
#!/usr/bin/env bash
# ep-tunnel-url — imprime la URL actual del túnel
# Uso: ep-tunnel-url
set -euo pipefail
SERVICE="ep-tunnel.service"
URL_FILE="/etc/ep-tunnel-url"

# Si el servicio no está activo, intentamos arrancarlo
if ! systemctl is-active --quiet "${SERVICE}"; then
    systemctl start "${SERVICE}" >/dev/null 2>&1 || true
    sleep 2
fi

# Leer del archivo cacheado primero
if [[ -f "${URL_FILE}" ]]; then
    cat "${URL_FILE}"
    exit 0
fi

# Fallback: extraer del journal
journalctl -u "${SERVICE}" --since "5 minutes ago" -o cat 2>/dev/null \
    | grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" \
    | tail -1
HELPER_EOF
chmod +x "${HELPER_PATH}"

# 4) Recargar systemd, habilitar y arrancar
log "Recargando systemd y activando servicio..."
systemctl daemon-reload
systemctl enable --now "${SERVICE_NAME}"

# 5) Esperar a que la URL esté disponible e imprimirla
log "Esperando URL del túnel (hasta ${MAX_WAIT}s)..."
URL=""
for i in $(seq 1 "${MAX_WAIT}"); do
    if [[ -f "${URL_FILE}" ]]; then
        URL=$(cat "${URL_FILE}")
        break
    fi
    # También intentar leer del journal por si ExecStartPost ya escribió
    URL=$(journalctl -u "${SERVICE_NAME}" --since "30 seconds ago" -o cat 2>/dev/null \
        | grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" | tail -1)
    [[ -n "${URL}" ]] && break
    sleep 1
done

if [[ -n "${URL}" ]]; then
    echo "Tubo activo. URL: ${URL}"
    echo "La VM la reporta sola al relay cada hora (vm-cycle)."
else
    echo "ADVERTENCIA: no se pudo obtener la URL tras ${MAX_WAIT}s. Revisa: journalctl -u ${SERVICE_NAME} -f"
    exit 1
fi