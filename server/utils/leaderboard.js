/**
 * Leaderboard con métricas MLG Halo 3 (Slayer Score, tier, récord V-D-E).
 *
 * Extraído tal cual de GET /api/stats/leaderboard (http/routes/stats.js)
 * para que el dashboard y las herramientas del bot de IA (server/ai/tools.js)
 * midan exactamente lo mismo. Función pura: no muta `games`.
 */

'use strict';

const { aggregatePlayers, computeRecords, computeSlayerScore } = require('./records');

function tierOf(slayerScore, isPlacement) {
    if (isPlacement) return { tier: 'Placement', tierColor: '#7d8fa0' }; // Gris
    if (slayerScore >= 75) return { tier: 'Pro', tierColor: '#FFD700' }; // Gold
    if (slayerScore >= 60) return { tier: 'Semi-Pro', tierColor: '#C0C0C0' }; // Silver
    if (slayerScore >= 45) return { tier: 'Competitive', tierColor: '#CD7F32' }; // Bronze
    return { tier: 'Amateur', tierColor: '#94a3b8' };
}

/**
 * @param {array} games - partidas válidas con jugadores anidados
 * @param {{minGames?: number}} [opts] - mínimo de partidas para competir (default 5)
 * @returns {array} jugadores con métricas, Placement al final y el resto por Slayer Score
 */
function buildLeaderboard(games, { minGames = 5 } = {}) {
    const data = aggregatePlayers(games);
    const records = computeRecords(games);

    const board = data.map(player => {
        const kda = player.total_deaths > 0
            ? ((player.total_kills + player.total_assists) / player.total_deaths)
            : (player.total_kills + player.total_assists);

        const gamesPlayed = player.total_games || 1;
        const efficiency = (player.total_kills / gamesPlayed) - (player.total_deaths / gamesPlayed);
        const bestSpree = player.best_spree || 0;

        // Slayer Score 0-100 (misma fórmula que usa el armador de equipos)
        const slayerScore = computeSlayerScore(player);

        // Tier por Slayer Score; con pocas partidas aún no compite (Placement)
        const isPlacement = (player.total_games || 0) < minGames;
        const { tier, tierColor } = tierOf(slayerScore, isPlacement);

        const record = records.get(player.gamertag) || { wins: 0, losses: 0, draws: 0 };

        return {
            ...player,
            kda: Math.round(kda * 100) / 100,
            efficiency: Math.round(efficiency * 10) / 10,
            avg_spree: bestSpree,
            slayer_score: Math.round(slayerScore * 10) / 10,
            tier,
            tier_color: tierColor,
            is_placement: isPlacement,
            wins: record.wins,
            losses: record.losses,
            draws: record.draws
        };
    });

    // Placement al final; el resto por Slayer Score
    board.sort((a, b) =>
        (a.is_placement === b.is_placement)
            ? b.slayer_score - a.slayer_score
            : (a.is_placement ? 1 : -1)
    );

    return board;
}

module.exports = { buildLeaderboard };
