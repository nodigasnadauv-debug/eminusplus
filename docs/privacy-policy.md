# Eminus Plus — Política de privacidad (borrador para publicar)

**Última actualización:** 2026-12-07

> Borrador operativo. Antes de Chrome Web Store, publicar esta página en una URL pública, adaptar nombre/operador/contacto, términos, retención, jurisdicción y verificar que el backend correspondiente aplica los controles aquí descritos.

## 1. Qué hace la extensión

Eminus Plus muestra tareas, exámenes, foros pendientes en Eminus. Consentimiento explícito puede activar notificaciones por WhatsApp: **tareas nuevas**, **recordatorios**, recordatorios propios, y verificación OTP del número. No vende datos; no usa publicidad; no comparte datos con terceros salvo infraestructura necesaria (nube, WAHA, Eminus, mensajería, logs limitados, cifrado/TLS).

## 2. Datos recogidos por usuario

Cada usuario está indexado por su **número de WhatsApp normalizado**. Datos:

- Teléfono WhatsApp; token relay OTP; estado verificado.
- **Credenciales de Eminus:** usuario/matrícula + contraseña, o token Eminus legacy si se usa. Son datos sensibles.
- Toggles `onNew`, `onDue`; `schedule`; recordatorios; lista de actividades con campana.
- Datos sincronizados de Eminus: ids de curso, ids de actividad, títulos, curso, fechas de vencimiento, estado, metadatos necesarios; `waRaw`, `waSeen`.
- Sesión renovable Eminus (JWT); expira; renovada por login servidor-side. 
- Config local Chrome: tema, ajustes de extensión, `ep_eminus_token`, `ep_notif_tasks_v1`, `ep_cfg`, `ep_waha_*`.
- Logs operativos mínimos sin contraseñas ni token.

## 3. Cómo se protege

- Credenciales Eminus enviadas solo al backend relay del operador/proyecto; TLS.
- Firestore `eminusplus`, doc por `waAccts/<phone>`, `waRaw/<phone>`, `waSeen/<phone>`, `waRems`, `waRemFired`; secretos internos no se exponen vía API `/api/wa/accounts`.
- `X-EP-Token` identifica usuario; `X-VM-Key` protege máquina; `WAHA_API_KEY` solo servidor; `FIREBASE_SERVICE_ACCOUNT` solo servidor.
- Credenciales propias per usuario; fallback global sólo opt-in `EP_ALLOW_GLOBAL_EMINUS_FALLBACK=1`, recomendado apagado.
- No contraseña en paquete Chrome; no IP privada; no clave WAHA en extensión.
- **No se imprime contraseña**; no commits `.eminus-token`, `.relay-token.json`, `.env`, service account JSON.

## 4. Retención y borrado

- Retención mientras la cuenta esté registrada.
- `/api/wa/unregister` borra `waAccts/<phone>`.
- Solicitud de borrado del usuario elimina `waAccts`, `waRaw`, `waSeen`, `waRems`, `waRemFired`, `waSessions`, session cache en VM y datos locales relacionados.
- Backups se retienen sólo el tiempo necesario; secretos previamente expuestos **deben rotarse**.

## 5. Usuario

Puede activar/desactivar avisos, quitar recordatorios, salir, desregistrar número, re-verificar, retirar credenciales. No se usa un dato sensible sin acción explícita del usuario.

## 6. Contacto

[CONTACTO@DOMINIO] / URL soporte. Política pública requerida por Chrome Web Store.
