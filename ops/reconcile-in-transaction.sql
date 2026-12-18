-- SELECT diagnostics only: intentionally no BEGIN, COMMIT or ROLLBACK. Requires migration 015.
-- Each result set is diagnostic only. No repair is performed.
WITH deltas AS (
 SELECT player_id,sum(money_delta) money,sum(points_delta) points
 FROM economic_operations GROUP BY player_id
)
SELECT CASE WHEN o.player_id IS NULL THEN 'error_missing_opening_balance' ELSE 'error_balance_mismatch' END AS issue,
 p.id player_id,COALESCE(s.money,0) actual_money,p.points actual_points,
 o.money+COALESCE(d.money,0) expected_money,o.points+COALESCE(d.points,0) expected_points
FROM players p LEFT JOIN economic_opening_balances o ON o.player_id=p.id
LEFT JOIN shop_progress s ON s.player_id=p.id LEFT JOIN deltas d ON d.player_id=p.id
WHERE (o.player_id IS NULL AND (COALESCE(s.money,0)<>0 OR p.points<>0 OR d.player_id IS NOT NULL))
 OR (o.player_id IS NOT NULL AND (COALESCE(s.money,0)<>o.money+COALESCE(d.money,0) OR p.points<>o.points+COALESCE(d.points,0)));
SELECT 'error_global_total_mismatch' AS issue,g.code,g.progress,COALESCE(sum(c.amount),0) recorded_contributions
FROM global_quests g LEFT JOIN global_contributions c ON c.event_code=g.code
GROUP BY g.code,g.progress HAVING g.progress<>COALESCE(sum(c.amount),0);
SELECT CASE WHEN pt.operation_id IS NULL THEN 'error_missing_points_posting'
 WHEN pt.player_id IS DISTINCT FROM e.player_id THEN 'error_points_owner_mismatch'
 ELSE 'error_points_amount_mismatch' END AS issue,
 e.operation_id,e.player_id operation_player,pt.player_id posting_player,e.points_delta,pt.amount
FROM economic_operations e LEFT JOIN points_transactions pt USING(operation_id)
WHERE (e.points_delta<>0 AND (pt.amount IS DISTINCT FROM e.points_delta OR pt.player_id IS DISTINCT FROM e.player_id))
 OR (e.points_delta=0 AND pt.operation_id IS NOT NULL);
SELECT CASE WHEN x.kind='points' THEN 'error_points_operation_not_found'
 ELSE 'error_contribution_operation_not_found' END AS issue,x.kind,x.reference,x.operation_id
FROM (
 SELECT 'points' kind,id::text reference,operation_id FROM points_transactions WHERE operation_id IS NOT NULL
 UNION ALL
 SELECT 'contribution',event_code||':'||source,operation_id FROM global_contributions WHERE operation_id IS NOT NULL
) x LEFT JOIN economic_operations e USING(operation_id)
WHERE e.operation_id IS NULL;
SELECT CASE WHEN c.player_id IS DISTINCT FROM e.player_id THEN 'error_contribution_owner_mismatch'
 ELSE 'error_contribution_amount_mismatch' END AS issue,
 c.event_code,c.source,c.operation_id,c.player_id contribution_player,e.player_id operation_player,c.amount,e.points_delta
FROM global_contributions c JOIN economic_operations e USING(operation_id)
WHERE c.player_id IS DISTINCT FROM e.player_id OR c.amount IS DISTINCT FROM e.points_delta;
SELECT CASE WHEN pt.id<=b.last_points_transaction_id AND pt.created_at<=b.captured_at
 THEN 'legacy_points_without_operation' ELSE 'error_new_points_without_operation' END AS issue,
 pt.id,pt.player_id,pt.amount,pt.created_at
FROM points_transactions pt CROSS JOIN economic_history_boundary b WHERE pt.operation_id IS NULL;
SELECT CASE WHEN c.created_at<=b.captured_at THEN 'legacy_contribution_without_operation'
 ELSE 'error_new_contribution_without_operation' END AS issue,
 c.event_code,c.source,c.player_id,c.amount,c.created_at
FROM global_contributions c CROSS JOIN economic_history_boundary b WHERE c.operation_id IS NULL;
-- Verify the gameplay basis for operation types with a defined permanent source.
SELECT 'error_operation_basis_missing' AS issue,e.operation_id,e.player_id,e.type,e.basis
FROM economic_operations e
WHERE btrim(e.basis)='' OR (e.type='shift' AND NOT EXISTS(SELECT 1 FROM shop_shifts s WHERE s.id::text=e.basis AND s.player_id=e.player_id AND s.status='completed'))
 OR (e.type='quest' AND NOT EXISTS(SELECT 1 FROM player_quests q WHERE q.player_id=e.player_id AND q.quest_code=e.basis))
 OR (e.type='skin' AND NOT EXISTS(SELECT 1 FROM player_skins s WHERE s.player_id=e.player_id AND s.skin_id::text=e.basis))
 OR (e.type='office' AND NOT EXISTS(SELECT 1 FROM office_state s WHERE s.player_id=e.player_id AND s.events ? e.basis));
SELECT 'error_history_boundary_missing' AS issue WHERE NOT EXISTS(SELECT 1 FROM economic_history_boundary);
-- Compensation operations must belong to an immutable approved package member.
-- This query is installed separately for pre-015 copies; see reconcile-alpha.sql.
SELECT 'error_alpha_compensation_basis' issue,e.operation_id,e.player_id,e.basis,e.points_delta
FROM economic_operations e
WHERE e.type='alpha_compensation' AND NOT EXISTS(
 SELECT 1 FROM alpha_points_batches b, LATERAL jsonb_array_elements(b.snapshot->'players') member
 WHERE b.batch_id::text=e.basis AND (member->>'player_id')::bigint=e.player_id
 AND (member->>'eligible')::boolean AND (member->>'supplement')::numeric=e.points_delta
 AND e.money_delta=0 AND e.points_delta>0
 AND EXISTS(SELECT 1 FROM alpha_points_applications a WHERE a.batch_id=b.batch_id));
SELECT 'error_alpha_target_contribution' issue,e.operation_id,e.player_id,b.event_code
FROM economic_operations e JOIN alpha_points_batches b ON b.batch_id::text=e.basis
WHERE e.type='alpha_compensation' AND (SELECT count(*) FROM global_contributions c
 WHERE c.operation_id=e.operation_id AND c.event_code=b.event_code AND c.player_id=e.player_id AND c.amount=e.points_delta)<>1;
