const crypto = require('crypto');
const pool = require('../db');
const { hashToken } = require('../services/auth');
const {checkAndGrantAchievements}=require('../services/achievements');

const MERGE_TTL_SECONDS = 600;

function generateMergeCode() {
    return crypto.randomBytes(32).toString('hex');
}

async function accountMergeRoutes(fastify) {
    fastify.addHook('preHandler',async (request,reply)=>{if(request.url.startsWith('/auth/accounts/merge/'))return reply.code(409).send({error:'merge_disabled_economic_history'});});
    fastify.post(
        '/auth/accounts/merge/start',
        { preHandler: fastify.authenticate },
        async (request, reply) => {
            const code = generateMergeCode();

            try {
                await pool.query(
                    `
                    INSERT INTO account_merge_attempts (
                        merge_code_hash,
                        target_player_id,
                        expires_at
                    )
                    VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 second'))
                    `,
                    [
                        hashToken(code),
                        request.playerId,
                        MERGE_TTL_SECONDS
                    ]
                );
            } catch (error) {
                fastify.log.error({
                    err: error,
                    event: 'account_merge_start_failed'
                });

                return reply.code(503).send({
                    error: 'account_merge_unavailable'
                });
            }

            return {
                success: true,
                merge_code: code,
                expires_in: MERGE_TTL_SECONDS
            };
        }
    );

    fastify.post(
        '/auth/accounts/merge/confirm',
        { preHandler: fastify.authenticate },
        async (request, reply) => {
            const mergeCode = request.body && request.body.merge_code;

            if (
                typeof mergeCode !== 'string' ||
                !/^[0-9a-f]{64}$/i.test(mergeCode)
            ) {
                return reply.code(400).send({
                    error: 'invalid_merge_code'
                });
            }

            const client = await pool.connect();

            try {
                await client.query('BEGIN');

                const mergeResult = await client.query(
                    `
                    SELECT id, target_player_id, expires_at, used_at
                    FROM account_merge_attempts
                    WHERE merge_code_hash = $1
                    FOR UPDATE
                    `,
                    [hashToken(mergeCode)]
                );

                if (mergeResult.rowCount === 0) {
                    await client.query('ROLLBACK');
                    return reply.code(400).send({
                        error: 'invalid_merge_code'
                    });
                }

                const merge = mergeResult.rows[0];
                const targetPlayerId = Number(merge.target_player_id);
                const sourcePlayerId = Number(request.playerId);

                if (merge.used_at !== null) {
                    await client.query('ROLLBACK');
                    return reply.code(409).send({
                        error: 'merge_already_used'
                    });
                }

                if (
                    new Date(merge.expires_at).getTime() <= Date.now()
                ) {
                    await client.query('ROLLBACK');
                    return reply.code(410).send({
                        error: 'merge_expired'
                    });
                }

                if (sourcePlayerId === targetPlayerId) {
                    await client.query('ROLLBACK');
                    return reply.code(400).send({
                        error: 'cannot_merge_account_into_itself'
                    });
                }

                const firstId = Math.min(sourcePlayerId, targetPlayerId);
                const secondId = Math.max(sourcePlayerId, targetPlayerId);
                const playersResult = await client.query(
                    `
                    SELECT id, points
                    FROM players
                    WHERE id IN ($1, $2)
                    ORDER BY id
                    FOR UPDATE
                    `,
                    [firstId, secondId]
                );

                if (playersResult.rowCount !== 2) {
                    await client.query('ROLLBACK');
                    return reply.code(404).send({
                        error: 'player_not_found'
                    });
                }

                const playerById = new Map(
                    playersResult.rows.map((row) => [Number(row.id), row])
                );
                const target = playerById.get(targetPlayerId);
                const source = playerById.get(sourcePlayerId);

                const identitiesResult = await client.query(
                    `
                    SELECT player_id, provider, COUNT(*)::int AS count
                    FROM player_identities
                    WHERE player_id IN ($1, $2)
                    GROUP BY player_id, provider
                    `,
                    [targetPlayerId, sourcePlayerId]
                );

                const identitiesByProvider = new Map();

                for (const row of identitiesResult.rows) {
                    const provider = row.provider;
                    const playerId = Number(row.player_id);
                    const providerState = identitiesByProvider.get(provider) || {
                        targetCount: 0,
                        sourceCount: 0
                    };

                    if (playerId === targetPlayerId) {
                        providerState.targetCount = Number(row.count);
                    } else {
                        providerState.sourceCount = Number(row.count);
                    }

                    identitiesByProvider.set(provider, providerState);
                }

                const hasIdentityConflict = [...identitiesByProvider.values()]
                    .some((state) => (
                        state.targetCount > 0 && state.sourceCount > 0
                    ));
                const hasMultipleProviderIdentity = [...identitiesByProvider.values()]
                    .some((state) => (
                        state.targetCount > 1 || state.sourceCount > 1
                    ));

                if (hasMultipleProviderIdentity) {
                    await client.query('ROLLBACK');
                    return reply.code(409).send({
                        error: 'multiple_identities_provider_not_supported'
                    });
                }

                if (hasIdentityConflict) {
                    await client.query('ROLLBACK');
                    return reply.code(409).send({
                        error: 'identity_provider_conflict'
                    });
                }

                const shopConflict = await client.query("SELECT id FROM shop_shifts WHERE player_id IN ($1,$2) AND status='active'",[targetPlayerId,sourcePlayerId]);
                if (shopConflict.rowCount) { await client.query('ROLLBACK'); return reply.code(409).send({error:'active_shift_conflict'}); }
                const activeSessionsResult = await client.query(
                    `
                    SELECT player_id, COUNT(*)::int AS count
                    FROM game_sessions
                    WHERE player_id IN ($1, $2) AND ended_at IS NULL
                    GROUP BY player_id
                    `,
                    [targetPlayerId, sourcePlayerId]
                );

                const activeSessions = new Map(
                    activeSessionsResult.rows.map((row) => [
                        Number(row.player_id),
                        Number(row.count)
                    ])
                );

                if (
                    (activeSessions.get(targetPlayerId) || 0) > 0 &&
                    (activeSessions.get(sourcePlayerId) || 0) > 0
                ) {
                    await client.query('ROLLBACK');
                    return reply.code(409).send({
                        error: 'active_session_conflict'
                    });
                }

                await client.query(
                    `
                    DELETE FROM player_skins source_skins
                    USING player_skins target_skins
                    WHERE source_skins.player_id = $1
                      AND target_skins.player_id = $2
                      AND source_skins.skin_id = target_skins.skin_id
                    `,
                    [sourcePlayerId, targetPlayerId]
                );

                await client.query(
                    `
                    DELETE FROM player_achievements source_achievements
                    USING player_achievements target_achievements
                    WHERE source_achievements.player_id = $1
                      AND target_achievements.player_id = $2
                      AND source_achievements.achievement_id = target_achievements.achievement_id
                    `,
                    [sourcePlayerId, targetPlayerId]
                );

                await client.query(
                    `
                    UPDATE player_skins
                    SET player_id = $1
                    WHERE player_id = $2
                    `,
                    [targetPlayerId, sourcePlayerId]
                );

                await client.query(
                    `
                    UPDATE player_achievements
                    SET player_id = $1
                    WHERE player_id = $2
                    `,
                    [targetPlayerId, sourcePlayerId]
                );

                await client.query(
                    `
                    UPDATE points_transactions
                    SET player_id = $1
                    WHERE player_id = $2
                    `,
                    [targetPlayerId, sourcePlayerId]
                );

                await client.query(
                    `
                    UPDATE game_sessions
                    SET player_id = $1
                    WHERE player_id = $2
                    `,
                    [targetPlayerId, sourcePlayerId]
                );

                await client.query(
                    `
                    UPDATE game_auth_attempts
                    SET player_id = $1
                    WHERE player_id = $2
                    `,
                    [targetPlayerId, sourcePlayerId]
                );

                await client.query(
                    `
                    UPDATE player_identities
                    SET player_id = $1
                    WHERE player_id = $2
                    `,
                    [targetPlayerId, sourcePlayerId]
                );

                const targetProfileResult = await client.query(
                    'SELECT player_id FROM player_profiles WHERE player_id = $1 FOR UPDATE',
                    [targetPlayerId]
                );

                if (targetProfileResult.rowCount === 0) {
                    await client.query(
                        `
                        INSERT INTO player_profiles (player_id, nickname, avatar_url)
                        SELECT $1, nickname, avatar_url
                        FROM player_profiles
                        WHERE player_id = $2
                        `,
                        [targetPlayerId, sourcePlayerId]
                    );
                }

                await client.query(`INSERT INTO shop_progress(player_id,money,shop_rate,completed_shifts,revision,money_earned)
                    SELECT $1,money,shop_rate,completed_shifts,revision,money_earned FROM shop_progress WHERE player_id=$2
                    ON CONFLICT(player_id) DO UPDATE SET money=shop_progress.money+excluded.money,
                    shop_rate=(shop_progress.shop_rate*GREATEST(shop_progress.completed_shifts,1)+excluded.shop_rate*GREATEST(excluded.completed_shifts,1))/(GREATEST(shop_progress.completed_shifts,1)+GREATEST(excluded.completed_shifts,1)),
                    completed_shifts=shop_progress.completed_shifts+excluded.completed_shifts,revision=shop_progress.revision+1,money_earned=shop_progress.money_earned+excluded.money_earned`,[targetPlayerId,sourcePlayerId]);
                await client.query(`INSERT INTO office_state(player_id,accepted,events)
                    SELECT $1,accepted,events FROM office_state WHERE player_id=$2
                    ON CONFLICT(player_id) DO UPDATE SET
                    accepted=COALESCE((SELECT jsonb_agg(DISTINCT value) FROM jsonb_array_elements(office_state.accepted || excluded.accepted)),'[]'::jsonb),
                    events=COALESCE((SELECT jsonb_agg(DISTINCT value) FROM jsonb_array_elements(office_state.events || excluded.events)),'[]'::jsonb)`,[targetPlayerId,sourcePlayerId]);
                await client.query('DELETE FROM office_dialogues WHERE player_id IN ($1,$2)',[targetPlayerId,sourcePlayerId]);
                await client.query('INSERT INTO player_quests(player_id,quest_code,completed_at) SELECT $1,quest_code,completed_at FROM player_quests WHERE player_id=$2 ON CONFLICT DO NOTHING',[targetPlayerId,sourcePlayerId]);
                await client.query('UPDATE shop_shifts SET player_id=$1 WHERE player_id=$2',[targetPlayerId,sourcePlayerId]);
                await client.query('UPDATE global_contributions SET player_id=$1 WHERE player_id=$2',[targetPlayerId,sourcePlayerId]);
                await client.query(
                    'DELETE FROM auth_sessions WHERE player_id = $1',
                    [sourcePlayerId]
                );

                await client.query(
                    `
                    UPDATE players
                    SET points = $1
                    WHERE id = $2
                    `,
                    [Number(target.points) + Number(source.points), targetPlayerId]
                );

                await client.query(
                    'DELETE FROM players WHERE id = $1',
                    [sourcePlayerId]
                );

                await client.query(
                    `
                    UPDATE account_merge_attempts
                    SET used_at = NOW()
                    WHERE id = $1
                    `,
                    [merge.id]
                );

                await client.query(
                    `
                    INSERT INTO account_merge_audit (source_player_id, target_player_id)
                    VALUES ($1, $2)
                    `,
                    [sourcePlayerId, targetPlayerId]
                );

                await checkAndGrantAchievements(client,targetPlayerId);
                await client.query('COMMIT');

                return {
                    success: true,
                    player_id: targetPlayerId
                };
            } catch (error) {
                try {
                    await client.query('ROLLBACK');
                } catch (rollbackError) {
                    fastify.log.error({
                        err: rollbackError,
                        event: 'account_merge_rollback_failed'
                    });
                }

                fastify.log.error({
                    err: error,
                    event: 'account_merge_failed'
                });

                return reply.code(500).send({
                    error: 'account_merge_failed'
                });
            } finally {
                client.release();
            }
        }
    );
}

module.exports = accountMergeRoutes;
