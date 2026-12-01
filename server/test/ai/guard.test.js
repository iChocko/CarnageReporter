/**
 * Tests de ai/guard.js: límites por persona/grupo, presupuesto, interruptor
 * y persistencia, con reloj inyectado y directorio temporal.
 */

'use strict';

const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createGuard, dayKey, hashKey, RESERVE_USD } = require('../../ai/guard');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
// 2026-03-10 18:00 en CDMX (UTC-6, sin horario de verano desde 2022)
const T0 = Date.parse('2026-03-10T18:00:00-06:00');

const CFG = {
    AI_USER_LIMIT: 5, AI_USER_WINDOW_H: 3, AI_GROUP_DAILY: 100, AI_BUDGET_USD_DAY: 5, AI_BUDGET_USD_MONTH: 50,
};

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
}

/** Reloj controlable. */
function clock(start = T0) {
    const c = { t: start, now: () => c.t, advance(ms) { c.t += ms; } };
    return c;
}

function mk({ outputDir = tmpDir(), config = {}, clk = clock() } = {}) {
    const guard = createGuard({ outputDir, config: { ...CFG, ...config }, now: clk.now });
    return { guard, outputDir, clk, stateFile: path.join(outputDir, 'ai', 'state.json') };
}

/** check + begin + end (una pregunta completa). */
function ask(guard, key = 'user:a') {
    const c = guard.check(key);
    if (c.ok) { guard.begin(key); guard.end(); }
    return c;
}

// ---------------------------------------------------------------- dayKey / hashKey

test('dayKey: día calendario en CDMX, no en UTC', () => {
    assert.strictEqual(dayKey(Date.parse('2026-03-11T03:00:00Z')), '2026-03-10'); // 21:00 CDMX
    assert.strictEqual(dayKey(Date.parse('2026-03-11T05:59:59Z')), '2026-03-10'); // 23:59:59 CDMX
    assert.strictEqual(dayKey(Date.parse('2026-03-11T06:00:00Z')), '2026-03-11'); // 00:00 CDMX
});

test('hashKey: 16 hex, estable y distinto por clave', () => {
    const h = hashKey('pn:5215512345678');
    assert.match(h, /^[0-9a-f]{16}$/);
    assert.strictEqual(h, hashKey('pn:5215512345678'));
    assert.notStrictEqual(h, hashKey('pn:5215512345679'));
    assert.ok(!h.includes('5215512345678'));
});

// ---------------------------------------------------------------- límite por persona

test('límite por persona: 5 pasan, la 6ª se rechaza con user_limit y retryMin razonable', () => {
    const { guard, clk } = mk();
    for (let i = 0; i < 5; i++) {
        assert.deepStrictEqual(ask(guard), { ok: true }, `pregunta ${i + 1}`);
        clk.advance(MIN);
    }
    // t = T0 + 5 min; la más antigua entró en T0 -> libera en T0+3h -> faltan 175 min
    const r = guard.check('user:a');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'user_limit');
    assert.strictEqual(r.retryMin, 175);
});

test('límite por persona: retryMin se mide contra la pregunta MÁS ANTIGUA y baja con el tiempo', () => {
    const { guard, clk } = mk();
    for (let i = 0; i < 5; i++) { ask(guard); clk.advance(10 * MIN); }
    // preguntas en 0,10,20,30,40; ahora t=50 -> la primera libera a los 180 -> faltan 130
    assert.strictEqual(guard.check('user:a').retryMin, 130);
    clk.advance(60 * MIN);
    assert.strictEqual(guard.check('user:a').retryMin, 70);
});

test('límite por persona: retryMin sube a minutos enteros hacia arriba y nunca es < 1', () => {
    const { guard, clk } = mk();
    for (let i = 0; i < 5; i++) ask(guard);       // todas en T0
    clk.advance(3 * HOUR - 30 * 1000);            // faltan 30 s
    const r = guard.check('user:a');
    assert.strictEqual(r.reason, 'user_limit');
    assert.strictEqual(r.retryMin, 1);
});

test('límite por persona: ventana deslizante — vuelve a poder preguntar al salir la más antigua', () => {
    const { guard, clk } = mk();
    for (let i = 0; i < 5; i++) { ask(guard); clk.advance(MIN); }          // T0..T0+4m
    clk.t = T0 + 3 * HOUR - 1;                                              // 1 ms antes de que salga la 1ª
    assert.strictEqual(guard.check('user:a').reason, 'user_limit');
    clk.t = T0 + 3 * HOUR;                                                  // sale exactamente
    assert.deepStrictEqual(guard.check('user:a'), { ok: true });
    ask(guard);                                                             // y cuenta como una nueva
    clk.t = T0 + 3 * HOUR + 1;
    // quedan 4 viejas (T0+1..4m) + 1 nueva = 5 -> otra vez al tope
    assert.strictEqual(guard.check('user:a').reason, 'user_limit');
});

test('límite por persona: otra persona no se ve afectada', () => {
    const { guard } = mk();
    for (let i = 0; i < 5; i++) ask(guard, 'user:a');
    assert.strictEqual(guard.check('user:a').ok, false);
    assert.deepStrictEqual(guard.check('user:b'), { ok: true });
});

test('límite por persona: check() NO consume; solo begin() cuenta', () => {
    const { guard } = mk();
    for (let i = 0; i < 20; i++) assert.deepStrictEqual(guard.check('user:a'), { ok: true });
    assert.strictEqual(guard.stats().hoy.preguntas, 0);
});

test('límite por persona respeta AI_USER_LIMIT y AI_USER_WINDOW_H configurados', () => {
    const { guard, clk } = mk({ config: { AI_USER_LIMIT: 2, AI_USER_WINDOW_H: 1 } });
    ask(guard); ask(guard);
    const r = guard.check('user:a');
    assert.strictEqual(r.reason, 'user_limit');
    assert.strictEqual(r.retryMin, 60);
    clk.advance(HOUR);
    assert.deepStrictEqual(guard.check('user:a'), { ok: true });
});

// ---------------------------------------------------------------- notify

test('notify: true UNA sola vez por ventana y persona; otra persona recibe su propio aviso', () => {
    const { guard, clk } = mk();
    for (let i = 0; i < 5; i++) ask(guard, 'user:a');
    for (let i = 0; i < 5; i++) ask(guard, 'user:b');
    assert.strictEqual(guard.check('user:a').notify, true);
    assert.strictEqual(guard.check('user:a').notify, false);
    assert.strictEqual(guard.check('user:a').notify, false);
    assert.strictEqual(guard.check('user:b').notify, true, 'otra persona');
    assert.strictEqual(guard.check('user:b').notify, false);
    clk.advance(HOUR);
    assert.strictEqual(guard.check('user:a').notify, false, 'misma ventana todavía');
});

test('notify: vuelve a ser true cuando pasa una ventana completa', () => {
    const { guard, clk } = mk({ config: { AI_USER_LIMIT: 1, AI_USER_WINDOW_H: 3 } });
    ask(guard);
    assert.strictEqual(guard.check('user:a').notify, true);
    clk.advance(3 * HOUR - 1);
    assert.strictEqual(guard.check('user:a').notify, false);
    clk.advance(1);
    // La ventana se vació: puede preguntar (ok) y al volver al tope avisa de nuevo
    assert.deepStrictEqual(guard.check('user:a'), { ok: true });
    ask(guard);
    assert.strictEqual(guard.check('user:a').notify, true);
});

test('notify: el aviso persiste a disco (un reinicio no repite el aviso)', () => {
    const dir = tmpDir();
    const clk = clock();
    const a = createGuard({ outputDir: dir, config: CFG, now: clk.now });
    for (let i = 0; i < 5; i++) ask(a);
    assert.strictEqual(a.check('user:a').notify, true);
    const b = createGuard({ outputDir: dir, config: CFG, now: clk.now });
    const r = b.check('user:a');
    assert.strictEqual(r.reason, 'user_limit', 'el contador por persona también persiste');
    assert.strictEqual(r.notify, false);
});

test('notify: motivo "disabled" nunca notifica', () => {
    const { guard } = mk();
    guard.setEnabled(false);
    assert.deepStrictEqual(guard.check('user:a'), { ok: false, reason: 'disabled', notify: false });
});

// ---------------------------------------------------------------- límite diario del grupo (CDMX)

test('límite del grupo: a la pregunta N+1 -> group_limit, notify solo la primera vez', () => {
    const { guard } = mk({ config: { AI_GROUP_DAILY: 3, AI_USER_LIMIT: 99 } });
    for (let i = 0; i < 3; i++) assert.strictEqual(ask(guard, `u${i}`).ok, true);
    const r = guard.check('otro');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'group_limit');
    assert.strictEqual(r.notify, true);
    assert.strictEqual(guard.check('otro').notify, false);
});

test('límite del grupo: se reinicia en el siguiente día calendario de CDMX', () => {
    const clk = clock(Date.parse('2026-03-10T20:00:00-06:00'));
    const { guard } = mk({ config: { AI_GROUP_DAILY: 2, AI_USER_LIMIT: 99 }, clk });
    ask(guard, 'a'); ask(guard, 'b');
    assert.strictEqual(guard.check('c').reason, 'group_limit');
    // 00:30 CDMX del día 11 (= 06:30 UTC del 11)
    clk.t = Date.parse('2026-03-11T00:30:00-06:00');
    assert.deepStrictEqual(guard.check('c'), { ok: true });
    assert.strictEqual(guard.stats().hoy.preguntas, 0);
});

test('límite del grupo: un instante que ya es el día siguiente en UTC pero sigue siendo el mismo día en CDMX NO reinicia', () => {
    // 2026-03-10 21:00 CDMX == 2026-03-11 03:00 UTC
    const clk = clock(Date.parse('2026-03-10T15:00:00-06:00'));
    const { guard } = mk({ config: { AI_GROUP_DAILY: 2, AI_USER_LIMIT: 99 }, clk });
    ask(guard, 'a'); ask(guard, 'b');
    clk.t = Date.parse('2026-03-11T03:00:00Z');
    assert.strictEqual(new Date(clk.t).getUTCDate(), 11, 'en UTC ya es día 11');
    assert.strictEqual(dayKey(clk.t), '2026-03-10', 'en CDMX sigue siendo día 10');
    assert.strictEqual(guard.check('c').reason, 'group_limit');
    // Y el último segundo del día CDMX tampoco
    clk.t = Date.parse('2026-03-11T05:59:59Z');
    assert.strictEqual(guard.check('c').reason, 'group_limit');
    // A las 06:00 UTC (00:00 CDMX) sí
    clk.t = Date.parse('2026-03-11T06:00:00Z');
    assert.deepStrictEqual(guard.check('c'), { ok: true });
});

test('límite del grupo: el aviso se vuelve a emitir el día siguiente', () => {
    const clk = clock(Date.parse('2026-03-10T10:00:00-06:00'));
    const { guard } = mk({ config: { AI_GROUP_DAILY: 1, AI_USER_LIMIT: 99 }, clk });
    ask(guard, 'a');
    assert.strictEqual(guard.check('b').notify, true);
    assert.strictEqual(guard.check('b').notify, false);
    clk.t = Date.parse('2026-03-11T10:00:00-06:00');
    ask(guard, 'a');
    assert.strictEqual(guard.check('b').notify, true);
});

// ---------------------------------------------------------------- presupuesto y reserva

test('presupuesto diario: se alcanza con gasto real (budget_day)', () => {
    const { guard } = mk({ config: { AI_BUDGET_USD_DAY: 1, AI_USER_LIMIT: 99 } });
    guard.begin('a'); guard.addUsage({ usd: 0.5 }); guard.end();
    assert.deepStrictEqual(guard.check('a'), { ok: true });
    guard.begin('a'); guard.addUsage({ usd: 0.48 }); guard.end();
    // 0.98 + reserva 0.03 > 1
    const r = guard.check('a');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'budget_day');
    assert.strictEqual(r.notify, true);
    assert.strictEqual(guard.check('a').notify, false);
});

test('presupuesto diario: la reserva pesimista de begin() cuenta mientras la pregunta está en vuelo y se libera en end()', () => {
    // Presupuesto 0.05 con reserva 0.03: una pregunta en vuelo deja 0.03+0.03 > 0.05
    const { guard } = mk({ config: { AI_BUDGET_USD_DAY: 0.05, AI_USER_LIMIT: 99 } });
    assert.strictEqual(RESERVE_USD, 0.03);
    assert.deepStrictEqual(guard.check('a'), { ok: true });
    guard.begin('a');
    const enVuelo = guard.check('b');
    assert.strictEqual(enVuelo.ok, false);
    assert.strictEqual(enVuelo.reason, 'budget_day');
    guard.end();
    assert.deepStrictEqual(guard.check('b'), { ok: true }, 'tras end() ya no hay reserva');
});

test('presupuesto diario: dos preguntas en vuelo apartan el doble', () => {
    const { guard } = mk({ config: { AI_BUDGET_USD_DAY: 0.08, AI_USER_LIMIT: 99 } });
    assert.deepStrictEqual(guard.check('a'), { ok: true });
    guard.begin('a');
    assert.deepStrictEqual(guard.check('b'), { ok: true }, '0.03 + 0.03 <= 0.08');
    guard.begin('b');
    assert.strictEqual(guard.check('c').reason, 'budget_day', '0.06 + 0.03 > 0.08');
    guard.end();
    assert.deepStrictEqual(guard.check('c'), { ok: true });
    guard.end();
});

test('end(): llamarlo de más no deja la reserva negativa (no regala presupuesto)', () => {
    const { guard } = mk({ config: { AI_BUDGET_USD_DAY: 0.05, AI_USER_LIMIT: 99 } });
    guard.end(); guard.end(); guard.end();
    guard.begin('a');
    assert.strictEqual(guard.check('b').reason, 'budget_day', 'la reserva sigue vigente');
    guard.end();
});

test('begin/end: la reserva vuelve exactamente a 0 tras muchas preguntas (sin deriva de flotantes)', () => {
    const { guard } = mk({ config: { AI_BUDGET_USD_DAY: 0.0301, AI_USER_LIMIT: 999, AI_GROUP_DAILY: 999 } });
    for (let i = 0; i < 50; i++) { guard.begin(`u${i}`); }
    for (let i = 0; i < 50; i++) { guard.end(); }
    assert.deepStrictEqual(guard.check('z'), { ok: true });
});

test('presupuesto mensual: suma TODOS los días del mes CDMX y gana sobre el diario', () => {
    const clk = clock(Date.parse('2026-03-05T12:00:00-06:00'));
    const { guard } = mk({ config: { AI_BUDGET_USD_DAY: 100, AI_BUDGET_USD_MONTH: 1, AI_USER_LIMIT: 99 }, clk });
    guard.begin('a'); guard.addUsage({ usd: 0.6 }); guard.end();
    clk.t = Date.parse('2026-03-20T12:00:00-06:00');
    assert.deepStrictEqual(guard.check('a'), { ok: true });
    guard.begin('a'); guard.addUsage({ usd: 0.38 }); guard.end();
    const r = guard.check('a');
    assert.strictEqual(r.reason, 'budget_month');
    assert.strictEqual(r.notify, true);
});

test('presupuesto mensual: incluye la reserva pesimista en vuelo', () => {
    const { guard } = mk({ config: { AI_BUDGET_USD_MONTH: 0.05, AI_USER_LIMIT: 99 } });
    guard.begin('a');
    assert.strictEqual(guard.check('b').reason, 'budget_month');
    guard.end();
    assert.deepStrictEqual(guard.check('b'), { ok: true });
});

test('presupuesto mensual: se reinicia el primer día del mes CDMX (no UTC)', () => {
    const clk = clock(Date.parse('2026-03-15T12:00:00-06:00'));
    const { guard } = mk({ config: { AI_BUDGET_USD_MONTH: 1, AI_BUDGET_USD_DAY: 100, AI_USER_LIMIT: 99 }, clk });
    guard.begin('a'); guard.addUsage({ usd: 0.99 }); guard.end();
    // 2026-04-01 03:00 UTC = 31 de marzo 21:00 CDMX: sigue siendo marzo
    clk.t = Date.parse('2026-04-01T03:00:00Z');
    assert.strictEqual(guard.check('a').reason, 'budget_month');
    // 2026-04-01 06:00 UTC = 1 de abril 00:00 CDMX
    clk.t = Date.parse('2026-04-01T06:00:00Z');
    assert.deepStrictEqual(guard.check('a'), { ok: true });
});

test('presupuesto: con presupuesto 0 nada pasa', () => {
    const { guard } = mk({ config: { AI_BUDGET_USD_DAY: 0 } });
    assert.strictEqual(guard.check('a').reason, 'budget_day');
});

test('orden de rechazo: mes > día > grupo > persona', () => {
    const { guard } = mk({ config: { AI_BUDGET_USD_MONTH: 0.01, AI_BUDGET_USD_DAY: 0.01, AI_GROUP_DAILY: 0, AI_USER_LIMIT: 0 } });
    assert.strictEqual(guard.check('a').reason, 'budget_month');
    const g2 = mk({ config: { AI_BUDGET_USD_DAY: 0.01, AI_GROUP_DAILY: 0, AI_USER_LIMIT: 0 } }).guard;
    assert.strictEqual(g2.check('a').reason, 'budget_day');
    const g3 = mk({ config: { AI_GROUP_DAILY: 0, AI_USER_LIMIT: 0 } }).guard;
    assert.strictEqual(g3.check('a').reason, 'group_limit');
    const g4 = mk({ config: { AI_USER_LIMIT: 0 } }).guard;
    assert.strictEqual(g4.check('a').reason, 'user_limit');
});

// ---------------------------------------------------------------- addUsage / stats

test('addUsage acumula usd (redondeado a 1e-6) y tokens; ignora basura', () => {
    const { guard } = mk();
    guard.begin('a');
    guard.addUsage({ usd: 0.0123456789, inputTokens: 100, cachedTokens: 40, outputTokens: 10 });
    guard.addUsage({ usd: 0.001, inputTokens: 5, cachedTokens: 0, outputTokens: 2 });
    guard.addUsage({ usd: 'x', inputTokens: null });
    guard.addUsage(undefined);
    guard.end();
    const h = guard.stats().hoy;
    assert.strictEqual(h.usd, 0.013346);
    assert.strictEqual(h.tokensEntrada, 105);
    assert.strictEqual(h.tokensCache, 40);
    assert.strictEqual(h.tokensSalida, 12);
});

test('stats(): forma exacta y valores iniciales', () => {
    const { guard } = mk({ config: { AI_GROUP_DAILY: 77, AI_BUDGET_USD_DAY: 3, AI_BUDGET_USD_MONTH: 30 } });
    assert.deepStrictEqual(guard.stats(), {
        enabled: true,
        hoy: { preguntas: 0, limite: 77, usd: 0, presupuesto: 3, tokensEntrada: 0, tokensCache: 0, tokensSalida: 0 },
        mes: { usd: 0, presupuesto: 30 },
    });
});

test('stats(): cuenta preguntas del día y suma el mes (redondeo a 4 decimales)', () => {
    const clk = clock(Date.parse('2026-03-05T12:00:00-06:00'));
    const { guard } = mk({ clk });
    guard.begin('a'); guard.addUsage({ usd: 0.123456 }); guard.end();
    clk.t = Date.parse('2026-03-06T12:00:00-06:00');
    guard.begin('b'); guard.addUsage({ usd: 0.1 }); guard.end();
    const s = guard.stats();
    assert.strictEqual(s.hoy.preguntas, 1);
    assert.strictEqual(s.hoy.usd, 0.1);
    assert.strictEqual(s.mes.usd, 0.2235);
});

test('stats(): no contiene nada por persona', () => {
    const { guard } = mk();
    ask(guard, 'pn:5215512345678');
    const txt = JSON.stringify(guard.stats());
    assert.ok(!txt.includes('5215512345678'));
    assert.ok(!/[0-9a-f]{16}/.test(txt));
});

// ---------------------------------------------------------------- interruptor y persistencia

test('setEnabled(false) apaga (reason disabled) y setEnabled(true) vuelve a encender', () => {
    const { guard } = mk();
    assert.strictEqual(guard.isEnabled(), true);
    guard.setEnabled(false);
    assert.strictEqual(guard.isEnabled(), false);
    assert.strictEqual(guard.stats().enabled, false);
    assert.strictEqual(guard.check('a').reason, 'disabled');
    guard.setEnabled(true);
    assert.deepStrictEqual(guard.check('a'), { ok: true });
});

test('setEnabled(false) persiste: un createGuard nuevo sobre el mismo directorio sigue apagado', () => {
    const dir = tmpDir();
    const a = createGuard({ outputDir: dir, config: CFG });
    a.setEnabled(false);
    const b = createGuard({ outputDir: dir, config: CFG });
    assert.strictEqual(b.isEnabled(), false);
    assert.strictEqual(b.check('x').reason, 'disabled');
    b.setEnabled(true);
    assert.strictEqual(createGuard({ outputDir: dir, config: CFG }).isEnabled(), true);
});

test('setEnabled: valores truthy/falsy se coaccionan a booleano', () => {
    const { guard } = mk();
    guard.setEnabled(0);
    assert.strictEqual(guard.isEnabled(), false);
    guard.setEnabled('si');
    assert.strictEqual(guard.isEnabled(), true);
});

test('persistencia: contadores de persona, grupo y gasto sobreviven a un reinicio', () => {
    const dir = tmpDir();
    const clk = clock();
    const a = createGuard({ outputDir: dir, config: CFG, now: clk.now });
    for (let i = 0; i < 5; i++) { a.begin('user:a'); a.addUsage({ usd: 0.01, inputTokens: 10 }); a.end(); }
    const b = createGuard({ outputDir: dir, config: CFG, now: clk.now });
    assert.strictEqual(b.check('user:a').reason, 'user_limit');
    assert.strictEqual(b.stats().hoy.preguntas, 5);
    assert.strictEqual(b.stats().hoy.usd, 0.05);
    assert.strictEqual(b.stats().hoy.tokensEntrada, 50);
});

test('persistencia: la reserva en vuelo NO se persiste (tras un reinicio no queda "pegada")', () => {
    const dir = tmpDir();
    const cfg = { ...CFG, AI_BUDGET_USD_DAY: 0.05 };
    const a = createGuard({ outputDir: dir, config: cfg });
    a.begin('x');                       // proceso muere sin llamar end()
    const b = createGuard({ outputDir: dir, config: cfg });
    assert.deepStrictEqual(b.check('y'), { ok: true });
});

test('el archivo de estado no contiene la clave cruda de nadie, solo hashes de 16 hex', () => {
    const { guard, stateFile } = mk();
    const claves = ['pn:5215512345678', 'lid:99887766554433', 'ElShine', 'iChocko@c.us'];
    for (const k of claves) ask(guard, k);
    guard.addUsage({ usd: 0.01 });
    for (let i = 0; i < 5; i++) ask(guard, 'pn:5215512345678');
    guard.check('pn:5215512345678'); // dispara el aviso (notified)
    const raw = fs.readFileSync(stateFile, 'utf8');
    for (const k of claves) assert.ok(!raw.includes(k), `aparece la clave cruda ${k}`);
    assert.ok(!/5215512345678|99887766554433|ElShine|iChocko/.test(raw));
    const state = JSON.parse(raw);
    for (const h of Object.keys(state.users)) assert.match(h, /^[0-9a-f]{16}$/);
    for (const h of Object.keys(state.notified)) {
        assert.ok(/^(user:[0-9a-f]{16}|budget:\d{4}-\d{2}-\d{2}|group:\d{4}-\d{2}-\d{2})$/.test(h), h);
    }
    assert.ok(Object.values(state.users).every(l => l.every(t => typeof t === 'number')));
});

test('el archivo de estado se crea al primer begin() en OUTPUT_DIR/ai/state.json y es JSON válido', () => {
    const dir = tmpDir();
    const g = createGuard({ outputDir: dir, config: CFG });
    assert.ok(!fs.existsSync(path.join(dir, 'ai')), 'crear el guard no escribe nada');
    g.begin('a'); g.end();
    const file = path.join(dir, 'ai', 'state.json');
    assert.ok(fs.existsSync(file));
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(s.enabled, true);
    assert.ok(!fs.existsSync(`${file}.tmp`), 'escritura atómica: sin .tmp huérfano');
});

test('archivo de estado corrupto o ausente: arranca limpio y habilitado, sin lanzar', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'ai'), { recursive: true });
    const file = path.join(dir, 'ai', 'state.json');
    for (const contenido of ['{no es json', '', 'null', '"texto"', '42', 'true']) {
        fs.writeFileSync(file, contenido);
        const g = createGuard({ outputDir: dir, config: CFG });
        assert.strictEqual(g.isEnabled(), true, `contenido ${JSON.stringify(contenido)}`);
        assert.deepStrictEqual(g.check('a'), { ok: true });
        g.begin('a'); g.end();
        assert.strictEqual(g.stats().hoy.preguntas, 1);
    }
    const sinDir = createGuard({ outputDir: path.join(dir, 'no-existe'), config: CFG });
    assert.deepStrictEqual(sinDir.check('a'), { ok: true });
    sinDir.begin('a');   // debe crear el directorio
    assert.ok(fs.existsSync(path.join(dir, 'no-existe', 'ai', 'state.json')));
});

test('archivo de estado con campos de tipo equivocado: se normalizan', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ai', 'state.json'), JSON.stringify({ enabled: true, days: 'x', users: [1, 2], notified: 7 }));
    const g = createGuard({ outputDir: dir, config: CFG });
    assert.deepStrictEqual(g.check('a'), { ok: true });
    g.begin('a'); g.end();
    assert.strictEqual(g.stats().hoy.preguntas, 1);
});

test('archivo de estado con "users" que no son arreglos o tienen timestamps basura: se podan sin lanzar', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ai', 'state.json'), JSON.stringify({ users: { aaaa: 'no-lista', bbbb: [null, 'x', {}] } }));
    const g = createGuard({ outputDir: dir, config: CFG });
    assert.doesNotThrow(() => g.check('a'));
});

test('archivo de estado que es un ARREGLO JSON válido ([]) no debe perder el interruptor al persistir', () => {
    // `typeof [] === 'object'` pasa el chequeo del guard y las propiedades se
    // cuelgan del arreglo; JSON.stringify de un arreglo descarta propiedades
    // con nombre, así que setEnabled(false) NO se persiste.
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'ai'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ai', 'state.json'), '[]');
    const a = createGuard({ outputDir: dir, config: CFG });
    a.setEnabled(false);
    const b = createGuard({ outputDir: dir, config: CFG });
    assert.strictEqual(b.isEnabled(), false, 'el bot apagado por un admin volvió a encenderse');
});

test('poda: tras 62+ días de historial se descartan los más viejos y se conserva el mes en curso', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'ai'), { recursive: true });
    const days = {};
    for (let i = 0; i < 90; i++) {
        const d = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
        days[d] = { questions: 1, usd: 0.01, inTok: 0, cachedTok: 0, outTok: 0 };
    }
    fs.writeFileSync(path.join(dir, 'ai', 'state.json'), JSON.stringify({ enabled: true, days, users: {}, notified: {} }));
    const clk = clock(Date.parse('2026-03-31T12:00:00-06:00'));
    const g = createGuard({ outputDir: dir, config: CFG, now: clk.now });
    g.check('a');
    g.begin('a'); g.end();
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'ai', 'state.json'), 'utf8'));
    assert.ok(Object.keys(s.days).length <= 62, `quedaron ${Object.keys(s.days).length}`);
    assert.ok(!('2026-01-01' in s.days));
    assert.ok('2026-03-31' in s.days);
});

test('poda: las marcas de persona fuera de ventana se borran del archivo (no crece sin límite)', () => {
    const { guard, clk, stateFile } = mk();
    for (let i = 0; i < 20; i++) ask(guard, `u${i}`);
    assert.strictEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).users).length, 20);
    clk.advance(4 * HOUR);
    guard.check('nuevo');
    ask(guard, 'nuevo');
    assert.strictEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).users).length, 1);
});

test('PIN — la clave de persona distingue mayúsculas: "ElShine" y "elshine" tienen contadores separados', () => {
    // La normalización de identidad es responsabilidad del llamador (ai/index.js).
    const { guard } = mk();
    for (let i = 0; i < 5; i++) ask(guard, 'ElShine');
    assert.strictEqual(guard.check('ElShine').reason, 'user_limit');
    assert.deepStrictEqual(guard.check('elshine'), { ok: true });
});

test('skipDaily (admin): se salta el tope diario y el del grupo, pero no el mensual ni su cupo', () => {
    const { guard } = mk({ config: { AI_BUDGET_USD_DAY: 1, AI_BUDGET_USD_MONTH: 2, AI_GROUP_DAILY: 1, AI_USER_LIMIT: 2 } });
    guard.begin('a'); guard.addUsage({ usd: 0.99 }); guard.end();
    assert.strictEqual(guard.check('b').reason, 'budget_day');
    assert.deepStrictEqual(guard.check('admin', { skipDaily: true }), { ok: true });
    guard.begin('admin'); guard.addUsage({ usd: 0.5 }); guard.end();
    guard.begin('admin'); guard.addUsage({ usd: 0.1 }); guard.end();
    assert.strictEqual(guard.check('admin', { skipDaily: true, limitFactor: 2 }).ok, true);
    assert.strictEqual(guard.check('admin', { skipDaily: true }).reason, 'user_limit');
    guard.begin('admin'); guard.addUsage({ usd: 0.4 }); guard.end();
    assert.strictEqual(guard.check('admin', { skipDaily: true, limitFactor: 5 }).reason, 'budget_month');
});
