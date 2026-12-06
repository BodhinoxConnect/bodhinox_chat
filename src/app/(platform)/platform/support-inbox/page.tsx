'use client';

// Console: Support inbox (permission 'support'). Khaga Support threads members handed to a person:
// read the whole thread (Khaga's answers and the member's page annotations included), reply, and mark
// it resolved or open. The member sees replies in the messenger's Messages tab. The list and the open
// thread refresh every 15 seconds while the page is visible; nothing realtime.

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, MessagesSquare, MousePointerClick, RotateCcw, Send } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { KhagaIcon } from '@/components/agents/khaga-icon';
import type { SupportInboxRow, SupportInboxThread } from '@/lib/platform/support-inbox';
import { SUPPORT_LIMITS, type SupportInboxFilter } from '@/lib/support/support-input';
import { cn } from '@/lib/utils';
import { platformApi, useErrorText, usePlatformData } from '../../_components/platform-api';
import { PlatformPermissionGate, usePlatformCan } from '../../_components/platform-role';
import { ConsoleEmpty, ConsoleError, ConsolePageHeader, NoticeMessage, StatusPill, TableSkeleton, type Notice, type Tone } from '../../_components/console-ui';

const ERRORS = ['invalid', 'unknown_conversation', 'invalid_support_message', 'invalid_support_status'] as const;
const REFRESH_MS = 15_000;
const STATUS_TONE: Record<SupportInboxRow['status'], Tone> = { open: 'blue', resolved: 'green', bot: 'neutral' };

type InboxData = { conversations: SupportInboxRow[]; waiting: number; nextBefore: string | null };

/** Calls `fn` every `ms` while the tab is visible. */
function useVisibleInterval(fn: () => void, ms: number) {
  const saved = useRef(fn);
  useEffect(() => { saved.current = fn; }, [fn]);
  useEffect(() => {
    const id = window.setInterval(() => { if (document.visibilityState === 'visible') saved.current(); }, ms);
    return () => window.clearInterval(id);
  }, [ms]);
}

function SupportInboxContent() {
  const t = useTranslations('Platform.supportInbox');
  const format = useFormatter();
  const errorText = useErrorText();
  const canWrite = usePlatformCan('support');
  const [filter, setFilter] = useState<SupportInboxFilter>('waiting');
  const { data, error, retry, setData } = usePlatformData<InboxData>(`/api/platform/support-inbox?filter=${filter}`);
  const [selected, setSelected] = useState<string | null>(null);
  const [thread, setThread] = useState<SupportInboxThread | null>(null);
  const [threadError, setThreadError] = useState<unknown>(null);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const refreshList = useCallback(() => {
    platformApi<InboxData>(`/api/platform/support-inbox?filter=${filter}`).then(setData, () => { /* keep the last list */ });
  }, [filter, setData]);

  const loadThread = useCallback((id: string) => {
    platformApi<{ thread: SupportInboxThread }>(`/api/platform/support-inbox/${id}`).then(
      (r) => { setThread(r.thread); setThreadError(null); },
      (e: unknown) => setThreadError(e ?? new Error('failed')),
    );
  }, []);

  useEffect(() => {
    if (!selected) return;
    setThread(null); setNotice(null); setReply('');
    loadThread(selected);
  }, [selected, loadThread]);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [thread?.messages.length]);

  useVisibleInterval(() => {
    refreshList();
    if (selected) loadThread(selected);
  }, REFRESH_MS);

  const when = (value: string) => format.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' });
  const errorMessage = (e: unknown) => errorText(e, ERRORS, (code) => t(`errors.${code}`));

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (!thread || !reply.trim() || busy) return;
    setBusy(true); setNotice(null);
    try {
      const r = await platformApi<{ thread: SupportInboxThread }>(`/api/platform/support-inbox/${thread.id}`, { method: 'POST', body: { message: reply } });
      setThread(r.thread); setReply(''); setNotice({ text: t('sent') });
      refreshList();
    } catch (e) {
      setNotice({ text: errorMessage(e), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function setStatus(status: 'open' | 'resolved') {
    if (!thread || busy) return;
    setBusy(true); setNotice(null);
    try {
      const r = await platformApi<{ thread: SupportInboxThread }>(`/api/platform/support-inbox/${thread.id}`, { method: 'PATCH', body: { status } });
      setThread(r.thread); setNotice({ text: status === 'resolved' ? t('resolvedDone') : t('reopenedDone') });
      refreshList();
    } catch (e) {
      setNotice({ text: errorMessage(e), error: true });
    } finally {
      setBusy(false);
    }
  }

  const list = data?.conversations ?? [];
  return (
    <div className="flex flex-col gap-6" data-testid="platform-support-inbox">
      <ConsolePageHeader title={t('title')} description={t('description')}>
        <SegmentedControl<SupportInboxFilter>
          aria-label={t('filterLabel')}
          value={filter}
          onValueChange={(v) => { setFilter(v); setSelected(null); setThread(null); }}
          options={[
            { value: 'waiting', label: t('filters.waiting'), count: data?.waiting },
            { value: 'open', label: t('filters.open') },
            { value: 'resolved', label: t('filters.resolved') },
            { value: 'all', label: t('filters.all') },
          ]}
        />
      </ConsolePageHeader>

      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />
        : !data ? <TableSkeleton rows={5} columns={3} />
        // A thread just replied to or resolved can leave the filter; it stays open beside the empty list.
        : list.length === 0 && !selected ? <ConsoleEmpty icon={MessagesSquare} title={t('empty')} body={t('emptyBody')} />
        : (
          <div className="grid gap-4 lg:grid-cols-[minmax(260px,360px)_1fr]">
            <ul aria-label={t('listLabel')} className="rounded-group border-border bg-card slim-scroll flex max-h-[70dvh] flex-col overflow-y-auto border p-1.5">
              {list.length === 0 && <li className="text-muted-foreground px-3 py-6 text-center text-[13px]">{t('empty')}</li>}
              {list.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => setSelected(c.id)}
                    aria-current={selected === c.id ? 'true' : undefined}
                    data-testid="support-inbox-row"
                    className={cn('hover:bg-muted/60 flex w-full flex-col gap-0.5 rounded-xl px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                      selected === c.id && 'bg-muted')}
                  >
                    <span className="flex items-center gap-2">
                      {c.unread && <span aria-label={t('unread')} className="bg-primary size-2 shrink-0 rounded-full" />}
                      <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">{c.subject}</span>
                      <StatusPill tone={STATUS_TONE[c.status]}>{t(`status.${c.status}`)}</StatusPill>
                    </span>
                    <span className="text-muted-foreground truncate text-[12px]">{c.accountName} · {c.memberName ?? c.memberEmail ?? t('unknownMember')}</span>
                    <span className="text-muted-foreground text-[12px]">{when(c.lastMessageAt)} · {t(`lastAuthor.${c.lastAuthor}`)}</span>
                  </button>
                </li>
              ))}
            </ul>

            <section aria-label={t('threadLabel')} className="rounded-group border-border bg-card flex min-h-[420px] flex-col border">
              {!selected ? (
                <p className="text-muted-foreground m-auto p-6 text-center text-[14px]">{t('pick')}</p>
              ) : threadError ? (
                <div className="p-4"><ConsoleError message={errorMessage(threadError)} onRetry={() => loadThread(selected)} error={threadError} /></div>
              ) : !thread ? (
                <p className="text-muted-foreground m-auto p-6 text-[14px]">{t('loading')}</p>
              ) : (
                <>
                  <header className="border-border flex flex-wrap items-start gap-3 border-b px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <h2 className="truncate text-[16px] font-semibold">{thread.subject}</h2>
                      <p className="text-muted-foreground truncate text-[12px]">
                        {thread.accountName} · {thread.memberName ?? t('unknownMember')}{thread.memberEmail ? ` · ${thread.memberEmail}` : ''}
                      </p>
                    </div>
                    <StatusPill tone={STATUS_TONE[thread.status]}>{t(`status.${thread.status}`)}</StatusPill>
                    {canWrite && (thread.status === 'resolved'
                      ? <Button size="sm" variant="outline" disabled={busy} onClick={() => setStatus('open')}><RotateCcw className="size-4" />{t('reopen')}</Button>
                      : <Button size="sm" variant="outline" disabled={busy} onClick={() => setStatus('resolved')}><CheckCircle2 className="size-4" />{t('resolve')}</Button>)}
                  </header>

                  <ol className="slim-scroll flex max-h-[55dvh] flex-1 flex-col gap-3 overflow-y-auto px-4 py-4" data-testid="support-inbox-thread">
                    {thread.messages.map((m) => (
                      <li key={m.id} className={cn('flex max-w-[85%] flex-col gap-1', m.author === 'staff' ? 'self-end items-end' : 'self-start')}>
                        <span className="text-muted-foreground flex items-center gap-1.5 text-[11px]">
                          {m.author === 'khaga' && <KhagaIcon character="support" className="size-4" />}
                          {m.author === 'staff' ? (m.staffEmail ?? t('author.staff')) : t(`author.${m.author}`)} · {when(m.createdAt)}
                        </span>
                        <p className={cn('rounded-2xl px-3.5 py-2 text-[14px] leading-snug whitespace-pre-line break-words',
                          m.author === 'staff' ? 'bg-primary text-primary-foreground' : m.author === 'khaga' ? 'bg-muted/60 italic' : 'bg-muted')}>
                          {m.notice ? t(`notice.${m.notice}`) : m.body}
                        </p>
                        {m.annotations && (
                          <ul className="border-border flex w-full flex-col gap-1.5 rounded-xl border p-2.5" aria-label={t('annotations')}>
                            {m.annotations.map((a, i) => (
                              <li key={i} className="text-[12px] leading-snug">
                                <span className="flex items-center gap-1.5 font-medium"><MousePointerClick className="size-3.5" />{a.path} · {a.element}</span>
                                <span className="block whitespace-pre-line">{a.note}</span>
                                <code className="text-muted-foreground block truncate text-[11px]" title={a.selector}>{a.selector}</code>
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                    <div ref={endRef} />
                  </ol>

                  {canWrite && (
                    <form onSubmit={send} className="border-border flex flex-col gap-2 border-t p-3">
                      <label htmlFor="support-reply" className="sr-only">{t('replyLabel')}</label>
                      <textarea
                        id="support-reply"
                        rows={3}
                        value={reply}
                        maxLength={SUPPORT_LIMITS.staffMessage}
                        placeholder={t('replyPlaceholder')}
                        onChange={(e) => setReply(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }}
                        className="bg-muted placeholder:text-muted-foreground block w-full resize-none rounded-xl px-3 py-2 text-[14px] outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      />
                      <div className="flex items-center gap-3">
                        <div className="min-w-0 flex-1"><NoticeMessage notice={notice} /></div>
                        <Button type="submit" disabled={busy || !reply.trim()}><Send className="size-4" />{t('send')}</Button>
                      </div>
                    </form>
                  )}
                </>
              )}
            </section>
          </div>
        )}
    </div>
  );
}

export default function SupportInboxPage() {
  return (
    <PlatformPermissionGate permission="support">
      <SupportInboxContent />
    </PlatformPermissionGate>
  );
}
