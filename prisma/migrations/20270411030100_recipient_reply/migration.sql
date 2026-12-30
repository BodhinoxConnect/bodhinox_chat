-- Backlog 71: the first reply of a campaign's recipient, so a repeated job decides the same.
--
-- broadcast_recipients.reply_message_id: messages.id of that reply. No key to messages (the busiest table), as in chat_link_attributions.
-- broadcast_recipients.reply_handled_at: when it was decided who gets the chat; NULL = the campaign may still give it.
-- Found by the contact (broadcast_recipients_contact_sent_idx), so no new index.
--
-- Additive: nullable columns (no rewrite). If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270411030100_recipient_reply.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_recipients
  ADD COLUMN reply_message_id uuid,
  ADD COLUMN reply_handled_at timestamptz;

COMMIT;
