const crypto = require('crypto');
const path = require('path');
const { openDatabase } = require('./src/db');
const { ensureAdmin } = require('./src/auth');
const { createApp } = require('./src/app');

const PORT = Number(process.env.PORT) || 3000;
const DATABASE_PATH = process.env.DATABASE_PATH || path.resolve(__dirname, 'data', 'iglesia.db');
const isProduction = process.env.NODE_ENV === 'production';

async function main() {
    let sessionSecret = process.env.SESSION_SECRET;
    if (!sessionSecret) {
        if (isProduction) throw new Error('SESSION_SECRET es obligatorio en producción');
        sessionSecret = crypto.randomBytes(32).toString('hex');
        console.warn('[auth] SESSION_SECRET no definido: se usa uno aleatorio (las sesiones se pierden al reiniciar).');
    }

    const db = await openDatabase(DATABASE_PATH);
    console.log(`Base de datos SQLite: ${DATABASE_PATH}`);
    await ensureAdmin(db, process.env.ADMIN_USER, process.env.ADMIN_PASSWORD);

    const app = createApp({
        db,
        sessionSecret,
        secureCookies: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : isProduction,
        trustProxy: process.env.TRUST_PROXY === 'true',
    });

    app.listen(PORT, '0.0.0.0', () => {
        console.log(`Servidor corriendo en http://0.0.0.0:${PORT}`);
    });
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
