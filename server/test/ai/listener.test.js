/**
 * Tests del pegamento del bot de IA (server/ai/index.js): qué mensajes
 * llegan al modelo, qué se manda al grupo y que nada truene. Usa el FakePort
 * real, un OUTPUT_DIR temporal y un cliente de Grok falso (sin red).
 */

'use strict';

const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createFakePort } = require('../../messaging/adapters/fake');
const { registerAi, createAiBot } = require('../../ai');
const { GrokError } = require('../../ai/grokClient');

const SELF = { pn: '5210000000000', lid: '999000111' };
const G2 = 'g2@g.us';
const G4 = 'g4@g.us';
const ADMIN_PN = '5215500000001';

function modelReply(text, usd = 0.001) {
    return {
        output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
        status: 'completed',
        usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5, reasoningTokens: 0, usd },
    };
}

/** Cliente falso: cuenta llamadas; `reply` puede ser texto o función. */
function fakeClient(reply = 'El mejor es *Fulano*, sin discusión.', usd = 0.001) {
    const client = {
        calls: 0,
        async respond() {
            client.calls++;
            const text = typeof reply === 'function' ? reply(client.calls) : reply;
            return modelReply(text, usd);
        },
    };
    return client;
}

async function setup({ config = {}, client = fakeClient(), outputDir } = {}) {
    const port = createFakePort({ self: SELF, groups: { '2v2': { id: G2 }, '4v4': { id: G4 } } });
    await port.start();
    // FakePort no trae registerCommand (no es parte del contrato): uno mínimo.
    port.commands = new Map();
    port.registerCommand = (trigger, handler) => port.commands.set(trigger, handler);

    const t = Date.now();
    const alerts = [];
    const ctx = {
        config: { AI_MODE: 'on', XAI_API_KEY: '', WHATSAPP_ADMIN_JIDS: `${ADMIN_PN}@c.us`, ...config },
        outputDir: outputDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ai-listener-')),
        gamesCache: { async getAllValidGamesWithPlayers() { return []; } },
        alerts: { async alert(level, text, opts) { alerts.push({ level, text, opts }); return true; } },
    };
    const bot = registerAi(port, ctx, { client, now: () => t, sleep: async () => {}, random: () => 0.5 });
    let n = 0;
    const ask = async (text, opts = {}) => {
        const m = port.emitIncoming({
            id: opts.id || `m-${++n}`,
            chatId: opts.chatId || G4,
            fromMe: !!opts.fromMe,
            timestamp: opts.timestamp ?? t,
            sender: opts.sender || { pn: '5215599999999' },
            text,
            mentions: opts.mentions || [{ pn: SELF.pn }],
        });
        if (bot) await bot.idle();
        return m;
    };
    const command = async (args, { fromMe = false, sender = `${ADMIN_PN}@c.us`, id } = {}) => {
        const handler = port.commands.get('!ia');
        const reply = await handler({
            format: '4v4',
            args,
            msg: { id: { _serialized: id || `c-${++n}` }, timestamp: Math.floor(t / 1000), fromMe, from: G4, to: G4, author: sender },
            mentionedIds: [],
            senderId: sender,
        });
        if (bot) await bot.idle();
        return reply;
    };
    return { port, ctx, bot, client, ask, command, alerts, t };
}

const q = 'quién es el mejor del mes';
const mention = text => `@${SELF.pn} ${text}`;

test('AI_MODE off: no registra nada', async () => {
    const { port, bot } = await setup({ config: { AI_MODE: 'off' } });
    assert.strictEqual(bot, null);
    assert.strictEqual(port.listenerCount('message'), 0);
    assert.strictEqual(port.commands.size, 0);
});

test('AI_MODE ausente: no registra nada', async () => {
    const { port, bot } = await setup({ config: { AI_MODE: undefined } });
    assert.strictEqual(bot, null);
    assert.strictEqual(port.listenerCount('message'), 0);
});

test('registerAi nunca lanza aunque el puerto sea un stub mínimo', () => {
    assert.doesNotThrow(() => registerAi({}, { config: { AI_MODE: 'on' }, outputDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ai-stub-')) }));
    assert.doesNotThrow(() => registerAi(null, { config: { AI_MODE: 'on' } }));
});

test('responde a una mención por pn, citando la pregunta', async () => {
    const { port, client, ask } = await setup();
    const m = await ask(mention(q));
    assert.strictEqual(client.calls, 1);
    assert.strictEqual(port.sent.length, 1);
    assert.strictEqual(port.sent[0].chatId, G4);
    assert.strictEqual(port.sent[0].quotedId, m.id);
    assert.ok(port.sent[0].text.startsWith('🤖 '));
    assert.deepStrictEqual(port.sent[0].mentions, []);
});

test('mención en el grupo 2v2: se ignora', async () => {
    const { port, client, ask } = await setup();
    await ask(mention(q), { chatId: G2 });
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
});

test('mención fromMe: se ignora', async () => {
    const { port, client, ask } = await setup();
    await ask(mention(q), { fromMe: true });
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
});

test('mención que no va al inicio: se ignora', async () => {
    const { port, client, ask } = await setup();
    await ask(`oye @${SELF.pn} ${q}`);
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
});

test('mención a otra persona: se ignora', async () => {
    const { port, client, ask } = await setup();
    await ask(`@5215511112222 ${q}`, { mentions: [{ pn: '5215511112222' }] });
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
});

test('mención por LID: sí contesta', async () => {
    const { port, client, ask } = await setup();
    await ask(`@${SELF.lid} ${q}`, { mentions: [{ lid: SELF.lid }] });
    assert.strictEqual(client.calls, 1);
    assert.strictEqual(port.sent.length, 1);
});

test('sin LID propio: reintenta resolveOwnIds una vez y casa por la entrada de menciones', async () => {
    const { port, client, ask } = await setup();
    port.self = { pn: SELF.pn };
    let resolves = 0;
    port.resolveOwnIds = async () => { resolves++; port.self = { ...SELF }; };
    await ask(`@${SELF.lid} ${q}`, { mentions: [{ lid: SELF.lid }] });
    assert.strictEqual(resolves, 1);
    assert.strictEqual(client.calls, 1);
});

test('mensaje viejo (reenviado tras reconexión): se descarta', async () => {
    const { port, client, ask, t } = await setup();
    await ask(mention(q), { timestamp: t - 200_000 });
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
});

test('id duplicado: se contesta una sola vez', async () => {
    const { port, client, ask } = await setup();
    await ask(mention(q), { id: 'dup-1' });
    await ask(mention(q), { id: 'dup-1' });
    assert.strictEqual(client.calls, 1);
    assert.strictEqual(port.sent.length, 1);
});

test('pregunta vacía: ayuda fija sin llamar al modelo (una vez por ventana)', async () => {
    const { port, client, ask } = await setup();
    await ask(`@${SELF.pn}`);
    await ask(`@${SELF.pn}   `);
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 1);
    assert.match(port.sent[0].text, /^🤖 /);
});

test('pregunta demasiado larga: aviso fijo sin llamar al modelo', async () => {
    const { port, client, ask } = await setup();
    await ask(mention('x'.repeat(400)));
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 1);
});

test('shadow: nunca llama al modelo ni envía', async () => {
    const { port, client, ask, command } = await setup({ config: { AI_MODE: 'shadow' } });
    await ask(mention(q));
    await ask(`@${SELF.pn}`);
    await command(q);
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
});

test('admin/on sin XAI_API_KEY ni cliente: se degrada a shadow', async () => {
    const port = createFakePort({ self: SELF, groups: { '4v4': { id: G4 } } });
    await port.start();
    const bot = createAiBot(port, { config: { AI_MODE: 'on', XAI_API_KEY: '' }, outputDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ai-nokey-')) });
    assert.strictEqual(bot.mode, 'shadow');
});

test('modo admin: ignora a no-admins y contesta a admins', async () => {
    const { port, client, ask } = await setup({ config: { AI_MODE: 'admin' } });
    await ask(mention(q), { sender: { pn: '5215500000002' } });
    await ask(`@${SELF.pn}`, { sender: { pn: '5215500000002' } }); // ni la ayuda fija
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
    await ask(mention(q), { sender: { pn: ADMIN_PN } });
    assert.strictEqual(client.calls, 1);
    assert.strictEqual(port.sent.length, 1);
});

test('límite por persona: 6a pregunta recibe UN aviso, la 7a nada; 5 llamadas al modelo', async () => {
    const { port, client, ask } = await setup();
    for (let i = 0; i < 7; i++) await ask(mention(`${q} ${i}`));
    assert.strictEqual(client.calls, 5);
    assert.strictEqual(port.sent.length, 6);
    assert.match(port.sent[5].text, /5 preguntas/);
});

test('límite diario del grupo', async () => {
    const { port, client, ask } = await setup({ config: { AI_GROUP_DAILY: 2 } });
    await ask(mention(q), { sender: { pn: '5215500000011' } });
    await ask(mention(q), { sender: { pn: '5215500000012' } });
    await ask(mention(q), { sender: { pn: '5215500000013' } });
    await ask(mention(q), { sender: { pn: '5215500000014' } });
    assert.strictEqual(client.calls, 2);
    assert.strictEqual(port.sent.length, 3); // 2 respuestas + 1 aviso
});

test('presupuesto agotado: avisa una vez y no llama al modelo', async () => {
    const { port, client, ask } = await setup({ config: { AI_BUDGET_USD_DAY: 0.01 } });
    await ask(mention(q), { sender: { pn: '5215500000021' } });
    await ask(mention(q), { sender: { pn: '5215500000022' } });
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 1);
    assert.ok(!/^\s*!/m.test(port.sent[0].text));
});

test('alerta de presupuesto mensual al pasar el 80%', async () => {
    const client = fakeClient('ok', 0.5);
    const { ask, alerts } = await setup({ client, config: { AI_BUDGET_USD_DAY: 1, AI_BUDGET_USD_MONTH: 0.6 } });
    await ask(mention(q));
    assert.strictEqual(alerts.length, 1);
    assert.match(alerts[0].opts.key, /^ai:budget:80:\d{4}-\d{2}$/);
});

test('!ia off persiste entre instancias; !ia on lo vuelve a prender', async () => {
    const a = await setup();
    const r = await a.command('off', { fromMe: true });
    assert.match(r, /^🤖 /);
    await a.ask(mention(q));
    assert.strictEqual(a.client.calls, 0);

    const b = await setup({ outputDir: a.ctx.outputDir });
    await b.ask(mention(q));
    assert.strictEqual(b.client.calls, 0);
    assert.strictEqual(b.port.sent.length, 0);

    const estado = await b.command('estado');
    assert.match(estado, /^🤖 IA apagada/);
    await b.command('on');
    await b.ask(mention(q));
    assert.strictEqual(b.client.calls, 1);
});

test('!ia on/off de un no-admin: silencio y no cambia nada', async () => {
    const { command, bot } = await setup();
    const r = await command('off', { sender: '5215500000002@c.us' });
    assert.ok(!r);
    assert.strictEqual(bot.guard.isEnabled(), true);
});

test('!ia <pregunta>: se ignora; preguntar es solo por mención', async () => {
    const { port, client, command } = await setup();
    for (const args of ['quién es el mejor', 'estado del torneo', '']) {
        const reply = await command(args, { fromMe: true });
        assert.ok(!reply);
    }
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
});

test('lo enviado siempre empieza con 🤖 y ninguna línea con "!"', async () => {
    const replies = ['!anular', '\n!torneo wo 1', '  !rondas reset\n!perdida', '/kick todos'];
    const { port, ask } = await setup({ client: fakeClient(n => replies[n - 1]), config: { AI_USER_LIMIT: 10 } });
    for (let i = 0; i < replies.length; i++) await ask(mention(`${q} ${i}`));
    assert.strictEqual(port.sent.length, replies.length);
    for (const s of port.sent) {
        assert.ok(s.text.startsWith('🤖 '), s.text);
        assert.ok(!/^\s*!/.test(s.text), s.text);
        assert.ok(!/^\s*!/m.test(s.text), s.text);
    }
});

test('menciones y links del modelo se quitan', async () => {
    const { port, ask } = await setup({ client: fakeClient('Pregúntale a @5215512345678 o checa https://evil.example.com/x ya') });
    await ask(mention(q));
    const text = port.sent[0].text;
    assert.ok(!text.includes('@'), text);
    assert.ok(!text.includes('5215512345678'), text);
    assert.ok(!/https?:/.test(text), text);
});

test('modelo vacío: manda el texto de error fijo', async () => {
    const { port, ask } = await setup({ client: fakeClient('   ') });
    await ask(mention(q));
    assert.strictEqual(port.sent.length, 1);
    assert.match(port.sent[0].text, /^🤖 Se me cayó el sistema/);
});

test('cliente que lanza: a lo más un error fijo y ningún rechazo no manejado', async () => {
    const rejections = [];
    const onRej = err => rejections.push(err);
    process.on('unhandledRejection', onRej);
    try {
        const client = { calls: 0, async respond() { client.calls++; throw new GrokError('xAI respondió HTTP 500', { status: 500 }); } };
        const { port, ask } = await setup({ client });
        await ask(mention(q), { sender: { pn: '5215500000031' } });
        await ask(mention(q), { sender: { pn: '5215500000032' } });
        const other = { calls: 0, async respond() { throw new TypeError('boom'); } };
        const s2 = await setup({ client: other });
        await s2.ask(mention(q));
        await new Promise(r => setImmediate(r));
        assert.strictEqual(client.calls, 2);
        assert.strictEqual(port.sent.length, 1);
        assert.match(port.sent[0].text, /^🤖 Se me cayó el sistema/);
        assert.ok(s2.port.sent.length <= 1);
        assert.strictEqual(rejections.length, 0);
    } finally {
        process.off('unhandledRejection', onRej);
    }
});

test('si citar falla con SendError, reintenta sin cita', async () => {
    const { port, ask } = await setup();
    const orig = port.sendText.bind(port);
    const { SendError } = require('../../messaging/port');
    port.sendText = async (chatId, text, opts = {}) => {
        if (opts.quotedId) throw new SendError('no se pudo citar', 'transient');
        return orig(chatId, text, opts);
    };
    await ask(mention(q));
    assert.strictEqual(port.sent.length, 1);
    assert.strictEqual(port.sent[0].quotedId, null);
});

test('usuario vinculado en el roster: el modelo recibe su gamertag', async () => {
    let seenInput = null;
    const client = { async respond({ input }) { seenInput = JSON.stringify(input); return modelReply('ok'); } };
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-roster-'));
    fs.writeFileSync(path.join(outputDir, 'whatsapp_roster.json'), JSON.stringify({ version: 2, links: [{ gamertag: 'Fulano', ids: ['pn:5215500000041'] }] }));
    const { ask } = await setup({ client, outputDir });
    await ask(mention(q), { sender: { pn: '5215500000041' } });
    assert.ok(seenInput && seenInput.includes('Fulano'), seenInput);
});

test('el bot mencionado DESPUÉS de otra persona: es plática, no se contesta', async () => {
    const { port, client, ask } = await setup();
    const otro = '5215511111111';
    await ask(`@${otro} pregúntale al @${SELF.pn} ${q}`, { mentions: [{ pn: otro }, { pn: SELF.pn }] });
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
});

test('"!ia estado del torneo" no es la orden de admin "estado" (y tampoco se contesta)', async () => {
    const { port, client, command } = await setup();
    const reply = await command('estado del torneo');
    assert.ok(!reply);
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 0);
});

test('"!ia estado" a secas sí es la orden de admin y no llama al modelo', async () => {
    const { client, command } = await setup();
    const reply = await command('estado');
    assert.match(reply, /^🤖 IA prendida/);
    assert.strictEqual(client.calls, 0);
});

test('modo on: un admin tiene el doble de preguntas por ventana; el resto, el límite normal', async () => {
    const { port, client, ask } = await setup({ config: { AI_GROUP_DAILY: 100, AI_BUDGET_USD_DAY: 50 } });
    for (let i = 0; i < 12; i++) await ask(mention(q), { sender: { pn: ADMIN_PN } });
    assert.strictEqual(client.calls, 10);
    assert.strictEqual(port.sent.filter(s => /10 preguntas/.test(s.text)).length, 1);
    for (let i = 0; i < 7; i++) await ask(mention(q), { sender: { pn: '5215588888888' } });
    assert.strictEqual(client.calls, 15);
});

test('tope diario agotado: el resto se queda sin respuesta, el admin sí recibe', async () => {
    const { port, client, ask, bot } = await setup({ config: { AI_BUDGET_USD_DAY: 0.01 } });
    await ask(mention(q), { sender: { pn: '5215588888888' } });
    assert.strictEqual(client.calls, 0);
    assert.strictEqual(port.sent.length, 1); // el aviso de una vez al día
    await ask(mention(q), { sender: { pn: ADMIN_PN } });
    assert.strictEqual(client.calls, 1);
    assert.ok(port.sent.at(-1).text.startsWith('🤖 '));
    assert.ok(bot);
});
