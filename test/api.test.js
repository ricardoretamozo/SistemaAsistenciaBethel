const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { openDatabase } = require('../src/db');
const { ensureAdmin } = require('../src/auth');
const { createApp } = require('../src/app');

const ADMIN = { usuario: 'admin', password: 'clave-de-prueba-123' };
const FIRMA = 'data:image/png;base64,iVBORw0KGgo=';

async function setup(opts = {}) {
    const db = await openDatabase(':memory:');
    await ensureAdmin(db, ADMIN.usuario, ADMIN.password);
    const app = createApp({ db, sessionSecret: 'secreto-de-prueba', ...opts });
    return { db, app };
}

async function login(app) {
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send(ADMIN).expect(200);
    return agent;
}

describe('autenticación', () => {
    let ctx;
    before(async () => (ctx = await setup({ loginMaxAttempts: 3 })));
    after(() => ctx.db.close());

    test('la API rechaza peticiones sin sesión', async () => {
        for (const path of ['/api/miembros', '/api/eventos_fijos', '/api/auth/me', '/api/reportes/semana']) {
            await request(ctx.app).get(path).expect(401);
        }
        await request(ctx.app).post('/api/miembros').send({ nombre: 'X', apellido: 'Y' }).expect(401);
    });

    test('la página de login es pública', async () => {
        const res = await request(ctx.app).get('/').expect(200);
        assert.match(res.text, /id="login-screen"/);
    });

    test('login correcto crea una cookie httpOnly y SameSite=Strict', async () => {
        const res = await request(ctx.app).post('/api/auth/login').send(ADMIN).expect(200);
        assert.equal(res.body.usuario, 'admin');
        const cookie = res.headers['set-cookie'][0];
        assert.match(cookie, /^bethel_sid=/);
        assert.match(cookie, /HttpOnly/);
        assert.match(cookie, /SameSite=Strict/);
    });

    test('el usuario no distingue mayúsculas', async () => {
        await request(ctx.app).post('/api/auth/login').send({ ...ADMIN, usuario: 'ADMIN' }).expect(200);
    });

    test('/api/auth/me devuelve el usuario con sesión', async () => {
        const agent = await login(ctx.app);
        const res = await agent.get('/api/auth/me').expect(200);
        assert.deepEqual(res.body, { usuario: 'admin' });
    });

    test('una cookie alterada no sirve', async () => {
        const res = await request(ctx.app).post('/api/auth/login').send(ADMIN);
        const token = res.headers['set-cookie'][0].split(';')[0].split('=')[1];
        const [payload] = token.split('.');
        const forged = Buffer.from(JSON.stringify({ uid: 1, exp: Date.now() + 1e9 })).toString('base64url');
        assert.notEqual(forged, payload);
        await request(ctx.app).get('/api/auth/me').set('Cookie', `bethel_sid=${forged}.firma-falsa`).expect(401);
    });

    test('logout borra la cookie', async () => {
        const agent = await login(ctx.app);
        await agent.post('/api/auth/logout').expect(200);
        await agent.get('/api/auth/me').expect(401);
    });

    test('contraseña incorrecta devuelve 401 y se limita por IP', async () => {
        for (let i = 0; i < 3; i++) {
            await request(ctx.app).post('/api/auth/login').send({ ...ADMIN, password: 'mala' }).expect(401);
        }
        await request(ctx.app).post('/api/auth/login').send({ ...ADMIN, password: 'mala' }).expect(429);
    });

    test('faltan credenciales devuelve 400', async () => {
        const fresh = await setup();
        await request(fresh.app).post('/api/auth/login').send({ usuario: 'admin' }).expect(400);
        await fresh.db.close();
    });
});

describe('miembros', () => {
    let ctx, agent;
    before(async () => {
        ctx = await setup();
        agent = await login(ctx.app);
    });
    after(() => ctx.db.close());

    test('crea y lista miembros ordenados por apellido', async () => {
        await agent.post('/api/miembros').send({ nombre: 'Lucía', apellido: 'Zapata' }).expect(201);
        const res = await agent.post('/api/miembros').send({ nombre: '  Ana  María ', apellido: 'Alarcón' }).expect(201);
        assert.equal(res.body.nombre, 'Ana María');
        const list = await agent.get('/api/miembros').expect(200);
        assert.deepEqual(
            list.body.map((m) => m.apellido),
            ['Alarcón', 'Zapata'],
        );
    });

    test('valida nombre y apellido', async () => {
        await agent.post('/api/miembros').send({ nombre: '', apellido: 'X' }).expect(400);
        await agent.post('/api/miembros').send({ nombre: 'X' }).expect(400);
        await agent.post('/api/miembros').send({ nombre: 'X'.repeat(81), apellido: 'Y' }).expect(400);
    });

    test('guarda texto con HTML tal cual (el frontend lo escapa)', async () => {
        const res = await agent.post('/api/miembros').send({ nombre: '<img src=x onerror=alert(1)>', apellido: 'Test' }).expect(201);
        assert.equal(res.body.nombre, '<img src=x onerror=alert(1)>');
    });

    test('JSON inválido devuelve 400', async () => {
        await agent.post('/api/miembros').set('Content-Type', 'application/json').send('{malo').expect(400);
    });
});

describe('asistencia y reportes', () => {
    let ctx, agent, ana, luis;
    const fecha = '2026-12-13'; // domingo

    before(async () => {
        ctx = await setup();
        agent = await login(ctx.app);
        ana = (await agent.post('/api/miembros').send({ nombre: 'Ana', apellido: 'Pérez' })).body;
        luis = (await agent.post('/api/miembros').send({ nombre: 'Luis', apellido: 'Quispe' })).body;
    });
    after(() => ctx.db.close());

    test('hay eventos fijos por defecto', async () => {
        const res = await agent.get('/api/eventos_fijos').expect(200);
        assert.equal(res.body.length, 5);
        assert.equal(res.body[0].dia_semana, 0);
    });

    test('guarda aspa y firma, y las devuelve', async () => {
        await agent
            .post('/api/asistencia')
            .send({
                evento_fijo_id: 1,
                fecha,
                registros: [
                    { miembro_id: ana.id, tipo_registro: 'aspa' },
                    { miembro_id: luis.id, tipo_registro: 'firma', firma_base64: FIRMA },
                ],
            })
            .expect(200);

        const res = await agent.get(`/api/asistencia/1/${fecha}`).expect(200);
        const porId = Object.fromEntries(res.body.map((r) => [r.miembro_id, r]));
        assert.equal(porId[ana.id].tipo_registro, 'aspa');
        assert.equal(porId[luis.id].tipo_registro, 'firma');
        assert.equal(porId[luis.id].firma_base64, FIRMA);
    });

    test('guardar de nuevo reemplaza la lista (quitar asistencia funciona)', async () => {
        await agent
            .post('/api/asistencia')
            .send({ evento_fijo_id: 1, fecha, registros: [{ miembro_id: ana.id, tipo_registro: 'aspa' }] })
            .expect(200);
        const res = await agent.get(`/api/asistencia/1/${fecha}`).expect(200);
        const luisRow = res.body.find((r) => r.miembro_id === luis.id);
        assert.equal(luisRow.tipo_registro, null);
    });

    test('rechaza datos inválidos', async () => {
        const base = { evento_fijo_id: 1, fecha, registros: [] };
        await agent.post('/api/asistencia').send({ ...base, fecha: '2026-02-30' }).expect(400);
        await agent.post('/api/asistencia').send({ ...base, evento_fijo_id: 'x' }).expect(400);
        await agent.post('/api/asistencia').send({ ...base, registros: 'no' }).expect(400);
        await agent
            .post('/api/asistencia')
            .send({ ...base, registros: [{ miembro_id: ana.id, tipo_registro: 'otro' }] })
            .expect(400);
        await agent
            .post('/api/asistencia')
            .send({ ...base, registros: [{ miembro_id: ana.id, tipo_registro: 'firma', firma_base64: 'javascript:alert(1)' }] })
            .expect(400);
        await agent.post('/api/asistencia').send({ ...base, evento_fijo_id: 999 }).expect(404);
        await agent
            .post('/api/asistencia')
            .send({ ...base, registros: [{ miembro_id: 999, tipo_registro: 'aspa' }] })
            .expect(400);
        await agent.get('/api/asistencia/1/hoy').expect(400);
    });

    test('un error dentro de la transacción no deja datos a medias', async () => {
        await agent
            .post('/api/asistencia')
            .send({
                evento_fijo_id: 2,
                fecha,
                registros: [
                    { miembro_id: ana.id, tipo_registro: 'aspa' },
                    { miembro_id: 999, tipo_registro: 'aspa' },
                ],
            })
            .expect(400);
        const res = await agent.get(`/api/asistencia/2/${fecha}`).expect(200);
        assert.ok(res.body.every((r) => r.tipo_registro === null));
    });

    test('peticiones simultáneas no chocan', async () => {
        const reqs = [2, 3].map((evento) =>
            agent
                .post('/api/asistencia')
                .send({ evento_fijo_id: evento, fecha, registros: [{ miembro_id: luis.id, tipo_registro: 'aspa' }] }),
        );
        const results = await Promise.all(reqs);
        results.forEach((r) => assert.equal(r.status, 200));
    });

    test('DELETE quita una asistencia', async () => {
        const res = await agent.delete(`/api/asistencia/3/${fecha}/${luis.id}`).expect(200);
        assert.equal(res.body.deleted, true);
    });

    test('reporte semanal devuelve asistencias del rango', async () => {
        const res = await agent
            .get('/api/reportes/semana')
            .query({ fecha_inicio: '2026-12-07', fecha_fin: '2026-12-13' })
            .expect(200);
        assert.ok(res.body.length >= 2);
        assert.ok(res.body.every((r) => r.fecha >= '2026-12-07' && r.fecha <= '2026-12-13'));
        assert.ok(res.body[0].evento_nombre);

        await agent.get('/api/reportes/semana').query({ fecha_inicio: 'x', fecha_fin: '2026-12-13' }).expect(400);
    });
});

describe('cabeceras de seguridad', () => {
    test('envía CSP y no expone X-Powered-By', async () => {
        const ctx = await setup();
        const res = await request(ctx.app).get('/healthz').expect(200);
        assert.ok(res.headers['content-security-policy']);
        assert.equal(res.headers['x-powered-by'], undefined);
        await ctx.db.close();
    });
});

describe('modo demo', () => {
    const { resetDemoData, ensureDemoUser, MIEMBROS_DEMO } = require('../src/demo');

    test('carga miembros ficticios y asistencia de semanas anteriores', async () => {
        const db = await openDatabase(':memory:');
        await resetDemoData(db, { today: new Date(2026, 11, 13) });
        const { count } = await db.get('SELECT COUNT(*) AS count FROM miembros');
        assert.equal(count, MIEMBROS_DEMO.length);
        const asis = await db.all('SELECT DISTINCT fecha FROM asistencia ORDER BY fecha');
        assert.ok(asis.length > 0);
        assert.ok(asis.every((r) => r.fecha < '2026-12-13'));

        // Reiniciar borra lo que agregaron los visitantes.
        await db.run("INSERT INTO miembros (nombre, apellido) VALUES ('Visita', 'Temporal')");
        await resetDemoData(db, { today: new Date(2026, 11, 13) });
        assert.equal((await db.get('SELECT COUNT(*) AS count FROM miembros')).count, MIEMBROS_DEMO.length);
        await db.close();
    });

    test('expone credenciales demo y limita miembros', async () => {
        const db = await openDatabase(':memory:');
        await ensureDemoUser(db, 'demo', 'demo1234');
        await ensureDemoUser(db, 'demo', 'demo1234'); // idempotente
        const app = createApp({
            db,
            sessionSecret: 's',
            demo: { usuario: 'demo', password: 'demo1234', nota: 'x', maxMiembros: 1 },
        });
        const info = await request(app).get('/demo.json').expect(200);
        assert.equal(info.body.usuario, 'demo');

        const agent = request.agent(app);
        await agent.post('/api/auth/login').send({ usuario: 'demo', password: 'demo1234' }).expect(200);
        await agent.post('/api/miembros').send({ nombre: 'A', apellido: 'B' }).expect(201);
        await agent.post('/api/miembros').send({ nombre: 'C', apellido: 'D' }).expect(403);
        await db.close();
    });

    test('sin modo demo, /demo.json no existe', async () => {
        const ctx = await setup();
        await request(ctx.app).get('/demo.json').expect(404);
        await ctx.db.close();
    });
});
