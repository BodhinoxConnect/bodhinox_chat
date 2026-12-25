'use client';

/**
 * Settings > WhatsApp: the access-token path, for businesses that manage their own Meta app. The form
 * saves a number's ids, token, verify token and two-step PIN (POST /api/whatsapp/config checks them with
 * Meta and encrypts the token), and shows the webhook address and Meta's setup steps. The page mounts it
 * on the Advanced tab, or under the numbers list while a number is being added this way, keyed by what it
 * edits so the fields start fresh. Stored tokens never reach the browser: a mask stands in for them.
 */

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Copy, ExternalLink, Eye, EyeOff, Loader2 } from 'lucide-react';

import { authFetch } from '@/lib/auth/client';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { WhatsAppConfig as WhatsAppConfigType } from '@/types';
import { SettingsBlock, SettingsGroup, SettingsRow } from '../settings-row';
import type { MetaErrorMeta } from './meta-error-details';

const MASKED_TOKEN = '••••••••••••••••';
// Meta ids are decimal digit strings — mirrors the server-side check in
// POST /api/whatsapp/config so the obvious paste mistakes get a named
// field before a round-trip.
const META_ID_RE = /^\d+$/;

export type MetaFailure = { message: string; meta: MetaErrorMeta | null };

/** The answer of GET /api/whatsapp/config (the health check with Meta). */
export interface WhatsAppHealth {
  connected?: boolean;
  needs_reset?: boolean;
  reason?: string;
  message?: string;
  meta?: MetaErrorMeta | null;
  waba_subscription?: { checked: boolean; subscribed: boolean | null; app_id_match: boolean | null; error?: string } | null;
}

export function TokenConnectForm({ config, editingName, onSaveFailure, onSaved, onTested, onCancel }: {
  /** The number to edit, or null to connect another one. */
  config: WhatsAppConfigType | null;
  /** The edited number's name, when the workspace has several. */
  editingName?: string;
  /** Why the last save failed, or null once one worked; the page shows it, because it reloads after a save. */
  onSaveFailure: (failure: MetaFailure | null) => void;
  /** Saved: reload the numbers and show this one. */
  onSaved: (id: string | null) => Promise<void>;
  /** Test connection answered (null: it could not be reached). */
  onTested: (health: WhatsAppHealth | null) => void;
  onCancel?: () => void;
}) {
  const t = useTranslations('Settings.whatsapp');
  const tn = useTranslations('whatsappNumbers');
  const adding = config === null;
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [phoneNumberId, setPhoneNumberId] = useState(config?.phone_number_id ?? '');
  const [wabaId, setWabaId] = useState(config?.waba_id ?? '');
  const [accessToken, setAccessToken] = useState(config ? MASKED_TOKEN : '');
  // Same treatment as the access token: a mask says that one is stored.
  const [verifyToken, setVerifyToken] = useState(config?.verify_token ? MASKED_TOKEN : '');
  const [pin, setPin] = useState('');
  const [tokenEdited, setTokenEdited] = useState(false);
  const [verifyEdited, setVerifyEdited] = useState(false);

  const webhookUrl = typeof window !== 'undefined' ? `${window.location.origin}/api/whatsapp/webhook` : '';
  function handleCopyWebhookUrl() {
    navigator.clipboard.writeText(webhookUrl);
    toast.success(t('webhookCopied'));
  }

  async function handleSave() {
    if (!phoneNumberId.trim()) {
      toast.error(t('phoneNumberIdRequired'));
      return;
    }
    if (!META_ID_RE.test(phoneNumberId.trim())) {
      toast.error(t('phoneNumberIdNotNumeric'));
      return;
    }
    if (wabaId.trim() && !META_ID_RE.test(wabaId.trim())) {
      toast.error(t('wabaIdNotNumeric'));
      return;
    }
    if (!config && (!accessToken.trim() || !tokenEdited)) {
      toast.error(t('accessTokenRequired'));
      return;
    }

    try {
      setSaving(true);

      // Always POST through the API — it verifies with Meta and encrypts
      // the access_token server-side with ENCRYPTION_KEY. Skipping this
      // and writing direct to the database stores the token in plaintext,
      // which then fails decryption on every subsequent health check.
      const payload: Record<string, unknown> = {
        phone_number_id: phoneNumberId.trim(),
        waba_id: wabaId.trim() || null,
        // Only sent when the user actually typed one. Left out otherwise
        // (undefined is dropped from the JSON body) so the server keeps the
        // stored token instead of nulling it — see resolveVerifyTokenForSave.
        ...(verifyEdited &&
        verifyToken.trim() &&
        verifyToken.trim() !== MASKED_TOKEN
          ? { verify_token: verifyToken.trim() }
          : {}),
        // Optional — only sent when the user filled it in. The server
        // requires it on first save or when changing numbers; for a
        // simple token rotation, leaving it blank skips re-register.
        pin: pin.trim() || null,
      };

      if (tokenEdited && accessToken !== MASKED_TOKEN && accessToken.trim()) {
        payload.access_token = accessToken.trim();
      } else if (config) {
        // Existing config — reuse stored encrypted token by decrypting on the
        // server. But our POST handler requires an access_token to verify
        // with Meta. If the user didn't change the token, we need to signal
        // that. Simplest: require token re-entry if they're updating.
        toast.error(t('reenterAccessToken'));
        setSaving(false);
        return;
      }

      const res = await authFetch('/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await res.json();

      if (!res.ok) {
        // The route names the failing step and which field to check
        // (issue #505). Keep the details on screen — a toast is too
        // short-lived to copy a trace id out of.
        onSaveFailure({
          message: data.error || t('saveFailed'),
          meta: data.meta ?? null,
        });
        toast.error(data.error || t('saveFailed'), { duration: 10000 });
        setSaving(false);
        return;
      }
      onSaveFailure(null);

      // The route now returns a structured outcome:
      //   * registered=true   → number is live, events will flow
      //   * registered=false  → credentials saved but /register
      //                         failed; UI shows the specific error
      //                         and a retry path. registration_error
      //                         is human-readable from Meta.
      if (data.registered === false && data.registration_error) {
        onSaveFailure({
          message: t('savedButRegistrationFailed', {
            error: data.registration_error,
          }),
          meta: data.meta ?? null,
        });
        toast.error(
          t('savedButRegistrationFailed', { error: data.registration_error }),
          { duration: 12000 }
        );
      } else if (data.registration_skipped) {
        // Credentials saved + verified, but /register was skipped
        // because no PIN was supplied (e.g. a Meta test number).
        // Don't claim the number is "Live" — point at the
        // Registration status banner instead.
        toast.success(t('savedRegistrationSkipped'), { duration: 10000 });
        setPin('');
      } else {
        toast.success(
          data.phone_info?.verified_name
            ? t('liveWithName', { name: data.phone_info.verified_name })
            : t('connectedGeneric')
        );
        // Clear the PIN so subsequent saves don't accidentally
        // re-register (which would void the active subscription if
        // the PIN became stale).
        setPin('');
      }

      await onSaved(data.number_id ?? config?.id ?? null);
    } catch (err) {
      console.error('Save error:', err);
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    try {
      setTesting(true);
      const res = await authFetch(
        `/api/whatsapp/config${config ? `?id=${encodeURIComponent(config.id)}` : ''}`,
        { method: 'GET' }
      );
      const payload = await res.json();
      onTested(payload);
      if (payload.connected) {
        toast.success(
          payload.phone_info?.verified_name
            ? t('connectedTo', { name: payload.phone_info.verified_name })
            : t('apiConnectionOk')
        );
      } else if (payload.reason === 'disconnected') {
        // Not a failure: an admin disconnected it. Say how to bring it back.
        toast.info(t('numberDisconnectedHint', { action: tn('chooser.addNumber') }), { duration: 10000 });
      } else {
        toast.error(payload.message || t('apiConnectionFailed'), { duration: 10000 });
      }
    } catch (err) {
      console.error('Test connection error:', err);
      onTested(null);
      toast.error(t('connectionTestFailed'));
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="space-y-6" data-testid="whatsapp-token-form">
      <SettingsGroup
        title={adding ? tn('settings.addingTitle') : editingName ? tn('settings.editing', { name: editingName }) : t('apiCredentialsTitle')}
        footer={adding ? tn('settings.addingDesc') : t('apiCredentialsDesc')}
      >
        <SettingsRow label={t('phoneNumberId')} htmlFor="wa-phone-number-id" hint={config ? tn('settings.phoneLocked') : undefined}>
          <Input
            id="wa-phone-number-id"
            placeholder={t('phoneNumberIdPlaceholder')}
            value={phoneNumberId}
            // A saved number keeps its id: a different id is another
            // number, connected through "Add number manually".
            readOnly={Boolean(config)}
            onChange={(e) => setPhoneNumberId(e.target.value)}
            className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
          />
        </SettingsRow>

        <SettingsRow label={t('wabaId')} htmlFor="wa-waba-id">
          <Input
            id="wa-waba-id"
            placeholder={t('wabaIdPlaceholder')}
            value={wabaId}
            onChange={(e) => setWabaId(e.target.value)}
            className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
          />
        </SettingsRow>

        <SettingsRow label={t('accessToken')} htmlFor="wa-access-token" hint={config && !tokenEdited ? t('tokenHidden') : undefined}>
          <div className="relative">
            <Input
              id="wa-access-token"
              type={showToken ? 'text' : 'password'}
              placeholder={t('accessTokenPlaceholder')}
              value={accessToken}
              onChange={(e) => {
                setAccessToken(e.target.value);
                setTokenEdited(true);
              }}
              onFocus={() => {
                if (accessToken === MASKED_TOKEN) {
                  setAccessToken('');
                  setTokenEdited(true);
                }
              }}
              className="bg-muted border-border text-foreground placeholder:text-muted-foreground pr-11"
            />
            <button
              type="button"
              onClick={() => setShowToken(!showToken)}
              className="text-muted-foreground hover:text-foreground absolute top-1/2 right-0 flex size-11 -translate-y-1/2 items-center justify-center transition-colors sm:size-9"
            >
              {showToken ? (
                <EyeOff className="size-4" />
              ) : (
                <Eye className="size-4" />
              )}
            </button>
          </div>
        </SettingsRow>

        <SettingsRow
          label={t('webhookVerifyToken')}
          htmlFor="wa-verify-token"
          hint={config?.verify_token && !verifyEdited ? t('webhookVerifyTokenSaved') : t('webhookVerifyTokenHint')}
        >
          <Input
            id="wa-verify-token"
            placeholder={t('webhookVerifyTokenPlaceholder')}
            value={verifyToken}
            onChange={(e) => {
              setVerifyToken(e.target.value);
              setVerifyEdited(true);
            }}
            onFocus={() => {
              if (verifyToken === MASKED_TOKEN) {
                setVerifyToken('');
                setVerifyEdited(true);
              }
            }}
            className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
          />
        </SettingsRow>

        <SettingsRow
          label={<>{t('twoStepPin')}<span className="text-muted-foreground ml-1 font-normal">{t('optional')}</span></>}
          htmlFor="wa-two-step-pin"
          hint={<span dangerouslySetInnerHTML={{ __html: t('pinHint') }} />}
        >
          <Input
            id="wa-two-step-pin"
            type="text"
            inputMode="numeric"
            maxLength={6}
            placeholder={t('pinPlaceholder')}
            value={pin}
            onChange={(e) =>
              setPin(e.target.value.replace(/\D/g, '').slice(0, 6))
            }
            className="bg-muted border-border text-foreground placeholder:text-muted-foreground tracking-widest"
          />
        </SettingsRow>
      </SettingsGroup>

      {/* Webhook URL */}
      <SettingsGroup title={t('webhookTitle')} footer={t('webhookDesc')}>
        <SettingsRow label={t('webhookUrl')} htmlFor="wa-webhook-url">
          <div className="flex gap-2">
            <Input
              id="wa-webhook-url"
              readOnly
              value={webhookUrl}
              className="bg-muted border-border text-muted-foreground font-mono text-sm"
            />
            <Button
              variant="outline"
              size="icon"
              onClick={handleCopyWebhookUrl}
              aria-label={t('copyWebhookUrl')}
              className="border-border text-muted-foreground hover:text-foreground hover:bg-muted shrink-0"
            >
              <Copy className="size-4" />
            </Button>
          </div>
        </SettingsRow>
      </SettingsGroup>
      <div className="flex flex-wrap items-center gap-2">
        <Button className="min-h-11 sm:min-h-9" onClick={() => void handleSave()} disabled={saving}>
          {saving && <Loader2 className="size-4 animate-spin" />}
          {saving ? t('saving') : t('saveConfig')}
        </Button>
        {config && (
          <Button variant="outline" className="min-h-11 sm:min-h-9" onClick={() => void handleTestConnection()} disabled={testing}>
            {testing && <Loader2 className="size-4 animate-spin" />}
            {testing ? t('testing') : t('testConnection')}
          </Button>
        )}
        {onCancel && (
          <Button variant="ghost" className="min-h-11 sm:min-h-9" onClick={onCancel} disabled={saving}>{tn('settings.cancel')}</Button>
        )}
      </div>
      <SettingsGroup title={t('setupInstructions')} footer={t('setupInstructionsDesc')}>
        <SettingsBlock className="py-1">
          <Accordion>
            <AccordionItem className="border-border">
              <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                <span className="flex items-center gap-2">
                  <span className="bg-primary text-primary-foreground flex size-5 items-center justify-center rounded-full text-xs font-bold">
                    1
                  </span>
                  {t('step1')}
                </span>
              </AccordionTrigger>
              <AccordionContent className="text-muted-foreground">
                <ol className="list-inside list-decimal space-y-1 text-sm">
                  <li dangerouslySetInnerHTML={{ __html: t('step1_1') }} />
                  <li>{t('step1_2')}</li>
                  <li>{t('step1_3')}</li>
                  <li>{t('step1_4')}</li>
                </ol>
              </AccordionContent>
            </AccordionItem>

            <AccordionItem className="border-border">
              <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                <span className="flex items-center gap-2">
                  <span className="bg-primary text-primary-foreground flex size-5 items-center justify-center rounded-full text-xs font-bold">
                    2
                  </span>
                  {t('step2')}
                </span>
              </AccordionTrigger>
              <AccordionContent className="text-muted-foreground">
                <ol className="list-inside list-decimal space-y-1 text-sm">
                  <li>{t('step2_1')}</li>
                  <li>{t('step2_2')}</li>
                  <li>{t('step2_3')}</li>
                </ol>
              </AccordionContent>
            </AccordionItem>

            <AccordionItem className="border-border">
              <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                <span className="flex items-center gap-2">
                  <span className="bg-primary text-primary-foreground flex size-5 items-center justify-center rounded-full text-xs font-bold">
                    3
                  </span>
                  {t('step3')}
                </span>
              </AccordionTrigger>
              <AccordionContent className="text-muted-foreground">
                <ol className="list-inside list-decimal space-y-1 text-sm">
                  <li>{t('step3_1')}</li>
                  <li
                    dangerouslySetInnerHTML={{ __html: t.raw('step3_2') }}
                  />
                  <li
                    dangerouslySetInnerHTML={{ __html: t.raw('step3_3') }}
                  />
                  <li
                    dangerouslySetInnerHTML={{ __html: t.raw('step3_4') }}
                  />
                </ol>
              </AccordionContent>
            </AccordionItem>

            <AccordionItem className="border-border">
              <AccordionTrigger className="text-muted-foreground hover:text-foreground hover:no-underline">
                <span className="flex items-center gap-2">
                  <span className="bg-primary text-primary-foreground flex size-5 items-center justify-center rounded-full text-xs font-bold">
                    4
                  </span>
                  {t('step4')}
                </span>
              </AccordionTrigger>
              <AccordionContent className="text-muted-foreground">
                <ol className="list-inside list-decimal space-y-1 text-sm">
                  <li>{t('step4_1')}</li>
                  <li>{t('step4_2')}</li>
                  <li
                    dangerouslySetInnerHTML={{ __html: t.raw('step4_3') }}
                  />
                  <li
                    dangerouslySetInnerHTML={{ __html: t.raw('step4_4') }}
                  />
                  <li>{t('step4_5')}</li>
                </ol>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </SettingsBlock>
        <SettingsBlock className="flex min-h-11 items-center py-2">
            <a
              href="https://developers.facebook.com/docs/whatsapp/cloud-api/get-started"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:text-primary/80 inline-flex items-center gap-1.5 text-sm transition-colors"
            >
              <ExternalLink className="size-3.5" />
              {t('metaDocs')}
            </a>
        </SettingsBlock>
      </SettingsGroup>
    </div>
  );
}
