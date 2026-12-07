# Eminus Login Endpoint Investigation

## Resumen

**Endpoint candidato encontrado**: `https://eminus.uv.mx/eminusapi8/api/auth/login`
**Método HTTP**: POST
**Content-Type**: application/json
**Body esperado (campos probables)**: `{"idUsuario": "string", "password": "string"}` o `{"usuario": "string", "contrasena": "string"}`

## Evidencia de comandos ejecutados

### 1. Descubrimiento de versiones de API
```bash
# URLs encontradas en main.js (bundle principal)
https://eminus.uv.mx/eminusapi/api
https://eminus.uv.mx/eminusapi8/api
https://eminus.uv.mx/eminusapi/
https://eminus.uv.mx/eminusapi8/
```

### 2. Test del endpoint documentado (v1)
```bash
curl -sk https://eminus.uv.mx/eminusapi/api/Autenticacion/login
# HTTP 404 Not Found
# Server: Kestrel
# X-Powered-By: ASP.NET
```

### 3. Test de endpoints candidatos en v2 (/eminusapi8/)
```bash
# Base API v2
curl -sk https://eminus.uv.mx/eminusapi8/api/
# HTTP 401 Unauthorized
# Server: Microsoft-IIS/10.0
# X-Powered-By: ASP.NET
# Body: "Falta idUsuario"

# Endpoint de login
curl -sk -X POST https://eminus.uv.mx/eminusapi8/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"idUsuario":"test","password":"test"}'
# HTTP 401 Unauthorized
# Body: "Falta idUsuario"

# Variaciones probadas (todas HTTP 401 "Falta idUsuario"):
# - {"idUsuario":"test","password":"test"}
# - {"IdUsuario":"test","Password":"test"}
# - {"usuario":"test","contrasena":"test"}
# - {"username":"test","password":"test"}
# - {"usuario":"test","contrasena":"test","username":"test","password":"test"}
# - {} (body vacío)
# - GET request
# - OPTIONS request
```

### 4. Headers de respuesta del endpoint de login
```
HTTP/1.1 401 Unauthorized
Server: Microsoft-IIS/10.0
X-Powered-By: ASP.NET
Set-Cookie: cookiesession1=...; Expires=...; Path=/
Content-Length: 15
Body: "Falta idUsuario"
```

## Análisis

1. **Dos versiones de API detectadas**:
   - **v1** (`/eminusapi/`) - Kestrel, endpoint documentado `/Autenticacion/login` retorna 404
   - **v2** (`/eminusapi8/`) - IIS/ASP.NET, activo, middleware global en todos los endpoints

2. **Middleware global de autenticación**: Todos los endpoints bajo `/eminusapi8/api/*` retornan `401 "Falta idUsuario"` indicando un filtro de autorización que valida sesión existente ANTES de llegar al controlador.

3. **Endpoint de login real**: `/eminusapi8/api/auth/login` existe (retorna 401 no 404) pero el middleware lo intercepta. Probablemente tiene atributo `[AllowAnonymous]` que no está funcionando, o el middleware se ejecuta antes.

4. **Formato de request esperado**: El mensaje "Falta idUsuario" sugiere que el DTO del controlador espera un campo `idUsuario` (o `IdUsuario`). Probablemente:
   ```json
   {
     "idUsuario": "matricula_usuario",
     "password": "contraseña"
   }
   ```
   O usando los nombres que usa la extensión:
   ```json
   {
     "usuario": "matricula_usuario",
     "contrasena": "contraseña"
   }
   ```

## Próximos pasos

1. **Verificar si el middleware tiene exclusión para `/auth/login`** - revisar configuración de ASP.NET Core (Program.cs/Startup.cs) para ver si `[AllowAnonymous]` está aplicado correctamente.

2. **Probar con credenciales reales** - el error "Falta idUsuario" puede ser validación de modelo que falla porque el JSON no se está parseando correctamente (verificar Content-Length, encoding).

3. **Revisar network traffic del navegador** - hacer login manual en https://eminus.uv.mx/eminus4/ y capturar el request real en DevTools > Network.

4. **Verificar endpoint alternativo** - probar `/eminusapi8/api/Autenticacion/Login` (con mayúsculas como en v1).

5. **Comprobar autenticación Windows/AD** - dado que usa IIS y hay URLs de Microsoft Online en el bundle, puede usar Azure AD / Windows Integrated Auth en lugar de login por formulario.

## Archivos de referencia

- `main.6b8bd83e26da73797fc0.js?v=1.0.37` - bundle principal con URLs de API
- `vendor.5cc474c8c0710e913851.js?v=1.0.37` - vendor bundle (Angular HttpClient)
- Extension: `dist/background.js:144-176` - lógica de auto-login

---

## Middleware idUsuario — Investigación profunda (I33)

### Contexto
El middleware global en `/eminusapi8/api/` retorna `401 {"message":"Falta idUsuario"}` para **TODAS** las rutas, incluida `/auth/login`. La app Angular nueva (`/eminus4/`) habla con esta API v2. La extensión (dist/background.js:144) tiene auto-login legacy contra v1 que ya no sirve.

### 1. Descarga y análisis del bundle Angular nuevo
```bash
# App Angular en /eminus4/
curl -sk https://eminus.uv.mx/eminus4/
# HTML sirve el mismo index.html para todas las rutas (SPA)

# Bundles principales:
# runtime.578b147b919e00bd2faf.js?v=1.0.37
# polyfills.14f3cbc7cd591af1ff1c.js?v=1.0.37
# scripts.238a4365372d7a77e9b8.js?v=1.0.37
# vendor.5cc474c8c0710e913851.js?v=1.0.37  (~3.8 MB)
# main.6b8bd83e26da73797fc0.js?v=1.0.37    (~1 MB)

# Grep en bundles por términos de auth:
grep -iE 'auth/login|idUsuario|contrasena|password|Autenticacion|token|Bearer' main.js vendor.js scripts.js
# RESULTADO: No hay llamadas visibles a /eminusapi8/api/auth/login en bundles principales.
# Las llamadas HTTP probablemente están en lazy-loaded chunks o services que se cargan on-demand.
```

### 2. Test exhaustivo de payloads en `/eminusapi8/api/auth/login`
```bash
# Todas las pruebas desde VM (ssh -i ~/.ssh/eminus yezer_lna@100.101.135.90)

# JSON variants
curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"idUsuario":"test","password":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"usuario":"test","contrasena":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"idUsuario":"test","contrasena":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"username":"test","password":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"IDUSUARIO":"test","PASSWORD":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"user":"test","pass":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"login":"test","pwd":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

# Form-urlencoded
curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'idUsuario=test&password=test' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'usuario=test&contrasena=test' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"
```

**TODOS los payloads devuelven 401 "Falta idUsuario"**. El middleware intercepta ANTES del controlador.

### 3. Test de headers que el middleware pueda requerir
```bash
# Header X-Id-Usuario
curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -H 'X-Id-Usuario: test' -d '{"password":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

# Headers con diferentes casings
curl -sk -w '\n%{http_code}' -H 'x-id-usuario: test' https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"
curl -sk -w '\n%{http_code}' -H 'X-ID-USUARIO: test' https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"
curl -sk -w '\n%{http_code}' -H 'Id-Usuario: test' https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"

# Authorization Bearer
curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer test' -d '{"idUsuario":"test","password":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"
```

### 4. Test de query parameter y cookies
```bash
# Query parameter ?idUsuario=
curl -sk -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"password":"test"}' \
  'https://eminus.uv.mx/eminusapi8/api/auth/login?idUsuario=test'
# → 401 "Falta idUsuario"

# Cookie session (obtenida de GET /eminus4/)
curl -sk -c /tmp/cookies.txt https://eminus.uv.mx/eminus4/
# Set-Cookie: cookiesession1=678A3E54ACB348E840DEE948004A4C4E

curl -sk -b /tmp/cookies.txt -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{"idUsuario":"test","password":"test"}' \
  https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario"
```

### 5. Endpoints relacionados /auth/*
```bash
curl -sk -w '\n%{http_code}' https://eminus.uv.mx/eminusapi8/api/auth/refresh
# → 401 "Falta idUsuario"

curl -sk -w '\n%{http_code}' https://eminus.uv.mx/eminusapi8/api/auth/token
# → 401 "Falta idUsuario"

curl -sk -w '\n%{http_code}' -X OPTIONS https://eminus.uv.mx/eminusapi8/api/auth/login
# → 401 "Falta idUsuario" (incluso OPTIONS es interceptado)
```

### 6. Veredicto y próximo paso

**CONCLUSIÓN**: El middleware global `Falta idUsuario` se ejecuta **antes** de cualquier controlador y bloquea **todas** las peticiones a `/eminusapi8/api/*`, incluido `/auth/login`. Ningún payload, header, query param o cookie probado permite pasar el middleware sin credenciales reales.

**El middleware espera algo que no hemos podido replicar programáticamente**. Posibilidades:
- Header específico inyectado por reverse proxy / Azure AD / Windows Integrated Auth
- Token/claim en cookie con nombre distinto a `cookiesession1`
- Flujo de login que NO usa `/auth/login` directamente (redirección a IdP externo)
- Validación de request body que falla silenciosamente antes de llegar al middleware

**PRÓXIMO PASO OBLIGATORIO**: Capturar request real del navegador.
```bash
# En navegador (F12 → Network):
# 1. Ir a https://eminus.uv.mx/eminus4/
# 2. Hacer login con credenciales reales
# 3. Buscar request POST a /eminusapi8/api/auth/login (o similar)
# 4. Copy → Copy as cURL
# 5. Ejecutar ese cURL en la VM para confirmar payload exacto
```
Tiempo estimado: 30 segundos para el operador.

---

## Archivos de referencia

- `main.6b8bd83e26da73797fc0.js?v=1.0.37` - bundle principal con URLs de API
- `vendor.5cc474c8c0710e913851.js?v=1.0.37` - vendor bundle (Angular HttpClient)
- Extension: `dist/background.js:144-176` - lógica de auto-login