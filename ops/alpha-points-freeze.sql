-- MANUAL WRITE STEP. Backup, stop ALL writers, review preview. Replace BOTH placeholders.
-- Use a new UUID once for this package and keep it for all subsequent retries.
BEGIN;
SELECT alpha_points_freeze('00000000-0000-4000-8000-000000000000'::uuid,'new_year_2027','REPLACE_WITH_APPROVED_DIGEST');
-- Inspect result and manually execute COMMIT; otherwise ROLLBACK;
-- Do not leave this session with an open transaction.
