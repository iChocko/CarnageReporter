/**
 * Cálculos de stats que el dashboard no tenía y que el bot de IA sí necesita
 * (server/ai/tools.js): periodos (con días de calendario CDMX), rachas y
 * stats por mapa.
 *
 * Funciones puras sobre el mismo shape que utils/records.js:
 *   { map_name, timestamp, players: [{ gamertag, team_id, score, kills, deaths, ... }] }
 * NUNCA mutan `games`: es la referencia compartida del cache (domain/gamesCache.js).
 */

'use strict';

const { teamOutcomes } = require('./records');
const { clusterSessions } = require('./sessions');

const DAY_MS = 24 * 60 * 60 * 1000;
const PERIODOS = ['todo', 'hoy', 'ayer', 'semana', 'mes', 'ultima_sesion', 'dias', 'rango'];
const MAX_DIAS = 365;
const MAX_RANGO_DIAS = 366;
const TZ = 'America/Mexico_City';

const norm = s => String(s || '').toLowerCase();
const pad2 = n => String(n).padStart(2, '0');
const tsOf = g => new Date(g.timestamp).getTime();

// Formateador único (crearlo es caro). h23: medianoche sale "00", no "24".
const DTF = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

/** Fecha/hora de pared en CDMX de un instante. */
function cdmxParts(ts) {
    const o = {};
    for (const p of DTF.formatToParts(new Date(ts))) o[p.type] = p.value;
    return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second };
}

/**
 * Desfase de CDMX respecto a UTC en ese instante (ms; -6 h hoy en día).
 * Se calcula con Intl y no con un -6 fijo: México quitó el horario de verano
 * en 2022, pero las partidas viejas (y cualquier cambio futuro) siguen bien.
 */
function cdmxOffsetMs(ts) {
    const p = cdmxParts(ts);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ts / 1000) * 1000;
}

/** Instante UTC (ms) de la medianoche CDMX del día y-m-d. */
function cdmxDayStart(y, m, d) {
    const utcMid = Date.UTC(y, m - 1, d);
    // Dos pasadas: el desfase correcto es el de la medianoche local, no el de la UTC.
    const guess = utcMid - cdmxOffsetMs(utcMid);
    return utcMid - cdmxOffsetMs(guess);
}

/** Suma k días de calendario a {y,m,d} (sin zona horaria: aritmética de fechas). */
function addDays({ y, m, d }, k) {
    const t = new Date(Date.UTC(y, m - 1, d + k));
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const ymdStr = ({ y, m, d }) => `${y}-${pad2(m)}-${pad2(d)}`;

/** "YYYY-MM-DD" estricto (fecha de calendario real) -> {y,m,d} o null. */
function parseYMD(s) {
    const mt = typeof s === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim()) : null;
    if (!mt) return null;
    const v = { y: +mt[1], m: +mt[2], d: +mt[3] };
    if (v.y < 2000 || v.y > 2100) return null;
    const t = new Date(Date.UTC(v.y, v.m - 1, v.d));
    // 2026-02-30 "existe" para Date.UTC (se desborda a marzo): se rechaza.
    return (t.getUTCMonth() + 1 === v.m && t.getUTCDate() === v.d) ? v : null;
}

const enVentana = (from, to) => g => { const t = tsOf(g); return t >= from && (to == null || t < to); };

/**
 * Traduce los argumentos de periodo que manda el modelo a un filtro.
 * Lo que la gente pregunta ("los últimos 3 días", "ayer", "del 25 al 30")
 * se resuelve aquí, en código probado, en vez de que el modelo diga que
 * "no hay filtro" o haga cuentas de fechas.
 *  - todo | semana (7 d) | mes (30 d) | dias (N×24 h): ventanas móviles desde `now`.
 *  - hoy | ayer | rango (desde/hasta inclusive): días de calendario en CDMX,
 *    de medianoche a medianoche.
 *  - ultima_sesion: la última "noche" (cruza medianoche, ver utils/sessions.js).
 * `dias` sin periodo = periodo dias; `desde`/`hasta` sin periodo = rango.
 * @param {{periodo?: string, dias?: number, desde?: string, hasta?: string}} args
 * @param {number} [now] - epoch ms
 * @returns {{periodo: string, label: string, dias: number, filter: (games: array) => array} | {error: string}}
 *   `dias` = tamaño aproximado de la ventana (para el mínimo de partidas).
 */
function resolvePeriod(args, now = Date.now()) {
    const a = (args && typeof args === 'object') ? args : {};
    const n = typeof a.dias === 'number' || typeof a.dias === 'string' ? parseInt(a.dias, 10) : NaN;
    let periodo = (typeof a.periodo === 'string' && PERIODOS.includes(a.periodo)) ? a.periodo : null;
    if (!periodo) periodo = Number.isFinite(n) ? 'dias' : ((a.desde || a.hasta) ? 'rango' : 'todo');

    const filterWith = pred => games => games.filter(pred);
    const today = cdmxParts(now);

    switch (periodo) {
        case 'semana':
        case 'mes':
        case 'dias': {
            const dias = periodo === 'semana' ? 7 : periodo === 'mes' ? 30
                : (Number.isFinite(n) ? Math.min(Math.max(n, 1), MAX_DIAS) : 7);
            const label = periodo === 'dias' && dias === 1 ? 'últimas 24 horas' : `últimos ${dias} días`;
            return { periodo, label, dias, filter: filterWith(enVentana(now - dias * DAY_MS, null)) };
        }
        case 'hoy':
        case 'ayer': {
            const day = periodo === 'hoy' ? today : addDays(today, -1);
            const from = cdmxDayStart(day.y, day.m, day.d);
            const next = addDays(day, 1);
            return { periodo, label: `${periodo} (${ymdStr(day)})`, dias: 1, filter: filterWith(enVentana(from, cdmxDayStart(next.y, next.m, next.d))) };
        }
        case 'rango': {
            let desde = a.desde == null || a.desde === '' ? null : parseYMD(a.desde);
            let hasta = a.hasta == null || a.hasta === '' ? null : parseYMD(a.hasta);
            // Fecha presente pero mal escrita: error claro (el modelo puede reintentar).
            if ((a.desde && !desde) || (a.hasta && !hasta) || (!desde && !hasta)) return { error: 'fecha_invalida', formato: 'YYYY-MM-DD' };
            if (!desde) desde = hasta;
            if (!hasta) hasta = today;
            if (ymdStr(desde) > ymdStr(hasta)) [desde, hasta] = [hasta, desde];
            let dias = Math.round((Date.UTC(hasta.y, hasta.m - 1, hasta.d) - Date.UTC(desde.y, desde.m - 1, desde.d)) / DAY_MS) + 1;
            if (dias > MAX_RANGO_DIAS) { desde = addDays(hasta, -(MAX_RANGO_DIAS - 1)); dias = MAX_RANGO_DIAS; }
            const next = addDays(hasta, 1);
            const label = dias === 1 ? `el ${ymdStr(desde)}` : `del ${ymdStr(desde)} al ${ymdStr(hasta)}`;
            return { periodo, label, dias, filter: filterWith(enVentana(cdmxDayStart(desde.y, desde.m, desde.d), cdmxDayStart(next.y, next.m, next.d))) };
        }
        case 'ultima_sesion':
            return {
                periodo, label: 'última sesión', dias: 1,
                filter: games => {
                    const sessions = clusterSessions(games);
                    if (!sessions.length) return [];
                    const ids = new Set(sessions[sessions.length - 1].map(g => g.game_unique_id));
                    return games.filter(g => ids.has(g.game_unique_id));
                },
            };
        default:
            return { periodo: 'todo', label: 'todo', dias: Infinity, filter: games => games.slice() };
    }
}

/**
 * Partidas del periodo pedido (atajo de resolvePeriod con solo el nombre).
 * Periodo desconocido = todo; 'dias' sin N = 7; 'rango' sin fechas = [].
 * @returns {array} copia filtrada, mismo orden que `games`
 */
function filterByPeriod(games, periodo, now = Date.now()) {
    const pr = resolvePeriod({ periodo }, now);
    return pr.error ? [] : pr.filter(games);
}

/**
 * Rachas de un jugador (victorias/derrotas consecutivas; un empate corta).
 * @returns {{actual: {tipo: 'V'|'D'|null, n: number}, mejorV: number, peorD: number}}
 */
function computeStreaks(games, gamertag) {
    const tag = norm(gamertag);
    // Cronológico (los juegos llegan reciente -> antiguo): copia y ordena.
    const chrono = [...games].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    let mejorV = 0, peorD = 0, runV = 0, runD = 0;
    const results = [];
    for (const g of chrono) {
        const me = (g.players || []).find(p => norm(p.gamertag) === tag);
        if (!me) continue;
        const r = teamOutcomes(g).get(me.gamertag) || 'D';
        results.push(r);
        if (r === 'W') { runV++; runD = 0; } else if (r === 'L') { runD++; runV = 0; } else { runV = 0; runD = 0; }
        mejorV = Math.max(mejorV, runV);
        peorD = Math.max(peorD, runD);
    }

    let tipo = null, n = 0;
    for (let i = results.length - 1; i >= 0; i--) {
        if (results[i] === 'D') break;
        if (tipo === null) tipo = results[i];
        if (results[i] !== tipo) break;
        n++;
    }
    return { actual: { tipo: tipo === 'W' ? 'V' : tipo === 'L' ? 'D' : null, n }, mejorV, peorD };
}

/**
 * Stats por mapa de un jugador, ordenadas por partidas jugadas.
 * @returns {Array<{mapa: string, pj: number, v: number, d: number, e: number, kills: number, deaths: number, kd: number}>}
 */
function computeMapStats(games, gamertag) {
    const tag = norm(gamertag);
    const byMap = new Map();
    for (const g of games) {
        const me = (g.players || []).find(p => norm(p.gamertag) === tag);
        if (!me) continue;
        const mapa = g.map_name || 'Mapa desconocido';
        if (!byMap.has(mapa)) byMap.set(mapa, { mapa, pj: 0, v: 0, d: 0, e: 0, kills: 0, deaths: 0 });
        const m = byMap.get(mapa);
        const r = teamOutcomes(g).get(me.gamertag);
        m.pj++;
        if (r === 'W') m.v++; else if (r === 'L') m.d++; else m.e++;
        m.kills += Number(me.kills) || 0;
        m.deaths += Number(me.deaths) || 0;
    }
    return [...byMap.values()]
        .map(m => ({ ...m, kd: m.deaths > 0 ? Math.round((m.kills / m.deaths) * 100) / 100 : m.kills }))
        .sort((a, b) => (b.pj - a.pj) || a.mapa.localeCompare(b.mapa));
}

module.exports = { filterByPeriod, resolvePeriod, cdmxDayStart, cdmxOffsetMs, parseYMD, computeStreaks, computeMapStats, PERIODOS };
