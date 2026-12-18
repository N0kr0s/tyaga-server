-- Run on a quiescent COPY of the 012 database, before migration 013.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT clock_timestamp() observed_at,current_database() database,version() postgres;
SELECT count(*) selected_skins_to_reset
FROM player_profiles p WHERE selected_skin_id IS NOT NULL AND NOT EXISTS
 (SELECT 1 FROM player_skins ps WHERE ps.player_id=p.player_id AND ps.skin_id=p.selected_skin_id);
SELECT player_id,selected_skin_id
FROM player_profiles p WHERE selected_skin_id IS NOT NULL AND NOT EXISTS
 (SELECT 1 FROM player_skins ps WHERE ps.player_id=p.player_id AND ps.skin_id=p.selected_skin_id)
ORDER BY player_id;
SELECT p.id,p.points,COALESCE(s.money,0) money FROM players p LEFT JOIN shop_progress s ON s.player_id=p.id ORDER BY p.id;
COMMIT;
