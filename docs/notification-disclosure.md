# Información y privacidad para notificaciones por WhatsApp

Texto que se incluye en todos los mensajes informativos de Eminus Plus (`buildWaText` + `/api/wa/send`; `WA_DISCLOSURE`), con tono profesional y sin asustar. No sustituye revisión legal.

> **Información y privacidad**  
> Eminus Plus solo informa. No modifica ni entrega tareas por ti. No vendemos tus datos; los usamos para enviarte avisos. Confirma la fecha original en Eminus o con tu recordatorio. Apaga o borra avisos en la extensión.

## Qué deja claro

- **Qué hará:** leer pendientes disponibles, avisar tareas nuevas / pendientes / recordatorios por WhatsApp; renovar sesión Eminus si se registraron credenciales propias; guardar recordatorios del usuario.
- **Qué NO hará:** no modifica tareas, no entrega trabajo, no responde ni hace gestiones en Eminus por el usuario; no califica; no acepta políticas en su nombre; no sustituye plazos oficiales.
- **Verificación:** confirmar fecha original; avisos informativos; revisar condiciones propias.
- **Control:** `onNew`, `onDue`, recordatorios, campana, unregister, borrar, apagar; `waRems`, `waAccts`, `waRaw`, `waSeen`, `waRemFired`, `waSessions`.
- **Datos:** número, credenciales Eminus opcionales (`eminususer`, `eminuspass`, token legacy), cursos/actividades/fechas, `waSeen`, recordatorios. No vendemos; infraestructura necesaria. Ver `docs/privacy-policy.md`.
- **Consentimiento:** registro número + activación por usuario; no requerir chip si credenciales propias están cargadas; OTP verifica número.
- **Extensión** muestra el aviso antes de activar; `docs/chrome-web-store.md` para publicación.
- **Renovación legal** revisar texto legal real antes de Chrome Web Store público; no prometer ausencia de responsabilidad.
