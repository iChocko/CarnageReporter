'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { rollStyle, createRecent, styleBlock, RECENT_MAX } = require('../../ai/variety');
const { buildUserTurn } = require('../../ai/prompt');
const { createAnswerer } = require('../../ai/answer');

test('rollStyle: determinista con rng y cubre todas las opciones', () => {
    const a = rollStyle(() => 0);
    const b = rollStyle(() => 0);
    assert.deepStrictEqual(a, b);
    const z = rollStyle(() => 0.999999);
    assert.notStrictEqual(a.largo, z.largo);
    assert.notStrictEqual(a.cierre, z.cierre);
    for (const k of ['largo', 'angulo', 'cierre']) assert.ok(typeof z[k] === 'string' && z[k].length > 5);
});

test('rollStyle: el cierre con remate favorito es minoría', () => {
    let n = 0;
    let seed = 1;
    const rng = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let i = 0; i < 2000; i++) if (/remates favoritos$/.test(rollStyle(rng).cierre) && /sí puedes/.test(rollStyle(rng).cierre)) n++;
    assert.ok(n < 2000 * 0.3);
});

test('createRecent: recorta, aplana saltos y conserva solo las últimas', () => {
    const r = createRecent();
    r.add('');
    r.add(null);
    for (let i = 0; i < RECENT_MAX + 3; i++) r.add(`linea ${i}\nsegunda ${'x'.repeat(400)}`);
    const list = r.list();
    assert.strictEqual(list.length, RECENT_MAX);
    assert.ok(list[0].startsWith('linea 3 segunda'));
    assert.ok(list.every(t => t.length <= 160 && !t.includes('\n')));
});

test('buildUserTurn: la forma va DESPUÉS de la pregunta delimitada', () => {
    const style = rollStyle(() => 0);
    const turn = buildUserTurn({ question: 'quien es el mas manco', senderTag: 'iChocko', now: 0, style, recent: ['el robin wey'] });
    assert.ok(turn.indexOf('</pregunta>') < turn.indexOf('FORMA DE ESTA RESPUESTA'));
    assert.ok(turn.includes('· el robin wey'));
    assert.ok(!buildUserTurn({ question: 'x', senderTag: null, now: 0 }).includes('FORMA'));
    assert.ok(!styleBlock(style, []).includes('ANTERIORES'));
});

test('answerer: la respuesta anterior viaja en la siguiente pregunta', async () => {
    const seen = [];
    let n = 0;
    const client = {
        respond: async ({ input }) => {
            seen.push(input[0].content);
            return { output: [{ type: 'message', content: [{ type: 'output_text', text: `respuesta ${++n}` }] }], usage: {} };
        },
    };
    const answerer = createAnswerer({ client, tools: { run: async () => '{}' }, outputDir: null, rng: () => 0 });
    await answerer.answer({ question: 'a', senderTag: null, now: 0 });
    await answerer.answer({ question: 'b', senderTag: null, now: 0 });
    assert.ok(!seen[0].includes('ANTERIORES'));
    assert.ok(seen[1].includes('· respuesta 1'));
});

test('buildInstructions: agrega grupo.md solo si existe', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { buildInstructions } = require('../../ai/prompt');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-'));
    assert.ok(!buildInstructions(dir).includes('COSAS DEL GRUPO'));
    fs.mkdirSync(path.join(dir, 'ai'));
    fs.writeFileSync(path.join(dir, 'ai', 'grupo.md'), `- el zeus: host\n${'x'.repeat(9000)}`);
    const out = buildInstructions(dir);
    assert.ok(out.includes('COSAS DEL GRUPO') && out.includes('- el zeus: host'));
    assert.ok(out.length < 14000);
    fs.rmSync(dir, { recursive: true, force: true });
});
