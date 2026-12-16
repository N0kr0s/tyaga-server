BEGIN;
ALTER TABLE shop_progress ADD COLUMN IF NOT EXISTS money_earned bigint NOT NULL DEFAULT 0 CHECK(money_earned>=0);
-- Recover known positive settled shift credits; unrecorded past office rewards cannot be reconstructed.
UPDATE shop_progress p SET money_earned=GREATEST(p.money_earned,COALESCE((SELECT SUM(GREATEST(COALESCE((s.result->>'net')::bigint,0),0)) FROM shop_shifts s WHERE s.player_id=p.player_id AND s.status='completed'),0));
ALTER TABLE achievement_conditions DROP CONSTRAINT IF EXISTS achievement_conditions_type_check;
ALTER TABLE achievement_conditions ADD CONSTRAINT achievement_conditions_type_check CHECK(type IN ('session_count','playtime_seconds','points_earned','skins_owned','money_balance','points_balance','money_earned','shop_rating'));
CREATE UNIQUE INDEX IF NOT EXISTS achievement_condition_type_unique ON achievement_conditions(achievement_id,type);
DELETE FROM skin_requirements WHERE achievement_id IN (SELECT id FROM achievements WHERE code IS NULL AND name IN ('First Blood','Veteran','Secret Hunter','Rich Veteran'));
DELETE FROM player_achievements WHERE achievement_id IN (SELECT id FROM achievements WHERE code IS NULL AND name IN ('First Blood','Veteran','Secret Hunter','Rich Veteran'));
DELETE FROM achievement_conditions WHERE achievement_id IN (SELECT id FROM achievements WHERE code IS NULL AND name IN ('First Blood','Veteran','Secret Hunter','Rich Veteran'));
DELETE FROM achievements WHERE code IS NULL AND name IN ('First Blood','Veteran','Secret Hunter','Rich Veteran');
INSERT INTO achievements(code,name,description) VALUES
('three_hundred_bucks','three hundred bucks','Накопить на балансе 24 766 ₽.'),
('happy_customers','Клиенты довольны','Достичь сохранённого рейтинга магазина 4 звезды.'),
('local_legend','Местная легенда','Достичь сохранённого рейтинга магазина 5 звёзд.')
ON CONFLICT(name) DO UPDATE SET code=excluded.code,description=excluded.description;
INSERT INTO achievement_conditions(achievement_id,type,value)
SELECT id,'money_balance',24766 FROM achievements WHERE code='three_hundred_bucks'
ON CONFLICT(achievement_id,type) DO UPDATE SET value=excluded.value;
INSERT INTO achievement_conditions(achievement_id,type,value)
SELECT id,'shop_rating',4 FROM achievements WHERE code='happy_customers'
ON CONFLICT(achievement_id,type) DO UPDATE SET value=excluded.value;
INSERT INTO achievement_conditions(achievement_id,type,value)
SELECT id,'shop_rating',5 FROM achievements WHERE code='local_legend'
ON CONFLICT(achievement_id,type) DO UPDATE SET value=excluded.value;
COMMIT;
