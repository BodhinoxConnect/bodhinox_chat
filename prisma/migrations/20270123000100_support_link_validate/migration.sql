SET LOCAL lock_timeout = '5s';

-- Validate the two support_messages checks 20270123000000_support_link added NOT VALID (every existing
-- row satisfies them: they are looser than the check they replaced). VALIDATE takes a SHARE UPDATE
-- EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE support_messages VALIDATE CONSTRAINT support_messages_staff_name_author_check;
ALTER TABLE support_messages VALIDATE CONSTRAINT support_messages_staff_email_author_check;
