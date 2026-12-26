-- v2.3-b: the flow step "Send SMS". The list is the one of 20270412130000_flow_nodes_location_contact (the newest) plus 'send_sms', so every
-- row passes. NOT VALID here, validated in 20270413100400_sms_wave41_validate.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413100100_flow_nodes_send_sms.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE flow_nodes DROP CONSTRAINT IF EXISTS flow_nodes_node_type_check; -- additive-exception: re-added below as a superset (NOT VALID, validated in 20270413100400)
ALTER TABLE flow_nodes ADD CONSTRAINT flow_nodes_node_type_check CHECK (node_type IN (
  'start','send_buttons','send_list','send_message','send_media','collect_input','condition','set_tag','handoff','http_fetch','end',
  'set_attribute','ask_media','ask_location','ask_address',
  'send_template','api_request','connect_flow','assign_agent',
  'send_form',
  'send_product','send_product_list','send_catalog','payment_link',
  'ai_reply',
  'conversion_event',
  'book_appointment',
  'send_storefront_link',
  'ig_comment_reply','ig_private_reply','send_card','send_gallery',
  'actions','randomizer','smart_delay','google_sheets',
  'send_location','send_contact',
  'send_sms')) NOT VALID;

COMMIT;
