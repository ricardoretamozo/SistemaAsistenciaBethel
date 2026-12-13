# Sistema de Asistencia Bethel

[![CI](https://github.com/ricardoretamozo/SistemaAsistenciaBethel/actions/workflows/ci.yml/badge.svg)](https://github.com/ricardoretamozo/SistemaAsistenciaBethel/actions/workflows/ci.yml)

Aplicación web para registrar la asistencia a los cultos de una iglesia. Reemplaza la hoja de papel: el encargado abre el culto del día, marca a cada miembro con un aspa o le pide una firma en la pantalla, y al final de la semana imprime el reporte consolidado.

**Demo:** [asistencia.richidev.cloud](https://asistencia.richidev.cloud) (usuario `demo`, contraseña `demo1234`). Los datos son ficticios y se reinician cada 6 horas.

## Funcionalidades

- **Asistencia del día:** muestra solo los cultos programados para hoy (escuela dominical, santa cena, ayunos) y permite tomar lista con aspa o firma digital dibujada en un canvas.
- **Miembros:** alta de miembros y directorio ordenado por apellido.
- **Reporte semanal:** matriz miembro × culto de la semana elegida, lista para imprimir.
- **Acceso con usuario y contraseña:** toda la API exige sesión.

## Stack

| Capa | Tecnología |
|---|---|
| Backend | Node.js 20+, Express 4 |
| Base de datos | SQLite (`sqlite3`) |
| Frontend | HTML, JavaScript sin framework, Tailwind CSS (CDN) |
| Tests | `node:test` + supertest |
| CI | GitHub Actions (Node 20 y 22) |
| Despliegue | Docker, Dokploy |

## Seguridad

- Contraseñas con **scrypt** y sal aleatoria; comparación en tiempo constante.
- Sesión en una cookie **firmada con HMAC**, `HttpOnly`, `SameSite=Strict` y `Secure` en producción.
- Límite de intentos de login por IP y límite general de peticiones a la API.
- Todo texto que viene de la base se escapa antes de insertarlo en el DOM (sin XSS).
- Validación de entradas en el servidor (fechas, ids, tipo de registro, firmas PNG).
- Cabeceras de seguridad y Content Security Policy con `helmet`.
- Guardar la lista de un culto es una transacción: o se guarda todo o nada.

## Estructura

```
server.js          Arranque: lee variables de entorno, abre la base y levanta Express
src/app.js         Rutas de la API, autenticación y validaciones (createApp)
src/auth.js        Hash de contraseñas, tokens de sesión y primer administrador
src/db.js          Esquema SQLite y helpers con promesas
src/demo.js        Datos ficticios del modo demo
public/            Frontend estático
test/              Tests de la API
```

## Cómo ejecutarlo

```bash
npm ci
cp .env.example .env   # opcional, como referencia
ADMIN_USER=admin ADMIN_PASSWORD=una-clave-larga npm start
```

Abre <http://localhost:3000>. El administrador se crea la primera vez, solo si no hay usuarios.

Modo demo local, con datos ficticios:

```bash
DEMO_MODE=true npm start
```

Tests:

```bash
npm test
```

### Con Docker

```bash
docker build -t bethel .
docker run -p 3000:3000 -v bethel-data:/app/data \
  -e SESSION_SECRET=$(openssl rand -hex 32) \
  -e ADMIN_USER=admin -e ADMIN_PASSWORD=una-clave-larga \
  bethel
```

## Variables de entorno

| Variable | Por defecto | Descripción |
|---|---|---|
| `PORT` | `3000` | Puerto HTTP |
| `DATABASE_PATH` | `./data/iglesia.db` | Archivo SQLite |
| `ADMIN_USER`, `ADMIN_PASSWORD` | | Primer administrador (contraseña de 8+ caracteres) |
| `SESSION_SECRET` | aleatorio | Firma de la cookie. **Obligatorio** con `NODE_ENV=production` |
| `TRUST_PROXY` | `false` | `true` detrás de Traefik, Nginx o Dokploy |
| `COOKIE_SECURE` | `true` en producción | Cookie solo por HTTPS |
| `DEMO_MODE` | `false` | Carga datos ficticios y muestra las credenciales demo en el login |
| `DEMO_USER`, `DEMO_PASSWORD` | `demo`, `demo1234` | Cuenta pública de la demo |
| `DEMO_RESET_HOURS` | `6` | Cada cuánto se reinician los datos de la demo |

## API

Todas las rutas, salvo login y logout, requieren la cookie de sesión.

| Método | Ruta | Descripción |
|---|---|---|
| `POST` | `/api/auth/login` | `{ usuario, password }` → crea la sesión |
| `POST` | `/api/auth/logout` | Cierra la sesión |
| `GET` | `/api/auth/me` | Usuario actual |
| `GET` | `/api/miembros` | Lista de miembros |
| `POST` | `/api/miembros` | `{ nombre, apellido }` |
| `GET` | `/api/eventos_fijos` | Cultos recurrentes por día de la semana |
| `GET` | `/api/asistencia/:evento/:fecha` | Lista del culto con el estado de cada miembro |
| `POST` | `/api/asistencia` | `{ evento_fijo_id, fecha, registros: [{ miembro_id, tipo_registro, firma_base64 }] }` reemplaza la lista |
| `DELETE` | `/api/asistencia/:evento/:fecha/:miembro` | Quita una asistencia |
| `GET` | `/api/reportes/semana?fecha_inicio=&fecha_fin=` | Asistencias del rango |
| `GET` | `/healthz` | Estado del servicio |
