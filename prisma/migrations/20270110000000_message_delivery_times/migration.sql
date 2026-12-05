-- When WhatsApp reported each delivery step of an outbound message, shown in
-- the inbox message info card. Additive and nullable: older rows keep NULL.
ALTER TABLE messages
  ADD COLUMN sent_at TIMESTAMPTZ,
  ADD COLUMN delivered_at TIMESTAMPTZ,
  ADD COLUMN read_at TIMESTAMPTZ;
