-- v2.1-k: the "Bodhinox chat" link field. One access line for the app role; no table or column changes.
--
-- chat_link_field  an admin picks a text field in the CRM that receives a link opening the person's chat. NULL (the default) means off.
--                  The admin_update policy of 20270225200000 still requires an admin.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270227300000_crm_chat_link_field.
BEGIN;
SET LOCAL lock_timeout = '5s';

GRANT UPDATE (chat_link_field) ON crm_connections TO bodhinox_app;

COMMIT;
