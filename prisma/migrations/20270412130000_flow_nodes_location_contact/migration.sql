-- A05: two more flow step types, send_location (a map pin) and send_contact (a contact card; the app refuses it until
-- it is built). The check is a superset of the one from 20261118001100_stage5_type_checks, so every existing row
-- passes; 20270412130100 validates it. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE flow_nodes DROP CONSTRAINT IF EXISTS flow_nodes_node_type_check; -- additive-exception: re-added below as a superset (NOT VALID, validated in 20270412130100)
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
  'send_location','send_contact')) NOT VALID;
COMMIT;
