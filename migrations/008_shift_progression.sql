BEGIN;
CREATE TABLE IF NOT EXISTS shop_progress (
 player_id bigint PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
 money bigint NOT NULL DEFAULT 0, shop_rate numeric(7,6) NOT NULL DEFAULT .8 CHECK(shop_rate BETWEEN 0 AND 1),
 completed_shifts bigint NOT NULL DEFAULT 0, revision bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS shop_shifts (
 id uuid PRIMARY KEY, player_id bigint NOT NULL REFERENCES players(id) ON DELETE CASCADE,
 status text NOT NULL CHECK(status IN ('active','completed','abandoned')), state jsonb NOT NULL,
 started_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), result jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_shop_shift ON shop_shifts(player_id) WHERE status='active';
CREATE TABLE IF NOT EXISTS shop_actions (
 shift_id uuid NOT NULL REFERENCES shop_shifts(id) ON DELETE CASCADE, request_id uuid NOT NULL,
 seq integer NOT NULL, payload jsonb NOT NULL, response jsonb NOT NULL,
 PRIMARY KEY(shift_id,request_id), UNIQUE(shift_id,seq)
);
CREATE TABLE IF NOT EXISTS quests (
 code text PRIMARY KEY, name text NOT NULL, description text NOT NULL, reward_points integer NOT NULL CHECK(reward_points>=0), available boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS player_quests (
 player_id bigint REFERENCES players(id) ON DELETE CASCADE, quest_code text REFERENCES quests(code), completed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(player_id,quest_code)
);
CREATE TABLE IF NOT EXISTS global_quests (
 code text PRIMARY KEY, name text NOT NULL, target bigint NOT NULL CHECK(target>0), progress bigint NOT NULL DEFAULT 0,
 starts_at timestamptz NOT NULL DEFAULT now(), ends_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS global_contributions (
 event_code text REFERENCES global_quests(code), source text NOT NULL, player_id bigint REFERENCES players(id) ON DELETE CASCADE,
 amount bigint NOT NULL CHECK(amount>0), created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(event_code,source)
);
INSERT INTO quests VALUES('coconut_raf','Раф на кокосовом','Купить кофе клерку',100,false) ON CONFLICT DO NOTHING;
INSERT INTO global_quests(code,name,target,ends_at) VALUES('new_year_2027','Новый год!',1000000,'2026-12-31T21:00:00Z') ON CONFLICT DO NOTHING;
ALTER TABLE achievements ADD COLUMN IF NOT EXISTS code text;
CREATE UNIQUE INDEX IF NOT EXISTS achievement_code_unique ON achievements(code) WHERE code IS NOT NULL;
INSERT INTO achievements(name,description) VALUES('Первая смена','Доиграть первую зачётную смену') ON CONFLICT(name) DO NOTHING;
UPDATE achievements SET code='first_shift' WHERE name='Первая смена';
COMMIT;
