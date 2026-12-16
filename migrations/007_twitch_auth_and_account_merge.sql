BEGIN;

CREATE TABLE twitch_oauth_attempts (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    state_hash TEXT NOT NULL UNIQUE,
    mode TEXT NOT NULL CHECK (mode IN ('login', 'link')),

    challenge_hash TEXT
        REFERENCES game_auth_attempts(start_code_hash)
        ON DELETE CASCADE,
    player_id BIGINT
        REFERENCES players(id)
        ON DELETE CASCADE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,

    CHECK (
        (mode = 'login' AND challenge_hash IS NOT NULL AND player_id IS NULL)
        OR
        (mode = 'link' AND challenge_hash IS NULL AND player_id IS NOT NULL)
    )
);

CREATE INDEX idx_twitch_oauth_attempts_expires_at
    ON twitch_oauth_attempts(expires_at);

CREATE INDEX idx_twitch_oauth_attempts_challenge_hash
    ON twitch_oauth_attempts(challenge_hash);

CREATE TABLE account_merge_attempts (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

    merge_code_hash TEXT NOT NULL UNIQUE,
    target_player_id BIGINT NOT NULL
        REFERENCES players(id)
        ON DELETE CASCADE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ
);

CREATE INDEX idx_account_merge_attempts_expires_at
    ON account_merge_attempts(expires_at);

CREATE INDEX idx_account_merge_attempts_target_player_id
    ON account_merge_attempts(target_player_id);

CREATE TABLE account_merge_audit (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_player_id BIGINT NOT NULL,
    target_player_id BIGINT NOT NULL,
    merged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (source_player_id <> target_player_id)
);

CREATE INDEX idx_account_merge_audit_source_player_id
    ON account_merge_audit(source_player_id);

CREATE INDEX idx_account_merge_audit_target_player_id
    ON account_merge_audit(target_player_id);

COMMIT;
