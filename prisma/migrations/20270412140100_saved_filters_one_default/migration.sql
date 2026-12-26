-- A03 (196): at most one team default for each workspace. No row has is_default yet, so this cannot fail on existing data.
-- If it is interrupted: DROP INDEX CONCURRENTLY saved_filters_one_default; prisma migrate resolve --rolled-back 20270412140100_saved_filters_one_default; deploy again.
CREATE UNIQUE INDEX CONCURRENTLY saved_filters_one_default ON saved_filters (account_id) WHERE is_default;
