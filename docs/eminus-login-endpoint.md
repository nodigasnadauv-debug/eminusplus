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