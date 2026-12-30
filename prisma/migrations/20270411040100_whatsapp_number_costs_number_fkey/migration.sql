-- Backlog 321: figures per number belong to a number of the same workspace. A removed number keeps its row, so its figures stay.
-- Alone in its file: it briefly locks whatsapp_config. Validated in 20270411040300.
-- If this fails (lock timeout): prisma migrate resolve --rolled-back 20270411040100_whatsapp_number_costs_number_fkey, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_number_costs ADD CONSTRAINT whatsapp_number_costs_number_fkey
  FOREIGN KEY (account_id, whatsapp_config_id) REFERENCES whatsapp_config (account_id, id) ON DELETE CASCADE NOT VALID;
COMMIT;
