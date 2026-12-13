const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const auth = require('./auth');

const MAX_NOMBRE = 80;
const MAX_FIRMA = 300_000; // caracteres de un data URL PNG
const MAX_REGISTROS = 1000;
const FIRMA_PREFIX = 'data:image/png;base64,';

// --- Validación ---

function isValidDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const d = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function toId(value) {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
}

function cleanText(value) {
    return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Construye la aplicación Express.
 * @param {object} opts
 * @param {object} opts.db            Base de datos devuelta por openDatabase()
 * @param {string} opts.sessionSecret Secreto para firmar la cookie de sesión
 * @param {boolean} [opts.secureCookies] Marcar la cookie como Secure (HTTPS)
 * @param {boolean} [opts.trustProxy] Confiar en X-Forwarded-* (detrás de Traefik/Nginx)
 * @param {number} [opts.loginMaxAttempts] Intentos de login por IP cada 15 min
 * @param {number} [opts.apiMaxPerMinute] Peticiones a /api por IP y minuto
 * @param {object} [opts.demo] Modo demo: { usuario, password, nota, maxMiembros }
 */
function createApp({
    db,
    sessionSecret,
    secureCookies = false,
    trustProxy = false,
    loginMaxAttempts = 10,
    apiMaxPerMinute = 300,
    demo = null,
}) {
    if (!sessionSecret) throw new Error('sessionSecret es obligatorio');

    const app = express();
    app.disable('x-powered-by');
    if (trustProxy) app.set('trust proxy', 1);

    app.use(
        helmet({
            contentSecurityPolicy: {
                directives: {
                    defaultSrc: ["'self'"],
                    // Tailwind (CDN) usa un <script> de configuración en línea y los
                    // botones existentes usan onclick="...".
                    scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.tailwindcss.com'],
                    scriptSrcAttr: ["'unsafe-inline'"],
                    styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com'],
                    fontSrc: ["'self'", 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com'],
                    imgSrc: ["'self'", 'data:'],
                    connectSrc: ["'self'"],
                    upgradeInsecureRequests: secureCookies ? [] : null,
                },
            },
        }),
    );

    app.use(express.json({ limit: '5mb' }));
    app.use(express.static(path.join(__dirname, '..', 'public')));

    app.get('/healthz', (req, res) => res.json({ ok: true }));

    // En modo demo, el login muestra las credenciales públicas.
    app.get('/demo.json', (req, res) => {
        if (!demo) return res.status(404).json({ error: 'No es una demo' });
        res.json({ usuario: demo.usuario, password: demo.password, nota: demo.nota || '' });
    });

    app.use(
        '/api',
        rateLimit({
            windowMs: 60 * 1000,
            limit: apiMaxPerMinute,
            standardHeaders: 'draft-7',
            legacyHeaders: false,
            message: { error: 'Demasiadas peticiones. Inténtalo en un momento.' },
        }),
    );

    // --- Autenticación ---

    const loginLimiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: loginMaxAttempts,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        skipSuccessfulRequests: true,
        message: { error: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.' },
    });

    app.post(
        '/api/auth/login',
        loginLimiter,
        wrap(async (req, res) => {
            const usuario = cleanText(req.body?.usuario);
            const password = typeof req.body?.password === 'string' ? req.body.password : '';
            if (!usuario || !password) throw new HttpError(400, 'Usuario y contraseña requeridos');

            const user = await db.get('SELECT id, usuario, password_hash FROM usuarios WHERE usuario = ?', [usuario]);
            const ok = await auth.verifyPassword(password, user ? user.password_hash : await auth.dummyHash());
            if (!user || !ok) throw new HttpError(401, 'Usuario o contraseña incorrectos');

            res.cookie(auth.COOKIE_NAME, auth.createToken(user.id, sessionSecret), auth.cookieOptions(secureCookies));
            res.json({ usuario: user.usuario });
        }),
    );

    app.post('/api/auth/logout', (req, res) => {
        const { maxAge, ...opts } = auth.cookieOptions(secureCookies);
        res.clearCookie(auth.COOKIE_NAME, opts);
        res.json({ success: true });
    });

    // A partir de aquí, toda la API exige sesión.
    app.use(
        '/api',
        wrap(async (req, res, next) => {
            const token = auth.parseCookies(req.headers.cookie)[auth.COOKIE_NAME];
            const session = auth.readToken(token, sessionSecret);
            const user = session && (await db.get('SELECT id, usuario FROM usuarios WHERE id = ?', [session.uid]));
            if (!user) throw new HttpError(401, 'No autenticado');
            req.user = user;
            next();
        }),
    );

    app.get('/api/auth/me', (req, res) => res.json({ usuario: req.user.usuario }));

    // --- Miembros ---

    app.get(
        '/api/miembros',
        wrap(async (req, res) => {
            res.json(await db.all('SELECT id, nombre, apellido FROM miembros ORDER BY apellido ASC, nombre ASC'));
        }),
    );

    app.post(
        '/api/miembros',
        wrap(async (req, res) => {
            const nombre = cleanText(req.body?.nombre);
            const apellido = cleanText(req.body?.apellido);
            if (!nombre || !apellido) throw new HttpError(400, 'Nombre y apellido requeridos');
            if (nombre.length > MAX_NOMBRE || apellido.length > MAX_NOMBRE) {
                throw new HttpError(400, `Nombre y apellido deben tener como máximo ${MAX_NOMBRE} caracteres`);
            }
            if (demo?.maxMiembros) {
                const { count } = await db.get('SELECT COUNT(*) AS count FROM miembros');
                if (count >= demo.maxMiembros) throw new HttpError(403, 'La demo alcanzó el límite de miembros. Se reinicia pronto.');
            }
            const { lastID } = await db.run('INSERT INTO miembros (nombre, apellido) VALUES (?, ?)', [nombre, apellido]);
            res.status(201).json({ id: lastID, nombre, apellido });
        }),
    );

    // --- Eventos fijos (recurrentes) ---

    app.get(
        '/api/eventos_fijos',
        wrap(async (req, res) => {
            res.json(await db.all('SELECT id, nombre, dia_semana FROM eventos_fijos ORDER BY dia_semana ASC, id ASC'));
        }),
    );

    // --- Asistencia ---

    function parseEventoYFecha(params) {
        const eventoId = toId(params.evento_fijo_id);
        if (!eventoId) throw new HttpError(400, 'evento_fijo_id inválido');
        if (!isValidDate(params.fecha)) throw new HttpError(400, 'fecha inválida (formato YYYY-MM-DD)');
        return { eventoId, fecha: params.fecha };
    }

    app.get(
        '/api/asistencia/:evento_fijo_id/:fecha',
        wrap(async (req, res) => {
            const { eventoId, fecha } = parseEventoYFecha(req.params);
            const rows = await db.all(
                `SELECT m.id AS miembro_id, m.nombre, m.apellido, a.tipo_registro, a.firma_base64
                 FROM miembros m
                 LEFT JOIN asistencia a ON m.id = a.miembro_id AND a.evento_fijo_id = ? AND a.fecha = ?
                 ORDER BY m.apellido ASC, m.nombre ASC`,
                [eventoId, fecha],
            );
            res.json(rows);
        }),
    );

    /**
     * Guarda la lista completa de un evento en una fecha: los miembros que no
     * vienen en `registros` quedan sin asistencia (así "quitar" en la UI funciona).
     */
    app.post(
        '/api/asistencia',
        wrap(async (req, res) => {
            const { eventoId, fecha } = parseEventoYFecha(req.body || {});
            const registros = req.body.registros;
            if (!Array.isArray(registros) || registros.length > MAX_REGISTROS) {
                throw new HttpError(400, 'registros debe ser una lista');
            }

            const limpios = registros.map((reg) => {
                const miembroId = toId(reg?.miembro_id);
                if (!miembroId) throw new HttpError(400, 'miembro_id inválido');
                if (reg.tipo_registro === 'aspa') return { miembroId, tipo: 'aspa', firma: null };
                if (reg.tipo_registro === 'firma') {
                    const firma = reg.firma_base64;
                    if (typeof firma !== 'string' || !firma.startsWith(FIRMA_PREFIX) || firma.length > MAX_FIRMA) {
                        throw new HttpError(400, 'La firma debe ser una imagen PNG válida');
                    }
                    return { miembroId, tipo: 'firma', firma };
                }
                throw new HttpError(400, "tipo_registro debe ser 'aspa' o 'firma'");
            });

            const evento = await db.get('SELECT id FROM eventos_fijos WHERE id = ?', [eventoId]);
            if (!evento) throw new HttpError(404, 'Evento no encontrado');

            await db.transaction(async (tx) => {
                const ids = limpios.map((r) => r.miembroId);
                const placeholders = ids.map(() => '?').join(',');
                await tx.run(
                    `DELETE FROM asistencia WHERE evento_fijo_id = ? AND fecha = ?${ids.length ? ` AND miembro_id NOT IN (${placeholders})` : ''}`,
                    [eventoId, fecha, ...ids],
                );
                for (const r of limpios) {
                    await tx.run(
                        `INSERT INTO asistencia (miembro_id, evento_fijo_id, fecha, tipo_registro, firma_base64)
                         VALUES (?, ?, ?, ?, ?)
                         ON CONFLICT(miembro_id, evento_fijo_id, fecha) DO UPDATE SET
                         tipo_registro = excluded.tipo_registro, firma_base64 = excluded.firma_base64`,
                        [r.miembroId, eventoId, fecha, r.tipo, r.firma],
                    );
                }
            });

            res.json({ success: true, message: 'Asistencia guardada correctamente' });
        }),
    );

    app.delete(
        '/api/asistencia/:evento_fijo_id/:fecha/:miembro_id',
        wrap(async (req, res) => {
            const { eventoId, fecha } = parseEventoYFecha(req.params);
            const miembroId = toId(req.params.miembro_id);
            if (!miembroId) throw new HttpError(400, 'miembro_id inválido');
            const { changes } = await db.run(
                'DELETE FROM asistencia WHERE evento_fijo_id = ? AND fecha = ? AND miembro_id = ?',
                [eventoId, fecha, miembroId],
            );
            res.json({ success: true, deleted: changes > 0 });
        }),
    );

    // --- Reportes (consolidado por semana) ---

    app.get(
        '/api/reportes/semana',
        wrap(async (req, res) => {
            const { fecha_inicio, fecha_fin } = req.query;
            if (!isValidDate(fecha_inicio) || !isValidDate(fecha_fin)) {
                throw new HttpError(400, 'Requiere fecha_inicio y fecha_fin (YYYY-MM-DD)');
            }
            const rows = await db.all(
                `SELECT a.fecha, a.tipo_registro, a.miembro_id, e.nombre AS evento_nombre, e.id AS evento_fijo_id
                 FROM asistencia a
                 JOIN eventos_fijos e ON a.evento_fijo_id = e.id
                 WHERE a.fecha >= ? AND a.fecha <= ?
                 ORDER BY a.fecha ASC, e.id ASC`,
                [fecha_inicio, fecha_fin],
            );
            res.json(rows);
        }),
    );

    app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));

    // --- Errores ---
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
        if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido' });
        if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Petición demasiado grande' });
        if (err.code === 'SQLITE_CONSTRAINT') return res.status(400).json({ error: 'Datos inconsistentes (miembro o evento inexistente)' });
        console.error(err);
        res.status(500).json({ error: 'Error interno del servidor' });
    });

    return app;
}

module.exports = { createApp, isValidDate };
