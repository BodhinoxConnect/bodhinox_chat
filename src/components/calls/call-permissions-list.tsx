'use client';

// /inbox/calls/permissions (v2.0-c, behind WHATSAPP_CALLING_OUTBOUND_ENABLED): the customers who were asked for permission
// to call or replied, newest change first, with a status and a number filter.
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronLeft, Phone } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';
import { conversationInboxPath } from '@/lib/inbox/inbox-scope';
import type { PermissionListItem } from '@/lib/whatsapp/calling/permissions';
import { PermissionChip } from './call-permission-panel';

const STATUSES = ['pending', 'granted', 'declined', 'expired'] as const;
/** Select value standing for "all" (base-ui Select has no clean empty value). */
const ALL = '__all';

interface Page { permissions: PermissionListItem[]; next_cursor: string | null }
interface Loaded { query: string; items: PermissionListItem[]; cursor: string | null; failed: boolean }

async function fetchPage(query: string, cursor: string | null): Promise<Page> {
  const params = new URLSearchParams(query);
  if (cursor) params.set('cursor', cursor);
  const response = await authFetch(`/api/calls/permissions?${params}`, { cache: 'no-store' });
  if (!response.ok) throw new Error('permissions');
  return await response.json() as Page;
}

export function CallPermissionsList() {
  const t = useTranslations('Calls.permission.list');
  const tNumbers = useTranslations('whatsappNumbers');
  const { numbers } = useWhatsAppNumbers();
  const { data: channels } = useWorkspaceChannels();
  const [status, setStatus] = useState('');
  const [number, setNumber] = useState('');
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const query = new URLSearchParams({ ...(status ? { status } : {}), ...(number ? { number_id: number } : {}) }).toString();

  useEffect(() => {
    let cancelled = false;
    fetchPage(query, null)
      .then((page) => { if (!cancelled) setLoaded({ query, items: page.permissions, cursor: page.next_cursor, failed: false }); })
      .catch(() => { if (!cancelled) setLoaded({ query, items: [], cursor: null, failed: true }); });
    return () => { cancelled = true; };
  }, [query, attempt]);

  const current = loaded?.query === query ? loaded : null;
  const more = async () => {
    if (!current?.cursor) return;
    setLoadingMore(true);
    try {
      const page = await fetchPage(current.query, current.cursor);
      const seen = new Set(current.items.map((item) => item.id));
      const items = [...current.items, ...page.permissions.filter((item) => !seen.has(item.id))];
      setLoaded((now) => (now === current ? { ...now, items, cursor: page.next_cursor } : now));
    } catch {
      toast.error(t('failed'));
    } finally {
      setLoadingMore(false);
    }
  };
  return (
    <CallPermissionsListView
      status={status} onStatus={setStatus} number={number} onNumber={setNumber}
      numbers={numbers.map((n) => ({ id: n.id, label: numberLabel(n, tNumbers) }))}
      items={current?.items ?? null} failed={current?.failed ?? false} onRetry={() => { setLoaded(null); setAttempt((n) => n + 1); }}
      hasMore={!!current?.cursor} loadingMore={loadingMore} onMore={() => void more()}
      chatHref={(id) => conversationInboxPath('whatsapp', channels?.enabled ?? [], id)}
    />
  );
}

/** The page body. `items: null` while loading. */
export function CallPermissionsListView({
  status, onStatus, number, onNumber, numbers, items, failed, onRetry, hasMore, loadingMore, onMore, chatHref,
}: {
  status: string; onStatus: (status: string) => void;
  number: string; onNumber: (number: string) => void; numbers: { id: string; label: string }[];
  items: PermissionListItem[] | null; failed: boolean; onRetry: () => void;
  hasMore: boolean; loadingMore: boolean; onMore: () => void; chatHref: (conversationId: string) => string;
}) {
  const t = useTranslations('Calls.permission.list');
  const tChip = useTranslations('Calls.permission.chip');
  const format = useFormatter();
  const statuses = STATUSES.map((value) => ({ id: value as string, label: tChip(value) }));
  const select = (label: string, all: string, options: { id: string; label: string }[], value: string, change: (value: string) => void) => (
    <Select value={value || ALL} onValueChange={(v) => change(!v || v === ALL ? '' : v)}>
      <SelectTrigger aria-label={label} className="min-h-11 w-full sm:min-h-9 sm:w-auto sm:max-w-56">
        <SelectValue>{(v: string) => (v === ALL ? all : options.find((o) => o.id === v)?.label ?? label)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{all}</SelectItem>
        {options.map((o) => <SelectItem key={o.id} value={o.id}>{o.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
  return (
    <div data-support-area="inbox.calls" data-testid="call-permissions-list" className="mx-auto w-full max-w-6xl">
      <Link href="/inbox/calls" className="text-primary mb-2 inline-flex min-h-11 items-center gap-0.5 text-sm hover:underline sm:min-h-0 max-lg:hidden">
        <ChevronLeft className="size-4" aria-hidden />
        {t('back')}
      </Link>
      <PageHeader title={t('title')} />
      <div className="mb-4 flex flex-wrap items-end gap-2">
        {select(t('status'), t('allStatuses'), statuses, status, onStatus)}
        {(numbers.length > 1 || number) && select(t('number'), t('allNumbers'), numbers, number, onNumber)}
      </div>
      {failed ? (
        <InlineError message={t('failed')} onRetry={onRetry} />
      ) : items === null ? (
        <div aria-hidden className="space-y-2">
          {[0, 1, 2, 3].map((n) => <div key={n} className="bg-muted h-12 animate-pulse rounded-lg" />)}
        </div>
      ) : items.length === 0 ? (
        <EmptyState icon={Phone} title={t('empty')} />
      ) : (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('contact')}</TableHead>
                <TableHead>{t('status')}</TableHead>
                <TableHead className="hidden md:table-cell">{t('number')}</TableHead>
                <TableHead className="hidden sm:table-cell">{t('lastAsked')}</TableHead>
                <TableHead><span className="sr-only">{t('openChat')}</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <TableRow key={item.id} data-permission-row={item.status}>
                  <TableCell>
                    <p className="font-medium">{item.contact.name ?? item.contact.phone ?? t('unknown')}</p>
                    {item.contact.name && item.contact.phone && <p className="text-muted-foreground text-xs">{item.contact.phone}</p>}
                  </TableCell>
                  <TableCell><PermissionChip status={item.status} expiresAt={item.expires_at} /></TableCell>
                  <TableCell className="hidden md:table-cell">{item.number.label}</TableCell>
                  <TableCell className="hidden sm:table-cell">
                    {item.last_request_at ? format.dateTime(new Date(item.last_request_at), { dateStyle: 'medium', timeStyle: 'short' }) : ''}
                  </TableCell>
                  <TableCell className="text-right">
                    {item.conversation_id && (
                      <Link href={chatHref(item.conversation_id)} className="text-primary text-sm hover:underline">{t('openChat')}</Link>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {hasMore && (
            <div className="mt-4 flex justify-center">
              <Button type="button" variant="outline" onClick={onMore} disabled={loadingMore}>{t('loadMore')}</Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
