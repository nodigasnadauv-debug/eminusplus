#!/usr/bin/env bash
# vm-tunnel.sh — instala cloudflared como servicio systemd permanente
# Ejecutar en la VM: curl -sO <raw-url> && sudo bash vm-tunnel.sh
# Idempotente: re-ejecutar no rompe; la URL se renueva en cada arranque del túnel.

set -euo pipefail

SERVICE_NAME="ep-tunnel.service"
SERVICE_PATH="/etc/systemd/system/${SERVICE_NAME}"
URL_FILE="/etc/ep-tunnel-url"
HELPER_PATH="/usr/local/bin/ep-tunnel-url"
LOCAL_PORT=3000
METRICS_PORT=20241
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
# 2) Servicio systemd (heredoc entrecomillado: nada se expande al escribir)
#    El script interno del ExecStartPost es auto-contenido: define sus propias
#    variables para no depender del entorno de systemd.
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
StandardOutput=journal
StandardError=journal

# Captura la URL del túnel del journal y la guarda en /etc/ep-tunnel-url
ExecStartPost=/bin/bash -c '
    set -uo pipefail
    SVC="ep-tunnel.service"
    OUT="/etc/ep-tunnel-url"
    TRIES=30
    for i in $(seq 1 "$TRIES"); do
        URL=""
        URL=$(journalctl -u "$SVC" --since "40 seconds ago" -o cat 2>/dev/null | grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" | tail -n 1 || true)
        if [ -n "$URL" ]; then
            printf "%s\n" "$URL" > "$OUT"
            logger -t ep-tunnel "URL capturada: $URL"
            echo "Tubo activo. URL: $URL"
            exit 0
        fi
        sleep 1
    done
    logger -t ep-tunnel "ADVERTENCIA: no se pudo capturar la URL tras ${TRIES}s"
    exit 1
'

[Install]
WantedBy=multi-user.target
UNIT_EOF

# ---------------------------------------------------------------------------
# 3) Helper de lectura: ep-tunnel-url
# ---------------------------------------------------------------------------
log "Instalando helper ${HELPER_PATH}..."
cat > "${HELPER_PATH}" <<'HELPER_EOF'
#!/usr/bin/env bash
# ep-tunnel-url — imprime la URL actual del túnel. Uso: ep-tunnel-url
set -euo pipefail
SERVICE="ep-tunnel.service"
URL_FILE="/etc/ep-tunnel-url"

if [ -f "$URL_FILE" ]; then
    cat "$URL_FILE"
    exit 0
fi

# Fallback: extraer del journal
journalctl -u "$SERVICE" --since "10 minutes ago" -o cat 2>/dev/null \
    | grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" \
    | tail -n 1 || true
HELPER_EOF
chmod +x "${HELPER_PATH}"

# ---------------------------------------------------------------------------
# 4) Activar servicio
# ---------------------------------------------------------------------------
log "Recargando systemd y activando el servicio..."
systemctl daemon-reload
systemctl enable --now "${SERVICE_NAME}"

# ---------------------------------------------------------------------------
# 5) Esperar la URL (el servicio se acaba de arrancar; el journal tarda unos
#    segundos en tenerla, por eso el bucle)
# ---------------------------------------------------------------------------
log "Esperando la URL del túnel (hasta ${MAX_WAIT}s)..."
URL=""
for i in $(seq 1 "${MAX_WAIT}"); do
    if [ -f "${URL_FILE}" ]; then
        URL="$(cat "${URL_FILE}")"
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
    echo "Revisá: journalctl -u ${SERVICE_NAME} -f"
    exit 1
fi