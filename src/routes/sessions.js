const crypto = require('crypto');
const pool = require('../db');

const {
    checkAndGrantAchievements
} = require('../services/achievements');

async function sessionRoutes(fastify) {
    const sessionRewardPoints = Number(
        process.env.SESSION_REWARD_POINTS || 10
    );

    // ============================================================
    // Начать игровую сессию
    // POST /me/sessions
    // ============================================================

    fastify.post(
        '/me/sessions',
        {
            preHandler: fastify.authenticate,
        },
        async (request, reply) => {
            const playerId = request.playerId;

            // Проверяем существование игрока.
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

            const sessionId = crypto.randomUUID();

            try {
                /*
                 * В PostgreSQL установлен частичный UNIQUE INDEX:
                 *
                 * idx_one_active_session_per_player
                 *
                 * Он гарантирует, что у игрока может быть только
                 * одна сессия с ended_at IS NULL.
                 */
                const result = await pool.query(
                    `
                    INSERT INTO game_sessions (
                        id,
                        player_id
                    )
                    VALUES ($1, $2)
                    RETURNING
                        id,
                        player_id,
                        started_at,
                        ended_at
                    `,
                    [sessionId, playerId]
                );

                return {
                    success: true,
                    session: result.rows[0],
                };
            } catch (error) {
                /*
                 * PostgreSQL error code 23505 =
                 * unique_violation.
                 *
                 * В данном INSERT это означает, что игрок уже
                 * имеет активную игровую сессию.
                 */
                if (error.code === '23505') {
                    const activeResult = await pool.query(
                        `
                        SELECT
                            id,
                            player_id,
                            started_at,
                            ended_at
                        FROM game_sessions
                        WHERE player_id = $1
                          AND ended_at IS NULL
                        ORDER BY started_at DESC
                        LIMIT 1
                        `,
                        [playerId]
                    );

                    return reply.code(409).send({
                        error: 'session_already_active',
                        session: activeResult.rows[0] || null,
                    });
                }

                fastify.log.error(error);

                return reply.code(500).send({
                    error: 'session_start_failed',
                });
            }
        }
    );

    // ============================================================
    // Завершить игровую сессию
    // POST /me/sessions/:sessionId/end
    // ============================================================

    fastify.post(
        '/me/sessions/:sessionId/end',
        {
            preHandler: fastify.authenticate,
        },
        async (request, reply) => {
            return reply.code(410).send({error:'use_verified_shop_shifts'});
        }
    );

    // ============================================================
    // Получить активную игровую сессию
    // GET /me/sessions/active
    // ============================================================

    fastify.get(
        '/me/sessions/active',
        {
            preHandler: fastify.authenticate,
        },
        async (request, reply) => {
            const playerId = request.playerId;

            const result = await pool.query(
                `
                SELECT
                    id,
                    player_id,
                    started_at,
                    ended_at
                FROM game_sessions
                WHERE player_id = $1
                  AND ended_at IS NULL
                ORDER BY started_at DESC
                LIMIT 1
                `,
                [playerId]
            );

            return {
                player_id: playerId,
                session: result.rows[0] || null,
            };
        }
    );
}

module.exports = sessionRoutes;
