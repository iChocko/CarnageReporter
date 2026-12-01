/**
 * Tests de utils/leaderboard.js (buildLeaderboard) y del endpoint
 * GET /api/stats/leaderboard que lo consume.
 */

'use strict';

const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildLeaderboard } = require('../../utils/leaderboard');
const { computeSlayerScore } = require('../../utils/records');
const { createApp } = require('../../app');
const { makeLock } = require('../../state/locks');
const { logger } = require('../../logger');

const T0 = Date.parse('2026-11-01T20:00:00Z');
let seq = 0;

/** Partida entre dos equipos; `p(tag, team, score, kills, deaths, assists, spree)` */
const P = (gamertag, team_id, score, kills, deaths, assists = 0, most_kills_in_a_row = 0) =>
    ({ gamertag, team_id, score, kills, deaths, assists, most_kills_in_a_row });

function game(players, min = 0) {
    return {
        game_unique_id: `lb${++seq}`,
        map_name: 'Guardian',
        timestamp: new Date(T0 + min * 60000).toISOString(),
        players,
    };
}

/** N partidas idénticas con los mismos jugadores. */
const repeat = (n, mk) => Array.from({ length: n }, (_, i) => game(mk(i), i));

const byTag = (board, tag) => board.find(p => p.gamertag === tag);

// ---------------------------------------------------------------- buildLeaderboard

test('buildLeaderboard: sin partidas -> []', () => {
    assert.deepStrictEqual(buildLeaderboard([]), []);
});

test('buildLeaderboard: forma de cada fila (campos agregados + métricas + récord)', () => {
    const games = repeat(5, () => [P('Ana', 0, 30, 10, 5, 4, 6), P('Bob', 1, 10, 4, 9, 1, 2)]);
    const board = buildLeaderboard(games);
    const ana = byTag(board, 'Ana');
    for (const k of ['gamertag', 'total_games', 'total_kills', 'total_deaths', 'total_assists', 'total_score',
        'best_spree', 'overall_kd', 'kda', 'efficiency', 'avg_spree', 'slayer_score', 'tier', 'tier_color',
        'is_placement', 'wins', 'losses', 'draws']) {
        assert.ok(k in ana, `falta ${k}`);
    }
    assert.strictEqual(ana.total_games, 5);
    assert.strictEqual(ana.total_kills, 50);
    assert.strictEqual(ana.total_deaths, 25);
    assert.strictEqual(ana.kda, 2.8);          // (50+20)/25
    assert.strictEqual(ana.overall_kd, 2);
    assert.strictEqual(ana.efficiency, 5);     // (50-25)/5
    assert.strictEqual(ana.best_spree, 6);
    assert.strictEqual(ana.avg_spree, 6, 'avg_spree es en realidad la mejor racha (nombre engañoso, se fija)');
    assert.strictEqual(ana.is_placement, false);
});

test('buildLeaderboard: kda con 0 muertes = kills + asistencias', () => {
    const games = repeat(5, () => [P('Ana', 0, 30, 10, 0, 3, 0), P('Bob', 1, 10, 4, 9, 1, 0)]);
    assert.strictEqual(byTag(buildLeaderboard(games), 'Ana').kda, 65); // 5 partidas x (10+3)
});

test('buildLeaderboard: slayer_score coincide con computeSlayerScore (redondeo a 1 decimal)', () => {
    const games = repeat(6, i => [P('Ana', 0, 30, 11 + i, 7, 2, 5), P('Bob', 1, 10, 4, 9, 1, 2)]);
    const board = buildLeaderboard(games);
    for (const row of board) {
        assert.strictEqual(row.slayer_score, Math.round(computeSlayerScore(row) * 10) / 10);
    }
});

test('buildLeaderboard: récord V-D-E (el empate no es ni victoria ni derrota)', () => {
    const games = [
        game([P('Ana', 0, 30, 1, 1), P('Bob', 1, 10, 1, 1)], 0),   // Ana gana
        game([P('Ana', 0, 10, 1, 1), P('Bob', 1, 30, 1, 1)], 10),  // Ana pierde
        game([P('Ana', 0, 20, 1, 1), P('Bob', 1, 20, 1, 1)], 20),  // empate
        game([P('Ana', 0, 30, 1, 1), P('Bob', 1, 10, 1, 1)], 30),  // Ana gana
    ];
    const board = buildLeaderboard(games, { minGames: 1 });
    const ana = byTag(board, 'Ana');
    const bob = byTag(board, 'Bob');
    assert.deepStrictEqual([ana.wins, ana.losses, ana.draws], [2, 1, 1]);
    assert.deepStrictEqual([bob.wins, bob.losses, bob.draws], [1, 2, 1]);
});

test('buildLeaderboard: partida con un solo equipo no da récord (0-0-0) pero sí cuenta partida', () => {
    const board = buildLeaderboard([game([P('Solo', 0, 10, 5, 5)])], { minGames: 1 });
    assert.deepStrictEqual([board[0].total_games, board[0].wins, board[0].losses, board[0].draws], [1, 0, 0, 0]);
});

test('buildLeaderboard: tiers por Slayer Score (Pro, Semi-Pro, Competitive, Amateur)', () => {
    // Un jugador por tier; cada uno juega 5 partidas con la misma línea.
    const lines = { Pro: [30, 10, 0, 10], Semi: [15, 10, 0, 8], Comp: [10, 10, 0, 8], Ama: [5, 10, 0, 3] };
    const games = repeat(5, () => Object.entries(lines).map(([tag, [k, d, a, sp]], i) => P(tag, i % 2, 10, k, d, a, sp)));
    const board = buildLeaderboard(games);
    assert.strictEqual(byTag(board, 'Pro').tier, 'Pro');
    assert.strictEqual(byTag(board, 'Pro').tier_color, '#FFD700');
    assert.strictEqual(byTag(board, 'Semi').tier, 'Semi-Pro');
    assert.strictEqual(byTag(board, 'Semi').tier_color, '#C0C0C0');
    assert.strictEqual(byTag(board, 'Comp').tier, 'Competitive');
    assert.strictEqual(byTag(board, 'Comp').tier_color, '#CD7F32');
    assert.strictEqual(byTag(board, 'Ama').tier, 'Amateur');
});

test('buildLeaderboard: tier siempre consistente con los umbrales 75/60/45', () => {
    const games = repeat(8, i => [
        P('A', 0, 30, 5 + i, 9, 1, i), P('B', 0, 30, 14 + i, 7, 2, 4 + (i % 3)),
        P('C', 1, 10, 25, 4, 5, 9), P('D', 1, 10, 3, 14, 0, 1),
    ]);
    for (const p of buildLeaderboard(games)) {
        const esperado = p.slayer_score >= 75 ? 'Pro' : p.slayer_score >= 60 ? 'Semi-Pro' : p.slayer_score >= 45 ? 'Competitive' : 'Amateur';
        assert.strictEqual(p.tier, esperado, `${p.gamertag} score=${p.slayer_score}`);
    }
});

test('buildLeaderboard: con menos de minGames (default 5) es Placement, sin importar el score', () => {
    const games = repeat(4, () => [P('Crack', 0, 30, 30, 1, 5, 10), P('Bob', 1, 10, 4, 9, 1, 2)]);
    const crack = byTag(buildLeaderboard(games), 'Crack');
    assert.strictEqual(crack.is_placement, true);
    assert.strictEqual(crack.tier, 'Placement');
    assert.strictEqual(crack.tier_color, '#7d8fa0');
    assert.ok(crack.slayer_score >= 75, 'el score se calcula igual, solo cambia el tier');
});

test('buildLeaderboard: minGames configurable; el umbral es inclusivo (>=)', () => {
    const games = repeat(3, () => [P('Ana', 0, 30, 10, 5), P('Bob', 1, 10, 4, 9)]);
    assert.strictEqual(byTag(buildLeaderboard(games, { minGames: 3 }), 'Ana').is_placement, false);
    assert.strictEqual(byTag(buildLeaderboard(games, { minGames: 4 }), 'Ana').is_placement, true);
    assert.strictEqual(byTag(buildLeaderboard(games, { minGames: 0 }), 'Ana').is_placement, false);
});

test('buildLeaderboard: orden = no-Placement por slayer desc y los Placement AL FINAL', () => {
    const games = [
        // Veteranos (6 partidas) con distinto nivel
        ...repeat(6, () => [P('Mid', 0, 30, 12, 10, 1, 5), P('Top', 0, 30, 25, 5, 3, 9), P('Low', 1, 10, 4, 12, 0, 2)]),
        // Novato brillante con 2 partidas (Placement) que NO debe quedar arriba
        game([P('Novato', 0, 30, 40, 1, 5, 10), P('Low', 1, 10, 4, 12, 0, 2)], 100),
        game([P('Novato', 0, 30, 40, 1, 5, 10), P('Low', 1, 10, 4, 12, 0, 2)], 101),
    ];
    const board = buildLeaderboard(games);
    assert.deepStrictEqual(board.map(p => p.gamertag), ['Top', 'Mid', 'Low', 'Novato']);
    assert.strictEqual(board[3].is_placement, true);
    const scores = board.filter(p => !p.is_placement).map(p => p.slayer_score);
    assert.deepStrictEqual(scores, [...scores].sort((a, b) => b - a));
});

test('buildLeaderboard: varios Placement entre sí también por slayer desc', () => {
    const games = [
        game([P('Veterano', 0, 30, 10, 5), P('PocoA', 1, 10, 2, 9), P('PocoB', 1, 10, 20, 2, 4, 8)]),
    ];
    const board = buildLeaderboard(games, { minGames: 5 });
    assert.ok(board.every(p => p.is_placement));
    assert.deepStrictEqual(board.map(p => p.slayer_score), board.map(p => p.slayer_score).sort((a, b) => b - a));
});

test('buildLeaderboard NO muta games ni sus jugadores (ni el orden)', () => {
    const games = repeat(6, i => [P('Ana', 0, 30, 10 + i, 5, 1, 4), P('Bob', 1, 10, 4, 9, 1, 2)]);
    const antes = structuredClone(games);
    const refs = [...games];
    const jugadores = games.map(g => [...g.players]);
    buildLeaderboard(games);
    buildLeaderboard(games, { minGames: 1 });
    assert.deepStrictEqual(games, antes);
    assert.ok(games.every((g, i) => g === refs[i] && g.players.every((p, j) => p === jugadores[i][j])));
});

test('buildLeaderboard: las filas son objetos nuevos (mutarlas no toca las partidas)', () => {
    const games = repeat(5, () => [P('Ana', 0, 30, 10, 5), P('Bob', 1, 10, 4, 9)]);
    const board = buildLeaderboard(games);
    board[0].total_kills = 99999;
    board[0].gamertag = 'Hackeado';
    assert.strictEqual(games[0].players[0].kills, 10);
    assert.strictEqual(games[0].players[0].gamertag, 'Ana');
    assert.strictEqual(buildLeaderboard(games)[0].total_kills, 50);
});

test('buildLeaderboard: gamertags que solo difieren en mayúsculas son jugadores distintos (se fija)', () => {
    const games = [game([P('Ana', 0, 30, 1, 1), P('ana', 1, 10, 1, 1)])];
    assert.strictEqual(buildLeaderboard(games, { minGames: 1 }).length, 2);
});

// ---------------------------------------------------------------- GET /api/stats/leaderboard

function fakeSupabase(games, calls) {
    return {
        client: { from() { return { select() { return { limit() { return Promise.resolve({ data: [], error: null }); } }; } }; } },
        async getAllValidGamesWithPlayers(format) { calls.push(format); return games; },
        async getRecentGamesWithPlayers() { return []; },
        async findGamesByIdPrefix() { return []; },
        getProcessedCount() { return 0; },
    };
}

function buildCtx(games, { minGamesCfg = '5' } = {}) {
    const calls = [];
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaderboard-'));
    const supabase = fakeSupabase(games, calls);
    const gamesCache = {
        getAllValidGamesWithPlayers: f => supabase.getAllValidGamesWithPlayers(f),
        getRecentGamesWithPlayers: async () => [],
        getGamesWithPlayersSince: async () => [],
        invalidateAll() {},
    };
    return {
        calls,
        config: { API_KEY: 'k', ADMIN_KEY: 'a', STRIPE_SECRET_KEY: null, CORS_ORIGIN: null, LEADERBOARD_MIN_GAMES: minGamesCfg, WHATSAPP_ADMIN_JIDS: '' },
        logger, supabase,
        whatsapp: {
            enabled: false, isReady: () => false, getStatus: () => ({ status: 'disconnected' }), groupIdFor: () => null,
            sendImage: async () => true, sendMessage: async () => true, getOwnIds: () => new Set(),
            resolveLidPn: async j => j.map(() => ({})), getContactInfo: async () => ({}), getQR: () => null,
            listGroups: async () => [], getGroupParticipants: async () => [], registerCommand() {}, setAlertHandler() {},
        },
        discord: {}, discord4v4: {}, renderer: {},
        alerts: { alert: async () => false },
        outputDir, gamesCache,
        locks: { withRosterLock: makeLock(), withForfeitLock: makeLock(), withAnularLock: makeLock(), withAjusteLock: makeLock(), withSaldosLock: makeLock() },
        version: 'test',
        getSchedulerJobs: () => [],
    };
}

async function withServer(ctx, fn) {
    const server = createApp(ctx).listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
        await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

const muchos = () => repeat(6, i => [
    P('Ana', 0, 30, 20, 5, 3, 8), P('Bob', 0, 30, 10, 8, 1, 4),
    P('Cris', 1, 10, 6, 12, 0, 2), P(`Extra${i % 3}`, 1, 10, 3, 14, 0, 1),
]);

test('GET /api/stats/leaderboard: devuelve el mismo resultado que buildLeaderboard (misma fuente)', async () => {
    const games = muchos();
    const ctx = buildCtx(games);
    await withServer(ctx, async base => {
        const res = await fetch(`${base}/api/stats/leaderboard`);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=30');
        const body = await res.json();
        assert.deepStrictEqual(body, JSON.parse(JSON.stringify(buildLeaderboard(games, { minGames: 5 }))));
        assert.strictEqual(body[0].gamertag, 'Ana');
        assert.strictEqual(body.at(-1).is_placement, true);
    });
});

test('GET /api/stats/leaderboard: formato por defecto 2v2, ?format=4v4 se respeta y uno inválido cae a 2v2', async () => {
    const ctx = buildCtx(muchos());
    await withServer(ctx, async base => {
        await fetch(`${base}/api/stats/leaderboard`);
        await fetch(`${base}/api/stats/leaderboard?format=4v4`);
        await fetch(`${base}/api/stats/leaderboard?format=9v9`);
        await fetch(`${base}/api/stats/leaderboard?format=%27%3B%20drop`);
        assert.deepStrictEqual(ctx.calls, ['2v2', '4v4', '2v2', '2v2']);
    });
});

test('GET /api/stats/leaderboard: ?limit acotado a [1,100], default 20, basura -> default', async () => {
    const games = repeat(6, i => Array.from({ length: 30 }, (_, k) => P(`P${k}`, k % 2, 10 + k, 5, 5)).map(x => ({ ...x, kills: x.kills + i })));
    const ctx = buildCtx(games);
    await withServer(ctx, async base => {
        const len = async q => (await (await fetch(`${base}/api/stats/leaderboard${q}`)).json()).length;
        assert.strictEqual(await len(''), 20);
        assert.strictEqual(await len('?limit=3'), 3);
        assert.strictEqual(await len('?limit=0'), 1);
        assert.strictEqual(await len('?limit=-7'), 1);
        assert.strictEqual(await len('?limit=1000'), 30);
        assert.strictEqual(await len('?limit=abc'), 20);
    });
});

test('GET /api/stats/leaderboard: minGames sale de ?minGames, o de LEADERBOARD_MIN_GAMES, o 5', async () => {
    const games = repeat(3, () => [P('Ana', 0, 30, 10, 5), P('Bob', 1, 10, 4, 9)]);
    await withServer(buildCtx(games, { minGamesCfg: '5' }), async base => {
        const body = await (await fetch(`${base}/api/stats/leaderboard`)).json();
        assert.ok(body.every(p => p.is_placement), 'con 3 partidas y mínimo 5 todos son Placement');
        const b2 = await (await fetch(`${base}/api/stats/leaderboard?minGames=3`)).json();
        assert.ok(b2.every(p => !p.is_placement), '?minGames=3 los saca de Placement');
    });
    await withServer(buildCtx(games, { minGamesCfg: '2' }), async base => {
        const body = await (await fetch(`${base}/api/stats/leaderboard`)).json();
        assert.ok(body.every(p => !p.is_placement), 'config 2 -> competitivos');
    });
    await withServer(buildCtx(games, { minGamesCfg: 'basura' }), async base => {
        const body = await (await fetch(`${base}/api/stats/leaderboard`)).json();
        assert.ok(body.every(p => p.is_placement), 'config inválida -> 5');
    });
});

test('GET /api/stats/leaderboard: sin partidas -> []', async () => {
    await withServer(buildCtx([]), async base => {
        const res = await fetch(`${base}/api/stats/leaderboard`);
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(await res.json(), []);
    });
});
