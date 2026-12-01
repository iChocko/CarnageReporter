/**
 * Cálculos de stats que el dashboard no tenía y que el bot de IA sí necesita
 * (server/ai/tools.js): filtro por periodo, rachas y stats por mapa.
 *
 * Funciones puras sobre el mismo shape que utils/records.js:
 *   { map_name, timestamp, players: [{ gamertag, team_id, score, kills, deaths, ... }] }
 * NUNCA mutan `games`: es la referencia compartida del cache (domain/gamesCache.js).
 */

'use strict';

const { teamOutcomes } = require('./records');
const { clusterSessions } = require('./sessions');

const DAY_MS = 24 * 60 * 60 * 1000;
const PERIODOS = ['todo', 'mes', 'semana', 'ultima_sesion'];

const norm = s => String(s || '').toLowerCase();

/**
 * Partidas del periodo pedido.
 *  - 'todo'          : todas
 *  - 'mes'           : últimos 30 días
 *  - 'semana'        : últimos 7 días
 *  - 'ultima_sesion' : la última "noche" jugada (cadena de partidas sin
 *                      huecos largos; cruza medianoche — ver utils/sessions.js)
 * Ventanas móviles a propósito: no dependen de zona horaria ni del día del
 * mes, así que "esta semana" significa lo mismo un lunes que un domingo.
 * @param {array} games
 * @param {string} periodo
 * @param {number} [now] - epoch ms (inyectable para tests)
 * @returns {array} copia filtrada, mismo orden que `games`
 */
function filterByPeriod(games, periodo, now = Date.now()) {
    if (periodo === 'mes' || periodo === 'semana') {
        const since = now - (periodo === 'mes' ? 30 : 7) * DAY_MS;
        return games.filter(g => new Date(g.timestamp).getTime() >= since);
    }
    if (periodo === 'ultima_sesion') {
        const sessions = clusterSessions(games);
        if (!sessions.length) return [];
        const ids = new Set(sessions[sessions.length - 1].map(g => g.game_unique_id));
        return games.filter(g => ids.has(g.game_unique_id));
    }
    return games.slice();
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

module.exports = { filterByPeriod, computeStreaks, computeMapStats, PERIODOS };
