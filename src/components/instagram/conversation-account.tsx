'use client';

// Which Instagram account (or, v2.3-f, Facebook Page) a conversation is on, for the inbox list, its account
// filter, the thread header and the contact screens: the Instagram twin of
// ConversationNumberBadge. Shown only when the workspace has two or more
// Instagram accounts; with one account nothing changes on screen.

import { useTranslations } from 'next-intl';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import type { InstagramAccountOption } from './use-instagram-accounts';

/** Filter value for Instagram conversations whose account is gone. */
export const NO_ACCOUNT = 'none';

type OnAccount = { channel?: string | null; instagram_account_id?: string | null; messenger_page_id?: string | null };

export function conversationAccountId(conversation: object): string | null {
  const row = conversation as OnAccount;
  return (row.channel === 'messenger' ? row.messenger_page_id : row.instagram_account_id) ?? null;
}

/**
 * The accounts the inbox filter offers: connected ones, the current filter, and
 * a disconnected account that listed conversations are still on, so its
 * history stays reachable.
 */
export function inboxFilterAccounts<T extends Pick<InstagramAccountOption, 'id' | 'status'>>(
  accounts: T[],
  conversations: object[],
  currentId: string | null
): T[] {
  const withHistory = new Set(conversations.map(conversationAccountId));
  return accounts.filter((a) => a.status !== 'disconnected' || a.id === currentId || withHistory.has(a.id));
}

type AccountT = (key: 'disconnectedSuffix', values: { name: string }) => string;

/** The account's label, marked "(disconnected)" for a disconnected account. */
export function accountOptionLabel(a: Pick<InstagramAccountOption, 'label' | 'status'>, t: AccountT): string {
  return a.status === 'disconnected' ? t('disconnectedSuffix', { name: a.label }) : a.label;
}

/** The badge's text, or null when it is not shown (one account or fewer, or a chat without accounts). */
export function conversationAccountLabel(
  conversation: object,
  accounts: Pick<InstagramAccountOption, 'id' | 'label'>[],
  noAccount: string
): string | null {
  const { channel } = conversation as OnAccount;
  if (accounts.length < 2 || (channel !== 'instagram' && channel !== 'messenger')) return null;
  const id = conversationAccountId(conversation);
  return (id ? accounts.find((a) => a.id === id)?.label : undefined) ?? noAccount;
}

interface ConversationAccountBadgeProps {
  conversation: object;
  /** The accounts of the chat's channel: Instagram accounts, or the Facebook Pages of a Messenger chat. */
  accounts: Pick<InstagramAccountOption, 'id' | 'label'>[];
  className?: string;
}

export function ConversationAccountBadge({ conversation, accounts, className }: ConversationAccountBadgeProps) {
  const t = useTranslations('Instagram.accountPicker');
  const label = conversationAccountLabel(conversation, accounts, t('noAccount'));
  if (label === null) return null;
  return (
    <span
      className={cn('text-muted-foreground inline-flex max-w-full min-w-0 items-center text-[10px]', className)}
      title={t('onAccount', { name: label })}
    >
      <span className="truncate">{label}</span>
    </span>
  );
}

/** The menu value standing for "every account" (null). */
const ALL_ACCOUNTS = '__all__';

interface InstagramAccountSelectProps {
  accounts: InstagramAccountOption[];
  value: string | null;
  onChange: (value: string | null) => void;
  emptyLabel: string;
  className?: string;
}

/** A menu of the workspace's Instagram accounts (the twin of NumberSelect); the empty choice maps to null. */
export function InstagramAccountSelect({ accounts, value, onChange, emptyLabel, className }: InstagramAccountSelectProps) {
  const t = useTranslations('Instagram.accountPicker');
  const options = [
    { value: ALL_ACCOUNTS, label: emptyLabel },
    ...accounts.map((a) => ({ value: a.id, label: accountOptionLabel(a, t) })),
  ];
  const labelOf = (v: string) => options.find((o) => o.value === v)?.label ?? v;
  return (
    <Select value={value ?? ALL_ACCOUNTS} onValueChange={(next) => onChange(!next || next === ALL_ACCOUNTS ? null : String(next))}>
      <SelectTrigger aria-label={t('inboxFilter')} className={cn('h-auto min-h-11 w-full bg-card py-1.5 text-left sm:min-h-9 [&_[data-slot=select-value]]:line-clamp-2 [&_[data-slot=select-value]]:whitespace-normal', className)}>
        <SelectValue>{(v: string) => labelOf(v)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * The account a page filter (Instagram › Home, Insights, Default reply)
 * applies: the chosen one while the workspace has two or more accounts and the
 * choice is still one of them; otherwise null (every account).
 */
export function effectiveAccountFilter(accounts: Pick<InstagramAccountOption, 'id'>[], chosen: string | null): string | null {
  return accounts.length >= 2 && chosen && accounts.some((a) => a.id === chosen) ? chosen : null;
}

/** "All accounts" or one account the member may use, for a report page; nothing with one account or fewer. */
export function InstagramAccountFilter({ accounts, value, onChange, className }: {
  accounts: InstagramAccountOption[];
  value: string | null;
  onChange: (value: string | null) => void;
  className?: string;
}) {
  const t = useTranslations('Instagram.accountPicker');
  const usable = accounts.filter((a) => a.accessible !== false);
  if (accounts.length < 2 || !usable.length) return null;
  return (
    <InstagramAccountSelect accounts={usable} value={effectiveAccountFilter(accounts, value)} onChange={onChange}
      emptyLabel={t('allAccounts')} className={cn('sm:w-56', className)} />
  );
}
