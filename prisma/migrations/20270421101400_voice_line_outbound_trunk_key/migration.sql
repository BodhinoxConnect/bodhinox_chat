-- ca3-c: one outbound trunk never serves two lines, so never two workspaces. A single statement, as CONCURRENTLY needs. If it fails:
-- DROP INDEX CONCURRENTLY IF EXISTS voice_lines_live_outbound_trunk_key; then
-- prisma migrate resolve --rolled-back 20270421101400_voice_line_outbound_trunk_key.
CREATE UNIQUE INDEX CONCURRENTLY voice_lines_live_outbound_trunk_key ON voice_lines (sip_outbound_trunk_id) WHERE deleted_at IS NULL AND sip_outbound_trunk_id IS NOT NULL;
