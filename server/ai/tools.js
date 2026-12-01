/**
 * Herramientas de SOLO LECTURA que el modelo puede llamar (function calling).
 *
 * Reglas de seguridad de este archivo (no relajar sin pensarlo):
 *  - El formato está fijado a '4v4' AQUÍ; no es un argumento del modelo.
 *  - Ninguna herramienta recibe filtros libres ni SQL: solo enums, enteros
 *    acotados y gamertags que se resuelven contra los jugadores conocidos.
 *  - Nada de lo que sale lleva xbox_user_id, teléfonos, JIDs ni ids de
 *    instalación: solo se arma con las columnas que ya trae gamesCache.
 *  - Los gamertags son texto controlado por terceros (el 4v4 incluye
 *    desconocidos de matchmaking y /api/report acepta cualquier nombre):
 *    se reducen a [A-Za-z0-9 _-] y solo se muestran jugadores del roster o
 *    con el mínimo de partidas. Así un gamertag no puede traer instrucciones.
 *  - Nunca se muta el arreglo de partidas: es la referencia del cache.
 */

'use strict';

const path = require('path');
const { computeH2H, computePlayerProfile, computeDuoRecords, teamOutcomes } = require('../utils/records');
const { buildLeaderboard } = require('../utils/leaderboard');
const { filterByPeriod, computeStreaks, computeMapStats, PERIODOS } = require('../utils/statsExtra');
const { loadRoster, matchGamertag } = require('../utils/roster');
const { getTorneoResult } = require('../domain/torneo');
const { formatCDMXDateTime } = require('../utils/cdmxTime');
const { readJson } = require('../state/jsonStore');

const FORMAT = '4v4';
const MAX_RESULT_CHARS = 3000;
const METRICAS = ['slayer', 'kd', 'kda', 'kills', 'victorias', 'winrate', 'partidas', 'racha_kills'];
const MIN_PJ_POR_PERIODO = { mes: 3, semana: 2, ultima_sesion: 1 };

const lower = s => String(s || '').toLowerCase();
/** "el shine" -> "shine": así le dicen en el grupo a casi todos. */
const sinArticulo = s => String(s || '').replace(/^(el|la|los|las)\s+/, '');
const round2 = n => Math.round(n * 100) / 100;

/** Gamertag reducido a caracteres inofensivos (ver encabezado). */
function safeTag(tag) {
    // slice ANTES del trim final: si el corte cae en un espacio, el gamertag
    // saneado que ve el modelo debe volver a casar exacto cuando lo reenvíe.
    return String(tag == null ? '' : tag).replace(/[^A-Za-z0-9 _-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20).trim();
}

/** Texto corto de la base/config (mapa, modo, nombre de equipo) sin símbolos. */
function safeText(str, max = 30) {
    return String(str == null ? '' : str).replace(/[^\p{L}\p{N} ._'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function clampInt(v, def, lo, hi) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : def;
}

function fecha(ts) {
    const { dateStr, timeStr } = formatCDMXDateTime(ts);
    return `${dateStr.slice(0, 5)} ${timeStr}`; // "dd/mm HH:MM" hora CDMX
}

const TOOL_DEFS = [
    {
        type: 'function',
        name: 'ranking',
        description: 'Tabla de jugadores del 4v4 ordenada por una métrica. Úsala para "quién es el mejor/peor", tops y comparaciones generales.',
        parameters: {
            type: 'object',
            properties: {
                metrica: { type: 'string', enum: METRICAS, description: 'slayer = Slayer Score 0-100 (ranking oficial). racha_kills = mejor racha de kills en una partida.' },
                periodo: { type: 'string', enum: PERIODOS, description: 'todo, mes (30 días), semana (7 días) o ultima_sesion (la última noche jugada).' },
                orden: { type: 'string', enum: ['mejor', 'peor'], description: 'mejor = de arriba hacia abajo; peor = los últimos de la tabla.' },
                limite: { type: 'integer', minimum: 1, maximum: 10 },
            },
            required: ['metrica'],
        },
    },
    {
        type: 'function',
        name: 'jugador',
        description: 'Perfil de un jugador del 4v4: récord, K/D, Slayer Score, racha, mejores mapas, duplas y últimas partidas.',
        parameters: {
            type: 'object',
            properties: {
                gamertag: { type: 'string', maxLength: 32, description: 'Gamertag o apodo. Usa "yo" para quien pregunta.' },
                periodo: { type: 'string', enum: PERIODOS },
            },
            required: ['gamertag'],
        },
    },
    {
        type: 'function',
        name: 'versus',
        description: 'Cara a cara entre dos jugadores del 4v4: cuántas veces ganó cada uno como rivales y cómo les va juntos.',
        parameters: {
            type: 'object',
            properties: {
                a: { type: 'string', maxLength: 32, description: 'Gamertag o apodo. "yo" = quien pregunta.' },
                b: { type: 'string', maxLength: 32 },
            },
            required: ['a', 'b'],
        },
    },
    {
        type: 'function',
        name: 'partidas',
        description: 'Últimas partidas del 4v4 (mapa, marcador, ganadores, MVP). Con sesion="ultima" resume la última noche jugada.',
        parameters: {
            type: 'object',
            properties: {
                limite: { type: 'integer', minimum: 1, maximum: 10 },
                gamertag: { type: 'string', maxLength: 32, description: 'Opcional: solo partidas de este jugador.' },
                sesion: { type: 'string', enum: ['ultima'] },
            },
        },
    },
    {
        type: 'function',
        name: 'torneo',
        description: 'Torneo activo: tabla por equipos, series o stats individuales.',
        parameters: {
            type: 'object',
            properties: { vista: { type: 'string', enum: ['tabla', 'series', 'jugadores'] } },
            required: ['vista'],
        },
    },
];

/**
 * @param {object} ctx - contexto del server (gamesCache, outputDir, config, supabase)
 * @param {{now?: () => number}} [opts]
 */
function createToolRunner(ctx, { now = Date.now } = {}) {
    const minGames = clampInt(ctx.config?.LEADERBOARD_MIN_GAMES, 5, 0, 1000);

    /** Apodos del grupo -> gamertag (server/output/ai/apodos.json, editable a mano). */
    function loadApodos() {
        const raw = readJson(path.join(ctx.outputDir, 'ai', 'apodos.json'), {});
        const map = new Map();
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [apodo, tag] of Object.entries(raw)) {
                if (typeof tag === 'string' && tag.trim()) map.set(sinArticulo(lower(apodo).trim()), tag.trim());
            }
        }
        return map;
    }

    async function buildIndex() {
        const games = await ctx.gamesCache.getAllValidGamesWithPlayers(FORMAT);
        const board = buildLeaderboard(games, { minGames });
        const rosterTags = new Set(loadRoster(ctx.outputDir).links.map(l => lower(l.gamertag)));
        const visible = new Map(); // gamertag en minúsculas -> canónico
        for (const p of board) {
            if (!safeTag(p.gamertag)) continue;
            if (rosterTags.has(lower(p.gamertag)) || p.total_games >= minGames) visible.set(lower(p.gamertag), p.gamertag);
        }
        // El modelo ve la forma saneada; hay que poder volver a la canónica.
        const lookup = new Map(visible);
        for (const canon of visible.values()) lookup.set(lower(safeTag(canon)), canon);
        return { games, board, visible, lookup };
    }

    /** @returns {{tag: string, aprox?: boolean} | {error: string, parecidos?: string[]}} */
    function resolveTag(input, idx, senderTag) {
        let raw = String(input == null ? '' : input).trim().slice(0, 32);
        if (!raw) return { error: 'falta_gamertag' };
        if (/^(yo|mi|mio|mío|me)$/i.test(raw)) {
            if (!senderTag) return { error: 'quien_pregunta_no_esta_vinculado', nota: 'Debe registrarse con !soy <gamertag>.' };
            raw = senderTag;
        }
        // Primero el texto tal cual: un gamertag real puede EMPEZAR con
        // artículo ("El Gordo") y no debe confundirse con "Gordo".
        const full = lower(raw);
        if (idx.lookup.has(full)) return { tag: idx.lookup.get(full) };
        const key = sinArticulo(full);
        const apodo = loadApodos().get(key);
        if (apodo && idx.lookup.has(lower(apodo))) return { tag: idx.lookup.get(lower(apodo)) };
        if (idx.lookup.has(key)) return { tag: idx.lookup.get(key) };
        // Coincidencia aproximada solo con 3+ caracteres: con 1-2 la regla de
        // subcadena de matchGamertag casaría con cualquiera.
        if (key.length >= 3) {
            const m = matchGamertag(key, idx.lookup);
            if (m.exact) return { tag: m.exact };
            if (m.suggestion) return { tag: m.suggestion, aprox: true };
        }
        return { error: 'jugador_no_encontrado', buscado: safeTag(raw) };
    }

    const showTag = (idx, tag) => (idx.visible.has(lower(tag)) ? safeTag(tag) : 'random');

    function ranking(args, idx) {
        const metrica = METRICAS.includes(args.metrica) ? args.metrica : 'slayer';
        const periodo = PERIODOS.includes(args.periodo) ? args.periodo : 'todo';
        const orden = args.orden === 'peor' ? 'peor' : 'mejor';
        const limite = clampInt(args.limite, 5, 1, 10);
        const games = filterByPeriod(idx.games, periodo, now());
        const minPj = periodo === 'todo' ? minGames : MIN_PJ_POR_PERIODO[periodo];

        const valor = {
            slayer: p => p.slayer_score,
            kd: p => p.overall_kd,
            kda: p => p.kda,
            kills: p => p.total_kills,
            victorias: p => p.wins,
            winrate: p => (p.total_games ? p.wins / p.total_games : 0),
            partidas: p => p.total_games,
            racha_kills: p => p.best_spree,
        }[metrica];

        const rows = buildLeaderboard(games, { minGames: minPj })
            .filter(p => idx.visible.has(lower(p.gamertag)) && p.total_games >= minPj)
            .sort((a, b) => (valor(b) - valor(a)) || (b.total_games - a.total_games));
        const total = rows.length;
        const pick = orden === 'peor' ? rows.slice(-limite).reverse() : rows.slice(0, limite);

        return {
            periodo, metrica, orden,
            partidas_en_periodo: games.length,
            jugadores_en_tabla: total,
            min_partidas: minPj,
            cols: ['pos', 'gt', 'pj', 'v', 'd', 'kd', 'kda', 'kills', 'muertes', 'slayer', 'tier'],
            filas: pick.map(p => [
                rows.indexOf(p) + 1, safeTag(p.gamertag), p.total_games, p.wins, p.losses,
                p.overall_kd, p.kda, p.total_kills, p.total_deaths, p.slayer_score, p.tier,
            ]),
        };
    }

    function jugador(args, idx, senderTag) {
        const r = resolveTag(args.gamertag, idx, senderTag);
        if (r.error) return r;
        const periodo = PERIODOS.includes(args.periodo) ? args.periodo : 'todo';
        const games = filterByPeriod(idx.games, periodo, now());
        const profile = computePlayerProfile(games, r.tag);
        if (!profile) return { gt: safeTag(r.tag), periodo, error: 'sin_partidas_en_el_periodo' };

        const ranked = idx.board.filter(p => !p.is_placement && idx.visible.has(lower(p.gamertag)));
        const pos = ranked.findIndex(p => lower(p.gamertag) === lower(r.tag));
        const entry = buildLeaderboard(games, { minGames }).find(p => lower(p.gamertag) === lower(r.tag));
        const racha = computeStreaks(games, r.tag);

        const duplas = [];
        for (const [key, d] of computeDuoRecords(games)) {
            const [x, y] = key.split('|');
            const otro = x === lower(r.tag) ? y : (y === lower(r.tag) ? x : null);
            if (!otro || !idx.visible.has(otro)) continue;
            duplas.push({ con: safeTag(idx.visible.get(otro)), pj: d.games, v: d.wins, d: d.losses });
        }
        duplas.sort((a, b) => b.pj - a.pj);

        return {
            gt: safeTag(profile.gamertag),
            ...(r.aprox ? { aprox: true } : {}),
            periodo,
            pj: profile.games, v: profile.wins, d: profile.losses, e: profile.draws,
            winrate: profile.games ? Math.round((profile.wins / profile.games) * 100) : 0,
            kills: profile.kills, muertes: profile.deaths, asistencias: profile.assists,
            kd: profile.kd, kda: profile.kda, mejor_racha_kills: profile.bestSpree,
            slayer: entry ? entry.slayer_score : null,
            tier: entry ? entry.tier : null,
            pos_ranking_general: pos >= 0 ? pos + 1 : null,
            jugadores_en_ranking: ranked.length,
            racha_actual: racha.actual, mejor_racha_victorias: racha.mejorV, peor_racha_derrotas: racha.peorD,
            mapas: computeMapStats(games, r.tag).slice(0, 5)
                .map(m => ({ mapa: safeText(m.mapa), pj: m.pj, v: m.v, d: m.d, kd: m.kd })),
            duplas: duplas.slice(0, 4),
            ultimas: profile.history.slice(0, 5).map(h => ({
                fecha: fecha(h.timestamp), mapa: safeText(h.map_name),
                r: h.result === 'W' ? 'V' : h.result === 'L' ? 'D' : 'E',
                k: h.kills, m: h.deaths, a: h.assists,
            })),
        };
    }

    function versus(args, idx, senderTag) {
        const ra = resolveTag(args.a, idx, senderTag);
        if (ra.error) return { ...ra, lado: 'a' };
        const rb = resolveTag(args.b, idx, senderTag);
        if (rb.error) return { ...rb, lado: 'b' };
        if (lower(ra.tag) === lower(rb.tag)) return { error: 'son_el_mismo_jugador' };

        const h = computeH2H(idx.games, ra.tag, rb.tag);
        const res = x => (x === 'W' ? 'V' : x === 'L' ? 'D' : 'E');
        return {
            a: safeTag(h.p1), b: safeTag(h.p2),
            ...((ra.aprox || rb.aprox) ? { aprox: true } : {}),
            como_rivales: { pj: h.rivals.total, gana_a: h.rivals.p1Wins, gana_b: h.rivals.p2Wins, empates: h.rivals.draws },
            como_equipo: { pj: h.duo.total, v: h.duo.wins, d: h.duo.losses, e: h.duo.draws },
            ultimas: h.shared.slice(0, 3).map(s => ({
                fecha: fecha(s.timestamp), mapa: safeText(s.map_name), mismo_equipo: s.same_team,
                a: { k: s.p1.kills, m: s.p1.deaths, r: res(s.p1.result) },
                b: { k: s.p2.kills, m: s.p2.deaths, r: res(s.p2.result) },
            })),
        };
    }

    function partidas(args, idx, senderTag) {
        const limite = clampInt(args.limite, 5, 1, 10);
        let games = idx.games;
        const out = {};
        if (args.sesion === 'ultima') games = filterByPeriod(games, 'ultima_sesion', now());
        if (args.gamertag) {
            const r = resolveTag(args.gamertag, idx, senderTag);
            if (r.error) return r;
            games = games.filter(g => (g.players || []).some(p => lower(p.gamertag) === lower(r.tag)));
            out.gt = safeTag(r.tag);
        }

        if (args.sesion === 'ultima' && games.length) {
            const dest = buildLeaderboard(games, { minGames: 1 })
                .filter(p => idx.visible.has(lower(p.gamertag)))
                .sort((a, b) => (b.total_kills - b.total_deaths) - (a.total_kills - a.total_deaths));
            const fila = p => ({ gt: safeTag(p.gamertag), pj: p.total_games, k: p.total_kills, m: p.total_deaths, kd: p.overall_kd });
            out.sesion = {
                fecha: fecha(games[games.length - 1].timestamp),
                pj: games.length,
                mejores: dest.slice(0, 3).map(fila),
                peores: dest.length > 3 ? dest.slice(-2).reverse().map(fila) : [],
            };
        }

        out.total = games.length;
        out.partidas = games.slice(0, limite).map(g => {
            const outcomes = teamOutcomes(g);
            const scores = new Map();
            let mvp = null;
            for (const p of g.players || []) {
                const tid = p.team_id ?? 0;
                scores.set(tid, (scores.get(tid) || 0) + (Number(p.score) || 0));
                const kda = ((Number(p.kills) || 0) + (Number(p.assists) || 0)) / Math.max(Number(p.deaths) || 0, 1);
                if (!mvp || kda > mvp.kda) mvp = { kda, p };
            }
            const ganadores = (g.players || []).filter(p => outcomes.get(p.gamertag) === 'W').map(p => showTag(idx, p.gamertag));
            return {
                fecha: fecha(g.timestamp),
                mapa: safeText(g.map_name),
                modo: safeText(g.game_type_name, 20),
                marcador: [...scores.values()].sort((a, b) => b - a).join('-'),
                ganadores: ganadores.length ? ganadores : 'empate',
                mvp: mvp ? `${showTag(idx, mvp.p.gamertag)} ${mvp.p.kills}-${mvp.p.deaths}` : null,
            };
        });
        return out;
    }

    async function torneo(args) {
        const result = await getTorneoResult(ctx);
        if (!result) return { error: 'no_hay_torneo_activo' };
        const nombre = safeText(result.torneo.nombre, 40);
        const equipo = new Map(result.torneo.equipos.map(e => [e.id, safeText(e.nombre, 24)]));
        const vista = ['tabla', 'series', 'jugadores'].includes(args.vista) ? args.vista : 'tabla';

        if (vista === 'series') {
            return {
                torneo: nombre,
                series: result.series.slice(0, 20).map(s => ({
                    n: s.n, a: equipo.get(s.a) || '?', b: equipo.get(s.b) || '?', estado: safeText(s.estado, 12),
                    marcador: `${s.marcador?.[s.a] ?? 0}-${s.marcador?.[s.b] ?? 0}`,
                    ganador: s.ganador ? (equipo.get(s.ganador) || '?') : null,
                })),
            };
        }
        if (vista === 'jugadores') {
            return {
                torneo: nombre,
                cols: ['jugador', 'equipo', 'pj', 'kills', 'muertes', 'asist', 'kd', 'kda', 'mvps', 'desconexiones'],
                filas: result.players.filter(p => p.pj > 0).slice(0, 12).map(p => [
                    safeText(p.nombre, 20), safeText(p.equipoNombre, 24), p.pj, p.kills, p.deaths, p.assists, p.kd, p.kda, p.mvps, p.dcs,
                ]),
            };
        }
        return {
            torneo: nombre,
            cols: ['pos', 'equipo', 'pts', 'series_jugadas', 'g', 'e', 'p', 'dif_partidas', 'kd'],
            filas: result.standings.map(r => [r.pos, safeText(r.nombre, 24), r.puntos, r.pj, r.pg, r.pe, r.pp, r.difPartidas, round2(r.kd || 0)]),
        };
    }

    const HANDLERS = { ranking, jugador, versus, partidas };

    /**
     * Ejecuta una herramienta. Nunca lanza: un error se devuelve como dato
     * para que el modelo pueda decir "no hay datos" en vez de inventar.
     * @param {string} name
     * @param {object} args - ya parseados (JSON del modelo)
     * @param {{senderTag?: string|null}} [who]
     * @returns {Promise<string>} JSON compacto
     */
    async function run(name, args, { senderTag = null } = {}) {
        let result;
        try {
            const a = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {};
            if (name === 'torneo') result = await torneo(a);
            // Object.hasOwn: el nombre lo elige el modelo; sin esto "constructor"
            // o "toString" llamarían a métodos heredados de Object.
            else if (Object.hasOwn(HANDLERS, name)) result = HANDLERS[name](a, await buildIndex(), senderTag);
            else result = { error: 'herramienta_desconocida' };
        } catch (err) {
            ctx.logger?.warn?.({ err, tool: name }, 'Herramienta de IA falló');
            result = { error: 'fallo_interno' };
        }
        const json = JSON.stringify(result);
        return json.length > MAX_RESULT_CHARS ? JSON.stringify({ error: 'resultado_demasiado_grande' }) : json;
    }

    return { run };
}

module.exports = { TOOL_DEFS, createToolRunner, safeTag, safeText, FORMAT };
