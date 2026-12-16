const pool = require('../db');

async function skinsRoutes(fastify) {
    // Получить список всех активных скинов
    fastify.get('/skins', async (request, reply) => {
        const result = await pool.query(
            `
            SELECT
                id,
                name,
                price,
                is_free,
                requires_identity,
                requires_achievement,
                is_secret
            FROM skins
            WHERE is_active = TRUE
            ORDER BY id
            `
        );

        return result.rows;
    });

    // Получить информацию о конкретном скине
    fastify.get('/skins/:id', async (request, reply) => {
        const skinId = Number(request.params.id);

        if (!Number.isInteger(skinId) || skinId <= 0) {
            return reply.code(400).send({
                error: 'invalid_skin_id',
            });
        }

        const result = await pool.query(
            `
            SELECT
                id,
                name,
                price,
                is_free,
                requires_identity,
                requires_achievement,
                is_secret
            FROM skins
            WHERE id = $1
              AND is_active = TRUE
            `,
            [skinId]
        );

        if (result.rowCount === 0) {
            return reply.code(404).send({
                error: 'skin_not_found',
            });
        }

        return result.rows[0];
    });

    // Получить требования конкретного скина
    fastify.get('/skins/:id/requirements', async (request, reply) => {
        const skinId = Number(request.params.id);

        if (!Number.isInteger(skinId) || skinId <= 0) {
            return reply.code(400).send({
                error: 'invalid_skin_id',
            });
        }

        // Проверяем, существует ли скин
        const skinResult = await pool.query(
            `
            SELECT
                id,
                name
            FROM skins
            WHERE id = $1
              AND is_active = TRUE
            `,
            [skinId]
        );

        if (skinResult.rowCount === 0) {
            return reply.code(404).send({
                error: 'skin_not_found',
            });
        }

        // Получаем все требования-ачивки
        const requirementsResult = await pool.query(
            `
            SELECT
                a.id,
                a.name,
                a.description
            FROM skin_requirements sr
            JOIN achievements a
                ON a.id = sr.achievement_id
            WHERE sr.skin_id = $1
              AND a.is_active = TRUE
            ORDER BY a.id
            `,
            [skinId]
        );

        return {
            skin_id: skinId,
            skin_name: skinResult.rows[0].name,
            requirements: requirementsResult.rows,
        };
    });

    // Получить конкретный скин игрока
    fastify.get(
        '/players/:playerId/skins/:skinId',
        async (request, reply) => {
            const playerId = Number(request.params.playerId);
            const skinId = Number(request.params.skinId);

            if (!Number.isInteger(playerId) || playerId <= 0) {
                return reply.code(400).send({
                    error: 'invalid_player_id',
                });
            }

            if (!Number.isInteger(skinId) || skinId <= 0) {
                return reply.code(400).send({
                    error: 'invalid_skin_id',
                });
            }

            // Проверяем игрока
            const playerResult = await pool.query(
                `
                SELECT id
                FROM players
                WHERE id = $1
                `,
                [playerId]
            );

            if (playerResult.rowCount === 0) {
                return reply.code(404).send({
                    error: 'player_not_found',
                });
            }

            // Получаем скин и проверяем владение
            const skinResult = await pool.query(
                `
                SELECT
                    s.id,
                    s.name,
                    s.price,
                    s.is_free,
                    s.requires_identity,
                    s.requires_achievement,
                    s.is_secret,
                    ps.source,
                    ps.obtained_at
                FROM player_skins ps
                JOIN skins s
                    ON s.id = ps.skin_id
                WHERE ps.player_id = $1
                  AND ps.skin_id = $2
                  AND s.is_active = TRUE
                `,
                [playerId, skinId]
            );

            if (skinResult.rowCount === 0) {
                return reply.code(404).send({
                    error: 'skin_not_owned',
                });
            }

            const skin = skinResult.rows[0];

            // Получаем требования скина
            const requirementsResult = await pool.query(
                `
                SELECT
                    a.id,
                    a.name,
                    a.description
                FROM skin_requirements sr
                JOIN achievements a
                    ON a.id = sr.achievement_id
                WHERE sr.skin_id = $1
                  AND a.is_active = TRUE
                ORDER BY a.id
                `,
                [skinId]
            );

            // Получаем ачивки игрока, которые относятся к требованиям
            const playerAchievementsResult = await pool.query(
                `
                SELECT
                    pa.achievement_id,
                    pa.obtained_at
                FROM player_achievements pa
                JOIN skin_requirements sr
                    ON sr.achievement_id = pa.achievement_id
                WHERE pa.player_id = $1
                  AND sr.skin_id = $2
                `,
                [playerId, skinId]
            );

            const ownedAchievements = new Map(
                playerAchievementsResult.rows.map((row) => [
                    String(row.achievement_id),
                    row.obtained_at,
                ])
            );

            const requirements = requirementsResult.rows.map(
                (achievement) => ({
                    id: achievement.id,
                    name: achievement.name,
                    description: achievement.description,
                    obtained: ownedAchievements.has(
                        String(achievement.id)
                    ),
                    obtained_at:
                        ownedAchievements.get(String(achievement.id)) ||
                        null,
                })
            );

            return {
                player_id: playerId,
                skin: {
                    id: skin.id,
                    name: skin.name,
                    price: skin.price,
                    is_free: skin.is_free,
                    requires_identity: skin.requires_identity,
                    requires_achievement: skin.requires_achievement,
                    is_secret: skin.is_secret,
                    source: skin.source,
                    obtained_at: skin.obtained_at,
                },
                requirements,
            };
        }
    );

    // Purchases are handled by the authenticated profile routes (money + reward).
}

module.exports = skinsRoutes;
