-- v3.4-a: a contact's scored assessments, newest first: "was the last score below the hot line", and (a handful of rows per contact)
-- "was an alert sent in the last 7 days". Superseded rows are in it on purpose: ai_assessments_contact_idx has only the current ones.
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block. If a deploy is
-- interrupted mid-build, PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY ai_assessments_hot_alert_idx)
-- and mark the migration rolled back (prisma migrate resolve --rolled-back 20270420200400_ai_assessments_hot_alert_idx) before re-running.
CREATE INDEX CONCURRENTLY ai_assessments_hot_alert_idx ON ai_assessments (account_id, contact_id, created_at DESC)
  WHERE lead_score IS NOT NULL;
