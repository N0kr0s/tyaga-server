const pool = require('../db');
const { hashToken } = require('../services/auth');
const {
    authenticateCode,
    createAuthorizeUrl,
    generateState,
    hashState
} = require('../services/twitch');

const OAUTH_TTL_SECONDS = 600;
const CODE_PATTERN = /^[0-9a-f]{64}$/i;

function isValidCode(value) {
    return typeof value === 'string' && CODE_PATTERN.test(value);
}

function htmlPage(title, message, success = false) {
    const color = success ? '#2f9e64' : '#b64a4a';

    return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#090c0f;color:#f5f0e9;font:700 20px Arial,sans-serif;text-align:center}
main{max-width:560px;padding:32px}h1{color:${color};font-size:32px}p{line-height:1.5}
</style>
</head>
<body><main><h1>${title}</h1><p>${message}</p></main></body>
</html>`;
}

function sendResult(reply, title, message, success = false, status = 200) {
    return reply
        .code(status)
        .type('text/html; charset=utf-8')
        .header('cache-control', 'no-store')
        .send(htmlPage(title, message, success));
}

function challengeIsValid(row) {
    return row && new Date(row.expires_at).getTime() > Date.now();
}

async function createLoginAttempt(challenge) {
    if (!isValidCode(challenge)) {
        return null;
    }

    const challengeHash = hashToken(challenge);
    const challengeResult = await pool.query(
        `
        SELECT start_code_hash, expires_at, completed_at, consumed_at
        FROM game_auth_attempts
        WHERE start_code_hash = $1
        `,
        [challengeHash]
    );

    if (
        challengeResult.rowCount === 0 ||
        !challengeIsValid(challengeResult.rows[0]) ||
        challengeResult.rows[0].completed_at !== null ||
        challengeResult.rows[0].consumed_at !== null
    ) {
        return null;
    }

    return challengeHash;
}

async function createOAuthAttempt({ mode, challengeHash, playerId }) {
    const state = generateState();

    await pool.query(
        `
        INSERT INTO twitch_oauth_attempts (
            state_hash,
            mode,
            challenge_hash,
            player_id,
            expires_at
        )
        VALUES ($1, $2, $3, $4, NOW() + ($5 * INTERVAL '1 second'))
        `,
        [
            hashState(state),
            mode,
            challengeHash,
            playerId,
            OAUTH_TTL_SECONDS
        ]
    );

    return state;
}

async function twitchAuthRoutes(fastify) {
    fastify.get('/twitch/start', async (request, reply) => {
        try {
            const challengeHash = await createLoginAttempt(
                request.query.challenge
            );

            if (!challengeHash) {
                return sendResult(
                    reply,
                    'Ссылка устарела',
                    'Запрос входа в TYAGA недействителен или истёк.',
                    false,
                    400
                );
            }

            const state = await createOAuthAttempt({
                mode: 'login',
                challengeHash,
                playerId: null
            });

            return reply.redirect(createAuthorizeUrl(state));
        } catch (error) {
            fastify.log.error({
                err: error,
                event: 'twitch_oauth_start_failed'
            });

            return sendResult(
                reply,
                'Вход временно недоступен',
                'Не удалось начать вход через Twitch.',
                false,
                503
            );
        }
    });

    fastify.post(
        '/auth/identities/twitch/start',
        { preHandler: fastify.authenticate },
        async (request, reply) => {
            try {
                const state = await createOAuthAttempt({
                    mode: 'link',
                    challengeHash: null,
                    playerId: request.playerId
                });

                return {
                    success: true,
                    authorization_url: createAuthorizeUrl(state),
                    expires_in: OAUTH_TTL_SECONDS
                };
            } catch (error) {
                fastify.log.error({
                    err: error,
                    event: 'twitch_identity_link_start_failed'
                });

                return reply.code(503).send({
                    error: 'twitch_link_unavailable'
                });
            }
        }
    );

    fastify.get('/twitch/callback', async (request, reply) => {
        const { code, state, error } = request.query;

        if (!isValidCode(state)) {
            return sendResult(
                reply,
                'Вход отменён',
                'Авторизация через Twitch не была завершена.'
            );
        }

        let attempt;
        try {
            const claimResult = await pool.query(
                `
                UPDATE twitch_oauth_attempts
                SET used_at = NOW()
                WHERE state_hash = $1
                  AND used_at IS NULL
                  AND expires_at > NOW()
                RETURNING id, mode, challenge_hash, player_id
                `,
                [hashState(state)]
            );

            if (claimResult.rowCount === 0) {
                return sendResult(
                    reply,
                    'Ссылка устарела',
                    'Ссылка авторизации недействительна или уже использована.',
                    false,
                    400
                );
            }

            attempt = claimResult.rows[0];

            if (error) {
                return sendResult(
                    reply,
                    'Вход отменён',
                    'Авторизация через Twitch не была завершена.'
                );
            }
        } catch (dbError) {
            fastify.log.error({
                err: dbError,
                event: 'twitch_oauth_state_claim_failed'
            });

            return sendResult(
                reply,
                'Вход временно недоступен',
                'Не удалось проверить ссылку авторизации.',
                false,
                503
            );
        }

        let twitchUser;
        try {
            twitchUser = await authenticateCode(code);
        } catch (oauthError) {
            fastify.log.error({
                event: 'twitch_oauth_provider_failed'
            });

            return sendResult(
                reply,
                'Вход не выполнен',
                'Twitch не подтвердил авторизацию. Попробуйте ещё раз.',
                false,
                502
            );
        }

        if (attempt.mode === 'link') {
            return completeLink(reply, attempt, twitchUser, fastify);
        }

        return completeLogin(reply, attempt, twitchUser, fastify);
    });
}

async function completeLogin(reply, attempt, twitchUser, fastify) {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const challengeResult = await client.query(
            `
            SELECT id, expires_at, completed_at, consumed_at
            FROM game_auth_attempts
            WHERE start_code_hash = $1
            FOR UPDATE
            `,
            [attempt.challenge_hash]
        );

        if (
            challengeResult.rowCount === 0 ||
            !challengeIsValid(challengeResult.rows[0]) ||
            challengeResult.rows[0].completed_at !== null ||
            challengeResult.rows[0].consumed_at !== null
        ) {
            await client.query('ROLLBACK');
            return sendResult(
                reply,
                'Ссылка устарела',
                'Запрос входа в TYAGA уже завершён или истёк.',
                false,
                400
            );
        }

        const identityResult = await client.query(
            `
            SELECT player_id
            FROM player_identities
            WHERE provider = 'twitch' AND provider_id = $1
            FOR UPDATE
            `,
            [twitchUser.id]
        );

        let playerId;
        if (identityResult.rowCount > 0) {
            playerId = Number(identityResult.rows[0].player_id);
        } else {
            const playerResult = await client.query(
                'INSERT INTO players DEFAULT VALUES RETURNING id'
            );
            playerId = Number(playerResult.rows[0].id);

            await client.query(
                `
                INSERT INTO player_identities (player_id, provider, provider_id)
                VALUES ($1, 'twitch', $2)
                `,
                [playerId, twitchUser.id]
            );
        }

        await client.query(
            `
            INSERT INTO player_profiles (player_id, nickname, avatar_url)
            VALUES ($1, $2, $3)
            ON CONFLICT (player_id) DO UPDATE SET
                nickname = COALESCE(player_profiles.nickname, EXCLUDED.nickname),
                avatar_url = COALESCE(player_profiles.avatar_url, EXCLUDED.avatar_url)
            `,
            [playerId, twitchUser.displayName, twitchUser.profileImageUrl]
        );

        await client.query(
            `
            UPDATE game_auth_attempts
            SET player_id = $1, completed_at = NOW()
            WHERE start_code_hash = $2
              AND completed_at IS NULL
              AND consumed_at IS NULL
            `,
            [playerId, attempt.challenge_hash]
        );

        await client.query('COMMIT');

        return sendResult(
            reply,
            'Вход выполнен',
            'Можно вернуться в TYAGA. Игра продолжит вход автоматически.',
            true
        );
    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch (rollbackError) {
            fastify.log.error({
                err: rollbackError,
                event: 'twitch_login_rollback_failed'
            });
        }

        fastify.log.error({
            err: error,
            event: 'twitch_login_completion_failed'
        });

        return sendResult(
            reply,
            'Вход не выполнен',
            'Не удалось завершить вход в TYAGA.',
            false,
            500
        );
    } finally {
        client.release();
    }
}

async function completeLink(reply, attempt, twitchUser, fastify) {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const playerResult = await client.query(
            'SELECT id FROM players WHERE id = $1 FOR UPDATE',
            [attempt.player_id]
        );

        if (playerResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return sendResult(
                reply,
                'Привязка не выполнена',
                'Игровой аккаунт больше не существует.',
                false,
                404
            );
        }

        const identityResult = await client.query(
            `
            SELECT player_id
            FROM player_identities
            WHERE provider = 'twitch' AND provider_id = $1
            FOR UPDATE
            `,
            [twitchUser.id]
        );

        if (identityResult.rowCount > 0) {
            const ownerId = Number(identityResult.rows[0].player_id);

            if (ownerId !== Number(attempt.player_id)) {
                await client.query('ROLLBACK');
                return sendResult(
                    reply,
                    'Привязка не выполнена',
                    'Этот Twitch-аккаунт уже привязан к другому игровому аккаунту.',
                    false,
                    409
                );
            }
        } else {
            await client.query(
                `
                INSERT INTO player_identities (player_id, provider, provider_id)
                VALUES ($1, 'twitch', $2)
                `,
                [attempt.player_id, twitchUser.id]
            );
        }

        await client.query('COMMIT');

        return sendResult(
            reply,
            'Twitch привязан',
            'Twitch-аккаунт привязан к вашему игровому аккаунту.',
            true
        );
    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch (rollbackError) {
            fastify.log.error({
                err: rollbackError,
                event: 'twitch_link_rollback_failed'
            });
        }

        fastify.log.error({
            err: error,
            event: 'twitch_link_completion_failed'
        });

        return sendResult(
            reply,
            'Привязка не выполнена',
            'Не удалось привязать Twitch-аккаунт.',
            false,
            500
        );
    } finally {
        client.release();
    }
}

module.exports = twitchAuthRoutes;
