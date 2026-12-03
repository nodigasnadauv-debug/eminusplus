# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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