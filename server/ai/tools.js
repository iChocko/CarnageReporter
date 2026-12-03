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
 *    se reducen a [A-Za-z0-9 _-] y en tablas/listas solo salen por nombre
 *    los "conocidos" (el grupo: roster + apodos + torneo). Así un gamertag
 *    no puede traer instrucciones y el bot no presume a un "Los Kendrick"
 *    que nadie del grupo conoce.
 *  - Nunca se muta el arreglo de partidas: es la referencia del cache.
 */

'use strict';

const path = require('path');
const { computeH2H, computePlayerProfile, computeDuoRecords, teamOutcomes } = require('../utils/records');
const { buildLeaderboard } = require('../utils/leaderboard');
const { resolvePeriod, computeStreaks, computeMapStats, PERIODOS } = require('../utils/statsExtra');
const { loadRoster, matchGamertag, levenshtein } = require('../utils/roster');
const { getTorneoResult, loadRawConfig } = require('../domain/torneo');
const { modeOf } = require('../utils/torneo');
const { formatCDMXDateTime } = require('../utils/cdmxTime');
const { readJson } = require('../state/jsonStore');
const { computeSkillIndex, shrinkSkill, balanceKTeams, balanceLabel, validateRoster } = require('../utils/teams');

const FORMAT = '4v4';
const MAX_RESULT_CHARS = 3000;
const METRICAS = ['slayer', 'kd', 'kda', 'kills', 'asistencias', 'muertes', 'kills_por_partida', 'victorias', 'derrotas', 'winrate', 'partidas', 'racha_kills'];
const RECORD_METRICAS = ['kills', 'kd', 'racha', 'asistencias', 'muertes', 'score'];
const TIPOS = ['todas', 'customs', 'matchmaking'];
const MODOS = ['slayer', 'ctf', 'oddball', 'koth', 'assault', 'otro'];
// Columnas que se pueden sacrificar (en este orden) si la tabla no cabe.
const COLS_OPCIONALES = ['tier', 'kda', 'slayer', 'a', 'tipo'];
// Listas que se recortan (por el final) si aun así no cabe.
const LISTAS = ['filas', 'partidas', 'ultimas', 'mapas', 'duplas', 'series', 'mapas_disponibles', 'enfrentamientos', 'banca'];
const TOO_BIG = JSON.stringify({ error: 'resultado_demasiado_grande' });
// equipos: ventana por defecto (partidas de cada uno) y fuerza del jalón hacia
// su histórico. K=6 > SHRINK_K de !equipos a propósito: aquí el "prior" no es
// la media del grupo sino el propio jugador, y una racha de 3-4 partidas no
// debe voltear el balance (el grupo se queja de equipos chuecos, no de lentos).
const EQ_DEFAULT_ULTIMAS = 20;
const EQ_K = 6;
const EQ_MIN_PJ = 5;     // menos partidas en la ventana = rating "estimado"
const EQ_FORMA_PTS = 5;  // ±5 pts contra su histórico = arriba/abajo
// simular: P(gana A) = 1 / (1 + e^(-(fuerzaA - fuerzaB) / SIM_S)). SIM_S salió
// de ajustar 262 partidas 4v4 reales con ratings fuera de muestra (mejor
// log-loss entre 19.5 en customs y 27.5 en todas; el favorito acertó ~65%).
const SIM_S = 25;
// Lo que de veras pasó entre esos mismos equipos pesa como SIM_K partidas.
const SIM_K = 4;
const SIM_MEJOR_DE = [1, 3, 5, 7, 9];

const lower = s => String(s || '').toLowerCase();
/** Clave de comparación de gamertags: sin mayúsculas ni espacios dobles (como roster.js). */
const tagKey = s => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Renombra cuentas alternas a la principal SIN mutar el cache: solo copia las
 * partidas (y jugadores) que cambian. Si en una misma partida salen dos
 * cuentas que terminarían con el mismo nombre, esa partida se deja tal cual
 * (no puede ser la misma persona dos veces).
 * @param {object[]} games
 * @param {Map<string, string>} alias - tagKey(alterna) -> principal
 */
function mergeAccounts(games, alias) {
    if (!alias || !alias.size) return games;
    return games.map(g => {
        const players = g.players || [];
        if (!players.some(p => alias.has(tagKey(p.gamertag)))) return g;
        const renamed = players.map(p => {
            const main = alias.get(tagKey(p.gamertag));
            return main ? { ...p, gamertag: main } : p;
        });
        const keys = renamed.map(p => tagKey(p.gamertag));
        if (new Set(keys).size !== keys.length) return g;
        return { ...g, players: renamed };
    });
}
/** "el shine" -> "shine": así le dicen en el grupo a casi todos. */
const sinArticulo = s => String(s || '').replace(/^(el|la|los|las)\s+/, '');
/** Nombre de mapa comparable: "The Pit" ~ "the pit" ~ "thepit"; sin acentos. */
const mapKey = s => String(s == null ? '' : s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const round2 = n => Math.round(n * 100) / 100;
const num = v => Number(v) || 0;
const res = x => (x === 'W' ? 'V' : x === 'L' ? 'D' : 'E');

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

/** Customs vs matchmaking. Sin el dato (cache viejo, tests) = custom. */
const tipoDe = g => (g.is_matchmaking === true ? 'mm' : 'custom');

/** Modo de juego en las categorías que pregunta la gente. */
function modoDe(g) {
    const m = modeOf(g.game_type_name);
    if (m) return m;
    return /ASSAULT|BOMB/i.test(String(g.game_type_name || '')) ? 'assault' : 'otro';
}

/**
 * Mínimo de partidas para salir en un ranking. Con ventanas cortas se baja
 * para que "quién fue el peor hoy" tenga respuesta con 1-2 partidas.
 */
function minPartidas(pr, minGames) {
    if (['hoy', 'ayer', 'ultima_sesion'].includes(pr.periodo)) return 1;
    if (pr.periodo === 'todo') return minGames;
    if (pr.dias <= 7) return 2;
    if (pr.dias <= 31) return 3;
    return minGames;
}

// Esquemas compartidos (el mismo objeto en varias herramientas). Sin
// descripciones largas: el mapeo "lo que dice la gente -> args" vive en las
// REGLAS del prompt, una sola vez, para que TOOL_DEFS siga chico.
const P_PERIODO = {
    periodo: { type: 'string', enum: PERIODOS },
    dias: { type: 'integer' }, // 1-365: lo acota resolvePeriod
    // Sin maxLength/pattern a propósito (ahorra caracteres): statsExtra.parseYMD
    // valida estricto YYYY-MM-DD y cualquier otra cosa es fecha_invalida.
    desde: { type: 'string' },
    hasta: { type: 'string' },
    tipo: { type: 'string', enum: TIPOS },
};
const P_JUEGO = {
    mapa: { type: 'string', maxLength: 30 },
    modo: { type: 'string', enum: MODOS },
};
const GT = { type: 'string', maxLength: 32 };
const LIMITE = { type: 'integer', minimum: 1, maximum: 10 };

const TOOL_DEFS = [
    {
        type: 'function',
        name: 'ranking',
        description: 'Jugadores del grupo ordenados por métrica (tops, mejor/peor). slayer=Slayer Score 0-100.',
        parameters: {
            type: 'object',
            properties: {
                metrica: { type: 'string', enum: METRICAS },
                orden: { type: 'string', enum: ['mejor', 'peor'] },
                limite: LIMITE,
                ...P_PERIODO,
                ...P_JUEGO,
            },
            required: ['metrica'],
        },
    },
    {
        type: 'function',
        name: 'jugador',
        description: 'Perfil: récord, K/D, Slayer, rachas, mapas, duplas, últimas partidas.',
        parameters: {
            type: 'object',
            properties: { gamertag: GT, ultimas: { type: 'integer', description: 'Solo sus últimas N partidas (1-100).' }, ...P_PERIODO },
            required: ['gamertag'],
        },
    },
    {
        type: 'function',
        name: 'versus',
        description: 'Cara a cara de dos jugadores: como rivales y juntos.',
        parameters: {
            type: 'object',
            properties: { a: GT, b: GT, ...P_PERIODO },
            required: ['a', 'b'],
        },
    },
    {
        type: 'function',
        name: 'partidas',
        description: 'Partidas recientes y destacados del periodo. limite 1 o detalle: marcador completo.',
        parameters: {
            type: 'object',
            properties: { limite: LIMITE, gamertag: GT, detalle: { type: 'boolean' }, ...P_PERIODO, ...P_JUEGO },
        },
    },
    {
        type: 'function',
        name: 'records',
        description: 'Mejores actuaciones en UNA sola partida.',
        parameters: {
            type: 'object',
            properties: { metrica: { type: 'string', enum: RECORD_METRICAS }, limite: LIMITE, gamertag: GT, ...P_PERIODO, ...P_JUEGO },
            required: ['metrica'],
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
    {
        type: 'function',
        name: 'equipos',
        description: 'Arma equipos parejos. Sin jugadores: toma a los que jugaron en el periodo (default anoche).',
        parameters: {
            type: 'object',
            // ultimas 1-100, 4-16 jugadores y 2-4 equipos los acota el handler.
            // desde/hasta (periodo "rango") no se anuncian: TOOL_DEFS chico.
            properties: {
                jugadores: { type: 'array', items: GT }, num_equipos: { type: 'integer' }, ultimas: { type: 'integer' },
                periodo: { type: 'string', enum: PERIODOS.filter(p => p !== 'rango') }, dias: P_PERIODO.dias, tipo: P_PERIODO.tipo,
            },
        },
    },
    {
        type: 'function',
        name: 'balance',
        description: 'Qué tan parejas estuvieron las partidas/equipos del periodo (default anoche): enfrentamientos, más parejo y más disparejo.',
        parameters: { type: 'object', properties: { ...P_PERIODO } },
    },
    {
        type: 'function',
        name: 'simular',
        description: 'Hipotético: quién gana y con qué probabilidad, equipo vs equipo, al mejor de N. a/b = "el equipo de X" del periodo (default anoche); o equipo_a/equipo_b con nombres.',
        parameters: {
            type: 'object',
            properties: {
                a: GT, b: GT, equipo_a: { type: 'array', items: GT }, equipo_b: { type: 'array', items: GT },
                mejor_de: { type: 'integer' }, ultimas: { type: 'integer' },
                periodo: { type: 'string', enum: PERIODOS.filter(p => p !== 'rango') }, dias: P_PERIODO.dias, tipo: P_PERIODO.tipo,
            },
        },
    },
];

/**
 * Ajusta el resultado al tope de caracteres ANTES de rendirse: primero quita
 * columnas secundarias y luego recorta la lista más pesada. Una respuesta
 * con 6 filas sirve; un "resultado_demasiado_grande" no.
 * Solo toca objetos que el handler acaba de crear (nunca los del cache).
 */
function fitSize(result) {
    let json = JSON.stringify(result);
    if (json.length <= MAX_RESULT_CHARS) return json;
    if (!result || typeof result !== 'object') return TOO_BIG;
    const r = result;
    const fits = () => { r.recortado = true; json = JSON.stringify(r); return json.length <= MAX_RESULT_CHARS; };

    if (Array.isArray(r.cols) && Array.isArray(r.filas)) {
        for (const c of COLS_OPCIONALES) {
            const i = r.cols.indexOf(c);
            if (i < 0) continue;
            r.cols.splice(i, 1);
            for (const f of r.filas) if (Array.isArray(f)) f.splice(i, 1);
            if (fits()) return json;
        }
    }
    for (let guard = 0; guard < 500; guard++) {
        let best = null, bestLen = 0;
        for (const k of LISTAS) {
            const v = r[k];
            if (!Array.isArray(v) || v.length <= 1) continue;
            const len = JSON.stringify(v).length;
            if (len > bestLen) { best = v; bestLen = len; }
        }
        if (!best) break;
        best.pop();
        if (fits()) return json;
    }
    return TOO_BIG;
}

/**
 * @param {object} ctx - contexto del server (gamesCache, outputDir, config, supabase)
 * @param {{now?: () => number, rng?: () => number}} [opts] - rng: azar de balanceTeams (inyectable en tests)
 */
function createToolRunner(ctx, { now = Date.now, rng = Math.random } = {}) {
    const minGames = clampInt(ctx.config?.LEADERBOARD_MIN_GAMES, 5, 0, 1000);

    /** apodos.json crudo: { "apodo": "Gamertag" } en el orden del archivo. */
    function loadApodos() {
        const raw = readJson(path.join(ctx.outputDir, 'ai', 'apodos.json'), {});
        const out = [];
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [apodo, tag] of Object.entries(raw)) {
                if (typeof tag === 'string' && tag.trim()) out.push([apodo, tag.trim()]);
            }
        }
        return out;
    }

    /** Gamertags del torneo (config cruda: aunque esté inactiva o a medio llenar). */
    function torneoTags() {
        const raw = loadRawConfig(ctx.outputDir);
        const tags = [];
        for (const e of Array.isArray(raw?.equipos) ? raw.equipos : []) {
            for (const j of Array.isArray(e?.jugadores) ? e.jugadores : []) {
                for (const t of Array.isArray(j?.gamertags) ? j.gamertags : []) if (typeof t === 'string') tags.push(t);
            }
        }
        return tags;
    }

    /**
     * cuentas.json: { "cuenta alterna": "Gamertag principal" }. La misma
     * persona con dos cuentas cuenta como una sola para el bot.
     * @returns {Map<string, string>} tagKey(alterna) -> principal
     */
    function loadCuentas() {
        const raw = readJson(path.join(ctx.outputDir, 'ai', 'cuentas.json'), {});
        const out = new Map();
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [alt, main] of Object.entries(raw)) {
                if (typeof main !== 'string' || !main.trim() || !tagKey(alt)) continue;
                if (tagKey(alt) !== tagKey(main)) out.set(tagKey(alt), main.trim());
            }
        }
        return out;
    }

    async function buildIndex() {
        const games = mergeAccounts(await ctx.gamesCache.getAllValidGamesWithPlayers(FORMAT), loadCuentas());
        const board = buildLeaderboard(games, { minGames });
        const apodosList = loadApodos();

        // "Conocidos" = el grupo: roster + apodos + torneo. Es lo que la gente
        // del chat reconoce; un random de matchmaking con buenas stats no.
        // Mapa tagKey -> gamertag tal como lo escribió el admin: equipos lo
        // usa para aceptar a alguien del grupo que todavía no juega (el nuevo).
        const knownTags = new Map();
        for (const t of [
            ...loadRoster(ctx.outputDir).links.map(l => l.gamertag),
            ...apodosList.map(([, tag]) => tag),
            ...torneoTags(),
        ]) {
            const k = tagKey(t);
            if (k && !knownTags.has(k)) knownTags.set(k, String(t).trim());
        }
        const known = new Set(knownTags.keys());

        const visible = new Map(); // gamertag en minúsculas -> canónico (conocidos presentes)
        const all = new Map();     // todos los que aparecen en el 4v4
        for (const p of board) {
            if (!safeTag(p.gamertag)) continue;
            all.set(lower(p.gamertag), p.gamertag);
            // Sin conocidos (instalación nueva) se cae a la regla vieja del mínimo.
            const ok = known.size ? known.has(tagKey(p.gamertag)) : p.total_games >= minGames;
            if (ok) visible.set(lower(p.gamertag), p.gamertag);
        }
        // El modelo ve la forma saneada; hay que poder volver a la canónica.
        const withSafe = m => {
            const out = new Map(m);
            for (const canon of m.values()) if (!out.has(lower(safeTag(canon)))) out.set(lower(safeTag(canon)), canon);
            return out;
        };

        const apodos = new Map();    // apodo (sin artículo) -> gamertag
        const preferido = new Map(); // tagKey -> primer apodo del archivo
        for (const [apodo, tag] of apodosList) {
            const k = sinArticulo(lower(apodo).trim());
            if (!apodos.has(k)) apodos.set(k, tag);
            const shown = safeText(apodo, 20);
            if (shown && !preferido.has(tagKey(tag))) preferido.set(tagKey(tag), shown);
        }
        return { games, board, visible, lookup: withSafe(visible), lookupAll: withSafe(all), apodos, preferido, knownTags };
    }

    /**
     * Junta los gamertags que salen en una respuesta para adjuntar sus apodos
     * una sola vez (no por fila: ahorra caracteres).
     */
    function tagger(idx) {
        const shown = new Set();
        const tag = canon => { shown.add(canon); return safeTag(canon); };
        return {
            tag,
            show: canon => (idx.visible.has(lower(canon)) ? tag(canon) : 'random'),
            apodos() {
                // Sin prototipo: un gamertag "__proto__" es una clave más, no un setter.
                const o = Object.create(null);
                let n = 0;
                for (const c of shown) {
                    const a = idx.preferido.get(tagKey(c));
                    if (a && idx.visible.has(lower(c))) { o[safeTag(c)] = a; n++; }
                }
                return n ? o : undefined;
            },
        };
    }

    /** @returns {{tag: string, aprox?: boolean, conocido?: false} | {error: string}} */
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
        const apodo = idx.apodos.get(key);
        if (apodo && idx.lookup.has(lower(apodo))) return { tag: idx.lookup.get(lower(apodo)) };
        if (idx.lookup.has(key)) return { tag: idx.lookup.get(key) };
        // Alguien de fuera del grupo nombrado EXACTO: se contesta, marcado,
        // para que el modelo aclare que no es del grupo. Nunca aproximado.
        if (idx.lookupAll.has(full)) return { tag: idx.lookupAll.get(full), conocido: false };
        // Sin espacios ni signos: "jks" / "jkssss" -> "Jk sssss", "elt aao" -> "eL T AA O".
        // Igual exacto primero; si no, prefijo de 3+ que case con UN solo conocido.
        const compact = v => lower(v).replace(/[^a-z0-9]/g, '');
        const ck = compact(key);
        if (ck.length >= 3) {
            const tags = [...new Set(idx.lookup.values())];
            const same = tags.filter(t => compact(t) === ck);
            if (same.length === 1) return { tag: same[0] };
            const pre = tags.filter(t => compact(t).startsWith(ck));
            if (pre.length === 1) return { tag: pre[0], aprox: true };
        }
        // Coincidencia aproximada (solo contra conocidos) con 3+ caracteres:
        // con 1-2 la regla de subcadena de matchGamertag casaría con cualquiera.
        if (key.length >= 3) {
            const m = matchGamertag(key, idx.lookup);
            if (m.exact) return { tag: m.exact };
            if (m.suggestion) return { tag: m.suggestion, aprox: true };
        }
        // Error de dedo contra los APODOS ("taoo" -> "tao"/"taao"): 1 letra de
        // diferencia (2 con 7+), y solo si todos los que casan son la misma persona.
        if (ck.length >= 4) {
            const maxD = ck.length >= 7 ? 2 : 1;
            const hits = new Set();
            for (const [ap, tag] of idx.apodos) {
                const ak = compact(ap);
                if (ak.length >= 3 && Math.abs(ak.length - ck.length) <= maxD
                    && levenshtein(ak, ck) <= maxD && idx.lookup.has(lower(tag))) hits.add(idx.lookup.get(lower(tag)));
            }
            if (hits.size === 1) return { tag: [...hits][0], aprox: true };
        }
        return { error: 'jugador_no_encontrado', buscado: safeTag(raw) };
    }

    const flags = r => ({ ...(r.aprox ? { aprox: true } : {}), ...(r.conocido === false ? { conocido: false } : {}) });

    /** Mapa pedido -> nombre real de los que existen (exacto, subcadena o typo). */
    function resolveMap(input, games) {
        const key = mapKey(input);
        if (key.length < 3) return null;
        const names = new Map();
        for (const g of games) if (g.map_name && !names.has(mapKey(g.map_name))) names.set(mapKey(g.map_name), g.map_name);
        if (names.has(key)) return names.get(key);
        let best = null, bestDist = Infinity;
        for (const [k, name] of names) {
            if (k.length < 3) continue;
            const dist = (k.includes(key) || key.includes(k)) ? Math.abs(k.length - key.length)
                : (key.length >= 4 && levenshtein(key, k) <= 2 ? 100 + levenshtein(key, k) : Infinity);
            if (dist < bestDist) { best = name; bestDist = dist; }
        }
        return best;
    }

    function mapasDisponibles(games) {
        const n = new Map();
        for (const g of games) if (g.map_name) n.set(g.map_name, (n.get(g.map_name) || 0) + 1);
        return [...n].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([m]) => safeText(m)).filter(Boolean);
    }

    /**
     * Periodo + tipo (+ mapa/modo) sobre las partidas del índice.
     * El periodo va primero sobre TODO el 4v4: "la última sesión" es la
     * última noche, aunque luego se filtre a customs.
     */
    function applyFilters(a, idx, { juego = false } = {}) {
        const pr = resolvePeriod(a, now());
        if (pr.error) return { error: pr.error, formato: pr.formato };
        let games = pr.filter(idx.games);
        const meta = { periodo: pr.label };
        const tipo = TIPOS.includes(a.tipo) ? a.tipo : 'todas';
        if (tipo !== 'todas') {
            const mm = tipo === 'matchmaking';
            games = games.filter(g => (tipoDe(g) === 'mm') === mm);
            meta.tipo = tipo;
        }
        if (juego) {
            if (typeof a.mapa === 'string' && a.mapa.trim()) {
                const m = resolveMap(a.mapa.slice(0, 30), idx.games);
                if (!m) return { error: 'mapa_no_encontrado', buscado: safeText(a.mapa), mapas_disponibles: mapasDisponibles(idx.games) };
                games = games.filter(g => mapKey(g.map_name) === mapKey(m));
                meta.mapa = safeText(m);
            }
            if (MODOS.includes(a.modo)) {
                games = games.filter(g => modoDe(g) === a.modo);
                meta.modo = a.modo;
            }
        }
        meta.partidas_del_grupo_en_periodo = games.length;
        return { games, pr, meta };
    }

    function ranking(a, idx) {
        const f = applyFilters(a, idx, { juego: true });
        if (f.error) return f;
        const metrica = METRICAS.includes(a.metrica) ? a.metrica : 'slayer';
        const orden = a.orden === 'peor' ? 'peor' : 'mejor';
        const limite = clampInt(a.limite, 5, 1, 10);
        const minPj = minPartidas(f.pr, minGames);
        const T = tagger(idx);

        const valor = {
            slayer: p => p.slayer_score,
            kd: p => p.overall_kd,
            kda: p => p.kda,
            kills: p => p.total_kills,
            asistencias: p => p.total_assists,
            muertes: p => p.total_deaths,
            kills_por_partida: p => (p.total_games ? round2(p.total_kills / p.total_games) : 0),
            victorias: p => p.wins,
            derrotas: p => p.losses,
            winrate: p => (p.total_games ? Math.round((p.wins / p.total_games) * 100) : 0),
            partidas: p => p.total_games,
            racha_kills: p => p.best_spree,
        }[metrica];

        const rows = buildLeaderboard(f.games, { minGames: minPj })
            .filter(p => idx.visible.has(lower(p.gamertag)) && p.total_games >= minPj)
            .sort((x, y) => (valor(y) - valor(x)) || (y.total_games - x.total_games));
        const pick = orden === 'peor' ? rows.slice(-limite).reverse() : rows.slice(0, limite);

        return {
            ...f.meta, metrica, orden,
            jugadores_en_tabla: rows.length,
            min_partidas: minPj,
            cols: ['pos', 'gt', 'valor', 'pj', 'v', 'd', 'kd', 'kda', 'k', 'm', 'a', 'slayer', 'tier'],
            filas: pick.map(p => [
                rows.indexOf(p) + 1, T.tag(p.gamertag), valor(p), p.total_games, p.wins, p.losses,
                p.overall_kd, p.kda, p.total_kills, p.total_deaths, p.total_assists, p.slayer_score, p.tier,
            ]),
            apodos: T.apodos(),
        };
    }

    function jugador(a, idx, senderTag) {
        const r = resolveTag(a.gamertag, idx, senderTag);
        if (r.error) return r;
        const f = applyFilters(a, idx);
        if (f.error) return f;
        const T = tagger(idx);
        let { games } = f;
        // "sus últimas 20 partidas": se recorta DESPUÉS de los demás filtros a
        // las N más recientes en las que jugó (los juegos vienen reciente -> antiguo).
        const ultimas = Number.isInteger(a.ultimas) ? Math.min(Math.max(a.ultimas, 1), 100) : null;
        if (ultimas) {
            games = games.filter(g => (g.players || []).some(p => lower(p.gamertag) === lower(r.tag))).slice(0, ultimas);
            f.meta.periodo = `sus últimas ${games.length} partidas` + (f.meta.periodo && !/todo/.test(f.meta.periodo) ? ` (${f.meta.periodo})` : '');
            delete f.meta.partidas_del_grupo_en_periodo; // ya no es "del grupo": pj lo dice
        }
        const profile = computePlayerProfile(games, r.tag);
        if (!profile) return { gt: T.tag(r.tag), ...flags(r), ...f.meta, pj: 0, no_jugo_en_este_periodo: true, apodos: T.apodos() };

        const ranked = idx.board.filter(p => !p.is_placement && idx.visible.has(lower(p.gamertag)));
        const pos = r.conocido === false ? -1 : ranked.findIndex(p => lower(p.gamertag) === lower(r.tag));
        const entry = buildLeaderboard(games, { minGames }).find(p => lower(p.gamertag) === lower(r.tag));
        const racha = computeStreaks(games, r.tag);

        const duplas = [];
        for (const [key, d] of computeDuoRecords(games)) {
            const [x, y] = key.split('|');
            const otro = x === lower(r.tag) ? y : (y === lower(r.tag) ? x : null);
            if (!otro || !idx.visible.has(otro)) continue;
            duplas.push({ canon: idx.visible.get(otro), pj: d.games, v: d.wins, d: d.losses });
        }
        duplas.sort((x, y) => y.pj - x.pj);

        return {
            gt: T.tag(profile.gamertag),
            ...flags(r),
            ...f.meta,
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
            duplas: duplas.slice(0, 4).map(d => ({ con: T.tag(d.canon), pj: d.pj, v: d.v, d: d.d })),
            ultimas: profile.history.slice(0, 5).map(h => ({
                fecha: fecha(h.timestamp), mapa: safeText(h.map_name), r: res(h.result),
                k: h.kills, m: h.deaths, a: h.assists,
            })),
            apodos: T.apodos(),
        };
    }

    function versus(a, idx, senderTag) {
        const ra = resolveTag(a.a, idx, senderTag);
        if (ra.error) return { ...ra, lado: 'a' };
        const rb = resolveTag(a.b, idx, senderTag);
        if (rb.error) return { ...rb, lado: 'b' };
        if (lower(ra.tag) === lower(rb.tag)) return { error: 'son_el_mismo_jugador' };
        const f = applyFilters(a, idx);
        if (f.error) return f;
        const T = tagger(idx);

        const h = computeH2H(f.games, ra.tag, rb.tag);
        const fuera = [ra, rb].filter(x => x.conocido === false).map(x => safeTag(x.tag));
        return {
            a: T.tag(h.p1), b: T.tag(h.p2),
            ...((ra.aprox || rb.aprox) ? { aprox: true } : {}),
            ...(fuera.length ? { conocido: false, no_son_del_grupo: fuera } : {}),
            ...f.meta,
            como_rivales: { pj: h.rivals.total, gana_a: h.rivals.p1Wins, gana_b: h.rivals.p2Wins, empates: h.rivals.draws },
            como_equipo: { pj: h.duo.total, v: h.duo.wins, d: h.duo.losses, e: h.duo.draws },
            ultimas: h.shared.slice(0, 3).map(s => ({
                fecha: fecha(s.timestamp), mapa: safeText(s.map_name), mismo_equipo: s.same_team,
                a: { k: s.p1.kills, m: s.p1.deaths, r: res(s.p1.result) },
                b: { k: s.p2.kills, m: s.p2.deaths, r: res(s.p2.result) },
            })),
            apodos: T.apodos(),
        };
    }

    /** Marcador completo de una partida: por equipo, conocidos por nombre y el resto "random". */
    function scoreboard(g, T) {
        const outcomes = teamOutcomes(g);
        const teams = new Map();
        for (const p of g.players || []) {
            const tid = p.team_id ?? 0;
            if (!teams.has(tid)) teams.set(tid, { score: 0, members: [] });
            const t = teams.get(tid);
            t.score += num(p.score);
            t.members.push(p);
        }
        return [...teams.values()].sort((x, y) => y.score - x.score).map(t => ({
            score: t.score,
            r: res(outcomes.get(t.members[0].gamertag)),
            jugadores: [...t.members].sort((x, y) => num(y.kills) - num(x.kills))
                .map(p => [T.show(p.gamertag), num(p.kills), num(p.deaths), num(p.assists)]),
        }));
    }

    function partidas(a, idx, senderTag) {
        // Compatibilidad: sesion "ultima" (esquema viejo) = periodo ultima_sesion.
        const args = (a.sesion === 'ultima' && a.periodo == null) ? { ...a, periodo: 'ultima_sesion' } : a;
        const limite = clampInt(args.limite, 5, 1, 10);
        const T = tagger(idx);
        const out = {};
        let who = null;
        if (args.gamertag) {
            who = resolveTag(args.gamertag, idx, senderTag);
            if (who.error) return who;
        }
        const f = applyFilters(args, idx, { juego: true });
        if (f.error) return f;
        let { games } = f;
        if (who) {
            games = games.filter(g => (g.players || []).some(p => lower(p.gamertag) === lower(who.tag)));
            out.gt = T.tag(who.tag);
            Object.assign(out, flags(who));
        }
        Object.assign(out, f.meta, { total: games.length });

        // Destacados (solo del grupo) cuando se pide un periodo acotado.
        if (f.pr.periodo !== 'todo' && games.length) {
            const dest = buildLeaderboard(games, { minGames: 1 })
                .filter(p => idx.visible.has(lower(p.gamertag)))
                .sort((x, y) => (y.total_kills - y.total_deaths) - (x.total_kills - x.total_deaths));
            const fila = p => ({ gt: T.tag(p.gamertag), pj: p.total_games, k: p.total_kills, m: p.total_deaths, kd: p.overall_kd });
            const crono = [...games].sort((x, y) => new Date(x.timestamp) - new Date(y.timestamp));
            out.resumen = {
                desde: fecha(crono[0].timestamp),
                mejores: dest.slice(0, 3).map(fila),
                peores: dest.length > 3 ? dest.slice(-2).reverse().map(fila) : [],
            };
        }

        const list = games.slice(0, limite);
        out.partidas = list.map(g => {
            const outcomes = teamOutcomes(g);
            const scores = new Map();
            let mvp = null;
            for (const p of g.players || []) {
                const tid = p.team_id ?? 0;
                scores.set(tid, (scores.get(tid) || 0) + num(p.score));
                const kda = (num(p.kills) + num(p.assists)) / Math.max(num(p.deaths), 1);
                if (!mvp || kda > mvp.kda) mvp = { kda, p };
            }
            const ganadores = (g.players || []).filter(p => outcomes.get(p.gamertag) === 'W').map(p => T.show(p.gamertag));
            return {
                fecha: fecha(g.timestamp),
                mapa: safeText(g.map_name),
                modo: safeText(g.game_type_name, 20),
                tipo: tipoDe(g),
                marcador: [...scores.values()].sort((x, y) => y - x).join('-'),
                ganadores: ganadores.length ? ganadores : 'empate',
                mvp: mvp ? `${T.show(mvp.p.gamertag)} ${mvp.p.kills}-${mvp.p.deaths}` : null,
            };
        });
        if (list.length && (limite === 1 || args.detalle === true)) out.detalle = scoreboard(list[0], T);
        out.apodos = T.apodos();
        return out;
    }

    function records(a, idx, senderTag) {
        let who = null;
        if (a.gamertag) {
            who = resolveTag(a.gamertag, idx, senderTag);
            if (who.error) return who;
        }
        const f = applyFilters(a, idx, { juego: true });
        if (f.error) return f;
        const metrica = RECORD_METRICAS.includes(a.metrica) ? a.metrica : 'kills';
        const limite = clampInt(a.limite, 5, 1, 10);
        const T = tagger(idx);
        const valor = {
            kills: p => num(p.kills),
            kd: p => (num(p.deaths) > 0 ? round2(num(p.kills) / num(p.deaths)) : num(p.kills)),
            racha: p => num(p.most_kills_in_a_row),
            asistencias: p => num(p.assists),
            muertes: p => num(p.deaths),
            score: p => num(p.score),
        }[metrica];

        const rows = [];
        for (const g of f.games) {
            for (const p of g.players || []) {
                const ok = who ? lower(p.gamertag) === lower(who.tag) : idx.visible.has(lower(p.gamertag));
                if (ok) rows.push({ g, p, v: valor(p) });
            }
        }
        rows.sort((x, y) => (y.v - x.v) || (num(y.p.kills) - num(x.p.kills))
            || (new Date(y.g.timestamp) - new Date(x.g.timestamp)));
        return {
            ...(who ? { gt: T.tag(who.tag), ...flags(who) } : {}),
            ...f.meta, metrica,
            cols: ['gt', 'valor', 'k', 'm', 'a', 'mapa', 'fecha', 'tipo'],
            filas: rows.slice(0, limite).map(({ g, p, v }) => [
                T.tag(p.gamertag), v, num(p.kills), num(p.deaths), num(p.assists), safeText(g.map_name, 20), fecha(g.timestamp), tipoDe(g),
            ]),
            apodos: T.apodos(),
        };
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

    /**
     * Nombre pedido para armar equipos. Igual que resolveTag, pero además
     * acepta a alguien del grupo (roster/apodos/torneo) que aún no tiene
     * partidas: si lo nombran para la reta, va a jugar, y negarse a armar
     * los equipos por eso sería peor que darle un rating provisional.
     */
    function resolveForTeams(input, idx, senderTag) {
        const r = resolveTag(input, idx, senderTag);
        if (!r.error || r.error === 'falta_gamertag' || r.error === 'quien_pregunta_no_esta_vinculado') return r;
        let raw = String(input == null ? '' : input).trim().slice(0, 32);
        if (/^(yo|mi|mio|mío|me)$/i.test(raw)) raw = senderTag || '';
        const key = sinArticulo(lower(raw));
        for (const cand of [raw, idx.apodos.get(key), key]) {
            const canon = cand && idx.knownTags.get(tagKey(cand));
            if (canon) return { tag: canon, sinPartidas: true };
        }
        return r;
    }

    /**
     * "Legit Tomm" (faltó el separador): si el nombre completo no existe (o
     * solo casa aproximado) pero sus palabras, en orden, son 2+ jugadores
     * que casan sin aproximar, se parte. Un gamertag real con espacios
     * ("Zeuz Zee") resuelve completo antes y nunca llega aquí.
     * @returns {object[]} uno o varios resultados de resolveForTeams
     */
    function resolveMany(input, idx, senderTag) {
        const r = resolveForTeams(input, idx, senderTag);
        if (!r.error && !r.aprox) return [r];
        const words = String(input == null ? '' : input).trim().split(/\s+/).filter(Boolean);
        if (words.length < 2 || words.length > 8) return [r];
        const strict = s => {
            const x = resolveForTeams(s, idx, senderTag);
            return x.error || x.aprox ? null : x;
        };
        // Partición en tramos consecutivos; gana la de MENOS piezas (respeta
        // gamertags de varias palabras dentro del texto pegado).
        const best = new Array(words.length + 1).fill(null);
        best[0] = [];
        for (let i = 1; i <= words.length; i++) {
            for (let j = 0; j < i; j++) {
                if (!best[j]) continue;
                const x = strict(words.slice(j, i).join(' '));
                if (x && (!best[i] || best[j].length + 1 < best[i].length)) best[i] = [...best[j], x];
            }
        }
        const parts = best[words.length];
        return parts && parts.length >= 2 ? parts : [r];
    }

    const PERIOD_KEYS = ['periodo', 'dias', 'desde', 'hasta'];
    const hasPeriod = a => PERIOD_KEYS.some(k => a[k] != null && a[k] !== '');

    /**
     * "Arma equipos con los de anoche": sin lista, los jugadores salen del
     * periodo (default la última sesión). Solo gente del grupo; los que más
     * jugaron primero y, a igualdad, el que jugó más tarde (sigue conectado).
     * Por default 8 (dos de 4); con num_equipos, 4 por equipo.
     */
    function poolFromPeriod(a, idx, numEq) {
        const args = hasPeriod(a) ? a : { ...a, periodo: 'ultima_sesion' };
        const f = applyFilters(args, idx);
        if (f.error) return f;
        const cnt = new Map();
        for (const g of f.games) {
            const ts = new Date(g.timestamp).getTime() || 0;
            for (const p of g.players || []) {
                const k = lower(p.gamertag);
                if (!idx.visible.has(k)) continue;
                const c = cnt.get(k) || { tag: idx.visible.get(k), n: 0, last: 0 };
                c.n++;
                c.last = Math.max(c.last, ts);
                cnt.set(k, c);
            }
        }
        const list = [...cnt.values()].sort((x, y) => (y.n - x.n) || (y.last - x.last));
        const k = numEq || 2;
        let size = Math.min(numEq ? 4 * k : 8, list.length);
        size -= size % k;
        if (k === 2 && size % 2) size--;
        if (size < Math.max(4, 2 * k)) {
            return { error: 'pocos_jugadores_en_periodo', jugadores: list.length, ...f.meta };
        }
        return { tags: list.slice(0, size).map(x => x.tag), banca: list.slice(size).map(x => x.tag), args, meta: f.meta };
    }

    /**
     * Rating de cada jugador para armar/simular equipos. Ventana: ultimas N >
     * periodo > últimas 20 de cada uno; jalado hacia SU histórico (K=EQ_K)
     * para que una racha corta no lo voltee todo.
     * @param {Array<{tag: string}>} resueltos
     */
    function rateTags(resueltos, a, idx) {
        const ultimas = a.ultimas == null ? null : clampInt(a.ultimas, null, 1, 100);
        const conPeriodo = ultimas == null && hasPeriod(a);
        const f = applyFilters(conPeriodo ? a : { tipo: a.tipo }, idx);
        if (f.error) return f;
        const porJugador = conPeriodo ? null : (ultimas || EQ_DEFAULT_ULTIMAS);
        // Copia ordenada reciente -> antiguo: no se confía en el orden del
        // cache y nunca se reordena su arreglo.
        const recientes = porJugador ? [...f.games].sort((x, y) => new Date(y.timestamp) - new Date(x.timestamp)) : null;
        const periodoIdx = conPeriodo ? computeSkillIndex(f.games) : null;
        // Histórico = TODO el 4v4 (sin tipo ni periodo): "cómo juega
        // normalmente", el ancla contra la que se mide la racha.
        const hist = computeSkillIndex(idx.games);
        const jugadores = resueltos.map(r => {
            const k = lower(r.tag);
            const h = hist.byLower.get(k);
            const base = h && h.games > 0 ? shrinkSkill(h.score, h.games, hist.mean) : hist.mean;
            let win;
            if (porJugador) {
                const mias = recientes.filter(g => (g.players || []).some(p => lower(p.gamertag) === k)).slice(0, porJugador);
                win = mias.length ? computeSkillIndex(mias).byLower.get(k) : null;
            } else win = periodoIdx.byLower.get(k);
            const n = win ? win.games : 0;
            const skill = n ? (n * win.score + EQ_K * base) / (n + EQ_K) : base;
            const diff = skill - base;
            return {
                r, skill, n,
                estimado: !h || h.games === 0 || n < EQ_MIN_PJ,
                forma: diff >= EQ_FORMA_PTS ? 'arriba' : diff <= -EQ_FORMA_PTS ? 'abajo' : 'igual',
            };
        });
        return { f, porJugador, jugadores };
    }

    function equipos(a, idx, senderTag) {
        const numEq = a.num_equipos == null ? null : clampInt(a.num_equipos, 2, 2, 4);
        // Sin lista (o lista vacía) = automático. Basura en vez de lista
        // (texto, objeto) es error del modelo: se rechaza, no se adivina.
        const auto = a.jugadores == null || (Array.isArray(a.jugadores) && a.jugadores.length === 0);
        let pool = null;
        if (auto) {
            pool = poolFromPeriod(a, idx, numEq);
            if (pool.error) return pool;
        }
        const pedidos = auto ? pool.tags : (Array.isArray(a.jugadores) ? a.jugadores : []);
        // Tope ANTES de resolver: con más de 16 no hay balance posible y no
        // vale la pena resolver una lista arbitrariamente larga del modelo.
        if (pedidos.length > 16) return { error: 'demasiados_jugadores', jugadores: pedidos.length, maximo: 16 };

        const resueltos = [];
        const noEncontrados = [];
        let nota;
        for (const p of pedidos) {
            for (const r of resolveMany(p, idx, senderTag)) {
                if (r.error) {
                    noEncontrados.push(r.buscado || safeTag(p) || '?');
                    if (r.nota) nota = r.nota;
                } else resueltos.push(r);
            }
        }
        if (noEncontrados.length) {
            // Sugerencias = gente del grupo que juega y NO está ya en la lista:
            // con eso el modelo puede preguntar "¿xyz es Pepe o Toro?".
            const ya = new Set(resueltos.map(r => lower(r.tag)));
            const T = tagger(idx);
            const sugerencias = idx.board
                .filter(p => idx.visible.has(lower(p.gamertag)) && !ya.has(lower(p.gamertag)))
                .sort((x, y) => y.total_games - x.total_games).slice(0, 6).map(p => T.tag(p.gamertag));
            return {
                error: 'jugadores_no_encontrados', no_encontrados: noEncontrados,
                ...(nota ? { nota } : {}),
                ...(sugerencias.length ? { sugerencias } : {}),
                apodos: T.apodos(),
            };
        }
        if (resueltos.length > 16) return { error: 'demasiados_jugadores', jugadores: resueltos.length, maximo: 16 };
        // El mismo jugador por apodo y por gamertag es casi seguro un error de
        // quien pregunta: armar equipos con alguien "dos veces" no tiene sentido.
        const vistos = new Set();
        const repetidos = [];
        for (const r of resueltos) {
            const k = lower(r.tag);
            if (!vistos.has(k)) vistos.add(k);
            else if (!repetidos.includes(safeTag(r.tag))) repetidos.push(safeTag(r.tag));
        }
        if (repetidos.length) return { error: 'jugadores_repetidos', repetidos };
        // Misma regla que !equipos (validateRoster), pero devolviendo códigos:
        // el texto en español lo pone el modelo con su estilo.
        const k = numEq || 2;
        const n = resueltos.length;
        if (k === 2 && !validateRoster(resueltos.map(r => r.tag)).ok) {
            return n < 4 ? { error: 'faltan_jugadores', jugadores: n, minimo: 4 } : { error: 'numero_impar', jugadores: n };
        }
        if (k > 2 && (n < 2 * k || n % k !== 0)) {
            return { error: 'no_se_reparten_parejo', jugadores: n, equipos: k };
        }

        // Ventana: ultimas N > periodo > últimas 20 de cada uno. "tipo" aplica
        // siempre; el periodo solo si lo pidieron (applyFilters sin periodo = todo).
        // Automático sin "ultimas": se califica con lo que jugaron en ESE periodo
        // (jalado hacia su histórico), que es lo que pidió quien pregunta.
        const winArgs = auto ? { ...pool.args, ultimas: a.ultimas } : a;
        const rated = rateTags(resueltos, winArgs, idx);
        if (rated.error) return rated;
        const { f, porJugador, jugadores } = rated;
        const T = tagger(idx);

        const byName = new Map(jugadores.map(j => [j.r.tag, j]));
        const res = balanceKTeams(jugadores.map(j => ({ name: j.r.tag, skill: j.skill })), k, rng);
        const fila = name => {
            const j = byName.get(name);
            return { gt: T.tag(name), rating: Math.round(j.skill * 10) / 10, forma: j.forma, pj_ventana: j.n };
        };
        const equipo = names => names.map(fila).sort((x, y) => y.rating - x.rating);
        const lista = pred => jugadores.filter(pred).map(j => safeTag(j.r.tag));
        const estimados = lista(j => j.estimado);
        const aprox = lista(j => j.r.aprox);
        const fuera = lista(j => j.r.conocido === false);

        const reparto = k === 2
            ? { equipo_a: equipo(res.teams[0]), equipo_b: equipo(res.teams[1]), fuerza_a: res.strengths[0], fuerza_b: res.strengths[1] }
            : { equipos: res.teams.map(equipo), fuerzas: res.strengths };
        return {
            ...(auto ? { elegidos: `los ${n} del grupo que más jugaron (${pool.meta.periodo})` } : {}),
            ...(auto && pool.banca.length ? { banca: pool.banca.map(t => T.tag(t)) } : {}),
            ventana: porJugador ? `últimas ${porJugador} partidas de cada uno` : f.meta.periodo,
            ...(f.meta.tipo ? { tipo: f.meta.tipo } : {}),
            parejo_pct: res.balancePct,
            nivel: balanceLabel(res.balancePct),
            ...reparto,
            ...(estimados.length ? { estimados } : {}),
            ...(aprox.length ? { aprox } : {}),
            ...(fuera.length ? { conocido: false, no_son_del_grupo: fuera } : {}),
            apodos: T.apodos(),
        };
    }

    /**
     * ¿Qué tan parejas estuvieron las retas? Por partida: qué tan cerrado
     * quedó el marcador y qué tan parejos eran los equipos "en papel"
     * (rating histórico de cada quien). Luego se agrupan por enfrentamiento
     * (los mismos 2 equipos) para decir cuál fue el más parejo y el más
     * disparejo. Por default la última sesión y solo customs (en matchmaking
     * los equipos no los arma el grupo); si no hubo customs, todas.
     */
    function balance(a, idx) {
        const args = hasPeriod(a) ? { ...a } : { ...a, periodo: 'ultima_sesion' };
        let f = applyFilters({ ...args, tipo: a.tipo || 'customs' }, idx);
        if (f.error) return f;
        if (!a.tipo && f.games.length === 0) f = applyFilters({ ...args, tipo: 'todas' }, idx);
        const T = tagger(idx);
        const hist = computeSkillIndex(idx.games);
        const rating = tag => {
            const h = hist.byLower.get(lower(tag));
            return h && h.games > 0 ? shrinkSkill(h.score, h.games, hist.mean) : hist.mean;
        };
        const pct = (x, y) => (x + y > 0 ? Math.round(100 * (1 - Math.abs(x - y) / (x + y))) : 100);

        const crono = [...f.games].sort((x, y) => new Date(x.timestamp) - new Date(y.timestamp));
        const enf = new Map();
        const partidas = [];
        const tot = { cerradas: 0, palizas: 0, conFavorito: 0, favoritoGano: 0 };
        for (const g of crono) {
            const teams = new Map();
            for (const p of g.players || []) {
                const tid = p.team_id ?? 0;
                if (!teams.has(tid)) teams.set(tid, { score: 0, kills: 0, tags: [] });
                const t = teams.get(tid);
                t.score += num(p.score);
                t.kills += num(p.kills);
                t.tags.push(p.gamertag);
            }
            if (teams.size !== 2) continue;
            const [A, B] = [...teams.values()].map(t => ({
                ...t, key: t.tags.map(lower).sort().join('|'), fuerza: t.tags.reduce((s2, x) => s2 + rating(x), 0),
            })).sort((x, y) => (x.key < y.key ? -1 : 1));
            const id = `${A.key}#${B.key}`;
            if (!enf.has(id)) {
                enf.set(id, { n: enf.size + 1, A, B, pj: 0, va: 0, vb: 0, emp: 0, cerr: 0, killsA: 0, killsB: 0, papel: pct(A.fuerza, B.fuerza) });
            }
            const e = enf.get(id);
            const cerrado = Math.round(100 * (1 - Math.abs(A.score - B.score) / Math.max(A.score, B.score, 1)));
            e.pj++;
            e.cerr += cerrado;
            if (cerrado >= 80) tot.cerradas++;
            if (cerrado < 50) tot.palizas++;
            // Favorito "en papel" con 3%+ de ventaja de rating: ¿ganó?
            if (A.score !== B.score && Math.abs(A.fuerza - B.fuerza) / Math.max(A.fuerza + B.fuerza, 1) >= 0.015) {
                tot.conFavorito++;
                if ((A.fuerza > B.fuerza) === (A.score > B.score)) tot.favoritoGano++;
            }
            e.killsA += A.kills;
            e.killsB += B.kills;
            if (A.score > B.score) e.va++; else if (B.score > A.score) e.vb++; else e.emp++;
            partidas.push({ enf: e.n, mapa: safeText(g.map_name, 16), modo: safeText(g.game_type_name, 18), marcador: `${A.score}-${B.score}`, cerrado_pct: cerrado });
        }
        if (!enf.size) return { ...f.meta, enfrentamientos: [], nota: 'no_hubo_partidas_de_dos_equipos' };

        const nombres = tags => [...tags].sort((x, y) => rating(y) - rating(x)).map(t => T.show(t));
        const lista = [...enf.values()].map(e => {
            const serie = e.pj > 0 ? Math.round(100 * (1 - Math.abs(e.va - e.vb) / e.pj)) : 100;
            const cerrado = Math.round(e.cerr / e.pj);
            // Índice: el marcador pesa más que el papel; la serie castiga barridas.
            const indice = Math.round(0.5 * cerrado + 0.3 * serie + 0.2 * e.papel);
            return {
                n: e.n,
                equipo_a: nombres(e.A.tags), equipo_b: nombres(e.B.tags),
                pj: e.pj, serie: `${e.va}-${e.vb}${e.emp ? `-${e.emp}` : ''}`,
                kills: `${e.killsA}-${e.killsB}`,
                papel_pct: e.papel, favorito_papel: e.A.fuerza === e.B.fuerza ? null : (e.A.fuerza > e.B.fuerza ? 'a' : 'b'),
                cerrado_prom_pct: cerrado, indice_parejo: indice,
            };
        });
        const orden = [...lista].sort((x, y) => (y.indice_parejo - x.indice_parejo) || (y.pj - x.pj));
        // Con 1 sola partida un enfrentamiento puede salir "perfecto" de chiripa:
        // para mejor/peor se prefieren los de 2+ partidas si los hay.
        const serios = orden.filter(e => e.pj >= 2);
        const base = serios.length >= 2 ? serios : orden;
        const jugadas = partidas.length;
        return {
            ...f.meta,
            resumen: {
                partidas_2_equipos: jugadas,
                enfrentamientos: lista.length,
                cerradas: tot.cerradas,
                palizas: tot.palizas,
                cerrado_prom_pct: jugadas ? Math.round(partidas.reduce((x, p2) => x + p2.cerrado_pct, 0) / jugadas) : 0,
                favorito_en_papel_gano: `${tot.favoritoGano} de ${tot.conFavorito}`,
            },
            criterio: 'cerrada = marcador a 80%+; paliza = menos de 50%. indice_parejo 0-100 = 50% marcador + 30% serie repartida + 20% parejos en papel (rating histórico)',
            mas_parejo: base[0].n,
            mas_disparejo: base[base.length - 1].n,
            // Primero el más parejo y el más disparejo: si hay que recortar, se quedan.
            enfrentamientos: [base[0], base[base.length - 1], ...orden.filter(e => e !== base[0] && e !== base[base.length - 1])].slice(0, 6),
            partidas: partidas.slice(-12),
            apodos: T.apodos(),
        };
    }

    /**
     * "El equipo de X" en el periodo: la alineación con la que X jugó más
     * veces (a igualdad, la más reciente). Devuelve los gamertags tal cual.
     */
    function lineupOf(tag, games) {
        const k = lower(tag);
        const seen = new Map();
        for (const g of games) {
            const teams = new Map();
            for (const p of g.players || []) {
                const tid = p.team_id ?? 0;
                if (!teams.has(tid)) teams.set(tid, []);
                teams.get(tid).push(p.gamertag);
            }
            for (const tags of teams.values()) {
                if (!tags.some(t => lower(t) === k)) continue;
                const key = tags.map(lower).sort().join('|');
                const ts = new Date(g.timestamp).getTime() || 0;
                const c = seen.get(key) || { tags, n: 0, last: 0 };
                c.n++;
                c.last = Math.max(c.last, ts);
                seen.set(key, c);
            }
        }
        const best = [...seen.values()].sort((x, y) => (y.n - x.n) || (y.last - x.last))[0];
        return best ? { tags: best.tags, veces: best.n } : null;
    }

    /** Probabilidad de ganar una serie a primero en m, y cada marcador posible. */
    /** {res:"0-2", gana:'b'} -> "2-0 a favor de equipo_b" (ganador primero). */
    function conGanador(x) {
        const res = x.gana === 'b' ? x.res.split('-').reverse().join('-') : x.res;
        return `${res} a favor de equipo_${x.gana}`;
    }

    function seriesOdds(p, mejorDe) {
        const m = Math.ceil(mejorDe / 2);
        const comb = (n, r) => { let c = 1; for (let i = 1; i <= r; i++) c = c * (n - r + i) / i; return c; };
        const q = 1 - p;
        const marcadores = [];
        for (let j = 0; j < m; j++) {
            marcadores.push({ res: `${m}-${j}`, gana: 'a', p: comb(m - 1 + j, j) * p ** m * q ** j });
            marcadores.push({ res: `${j}-${m}`, gana: 'b', p: comb(m - 1 + j, j) * q ** m * p ** j });
        }
        const pa = marcadores.filter(x => x.gana === 'a').reduce((t, x) => t + x.p, 0);
        marcadores.sort((x, y) => y.p - x.p);
        return { pa, marcadores };
    }

    function simular(a, idx, senderTag) {
        const mejorDe = SIM_MEJOR_DE.includes(Number(a.mejor_de)) ? Number(a.mejor_de) : 3;
        const args = hasPeriod(a) ? a : { ...a, periodo: 'ultima_sesion' };
        const f = applyFilters(args, idx);
        if (f.error) return f;

        const lado = (lista, capitan, cual) => {
            if (Array.isArray(lista) && lista.length) {
                if (lista.length > 8) return { error: 'demasiados_jugadores', equipo: cual };
                const out = [];
                for (const x of lista) {
                    for (const r of resolveMany(x, idx, senderTag)) {
                        if (r.error) return { error: 'jugadores_no_encontrados', equipo: cual, no_encontrados: [r.buscado || safeTag(x) || '?'] };
                        out.push(r.tag);
                    }
                }
                if (out.length > 8) return { error: 'demasiados_jugadores', equipo: cual };
                return { tags: out, origen: 'nombrados' };
            }
            if (capitan == null || capitan === '') return { error: 'falta_equipo', equipo: cual };
            const r = resolveTag(capitan, idx, senderTag);
            if (r.error) return { ...r, equipo: cual };
            const l = lineupOf(r.tag, f.games);
            if (l) return { tags: l.tags, origen: `el equipo con el que ${safeTag(r.tag)} jugó más (${l.veces})`, capitan: r.tag };
            // No jugó en el periodo: su equipo más usado en sus últimas 10 partidas.
            const k = lower(r.tag);
            const suyas = idx.games.filter(g => (g.players || []).some(p => lower(p.gamertag) === k))
                .sort((x, y) => new Date(y.timestamp) - new Date(x.timestamp)).slice(0, 10);
            const l2 = suyas.length ? lineupOf(r.tag, suyas) : null;
            if (!l2) return { error: 'no_jugo_en_este_periodo', equipo: cual, gt: safeTag(r.tag), ...f.meta };
            return { tags: l2.tags, origen: `no jugó en el periodo: su equipo más reciente (${fecha(suyas[0].timestamp)})`, capitan: r.tag };
        };
        const A = lado(a.equipo_a, a.a, 'a');
        if (A.error) return A;
        const B = lado(a.equipo_b, a.b, 'b');
        if (B.error) return B;
        const enA = new Set(A.tags.map(lower));
        const comunes = B.tags.filter(t => enA.has(lower(t)));
        if (comunes.length) {
            return { error: 'equipos_comparten_jugadores', comunes: comunes.map(t => safeTag(t)), nota: 'Esos jugaron juntos: pide otro rival o di los equipos con nombres.' };
        }

        const rated = rateTags([...A.tags, ...B.tags].map(tag => ({ tag })), args, idx);
        if (rated.error) return rated;
        const byTag = new Map(rated.jugadores.map(j => [j.r.tag, j]));
        // Con tamaños distintos se compara el promedio escalado a 4.
        const fuerza = tags => (tags.reduce((t, x) => t + byTag.get(x).skill, 0) / tags.length) * 4;
        const fa = fuerza(A.tags);
        const fb = fuerza(B.tags);
        const pModelo = 1 / (1 + Math.exp(-(fa - fb) / SIM_S));

        // ¿Se enfrentaron de verdad esas mismas alineaciones en el periodo?
        const keyA = A.tags.map(lower).sort().join('|');
        const keyB = B.tags.map(lower).sort().join('|');
        let va = 0, vb = 0;
        for (const g of f.games) {
            const teams = new Map();
            for (const p of g.players || []) {
                const tid = p.team_id ?? 0;
                if (!teams.has(tid)) teams.set(tid, { score: 0, tags: [] });
                teams.get(tid).score += num(p.score);
                teams.get(tid).tags.push(lower(p.gamertag));
            }
            const list = [...teams.values()].map(t => ({ ...t, key: [...t.tags].sort().join('|') }));
            const ta = list.find(t => t.key === keyA);
            const tb = list.find(t => t.key === keyB);
            if (!ta || !tb || ta.score === tb.score) continue;
            if (ta.score > tb.score) va++; else vb++;
        }
        const pj = va + vb;
        const p = Math.min(0.95, Math.max(0.05, (va + SIM_K * pModelo) / (pj + SIM_K)));
        const serie = seriesOdds(p, mejorDe);
        const pct = x => Math.round(100 * x);

        const T = tagger(idx);
        const fila = tag => {
            const j = byTag.get(tag);
            return { gt: T.show(tag), rating: Math.round(j.skill * 10) / 10, forma: j.forma };
        };
        const equipo = tags => tags.map(fila).sort((x, y) => y.rating - x.rating);
        return {
            ventana: rated.porJugador ? `últimas ${rated.porJugador} partidas de cada uno` : rated.f.meta.periodo,
            equipo_a: equipo(A.tags), origen_a: A.origen,
            equipo_b: equipo(B.tags), origen_b: B.origen,
            fuerza_a: Math.round(fa * 10) / 10, fuerza_b: Math.round(fb * 10) / 10,
            ...(pj ? { real_en_periodo: { pj, gana_a: va, gana_b: vb } } : {}),
            prob_partida_a_pct: pct(p),
            mejor_de: mejorDe,
            prob_serie_a_pct: pct(serie.pa),
            prob_serie_b_pct: 100 - pct(serie.pa),
            // Siempre "ganador primero" y quién gana: "0-2" a secas el modelo
            // lo leía como derrota del favorito.
            marcador_mas_probable: conGanador(serie.marcadores[0]),
            marcadores: serie.marcadores.slice(0, 4).map(x => ({ res: conGanador(x), pct: pct(x.p) })),
            confianza: 'modelo por rating: el favorito acierta ~65% de las partidas en el historial del grupo',
            apodos: T.apodos(),
        };
    }

    const HANDLERS = { ranking, jugador, versus, partidas, records, equipos, balance, simular };

    /**
     * Ejecuta una herramienta. Nunca lanza: un error se devuelve como dato
     * para que el modelo pueda decir "no hay datos" en vez de inventar.
     * @param {string} name
     * @param {object} args - ya parseados (JSON del modelo)
     * @param {{senderTag?: string|null}} [who]
     * @returns {Promise<string>} JSON compacto (≤ MAX_RESULT_CHARS)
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
            return fitSize(result);
        } catch (err) {
            ctx.logger?.warn?.({ err, tool: name }, 'Herramienta de IA falló');
            return JSON.stringify({ error: 'fallo_interno' });
        }
    }

    return { run };
}

module.exports = { TOOL_DEFS, createToolRunner, safeTag, safeText, mergeAccounts, FORMAT, MAX_RESULT_CHARS };
