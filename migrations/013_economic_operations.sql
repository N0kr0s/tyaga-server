BEGIN;
-- Apply with writers stopped. These are observed opening balances, not inferred history.
-- Explicit transition marker also works when there are no existing players.
CREATE TABLE economic_history_boundary (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 captured_at timestamptz NOT NULL,
 last_points_transaction_id bigint NOT NULL
);
INSERT INTO economic_history_boundary(captured_at,last_points_transaction_id)
 SELECT clock_timestamp(),COALESCE(max(id),0) FROM points_transactions;
CREATE TABLE economic_opening_balances (
 player_id bigint PRIMARY KEY REFERENCES players(id) ON DELETE RESTRICT,
 money bigint NOT NULL, points bigint NOT NULL, captured_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO economic_opening_balances(player_id,money,points)
 SELECT p.id,COALESCE(s.money,0),p.points FROM players p LEFT JOIN shop_progress s ON s.player_id=p.id;
CREATE TABLE economic_operations (
 operation_id uuid PRIMARY KEY,
 player_id bigint NOT NULL REFERENCES players(id) ON DELETE RESTRICT,
 type text NOT NULL, basis text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 money_delta bigint NOT NULL, points_delta bigint NOT NULL,
 correction_of uuid REFERENCES economic_operations(operation_id),
 UNIQUE(player_id,type,basis)
);
CREATE FUNCTION immutable_economic_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'economic_history_is_immutable'; END $$;
CREATE TRIGGER immutable_operations BEFORE UPDATE OR DELETE ON economic_operations
 FOR EACH ROW EXECUTE FUNCTION immutable_economic_history();
CREATE TRIGGER immutable_history_boundary BEFORE UPDATE OR DELETE ON economic_history_boundary
 FOR EACH ROW EXECUTE FUNCTION immutable_economic_history();
CREATE TRIGGER immutable_openings BEFORE UPDATE OR DELETE ON economic_opening_balances
 FOR EACH ROW EXECUTE FUNCTION immutable_economic_history();
ALTER TABLE points_transactions ADD COLUMN operation_id uuid UNIQUE REFERENCES economic_operations(operation_id);
ALTER TABLE global_contributions ADD COLUMN operation_id uuid REFERENCES economic_operations(operation_id);
CREATE UNIQUE INDEX contribution_operation_unique ON global_contributions(event_code,operation_id);
ALTER TABLE global_contributions DROP CONSTRAINT global_contributions_player_id_fkey;
ALTER TABLE global_contributions ADD FOREIGN KEY(player_id) REFERENCES players(id) ON DELETE RESTRICT;
CREATE TABLE profile_requests (
 player_id bigint REFERENCES players(id) ON DELETE RESTRICT,
 operation text NOT NULL, request_id uuid NOT NULL, payload jsonb NOT NULL, response jsonb NOT NULL,
 PRIMARY KEY(player_id,operation,request_id)
);
ALTER TABLE skins ADD COLUMN offer_version bigint NOT NULL DEFAULT 1;
ALTER TABLE skins ADD COLUMN bonus_points bigint NOT NULL DEFAULT 500 CHECK(bonus_points>=0);
CREATE FUNCTION bump_skin_offer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.offer_version := OLD.offer_version+1; RETURN NEW; END $$;
CREATE TRIGGER skin_offer_changed BEFORE UPDATE ON skins FOR EACH ROW EXECUTE FUNCTION bump_skin_offer();
ALTER TABLE player_profiles ADD COLUMN selection_version bigint NOT NULL DEFAULT 0;
-- Materialize only verified existing choices; invalid historical choices revert to base.
UPDATE player_profiles p SET selected_skin_id=NULL WHERE selected_skin_id IS NOT NULL AND NOT EXISTS
 (SELECT 1 FROM player_skins ps WHERE ps.player_id=p.player_id AND ps.skin_id=p.selected_skin_id);
ALTER TABLE player_profiles ADD CONSTRAINT selected_skin_owned FOREIGN KEY(player_id,selected_skin_id)
 REFERENCES player_skins(player_id,skin_id);
COMMIT;
