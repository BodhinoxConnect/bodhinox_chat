'use client';

/**
 * Settings › Channels › WhatsApp / Instagram: the words that opt a contact out
 * of marketing (STOP) and back in (START).
 *
 * v1.1-h: while WHATSAPP_CONSENT_SETTINGS_ENABLED is on, GET
 * /api/account/consent-settings answers and the WhatsApp tab becomes a form
 * (own words, one reply each way, the Resubscribe button, STOP and START on
 * every channel), saved by admins. Switched off (404) or unreachable, WhatsApp
 * shows the built-in set read-only.
 * Instagram adds the workspace's own words (GET /api/instagram/consent-settings);
 * they are edited on the Instagram subscription page, which this card links to.
 * Only the every-channel switch is added here.
 */

import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useCan } from '@/hooks/use-can';
import { authFetch } from '@/lib/auth/client';
import { BUILT_IN_OPT_IN, BUILT_IN_OPT_OUT } from '@/lib/contacts/consent';
import type { WhatsAppConsentSettings } from '@/lib/contacts/consent-settings';
import { channelPath } from '@/lib/channels/routes';
import type { Channel } from '@/types';
import { KeywordEditor } from './consent-keyword-editor';
import { ConsentPolicySection } from './consent-policy-section';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsRow, SettingsSwitchRow } from './settings-row';

type Words = { optOut: string[]; optIn: string[] };

/** GET/PUT /api/account/consent-settings. */
export interface ConsentSettingsData {
  settings: WhatsAppConsentSettings;
  limits: { reply_chars: number; label_chars: number };
  default_label: string;
  channels: { instagram: boolean; messenger: boolean };
}

const ERROR_KEYS: Record<string, string> = {
  invalid_keywords: 'invalidKeywords', invalid_reply: 'invalidReply', invalid_button: 'invalidButton',
};

function WordRow({ label, builtIn, own }: { label: string; builtIn: readonly string[]; own: readonly string[] }) {
  return (
    <div className={`${SETTINGS_ROW_HAIRLINE} @container`}>
    <div className="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-start sm:gap-4 @2xl:gap-6 @2xl:py-5">
      <span className="w-40 shrink-0 pt-0.5 text-sm font-medium text-foreground @2xl:w-[calc(30%-0.9rem)] @2xl:text-base">{label}</span>
      <ul className="flex min-w-0 flex-1 flex-wrap gap-1.5">
        {builtIn.map((word) => (
          <li key={`b-${word}`} className="rounded-full bg-muted px-2.5 py-0.5 font-mono text-xs text-muted-foreground">{word}</li>
        ))}
        {own.map((word) => (
          <li key={`o-${word}`} className="rounded-full bg-primary-soft px-2.5 py-0.5 font-mono text-xs text-[color-mix(in_srgb,var(--primary)_70%,black)] dark:text-primary">{word}</li>
        ))}
      </ul>
    </div>
    </div>
  );
}

/** The settings being edited and their save; shared by the WhatsApp form and the Instagram switch. */
function useConsentForm(data: ConsentSettingsData) {
  const t = useTranslations('SettingsRedesign.consentKeywords');
  const canEdit = useCan('edit-settings', 'contacts');
  const [form, setForm] = useState(data.settings);
  const [saving, setSaving] = useState(false);
  const save = async (next: WhatsAppConsentSettings | (() => Promise<WhatsAppConsentSettings>)): Promise<boolean> => {
    setSaving(true);
    try {
      const settings = typeof next === 'function' ? await next() : next;
      const res = await authFetch('/api/account/consent-settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        // Not shown here, so not sent: PUT keeps them, and this page's copy could undo a change made elsewhere (S10b).
        body: JSON.stringify({ ...settings, marketing_enabled: undefined, api_opt_out_enabled: undefined }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(t(ERROR_KEYS[json?.code] ?? 'saveFailed'));
        return false;
      }
      setForm(json.settings);
      toast.success(t('saved'));
      return true;
    } catch {
      toast.error(t('saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  };
  return { t, canEdit, form, setForm, saving, save, editable: canEdit && !saving };
}

function AllChannelsRow({ checked, messenger, disabled, onChange }: { checked: boolean; messenger: boolean; disabled: boolean; onChange: (on: boolean) => void }) {
  const t = useTranslations('SettingsRedesign.consentKeywords');
  return (
    <SettingsSwitchRow title={t('allChannels')} description={t(messenger ? 'allChannelsMessengerHelp' : 'allChannelsHelp')}
      control={<Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={t('allChannels')} />} />
  );
}

/** The WhatsApp form. Members see the values; admins and owners change them. */
export function WhatsAppConsentForm({ data, className = 'mt-10' }: { data: ConsentSettingsData; className?: string }) {
  const { t, canEdit, form, setForm, saving, save, editable } = useConsentForm(data);
  const set = (patch: Partial<WhatsAppConsentSettings>) => setForm((current) => ({ ...current, ...patch }));
  const hasOptOutReply = Boolean(form.opt_out_reply?.trim());
  const button = hasOptOutReply && form.resubscribe_button;

  const replyField = (id: string, key: 'opt_out_reply' | 'opt_in_reply', label: string, suggested: string, showHelp = false) => (
    <SettingsBlock className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label htmlFor={id}>{label}</Label>
        {canEdit && (
          <Button type="button" variant="ghost" size="sm" className="min-h-11 sm:min-h-8" disabled={!editable}
            onClick={() => set({ [key]: suggested })}>{t('useSuggested')}</Button>
        )}
      </div>
      <Textarea id={id} value={form[key] ?? ''} disabled={!editable} maxLength={data.limits.reply_chars} rows={3}
        onChange={(e) => set({ [key]: e.target.value === '' ? null : e.target.value })} />
      {showHelp && <p className="text-xs text-muted-foreground">{t('replyHelp')}</p>}
    </SettingsBlock>
  );

  return (
    <SettingsGroup id="consent-keywords" className={className} title={t('title')} footer={t('whatsappNoteEditable')}>
      <SettingsBlock>
        <KeywordEditor id="wa-opt-out-words" label={t('ownOptOut')} words={form.opt_out_keywords} disabled={!editable}
          builtInText={t('builtInWords', { words: BUILT_IN_OPT_OUT.join(', ') })} helpText={t('keywordsHelp')}
          onChange={(words) => set({ opt_out_keywords: words })} />
      </SettingsBlock>
      {replyField('wa-opt-out-reply', 'opt_out_reply', t('optOutReply'), t('suggestedOptOut'), true)}
      <SettingsSwitchRow title={t('resubscribeButton')} description={t('resubscribeButtonHelp')}
        control={<Switch checked={button} disabled={!editable || !hasOptOutReply} aria-label={t('resubscribeButton')}
          onCheckedChange={(on) => set({ resubscribe_button: on })} />} />
      {button && (
        <SettingsRow label={t('resubscribeLabel')} htmlFor="wa-resubscribe-label">
          <Input id="wa-resubscribe-label" value={form.resubscribe_label ?? ''} maxLength={data.limits.label_chars}
            placeholder={data.default_label} disabled={!editable}
            onChange={(e) => set({ resubscribe_label: e.target.value === '' ? null : e.target.value })} />
        </SettingsRow>
      )}
      <SettingsBlock>
        <KeywordEditor id="wa-opt-in-words" label={t('ownOptIn')} words={form.opt_in_keywords} disabled={!editable}
          builtInText={t('builtInWords', { words: BUILT_IN_OPT_IN.join(', ') })}
          onChange={(words) => set({ opt_in_keywords: words })} />
      </SettingsBlock>
      {replyField('wa-opt-in-reply', 'opt_in_reply', t('optInReply'), t('suggestedOptIn'))}
      {(data.channels.instagram || data.channels.messenger) && (
        <AllChannelsRow checked={form.all_channels} messenger={data.channels.messenger} disabled={!editable} onChange={(on) => set({ all_channels: on })} />
      )}
      <SettingsBlock>
        {canEdit ? (
          <div className="flex justify-end">
            {/* Clearing the opt-out reply turns the button off with it: there is nothing to attach it to. */}
            <Button type="button" className="min-h-11 sm:min-h-9" disabled={!editable}
              onClick={() => void save({ ...form, resubscribe_button: button })}>
              {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden />} {t('save')}
            </Button>
          </div>
        ) : <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>}
      </SettingsBlock>
    </SettingsGroup>
  );
}

/**
 * The saved settings as they are now, with the every-channel flag changed. PUT replaces every field, so the copy
 * this page loaded earlier could undo words or replies another admin saved since.
 */
export async function latestWithAllChannels(on: boolean): Promise<WhatsAppConsentSettings> {
  const res = await authFetch('/api/account/consent-settings', { cache: 'no-store' });
  if (!res.ok) throw new Error('Consent settings could not be read');
  return { ...((await res.json()) as ConsentSettingsData).settings, all_channels: on };
}

/** The every-channel switch on the Instagram tab; it saves at once and leaves the WhatsApp settings as saved. */
export function InstagramAllChannels({ data }: { data: ConsentSettingsData }) {
  const { form, setForm, save, editable } = useConsentForm(data);
  return (
    <AllChannelsRow checked={form.all_channels} messenger={data.channels.messenger} disabled={!editable} onChange={(on) => {
      const before = form;
      setForm({ ...form, all_channels: on });
      void save(() => latestWithAllChannels(on)).then((saved) => { if (!saved) setForm(before); });
    }} />
  );
}

/** The card; on WhatsApp it also gets the opt-out strength (v1.1-i, nothing while that switch is off) unless
 *  `withPolicy` is false, where the page shows that part on its own (the WhatsApp page's Advanced tab). */
export function ConsentKeywordsCard({ channel, className = 'mt-10', withPolicy = true }: { channel: Channel; className?: string; withPolicy?: boolean }) {
  return (
    <>
      <KeywordsCard channel={channel} className={className} />
      {channel === 'whatsapp' && withPolicy && <ConsentPolicySection />}
    </>
  );
}

function KeywordsCard({ channel, className }: { channel: Channel; className: string }) {
  const t = useTranslations('SettingsRedesign.consentKeywords');
  const [own, setOwn] = useState<Words>({ optOut: [], optIn: [] });
  const [data, setData] = useState<ConsentSettingsData | null>(null);

  // Instagram's own words; on failure (or Instagram off) the built-in set still shows.
  useEffect(() => {
    if (channel !== 'instagram') return;
    let live = true;
    authFetch('/api/instagram/consent-settings', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        const s = json?.settings;
        if (!live || !s) return;
        setOwn({
          optOut: Array.isArray(s.opt_out_keywords) ? s.opt_out_keywords : [],
          optIn: Array.isArray(s.opt_in_keywords) ? s.opt_in_keywords : [],
        });
      })
      .catch(() => {});
    return () => { live = false; };
  }, [channel]);

  // v1.1-h settings; 404 while the switch is off, and the read-only view stays.
  useEffect(() => {
    let live = true;
    authFetch('/api/account/consent-settings', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => { if (live && json?.settings) setData(json); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  if (channel === 'whatsapp' && data) return <WhatsAppConsentForm data={data} className={className} />;
  return (
    <SettingsGroup id="consent-keywords" className={className} title={t('title')} footer={t(channel === 'instagram' ? 'instagramNote' : 'whatsappNote')}>
      <WordRow label={t('optOut')} builtIn={BUILT_IN_OPT_OUT} own={own.optOut} />
      <WordRow label={t('optIn')} builtIn={BUILT_IN_OPT_IN} own={own.optIn} />
      {channel === 'instagram' && (
        <GroupedListRow href={channelPath('instagram', 'subscription')} title={t('edit')} chevron />
      )}
      {channel === 'instagram' && data?.channels.instagram && <InstagramAllChannels data={data} />}
    </SettingsGroup>
  );
}
