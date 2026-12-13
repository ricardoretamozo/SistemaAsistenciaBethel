const sqlite3 = require('sqlite3');
const fs = require('fs');
const path = require('path');

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS miembros (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL,
    apellido TEXT NOT NULL,
    creado_en DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS eventos_fijos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL,
    dia_semana INTEGER NOT NULL, -- 0=Domingo, 1=Lunes...
    creado_en DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS asistencia (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    miembro_id INTEGER NOT NULL,
    evento_fijo_id INTEGER NOT NULL,
    fecha DATE NOT NULL, -- formato YYYY-MM-DD
    tipo_registro TEXT CHECK(tipo_registro IN ('aspa', 'firma')) NOT NULL,
    firma_base64 TEXT,
    registrado_en DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (miembro_id) REFERENCES miembros(id),
    FOREIGN KEY (evento_fijo_id) REFERENCES eventos_fijos(id),
    UNIQUE(miembro_id, evento_fijo_id, fecha)
);

CREATE TABLE IF NOT EXISTS usuarios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    creado_en DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

const EVENTOS_POR_DEFECTO = [
    ['Escuela Dominical - 1er Servicio', 0],
    ['Escuela Dominical - 2do Servicio', 0],
    ['Santa Cena', 0],
    ['Ayuno', 4],
    ['Ayuno', 6],
];

/**
 * Abre la base SQLite y devuelve una API basada en promesas.
 * `file` puede ser una ruta o ':memory:' (tests).
 */
async function openDatabase(file) {
    if (file !== ':memory:') {
        fs.mkdirSync(path.dirname(file), { recursive: true });
    }

    const raw = await new Promise((resolve, reject) => {
        const conn = new sqlite3.Database(file, (err) => (err ? reject(err) : resolve(conn)));
    });

    const db = {
        raw,
        run(sql, params = []) {
            return new Promise((resolve, reject) => {
                raw.run(sql, params, function (err) {
                    if (err) return reject(err);
                    resolve({ lastID: this.lastID, changes: this.changes });
                });
            });
        },
        get(sql, params = []) {
            return new Promise((resolve, reject) => {
                raw.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
            });
        },
        all(sql, params = []) {
            return new Promise((resolve, reject) => {
                raw.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
            });
        },
        exec(sql) {
            return new Promise((resolve, reject) => {
                raw.exec(sql, (err) => (err ? reject(err) : resolve()));
            });
        },
        close() {
            return new Promise((resolve, reject) => {
                raw.close((err) => (err ? reject(err) : resolve()));
            });
        },
    };

    // SQLite usa una sola conexión: las transacciones se encolan para que dos
    // peticiones simultáneas no intenten abrir un BEGIN anidado.
    let queue = Promise.resolve();
    db.transaction = (fn) => {
        const result = queue.then(async () => {
            await db.exec('BEGIN');
            try {
                const value = await fn(db);
                await db.exec('COMMIT');
                return value;
            } catch (err) {
                await db.exec('ROLLBACK').catch(() => {});
                throw err;
            }
        });
        queue = result.catch(() => {});
        return result;
    };

    await db.exec(SCHEMA);

    const { count } = await db.get('SELECT COUNT(*) AS count FROM eventos_fijos');
    if (count === 0) {
        for (const [nombre, dia] of EVENTOS_POR_DEFECTO) {
            await db.run('INSERT INTO eventos_fijos (nombre, dia_semana) VALUES (?, ?)', [nombre, dia]);
        }
    }

    return db;
}

module.exports = { openDatabase };
