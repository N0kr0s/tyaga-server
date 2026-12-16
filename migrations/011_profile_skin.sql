BEGIN;
ALTER TABLE player_profiles ADD COLUMN IF NOT EXISTS selected_skin_id bigint REFERENCES skins(id);
INSERT INTO skins(name,price,is_free) VALUES ('Yanibox',0,true),('Nokros',1500,false),('GLaK',4000,false) ON CONFLICT(name) DO NOTHING;
COMMIT;
