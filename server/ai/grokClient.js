/**
 * Cliente mínimo de la API de xAI (Responses API), sin SDK.
 *
 * - Sin estado del lado de xAI: `store: false`. El historial de la vuelta
 *   (incluidos los items de razonamiento cifrados) lo reenvía quien llama.
 * - Los errores NUNCA llevan el cuerpo de la respuesta, el prompt ni los
 *   headers: solo el código HTTP. lifecycle.js manda `err.message` de un
 *   rechazo no manejado a Discord, y ahí no puede acabar la API key.
 * - El costo se toma de `usage.cost_in_usd_ticks` si viene; si no, se calcula
 *   con la tabla de precios (por millón de tokens).
 */

'use strict';

const BASE_URL = 'https://api.x.ai/v1';

// USD por millón de tokens (docs de xAI, dic 2026). Modelo desconocido ->
// se cobra como el más caro de la tabla, para que el presupuesto peque de
// pesimista y no al revés.
const PRICES = {
    'grok-4.7': { input: 2.0, cached: 0.5, output: 6.0 },
    'grok-4.6': { input: 2.0, cached: 0.5, output: 6.0 },
    'grok-4.5': { input: 2.0, cached: 0.3, output: 6.0 },
    'grok-4.3': { input: 1.25, cached: 0.2, output: 2.5 },
};
const FALLBACK_PRICE = PRICES['grok-4.7'];
const TICKS_PER_USD = 1e10;

class GrokError extends Error {
    /**
     * @param {string} message - texto fijo, sin datos de la petición
     * @param {{status?: number, timeout?: boolean}} [info]
     */
    constructor(message, { status = 0, timeout = false } = {}) {
        super(message);
        this.name = 'GrokError';
        this.status = status;
        this.timeout = timeout;
    }
}

function priceFor(model) {
    const key = Object.keys(PRICES).find(k => String(model || '').startsWith(k));
    return key ? PRICES[key] : FALLBACK_PRICE;
}

/** Normaliza `usage` de la respuesta a un shape propio, con costo en USD. */
function normalizeUsage(usage, model) {
    const u = usage || {};
    const inputTokens = Number(u.input_tokens ?? u.prompt_tokens) || 0;
    const outputTokens = Number(u.output_tokens ?? u.completion_tokens) || 0;
    const cachedTokens = Math.min(inputTokens, Number(u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens) || 0);
    const reasoningTokens = Number(u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens) || 0;

    let usd;
    if (Number.isFinite(Number(u.cost_in_usd_ticks)) && Number(u.cost_in_usd_ticks) > 0) {
        usd = Number(u.cost_in_usd_ticks) / TICKS_PER_USD;
    } else if (Number.isFinite(Number(u.cost_in_nano_usd)) && Number(u.cost_in_nano_usd) > 0) {
        usd = Number(u.cost_in_nano_usd) / 1e9;
    } else {
        const p = priceFor(model);
        // Si el razonamiento no viniera incluido en output_tokens, se suma.
        const billedOutput = Math.max(outputTokens, reasoningTokens);
        usd = ((inputTokens - cachedTokens) * p.input + cachedTokens * p.cached + billedOutput * p.output) / 1e6;
    }
    return { inputTokens, cachedTokens, outputTokens, reasoningTokens, usd };
}

const TRANSIENT_STATUS = new Set([502, 503, 504]);
const isTransient = err => err instanceof GrokError && !err.timeout && (err.status === 0 || TRANSIENT_STATUS.has(err.status));

/** Espera `ms`, o menos si la señal se aborta antes. */
function wait(ms, signal) {
    if (!(ms > 0)) return Promise.resolve();
    return new Promise(resolve => {
        const t = setTimeout(done, ms);
        function done() { clearTimeout(t); signal?.removeEventListener?.('abort', done); resolve(); }
        signal?.addEventListener?.('abort', done, { once: true });
    });
}

/**
 * @param {object} opts
 * @param {string} opts.apiKey
 * @param {string} opts.model
 * @param {typeof fetch} [opts.fetchImpl] - inyectable para tests
 * @param {string} [opts.reasoningEffort] - '' = no se manda el campo
 * @param {number} [opts.retryDelayMs] - espera antes del único reintento
 */
function createGrokClient({ apiKey, model, fetchImpl = globalThis.fetch, reasoningEffort = '', retryDelayMs = 1500 }) {
    /**
     * Una llamada a /v1/responses.
     * @returns {Promise<{output: array, status: string|null, usage: ReturnType<typeof normalizeUsage>}>}
     * @throws {GrokError}
     */
    async function respond({ instructions, input, tools, toolChoice = 'auto', maxOutputTokens = 400, signal, cacheKey }) {
        const body = {
            model,
            input,
            store: false,
            include: ['reasoning.encrypted_content'],
            max_output_tokens: maxOutputTokens,
        };
        if (instructions) body.instructions = instructions;
        if (tools?.length) {
            body.tools = tools;
            body.tool_choice = toolChoice;
            body.parallel_tool_calls = true;
        }
        if (cacheKey) body.prompt_cache_key = cacheKey;
        if (reasoningEffort) body.reasoning = { effort: reasoningEffort };

        const payload = JSON.stringify(body);
        const send = async () => {
            let r;
            try {
                r = await fetchImpl(`${BASE_URL}/responses`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                    body: payload,
                    signal,
                });
            } catch {
                // Sin `cause`: el error original de fetch puede traer la petición.
                if (signal?.aborted) throw new GrokError('xAI: tiempo de espera agotado', { timeout: true });
                throw new GrokError('xAI: fallo de red');
            }
            if (!r.ok) throw new GrokError(`xAI respondió HTTP ${r.status}`, { status: r.status });
            return r;
        };

        let res;
        try {
            res = await send();
        } catch (err) {
            // Un solo reintento ante caídas pasajeras (502/503/504 o red): esas
            // respuestas no se cobran. 4xx/429/500 y el plazo vencido no se repiten.
            if (!isTransient(err) || signal?.aborted) throw err;
            await wait(retryDelayMs, signal);
            if (signal?.aborted) throw new GrokError('xAI: tiempo de espera agotado', { timeout: true });
            res = await send();
        }

        let data;
        try {
            data = await res.json();
        } catch {
            // El plazo también puede vencer mientras se lee el cuerpo.
            if (signal?.aborted) throw new GrokError('xAI: tiempo de espera agotado', { timeout: true });
            throw new GrokError('xAI: respuesta ilegible', { status: res.status });
        }
        return {
            output: Array.isArray(data?.output) ? data.output : [],
            status: typeof data?.status === 'string' ? data.status : null,
            usage: normalizeUsage(data?.usage, model),
        };
    }

    return { respond, model };
}

module.exports = { createGrokClient, normalizeUsage, GrokError, PRICES };
