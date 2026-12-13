const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

const COOKIE_NAME = 'bethel_sid';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 horas

// --- Contraseñas (scrypt, sin dependencias nativas) ---

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = await scrypt(password, salt, 64);
    return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function verifyPassword(password, stored) {
    const [scheme, saltB64, hashB64] = String(stored).split('$');
    if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length);
    return crypto.timingSafeEqual(actual, expected);
}

// Hash fijo para comparar cuando el usuario no existe y no revelar por tiempo
// de respuesta si un nombre de usuario es válido.
let dummyHashPromise;
function dummyHash() {
    dummyHashPromise ||= hashPassword(crypto.randomBytes(16).toString('hex'));
    return dummyHashPromise;
}

// --- Sesión: cookie firmada con HMAC (userId + expiración) ---

function sign(value, secret) {
    return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

function createToken(userId, secret, now = Date.now()) {
    const payload = Buffer.from(JSON.stringify({ uid: userId, exp: now + SESSION_TTL_MS })).toString('base64url');
    return `${payload}.${sign(payload, secret)}`;
}

function readToken(token, secret, now = Date.now()) {
    if (typeof token !== 'string') return null;
    const [payload, signature] = token.split('.');
    if (!payload || !signature) return null;

    const expected = Buffer.from(sign(payload, secret));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;

    try {
        const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!Number.isInteger(data.uid) || typeof data.exp !== 'number' || data.exp < now) return null;
        return data;
    } catch {
        return null;
    }
}

function parseCookies(header) {
    const cookies = {};
    if (!header) return cookies;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const key = part.slice(0, idx).trim();
        const value = part.slice(idx + 1).trim();
        try {
            cookies[key] = decodeURIComponent(value);
        } catch {
            cookies[key] = value;
        }
    }
    return cookies;
}

function cookieOptions(secure) {
    return {
        httpOnly: true,
        sameSite: 'strict',
        secure,
        path: '/',
        maxAge: SESSION_TTL_MS,
    };
}

/** Crea el primer administrador si la tabla de usuarios está vacía. */
async function ensureAdmin(db, usuario, password) {
    const { count } = await db.get('SELECT COUNT(*) AS count FROM usuarios');
    if (count > 0) return false;
    if (!usuario || !password) {
        console.warn('[auth] No hay usuarios. Define ADMIN_USER y ADMIN_PASSWORD para crear el administrador.');
        return false;
    }
    if (password.length < 8) {
        throw new Error('ADMIN_PASSWORD debe tener al menos 8 caracteres');
    }
    await db.run('INSERT INTO usuarios (usuario, password_hash) VALUES (?, ?)', [usuario, await hashPassword(password)]);
    console.log(`[auth] Usuario administrador "${usuario}" creado.`);
    return true;
}

module.exports = {
    COOKIE_NAME,
    SESSION_TTL_MS,
    hashPassword,
    verifyPassword,
    dummyHash,
    createToken,
    readToken,
    parseCookies,
    cookieOptions,
    ensureAdmin,
};
