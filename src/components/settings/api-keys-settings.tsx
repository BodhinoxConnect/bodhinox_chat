'use client';
import { authFetch } from "@/lib/auth/client";

// ============================================================
// ApiKeysSettings — Settings → API keys
//
// Manage the credentials that authenticate the public REST API
// (`/api/v1/*`). Any member sees the roster (read-only); admin+ can
// mint and revoke (gated by <RequireRole min="admin"> here and the
// admin-only API routes + RLS on the server).
//
// One-time reveal: a freshly-minted key's plaintext is shown ONCE in
// the creation dialog. After it closes, only the prefix remains —
// the server stores just the hash. The UI states this explicitly so
// the absence of a "copy again" button reads as intentional, not a
// bug (same lesson as the invite-link flow).
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Ban, Copy, KeyRound, Loader2, Plus, RefreshCw } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Checkbox } from '@/components/ui/checkbox';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { RequireRole } from '@/components/auth/require-role';
import { useAuth } from '@/hooks/use-auth';
import {
  API_SCOPES,
  CALL_SCOPES,
  EXTRA_SCOPES,
  isApiScope,
  REPORT_SCOPES,
  SCOPE_DESCRIPTIONS,
  type ApiScope,
} from '@/lib/api-keys/scopes';
import { API_ACCESS_LEVELS, isApiAccessLevel, type ApiAccessLevel } from '@/lib/api-keys/access-level';
import { callingPublicEnabled } from '@/lib/whatsapp/calling/flag';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { InfoHint } from '@/components/ui/info-hint';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsLoading, SettingsMoreMenu, SettingsSheetFooter } from './settings-row';
import { ApiRequestLog } from './api-request-log';

interface ApiKey {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  /** v3.2-c: the end of a renewed key's old secret; only sent while the server has expiry on. */
  previous_key_expires_at?: string | null;
  /** Backlog 290: what the key may do at most; a level counts, and is shown, also while the server has access levels off. */
  access_level?: string | null;
}

const DAY_MS = 86_400_000;
/** Days a key can be given (v3.2-c); null is no expiry. */
const EXPIRY_OPTIONS = [null, 30, 60, 90, 180, 365] as const;
const LEVEL_TEXT = { none: ['levelNone', 'levelNoneHint'], read: ['levelRead', 'levelReadHint'], prepare: ['levelPrepare', 'levelPrepareHint'], send: ['levelSend', 'levelSendHint'] } as const;
const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();
const expiresSoon = (k: ApiKey) => k.expires_at !== null && new Date(k.expires_at).getTime() - Date.now() <= 7 * DAY_MS;
/** The end of the old secret while it still works, else null. */
const oldSecretEnd = (k: ApiKey) =>
  k.previous_key_expires_at && new Date(k.previous_key_expires_at).getTime() > Date.now() ? k.previous_key_expires_at : null;

function keyStatus(k: ApiKey): 'active' | 'revoked' | 'expired' {
  if (k.revoked_at) return 'revoked';
  if (k.expires_at && new Date(k.expires_at).getTime() <= Date.now())
    return 'expired';
  return 'active';
}

export function ApiKeysSettings() {
  const { canEditSettings } = useAuth();
  const t = useTranslations('Settings.apiKeys');
  const { formatWith } = useWorkspaceTime();
  const fmtDate = (iso: string) => formatWith(iso, { year: 'numeric', month: 'short', day: 'numeric' });
  const fmtTime = (iso: string) => formatWith(iso, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [logsEnabled, setLogsEnabled] = useState(false);
  const [expiryEnabled, setExpiryEnabled] = useState(false);
  const [levelsEnabled, setLevelsEnabled] = useState(false);
  /** v3.2-e: the scopes the server offers for a new key; null while it sends none, then the built-in list is used. */
  const [offeredScopes, setOfferedScopes] = useState<ApiScope[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [createOpen, setCreateOpen] = useState(false);
  // The key as it was when Renew was pressed: the list reloads behind the open sheet.
  const [renewKey, setRenewKey] = useState<ApiKey | null>(null);
  const [renewOpen, setRenewOpen] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await authFetch('/api/account/api-keys', { cache: 'no-store' });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || t('loadFailed'));
        return;
      }
      const data = (await res.json()) as { keys: ApiKey[]; api_logs_enabled?: boolean; api_key_expiry_enabled?: boolean; api_key_levels_enabled?: boolean; offered_scopes?: string[] };
      setKeys(data.keys);
      setLogsEnabled(data.api_logs_enabled === true);
      setExpiryEnabled(data.api_key_expiry_enabled === true);
      setLevelsEnabled(data.api_key_levels_enabled === true);
      // A scope this page has no text for (a newer server) is left out.
      setOfferedScopes(data.offered_scopes?.filter(isApiScope) ?? null);
    } catch (err) {
      console.error('[ApiKeysSettings] load error:', err);
      toast.error(t('networkError'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleRevoke(key: ApiKey) {
    setRevoking(key.id);
    try {
      const res = await authFetch(`/api/account/api-keys/${key.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        toast.error(payload.error || t('revokeFailed'));
        return;
      }
      toast.success(t('revokeSuccess', { name: key.name }));
      // Reflect the revoke locally without a refetch.
      setKeys((prev) =>
        prev.map((k) =>
          k.id === key.id ? { ...k, revoked_at: new Date().toISOString() } : k
        )
      );
    } catch (err) {
      console.error('[ApiKeysSettings] revoke error:', err);
      toast.error(t('networkError'));
    } finally {
      setRevoking(null);
    }
  }

  if (loading) {
    return (
      <SettingsLoading rows={3} />
    );
  }

  // A card on the API & webhooks page: its title, with the description behind an info button, and one Add button.
  const groupTitle = (
    <>
      <span role="heading" aria-level={3}>{t('title')}</span>
      <InfoHint
        text={t.markup('description', { apiCode: (chunks) => chunks, headerCode: (chunks) => chunks })}
        className="-my-1.5"
      />
    </>
  );
  const addKey = (
    <RequireRole min="admin">
      <Button onClick={() => setCreateOpen(true)}>
        <Plus className="size-4" />
        {t('newApiKey')}
      </Button>
    </RequireRole>
  );

  return (
    <section className="animate-in fade-in-50 space-y-10 duration-200" data-support-area="settings.api.keys">
      {keys.length === 0 ? (
        <SettingsGroup
          title={groupTitle}
          action={addKey}
          footer={canEditSettings
            ? t.rich('createOneHint', {
                bold: (chunks: React.ReactNode) => (
                  <span className="text-foreground">{chunks}</span>
                ),
              })
            : t('askAdminHint')}
        >
          <EmptyState icon={KeyRound} title={t('noApiKeys')} />
        </SettingsGroup>
      ) : (
        <SettingsGroup title={groupTitle} action={addKey}>
            <ul>
              {keys.map((k) => {
                const status = keyStatus(k);
                const inactive = status !== 'active';
                const oldSecretUntil = expiryEnabled && !inactive ? oldSecretEnd(k) : null;
                return (
                  <li
                    key={k.id}
                    className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-4`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={`truncate text-sm font-medium ${
                            inactive
                              ? 'text-muted-foreground line-through'
                              : 'text-foreground'
                          }`}
                        >
                          {k.name}
                        </span>
                        {status === 'revoked' && (
                          <Badge className="border-transparent bg-muted text-muted-foreground text-xs font-medium">
                            {t('revoked')}
                          </Badge>
                        )}
                        {status === 'expired' && (
                          <Badge className="border-transparent bg-muted text-muted-foreground text-xs font-medium">
                            {t('expired')}
                          </Badge>
                        )}
                        {isApiAccessLevel(k.access_level) && (
                          <Badge className="border-border bg-muted text-foreground shrink-0 text-xs font-medium">
                            {t(LEVEL_TEXT[k.access_level][0])}
                          </Badge>
                        )}
                        {expiryEnabled && !inactive && expiresSoon(k) && (
                          <Badge className="border-transparent bg-amber-500/10 text-amber-800 dark:text-amber-200 text-[11px] font-medium">
                            {t('expiresSoon')}
                          </Badge>
                        )}
                      </div>
                      <p className="text-muted-foreground mt-0.5 font-mono text-xs">
                        {k.key_prefix}…
                      </p>
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {k.scopes.length === 0 ? (
                          <span className="text-muted-foreground text-xs">
                            {t('noScopes')}
                          </span>
                        ) : (
                          k.scopes.map((s) => (
                            <Badge
                              key={s}
                              className="border-border bg-muted text-muted-foreground text-xs"
                            >
                              {s}
                            </Badge>
                          ))
                        )}
                      </div>
                      <p className="text-muted-foreground mt-1.5 text-xs">
                        {t('created', { date: fmtDate(k.created_at) })}
                        {' · '}
                        {k.last_used_at
                          ? t('lastUsed', { date: fmtDate(k.last_used_at) })
                          : t('neverUsed')}
                        {k.expires_at && status !== 'expired'
                          ? ` · ${t('expires', { date: fmtDate(k.expires_at) })}`
                          : ''}
                      </p>
                      {oldSecretUntil && (
                        <p className="text-muted-foreground mt-0.5 text-xs">
                          {t('oldSecretUntil', { date: fmtTime(oldSecretUntil) })}
                        </p>
                      )}
                    </div>

                    {status === 'active' && (
                      <RequireRole min="admin">
                        {/* Renew and Revoke sit in the row's more menu, like the webhook rows below. */}
                        <div className="flex items-center gap-2 self-start sm:self-auto">
                          {revoking === k.id && <Loader2 className="text-muted-foreground size-4 animate-spin" />}
                          <SettingsMoreMenu
                            actions={[
                              { label: t('renew'), icon: RefreshCw, hidden: !expiryEnabled, onSelect: () => { setRenewKey(k); setRenewOpen(true); } },
                              { label: t('revoke'), icon: Ban, destructive: true, disabled: revoking === k.id, onSelect: () => void handleRevoke(k) },
                            ]}
                          />
                        </div>
                      </RequireRole>
                    )}
                  </li>
                );
              })}
            </ul>
        </SettingsGroup>
      )}

      {logsEnabled && <ApiRequestLog keys={keys.map((k) => ({ id: k.id, name: k.name }))} showActions={levelsEnabled} />}

      <CreateKeyDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={load}
        expiryEnabled={expiryEnabled}
        levelsEnabled={levelsEnabled}
        scopeOptions={offeredScopes ?? apiScopeOptions()}
      />
      {renewKey && (
        <RenewKeyDialog
          // A renewed key has a new prefix, so the next renewal starts fresh.
          key={`${renewKey.id}:${renewKey.key_prefix}`}
          apiKey={renewKey}
          open={renewOpen}
          onOpenChange={setRenewOpen}
          onRenewed={load}
        />
      )}
    </section>
  );
}

/** The scopes a new key can be given here: the calling ones only while calling is on, never those of v3.2-e or backlog 280 (the server offers them, see offered_scopes). */
export function apiScopeOptions(): ApiScope[] {
  return API_SCOPES.filter((scope) => !EXTRA_SCOPES.includes(scope) && !REPORT_SCOPES.includes(scope) && (callingPublicEnabled() || !CALL_SCOPES.includes(scope)));
}

/** How long a key lasts, with the date that gives (v3.2-c). */
function ExpirySelect({ id, value, onChange }: { id: string; value: number | null; onChange: (days: number | null) => void }) {
  const t = useTranslations('Settings.apiKeys');
  const { formatWith } = useWorkspaceTime();
  const label = (days: number | null) => days === null ? t('expiryNone') : days === 365 ? t('expiryYear') : t('expiryDays', { days });
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-muted-foreground">{t('expiryLabel')}</Label>
      <Select value={String(value)} onValueChange={(next) => onChange(next === null || next === 'null' ? null : Number(next))}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue>{label(value)}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {EXPIRY_OPTIONS.map((days) => (
            <SelectItem key={String(days)} value={String(days)}>{label(days)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      {value !== null && (
        <p className="text-muted-foreground text-xs">
          {t('expiryOn', { date: formatWith(daysFromNow(value), { year: 'numeric', month: 'short', day: 'numeric' }) })}
        </p>
      )}
    </div>
  );
}

/** What the key may do at most, on top of its scopes (backlog 290). */
function LevelSelect({ value, onChange }: { value: ApiAccessLevel | null; onChange: (level: ApiAccessLevel | null) => void }) {
  const t = useTranslations('Settings.apiKeys');
  return (
    <div className="space-y-1.5">
      <Label htmlFor="api-key-level" className="text-muted-foreground">{t('levelLabel')}</Label>
      <Select value={value ?? 'none'} onValueChange={(next) => onChange(isApiAccessLevel(next) ? next : null)}>
        <SelectTrigger id="api-key-level" aria-describedby="api-key-level-hint" className="w-full">
          <SelectValue>{t(LEVEL_TEXT[value ?? 'none'][0])}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {(['none', ...API_ACCESS_LEVELS] as const).map((level) => (
            <SelectItem key={level} value={level}>{t(LEVEL_TEXT[level][0])}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p id="api-key-level-hint" className="text-muted-foreground text-xs">{t(LEVEL_TEXT[value ?? 'none'][1])}</p>
    </div>
  );
}

/** The one time a new secret is shown, after creating or renewing a key. */
function OneTimeSecret({ secret, onDone }: { secret: string; onDone: () => void }) {
  const t = useTranslations('Settings.apiKeys');

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(secret);
      toast.success(t('copySuccess'));
    } catch {
      toast.error(t('copyFailed'));
    }
  }

  return (
    <>
      <SheetHeader className="p-0 pr-8">
        <SheetTitle className="text-popover-foreground">
          {t('copyTitle')}
        </SheetTitle>
        <SheetDescription className="text-muted-foreground">
          {t('copyDesc')}
        </SheetDescription>
      </SheetHeader>

      <div className="space-y-1.5">
        <Label className="text-muted-foreground">{t('apiKeyLabel')}</Label>
        <div className="flex gap-2">
          <Input
            readOnly
            value={secret}
            className="font-mono text-xs"
            onFocus={(e) => e.currentTarget.select()}
          />
          <Button type="button" variant="outline" onClick={copyKey}>
            <Copy className="size-4" />
            {t('copy')}
          </Button>
        </div>
      </div>

      <SettingsSheetFooter>
        <Button onClick={onDone}>{t('done')}</Button>
      </SettingsSheetFooter>
    </>
  );
}

// ------------------------------------------------------------
// Renew dialog — new secret, the old one works for 24 more hours (v3.2-c).
// ------------------------------------------------------------

function RenewKeyDialog({
  apiKey,
  open,
  onOpenChange,
  onRenewed,
}: {
  apiKey: ApiKey;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRenewed: () => void;
}) {
  const t = useTranslations('Settings.apiKeys');
  const { formatWith } = useWorkspaceTime();
  const [days, setDays] = useState<number | null>(apiKey.expires_at ? 90 : null);
  const [submitting, setSubmitting] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const oldSecretUntil = oldSecretEnd(apiKey);
  const time = (iso: string) => formatWith(iso, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  // The current secret gets 24 hours, but never more than the key had left.
  const endsSooner = apiKey.expires_at && new Date(apiKey.expires_at).getTime() - Date.now() < DAY_MS ? apiKey.expires_at : null;

  function change(next: boolean) {
    // Closing now would lose the one view of the new secret.
    if (submitting) return;
    if (!next) setSecret(null);
    onOpenChange(next);
  }

  async function handleRenew() {
    setSubmitting(true);
    try {
      const res = await authFetch(`/api/account/api-keys/${apiKey.id}/renew`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresInDays: days }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || t('renewFailed'));
        return;
      }
      setSecret(payload.plaintext as string);
      toast.success(t('renewSuccess', { name: apiKey.name }));
      onRenewed();
    } catch {
      toast.error(t('networkError'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={change}>
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        {secret ? (
          <OneTimeSecret secret={secret} onDone={() => change(false)} />
        ) : (
          <>
            <SheetHeader className="p-0 pr-8">
              <SheetTitle className="text-popover-foreground">
                {t('renewTitle', { name: apiKey.name })}
              </SheetTitle>
              <SheetDescription className="text-muted-foreground">
                {oldSecretUntil
                  ? t('renewDescPending', { date: time(oldSecretUntil) })
                  : endsSooner ? t('renewDescExpiring', { date: time(endsSooner) }) : t('renewDesc')}
              </SheetDescription>
            </SheetHeader>

            <ExpirySelect id="api-key-renew-expiry" value={days} onChange={setDays} />
            <p className="text-muted-foreground text-xs">{t('renewLeakHint')}</p>

            <SettingsSheetFooter>
              <Button
                variant="outline"
                onClick={() => change(false)}
                className="border-border text-muted-foreground hover:bg-muted"
              >
                {t('cancel')}
              </Button>
              <Button onClick={handleRenew} disabled={submitting}>
                {submitting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    {t('renewing')}
                  </>
                ) : (
                  t('renew')
                )}
              </Button>
            </SettingsSheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

// ------------------------------------------------------------
// Create dialog — form → one-time plaintext reveal.
// ------------------------------------------------------------

function CreateKeyDialog({
  open,
  onOpenChange,
  onCreated,
  expiryEnabled,
  levelsEnabled,
  scopeOptions,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
  expiryEnabled: boolean;
  levelsEnabled: boolean;
  scopeOptions: ApiScope[];
}) {
  const t = useTranslations('Settings.apiKeys');
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiScope[]>([]);
  const [expiresInDays, setExpiresInDays] = useState<number | null>(null);
  const [level, setLevel] = useState<ApiAccessLevel | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Once set, we switch from the form to the reveal view.
  const [createdKey, setCreatedKey] = useState<string | null>(null);

  function reset() {
    setName('');
    setScopes([]);
    setExpiresInDays(null);
    setLevel(null);
    setSubmitting(false);
    setCreatedKey(null);
  }

  function toggleScope(scope: ApiScope, checked: boolean) {
    setScopes((prev) =>
      checked ? [...prev, scope] : prev.filter((s) => s !== scope)
    );
  }

  async function handleCreate() {
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error(t('nameRequired'));
      return;
    }
    setSubmitting(true);
    try {
      const res = await authFetch('/api/account/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed, scopes, ...(expiresInDays === null ? {} : { expiresInDays }), ...(level ? { accessLevel: level } : {}) }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || t('createError'));
        return;
      }
      setCreatedKey(payload.plaintext as string);
      onCreated();
    } catch (err) {
      console.error('[CreateKeyDialog] create error:', err);
      toast.error(t('networkError'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        {createdKey ? (
          <OneTimeSecret
            secret={createdKey}
            onDone={() => {
              reset();
              onOpenChange(false);
            }}
          />
        ) : (
          <>
            <SheetHeader className="p-0 pr-8">
              <SheetTitle className="text-popover-foreground">
                {t('newKeyTitle')}
              </SheetTitle>
              <SheetDescription className="text-muted-foreground">
                {t('newKeyDesc')}
              </SheetDescription>
            </SheetHeader>

            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="api-key-name" className="text-muted-foreground">
                  {t('nameLabel')}
                </Label>
                <Input
                  id="api-key-name"
                  value={name}
                  maxLength={80}
                  placeholder={t('namePlaceholder')}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>

              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('scopesLabel')}</Label>
                <div className="border-border space-y-2 rounded-md border p-3">
                  {scopeOptions.map((scope) => (
                    <label
                      key={scope}
                      className="flex cursor-pointer items-start gap-2.5"
                    >
                      <Checkbox
                        checked={scopes.includes(scope)}
                        onCheckedChange={(checked) =>
                          toggleScope(scope, checked === true)
                        }
                        className="mt-0.5"
                      />
                      <span className="min-w-0">
                        <span className="text-foreground block font-mono text-xs">
                          {scope}
                        </span>
                        <span className="text-muted-foreground block text-xs">
                          {SCOPE_DESCRIPTIONS[scope]}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
                <p className="text-muted-foreground text-xs">
                  {t.rich('scopesHint', {
                    code: (chunks: React.ReactNode) => (
                      <code className="text-xs">{chunks}</code>
                    ),
                  })}
                </p>
              </div>

              {levelsEnabled && <LevelSelect value={level} onChange={setLevel} />}
              {expiryEnabled && <ExpirySelect id="api-key-expiry" value={expiresInDays} onChange={setExpiresInDays} />}
            </div>

            <SettingsSheetFooter>
              <Button
                variant="outline"
                onClick={() => {
                  reset();
                  onOpenChange(false);
                }}
              >
                {t('cancel')}
              </Button>
              <Button onClick={handleCreate} disabled={submitting}>
                {submitting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    {t('creating')}
                  </>
                ) : (
                  t('createKey')
                )}
              </Button>
            </SettingsSheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
