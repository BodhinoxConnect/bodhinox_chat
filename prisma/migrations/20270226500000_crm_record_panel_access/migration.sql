-- v2.1-h: CRM details beside the chat. Two access lines for the app role; no table or column changes.
--
-- display_fields    an admin chooses which CRM fields are shown. The admin_update policy of 20270225200000 still applies.
-- member_push_status  any member of the workspace (viewer included: everyone who sees the panel sees its push status) sees how an "Add to <CRM>" ended. Only contact_push rows of the own workspace: ids and codes.
--                   The log screen stays for admins, because its route checks the role.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270226500000_crm_record_panel_access.
BEGIN;
SET LOCAL lock_timeout = '5s';

GRANT UPDATE (display_fields) ON crm_connections TO bodhinox_app;

CREATE POLICY member_push_status ON crm_sync_log FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND kind = 'contact_push'); -- additive-exception: a new read policy; CREATE POLICY briefly locks crm_sync_log, bounded by lock_timeout

COMMIT;
