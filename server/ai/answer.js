/**
 * Bucle de function calling contra el modelo: pregunta -> (herramientas) -> texto.
 *
 * Topes duros, todos en código:
 *  - máximo MAX_TOOL_ROUNDS rondas de herramientas; la siguiente llamada va
 *    con tool_choice "none" para forzar la respuesta final;
 *  - máximo MAX_CALLS_PER_ROUND herramientas por ronda;
 *  - un solo AbortController con plazo total para toda la pregunta.
 * Sin memoria del chat entre preguntas. Lo único que se arrastra (en proceso)
 * son las últimas respuestas del propio bot, para pedirle que no se repita.
 */

'use strict';

const { TOOL_DEFS } = require('./tools');
const { buildInstructions, buildUserTurn } = require('./prompt');
const { rollStyle, createRecent } = require('./variety');

const MAX_TOOL_ROUNDS = 2;
const MAX_CALLS_PER_ROUND = 4;
const MAX_OUTPUT_TOKENS = 400;
const TOTAL_TIMEOUT_MS = 25000;
const CACHE_KEY = 'carnage-4v4-stats';

function safeParse(json) {
    try {
        const v = JSON.parse(json || '{}');
        return (v && typeof v === 'object') ? v : {};
    } catch {
        return {};
    }
}

/** Texto visible de una respuesta (items `message` -> partes `output_text`). */
function extractText(output) {
    const parts = [];
    for (const item of output || []) {
        if (item?.type !== 'message') continue;
        for (const c of item.content || []) {
            if ((c?.type === 'output_text' || c?.type === 'text') && typeof c.text === 'string') parts.push(c.text);
        }
    }
    return parts.join('\n').trim();
}

/**
 * @param {object} deps
 * @param {{respond: function}} deps.client - ver grokClient.js
 * @param {{run: function}} deps.tools - ver tools.js
 * @param {string} deps.outputDir
 * @param {number} [deps.timeoutMs]
 * @param {() => number} [deps.rng] - azar de la tirada de estilo (inyectable en pruebas)
 */
function createAnswerer({ client, tools, outputDir, timeoutMs = TOTAL_TIMEOUT_MS, rng = Math.random }) {
    const recent = createRecent();

    /**
     * @param {object} q
     * @param {string} q.question - ya limpia (sanitize.cleanQuestion)
     * @param {string|null} q.senderTag - gamertag vinculado de quien pregunta
     * @param {number} [q.now]
     * @param {(usage: object) => void} [q.onUsage] - se llama por CADA respuesta del modelo
     * @returns {Promise<{text: string, rounds: number, toolCalls: string[]}>}
     */
    async function answer({ question, senderTag, now = Date.now(), onUsage = () => {} }) {
        const instructions = buildInstructions(outputDir);
        const input = [{ role: 'user', content: buildUserTurn({ question, senderTag, now, style: rollStyle(rng), recent: recent.list() }) }];
        const toolCalls = [];
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
            for (let round = 0; ; round++) {
                const final = round >= MAX_TOOL_ROUNDS;
                const res = await client.respond({
                    instructions,
                    input,
                    tools: TOOL_DEFS,
                    toolChoice: final ? 'none' : 'auto',
                    maxOutputTokens: MAX_OUTPUT_TOKENS,
                    signal: controller.signal,
                    cacheKey: CACHE_KEY,
                });
                onUsage(res.usage);

                const calls = res.output.filter(i => i?.type === 'function_call');
                if (final || calls.length === 0) {
                    const text = extractText(res.output);
                    recent.add(text);
                    return { text, rounds: round, toolCalls };
                }

                // Sin estado en xAI (store:false): se reenvía lo que el modelo
                // produjo (razonamiento cifrado + llamadas) y luego cada resultado.
                input.push(...res.output);
                for (let i = 0; i < calls.length; i++) {
                    const c = calls[i];
                    let output;
                    if (i < MAX_CALLS_PER_ROUND) {
                        toolCalls.push(String(c.name));
                        output = await tools.run(String(c.name), safeParse(c.arguments), { senderTag });
                    } else {
                        output = JSON.stringify({ error: 'demasiadas_llamadas_en_una_ronda' });
                    }
                    input.push({ type: 'function_call_output', call_id: c.call_id, output });
                }
            }
        } finally {
            clearTimeout(timer);
        }
    }

    return { answer };
}

module.exports = { createAnswerer, extractText, MAX_TOOL_ROUNDS, MAX_CALLS_PER_ROUND };
