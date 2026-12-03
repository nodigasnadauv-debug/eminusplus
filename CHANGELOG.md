# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.19.0] - 2026-12-03

### Changed
- Almacenamiento migrado de Upstash Redis a Firebase Firestore: cuentas, estado de vistos, recordatorios, log de ciclos y URL del túnel. Límites gratuitos muy superiores (50k lecturas / 20k escrituras por día) y migración de datos existentes con tools/migrate-to-firestore.mjs.

## [3.18.0] - 2026-12-02

### Fixed
- Código de verificación que no llegaba: el túnel Cloudflare ahora corre como servicio permanente en la VM (tools/vm-tunnel.sh) y reporta su URL al cerebro automáticamente cada ciclo, así que ya no hay que actualizar WAHA_URL a mano ni se rompe el enrol cuando el túnel se reinicia.
- Llamadas de la extensión al relay sin header Origin (403 FORBIDDEN_ORIGIN) que impedían verificar el número y activar los avisos.

## [3.17.0] - 2026-12-02

### Changed
- Notificaciones WhatsApp: flujo unificado en una sola pantalla con pasos progresivos (número → código por WhatsApp → elegir "Tareas nuevas" y "Recordatorios" → activar), una acción primaria por paso, chips de selección, y botón "Desactivar" para quitar los avisos. Se eliminan opciones simultáneas que confundían.
- El código de verificación por WhatsApp usa el mismo formato con marca que las notificaciones.

## [3.16.0] - 2026-12-02

### Changed
- Notificaciones WhatsApp: la sección se reduce a dos opciones ("Avisar tareas nuevas" y "Avisar recordatorios"), ambas desactivadas por omisión; registro de cuenta en un solo botón que alterna entre "Registrar cuenta" y "Quitar registro"; textos en lenguaje de usuario final (sin datos técnicos).

### Added
- Ruta para quitar el registro de cuenta desde la extensión (/api/wa/unregister).

## [3.15.0] - 2026-12-02

### Added
- Revisión desde el servidor: la VM despierta cada hora (7am-11pm, hora de México) y consulta el cerebro en Vercel, que guarda cuentas y recordatorios (Upstash), detecta tareas nuevas y por vencer, y devuelve la cola de mensajes que la VM envía por WhatsApp — funciona con la PC apagada.
- Registro de cuenta desde la extensión (token de sesión de Eminus, horario y campanas) y botón "Registrar cuenta".

## [3.14.1] - 2026-12-02

### Changed
- Formato profesional de las notificaciones WhatsApp: bloques con negrita, curso y fecha de vencimiento legible (hoy/mañana/fecha), footer en cursiva; vista previa local con tools/template-preview.mjs.
- Los ítems ahora muestran fecha real de vencimiento en lugar de solo tiempo restante.

## [3.14.0] - 2026-12-02

### Added
- Relay de WhatsApp (worker/Vercel): la API key vive en el servidor; los usuarios vinculan su número con código OTP por WhatsApp y reciben avisos con token seguro (30 días).
- Programación de notificaciones: modo instantáneo o resumen diario configurable (hora y días).

### Security
- Candado por ID de extensión, tokens HMAC con expiración, rate-limit por teléfono y plantilla de mensaje fija "Eminus Plus" no modificable por el cliente.

## [3.13.6] - 2026-12-02

### Fixed
- Notificaciones WhatsApp: normalización canónica del número mexicano (52 + 1 + 10 dígitos) y verificación con check-exists antes de enviar, para evitar envíos aceptados pero no entregados.

### Changed
- El campo de teléfono acepta solo 10 dígitos nacionales (sin lada) y guardado con debounce para no trabar el widget.

## [3.13.5] - 2026-12-02

### Changed
- Notificaciones WhatsApp: el usuario solo ingresa su número de teléfono y activa el interruptor; servidor, API key y sesión van preconfigurados internamente.

## [3.13.4] - 2026-12-02

### Added
- Notificaciones por WhatsApp vía WAHA: ajustes en el widget (servidor, API key, sesión, teléfono), avisos de tareas nuevas y por vencer, botón de prueba.