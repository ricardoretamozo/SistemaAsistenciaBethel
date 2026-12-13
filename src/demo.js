// Modo demo: datos inventados que se reinician periódicamente.
// Ningún nombre corresponde a miembros reales.
const { hashPassword } = require('./auth');

const MIEMBROS_DEMO = [
    ['Ana Lucía', 'Benavides'],
    ['Carlos', 'Mendoza'],
    ['Rosa', 'Huamán'],
    ['Jorge Luis', 'Paredes'],
    ['María Elena', 'Quispe'],
    ['Pedro', 'Salazar'],
    ['Lucía', 'Torres'],
    ['Daniel', 'Vargas'],
    ['Carmen', 'Ríos'],
    ['Miguel Ángel', 'Flores'],
    ['Sofía', 'Cáceres'],
    ['José', 'Chávez'],
    ['Patricia', 'Gutiérrez'],
    ['Andrés', 'Linares'],
    ['Elena', 'Zúñiga'],
    ['Raúl', 'Medina'],
];

const MAX_MIEMBROS_DEMO = 200;

// Generador pseudoaleatorio determinista (mulberry32) para datos estables.
function rng(seed) {
    return () => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function isoDate(d) {
    return d.toISOString().slice(0, 10);
}

/** Borra miembros y asistencia y carga datos de ejemplo de las últimas semanas. */
async function resetDemoData(db, { semanas = 4, today = new Date() } = {}) {
    const eventos = await db.all('SELECT id, dia_semana FROM eventos_fijos');
    const random = rng(42);

    await db.transaction(async (tx) => {
        await tx.run('DELETE FROM asistencia');
        await tx.run('DELETE FROM miembros');
        await tx.run("DELETE FROM sqlite_sequence WHERE name IN ('miembros', 'asistencia')");

        const ids = [];
        for (const [nombre, apellido] of MIEMBROS_DEMO) {
            ids.push((await tx.run('INSERT INTO miembros (nombre, apellido) VALUES (?, ?)', [nombre, apellido])).lastID);
        }

        // Cada miembro tiene su propia probabilidad de asistir (40%–95%).
        const constancia = ids.map(() => 0.4 + random() * 0.55);

        const base = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
        for (let offset = semanas * 7; offset >= 1; offset--) {
            const dia = new Date(base);
            dia.setUTCDate(base.getUTCDate() - offset);
            for (const evento of eventos.filter((e) => e.dia_semana === dia.getUTCDay())) {
                for (let i = 0; i < ids.length; i++) {
                    if (random() < constancia[i]) {
                        await tx.run(
                            'INSERT INTO asistencia (miembro_id, evento_fijo_id, fecha, tipo_registro) VALUES (?, ?, ?, ?)',
                            [ids[i], evento.id, isoDate(dia), 'aspa'],
                        );
                    }
                }
            }
        }
    });
}

/** Crea o actualiza el usuario de demo con la contraseña pública. */
async function ensureDemoUser(db, usuario, password) {
    const hash = await hashPassword(password);
    await db.run(
        `INSERT INTO usuarios (usuario, password_hash) VALUES (?, ?)
         ON CONFLICT(usuario) DO UPDATE SET password_hash = excluded.password_hash`,
        [usuario, hash],
    );
}

module.exports = { resetDemoData, ensureDemoUser, MIEMBROS_DEMO, MAX_MIEMBROS_DEMO };
