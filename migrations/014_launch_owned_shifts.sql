BEGIN;
CREATE TABLE game_devices (
 player_id bigint NOT NULL REFERENCES players(id) ON DELETE CASCADE,
 device_hash text NOT NULL CHECK(device_hash ~ '^[0-9a-f]{64}$'),
 generation bigint NOT NULL CHECK(generation>0), launch_id uuid NOT NULL,
 PRIMARY KEY(player_id,device_hash)
);
CREATE TABLE game_launches (
 player_id bigint NOT NULL, device_hash text NOT NULL, launch_id uuid NOT NULL,
 generation bigint NOT NULL, payload jsonb NOT NULL, response jsonb NOT NULL,
 PRIMARY KEY(player_id,device_hash,launch_id),
 FOREIGN KEY(player_id,device_hash) REFERENCES game_devices(player_id,device_hash)
);
ALTER TABLE shop_shifts ADD COLUMN owner_device_hash text;
ALTER TABLE shop_shifts ADD COLUMN owner_launch_id uuid;
-- Explicit transition approved by the owner: old clients have no device proof.
-- No reward service or balance update is called.
UPDATE shop_shifts SET status='abandoned',updated_at=clock_timestamp()
 WHERE status='active';
ALTER TABLE shop_shifts ADD CONSTRAINT active_shift_has_launch_owner CHECK
 (status<>'active' OR (owner_device_hash IS NOT NULL AND owner_launch_id IS NOT NULL));
CREATE TABLE shift_start_requests (
 player_id bigint NOT NULL REFERENCES players(id), device_hash text NOT NULL,
 launch_id uuid NOT NULL, request_id uuid NOT NULL,
 shift_id uuid NOT NULL REFERENCES shop_shifts(id),
 PRIMARY KEY(player_id,device_hash,launch_id,request_id)
);
COMMIT;
