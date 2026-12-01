/**
 * Límites de uso, presupuesto e interruptor del bot de IA.
 *
 * Todo se decide ANTES de gastar un token y todo persiste en disco
 * (OUTPUT_DIR/ai/state.json): el proceso se reinicia solo (Docker
 * `restart: always`) y un reinicio no debe regalar preguntas ni volver a
 * encender un bot que un admin apagó.
 *
 * El archivo NO guarda texto de preguntas ni teléfonos: las personas se
 * identifican por un hash, y solo hay contadores.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJsonAtomic } = require('../state/jsonStore');

const HOUR_MS = 60 * 60 * 1000;
// Costo que se RESERVA por pregunta antes de llamar al modelo, para que dos
// preguntas seguidas no rebasen el presupuesto entre que una sale y vuelve.
const RESERVE_USD = 0.03;
const KEEP_DAYS = 62;

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' });
/** Día calendario en CDMX, "YYYY-MM-DD". */
const dayKey = ts => dayFmt.format(new Date(ts));

const hashKey = key => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);

/**
 * @param {object} opts
 * @param {string} opts.outputDir
 * @param {object} opts.config - AI_USER_LIMIT, AI_USER_WINDOW_H, AI_GROUP_DAILY, AI_BUDGET_USD_DAY, AI_BUDGET_USD_MONTH
 * @param {() => number} [opts.now]
 */
function createGuard({ outputDir, config, now = Date.now }) {
    const file = path.join(outputDir, 'ai', 'state.json');
    const userLimit = config.AI_USER_LIMIT;
    const windowMs = config.AI_USER_WINDOW_H * HOUR_MS;
    const groupDaily = config.AI_GROUP_DAILY;
    const budgetDay = config.AI_BUDGET_USD_DAY;
    const budgetMonth = config.AI_BUDGET_USD_MONTH;

    let state = readJson(file, null);
    // Un arreglo también es 'object': sus propiedades se perderían al guardar
    // (y con ellas el interruptor que apagó un admin).
    if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
    state.enabled = state.enabled !== false;
    state.days = (state.days && typeof state.days === 'object') ? state.days : {};
    state.users = (state.users && typeof state.users === 'object') ? state.users : {};
    state.notified = (state.notified && typeof state.notified === 'object') ? state.notified : {};

    let reserved = 0; // USD apartados por preguntas en vuelo (no persiste)

    function save() {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeJsonAtomic(file, state);
    }

    function today() {
        const key = dayKey(now());
        if (!state.days[key]) state.days[key] = { questions: 0, usd: 0, inTok: 0, cachedTok: 0, outTok: 0 };
        return state.days[key];
    }

    function monthUsd() {
        const month = dayKey(now()).slice(0, 7);
        return Object.entries(state.days)
            .filter(([k]) => k.startsWith(month))
            .reduce((sum, [, d]) => sum + (Number(d.usd) || 0), 0);
    }

    function prune() {
        const t = now();
        for (const [h, list] of Object.entries(state.users)) {
            const fresh = (Array.isArray(list) ? list : []).filter(ts => t - ts < windowMs);
            if (fresh.length) state.users[h] = fresh; else delete state.users[h];
        }
        for (const [h, ts] of Object.entries(state.notified)) {
            if (t - ts > Math.max(windowMs, 24 * HOUR_MS)) delete state.notified[h];
        }
        const keys = Object.keys(state.days).sort();
        for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete state.days[k];
    }

    /** true la primera vez por ventana para esta clave (para avisar UNA sola vez). */
    function shouldNotify(key, everyMs) {
        const t = now();
        const last = state.notified[key];
        if (last !== undefined && t - last < everyMs) return false;
        state.notified[key] = t;
        save();
        return true;
    }

    /**
     * ¿Se puede atender una pregunta de esta persona AHORA? No consume nada.
     * @param {string} userKey - identidad estable (gamertag vinculado, o pn/lid)
     * @returns {{ok: true} | {ok: false, reason: string, notify: boolean, retryMin?: number}}
     */
    function check(userKey, { limitFactor = 1, skipDaily = false } = {}) {
        prune();
        if (!state.enabled) return { ok: false, reason: 'disabled', notify: false };

        const h = hashKey(userKey);
        const t = now();
        const day = today();

        if (monthUsd() + reserved + RESERVE_USD > budgetMonth) {
            return { ok: false, reason: 'budget_month', notify: shouldNotify(`budget:${dayKey(t)}`, 24 * HOUR_MS) };
        }
        // skipDaily (el admin): se salta el tope diario de dinero y de preguntas
        // del grupo, pero NO el mensual ni su propio cupo por persona.
        if (!skipDaily && day.usd + reserved + RESERVE_USD > budgetDay) {
            return { ok: false, reason: 'budget_day', notify: shouldNotify(`budget:${dayKey(t)}`, 24 * HOUR_MS) };
        }
        if (!skipDaily && day.questions >= groupDaily) {
            return { ok: false, reason: 'group_limit', notify: shouldNotify(`group:${dayKey(t)}`, 24 * HOUR_MS) };
        }
        const mine = state.users[h] || [];
        // limitFactor: los admins tienen un cupo mayor (el doble por default).
        if (mine.length >= userLimit * limitFactor) {
            const retryMin = Math.max(1, Math.ceil((mine[0] + windowMs - t) / 60000));
            return { ok: false, reason: 'user_limit', notify: shouldNotify(`user:${h}`, windowMs), retryMin };
        }
        return { ok: true };
    }

    /** Cuenta la pregunta (persona y grupo) y aparta presupuesto. Llamar tras check() ok. */
    function begin(userKey) {
        const h = hashKey(userKey);
        (state.users[h] = state.users[h] || []).push(now());
        today().questions++;
        reserved += RESERVE_USD;
        save();
    }

    /** Suma el uso real de UNA respuesta del modelo. Se llama por cada llamada, no al final. */
    function addUsage(usage) {
        const d = today();
        d.usd = Math.round((d.usd + (Number(usage?.usd) || 0)) * 1e6) / 1e6;
        d.inTok += Number(usage?.inputTokens) || 0;
        d.cachedTok += Number(usage?.cachedTokens) || 0;
        d.outTok += Number(usage?.outputTokens) || 0;
        save();
    }

    /** Libera lo apartado por begin(). Siempre en un finally. */
    function end() {
        reserved = Math.max(0, reserved - RESERVE_USD);
    }

    function setEnabled(value) {
        state.enabled = !!value;
        save();
    }

    /** Contadores agregados (sin nada por persona): para !ia estado y logs. */
    function stats() {
        const d = today();
        return {
            enabled: state.enabled,
            hoy: { preguntas: d.questions, limite: groupDaily, usd: d.usd, presupuesto: budgetDay, tokensEntrada: d.inTok, tokensCache: d.cachedTok, tokensSalida: d.outTok },
            mes: { usd: Math.round(monthUsd() * 1e4) / 1e4, presupuesto: budgetMonth },
        };
    }

    return { check, begin, addUsage, end, setEnabled, isEnabled: () => state.enabled, shouldNotify, stats };
}

module.exports = { createGuard, dayKey, hashKey, RESERVE_USD };
