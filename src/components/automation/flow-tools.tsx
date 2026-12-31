'use client';

// A06 (123): the workspace's switch for keyword replies and the member's own favourite flows, from GET /api/flows/settings.
// While FLOW_MANAGE_TOOLS_ENABLED is off the route answers 404 and nothing here shows. The routes enforce role and tenancy.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import Link from 'next/link';
import { MessageSquareOff } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button, buttonVariants } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Switch } from '@/components/ui/switch';
import { useCan } from '@/hooks/use-can';
import { authFetch } from '@/lib/auth/client';
import type { FlowSettings, LiveFlow } from '@/lib/flows/settings';
import { cn } from '@/lib/utils';

export type FlowToolsSettings = FlowSettings & { favourite_flows: string[]; live_flows?: LiveFlow[] };

const ERRORS = ['invalid_settings', 'order_too_long', 'flow_not_found', 'order_changed', 'favourites_limit', 'too_large', 'not_available'] as const;
/** The text (AutomationList.manage.errors) for a refusal of the settings and favourites routes. */
export function flowToolsErrorKey(status: number, code: unknown): (typeof ERRORS)[number] | 'busy' | 'forbidden' | 'failed' {
  if (status === 429) return 'busy';
  if (status === 401 || status === 403) return 'forbidden';
  return ERRORS.find((known) => known === code) ?? 'failed';
}

export type FlowToolsAnswer<T> = { ok: true; body: T } | { ok: false; error: ReturnType<typeof flowToolsErrorKey>; body: { flow_order?: string[] } };
/** One change; no answer at all is `failed`. */
export async function putFlowTools<T>(path: 'settings' | 'favourites', body: object): Promise<FlowToolsAnswer<T>> {
  try {
    const res = await authFetch(`/api/flows/${path}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    return res.ok ? { ok: true, body: json as T } : { ok: false, error: flowToolsErrorKey(res.status, json?.code), body: json };
  } catch {
    return { ok: false, error: 'failed', body: {} };
  }
}

export interface FlowTools {
  settings: FlowToolsSettings;
  setSettings: (change: (current: FlowToolsSettings) => FlowToolsSettings) => void;
}

/**
 * `tools` is null while loading, while the switch is off (404) and on failure: the page is then as it was without these tools.
 * `failed` tells the last one apart. `withFlows` also reads the live flows.
 */
export function useFlowToolsState(withFlows = false): { tools: FlowTools | null; failed: boolean; retry: () => void } {
  const [settings, setSettings] = useState<FlowToolsSettings | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const res = await authFetch(`/api/flows/settings${withFlows ? '?flows=1' : ''}`, { cache: 'no-store' });
        if (!res.ok && res.status !== 404) throw new Error(String(res.status));
        const read = res.ok ? await res.json() as FlowToolsSettings : null;
        if (live) setSettings(read);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => { live = false; };
  }, [withFlows, attempt]);
  const change = useCallback<FlowTools['setSettings']>((next) => setSettings((current) => (current ? next(current) : current)), []);
  const retry = useCallback(() => { setFailed(false); setAttempt((n) => n + 1); }, []);
  return { tools: settings && { settings, setSettings: change }, failed, retry };
}
export const useFlowTools = (): FlowTools | null => useFlowToolsState().tools;

/** Saves the switch, for admins; turning it off asks first. True once it is saved. */
function useKeywordReplies(tools: FlowTools) {
  const t = useTranslations('AutomationList.manage');
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const save = async (on: boolean): Promise<boolean> => {
    if (busy) return false;
    if (!on && !(await confirm({ title: t('keywords.confirmTitle'), body: `${t('keywords.offHelp')} ${t('keywords.untouched')}`, confirmLabel: t('keywords.confirm'), destructive: true }))) return false;
    setBusy(true);
    const answer = await putFlowTools<FlowSettings>('settings', { keyword_replies_off: !on });
    setBusy(false);
    if (!answer.ok) { toast.error(t(`errors.${answer.error}`)); return false; }
    tools.setSettings((current) => ({ ...current, ...answer.body }));
    toast.success(t(on ? 'keywords.turnedOn' : 'keywords.turnedOff'));
    return true;
  };
  return { busy, save };
}

/** "Turned off by Asha on 27 Dec 2026, 10:15"; nothing when the switch was never used. */
function ChangedBy({ settings }: { settings: FlowToolsSettings }) {
  const t = useTranslations('AutomationList.manage.keywords');
  const format = useFormatter();
  if (!settings.keyword_replies_changed_at) return null;
  const date = format.dateTime(new Date(settings.keyword_replies_changed_at), { dateStyle: 'medium', timeStyle: 'short' });
  const name = settings.keyword_replies_changed_by;
  const off = settings.keyword_replies_off;
  return <span data-testid="keyword-replies-changed">{name ? t(off ? 'offBy' : 'onBy', { name, date }) : t(off ? 'offAt' : 'onAt', { date })}</span>;
}

/** The Keywords page's card with the one switch. Members see how it stands, admins change it. */
export function KeywordRepliesCard({ tools }: { tools: FlowTools }) {
  const t = useTranslations('AutomationList.manage.keywords');
  const admin = useCan('edit-settings');
  const { busy, save } = useKeywordReplies(tools);
  const off = tools.settings.keyword_replies_off;
  return (
    <section data-testid="keyword-replies" data-support-area="automation.keywords.replies" aria-labelledby="keyword-replies-title"
      className={cn('border-border flex shrink-0 items-start gap-3 border-b px-4 py-3 text-sm', off ? 'bg-amber-500/10' : 'bg-card')}>
      <div className="min-w-0 flex-1">
        <h2 id="keyword-replies-title" className="text-foreground font-semibold">{t('title')}</h2>
        <p id="keyword-replies-help" className="text-muted-foreground max-w-3xl text-[13px]">{off ? `${t('offHelp')} ${t('untouched')}` : t('onHelp')}</p>
        <p className="text-muted-foreground mt-0.5 text-xs"><ChangedBy settings={tools.settings} /></p>
      </div>
      {admin ? (
        <span className="flex min-h-11 shrink-0 items-center">
          <Switch checked={!off} disabled={busy} onCheckedChange={(on) => void save(!!on)} aria-labelledby="keyword-replies-title" aria-describedby="keyword-replies-help" />
        </span>
      ) : <span className="text-foreground shrink-0 text-[13px] font-semibold">{t(off ? 'stateOff' : 'stateOn')}</span>}
    </section>
  );
}

/** The yellow bar on the other Automation pages while the switch is off, so nobody looks for a fault. */
export function KeywordRepliesOffBar({ tools }: { tools: FlowTools | null }) {
  // Stays when the bar goes, so the keyboard's place on the page is not lost with the button.
  const place = useRef<HTMLDivElement>(null);
  if (!tools) return null;
  return <div ref={place} tabIndex={-1} className="shrink-0 outline-none">{tools.settings.keyword_replies_off && <OffBar tools={tools} place={place} />}</div>;
}

function OffBar({ tools, place }: { tools: FlowTools; place: RefObject<HTMLDivElement | null> }) {
  const t = useTranslations('AutomationList.manage.keywords');
  const admin = useCan('edit-settings');
  const { busy, save } = useKeywordReplies(tools);
  return (
    <div role="note" data-testid="keyword-replies-off" data-support-area="automation.keywords-off"
      className="border-border flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b bg-amber-500/10 px-4 py-2 text-[13px]">
      <MessageSquareOff className="size-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
      <p className="text-foreground min-w-0 flex-1 basis-60"><strong className="font-semibold">{t('barTitle')}</strong> {t('barBody')} <span className="text-muted-foreground"><ChangedBy settings={tools.settings} /></span></p>
      <span className="flex flex-wrap items-center gap-2">
        <Link href="/automation/keywords" className={buttonVariants({ variant: 'ghost' })}>{t('openKeywords')}</Link>
        {admin && <Button variant="outline" focusableWhenDisabled className="aria-disabled:opacity-50" disabled={busy}
          onClick={() => { const box = place.current; void save(true).then((saved) => { if (saved) box?.focus(); }); }}>{t('turnOn')}</Button>}
      </span>
    </div>
  );
}
