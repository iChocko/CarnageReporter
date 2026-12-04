/**
 * Tests de ai/grokClient.js con un fetch falso: forma de la petición,
 * normalización de uso/costo y manejo de errores sin filtrar secretos.
 */

'use strict';

const { test } = require('node:test');
const assert = require('assert');

const { createGrokClient, normalizeUsage, GrokError, PRICES } = require('../../ai/grokClient');

const API_KEY = 'xai-SUPER-SECRET-KEY-1234567890';

/** fetch falso que registra las llamadas y responde con `responder`. */
function fakeFetch(responder) {
    const calls = [];
    const fn = async (url, init) => {
        calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
        return responder(url, init);
    };
    fn.calls = calls;
    return fn;
}

const okResponse = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });

const OK_DATA = {
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'hola' }] }],
    usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 400 } },
};

function client(over = {}) {
    const fetchImpl = over.fetchImpl || fakeFetch(() => okResponse(OK_DATA));
    return { c: createGrokClient({ apiKey: API_KEY, model: 'grok-4.7', fetchImpl, retryDelayMs: 0, ...over }), fetchImpl };
}

// ---------------------------------------------------------------- forma de la petición

test('respond: POST a /v1/responses con bearer, JSON y la señal', async () => {
    const { c, fetchImpl } = client();
    const ac = new AbortController();
    await c.respond({ instructions: 'sé breve', input: [{ role: 'user', content: 'hola' }], signal: ac.signal });
    assert.strictEqual(fetchImpl.calls.length, 1);
    const { url, init } = fetchImpl.calls[0];
    assert.strictEqual(url, 'https://api.x.ai/v1/responses');
    assert.strictEqual(init.method, 'POST');
    assert.strictEqual(init.headers.Authorization, `Bearer ${API_KEY}`);
    assert.strictEqual(init.headers['Content-Type'], 'application/json');
    assert.strictEqual(init.signal, ac.signal);
});

test('respond: cuerpo base — model, input, store:false, include de razonamiento cifrado, max_output_tokens', async () => {
    const { c, fetchImpl } = client();
    const input = [{ role: 'user', content: 'hola' }];
    await c.respond({ input });
    const b = fetchImpl.calls[0].body;
    assert.strictEqual(b.model, 'grok-4.7');
    assert.deepStrictEqual(b.input, input);
    assert.strictEqual(b.store, false);
    assert.deepStrictEqual(b.include, ['reasoning.encrypted_content']);
    assert.strictEqual(b.max_output_tokens, 400, 'default');
    assert.ok(!('instructions' in b), 'sin instrucciones no se manda el campo');
    assert.ok(!('tools' in b) && !('tool_choice' in b) && !('parallel_tool_calls' in b));
    assert.ok(!('reasoning' in b));
    assert.ok(!('prompt_cache_key' in b));
});

test('respond: instructions, maxOutputTokens y cacheKey se mandan cuando vienen', async () => {
    const { c, fetchImpl } = client();
    await c.respond({ instructions: 'REGLAS', input: [], maxOutputTokens: 123, cacheKey: 'k1' });
    const b = fetchImpl.calls[0].body;
    assert.strictEqual(b.instructions, 'REGLAS');
    assert.strictEqual(b.max_output_tokens, 123);
    assert.strictEqual(b.prompt_cache_key, 'k1');
});

test('respond: con tools manda tools, tool_choice (default auto) y parallel_tool_calls', async () => {
    const { c, fetchImpl } = client();
    const tools = [{ type: 'function', name: 'ranking', parameters: { type: 'object', properties: {} } }];
    await c.respond({ input: [], tools });
    let b = fetchImpl.calls[0].body;
    assert.deepStrictEqual(b.tools, tools);
    assert.strictEqual(b.tool_choice, 'auto');
    assert.strictEqual(b.parallel_tool_calls, true);
    await c.respond({ input: [], tools, toolChoice: 'none' });
    b = fetchImpl.calls[1].body;
    assert.strictEqual(b.tool_choice, 'none');
});

test('respond: tools vacío o ausente no manda tool_choice', async () => {
    const { c, fetchImpl } = client();
    await c.respond({ input: [], tools: [], toolChoice: 'none' });
    assert.ok(!('tools' in fetchImpl.calls[0].body));
    assert.ok(!('tool_choice' in fetchImpl.calls[0].body));
});

test('respond: reasoningEffort configurado -> reasoning.effort; vacío -> nada', async () => {
    const f1 = fakeFetch(() => okResponse(OK_DATA));
    await createGrokClient({ apiKey: API_KEY, model: 'grok-4.7', fetchImpl: f1, reasoningEffort: 'low' }).respond({ input: [] });
    assert.deepStrictEqual(f1.calls[0].body.reasoning, { effort: 'low' });
    const f2 = fakeFetch(() => okResponse(OK_DATA));
    await createGrokClient({ apiKey: API_KEY, model: 'grok-4.7', fetchImpl: f2, reasoningEffort: '' }).respond({ input: [] });
    assert.ok(!('reasoning' in f2.calls[0].body));
});

test('respond: la API key va SOLO en el header Authorization, nunca en el cuerpo', async () => {
    const { c, fetchImpl } = client();
    await c.respond({ instructions: 'x', input: [{ role: 'user', content: 'y' }], tools: [{ type: 'function', name: 'a' }], cacheKey: 'k' });
    assert.ok(!fetchImpl.calls[0].init.body.includes(API_KEY));
});

test('createGrokClient expone el modelo', () => {
    assert.strictEqual(client().c.model, 'grok-4.7');
});

// ---------------------------------------------------------------- respuesta

test('respond: devuelve output, status y usage normalizado', async () => {
    const { c } = client();
    const r = await c.respond({ input: [] });
    assert.deepStrictEqual(r.output, OK_DATA.output);
    assert.strictEqual(r.status, 'completed');
    assert.strictEqual(r.usage.inputTokens, 1000);
    assert.strictEqual(r.usage.cachedTokens, 400);
    assert.strictEqual(r.usage.outputTokens, 100);
});

test('respond: sin output/status/usage en el cuerpo -> valores neutros, sin lanzar', async () => {
    for (const data of [{}, null, { output: 'no-arreglo', status: 5, usage: 'x' }]) {
        const { c } = client({ fetchImpl: fakeFetch(() => okResponse(data)) });
        const r = await c.respond({ input: [] });
        assert.deepStrictEqual(r.output, []);
        assert.strictEqual(r.status, null);
        assert.strictEqual(r.usage.usd, 0);
        assert.strictEqual(r.usage.inputTokens, 0);
    }
});

// ---------------------------------------------------------------- normalizeUsage

test('normalizeUsage: usa cost_in_usd_ticks (1e10 ticks = 1 USD) cuando viene', () => {
    const u = normalizeUsage({ input_tokens: 10, output_tokens: 5, cost_in_usd_ticks: 123456789 }, 'grok-4.7');
    assert.strictEqual(u.usd, 123456789 / 1e10);
});

test('normalizeUsage: ticks tiene prioridad sobre nano USD y sobre la tabla', () => {
    const u = normalizeUsage({ input_tokens: 1e6, output_tokens: 1e6, cost_in_usd_ticks: 1e10, cost_in_nano_usd: 5e9 }, 'grok-4.7');
    assert.strictEqual(u.usd, 1);
});

test('normalizeUsage: usa cost_in_nano_usd (1e9 = 1 USD) si no hay ticks', () => {
    const u = normalizeUsage({ input_tokens: 10, output_tokens: 5, cost_in_nano_usd: 2_500_000_000 }, 'grok-4.7');
    assert.strictEqual(u.usd, 2.5);
});

test('normalizeUsage: ticks en 0/negativo/NaN se ignoran y se calcula con la tabla', () => {
    for (const ticks of [0, -5, 'abc', null, undefined, NaN]) {
        const u = normalizeUsage({ input_tokens: 1e6, output_tokens: 0, cost_in_usd_ticks: ticks }, 'grok-4.7');
        assert.strictEqual(u.usd, PRICES['grok-4.7'].input, `ticks=${ticks}`);
    }
});

test('normalizeUsage: costo calculado con la tabla — entrada, caché y salida', () => {
    // grok-4.3: in 1.25, cached 0.2, out 2.5 USD/M
    const u = normalizeUsage({ input_tokens: 1_000_000, output_tokens: 1_000_000, input_tokens_details: { cached_tokens: 400_000 } }, 'grok-4.3');
    assert.ok(Math.abs(u.usd - (600_000 * 1.25 + 400_000 * 0.2 + 1_000_000 * 2.5) / 1e6) < 1e-9);
    assert.strictEqual(u.cachedTokens, 400_000);
});

test('normalizeUsage: los tokens en caché son MÁS baratos que los no cacheados', () => {
    for (const model of Object.keys(PRICES)) {
        const sinCache = normalizeUsage({ input_tokens: 100_000, output_tokens: 0 }, model).usd;
        const conCache = normalizeUsage({ input_tokens: 100_000, output_tokens: 0, input_tokens_details: { cached_tokens: 100_000 } }, model).usd;
        assert.ok(conCache < sinCache, `${model}: ${conCache} !< ${sinCache}`);
    }
});

test('normalizeUsage: tokens en caché mayores que la entrada se acotan a la entrada', () => {
    const u = normalizeUsage({ input_tokens: 100, output_tokens: 0, input_tokens_details: { cached_tokens: 5000 } }, 'grok-4.7');
    assert.strictEqual(u.cachedTokens, 100);
    assert.ok(u.usd >= 0);
});

test('normalizeUsage: modelo desconocido/ausente se cobra como el MÁS caro de la tabla', () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000, input_tokens_details: { cached_tokens: 500_000 } };
    const usd = m => normalizeUsage(usage, m).usd;
    const maxTabla = Math.max(...Object.keys(PRICES).map(usd));
    assert.strictEqual(usd('grok-9-turbo'), maxTabla);
    assert.strictEqual(usd(undefined), maxTabla);
    assert.strictEqual(usd(''), maxTabla);
    assert.strictEqual(usd('gpt-4'), maxTabla);
    for (const m of Object.keys(PRICES)) assert.ok(usd('modelo-raro') >= usd(m), m);
});

test('normalizeUsage: el precio fallback es >= que el de CADA modelo de la tabla en cada rubro', () => {
    const rubros = ['input', 'cached', 'output'];
    const maximos = Object.fromEntries(rubros.map(r => [r, Math.max(...Object.values(PRICES).map(p => p[r]))]));
    const fb = normalizeUsage({ input_tokens: 1e6 }, 'x').usd;           // solo entrada no cacheada
    assert.strictEqual(fb, maximos.input);
    assert.strictEqual(normalizeUsage({ output_tokens: 1e6 }, 'x').usd, maximos.output);
    assert.strictEqual(normalizeUsage({ input_tokens: 1e6, input_tokens_details: { cached_tokens: 1e6 } }, 'x').usd, maximos.cached);
});

test('normalizeUsage: coincide por prefijo (grok-4.7-fast usa el precio de grok-4.7)', () => {
    const u = { input_tokens: 1e6, output_tokens: 0 };
    assert.strictEqual(normalizeUsage(u, 'grok-4.3-mini').usd, PRICES['grok-4.3'].input);
    assert.strictEqual(normalizeUsage(u, 'grok-4.7-fast').usd, PRICES['grok-4.7'].input);
});

test('normalizeUsage: acepta nombres estilo chat (prompt_tokens/completion_tokens + details)', () => {
    const u = normalizeUsage({
        prompt_tokens: 200, completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 30 },
    }, 'grok-4.7');
    assert.deepStrictEqual([u.inputTokens, u.outputTokens, u.cachedTokens, u.reasoningTokens], [200, 50, 100, 30]);
});

test('normalizeUsage: si el razonamiento excede la salida reportada, se cobra el razonamiento', () => {
    const u = normalizeUsage({ input_tokens: 0, output_tokens: 10, output_tokens_details: { reasoning_tokens: 1_000_000 } }, 'grok-4.7');
    assert.strictEqual(u.usd, PRICES['grok-4.7'].output);
});

test('normalizeUsage: usage ausente/vacío/basura -> ceros', () => {
    for (const usage of [undefined, null, {}, 'x', { input_tokens: 'abc', output_tokens: null }]) {
        const u = normalizeUsage(usage, 'grok-4.7');
        assert.deepStrictEqual(u, { inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, usd: 0 });
    }
});

// ---------------------------------------------------------------- errores

test('HTTP no-2xx -> GrokError con status y mensaje que NO contiene el cuerpo ni la API key', async () => {
    const cuerpo = `{"error":"Incorrect API key provided: ${API_KEY}. Prompt: pregunta secreta del usuario"}`;
    for (const status of [400, 401, 403, 429, 500, 503]) {
        const { c } = client({
            fetchImpl: fakeFetch(() => ({ ok: false, status, json: async () => JSON.parse(cuerpo), text: async () => cuerpo })),
        });
        await assert.rejects(c.respond({ input: [{ role: 'user', content: 'pregunta secreta del usuario' }] }), err => {
            assert.ok(err instanceof GrokError);
            assert.ok(err instanceof Error);
            assert.strictEqual(err.name, 'GrokError');
            assert.strictEqual(err.status, status);
            assert.strictEqual(err.timeout, false);
            assert.ok(err.message.includes(String(status)));
            for (const secreto of [API_KEY, 'Incorrect API key', 'pregunta secreta', 'Bearer', 'xai-']) {
                assert.ok(!err.message.includes(secreto), `el mensaje filtra ${secreto}`);
                assert.ok(!String(err.stack).includes(secreto), `el stack filtra ${secreto}`);
            }
            return true;
        });
    }
});

test('rechazo de fetch (red) -> GrokError sin status, sin timeout, sin datos del error original', async () => {
    const original = new Error(`connect ECONNREFUSED api.x.ai (Authorization: Bearer ${API_KEY})`);
    original.cause = { apiKey: API_KEY };
    const { c } = client({ fetchImpl: async () => { throw original; } });
    await assert.rejects(c.respond({ input: [] }), err => {
        assert.ok(err instanceof GrokError);
        assert.strictEqual(err.status, 0);
        assert.strictEqual(err.timeout, false);
        assert.ok(!err.message.includes(API_KEY));
        assert.ok(!err.message.includes('ECONNREFUSED'));
        assert.strictEqual(err.cause, undefined, 'no se encadena el error original (puede traer la petición)');
        assert.ok(!String(err.stack).includes(API_KEY));
        return true;
    });
});

test('señal abortada -> GrokError con timeout:true (fetch rechaza con AbortError)', async () => {
    const ac = new AbortController();
    const fetchImpl = (url, init) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })));
    });
    const { c } = client({ fetchImpl });
    const p = c.respond({ input: [], signal: ac.signal });
    setTimeout(() => ac.abort(), 5);
    await assert.rejects(p, err => {
        assert.ok(err instanceof GrokError);
        assert.strictEqual(err.timeout, true);
        assert.strictEqual(err.status, 0);
        return true;
    });
});

test('señal ya abortada antes de llamar -> timeout:true', async () => {
    const ac = new AbortController();
    ac.abort();
    const fetchImpl = async (url, init) => { if (init.signal.aborted) throw new DOMException('aborted', 'AbortError'); return okResponse(OK_DATA); };
    const { c } = client({ fetchImpl });
    await assert.rejects(c.respond({ input: [], signal: ac.signal }), err => err instanceof GrokError && err.timeout === true);
});

test('error de red SIN señal abortada no se marca como timeout', async () => {
    const ac = new AbortController();
    const { c } = client({ fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    await assert.rejects(c.respond({ input: [], signal: ac.signal }), err => err.timeout === false);
});

test('cuerpo no-JSON -> GrokError "ilegible" con el status HTTP, sin el texto crudo', async () => {
    const { c } = client({
        fetchImpl: fakeFetch(() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError(`Unexpected token < in JSON ${API_KEY}`); } })),
    });
    await assert.rejects(c.respond({ input: [] }), err => {
        assert.ok(err instanceof GrokError);
        assert.strictEqual(err.status, 200);
        assert.strictEqual(err.timeout, false);
        assert.ok(!err.message.includes(API_KEY));
        assert.ok(!err.message.includes('Unexpected token'));
        return true;
    });
});

test('si el plazo vence mientras se LEE el cuerpo (res.json aborta), el error debe marcarse timeout:true', async () => {
    // Un cuerpo grande/lento que se corta por el AbortController del plazo total
    // hace que res.json() rechace con AbortError DESPUÉS de que fetch ya resolvió.
    const ac = new AbortController();
    const fetchImpl = async () => ({
        ok: true, status: 200,
        json: () => new Promise((_, reject) => {
            ac.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
    });
    const { c } = client({ fetchImpl });
    const p = c.respond({ input: [], signal: ac.signal });
    setTimeout(() => ac.abort(), 5);
    await assert.rejects(p, err => {
        assert.ok(err instanceof GrokError);
        assert.strictEqual(err.timeout, true, `timeout=${err.timeout} message=${err.message}`);
        return true;
    });
});

test('GrokError: valores por defecto y forma', () => {
    const e = new GrokError('algo');
    assert.strictEqual(e.message, 'algo');
    assert.strictEqual(e.status, 0);
    assert.strictEqual(e.timeout, false);
    assert.strictEqual(e.name, 'GrokError');
    const t = new GrokError('x', { status: 429, timeout: true });
    assert.deepStrictEqual([t.status, t.timeout], [429, true]);
});

test('PRICES: cada modelo tiene entrada/caché/salida positivos y caché <= entrada', () => {
    for (const [m, p] of Object.entries(PRICES)) {
        assert.ok(p.input > 0 && p.cached > 0 && p.output > 0, m);
        assert.ok(p.cached <= p.input, m);
    }
});

// ---------------------------------------------------------------- reintento

test('reintento: 502/503/504 se reintenta UNA vez y si el segundo sale bien, responde', async () => {
    for (const status of [502, 503, 504]) {
        let n = 0;
        const fetchImpl = fakeFetch(() => (++n === 1 ? { ok: false, status, json: async () => ({}) } : okResponse(OK_DATA)));
        const { c } = client({ fetchImpl });
        const r = await c.respond({ input: [] });
        assert.strictEqual(fetchImpl.calls.length, 2, `status ${status}`);
        assert.deepStrictEqual(fetchImpl.calls[0].body, fetchImpl.calls[1].body, 'mismo cuerpo en el reintento');
        assert.strictEqual(r.status, 'completed');
    }
});

test('reintento: fallo de red se reintenta una vez', async () => {
    let n = 0;
    const fetchImpl = async () => { if (++n === 1) throw new TypeError('fetch failed'); return okResponse(OK_DATA); };
    const { c } = client({ fetchImpl });
    const r = await c.respond({ input: [] });
    assert.strictEqual(n, 2);
    assert.strictEqual(r.status, 'completed');
});

test('reintento: si el segundo intento también falla, lanza su error (no hay tercer intento)', async () => {
    const fetchImpl = fakeFetch(() => ({ ok: false, status: 503, json: async () => ({}) }));
    const { c } = client({ fetchImpl });
    await assert.rejects(c.respond({ input: [] }), err => err instanceof GrokError && err.status === 503);
    assert.strictEqual(fetchImpl.calls.length, 2);
});

test('reintento: 400/401/403/429/500 NO se reintentan', async () => {
    for (const status of [400, 401, 403, 429, 500]) {
        const fetchImpl = fakeFetch(() => ({ ok: false, status, json: async () => ({}) }));
        const { c } = client({ fetchImpl });
        await assert.rejects(c.respond({ input: [] }), err => err.status === status);
        assert.strictEqual(fetchImpl.calls.length, 1, `status ${status}`);
    }
});

test('reintento: con el plazo vencido no se reintenta', async () => {
    const ac = new AbortController();
    let n = 0;
    const fetchImpl = async () => { n++; ac.abort(); return { ok: false, status: 503, json: async () => ({}) }; };
    const { c } = client({ fetchImpl });
    await assert.rejects(c.respond({ input: [], signal: ac.signal }), err => err instanceof GrokError);
    assert.strictEqual(n, 1);
});

test('reintento: si el plazo vence durante la espera, sale con timeout sin segundo intento', async () => {
    const ac = new AbortController();
    let n = 0;
    const fetchImpl = async () => { n++; return { ok: false, status: 503, json: async () => ({}) }; };
    const { c } = client({ fetchImpl, retryDelayMs: 10000 });
    const p = c.respond({ input: [], signal: ac.signal });
    setTimeout(() => ac.abort(), 5);
    const t0 = Date.now();
    await assert.rejects(p, err => err instanceof GrokError && err.timeout === true);
    assert.ok(Date.now() - t0 < 2000, 'no espera los 10 s completos');
    assert.strictEqual(n, 1);
});
