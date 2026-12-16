BEGIN;
CREATE TABLE office_state (
 player_id bigint PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
 accepted jsonb NOT NULL DEFAULT '[]', events jsonb NOT NULL DEFAULT '[]'
);
CREATE TABLE office_requests (
 player_id bigint REFERENCES players(id) ON DELETE CASCADE,
 request_id uuid NOT NULL, payload jsonb NOT NULL, response jsonb NOT NULL,
 PRIMARY KEY(player_id,request_id)
);
CREATE TABLE office_dialogues (
 id uuid PRIMARY KEY, player_id bigint REFERENCES players(id) ON DELETE CASCADE,
 event_id text NOT NULL, version text NOT NULL, completed boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now()
);
UPDATE quests SET available=true WHERE code='coconut_raf';
COMMIT;
