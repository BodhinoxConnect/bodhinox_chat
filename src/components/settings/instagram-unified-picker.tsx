'use client';

/**
 * Settings > Instagram: the account choice after Instagram API with Unified Login,
 * shown only when the callback came back with ?instagram_unified=select (the person
 * shared more than one Instagram account). Lists the shared accounts from the sealed
 * server cookie (ids and usernames only) and connects the chosen one. Its own
 * settings group with Connect as the one primary action, like the Facebook Page
 * choice. No token ever reaches the browser.
 */

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { Button } from '@/components/ui/button';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { PageLoading } from '@/components/ui/page-loading';
import { SettingsBlock, SettingsGroup } from './settings-row';

interface Choice { instagramUserId: string; username: string | null }

/** API error code -> Settings.instagram.unified.errors key (anything else is a generic failure). */
export const UNIFIED_PICK_ERROR_KEYS: Record<string, 'expired' | 'alreadyConnected' | 'planLimit'> = {
  state_mismatch: 'expired',
  account_in_use: 'alreadyConnected',
  limit_reached: 'planLimit',
  feature_unavailable: 'planLimit',
};

export function InstagramUnifiedPicker({ onConnected }: { onConnected: () => void }) {
  const t = useTranslations('Settings.instagram.unified');
  const [busy, setBusy] = useState<string | null>('load');
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [done, setDone] = useState(false);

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
          title={choice.username ? `@${choice.username}` : choice.instagramUserId}
          selected={choice.instagramUserId === picked}
          onClick={() => setPicked(choice.instagramUserId)}
        />
      ))}
    </SettingsGroup>
  );
}
