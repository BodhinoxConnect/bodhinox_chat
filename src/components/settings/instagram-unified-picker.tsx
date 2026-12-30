'use client';

/**
 * Settings > Instagram: the account choice after Instagram API with Unified Login,
 * shown only when the callback came back with ?instagram_unified=select (the person
 * shared more than one Instagram account). Lists the shared accounts from the sealed
 * server cookie (ids and usernames only) and connects the chosen one. Its own
 * settings group with Connect as the one primary action, like the Facebook Page
 * choice. No token ever reaches the browser.
 *
 * With `multi` (IG_MULTI_CONNECT_ENABLED) every account has a checkbox, one press
 * connects the ticked ones, and each row then says Connected or why not. Rows that
 * can be tried again stay ticked; once none is left the sign-in is used up, and only
 * the rows with an outcome stay.
 */

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { PageLoading } from '@/components/ui/page-loading';
import { RETRYABLE_CONNECT_CODES } from '@/lib/instagram/errors';
import { SettingsBlock, SettingsGroup } from './settings-row';

interface Choice { instagramUserId: string; username: string | null }
interface Outcome { instagramUserId: string; ok: boolean; code?: string }

const choiceName = (choice: Choice) => (choice.username ? `@${choice.username}` : choice.instagramUserId);
const canRetry = (outcome: Outcome) => !outcome.ok && RETRYABLE_CONNECT_CODES.has(outcome.code ?? '');

/** API error code -> Settings.instagram.unified.errors key (anything else is a generic failure). */
export const UNIFIED_PICK_ERROR_KEYS: Record<string, 'expired' | 'alreadyConnected' | 'planLimit'> = {
  state_mismatch: 'expired',
  account_in_use: 'alreadyConnected',
  limit_reached: 'planLimit',
  feature_unavailable: 'planLimit',
};

export function InstagramUnifiedPicker({ onConnected, multi = false }: { onConnected: () => void; multi?: boolean }) {
  const t = useTranslations('Settings.instagram.unified');
  const tCard = useTranslations('Settings.instagram');
  const [busy, setBusy] = useState<string | null>('load');
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [ticked, setTicked] = useState<string[]>([]);
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);

  const fail = useCallback((code: unknown) => {
    const key = typeof code === 'string' ? UNIFIED_PICK_ERROR_KEYS[code] : undefined;
    toast.error(t(`errors.${key ?? 'failed'}`));
  }, [t]);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const { ok, json } = await instagramCall('/api/instagram/unified/accounts', jsonInit('POST', {}));
        if (!live) return;
        if (!ok) {
          fail(json.error);
          setChoices([]);
          return;
        }
        const accounts = Array.isArray(json.accounts) ? (json.accounts as Choice[]) : [];
        setChoices(accounts);
        setPicked(accounts[0]?.instagramUserId ?? null);
      } catch {
        if (live) { fail(null); setChoices([]); }
      } finally {
        if (live) setBusy(null);
      }
    })();
    return () => { live = false; };
  }, [fail]);

  const connect = async (choice: Choice) => {
    setBusy(`connect:${choice.instagramUserId}`);
    try {
      const { ok, json } = await instagramCall('/api/instagram/unified/connect', jsonInit('POST', { instagramUserId: choice.instagramUserId }));
      if (!ok) return fail(json.error);
      toast.success(t('connected'));
      setDone(true);
      onConnected();
    } catch {
      fail(null);
    } finally {
      setBusy(null);
    }
  };

  const connectTicked = async () => {
    setBusy('connect');
    try {
      const { ok, json } = await instagramCall('/api/instagram/unified/connect', jsonInit('POST', { instagramUserIds: ticked }));
      if (!ok || !Array.isArray(json.results)) return fail(json.error);
      const now = json.results as Outcome[];
      setOutcomes((before) => [...before.filter((o) => !now.some((n) => n.instagramUserId === o.instagramUserId)), ...now]);
      setTicked(now.filter(canRetry).map((o) => o.instagramUserId));
      setDone(!now.some(canRetry));
    } catch {
      fail(null);
    } finally {
      setBusy(null);
      // Also without an answer: some accounts may be connected by now.
      onConnected();
    }
  };

  if (multi) {
    const outcomeText = (outcome: Outcome) => {
      if (outcome.ok) return tCard('statusActive');
      if (outcome.code === 'not_tried') return t('errors.notTried');
      if (outcome.code === 'instagram_token_invalid') return t('errors.expired');
      return t(`errors.${UNIFIED_PICK_ERROR_KEYS[outcome.code ?? ''] ?? 'failed'}`);
    };
    const rows = (choices ?? []).map((choice) => ({ choice, outcome: outcomes.find((o) => o.instagramUserId === choice.instagramUserId) }));
    return (
      <SettingsGroup
        title={t('multiTitle')}
        action={rows.length > 0 && !done ? (
          <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void connectTicked()} disabled={!!busy || ticked.length === 0}>
            {busy === 'connect' && <Loader2 className="size-3.5 animate-spin" />}
            {t('multiConnect', { count: ticked.length })}
          </Button>
        ) : undefined}
      >
        <GroupedListRow
          title={<span role="status">
            {busy === 'connect' ? t('multiConnecting')
              : outcomes.length > 0 ? t('multiDone', { connected: outcomes.filter((o) => o.ok).length, total: outcomes.length })
                : t('multiHelp')}
          </span>}
          className="text-subhead [&_.truncate]:whitespace-normal"
        />
        {busy === 'load' && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}
        {choices?.length === 0 && (
          <GroupedListRow title={<span className="text-muted-foreground">{t('noAccounts')}</span>} className="[&_.truncate]:whitespace-normal" />
        )}
        {rows.filter(({ outcome }) => outcome || !done).map(({ choice, outcome }) => {
          const id = `ig-pick-${choice.instagramUserId}`;
          return (
            <GroupedListRow
              key={choice.instagramUserId}
              leading={
                <Checkbox
                  id={id}
                  aria-describedby={outcome ? `${id}-outcome` : undefined}
                  checked={outcome?.ok === true || ticked.includes(choice.instagramUserId)}
                  disabled={!!busy || done || (outcome !== undefined && !canRetry(outcome))}
                  onCheckedChange={(on) => setTicked((before) => (on
                    ? [...before, choice.instagramUserId] : before.filter((x) => x !== choice.instagramUserId)))}
                />
              }
              // The label covers the whole row, so the row is the touch target.
              title={<label htmlFor={id} className="after:absolute after:inset-0">{choiceName(choice)}</label>}
              subtitle={outcome && <span id={`${id}-outcome`}>{outcomeText(outcome)}</span>}
              className="[&_.truncate]:whitespace-normal"
            />
          );
        })}
      </SettingsGroup>
    );
  }

  if (done) return null;
  const chosen = choices?.find((c) => c.instagramUserId === picked) ?? null;
  return (
    <SettingsGroup
      title={t('selectTitle')}
      action={chosen ? (
        <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => void connect(chosen)} disabled={!!busy}>
          {busy === `connect:${chosen.instagramUserId}` && <Loader2 className="size-3.5 animate-spin" />}
          {t('connect')}
        </Button>
      ) : undefined}
    >
      <GroupedListRow title={t('selectHelp')} className="text-subhead [&_.truncate]:whitespace-normal" />
      {busy === 'load' && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}
      {choices?.length === 0 && (
        <GroupedListRow title={<span className="text-muted-foreground">{t('noAccounts')}</span>} className="[&_.truncate]:whitespace-normal" />
      )}
      {choices?.map((choice) => (
        <GroupedListRow
          key={choice.instagramUserId}
          title={choiceName(choice)}
          selected={choice.instagramUserId === picked}
          onClick={() => setPicked(choice.instagramUserId)}
        />
      ))}
    </SettingsGroup>
  );
}
