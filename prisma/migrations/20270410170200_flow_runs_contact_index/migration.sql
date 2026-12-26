-- Backlog 341: a contact's runs, to find the discount code a flow step already gave them (src/lib/flows/nodes/actions.ts).
--
-- Built CONCURRENTLY (flow_runs is written on every matching inbound message); a single statement on purpose. If a deploy
-- is interrupted mid-build, drop the INVALID index (DROP INDEX CONCURRENTLY flow_runs_contact_idx) and mark the migration
-- rolled back (prisma migrate resolve --rolled-back 20270410170200_flow_runs_contact_index) before re-running.
CREATE INDEX CONCURRENTLY flow_runs_contact_idx ON flow_runs (account_id, contact_id);
