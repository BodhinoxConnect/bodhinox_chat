-- V1.2 website chat, wave 1: one webchat conversation per (contact, widget). A race between two first
-- messages for the same visitor ends in a unique violation and the loser re-selects the winner (w2).
--
-- This file holds a single statement on purpose: CREATE INDEX CONCURRENTLY
-- cannot run inside a transaction block. If a deploy is interrupted mid-build,
-- PostgreSQL leaves an INVALID index; drop it (DROP INDEX CONCURRENTLY
-- idx_conversations_web_contact_widget) and mark the migration rolled back
-- (prisma migrate resolve --rolled-back 20270204200200_conversations_web_index)
-- before re-running.
CREATE UNIQUE INDEX CONCURRENTLY idx_conversations_web_contact_widget
  ON conversations (account_id, contact_id, web_widget_id) WHERE channel = 'webchat';
