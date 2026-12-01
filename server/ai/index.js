/**
 * Bot de IA del grupo 4v4: alguien menciona al bot (o escribe "!ia ...") con
 * una pregunta de stats y el modelo contesta usando las herramientas de
 * solo lectura (tools.js).
 *
 * Este archivo es el "pegamento": decide QUÉ mensajes llegan al modelo. Todo
 * filtro corre ANTES de cualquier llamada que cueste (ver guard.js), y nada
 * de aquí puede tumbar el proceso: lifecycle.js manda a Discord el
 * `err.message` de cualquier rechazo no manejado, así que cada mensaje se
 * atiende dentro de su propio try/catch.
 *
 * Modos (AI_MODE):
 *  - off    : no se registra nada.
 *  - shadow : corre todos los filtros y loggea qué habría pasado, pero nunca
 *             llama al modelo ni manda nada al grupo (para calibrar en prod).
 *  - admin  : responde solo a admins; al resto se le ignora en silencio.
 *  - on     : responde a todos (con límites y presupuesto).
 */

'use strict';

const log = require('../logger').child({ mod: 'ai' });
const { SendError } = require('../messaging/port');
const { identityFromJid, mergeIdentity, toLegacyJid } = require('../messaging/jid');
const { loadRoster, findByIdentity } = require('../utils/roster');
const { isAdminSender } = require('../commands/admin');
const { createGrokClient, GrokError } = require('./grokClient');
const { createToolRunner } = require('./tools');
const { createAnswerer } = require('./answer');
const { createGuard, dayKey, hashKey } = require('./guard');
const { sanitizeReply, cleanQuestion } = require('./sanitize');

const MODES = new Set(['off', 'shadow', 'admin', 'on']);
const FORMAT = '4v4';
const MENTION_RE = /^@(\d{5,})/;

const MAX_AGE_MS = 120_000;          // mensajes más viejos: reenvío tras reconexión
const MAX_AGE_AT_TURN_MS = 180_000;  // si esperó tanto en la cola, ya no tiene caso
const DEDUPE_SIZE = 500;
const MAX_QUESTION_CHARS = 300;
const MAX_WAITING = 3;
const CANNED_EVERY_MS = 10 * 60 * 1000;
const ERROR_REPLY_EVERY_MS = 5 * 60 * 1000;
const RESOLVE_OWN_IDS_EVERY_MS = 10 * 60 * 1000;
const BUDGET_ALERT_COOLDOWN_MS = 31 * 24 * 60 * 60 * 1000;
const ADMIN_LIMIT_FACTOR = 2;         // los admins pueden preguntar el doble por ventana
const MIN_DELAY_MS = 1500;
const MAX_DELAY_MS = 4000;

// Valores por default de los límites, por si el ctx viene de un lugar que
// no pasó por config.js (tests, scripts): guard.js no tolera undefined.
const LIMIT_DEFAULTS = {
    AI_USER_LIMIT: 5,
    AI_USER_WINDOW_H: 3,
    AI_GROUP_DAILY: 40,
    AI_BUDGET_USD_DAY: 0.6,
    AI_BUDGET_USD_MONTH: 10,
};

// Respuestas fijas (gratis, sin modelo). Reglas: empiezan con "🤖 ", sin "@",
// sin links, y ningún comando al inicio de una línea (el bot procesa sus
// propios mensajes y fromMe cuenta como admin).
const TEXTS = {
    userLimit: (limit, min) => `🤖 Ya te chutaste tus ${limit} preguntas wey, dale chance a la raza. Vuelve en unos ${min} min`,
    groupLimit: () => '🤖 Ya se acabaron las preguntas de hoy raza, me fundieron el cerebro. Mañana le seguimos',
    budgetDay: () => '🤖 Ya me gasté el varo de hoy en sus preguntas alv. Mientras usen !partidas o !torneo, mañana le seguimos',
    budgetMonth: () => '🤖 Se acabó el presupuesto del mes, ni pedo. Mientras usen !partidas o !torneo como antes',
    error: () => '🤖 Se me cayó el sistema alv, como el host en plena reta. Inténtale al rato',
    help: () => [
        '🤖 Que pedo, pregúntame stats del 4v4, por ejemplo:',
        '• quién es el mejor del mes',
        '• cómo voy yo esta semana',
        '• quién gana más entre fulano y mengano',
        '• cómo quedó la reta de anoche',
    ].join('\n'),
    tooLong: () => `🤖 No mames, eso está más largo que una partida en Sandtrap. Pregunta más cortito (máximo ${MAX_QUESTION_CHARS} letras)`,
};

function limitConfig(config) {
    const out = {};
    for (const [k, def] of Object.entries(LIMIT_DEFAULTS)) {
        const n = Number(config?.[k]);
        out[k] = Number.isFinite(n) && n > 0 ? n : def;
    }
    return out;
}

/** Modo efectivo: sin API key no hay respuestas reales, a lo más shadow. */
function effectiveMode(config, deps) {
    const raw = String(config?.AI_MODE || 'off').toLowerCase();
    const mode = MODES.has(raw) ? raw : 'off';
    if ((mode === 'admin' || mode === 'on') && !config?.XAI_API_KEY && !deps.client) {
        log.warn({ mode }, '⚠️  AI_MODE pide respuestas reales pero falta XAI_API_KEY: se corre como shadow');
        return 'shadow';
    }
    return mode;
}

/** Set acotado: recuerda los últimos `max` ids (el más viejo sale primero). */
function createRecentIds(max) {
    const ids = new Set();
    return {
        /** true si el id ya se había visto; si no, lo registra. */
        seen(id) {
            if (ids.has(id)) return true;
            ids.add(id);
            if (ids.size > max) ids.delete(ids.values().next().value);
            return false;
        },
    };
}

/**
 * @param {import('../messaging/port').MessagingPort} whatsapp - puerto PRIMARIO
 * @param {object} ctx - contexto del server (config, outputDir, gamesCache, alerts)
 * @param {object} [deps] - inyectables para tests
 * @param {{respond: function}} [deps.client]
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @param {() => number} [deps.random]
 */
function createAiBot(whatsapp, ctx, deps = {}) {
    const config = ctx.config || {};
    const mode = effectiveMode(config, deps);
    const now = deps.now || Date.now;
    const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
    const random = deps.random || Math.random;

    const guard = createGuard({ outputDir: ctx.outputDir, config: limitConfig(config), now });
    // En shadow no se crea cliente: así es imposible gastar aunque haya key.
    const client = deps.client || ((mode === 'admin' || mode === 'on')
        ? createGrokClient({ apiKey: config.XAI_API_KEY, model: config.AI_MODEL || 'grok-4.7', reasoningEffort: config.AI_REASONING_EFFORT || '' })
        : null);
    const answerer = client
        ? createAnswerer({ client, tools: createToolRunner(ctx, { now }), outputDir: ctx.outputDir })
        : null;

    const recent = createRecentIds(DEDUPE_SIZE);
    const inflight = new Set();
    let chain = Promise.resolve();
    let waiting = 0;
    let ageDrops = 0;
    let lastErrorReplyAt = -Infinity;
    let lastOwnIdsResolveAt = -Infinity;

    /** En shadow cada desenlace va a info (es justo lo que se quiere ver); si no, a debug. */
    function outcome(name, extra = {}) {
        const level = mode === 'shadow' ? 'info' : 'debug';
        log[level]({ outcome: name, mode, ...extra }, 'IA: mensaje atendido');
    }

    async function send(m, text) {
        if (mode === 'shadow' || !text) return;
        await sleep(MIN_DELAY_MS + Math.floor(random() * (MAX_DELAY_MS - MIN_DELAY_MS)));
        try {
            await whatsapp.sendText(m.chatId, text, m.id ? { quotedId: m.id } : {});
        } catch (err) {
            if (!(err instanceof SendError)) throw err;
            // Citar puede fallar si el mensaje original ya no está en el
            // store del transporte; sin cita al menos llega la respuesta.
            log.warn({ code: err.code }, '⚠️  IA: no se pudo enviar citando, reintento sin cita');
            try {
                await whatsapp.sendText(m.chatId, text);
            } catch (err2) {
                log.warn({ code: err2?.code }, '⚠️  IA: no se pudo enviar la respuesta');
            }
        }
    }

    async function sendErrorReply(m) {
        const t = now();
        if (t - lastErrorReplyAt < ERROR_REPLY_EVERY_MS) return;
        lastErrorReplyAt = t;
        await send(m, TEXTS.error());
    }

    function logError(err, via) {
        if (err instanceof GrokError) {
            // Solo status/timeout: el resto podría traer datos de la petición.
            log.warn({ via, status: err.status, timeout: err.timeout }, '⚠️  IA: falló la llamada al modelo');
        } else {
            log.error({ err, via }, '❌ IA: error atendiendo pregunta');
        }
    }

    async function maybeAlertBudget() {
        if (typeof ctx.alerts?.alert !== 'function') return;
        try {
            const { mes } = guard.stats();
            if (!(mes.presupuesto > 0)) return;
            const ratio = mes.usd / mes.presupuesto;
            const month = dayKey(now()).slice(0, 7);
            for (const pct of [100, 80]) {
                if (ratio * 100 < pct) continue;
                // guard.shouldNotify persiste: un reinicio no repite el aviso del mes.
                if (guard.shouldNotify(`alert:budget:${pct}:${month}`, BUDGET_ALERT_COOLDOWN_MS)) {
                    await ctx.alerts.alert('warn', `Bot de IA: el gasto del mes va en $${mes.usd} de $${mes.presupuesto} (${Math.round(ratio * 100)}%).`,
                        { key: `ai:budget:${pct}:${month}`, cooldownMs: BUDGET_ALERT_COOLDOWN_MS });
                }
                break; // con avisar el umbral más alto alcanzado basta
            }
        } catch (err) {
            log.warn({ err }, '⚠️  IA: no se pudo mandar la alerta de presupuesto');
        }
    }

    /** Turno en la cola: aquí sí se gasta. */
    async function runQuestion(m, question, senderTag, via) {
        const age = now() - m.timestamp;
        if (age > MAX_AGE_AT_TURN_MS) {
            log.info({ via, ageS: Math.round(age / 1000) }, 'IA: pregunta descartada, esperó demasiado en la cola');
            return;
        }
        const started = now();
        let result;
        try {
            result = await answerer.answer({ question, senderTag, now: now(), onUsage: guard.addUsage });
        } catch (err) {
            logError(err, via);
            await sendErrorReply(m);
            return;
        }
        const reply = sanitizeReply(result?.text) || TEXTS.error();
        await send(m, reply);
        log.info({
            via,
            rounds: result?.rounds,
            toolCalls: result?.toolCalls,
            ms: now() - started,
            usdToday: guard.stats().hoy.usd,
        }, '🤖 IA: pregunta contestada');
        await maybeAlertBudget();
    }

    /** Todos los filtros, en orden, antes de cualquier gasto. */
    async function pipeline(m, via) {
        if (mode === 'off') return;
        if (!guard.isEnabled()) return outcome('disabled', { via });
        if (m.format !== FORMAT) return outcome('wrong_format', { via });

        const ts = Number(m.timestamp);
        const age = now() - (Number.isFinite(ts) ? ts : now());
        if (age > MAX_AGE_MS) {
            // A info siempre: con el reloj del host mal, TODO se descartaría
            // aquí y sin este log nadie lo notaría.
            ageDrops++;
            log.info({ via, ageS: Math.round(age / 1000), ageDrops }, 'IA: mensaje viejo descartado');
            return;
        }
        if (m.id && recent.seen(m.id)) return outcome('duplicate', { via });

        const question = cleanQuestion(m.text);
        let canned = null;
        if (!question) canned = 'help';
        else if (question.length > MAX_QUESTION_CHARS) canned = 'tooLong';

        let identity = m.sender || {};
        try {
            identity = mergeIdentity(await whatsapp.resolveIdentity(identity), identity);
        } catch { /* best effort: se queda con la identidad del mensaje */ }
        if (!identity.pn && !identity.lid) return outcome('no_identity', { via });

        let senderTag = null;
        try {
            senderTag = findByIdentity(loadRoster(ctx.outputDir), identity)?.gamertag || null;
        } catch { /* roster ilegible: se pregunta como no vinculado */ }
        const userKey = senderTag ? `gt:${senderTag.toLowerCase()}`
            : identity.pn ? `pn:${identity.pn}` : `lid:${identity.lid}`;

        // Admin: en modo 'admin' es requisito; en 'on' le da un cupo mayor.
        const isAdmin = await isAdminSender(ctx, toLegacyJid(identity), { fromMe: m.fromMe }, m.format);
        if (mode === 'admin' && !isAdmin) {
            return outcome('not_admin', { via });
        }

        // Las respuestas fijas van DESPUÉS del filtro de admin (si no, en modo
        // admin cualquiera recibiría la ayuda) y del de shadow (no se manda nada).
        if (mode === 'shadow') {
            return outcome(canned ? `would_${canned}` : 'would_answer', { qLen: question.length, via });
        }
        if (canned) {
            if (guard.shouldNotify(`canned:${hashKey(userKey)}`, CANNED_EVERY_MS)) await send(m, TEXTS[canned]());
            return outcome(canned, { via });
        }

        const limitFactor = isAdmin ? ADMIN_LIMIT_FACTOR : 1;
        const c = guard.check(userKey, { limitFactor });
        if (!c.ok) {
            if (c.notify) {
                const text = c.reason === 'user_limit' ? TEXTS.userLimit(limitConfig(config).AI_USER_LIMIT * limitFactor, c.retryMin)
                    : c.reason === 'group_limit' ? TEXTS.groupLimit()
                        : c.reason === 'budget_day' ? TEXTS.budgetDay()
                            : c.reason === 'budget_month' ? TEXTS.budgetMonth()
                                : null;
                await send(m, text);
            }
            return outcome(c.reason, { via, notified: !!c.notify });
        }

        if (waiting >= MAX_WAITING) {
            log.info({ via, waiting }, 'IA: cola llena, pregunta descartada');
            return;
        }
        // check() y begin() sin un await de por medio: dos preguntas casi
        // simultáneas no pueden colarse las dos con el último cupo.
        guard.begin(userKey);
        waiting++;
        const turn = chain.then(async () => {
            waiting--;
            try {
                await runQuestion(m, question, senderTag, via);
            } catch (err) {
                logError(err, via);
            } finally {
                guard.end();
            }
        });
        chain = turn;
        await turn;
    }

    /** Envuelve un mensaje para que jamás termine en un rechazo no manejado. */
    function track(m, via) {
        const p = pipeline(m, via).catch(err => logError(err, via));
        inflight.add(p);
        p.finally(() => inflight.delete(p));
        return p;
    }

    /**
     * ¿El mensaje empieza mencionando al bot? Devuelve también la "forma"
     * (pn/lid) para diagnosticar en shadow, sin dígitos.
     */
    async function mentionOfSelf(m, digits) {
        const check = () => {
            const self = (typeof whatsapp.getSelfIdentity === 'function' && whatsapp.getSelfIdentity()) || {};
            if (self.pn && digits === self.pn) return { self, matched: true, token: 'pn' };
            if (self.lid && digits === self.lid) return { self, matched: true, token: 'lid' };
            // Solo cuenta la PRIMERA mención del mensaje. Que el bot aparezca
            // más adelante ("@Pepe pregúntale al @bot") no es una pregunta
            // para el bot: es plática, y contestarla costaría dinero.
            return { self, matched: false, token: 'unknown' };
        };
        let r = check();
        // wwebjs resuelve su propio LID una sola vez al conectar y puede
        // perderlo; si hay menciones que no casaron y no tenemos LID, se
        // reintenta (con tope de frecuencia: es una llamada al navegador).
        if (!r.matched && !r.self.lid && (m.mentions || []).length && typeof whatsapp.resolveOwnIds === 'function'
            && now() - lastOwnIdsResolveAt >= RESOLVE_OWN_IDS_EVERY_MS) {
            lastOwnIdsResolveAt = now();
            try {
                await whatsapp.resolveOwnIds();
            } catch (err) {
                log.warn({ err }, '⚠️  IA: resolveOwnIds falló');
            }
            r = check();
        }
        return r;
    }

    /** Listener del evento 'message' del puerto (camino de mención). */
    function onMessage(m) {
        const p = (async () => {
            if (mode === 'off' || !m || m.format !== FORMAT || m.fromMe) return;
            const text = String(m.text || '').trimStart();
            if (text.startsWith('!')) return;
            const tok = MENTION_RE.exec(text);
            if (!tok) return;
            const r = await mentionOfSelf(m, tok[1]);
            if (mode === 'shadow') {
                const kinds = (m.mentions || []).map(x => (x?.lid ? 'lid' : x?.pn ? 'pn' : '?'));
                log.info({ matched: r.matched, token: r.token, mentionKinds: kinds, selfHasLid: !!r.self.lid }, 'IA: forma de la mención');
            }
            if (!r.matched) return;
            await track(m, 'mention');
        })().catch(err => logError(err, 'mention'));
        inflight.add(p);
        p.finally(() => inflight.delete(p));
        return p;
    }

    function estadoText() {
        const s = guard.stats();
        return `🤖 IA ${s.enabled ? 'prendida' : 'apagada'} (modo ${mode}). Hoy: ${s.hoy.preguntas}/${s.hoy.limite} preguntas, $${s.hoy.usd.toFixed(3)} de $${s.hoy.presupuesto}. Mes: $${s.mes.usd} de $${s.mes.presupuesto}.`;
    }

    /** Handler de "!ia ..." (camino de comando). */
    async function handleCommand({ format, args, msg, senderId } = {}) {
        try {
            if (mode === 'off' || format !== FORMAT) return null;
            const text = String(args || '').trim();
            // El texto COMPLETO debe ser el subcomando: "!ia estado del torneo"
            // es una pregunta, no una orden de admin.
            const sub = text.toLowerCase();

            if (['on', 'off', 'estado'].includes(sub)) {
                if (!(await isAdminSender(ctx, senderId, msg, format))) return null;
                if (sub === 'on' || sub === 'off') {
                    guard.setEnabled(sub === 'on');
                    log.info({ enabled: sub === 'on' }, 'IA: interruptor cambiado por admin');
                    return sub === 'on' ? '🤖 IA prendida. Pregúntenme lo que quieran del 4v4.' : '🤖 IA apagada. Me voy a la banca.';
                }
                return estadoText();
            }

            const ts = Number(msg?.timestamp);
            const m = {
                id: msg?.id?._serialized || (typeof msg?.id === 'string' ? msg.id : null),
                chatId: msg?.fromMe ? msg?.to : msg?.from,
                format,
                // fromMe SÍ vale aquí: el dueño escribe desde el número del bot.
                fromMe: !!msg?.fromMe,
                timestamp: Number.isFinite(ts) && ts > 0 ? ts * 1000 : now(),
                sender: identityFromJid(senderId),
                text,
                mentions: [],
                raw: msg,
            };
            await track(m, 'command');
        } catch (err) {
            logError(err, 'command');
        }
        return null; // la respuesta (si hay) la manda el pipeline
    }

    /** Resuelve cuando no queda nada en vuelo ni en la cola (para tests). */
    async function idle() {
        for (;;) {
            const c = chain;
            await Promise.allSettled([...inflight, c]);
            if (inflight.size === 0 && c === chain) return;
        }
    }

    return { onMessage, handleCommand, idle, guard, mode };
}

/**
 * Engancha el bot de IA al puerto de WhatsApp. Nunca lanza: si algo falla
 * aquí, el resto del bot (comandos, reportes) sigue igual.
 * @returns {ReturnType<typeof createAiBot>|null}
 */
function registerAi(whatsapp, ctx, deps = {}) {
    try {
        const raw = ctx?.config?.AI_MODE;
        if (!raw || raw === 'off' || !whatsapp) return null;
        const bot = createAiBot(whatsapp, ctx, deps);
        if (bot.mode === 'off') return null;
        // Solo el puerto primario (nunca whatsapp.shadow): el shadow es de
        // solo lectura y escucharlo duplicaría cada pregunta.
        if (typeof whatsapp.on === 'function') whatsapp.on('message', m => { bot.onMessage(m); });
        if (typeof whatsapp.registerCommand === 'function') whatsapp.registerCommand('!ia', bot.handleCommand);
        log.info({ mode: bot.mode }, '🤖 Bot de IA registrado');
        return bot;
    } catch (err) {
        log.error({ err }, '❌ No se pudo registrar el bot de IA');
        return null;
    }
}

module.exports = { registerAi, createAiBot, TEXTS };
