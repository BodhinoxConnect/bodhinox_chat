-- Contacts redesign: which optional columns each member shows in the Contacts table.
--
-- member_preferences.contacts_columns: a JSON array of column ids (strings) in table order, or
--   NULL when the member never chose (the table shows its defaults). The app validates the ids
--   against a fixed list (src/lib/contacts/column-ids.ts: known, unique, at most that many); the
--   database holds the shape and a size cap.
-- Additive: one nullable column; existing rows read as NULL (the defaults, today's behaviour).
--   The table's RLS policies (members read their workspace, each member writes only their own
--   row) and grants already cover the new column.
SET LOCAL lock_timeout = '5s';

ALTER TABLE member_preferences
  ADD COLUMN contacts_columns jsonb
    CONSTRAINT member_preferences_contacts_columns_check
    CHECK (contacts_columns IS NULL OR (jsonb_typeof(contacts_columns) = 'array'
      AND jsonb_array_length(contacts_columns) <= 32 AND pg_column_size(contacts_columns) <= 1024));
