BEGIN;
CREATE INDEX contribution_player_event ON global_contributions(player_id,event_code);
CREATE INDEX latest_completed_shift ON shop_shifts(player_id,updated_at DESC,id DESC) WHERE status='completed';
CREATE TABLE alpha_points_batches (
 batch_id uuid PRIMARY KEY,
 event_code text NOT NULL REFERENCES global_quests(code),
 snapshot jsonb NOT NULL,
 captured_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE alpha_points_applications (
 batch_id uuid PRIMARY KEY REFERENCES alpha_points_batches(batch_id),
 response jsonb NOT NULL,
 applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_alpha_batches BEFORE UPDATE OR DELETE ON alpha_points_batches
 FOR EACH ROW EXECUTE FUNCTION immutable_economic_history();
CREATE TRIGGER immutable_alpha_applications BEFORE UPDATE OR DELETE ON alpha_points_applications
 FOR EACH ROW EXECUTE FUNCTION immutable_economic_history();

-- Monetary values and bigint identifiers stay strings even inside JSON exported by pgAdmin/Node.
CREATE FUNCTION alpha_points_exact(j jsonb,fields text[]) RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT j||COALESCE((SELECT jsonb_object_agg(k,to_jsonb(j->>k)) FROM unnest(fields) k WHERE j ? k),'{}'::jsonb)
$$;

-- Numeric arithmetic deliberately precedes bigint casts; malformed/missing receipts are not zeroes.
CREATE FUNCTION alpha_points_plan(event text) RETURNS TABLE(
 player_id bigint, money text, shift_points text, other_points text, current_points text,
 current_contribution text, minimum_points text, supplement text, expected_points text,
 expected_contribution text, eligible boolean, issues text[], diagnosis text[], evidence jsonb
) LANGUAGE sql STABLE AS $sql$
 WITH totals AS (
  SELECT p.id,p.points,COALESCE(s.money,0) money,s.completed_shifts,
   (SELECT count(*) FROM shop_shifts h WHERE h.player_id=p.id AND h.status='completed') shift_count,
   (SELECT count(*) FROM shop_shifts h WHERE h.player_id=p.id AND h.status='completed'
     AND (h.result IS NULL OR NOT COALESCE(h.result->>'points' ~ '^[0-9]+$',false)
       OR NOT COALESCE(h.result->>'net' ~ '^-?[0-9]+$',false)
       OR h.result->>'shift_id' IS DISTINCT FROM h.id::text)) bad_receipts,
   COALESCE((SELECT sum(CASE WHEN h.result->>'points' ~ '^[0-9]+$' THEN (h.result->>'points')::numeric END)
     FROM shop_shifts h WHERE h.player_id=p.id AND h.status='completed'),0) shift_points,
   COALESCE((SELECT sum(amount) FROM points_transactions WHERE player_id=p.id AND type='session_reward'),0) postings_shift,
   COALESCE((SELECT sum(amount) FROM points_transactions WHERE player_id=p.id),0) all_postings,
   COALESCE((SELECT sum(amount) FROM global_contributions WHERE player_id=p.id AND event_code=event),0) contribution,
   EXISTS(SELECT 1 FROM account_merge_audit WHERE source_player_id=p.id OR target_player_id=p.id) merged,
   EXISTS(SELECT 1 FROM game_sessions WHERE player_id=p.id AND ended_at IS NOT NULL) old_sessions,
   EXISTS(SELECT 1 FROM economic_operations WHERE player_id=p.id AND type='alpha_compensation') compensated,
   o.player_id opening_id,o.money opening_money,o.points opening_points,
   COALESCE((SELECT sum(money_delta) FROM economic_operations WHERE player_id=p.id),0) money_delta,
   COALESCE((SELECT sum(points_delta) FROM economic_operations WHERE player_id=p.id),0) points_delta
  FROM players p LEFT JOIN shop_progress s ON s.player_id=p.id LEFT JOIN economic_opening_balances o ON o.player_id=p.id
 ), examined AS (
  SELECT t.*,GREATEST(0,floor(GREATEST(money,0)::numeric/10)-shift_points) delta,
   ARRAY_REMOVE(ARRAY[
    CASE WHEN NOT EXISTS(SELECT 1 FROM global_quests WHERE code=event) THEN 'target_event_missing' END,
    CASE WHEN merged THEN 'account_merge_history' END,
    CASE WHEN old_sessions THEN 'unmapped_legacy_game_sessions' END,
    CASE WHEN compensated THEN 'already_compensated_do_not_pay_again' END,
    CASE WHEN bad_receipts>0 THEN 'incomplete_shift_receipts' END,
    CASE WHEN COALESCE(completed_shifts,0)<>shift_count THEN 'completed_shift_count_mismatch' END,
    CASE WHEN postings_shift<>shift_points THEN 'shift_postings_receipts_mismatch' END,
    CASE WHEN all_postings<>points THEN 'points_history_incomplete' END,
    CASE WHEN opening_id IS NULL AND (money<>0 OR points<>0 OR money_delta<>0 OR points_delta<>0) THEN 'missing_opening_for_nonzero_balance' END,
    CASE WHEN opening_id IS NOT NULL AND (opening_money+money_delta<>money OR opening_points+points_delta<>points) THEN 'opening_reconciliation_mismatch' END,
    CASE WHEN EXISTS(SELECT 1 FROM global_quests g WHERE g.code=event AND g.progress<>(SELECT COALESCE(sum(c.amount),0) FROM global_contributions c WHERE c.event_code=event)) THEN 'global_total_mismatch' END,
    CASE WHEN EXISTS(SELECT 1 FROM economic_operations e LEFT JOIN points_transactions pt USING(operation_id)
     WHERE e.player_id=t.id AND ((e.points_delta<>0 AND (pt.player_id IS DISTINCT FROM e.player_id OR pt.amount IS DISTINCT FROM e.points_delta))
      OR (e.points_delta=0 AND pt.operation_id IS NOT NULL))) THEN 'operation_posting_mismatch' END,
    CASE WHEN EXISTS(SELECT 1 FROM points_transactions pt CROSS JOIN economic_history_boundary b WHERE pt.player_id=t.id AND pt.operation_id IS NULL
     AND (pt.created_at>b.captured_at OR pt.id>b.last_points_transaction_id)) THEN 'new_posting_without_operation' END,
    CASE WHEN EXISTS(SELECT 1 FROM global_contributions c CROSS JOIN economic_history_boundary b WHERE c.player_id=t.id AND c.operation_id IS NULL AND c.created_at>b.captured_at) THEN 'new_contribution_without_operation' END,
    CASE WHEN EXISTS(SELECT 1 FROM global_contributions c JOIN economic_operations e USING(operation_id) WHERE c.player_id=t.id
     AND (c.player_id<>e.player_id OR c.amount<>e.points_delta)) THEN 'contribution_operation_mismatch' END,
    CASE WHEN EXISTS(SELECT 1 FROM economic_operations e JOIN global_quests g ON g.code=event
     LEFT JOIN global_contributions c ON c.event_code=g.code AND c.operation_id=e.operation_id
     WHERE e.player_id=t.id AND e.points_delta>0 AND e.created_at>=g.starts_at AND e.created_at<g.ends_at
       AND (c.operation_id IS NULL OR c.player_id<>e.player_id OR c.amount<>e.points_delta)) THEN 'missing_expected_operation_contribution' END,
    CASE WHEN EXISTS(SELECT 1 FROM shop_shifts h CROSS JOIN economic_history_boundary b JOIN global_quests g ON g.code=event
     LEFT JOIN global_contributions c ON c.event_code=g.code AND c.source='shift:'||h.id::text AND c.operation_id IS NULL
     WHERE h.player_id=t.id AND h.status='completed' AND h.updated_at<=b.captured_at
      AND h.updated_at>=g.starts_at AND h.updated_at<g.ends_at AND h.result->>'points' ~ '^[0-9]+$'
      AND (h.result->>'points')::numeric>0 AND (c.source IS NULL OR c.player_id<>h.player_id OR c.amount<>(h.result->>'points')::numeric)) THEN 'missing_expected_legacy_shift_contribution' END,
    CASE WHEN EXISTS(SELECT 1 FROM shop_shifts h CROSS JOIN economic_history_boundary b
     LEFT JOIN economic_operations e ON e.type='shift' AND e.player_id=h.player_id AND e.basis=h.id::text
     WHERE h.player_id=t.id AND h.status='completed' AND h.updated_at>b.captured_at
      AND (e.operation_id IS NULL OR e.points_delta::text IS DISTINCT FROM h.result->>'points' OR e.money_delta::text IS DISTINCT FROM h.result->>'net')) THEN 'shift_operation_receipt_mismatch' END
   ],NULL) issues
  FROM totals t
 )
 SELECT id,money::text,shift_points::text,(points-shift_points)::text,points::text,contribution::text,
  floor(GREATEST(money,0)::numeric/10)::text,delta::text,(points+delta)::text,(contribution+delta)::text,
  cardinality(issues)=0 AND points+delta<=9223372036854775807 AND contribution+delta<=9223372036854775807,
  issues || CASE WHEN points+delta>9223372036854775807 OR contribution+delta>9223372036854775807 THEN ARRAY['bigint_overflow'] ELSE ARRAY[]::text[] END,
  ARRAY_REMOVE(ARRAY[CASE WHEN shift_count=0 THEN 'no_completed_shifts' END,
    CASE WHEN contribution=0 THEN 'zero_recorded_contribution_check_period_and_sources' END,
    CASE WHEN EXISTS(SELECT 1 FROM shop_shifts h JOIN global_quests g ON g.code=event WHERE h.player_id=x.id AND h.status='completed' AND (h.updated_at<g.starts_at OR h.updated_at>=g.ends_at)) THEN 'shifts_outside_event_period' END,
    CASE WHEN EXISTS(SELECT 1 FROM shop_shifts h WHERE h.player_id=x.id AND h.status='completed' AND NOT(h.state ? 'points_rules_version')) THEN 'legacy_points_formula' END],NULL),
  jsonb_build_object('player',(SELECT alpha_points_exact(to_jsonb(p),ARRAY['id','points']) FROM players p WHERE p.id=x.id),
   'progress',(SELECT alpha_points_exact(to_jsonb(s),ARRAY['player_id','money','money_earned','completed_shifts','revision']) FROM shop_progress s WHERE s.player_id=x.id),
   'opening',(SELECT alpha_points_exact(to_jsonb(o),ARRAY['player_id','money','points']) FROM economic_opening_balances o WHERE o.player_id=x.id),
   'shifts',(SELECT COALESCE(jsonb_agg(alpha_points_exact(to_jsonb(h),ARRAY['player_id'])||jsonb_build_object('result',alpha_points_exact(h.result,ARRAY['net','points','gross','fines'])) ORDER BY h.id),'[]') FROM shop_shifts h WHERE h.player_id=x.id),
   'operations',(SELECT COALESCE(jsonb_agg(alpha_points_exact(to_jsonb(e),ARRAY['player_id','money_delta','points_delta']) ORDER BY e.operation_id),'[]') FROM economic_operations e WHERE e.player_id=x.id),
   'postings',(SELECT COALESCE(jsonb_agg(alpha_points_exact(to_jsonb(pt),ARRAY['id','player_id','amount']) ORDER BY pt.id),'[]') FROM points_transactions pt WHERE pt.player_id=x.id),
   'contributions',(SELECT COALESCE(jsonb_agg(alpha_points_exact(to_jsonb(c),ARRAY['player_id','amount']) ORDER BY c.event_code,c.source),'[]') FROM global_contributions c WHERE c.player_id=x.id),
   'merges',(SELECT COALESCE(jsonb_agg(alpha_points_exact(to_jsonb(a),ARRAY['id','source_player_id','target_player_id']) ORDER BY a.id),'[]') FROM account_merge_audit a WHERE a.source_player_id=x.id OR a.target_player_id=x.id))
 FROM examined x ORDER BY id
$sql$;

CREATE FUNCTION alpha_points_snapshot(event text) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT jsonb_build_object('event',(SELECT alpha_points_exact(to_jsonb(g),ARRAY['target','progress']) FROM global_quests g WHERE code=event),
  'players',(SELECT COALESCE(jsonb_agg(alpha_points_exact(to_jsonb(p),ARRAY['player_id']) ORDER BY player_id),'[]') FROM alpha_points_plan(event) p))
$$;
CREATE FUNCTION alpha_points_freeze(batch uuid,event text,approved_digest text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE snap jsonb; prior alpha_points_batches;
BEGIN
 SELECT * INTO prior FROM alpha_points_batches WHERE batch_id=batch;
 IF FOUND THEN
  IF prior.event_code<>event OR md5(prior.snapshot::text)<>approved_digest THEN RAISE EXCEPTION 'batch_conflict'; END IF;
  RETURN prior.snapshot;
 END IF;
 -- Same lock order as the service: players, progress, then campaigns ordered by code.
 PERFORM id FROM players ORDER BY id FOR UPDATE;
 PERFORM player_id FROM shop_progress ORDER BY player_id FOR UPDATE;
 PERFORM code FROM global_quests ORDER BY code FOR UPDATE;
 snap:=alpha_points_snapshot(event);
 IF snap->'event'='null'::jsonb OR md5(snap::text)<>approved_digest THEN RAISE EXCEPTION 'approved_snapshot_changed'; END IF;
 INSERT INTO alpha_points_batches(batch_id,event_code,snapshot) VALUES(batch,event,snap);
 RETURN snap;
END $$;

-- Equivalent achievement statistics/conditions to the application, using exact numeric comparisons.
CREATE FUNCTION alpha_points_refresh_achievements(pid bigint) RETURNS void LANGUAGE sql AS $$
 WITH stats AS (SELECT jsonb_build_object(
 'session_count',(SELECT count(*) FROM game_sessions WHERE player_id=pid AND ended_at IS NOT NULL)+COALESCE((SELECT completed_shifts FROM shop_progress WHERE player_id=pid),0),
 'playtime_seconds',(SELECT COALESCE(sum(extract(epoch FROM ended_at-started_at)),0) FROM game_sessions WHERE player_id=pid AND ended_at IS NOT NULL),
 'points_earned',(SELECT COALESCE(sum(amount) FILTER(WHERE amount>0),0) FROM points_transactions WHERE player_id=pid),
 'skins_owned',(SELECT count(*) FROM player_skins WHERE player_id=pid),
 'points_balance',(SELECT points FROM players WHERE id=pid),
 'money_balance',COALESCE((SELECT money FROM shop_progress WHERE player_id=pid),0),
 'money_earned',COALESCE((SELECT money_earned FROM shop_progress WHERE player_id=pid),0),
 'shop_rating',COALESCE((SELECT shop_rate*5 FROM shop_progress WHERE player_id=pid),0)) values)
 INSERT INTO player_achievements(player_id,achievement_id)
 SELECT pid,a.id FROM achievements a JOIN achievement_conditions c ON c.achievement_id=a.id CROSS JOIN stats
 WHERE a.is_active GROUP BY a.id HAVING bool_and(COALESCE((stats.values->>c.type)::numeric>=c.value,false))
 ON CONFLICT DO NOTHING
$$;

CREATE FUNCTION alpha_points_apply(batch uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE b alpha_points_batches; prior jsonb; entry jsonb; op uuid; pid bigint; amount bigint;
 total numeric:=0; affected integer:=0; added integer; response jsonb;
BEGIN
 SELECT * INTO b FROM alpha_points_batches WHERE batch_id=batch FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'batch_not_frozen'; END IF;
 SELECT a.response INTO prior FROM alpha_points_applications a WHERE batch_id=batch;
 IF FOUND THEN RETURN prior; END IF;
 PERFORM id FROM players ORDER BY id FOR UPDATE;
 PERFORM player_id FROM shop_progress ORDER BY player_id FOR UPDATE;
 PERFORM code FROM global_quests ORDER BY code FOR UPDATE;
 IF b.snapshot IS DISTINCT FROM alpha_points_snapshot(b.event_code) THEN RAISE EXCEPTION 'frozen_snapshot_changed'; END IF;
 IF NOT EXISTS(SELECT 1 FROM global_quests WHERE code=b.event_code AND starts_at<=clock_timestamp() AND ends_at>clock_timestamp()) THEN RAISE EXCEPTION 'target_event_inactive'; END IF;
 FOR entry IN SELECT value FROM jsonb_array_elements(b.snapshot->'players') LOOP
  IF NOT (entry->>'eligible')::boolean OR (entry->>'supplement')::numeric<=0 THEN CONTINUE; END IF;
  pid:=(entry->>'player_id')::bigint; amount:=(entry->>'supplement')::bigint;
  INSERT INTO economic_opening_balances(player_id,money,points)
   SELECT p.id,COALESCE(s.money,0),p.points FROM players p LEFT JOIN shop_progress s ON s.player_id=p.id WHERE p.id=pid ON CONFLICT DO NOTHING;
  op:=gen_random_uuid();
  INSERT INTO economic_operations(operation_id,player_id,type,basis,money_delta,points_delta)
   VALUES(op,pid,'alpha_compensation',batch::text,0,amount) ON CONFLICT(player_id,type,basis) DO NOTHING;
  GET DIAGNOSTICS added=ROW_COUNT;
  IF added<>1 THEN RAISE EXCEPTION 'compensation_basis_conflict'; END IF;
  INSERT INTO points_transactions(player_id,amount,type,operation_id) VALUES(pid,amount,'other',op);
  UPDATE players SET points=points+amount WHERE id=pid;
  INSERT INTO global_contributions(event_code,source,player_id,amount,operation_id) VALUES(b.event_code,op::text,pid,amount,op);
  GET DIAGNOSTICS added=ROW_COUNT;
  IF added<>1 THEN RAISE EXCEPTION 'compensation_contribution_conflict'; END IF;
  UPDATE global_quests SET progress=progress+amount WHERE code=b.event_code;
  PERFORM alpha_points_refresh_achievements(pid);
  affected:=affected+1;total:=total+amount;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM global_quests WHERE code=b.event_code AND starts_at<=clock_timestamp() AND ends_at>clock_timestamp()) THEN RAISE EXCEPTION 'target_event_expired_during_apply'; END IF;
 response:=jsonb_build_object('batch_id',batch,'event_code',b.event_code,'affected',affected,'total',total::text);
 INSERT INTO alpha_points_applications(batch_id,response) VALUES(batch,response);
 RETURN response;
END $$;
COMMIT;
