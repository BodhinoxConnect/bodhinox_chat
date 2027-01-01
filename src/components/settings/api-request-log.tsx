'use client';

// ============================================================
// ApiRequestLog — Settings → API keys, under the keys (v1.3-o)
//
// The workspace's public API calls from the past 30 days: time, key, method, route, status,
// duration and the request id the caller received. Admins only. Rendered only while the keys list says
// API_LOGS_ENABLED is on; if it was switched off since, the route answers 404 and nothing is shown.
// ============================================================

import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { RequireRole } from '@/components/auth/require-role';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { OptionSelect } from '@/components/ui/option-select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { ApiRequestLogEntry } from '@/lib/api/request-log';
import { logAction } from '@/lib/api/log-action';
import { authFetch } from '@/lib/auth/client';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup } from './settings-row';

interface ApiKeyName { id: string; name: string }
type Status = 'all' | 'errors';
interface Page { entries: ApiRequestLogEntry[]; next_cursor: string | null }

/**
 * How a call ended, in words. The log keeps the status, not the error code, and a message send answers 502 when Meta's answer is
 * missing, 500 also when Meta took the message but it was not saved, and 409 for a refusal as well as for a lost answer: none of these
 * may read as "not sent".
 */
const outcome = (row: ApiRequestLogEntry) => {
  if (row.status < 400) return 'done';
  const message = logAction(row.method, row.route) === 'sendMessage';
  if (message && row.status === 409) return 'refusedOrUnclear';
  if (message && (row.status === 500 || row.status === 502)) return 'unclear';
  return row.status < 500 ? 'refused' : 'failed';
};

/** `showActions` (backlog 290): each call also says in words what was asked for and how it ended. */
export function ApiRequestLog({ keys, showActions = false }: { keys: ApiKeyName[]; showActions?: boolean }) {
  return <RequireRole min="admin"><RequestLog keys={keys} showActions={showActions} /></RequireRole>;
}

function RequestLog({ keys, showActions }: { keys: ApiKeyName[]; showActions: boolean }) {
  const t = useTranslations('Settings.apiKeys.requestLog');
  // Null until the server says the log is on.
  const [page, setPage] = useState<Page | null>(null);
  const [keyId, setKeyId] = useState('');
  const [status, setStatus] = useState<Status>('all');
  const [loading, setLoading] = useState(false);
  // Only the newest request may change the list (a filter can change while one is under way).
  const latest = useRef(0);

  const load = useCallback(async (cursor: string | null) => {
    const mine = ++latest.current;
    setLoading(true);
    const query = new URLSearchParams({ status });
    if (keyId) query.set('key_id', keyId);
    if (cursor) query.set('cursor', cursor);
    try {
      const res = await authFetch(`/api/account/api-log?${query}`, { cache: 'no-store' });
      if (mine !== latest.current || res.status === 404) return;
      if (!res.ok) throw new Error('load failed');
      const next = (await res.json()) as Page;
      if (mine !== latest.current) return;
      setPage((prev) => ({ ...next, entries: cursor && prev ? [...prev.entries, ...next.entries] : next.entries }));
    } catch {
      if (mine === latest.current) toast.error(t('loadFailed'));
    } finally {
      if (mine === latest.current) setLoading(false);
    }
  }, [keyId, status, t]);

  useEffect(() => {
    // Nothing is set synchronously but the loading flag; the rows arrive with the answer.
    void Promise.resolve().then(() => load(null));
  }, [load]);

  if (!page) return null;
  return (
    <SettingsGroup title={t('title')} footer={t('description')}>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <OptionSelect fit size="sm" aria-label={t('key')} value={keyId} onValueChange={setKeyId}
          options={[{ value: '', label: t('allKeys') }, ...keys.map((k) => ({ value: k.id, label: k.name }))]} />
        <SegmentedControl size="sm" aria-label={t('status')} value={status} onValueChange={setStatus}
          options={[{ value: 'all', label: t('filterAll') }, { value: 'errors', label: t('filterErrors') }]} />
      </div>
      <ApiRequestLogList entries={page.entries} hasMore={page.next_cursor !== null} loading={loading} showActions={showActions}
        onMore={() => void load(page.next_cursor)} />
    </SettingsGroup>
  );
}

export function ApiRequestLogList({ entries, hasMore, loading, showActions = false, onMore }: {
  entries: ApiRequestLogEntry[];
  hasMore: boolean;
  loading: boolean;
  showActions?: boolean;
  onMore: () => void;
}) {
  const t = useTranslations('Settings.apiKeys.requestLog');
  const { formatWith } = useWorkspaceTime();

  async function copy(id: string) {
    try {
      await navigator.clipboard.writeText(id);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  }

  if (!entries.length) return <p className="text-muted-foreground px-4 py-3 text-sm">{t('empty')}</p>;
  return (
    <>
      <ul aria-busy={loading} className="text-xs">
        {entries.map((row) => (
          <li key={row.id} className={`${SETTINGS_ROW_HAIRLINE} flex flex-col gap-1 px-4 py-2.5`}>
            {showActions && (
              <p className="text-foreground text-sm">
                {t(`actions.${logAction(row.method, row.route)}`)} · {t(outcome(row))}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Badge className={row.status < 400
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                : 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400'}>
                {row.status}
              </Badge>
              <span className="text-foreground min-w-0 font-mono break-all">{row.method} {row.route}</span>
              <span className="text-muted-foreground ms-auto shrink-0">
                {formatWith(row.created_at, { dateStyle: 'medium', timeStyle: 'medium' })}
              </span>
            </div>
            <div className="text-muted-foreground flex flex-wrap items-center gap-x-2">
              <span>{row.key_name ?? t('deletedKey')}</span>
              <span>{t('duration', { ms: row.duration_ms })}</span>
              <span className="flex min-w-0 items-center gap-1">
                {t('requestId')}
                <span className="truncate font-mono">{row.id}</span>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={t('copyId')} onClick={() => void copy(row.id)}>
                  <Copy className="size-3.5" />
                </Button>
              </span>
            </div>
          </li>
        ))}
      </ul>
      {hasMore && (
        <div className="px-4 py-3">
          <Button type="button" variant="outline" size="sm" disabled={loading} onClick={onMore}>{t('loadMore')}</Button>
        </div>
      )}
    </>
  );
}
