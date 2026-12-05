'use client';

// Console: AI keys and models (super_admin only, permission 'ai_settings'). The platform's own chat and
// embedding provider, model and key. A key is write-only: the page shows only whether one is set and
// its last 4 characters. Test runs one tiny real call without saving; Save tests first and keeps a
// replaced key working for the hours chosen. Every save needs a reason and is audited.

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PasswordInput } from '@/components/ui/password-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type { PlatformAiKind, PlatformAiProvider, PlatformAiSettingsView } from '@/lib/platform/ai';
import { platformApi, useErrorText, usePlatformData } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleError, ConsolePageHeader, ConsoleSection, NoticeMessage, StatusPill, type Notice,
} from '../../_components/console-ui';

type Data = { settings: PlatformAiSettingsView[]; envFallback: Record<PlatformAiKind, boolean> };

const KINDS: PlatformAiKind[] = ['chat', 'embedding'];
const PROVIDERS: Record<PlatformAiKind, PlatformAiProvider[]> = { chat: ['openai', 'anthropic', 'openai_compatible'], embedding: ['openai', 'openai_compatible'] };
const KEEP_HOURS = [0, 1, 24, 72, 168] as const;
const ERRORS = ['invalid', 'invalid_ai_settings', 'ai_key_required', 'reason_required', 'rate_limited', 'ai_test_invalid_key', 'ai_test_rate_limited',
  'ai_test_timeout', 'ai_test_network', 'ai_test_blocked_url', 'ai_test_invalid_base_url', 'ai_test_embedding_dimensions', 'ai_test_ai_disabled',
  'ai_test_provider_error', 'ai_test_failed'] as const;
const DEFAULT_MODEL: Record<PlatformAiKind, string> = { chat: '', embedding: 'text-embedding-3-small' };

function draftOf(kind: PlatformAiKind, row: PlatformAiSettingsView | undefined) {
  return { provider: row?.provider ?? 'openai' as PlatformAiProvider, model: row?.model ?? DEFAULT_MODEL[kind], baseUrl: row?.baseUrl ?? '',
    apiKey: '', on: row ? row.status === 'active' : true, keepHours: 24 as number, reason: '' };
}

function KindCard({ kind, row, envFallback, onSaved }: {
  kind: PlatformAiKind; row: PlatformAiSettingsView | undefined; envFallback: boolean; onSaved: (row: PlatformAiSettingsView) => void;
}) {
  const t = useTranslations('Platform.ai');
  const errorText = useErrorText();
  const [draft, setDraft] = useState(() => draftOf(kind, row));
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const set = <K extends keyof ReturnType<typeof draftOf>>(key: K, value: ReturnType<typeof draftOf>[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setNotice(null);
  };

  const compatible = draft.provider === 'openai_compatible';
  const target = () => ({ kind, provider: draft.provider, model: draft.model.trim(), baseUrl: compatible ? draft.baseUrl.trim() : null,
    apiKey: draft.apiKey.trim() || null });
  const sameEndpoint = !!row && row.provider === draft.provider && (row.baseUrl ?? '') === (compatible ? draft.baseUrl.trim() : '');
  const hasKey = !!draft.apiKey.trim() || (sameEndpoint && !!row?.keySet);
  const ready = !!draft.model.trim() && (!compatible || !!draft.baseUrl.trim());
  const canSave = ready && draft.reason.trim().length >= 10 && (!draft.on || hasKey);
  const fail = (e: unknown) => setNotice({ text: errorText(e, ERRORS, (code) => t(`errors.${code}`)), error: true });

  async function test() {
    setBusy('test');
    setNotice(null);
    try {
      await platformApi('/api/platform/ai/test', { body: target() });
      setNotice({ text: t('testOk') });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!canSave) return;
    setBusy('save');
    setNotice(null);
    try {
      const result = await platformApi<{ changed: boolean; settings: PlatformAiSettingsView }>('/api/platform/ai', {
        method: 'PUT', body: { ...target(), status: draft.on ? 'active' : 'disabled', keepPreviousHours: draft.keepHours, reason: draft.reason.trim() },
      });
      onSaved(result.settings);
      setDraft(draftOf(kind, result.settings));
      setNotice({ text: result.changed ? t('saved') : t('unchanged') });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  }

  const keyLine = row?.keySet && row.keyHint ? t('keySet', { hint: row.keyHint }) : !row && envFallback ? t('keyEnv') : t('keyNone');
  const id = (field: string) => `ai-${kind}-${field}`;

  return (
    <ConsoleSection title={t(`kinds.${kind}.title`)} description={t(`kinds.${kind}.help`)} testId={`platform-ai-${kind}`}
      action={row ? <StatusPill tone={row.status === 'active' ? 'green' : 'neutral'}>{t(`status.${row.status}`)}</StatusPill> : null}>
      <form onSubmit={save} className="flex flex-col gap-4">
        <div className="bg-muted/40 rounded-xl px-4 py-3 text-sm" data-testid={`platform-ai-${kind}-key`}>
          <p className="text-foreground font-medium">{keyLine}</p>
          {row?.previousKeyHint && row.previousKeyExpiresAt && (
            <p className="text-footnote text-muted-foreground mt-0.5">
              {t('previousKey', { hint: row.previousKeyHint })} <ConsoleDate value={row.previousKeyExpiresAt} time />
            </p>
          )}
          {row && (
            <p className="text-footnote text-muted-foreground mt-0.5">
              {t('lastChanged', { email: row.updatedBy })} <ConsoleDate value={row.updatedAt} time />
            </p>
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={id('provider')}>{t('fields.provider')}</Label>
            <Select value={draft.provider} onValueChange={(v) => { if (v) set('provider', v as PlatformAiProvider); }}>
              <SelectTrigger id={id('provider')} className="min-h-11 w-full sm:min-h-9">
                <SelectValue>{(v: string | null) => (v ? t(`providers.${v}`) : '')}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {PROVIDERS[kind].map((p) => <SelectItem key={p} value={p}>{t(`providers.${p}`)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={id('model')}>{t('fields.model')}</Label>
            <Input id={id('model')} required maxLength={200} autoComplete="off" spellCheck={false} value={draft.model}
              placeholder={kind === 'chat' ? 'gpt-4o-mini' : 'text-embedding-3-small'} onChange={(e) => set('model', e.target.value)} />
          </div>
        </div>
        {compatible && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={id('base-url')}>{t('fields.baseUrl')}</Label>
            <Input id={id('base-url')} type="url" inputMode="url" maxLength={500} placeholder="https://openrouter.ai/api/v1" value={draft.baseUrl}
              onChange={(e) => set('baseUrl', e.target.value)} />
            <p className="text-footnote text-muted-foreground">{t('baseUrlHelp')}</p>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={id('key')}>{t('fields.newKey')}</Label>
          <PasswordInput id={id('key')} autoComplete="off" maxLength={4096} value={draft.apiKey}
            placeholder={sameEndpoint && row?.keySet ? t('keepKey') : ''} onChange={(e) => set('apiKey', e.target.value)} />
          <p className="text-footnote text-muted-foreground">{sameEndpoint || !row ? t('keyHelp') : t('keyNeededHelp')}</p>
        </div>
        {draft.apiKey.trim() && row?.keySet && sameEndpoint && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={id('keep')}>{t('fields.keepPrevious')}</Label>
            <Select value={String(draft.keepHours)} onValueChange={(v) => { if (v) set('keepHours', Number(v)); }}>
              <SelectTrigger id={id('keep')} className="min-h-11 w-full sm:min-h-9 sm:max-w-xs">
                <SelectValue>{(v: string | null) => (v ? t(`keep.${v}`) : '')}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {KEEP_HOURS.map((h) => <SelectItem key={h} value={String(h)}>{t(`keep.${h}`)}</SelectItem>)}
              </SelectContent>
            </Select>
            <p className="text-footnote text-muted-foreground">{t('keepHelp')}</p>
          </div>
        )}
        <label className="flex min-h-11 items-center justify-between gap-3 text-sm">
          <span>
            <span className="font-medium">{t('fields.on')}</span>
            <span className="text-footnote text-muted-foreground block">{t('onHelp')}</span>
          </span>
          <Switch checked={draft.on} onCheckedChange={(checked) => set('on', checked === true)} />
        </label>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={id('reason')}>{t('fields.reason')}</Label>
          <Textarea id={id('reason')} minLength={10} maxLength={500} value={draft.reason} onChange={(e) => set('reason', e.target.value)} />
          {draft.reason.trim().length < 10 && <p className="text-footnote text-muted-foreground">{t('reasonHelp')}</p>}
        </div>
        <NoticeMessage notice={notice} />
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={busy !== null || !ready || !hasKey} onClick={() => void test()}>
            {busy === 'test' ? t('testing') : t('test')}
          </Button>
          <Button type="submit" disabled={busy !== null || !canSave}>{busy === 'save' ? t('saving') : t('save')}</Button>
        </div>
      </form>
    </ConsoleSection>
  );
}

function AiContent() {
  const t = useTranslations('Platform.ai');
  const { data, error, retry, setData } = usePlatformData<Data>('/api/platform/ai');
  const saved = (row: PlatformAiSettingsView) =>
    data && setData({ ...data, settings: [...data.settings.filter((s) => s.kind !== row.kind), row] });
  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} /> : null}
      {!data && !error && <CardSkeleton count={2} />}
      {data && (
        <div className="grid items-start gap-6 xl:grid-cols-2">
          {KINDS.map((kind) => (
            <KindCard key={kind} kind={kind} row={data.settings.find((s) => s.kind === kind)} envFallback={data.envFallback[kind]} onSaved={saved} />
          ))}
        </div>
      )}
    </div>
  );
}

export default function PlatformAiPage() {
  return <PlatformPermissionGate permission="ai_settings"><AiContent /></PlatformPermissionGate>;
}
