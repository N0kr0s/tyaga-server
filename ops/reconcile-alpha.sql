BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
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
COMMIT;
