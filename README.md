# Notificaciones por WhatsApp — arquitectura con relay

## Flujo para el usuario final

1. **Escribir teléfono** (10 dígitos, sin lada).
2. **"Enviarme el código"**: llega un código de 6 dígitos por WhatsApp.
3. **"Verificar"** → elegir **"Avisar tareas nuevas"** y/o **"Avisar recordatorios"** (ambos apagados por omisión).
4. **"Registrar cuenta"** (o **"Quitar registro"**).

> La extensión funciona con la PC apagada. Referencia para el operador: `docs/deploy-runbook.md`.

## Acceso al panel/QR (solo operador)

- Instalar **Tailscale** en la máquina del operador y mantenerlo conectado.
- Abrir `http://<ip-tailscale>:3000` → sesión `eminus` para ver QR, estado y logs.
- **Tailscale NO es necesario para usuarios finales**.

## Despliegue del relay

Ver **runbook**: `docs/deploy-runbook.md` (túnel Tailscale, variables de entorno / secretos, health-check).

---

## Formato de mensaje WAHA (nuevo)

Ejemplo de notificación que reciben los usuarios:

> **📘 Cálculo Diferencial**  
> **📝 Tarea 3: Derivadas**  
> **⏰ Vence: mañana**  
> _Eminus Plus — notificación automática_

Vista previa local del template:

```bash
node tools/template-preview.mjs
```

---

## Revisión desde el servidor (PC apagada)

La VM despierta cada hora de **7 am a 11 pm (hora de México)**, llama al cerebro en **Vercel**; Vercel guarda **cuentas y recordatorios (Upstash)**, detecta **tareas nuevas y vencimientos**, y la VM manda el WhatsApp por **WAHA**.

**Paso del usuario**: en la extensión, botón **"Registrar cuenta"** (requiere estar iniciado sesión en `eminus.uv.mx`).

Referencia: `docs/vm-scheduler.md` para el **crontab** y **secretos**. El flujo **OTP** y **Tailscale** se mantiene.

---

> **Nota:** el campo Teléfono se usa tal cual (solo dígitos, sin +, 10 dígitos nacionales).