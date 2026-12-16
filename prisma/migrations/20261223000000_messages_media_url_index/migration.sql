-- Per-channel team access: GET /api/media/object lets an agent or viewer read chat
-- media only with a conversation they can see, so it looks up the messages that carry
-- an object by its proxy URL (/api/media/object?bucket=..&key=.., src/lib/storage/server.ts
-- readableMediaObject). Without this index that lookup reads every message of the
-- workspace on each media request.
--
-- md5 of the URL, not the URL itself: an object key may be long once URL-encoded, and a
-- btree entry over ~2.7 kB would refuse the message insert. Partial: only messages that
-- carry stored media, a small share of all messages.
--
-- Built CONCURRENTLY: messages is the busiest table, and a plain CREATE INDEX would block
-- inbound and outbound message writes for the whole build. A single statement on purpose
-- (CREATE INDEX CONCURRENTLY cannot run in a transaction block). If a deploy is interrupted
-- mid-build, PostgreSQL leaves an INVALID index: drop it (DROP INDEX CONCURRENTLY
-- messages_media_url_idx) and mark the migration rolled back (prisma migrate resolve
-- --rolled-back 20261223000000_messages_media_url_index) before re-running.
CREATE INDEX CONCURRENTLY messages_media_url_idx ON messages (account_id, md5(media_url))
  WHERE media_url LIKE '/api/media/object?%';
