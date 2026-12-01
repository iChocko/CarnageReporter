/**
 * Tests de utils/statsExtra.js: filtro por periodo, rachas y stats por mapa.
 */

'use strict';

const { test } = require('node:test');
const assert = require('assert');

const { filterByPeriod, resolvePeriod, cdmxDayStart, cdmxOffsetMs, parseYMD, computeStreaks, computeMapStats, PERIODOS } = require('../../utils/statsExtra');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = Date.parse('2026-11-30T20:00:00Z');

let seq = 0;
/** Partida 2v2 mínima: Ana+Beto (equipo 0) vs Cris+Dani (equipo 1). */
function game({ ts, a = 30, b = 20, map = 'Guardian', id, players } = {}) {
    return {
        game_unique_id: id || `g${++seq}`,
        map_name: map,
        timestamp: new Date(ts).toISOString(),
        players: players || [
            { gamertag: 'Ana', team_id: 0, score: a, kills: 10, deaths: 5, assists: 2 },
            { gamertag: 'Beto', team_id: 0, score: 0, kills: 8, deaths: 6, assists: 1 },
            { gamertag: 'Cris', team_id: 1, score: b, kills: 6, deaths: 9, assists: 0 },
            { gamertag: 'Dani', team_id: 1, score: 0, kills: 4, deaths: 10, assists: 3 },
        ],
    };
}

const snapshot = x => structuredClone(x);

// ---------------------------------------------------------------- filterByPeriod

test('filterByPeriod: PERIODOS expone los ocho periodos', () => {
    assert.deepStrictEqual(PERIODOS, ['todo', 'hoy', 'ayer', 'semana', 'mes', 'ultima_sesion', 'dias', 'rango']);
});

test('filterByPeriod todo: devuelve una COPIA con todas las partidas', () => {
    const games = [game({ ts: NOW - DAY }), game({ ts: NOW - 90 * DAY })];
    const out = filterByPeriod(games, 'todo', NOW);
    assert.deepStrictEqual(out, games);
    assert.notStrictEqual(out, games, 'no debe devolver la misma referencia (es la del cache)');
    out.pop();
    assert.strictEqual(games.length, 2, 'mutar el resultado no debe tocar el original');
});

test('filterByPeriod: periodo desconocido o undefined se comporta como todo', () => {
    const games = [game({ ts: NOW - DAY }), game({ ts: NOW - 90 * DAY })];
    // 'ayer' ya es un periodo válido; se prueba con nombres que no existen.
    assert.strictEqual(filterByPeriod(games, 'siglo', NOW).length, 2);
    assert.strictEqual(filterByPeriod(games, '__proto__', NOW).length, 2);
    assert.strictEqual(filterByPeriod(games, undefined, NOW).length, 2);
});

test('filterByPeriod semana: ventana móvil de 7 días, borde inclusivo', () => {
    const dentro = game({ ts: NOW - 6 * DAY, id: 'dentro' });
    const borde = game({ ts: NOW - 7 * DAY, id: 'borde' });
    const fuera = game({ ts: NOW - 7 * DAY - 1, id: 'fuera' });
    const out = filterByPeriod([dentro, borde, fuera], 'semana', NOW);
    assert.deepStrictEqual(out.map(g => g.game_unique_id), ['dentro', 'borde']);
});

test('filterByPeriod mes: ventana móvil de 30 días, borde inclusivo', () => {
    const dentro = game({ ts: NOW - 29 * DAY, id: 'dentro' });
    const borde = game({ ts: NOW - 30 * DAY, id: 'borde' });
    const fuera = game({ ts: NOW - 31 * DAY, id: 'fuera' });
    const out = filterByPeriod([dentro, borde, fuera], 'mes', NOW);
    assert.deepStrictEqual(out.map(g => g.game_unique_id), ['dentro', 'borde']);
});

test('filterByPeriod mes/semana: conserva el orden original (reciente -> antiguo)', () => {
    const games = [
        game({ ts: NOW - 1 * DAY, id: 'c' }),
        game({ ts: NOW - 2 * DAY, id: 'b' }),
        game({ ts: NOW - 3 * DAY, id: 'a' }),
    ];
    assert.deepStrictEqual(filterByPeriod(games, 'semana', NOW).map(g => g.game_unique_id), ['c', 'b', 'a']);
});

test('filterByPeriod mes/semana: una partida con timestamp inválido queda fuera, sin lanzar', () => {
    const rota = { ...game({ ts: NOW }), timestamp: 'no-es-fecha' };
    const sinTs = { ...game({ ts: NOW }), timestamp: undefined };
    assert.deepStrictEqual(filterByPeriod([rota, sinTs], 'semana', NOW), []);
});

test('filterByPeriod ultima_sesion: solo la última cadena de partidas (huecos < 150 min)', () => {
    const t0 = NOW - 3 * DAY;
    const t1 = NOW - 2 * 60 * MIN; // hace 2 h
    const games = [
        // Orden del cache: reciente -> antiguo
        game({ ts: t1 + 40 * MIN, id: 's2-c' }),
        game({ ts: t1 + 20 * MIN, id: 's2-b' }),
        game({ ts: t1, id: 's2-a' }),
        game({ ts: t0 + 30 * MIN, id: 's1-b' }),
        game({ ts: t0, id: 's1-a' }),
    ];
    const out = filterByPeriod(games, 'ultima_sesion', NOW);
    assert.deepStrictEqual(out.map(g => g.game_unique_id), ['s2-c', 's2-b', 's2-a']);
});

test('filterByPeriod ultima_sesion: cruza la medianoche (misma noche, dos fechas)', () => {
    const base = Date.parse('2026-11-28T23:30:00Z');
    const games = [
        game({ ts: base + 100 * MIN, id: 'c' }), // 29 nov
        game({ ts: base + 50 * MIN, id: 'b' }),
        game({ ts: base, id: 'a' }),             // 28 nov
        game({ ts: base - 5 * DAY, id: 'vieja' }),
    ];
    const out = filterByPeriod(games, 'ultima_sesion', NOW);
    assert.deepStrictEqual(out.map(g => g.game_unique_id).sort(), ['a', 'b', 'c']);
});

test('filterByPeriod ultima_sesion: hueco de 149 min une, de 151 min separa', () => {
    const t = NOW - 10 * DAY;
    const unidas = [game({ ts: t + 149 * MIN, id: 'dos' }), game({ ts: t, id: 'uno' })];
    assert.strictEqual(filterByPeriod(unidas, 'ultima_sesion', NOW).length, 2);
    const separadas = [game({ ts: t + 151 * MIN, id: 'dos' }), game({ ts: t, id: 'uno' })];
    assert.deepStrictEqual(filterByPeriod(separadas, 'ultima_sesion', NOW).map(g => g.game_unique_id), ['dos']);
});

test('filterByPeriod ultima_sesion: hueco de EXACTAMENTE 150 min sigue siendo la misma sesión (se documenta)', () => {
    // sessions.js usa `>` (no `>=`): 150 min exactos aún une. El encabezado dice "< 150".
    const t = NOW - 10 * DAY;
    const games = [game({ ts: t + 150 * MIN, id: 'dos' }), game({ ts: t, id: 'uno' })];
    assert.strictEqual(filterByPeriod(games, 'ultima_sesion', NOW).length, 2);
});

test('filterByPeriod ultima_sesion: no depende de `now` (una sesión de hace meses sigue siendo la última)', () => {
    const games = [game({ ts: NOW - 200 * DAY, id: 'a' })];
    assert.strictEqual(filterByPeriod(games, 'ultima_sesion', NOW).length, 1);
});

test('filterByPeriod ultima_sesion: orden de entrada arbitrario, salida en el orden de entrada', () => {
    const t = NOW - 60 * MIN;
    const games = [
        game({ ts: t, id: 'a' }),
        game({ ts: t + 40 * MIN, id: 'c' }),
        game({ ts: t + 20 * MIN, id: 'b' }),
    ];
    assert.deepStrictEqual(filterByPeriod(games, 'ultima_sesion', NOW).map(g => g.game_unique_id), ['a', 'c', 'b']);
});

test('filterByPeriod: arreglo vacío -> vacío en todos los periodos', () => {
    for (const p of PERIODOS) assert.deepStrictEqual(filterByPeriod([], p, NOW), [], p);
});

test('filterByPeriod: sin `now` usa Date.now()', () => {
    const reciente = game({ ts: Date.now() - DAY, id: 'r' });
    const vieja = game({ ts: Date.now() - 40 * DAY, id: 'v' });
    assert.deepStrictEqual(filterByPeriod([reciente, vieja], 'mes').map(g => g.game_unique_id), ['r']);
});

test('filterByPeriod NO muta el arreglo de entrada ni sus partidas (todos los periodos)', () => {
    const games = [
        game({ ts: NOW - 1 * DAY }), game({ ts: NOW - 2 * DAY }),
        game({ ts: NOW - 20 * DAY }), game({ ts: NOW - 80 * DAY }),
    ];
    const antes = snapshot(games);
    const ref = [...games];
    for (const p of PERIODOS) {
        filterByPeriod(games, p, NOW);
        assert.deepStrictEqual(games, antes, `mutó con ${p}`);
        assert.ok(games.every((g, i) => g === ref[i]), `reordenó con ${p}`);
    }
});

test('filterByPeriod ultima_sesion: PIN — sin game_unique_id (nunca pasa con datos de Supabase) casa con todas las sesiones', () => {
    // El Set de ids contiene `undefined` y filtra por id: devuelve ambas sesiones.
    // Defendible (el id es llave primaria), pero es un modo de fallo silencioso.
    const t = NOW - 10 * DAY;
    const sinId = ts => { const g = game({ ts }); delete g.game_unique_id; return g; };
    const games = [sinId(t + 500 * MIN), sinId(t)];
    assert.strictEqual(filterByPeriod(games, 'ultima_sesion', NOW).length, 2);
});

// ---------------------------------------------------------------- computeStreaks

/** Partidas en orden cronológico dado por una cadena de resultados de Ana: W/L/D. */
function seriesDeAna(resultados, { reciente = true } = {}) {
    const t0 = NOW - 100 * DAY;
    const games = resultados.map((r, i) => game({
        ts: t0 + i * 10 * MIN,
        a: r === 'W' ? 30 : (r === 'L' ? 10 : 20),
        b: 20,
    }));
    return reciente ? games.reverse() : games;
}

test('computeStreaks: racha actual de victorias', () => {
    const r = computeStreaks(seriesDeAna(['L', 'W', 'W', 'W']), 'Ana');
    assert.deepStrictEqual(r, { actual: { tipo: 'V', n: 3 }, mejorV: 3, peorD: 1 });
});

test('computeStreaks: racha actual de derrotas', () => {
    const r = computeStreaks(seriesDeAna(['W', 'W', 'L', 'L']), 'Ana');
    assert.deepStrictEqual(r, { actual: { tipo: 'D', n: 2 }, mejorV: 2, peorD: 2 });
});

test('computeStreaks: un empate corta la racha actual', () => {
    // W W D W -> la racha actual es 1 (no 3) y la mejor es 2
    const r = computeStreaks(seriesDeAna(['W', 'W', 'D', 'W']), 'Ana');
    assert.strictEqual(r.actual.tipo, 'V');
    assert.strictEqual(r.actual.n, 1);
    assert.strictEqual(r.mejorV, 2);
});

test('computeStreaks: si la última partida fue empate no hay racha actual', () => {
    const r = computeStreaks(seriesDeAna(['W', 'W', 'D']), 'Ana');
    assert.deepStrictEqual(r.actual, { tipo: null, n: 0 });
    assert.strictEqual(r.mejorV, 2);
});

test('computeStreaks: un empate también corta la peor racha de derrotas', () => {
    const r = computeStreaks(seriesDeAna(['L', 'L', 'D', 'L']), 'Ana');
    assert.strictEqual(r.peorD, 2);
    assert.deepStrictEqual(r.actual, { tipo: 'D', n: 1 });
});

test('computeStreaks: mejor y peor rachas históricas independientes de la actual', () => {
    const r = computeStreaks(seriesDeAna(['W', 'W', 'W', 'W', 'L', 'L', 'L', 'W']), 'Ana');
    assert.strictEqual(r.mejorV, 4);
    assert.strictEqual(r.peorD, 3);
    assert.deepStrictEqual(r.actual, { tipo: 'V', n: 1 });
});

test('computeStreaks: no importa el orden de entrada (cronológico u reciente->antiguo)', () => {
    const res = ['W', 'L', 'L', 'W', 'W', 'W'];
    const a = computeStreaks(seriesDeAna(res, { reciente: true }), 'Ana');
    const b = computeStreaks(seriesDeAna(res, { reciente: false }), 'Ana');
    assert.deepStrictEqual(a, b);
    assert.deepStrictEqual(a.actual, { tipo: 'V', n: 3 });
});

test('computeStreaks: gamertag insensible a mayúsculas', () => {
    const games = seriesDeAna(['W', 'W']);
    assert.deepStrictEqual(computeStreaks(games, 'ANA'), computeStreaks(games, 'ana'));
    assert.strictEqual(computeStreaks(games, 'aNa').actual.n, 2);
});

test('computeStreaks: el jugador del rival cuenta sus propias derrotas', () => {
    const r = computeStreaks(seriesDeAna(['W', 'W', 'W']), 'Cris');
    assert.deepStrictEqual(r, { actual: { tipo: 'D', n: 3 }, mejorV: 0, peorD: 3 });
});

test('computeStreaks: jugador ausente -> sin rachas', () => {
    const r = computeStreaks(seriesDeAna(['W', 'W']), 'Fantasma');
    assert.deepStrictEqual(r, { actual: { tipo: null, n: 0 }, mejorV: 0, peorD: 0 });
});

test('computeStreaks: sin partidas, gamertag vacío/null -> sin rachas y sin lanzar', () => {
    const vacio = { actual: { tipo: null, n: 0 }, mejorV: 0, peorD: 0 };
    assert.deepStrictEqual(computeStreaks([], 'Ana'), vacio);
    assert.deepStrictEqual(computeStreaks(seriesDeAna(['W']), ''), vacio);
    assert.deepStrictEqual(computeStreaks(seriesDeAna(['W']), null), vacio);
});

test('computeStreaks: las partidas donde el jugador no estuvo no rompen la racha', () => {
    const t0 = NOW - 50 * DAY;
    const ajena = ts => game({ ts, players: [
        { gamertag: 'X', team_id: 0, score: 5, kills: 1, deaths: 1, assists: 0 },
        { gamertag: 'Y', team_id: 1, score: 9, kills: 1, deaths: 1, assists: 0 },
    ] });
    const games = [
        game({ ts: t0 + 30 * MIN }), ajena(t0 + 20 * MIN), game({ ts: t0 + 10 * MIN }), ajena(t0 + 5 * MIN),
    ];
    assert.deepStrictEqual(computeStreaks(games, 'Ana').actual, { tipo: 'V', n: 2 });
});

test('computeStreaks NO muta ni reordena el arreglo de entrada', () => {
    const games = seriesDeAna(['W', 'L', 'W', 'W']);
    const antes = snapshot(games);
    const ref = [...games];
    computeStreaks(games, 'Ana');
    assert.deepStrictEqual(games, antes);
    assert.ok(games.every((g, i) => g === ref[i]));
});

// ---------------------------------------------------------------- computeMapStats

test('computeMapStats: agrega por mapa V/D/E, kills, deaths y kd', () => {
    const t = NOW - 5 * DAY;
    const games = [
        game({ ts: t + 1, map: 'Guardian', a: 30, b: 20 }),   // V
        game({ ts: t + 2, map: 'Guardian', a: 10, b: 20 }),   // D
        game({ ts: t + 3, map: 'Guardian', a: 20, b: 20 }),   // E
        game({ ts: t + 4, map: 'Narrows', a: 30, b: 20 }),    // V
    ];
    const out = computeMapStats(games, 'Ana');
    assert.deepStrictEqual(out, [
        { mapa: 'Guardian', pj: 3, v: 1, d: 1, e: 1, kills: 30, deaths: 15, kd: 2 },
        { mapa: 'Narrows', pj: 1, v: 1, d: 0, e: 0, kills: 10, deaths: 5, kd: 2 },
    ]);
});

test('computeMapStats: kd redondeado a 2 decimales y, sin muertes, igual a las kills', () => {
    const mk = (ts, kills, deaths) => game({ ts, map: 'M', players: [
        { gamertag: 'Ana', team_id: 0, score: 30, kills, deaths, assists: 0 },
        { gamertag: 'Cris', team_id: 1, score: 10, kills: 1, deaths: 1, assists: 0 },
    ] });
    assert.strictEqual(computeMapStats([mk(1, 10, 3)], 'Ana')[0].kd, 3.33);
    assert.strictEqual(computeMapStats([mk(1, 7, 0)], 'Ana')[0].kd, 7);
});

test('computeMapStats: orden por partidas jugadas desc y luego nombre del mapa', () => {
    const t = NOW - DAY;
    const games = [
        game({ ts: t + 1, map: 'Zanzibar' }), game({ ts: t + 2, map: 'Citadel' }),
        game({ ts: t + 3, map: 'Zanzibar' }), game({ ts: t + 4, map: 'Amplified' }),
    ];
    assert.deepStrictEqual(computeMapStats(games, 'Ana').map(m => m.mapa), ['Zanzibar', 'Amplified', 'Citadel']);
});

test('computeMapStats: mapa vacío/undefined -> "Mapa desconocido"', () => {
    const t = NOW - DAY;
    const out = computeMapStats([game({ ts: t, map: '' }), game({ ts: t + 1, map: null })], 'Ana');
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].mapa, 'Mapa desconocido');
    assert.strictEqual(out[0].pj, 2);
});

test('computeMapStats: gamertag insensible a mayúsculas, ausente -> []', () => {
    const games = [game({ ts: NOW - DAY })];
    assert.strictEqual(computeMapStats(games, 'ANA')[0].pj, 1);
    assert.deepStrictEqual(computeMapStats(games, 'Nadie'), []);
    assert.deepStrictEqual(computeMapStats([], 'Ana'), []);
});

test('computeMapStats: kills/deaths no numéricos cuentan como 0', () => {
    const g = game({ ts: NOW - DAY, players: [
        { gamertag: 'Ana', team_id: 0, score: 5, kills: null, deaths: 'x', assists: 0 },
        { gamertag: 'Cris', team_id: 1, score: 1, kills: 1, deaths: 1, assists: 0 },
    ] });
    const [m] = computeMapStats([g], 'Ana');
    assert.strictEqual(m.kills, 0);
    assert.strictEqual(m.deaths, 0);
    assert.strictEqual(m.kd, 0);
});

test('computeMapStats NO muta la entrada', () => {
    const games = [game({ ts: NOW - DAY, map: 'B' }), game({ ts: NOW - 2 * DAY, map: 'A' })];
    const antes = snapshot(games);
    computeMapStats(games, 'Ana');
    assert.deepStrictEqual(games, antes);
});

// ---------------------------------------------------------------- resolvePeriod (CDMX)

const at = iso => Date.parse(iso);
const ids = (pr, games) => pr.filter(games).map(g => g.game_unique_id);

test('cdmxOffsetMs: -6 h hoy (sin horario de verano desde 2022) y -5 h en un verano viejo', () => {
    assert.strictEqual(cdmxOffsetMs(at('2026-12-01T05:30:00Z')), -6 * 3600e3);
    assert.strictEqual(cdmxOffsetMs(at('2026-07-01T12:00:00Z')), -6 * 3600e3);
    assert.strictEqual(cdmxOffsetMs(at('2015-07-01T12:00:00Z')), -5 * 3600e3);
});

test('cdmxDayStart: medianoche CDMX en UTC (06:00Z hoy; 05:00Z con el horario de verano de 2015)', () => {
    assert.strictEqual(new Date(cdmxDayStart(2026, 11, 30)).toISOString(), '2026-11-30T06:00:00.000Z');
    assert.strictEqual(new Date(cdmxDayStart(2026, 12, 31)).toISOString(), '2026-12-31T06:00:00.000Z');
    assert.strictEqual(new Date(cdmxDayStart(2015, 7, 1)).toISOString(), '2015-07-01T05:00:00.000Z');
});

test('parseYMD: estricto (formato y fecha real de calendario)', () => {
    assert.deepStrictEqual(parseYMD('2026-11-25'), { y: 2026, m: 11, d: 25 });
    assert.deepStrictEqual(parseYMD(' 2024-02-29 '), { y: 2024, m: 2, d: 29 }, 'bisiesto');
    for (const bad of ['2026-02-30', '2025-02-29', '2026-13-01', '2026-00-10', '26-11-25', '2026/11/25', '2026-1-5', '25/11/2026',
        'ayer', '', null, undefined, 20261125, {}, ['2026-11-25'], '2026-11-25T00:00', '1999-12-31', '2101-01-01']) {
        assert.strictEqual(parseYMD(bad), null, JSON.stringify(bad));
    }
});

test('resolvePeriod hoy/ayer: días de calendario CDMX; a las 05:30 UTC todavía es "ayer" en CDMX', () => {
    // 2026-12-01T05:30Z = 2026-11-30 23:30 en CDMX: "hoy" es el 30 de noviembre.
    const now = at('2026-12-01T05:30:00Z');
    const games = [
        game({ ts: at('2026-12-01T05:29:00Z'), id: 'hoy-2329' }),
        game({ ts: at('2026-11-30T06:00:00Z'), id: 'hoy-0000' }),
        game({ ts: at('2026-11-30T05:59:59Z'), id: 'ayer-2359' }),
        game({ ts: at('2026-11-29T06:00:00Z'), id: 'ayer-0000' }),
        game({ ts: at('2026-11-29T05:59:00Z'), id: 'antier' }),
    ];
    const hoy = resolvePeriod({ periodo: 'hoy' }, now);
    assert.strictEqual(hoy.periodo, 'hoy');
    assert.strictEqual(hoy.label, 'hoy (2026-11-30)');
    assert.deepStrictEqual(ids(hoy, games), ['hoy-2329', 'hoy-0000']);
    const ayer = resolvePeriod({ periodo: 'ayer' }, now);
    assert.strictEqual(ayer.label, 'ayer (2026-11-29)');
    assert.deepStrictEqual(ids(ayer, games), ['ayer-2359', 'ayer-0000']);
    // Cinco minutos después de la medianoche CDMX ya es otro día.
    const despues = at('2026-12-01T06:05:00Z');
    assert.strictEqual(resolvePeriod({ periodo: 'hoy' }, despues).label, 'hoy (2026-12-01)');
    assert.deepStrictEqual(ids(resolvePeriod({ periodo: 'hoy' }, despues), games), []);
    assert.deepStrictEqual(ids(resolvePeriod({ periodo: 'ayer' }, despues), games), ['hoy-2329', 'hoy-0000']);
});

test('resolvePeriod hoy/ayer: cambio de mes y de año', () => {
    const now = at('2027-01-01T07:00:00Z'); // 1 de enero 01:00 CDMX
    assert.strictEqual(resolvePeriod({ periodo: 'ayer' }, now).label, 'ayer (2026-12-31)');
    const g = [game({ ts: at('2027-01-01T05:00:00Z'), id: 'nochevieja' })];
    assert.deepStrictEqual(ids(resolvePeriod({ periodo: 'ayer' }, now), g), ['nochevieja']);
});

test('resolvePeriod dias: N×24 h móviles; también sin periodo ("dias" solo); se acota a 1-365', () => {
    const games = [
        game({ ts: NOW - 2 * DAY, id: 'a' }), game({ ts: NOW - 3 * DAY, id: 'borde' }), game({ ts: NOW - 3 * DAY - 1, id: 'fuera' }),
    ];
    const p = resolvePeriod({ periodo: 'dias', dias: 3 }, NOW);
    assert.deepStrictEqual([p.periodo, p.label, p.dias], ['dias', 'últimos 3 días', 3]);
    assert.deepStrictEqual(ids(p, games), ['a', 'borde']);
    for (const args of [{ dias: 3 }, { dias: '3' }, { periodo: 'nope', dias: 3 }]) {
        const q = resolvePeriod(args, NOW);
        assert.deepStrictEqual([q.periodo, q.label], ['dias', 'últimos 3 días'], JSON.stringify(args));
    }
    assert.strictEqual(resolvePeriod({ dias: 0 }, NOW).dias, 1);
    assert.strictEqual(resolvePeriod({ dias: 1 }, NOW).label, 'últimas 24 horas');
    assert.strictEqual(resolvePeriod({ dias: -9 }, NOW).dias, 1);
    assert.strictEqual(resolvePeriod({ dias: 1e9 }, NOW).dias, 365);
    assert.strictEqual(resolvePeriod({ periodo: 'dias' }, NOW).dias, 7, 'periodo dias sin N = 7');
    assert.strictEqual(resolvePeriod({ periodo: 'dias', dias: 'abc' }, NOW).dias, 7);
    assert.strictEqual(resolvePeriod({ dias: 'abc' }, NOW).periodo, 'todo', 'dias basura sin periodo = todo');
    assert.strictEqual(resolvePeriod({ dias: {} }, NOW).periodo, 'todo');
    // periodo explícito manda sobre dias
    assert.strictEqual(resolvePeriod({ periodo: 'semana', dias: 3 }, NOW).dias, 7);
});

test('resolvePeriod semana/mes/todo/ultima_sesion: etiquetas cortas', () => {
    assert.strictEqual(resolvePeriod({ periodo: 'semana' }, NOW).label, 'últimos 7 días');
    assert.strictEqual(resolvePeriod({ periodo: 'mes' }, NOW).label, 'últimos 30 días');
    assert.strictEqual(resolvePeriod({}, NOW).label, 'todo');
    assert.strictEqual(resolvePeriod(null, NOW).periodo, 'todo');
    assert.strictEqual(resolvePeriod('semana', NOW).periodo, 'todo', 'un string suelto no es args');
    assert.strictEqual(resolvePeriod({ periodo: 'ultima_sesion' }, NOW).label, 'última sesión');
});

test('resolvePeriod rango: inclusive por días CDMX, al revés se voltea, solo desde = hasta hoy, solo hasta = ese día', () => {
    const now = at('2026-12-01T05:30:00Z'); // 30/nov 23:30 CDMX
    const games = [
        game({ ts: at('2026-12-01T05:00:00Z'), id: '30nov-noche' }),
        game({ ts: at('2026-11-26T05:59:00Z'), id: '25nov-2359' }),
        game({ ts: at('2026-11-25T06:00:00Z'), id: '25nov-0000' }),
        game({ ts: at('2026-11-25T05:59:00Z'), id: '24nov' }),
    ];
    const r = resolvePeriod({ periodo: 'rango', desde: '2026-11-25', hasta: '2026-11-30' }, now);
    assert.deepStrictEqual([r.periodo, r.label, r.dias], ['rango', 'del 2026-11-25 al 2026-11-30', 6]);
    assert.deepStrictEqual(ids(r, games), ['30nov-noche', '25nov-2359', '25nov-0000']);
    const reves = resolvePeriod({ periodo: 'rango', desde: '2026-11-30', hasta: '2026-11-25' }, now);
    assert.strictEqual(reves.label, r.label);
    assert.deepStrictEqual(ids(reves, games), ids(r, games));
    const unDia = resolvePeriod({ desde: '2026-11-25', hasta: '2026-11-25' }, now);
    assert.deepStrictEqual([unDia.periodo, unDia.label], ['rango', 'el 2026-11-25']);
    assert.deepStrictEqual(ids(unDia, games), ['25nov-2359', '25nov-0000']);
    assert.strictEqual(resolvePeriod({ desde: '2026-11-25' }, now).label, 'del 2026-11-25 al 2026-11-30', 'sin hasta = hasta hoy (CDMX)');
    assert.strictEqual(resolvePeriod({ hasta: '2026-11-24' }, now).label, 'el 2026-11-24');
});

test('resolvePeriod rango: fechas inválidas -> error; más de 366 días se recorta a los 366 más recientes', () => {
    for (const args of [
        { periodo: 'rango' }, { periodo: 'rango', desde: '2026-02-30' }, { periodo: 'rango', desde: '2026-11-25', hasta: 'mañana' },
        { desde: '25/11/2026' }, { periodo: 'rango', desde: '', hasta: '' }, { periodo: 'rango', desde: 5 },
    ]) {
        assert.deepStrictEqual(resolvePeriod(args, NOW), { error: 'fecha_invalida', formato: 'YYYY-MM-DD' }, JSON.stringify(args));
    }
    const big = resolvePeriod({ desde: '2020-01-01', hasta: '2026-11-30' }, NOW);
    assert.strictEqual(big.dias, 366);
    assert.strictEqual(big.label, 'del 2025-11-30 al 2026-11-30');
    const g = [game({ ts: at('2025-11-30T07:00:00Z'), id: 'dentro' }), game({ ts: at('2025-11-30T05:00:00Z'), id: 'fuera' })];
    assert.deepStrictEqual(ids(big, g), ['dentro']);
    assert.strictEqual(resolvePeriod({ desde: '2025-12-01', hasta: '2026-11-30' }, NOW).dias, 365);
});

test('resolvePeriod: el filtro devuelve copia y no muta (todos los periodos)', () => {
    const games = [game({ ts: NOW - DAY }), game({ ts: NOW - 3 * DAY }), game({ ts: NOW - 40 * DAY })];
    const antes = snapshot(games);
    for (const args of [{}, { periodo: 'hoy' }, { periodo: 'ayer' }, { dias: 2 }, { periodo: 'semana' }, { periodo: 'mes' },
        { periodo: 'ultima_sesion' }, { desde: '2026-11-01', hasta: '2026-11-30' }]) {
        const out = resolvePeriod(args, NOW).filter(games);
        assert.notStrictEqual(out, games);
        assert.deepStrictEqual(games, antes, JSON.stringify(args));
    }
});
