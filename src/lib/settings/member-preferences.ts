/**
 * A member's own settings for this workspace (member_preferences): their
 * interface language and region format, their notification quiet hours, whether their push alerts show names and messages,
 * their Contacts table columns and their inbox quick-chat strip mode. Reads and writes run
 * as the signed-in member through the app role; RLS limits writes to their own
 * row. A member with no row uses the defaults.
 */
import { storedContactColumns, type ContactColumn } from '@/lib/contacts/column-ids';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { effectiveRegion, type RegionFormat } from '@/lib/format/region';
import { isAppLocale, type AppLocale } from '@/lib/i18n/locales';
import { fallbackCustomerName, parseCustomerName } from '@/lib/inbox/customer-name';
import { isListSort, type ListSort } from '@/lib/inbox/inbox-filters';
import { parseInboxLayout, type InboxLayout } from '@/lib/inbox/inbox-layout';
import { storedStripMode, type StripMode } from '@/lib/inbox/window-strip';
import { DEFAULT_QUIET_HOURS, type QuietHours } from '@/lib/notifications/quiet-hours';

export interface MemberPreferences {
  language: AppLocale | null;
  /** The member's own region format (v1.1-q); null follows the workspace's. Always null while REGION_FORMAT_ENABLED is off. */
  region_format: RegionFormat | null;
  quiet_hours: QuietHours;
  /** Show the contact's name and message in push alerts (v1.1-k); only used while PUSH_PREVIEW_ENABLED is on. */
  push_preview: boolean;
}

type Row = {
  language: string | null;
  region_format: string | null;
  quiet_enabled: boolean;
  quiet_start: number;
  quiet_end: number;
  quiet_time_zone: string;
  quiet_allow_mentions: boolean;
  push_preview: boolean;
};

export function rowToPreferences(row: Row | undefined): MemberPreferences {
  if (!row) return { language: null, region_format: null, quiet_hours: { ...DEFAULT_QUIET_HOURS }, push_preview: false };
  return {
    language: isAppLocale(row.language) ? row.language : null,
    region_format: effectiveRegion(row.region_format, null),
    quiet_hours: {
      enabled: row.quiet_enabled,
      start: Number(row.quiet_start),
      end: Number(row.quiet_end),
      time_zone: row.quiet_time_zone,
      allow_mentions: row.quiet_allow_mentions,
    },
    push_preview: row.push_preview === true,
  };
}

function own(context: TenantContext): TenantContext & { userId: string } {
  if (!context.userId) throw new Error('Member preferences need a member');
  return context as TenantContext & { userId: string };
}

async function read(tx: TenantTransaction, accountId: string, userId: string): Promise<MemberPreferences> {
  const rows = await tx.$queryRaw<Row[]>`
    SELECT language, region_format, quiet_enabled, quiet_start, quiet_end, quiet_time_zone, quiet_allow_mentions, push_preview
    FROM member_preferences WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
  return rowToPreferences(rows[0]);
}

export async function getMemberPreferences(context: TenantContext): Promise<MemberPreferences> {
  const member = own(context);
  return withTenant(member, (tx) => read(tx, member.accountId, member.userId));
}

/** Store the member's language and/or region format in one save (null clears one, so the workspace's applies; a field left out is kept). */
export async function saveMemberLocale(
  context: TenantContext, choice: { language?: AppLocale | null; region_format?: RegionFormat | null },
): Promise<MemberPreferences> {
  const member = own(context);
  return withTenant(member, async (tx) => {
    await tx.$executeRaw`
      INSERT INTO member_preferences(account_id,user_id,language,region_format)
      VALUES(${member.accountId}::uuid,${member.userId}::uuid,${choice.language ?? null},${choice.region_format ?? null})
      ON CONFLICT (account_id,user_id) DO UPDATE SET
        language=CASE WHEN ${choice.language !== undefined} THEN EXCLUDED.language ELSE member_preferences.language END,
        region_format=CASE WHEN ${choice.region_format !== undefined} THEN EXCLUDED.region_format ELSE member_preferences.region_format END`;
    return read(tx, member.accountId, member.userId);
  });
}

/** Store the member's quiet hours inside an open tenant transaction. */
export async function writeQuietHours(tx: TenantTransaction, accountId: string, userId: string, quiet: QuietHours): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO member_preferences(account_id,user_id,quiet_enabled,quiet_start,quiet_end,quiet_time_zone,quiet_allow_mentions)
    VALUES(${accountId}::uuid,${userId}::uuid,${quiet.enabled},${quiet.start},${quiet.end},${quiet.time_zone},${quiet.allow_mentions})
    ON CONFLICT (account_id,user_id) DO UPDATE SET quiet_enabled=EXCLUDED.quiet_enabled, quiet_start=EXCLUDED.quiet_start,
      quiet_end=EXCLUDED.quiet_end, quiet_time_zone=EXCLUDED.quiet_time_zone, quiet_allow_mentions=EXCLUDED.quiet_allow_mentions`;
}

/** Store whether the member's push alerts show names and messages, inside an open tenant transaction. */
export async function writePushPreview(tx: TenantTransaction, accountId: string, userId: string, value: boolean): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO member_preferences(account_id,user_id,push_preview)
    VALUES(${accountId}::uuid,${userId}::uuid,${value})
    ON CONFLICT (account_id,user_id) DO UPDATE SET push_preview=EXCLUDED.push_preview`;
}

/** The member's saved Contacts table columns; null when they never chose (the UI shows the defaults). */
export async function getContactColumns(context: TenantContext): Promise<ContactColumn[] | null> {
  const member = own(context);
  return withTenant(member, async (tx) => {
    const rows = await tx.$queryRaw<{ contacts_columns: unknown }[]>`
      SELECT contacts_columns FROM member_preferences
      WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid`;
    return storedContactColumns(rows[0]?.contacts_columns);
  });
}

/** Store the member's own Contacts table columns (already validated by parseContactColumnChoice). */
export async function saveContactColumns(context: TenantContext, columns: ContactColumn[]): Promise<ContactColumn[]> {
  const member = own(context);
  return withTenant(member, async (tx) => {
    const rows = await tx.$queryRaw<{ contacts_columns: unknown }[]>`
      INSERT INTO member_preferences(account_id,user_id,contacts_columns)
      VALUES(${member.accountId}::uuid,${member.userId}::uuid,${JSON.stringify(columns)}::jsonb)
      ON CONFLICT (account_id,user_id) DO UPDATE SET contacts_columns=EXCLUDED.contacts_columns
      RETURNING contacts_columns`;
    return storedContactColumns(rows[0]?.contacts_columns) ?? [];
  });
}

/** The member's saved inbox strip mode; null when they never chose (the strip shows expiring). */
export async function getInboxStripMode(context: TenantContext): Promise<StripMode | null> {
  const member = own(context);
  return withTenant(member, async (tx) => {
    const rows = await tx.$queryRaw<{ inbox_strip_mode: string | null }[]>`
      SELECT inbox_strip_mode FROM member_preferences
      WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid`;
    return storedStripMode(rows[0]?.inbox_strip_mode);
  });
}

/** Store the member's own inbox strip mode (already validated with isStripMode). */
export async function saveInboxStripMode(context: TenantContext, mode: StripMode): Promise<StripMode | null> {
  const member = own(context);
  return withTenant(member, async (tx) => {
    const rows = await tx.$queryRaw<{ inbox_strip_mode: string | null }[]>`
      INSERT INTO member_preferences(account_id,user_id,inbox_strip_mode)
      VALUES(${member.accountId}::uuid,${member.userId}::uuid,${mode})
      ON CONFLICT (account_id,user_id) DO UPDATE SET inbox_strip_mode=EXCLUDED.inbox_strip_mode
      RETURNING inbox_strip_mode`;
    return storedStripMode(rows[0]?.inbox_strip_mode);
  });
}

const storedSort = (value: unknown): ListSort | null => (isListSort(value) ? value : null);

/** The member's saved sort of the chat list (A01); null when they never chose (newest first). */
export async function getInboxSort(context: TenantContext): Promise<ListSort | null> {
  const member = own(context);
  return withTenant(member, async (tx) => {
    const rows = await tx.$queryRaw<{ inbox_sort: string | null }[]>`
      SELECT inbox_sort FROM member_preferences
      WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid`;
    return storedSort(rows[0]?.inbox_sort);
  });
}

/** Store the member's own sort of the chat list (already validated with isListSort). */
export async function saveInboxSort(context: TenantContext, sort: ListSort): Promise<ListSort | null> {
  const member = own(context);
  return withTenant(member, async (tx) => {
    const rows = await tx.$queryRaw<{ inbox_sort: string | null }[]>`
      INSERT INTO member_preferences(account_id,user_id,inbox_sort)
      VALUES(${member.accountId}::uuid,${member.userId}::uuid,${sort})
      ON CONFLICT (account_id,user_id) DO UPDATE SET inbox_sort=EXCLUDED.inbox_sort
      RETURNING inbox_sort`;
    return storedSort(rows[0]?.inbox_sort);
  });
}

/** How the member arranged the inbox (A03); null when they never chose. */
export async function getInboxLayout(context: TenantContext): Promise<InboxLayout | null> {
  const member = own(context);
  return withTenant(member, async (tx) => {
    const rows = await tx.$queryRaw<{ inbox_layout: unknown }[]>`
      SELECT inbox_layout FROM member_preferences
      WHERE account_id=${member.accountId}::uuid AND user_id=${member.userId}::uuid`;
    return parseInboxLayout(rows[0]?.inbox_layout);
  });
}

/** Store the member's own inbox layout (already validated by parseInboxLayout); null goes back to the standard inbox. */
export async function saveInboxLayout(context: TenantContext, layout: InboxLayout | null): Promise<InboxLayout | null> {
  const member = own(context);
  return withTenant(member, async (tx) => {
    const rows = await tx.$queryRaw<{ inbox_layout: unknown }[]>`
      INSERT INTO member_preferences(account_id,user_id,inbox_layout)
      VALUES(${member.accountId}::uuid,${member.userId}::uuid,${layout && JSON.stringify(layout)}::jsonb)
      ON CONFLICT (account_id,user_id) DO UPDATE SET inbox_layout=EXCLUDED.inbox_layout
      RETURNING inbox_layout`;
    return parseInboxLayout(rows[0]?.inbox_layout);
  });
}

export interface CustomerName {
  /** The name the member chose (A03, 235); null = the fallback. */
  customer_name: string | null;
  /** The first word of the profile name, cleaned; null when nothing is left of it. */
  fallback_name: string | null;
  /** The workspace setting show_agent_name. */
  shown: boolean;
  /** What a WhatsApp text of theirs starts with now; null = no name. */
  sent_name: string | null;
}

/** The name customers see for this member; none for somebody who is no member. A stored name that breaks the rules counts as none. */
export async function customerNameIn(tx: TenantTransaction, accountId: string, userId: string): Promise<CustomerName> {
  const [row] = await tx.$queryRaw<{ customer_name: string | null; full_name: string | null; shown: boolean | null }[]>`
    SELECT (SELECT customer_name FROM member_preferences WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid) AS customer_name,
      (SELECT full_name FROM profiles WHERE user_id=${userId}::uuid) AS full_name,
      (SELECT show_agent_name FROM workspace_inbox_settings WHERE account_id=${accountId}::uuid) AS shown
    FROM account_memberships WHERE account_id=${accountId}::uuid AND user_id=${userId}::uuid`;
  const customer_name = parseCustomerName(row?.customer_name), fallback_name = fallbackCustomerName(row?.full_name), shown = row?.shown === true;
  return { customer_name, fallback_name, shown, sent_name: shown ? customer_name ?? fallback_name : null };
}

export async function getCustomerName(context: TenantContext): Promise<CustomerName> {
  const member = own(context);
  return withTenant(member, (tx) => customerNameIn(tx, member.accountId, member.userId));
}

/** Store the member's own name for customers (already validated by parseCustomerName); null goes back to the fallback. */
export async function saveCustomerName(context: TenantContext, name: string | null): Promise<CustomerName> {
  const member = own(context);
  await withTenant(member, (tx) => tx.$executeRaw`
    INSERT INTO member_preferences(account_id,user_id,customer_name)
    VALUES(${member.accountId}::uuid,${member.userId}::uuid,${name}::text)
    ON CONFLICT (account_id,user_id) DO UPDATE SET customer_name=EXCLUDED.customer_name`);
  return getCustomerName(member);
}
