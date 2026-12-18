-- MANUAL WRITE STEP. Backup and stopped writers are still required.
-- Replace UUID with the SAME frozen package UUID. A retry returns the saved application receipt.
BEGIN;
SELECT alpha_points_apply('00000000-0000-4000-8000-000000000000'::uuid);
SELECT * FROM alpha_points_applications WHERE batch_id='00000000-0000-4000-8000-000000000000'::uuid;
-- In this SAME session run ops/reconcile-in-transaction.sql. It contains SELECT only.
-- Check affected players, operations, postings, campaign and unchanged rubles/openings.
-- Only then execute COMMIT; otherwise ROLLBACK;
