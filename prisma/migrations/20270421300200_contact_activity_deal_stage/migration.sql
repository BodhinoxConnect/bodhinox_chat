-- v3.4-d: the contact timeline takes 'deal_stage_moved' (the AI moved a deal): the list of 20261123000000_contact_owner_city plus that kind.
-- Validated in 20270421300300.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421300200_contact_activity_deal_stage.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE contact_activity DROP CONSTRAINT contact_activity_kind_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE contact_activity ADD CONSTRAINT contact_activity_kind_check
  CHECK (kind IN ('field_changed','owner_changed','custom_field_changed','consent_changed','blocked','unblocked','tag_removed','template_sent',
    'deal_stage_moved')) NOT VALID;
COMMIT;
