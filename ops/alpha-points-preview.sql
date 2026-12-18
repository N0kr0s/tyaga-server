-- READ ONLY. Run after migration 015, before enabling new rules, with writers stopped for approval.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT current_database(),version();
SELECT code,name,progress,target,starts_at,ends_at,
 CASE WHEN now()<starts_at THEN 'scheduled' WHEN now()>=ends_at THEN 'ended' ELSE 'active' END status
FROM global_quests WHERE code='new_year_2027';
SELECT player_id,money,shift_points,other_points,current_points,current_contribution,
 minimum_points,supplement,expected_points,expected_contribution,eligible,issues,diagnosis
FROM alpha_points_plan('new_year_2027');
SELECT count(*) all_players,count(*) FILTER(WHERE NOT eligible) manual_review,
 count(*) FILTER(WHERE eligible AND supplement::numeric>0) affected_players,
 COALESCE(sum(supplement::numeric) FILTER(WHERE eligible),0) total_supplement
FROM alpha_points_plan('new_year_2027');
WITH d AS (SELECT COALESCE(sum(supplement::numeric) FILTER(WHERE eligible),0) delta FROM alpha_points_plan('new_year_2027'))
SELECT g.code,g.progress,g.target,g.progress+d.delta projected_progress,
 round(100*LEAST(1,(g.progress+d.delta)/g.target),2) projected_percent,
 g.progress+d.delta>=g.target AS target_will_be_reached
FROM global_quests g CROSS JOIN d WHERE g.code='new_year_2027';
-- Keep this digest AND the full snapshot in the restricted operator record. No usernames or tokens.
SELECT md5(alpha_points_snapshot('new_year_2027')::text) approved_digest,
 alpha_points_snapshot('new_year_2027') approved_snapshot;
COMMIT;
