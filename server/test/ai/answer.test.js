/**
 * Tests de ai/answer.js: bucle de function calling con cliente y herramientas falsos.
 */

'use strict';

const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createAnswerer, extractText, MAX_TOOL_ROUNDS, MAX_CALLS_PER_ROUND } = require('../../ai/answer');
const { TOOL_DEFS } = require('../../ai/tools');
const { GrokError } = require('../../ai/grokClient');

const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-'));

const USAGE = { inputTokens: 10, cachedTokens: 0, outputTokens: 5, reasoningTokens: 0, usd: 0.001 };
const msg = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (name, args, id) => ({ type: 'function_call', name, arguments: typeof args === 'string' ? args : JSON.stringify(args), call_id: id });
const reasoning = id => ({ type: 'reasoning', id, encrypted_content: 'ENC' });

/**
 * Cliente falso guionado: cada respond() consume el siguiente paso (o el
 * último si se acaban). Guarda COPIAS de lo recibido: `input` se muta después.
 */
function scripted(steps) {
    const requests = [];
    let i = 0;
    return {
        requests,
        async respond(req) {
            const { signal, ...rest } = req;
            requests.push({ ...structuredClone(rest), signal });
            const step = typeof steps === 'function' ? steps(i, req) : steps[Math.min(i, steps.length - 1)];
            i++;
            return { output: step, status: 'completed', usage: USAGE };
        },
    };
}

function fakeTools(impl) {
    const calls = [];
    return {
        calls,
        async run(name, args, who) {
            calls.push({ name, args, who });
            return impl ? impl(name, args, who) : JSON.stringify({ ok: name });
        },
    };
}

const make = (client, tools = fakeTools(), over = {}) => createAnswerer({ client, tools, outputDir, ...over });

// ---------------------------------------------------------------- extractText

test('extractText: junta las partes output_text/text de los items message e ignora lo demás', () => {
    const out = [
        reasoning('r'),
        { type: 'message', content: [{ type: 'output_text', text: 'uno' }, { type: 'refusal', text: 'no' }, { type: 'text', text: 'dos' }] },
        call('x', {}, 'c'),
        { type: 'message', content: [{ type: 'output_text', text: 7 }, null, { type: 'output_text', text: 'tres' }] },
    ];
    assert.strictEqual(extractText(out), 'uno\ndos\ntres');
});

test('extractText: vacío/basura -> cadena vacía', () => {
    assert.strictEqual(extractText([]), '');
    assert.strictEqual(extractText(undefined), '');
    assert.strictEqual(extractText([null, {}, { type: 'message' }]), '');
    assert.strictEqual(extractText([msg('   ')]), '');
});

// ---------------------------------------------------------------- flujo

test('constantes: 2 rondas de herramientas y 4 llamadas por ronda', () => {
    assert.strictEqual(MAX_TOOL_ROUNDS, 2);
    assert.strictEqual(MAX_CALLS_PER_ROUND, 4);
});

test('sin llamadas a herramientas: devuelve el texto con rounds:0 y una sola petición', async () => {
    const client = scripted([[reasoning('r1'), msg('Pues nada, compa')]]);
    const tools = fakeTools();
    const r = await make(client, tools).answer({ question: 'hola', senderTag: 'Pepe' });
    assert.deepStrictEqual(r, { text: 'Pues nada, compa', rounds: 0, toolCalls: [] });
    assert.strictEqual(client.requests.length, 1);
    assert.strictEqual(tools.calls.length, 0);
});

test('primera petición: instrucciones, turno del usuario, herramientas, tool_choice auto, tope de salida y cache key', async () => {
    const client = scripted([[msg('ok')]]);
    await make(client).answer({ question: '¿cómo voy?', senderTag: 'Pepe', now: Date.parse('2026-11-30T20:00:00Z') });
    const req = client.requests[0];
    assert.ok(typeof req.instructions === 'string' && req.instructions.length > 100);
    assert.strictEqual(req.input.length, 1);
    assert.strictEqual(req.input[0].role, 'user');
    assert.ok(req.input[0].content.includes('<pregunta>\n¿cómo voy?\n</pregunta>'));
    assert.ok(req.input[0].content.includes('Pregunta de: Pepe'));
    assert.deepStrictEqual(req.tools, TOOL_DEFS);
    assert.strictEqual(req.toolChoice, 'auto');
    assert.strictEqual(req.maxOutputTokens, 400);
    assert.strictEqual(req.cacheKey, 'carnage-4v4-stats');
    assert.ok(req.signal instanceof AbortSignal);
});

test('senderTag null: el turno del usuario lo marca como "sin gamertag ligado" y las herramientas reciben senderTag null', async () => {
    const client = scripted([[call('jugador', { gamertag: 'yo' }, 'c1')], [msg('no estás vinculado')]]);
    const tools = fakeTools();
    await make(client, tools).answer({ question: 'cómo voy', senderTag: null });
    assert.ok(client.requests[0].input[0].content.includes('sin gamertag ligado'));
    assert.deepStrictEqual(tools.calls[0].who, { senderTag: null });
});

test('una ronda con dos llamadas en paralelo: ambas se ejecutan y se devuelven con su call_id', async () => {
    const out1 = [reasoning('r1'), call('ranking', { metrica: 'kd' }, 'call_A'), call('jugador', { gamertag: 'yo' }, 'call_B')];
    const client = scripted([out1, [msg('Listo')]]);
    const tools = fakeTools((name) => JSON.stringify({ resultado: name }));
    const r = await make(client, tools).answer({ question: 'q', senderTag: 'Pepe' });

    assert.deepStrictEqual(r, { text: 'Listo', rounds: 1, toolCalls: ['ranking', 'jugador'] });
    assert.deepStrictEqual(tools.calls.map(c => [c.name, c.args, c.who]), [
        ['ranking', { metrica: 'kd' }, { senderTag: 'Pepe' }],
        ['jugador', { gamertag: 'yo' }, { senderTag: 'Pepe' }],
    ]);

    assert.strictEqual(client.requests.length, 2);
    const input = client.requests[1].input;
    // [usuario, ...items del modelo (razonamiento + 2 llamadas), salida A, salida B]
    assert.strictEqual(input.length, 1 + 3 + 2);
    assert.deepStrictEqual(input.slice(1, 4), out1, 'el eco de lo que produjo el modelo va completo y en orden');
    assert.deepStrictEqual(input[4], { type: 'function_call_output', call_id: 'call_A', output: '{"resultado":"ranking"}' });
    assert.deepStrictEqual(input[5], { type: 'function_call_output', call_id: 'call_B', output: '{"resultado":"jugador"}' });
    assert.strictEqual(client.requests[1].toolChoice, 'auto');
});

test('cada function_call_output tiene el call_id de SU llamada aunque lleguen en otro orden de ids', async () => {
    const client = scripted([[call('a', {}, 'z9'), call('b', {}, 'a1'), call('c', {}, 'm5')], [msg('x')]]);
    const tools = fakeTools(name => JSON.stringify({ n: name }));
    await make(client, tools).answer({ question: 'q', senderTag: null });
    const outs = client.requests[1].input.filter(i => i.type === 'function_call_output');
    assert.deepStrictEqual(outs.map(o => [o.call_id, o.output]), [
        ['z9', '{"n":"a"}'], ['a1', '{"n":"b"}'], ['m5', '{"n":"c"}'],
    ]);
});

test('dos rondas seguidas de herramientas y luego respuesta: rounds:2', async () => {
    const client = scripted([
        [call('ranking', {}, 'r1')],
        [call('jugador', { gamertag: 'x' }, 'r2')],
        [msg('Fin')],
    ]);
    const tools = fakeTools();
    const r = await make(client, tools).answer({ question: 'q', senderTag: null });
    assert.strictEqual(r.text, 'Fin');
    assert.strictEqual(r.rounds, 2);
    assert.deepStrictEqual(r.toolCalls, ['ranking', 'jugador']);
    assert.deepStrictEqual(client.requests.map(q => q.toolChoice), ['auto', 'auto', 'none']);
});

test('un modelo que llama herramientas SIEMPRE se corta: la 3ª petición va con toolChoice "none" y el bucle termina', async () => {
    const client = scripted(i => [call('ranking', { metrica: 'kd' }, `c${i}`)]);   // siempre pide herramientas
    const tools = fakeTools();
    const r = await make(client, tools).answer({ question: 'q', senderTag: null });
    assert.strictEqual(client.requests.length, 3, 'exactamente 3 peticiones, sin bucle infinito');
    assert.deepStrictEqual(client.requests.map(q => q.toolChoice), ['auto', 'auto', 'none']);
    assert.strictEqual(r.rounds, 2);
    assert.strictEqual(r.text, '', 'sin texto: el llamador debe manejar la respuesta vacía');
    assert.strictEqual(tools.calls.length, 2, 'las llamadas de la ronda final NO se ejecutan');
});

test('si en la ronda final el modelo desobedece tool_choice:none y manda texto + llamada, se devuelve el texto y no se ejecuta nada', async () => {
    const client = scripted(i => (i < 2 ? [call('ranking', {}, `c${i}`)] : [call('ranking', {}, 'tarde'), msg('Respuesta final')]));
    const tools = fakeTools();
    const r = await make(client, tools).answer({ question: 'q', senderTag: null });
    assert.strictEqual(r.text, 'Respuesta final');
    assert.strictEqual(tools.calls.length, 2);
});

test('más de 4 llamadas en una ronda: las extras reciben error sin ejecutar la herramienta', async () => {
    const calls = Array.from({ length: 7 }, (_, i) => call('jugador', { gamertag: `p${i}` }, `id${i}`));
    const client = scripted([calls, [msg('ok')]]);
    const tools = fakeTools();
    const r = await make(client, tools).answer({ question: 'q', senderTag: null });
    assert.strictEqual(tools.calls.length, 4);
    assert.deepStrictEqual(tools.calls.map(c => c.args.gamertag), ['p0', 'p1', 'p2', 'p3']);
    assert.deepStrictEqual(r.toolCalls, ['jugador', 'jugador', 'jugador', 'jugador']);
    const outs = client.requests[1].input.filter(i => i.type === 'function_call_output');
    assert.strictEqual(outs.length, 7, 'TODA llamada necesita su salida o la API rechaza la petición');
    assert.deepStrictEqual(outs.map(o => o.call_id), calls.map(c => c.call_id));
    for (const o of outs.slice(4)) assert.deepStrictEqual(JSON.parse(o.output), { error: 'demasiadas_llamadas_en_una_ronda' });
    for (const o of outs.slice(0, 4)) assert.deepStrictEqual(JSON.parse(o.output), { ok: 'jugador' });
});

test('exactamente 4 llamadas en una ronda: todas se ejecutan', async () => {
    const calls = Array.from({ length: 4 }, (_, i) => call('ranking', {}, `id${i}`));
    const client = scripted([calls, [msg('ok')]]);
    const tools = fakeTools();
    await make(client, tools).answer({ question: 'q', senderTag: null });
    assert.strictEqual(tools.calls.length, 4);
});

test('el tope de 4 es POR ronda: 4 + 4 en dos rondas se ejecutan las 8', async () => {
    const ronda = n => Array.from({ length: 4 }, (_, i) => call('ranking', {}, `r${n}-${i}`));
    const client = scripted([ronda(1), ronda(2), [msg('ok')]]);
    const tools = fakeTools();
    await make(client, tools).answer({ question: 'q', senderTag: null });
    assert.strictEqual(tools.calls.length, 8);
});

test('arguments con JSON malformado no lanza: la herramienta recibe {}', async () => {
    const malos = ['{no es json', '', '   ', 'null', '"texto"', '42', 'true', undefined, '{"a":'];
    for (const arguments_ of malos) {
        const client = scripted([[{ type: 'function_call', name: 'ranking', arguments: arguments_, call_id: 'c1' }], [msg('ok')]]);
        const tools = fakeTools();
        const r = await make(client, tools).answer({ question: 'q', senderTag: null });
        assert.strictEqual(r.text, 'ok', `arguments=${JSON.stringify(arguments_)}`);
        assert.deepStrictEqual(tools.calls[0].args, {}, `arguments=${JSON.stringify(arguments_)}`);
    }
});

test('arguments con JSON válido (objeto) llega parseado', async () => {
    const client = scripted([[call('ranking', '{"metrica":"kd","limite":3}', 'c1')], [msg('ok')]]);
    const tools = fakeTools();
    await make(client, tools).answer({ question: 'q', senderTag: null });
    assert.deepStrictEqual(tools.calls[0].args, { metrica: 'kd', limite: 3 });
});

test('name no-string o ausente no rompe el bucle (se pasa como texto)', async () => {
    const client = scripted([[{ type: 'function_call', name: undefined, arguments: '{}', call_id: 'c1' }], [msg('ok')]]);
    const tools = fakeTools();
    const r = await make(client, tools).answer({ question: 'q', senderTag: null });
    assert.strictEqual(r.text, 'ok');
    assert.strictEqual(typeof tools.calls[0].name, 'string');
});

test('onUsage se llama UNA vez por cada respuesta del modelo (no solo al final)', async () => {
    const client = scripted([[call('ranking', {}, 'a')], [call('ranking', {}, 'b')], [msg('fin')]]);
    const usos = [];
    await make(client).answer({ question: 'q', senderTag: null, onUsage: u => usos.push(u) });
    assert.strictEqual(usos.length, 3);
    assert.ok(usos.every(u => u === USAGE));
});

test('onUsage también se llama cuando no hay herramientas (1 vez)', async () => {
    const client = scripted([[msg('hola')]]);
    let n = 0;
    await make(client).answer({ question: 'q', senderTag: null, onUsage: () => { n++; } });
    assert.strictEqual(n, 1);
});

test('si el cliente lanza, onUsage ya contó lo anterior y el error se propaga', async () => {
    let i = 0;
    const client = {
        async respond() {
            if (i++ === 0) return { output: [call('ranking', {}, 'a')], status: 'completed', usage: USAGE };
            throw new GrokError('xAI respondió HTTP 500', { status: 500 });
        },
    };
    let n = 0;
    await assert.rejects(make(client).answer({ question: 'q', senderTag: null, onUsage: () => { n++; } }), err => err instanceof GrokError && err.status === 500);
    assert.strictEqual(n, 1);
});

test('sin memoria: dos preguntas seguidas no comparten historial', async () => {
    const client = scripted([[call('ranking', {}, 'a')], [msg('uno')]]);
    const a = make(client);
    await a.answer({ question: 'primera', senderTag: null });
    const client2 = scripted([[msg('dos')]]);
    const b = make(client2);
    await b.answer({ question: 'segunda', senderTag: null });
    assert.strictEqual(client2.requests[0].input.length, 1);
    assert.ok(!JSON.stringify(client2.requests[0].input).includes('primera'));
});

test('dos preguntas con el MISMO answerer tampoco comparten input', async () => {
    const client = scripted(i => (i === 0 ? [call('ranking', {}, 'a')] : [msg('x')]));
    const a = make(client);
    await a.answer({ question: 'primera', senderTag: null });
    await a.answer({ question: 'segunda', senderTag: null });
    assert.strictEqual(client.requests.at(-1).input.length, 1);
    assert.ok(client.requests.at(-1).input[0].content.includes('segunda'));
});

// ---------------------------------------------------------------- plazo

/** Cliente que espera hasta que su señal se aborte y rechaza como lo haría el real. */
function hangingClient() {
    return {
        signals: [],
        respond({ signal }) {
            this.signals.push(signal);
            return new Promise((_, reject) => {
                if (signal.aborted) return reject(new GrokError('xAI: tiempo de espera agotado', { timeout: true }));
                signal.addEventListener('abort', () => reject(new GrokError('xAI: tiempo de espera agotado', { timeout: true })));
            });
        },
    };
}

test('plazo total: el timeout aborta la petición en vuelo y la pregunta falla con timeout:true', async () => {
    const client = hangingClient();
    const t0 = Date.now();
    await assert.rejects(make(client, fakeTools(), { timeoutMs: 40 }).answer({ question: 'q', senderTag: null }), err => {
        assert.ok(err instanceof GrokError);
        assert.strictEqual(err.timeout, true);
        return true;
    });
    const dt = Date.now() - t0;
    assert.ok(dt >= 30 && dt < 1000, `tardó ${dt} ms`);
    assert.strictEqual(client.signals[0].aborted, true);
});

test('plazo total: es UNO solo para toda la pregunta (herramientas lentas consumen el mismo plazo)', async () => {
    // Ronda 1: herramienta lenta que gasta más que el plazo. La 2ª petición ya sale abortada.
    const client = {
        signals: [],
        async respond({ signal }) {
            this.signals.push(signal);
            if (signal.aborted) throw new GrokError('xAI: tiempo de espera agotado', { timeout: true });
            return { output: [call('ranking', {}, 'c1')], status: 'completed', usage: USAGE };
        },
    };
    const tools = fakeTools(async () => { await new Promise(r => setTimeout(r, 80)); return '{}'; });
    await assert.rejects(make(client, tools, { timeoutMs: 30 }).answer({ question: 'q', senderTag: null }), err => err.timeout === true);
    assert.strictEqual(client.signals.length, 2);
    assert.strictEqual(client.signals[0], client.signals[1], 'misma señal en todas las rondas');
    assert.strictEqual(client.signals[1].aborted, true);
});

test('el temporizador se cancela al terminar bien: la señal no se aborta después', async () => {
    const client = scripted([[msg('ok')]]);
    await make(client, fakeTools(), { timeoutMs: 30 }).answer({ question: 'q', senderTag: null });
    await new Promise(r => setTimeout(r, 80));
    assert.strictEqual(client.requests[0].signal.aborted, false);
});

test('el temporizador también se cancela cuando el cliente lanza', async () => {
    let sig;
    const client = { async respond({ signal }) { sig = signal; throw new GrokError('xAI respondió HTTP 500', { status: 500 }); } };
    await assert.rejects(make(client, fakeTools(), { timeoutMs: 30 }).answer({ question: 'q', senderTag: null }));
    await new Promise(r => setTimeout(r, 80));
    assert.strictEqual(sig.aborted, false);
});
