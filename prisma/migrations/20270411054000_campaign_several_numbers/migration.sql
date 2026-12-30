-- Backlog 74: one campaign from several WhatsApp numbers (behind CAMPAIGN_MULTI_NUMBER_ENABLED).
--
-- broadcasts.number_mode: 'split' (evenly over the chosen numbers), 'own' (each person's own number) or 'moved' (one number, whose
-- remaining people a member moved to another). NULL = one number, as before. Whenever it is set, each waiting person has a number
-- (broadcast_recipients.whatsapp_config_id, 20270411054100). broadcasts.whatsapp_config_id stays the main number.
--
-- Additive: a nullable column (no rewrite). The check is validated in 20270411054200. If it aborts on lock_timeout:
-- prisma migrate resolve --rolled-back 20270411054000_campaign_several_numbers.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts ADD COLUMN number_mode text;
ALTER TABLE broadcasts ADD CONSTRAINT broadcasts_number_mode_check
  CHECK (number_mode IS NULL OR number_mode IN ('split', 'own', 'moved')) NOT VALID;

COMMIT;
