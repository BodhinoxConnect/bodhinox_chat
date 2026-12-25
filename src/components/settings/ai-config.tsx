'use client';
import { AiSparkles } from '@/components/ui/ai-sparkles';
import { AppIcon } from '@/components/ai/kit/app-icon';
import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import type { TileTone } from '@/components/settings/settings-sections';
import { authFetch } from "@/lib/auth/client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Sparkles, CheckCircle2, Trash2, Eye, EyeOff, Check, KeyRound } from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { SettingsLoading } from './settings-row';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { OpenRouterModelPicker } from './openrouter-model-picker';
import { AiKnowledgeCard } from './ai-knowledge';
import { AiHelpersGroup } from './ai-helpers';
import { AiKeyAlert } from './ai-key-alert';
import { AI_PROVIDER_DEFAULT_MODEL, AI_PROVIDER_MODELS, OTHER_MODEL, modelChoice } from '@/lib/ai/defaults';
import type { AiProvider } from '@/lib/ai/types';
import { isOpenRouterBaseUrl, OPENROUTER_BASE_URL, OPENROUTER_FREE_MODEL, type OpenRouterModel } from '@/lib/ai/openrouter';
import type { AccountMember } from '@/types';
import { fetchAccountMembers, memberLabel } from '@/lib/account/members';
import { useTranslations } from 'next-intl';
import { cn } from "@/lib/utils";
import { useSettingsDraft } from "./settings-draft";
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsRow } from "./settings-row";
import { clampPhoneAppPause } from "@/lib/inbox/pause-state";

const MASKED_KEY = '••••••••••••••••';

// Radix Select can't use an empty-string item value, so the "leave
// unassigned" choice gets a sentinel that maps to null in the payload.
const HANDOFF_QUEUE = '__queue__';

const PROVIDER_LABEL: Record<Exclude<AiProvider, 'openai_compatible'>, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic (Claude)',
  gemini: 'Google Gemini',
};

const KEY_PLACEHOLDER: Record<AiProvider, string> = {
  openai: 'sk-...',
  anthropic: 'sk-ant-...',
  openai_compatible: 'your-api-key',
  gemini: '',
};

type KeyMode = 'own' | 'managed';
/** Bodhinox AI as GET /api/ai/config reports it: never a key, a model price or a cost. */
interface ManagedView {
  available: boolean;
  provider: 'openai' | 'anthropic' | 'openai_compatible' | null;
  plan_credits: number | null;
  includes_ai: boolean;
}

/** One of the two large choice rows (Bodhinox AI, or the workspace's own provider). */
function ChoiceRow({ selected, onSelect, disabled, icon, tone, title, badge, body, note, testId }: {
  selected: boolean; onSelect: () => void; disabled: boolean; icon: typeof Sparkles; tone: TileTone; title: string; badge?: string;
  body: string; note?: React.ReactNode; testId: string;
}) {
  return (
    <button type="button" role="radio" aria-checked={selected} onClick={onSelect} disabled={disabled} data-testid={testId}
      className={cn(SETTINGS_ROW_HAIRLINE, 'flex w-full min-h-16 items-start gap-3 px-4 py-3.5 text-start outline-none transition-colors not-first:before:start-14 hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-70')}>
      <AppIcon icon={icon} tone={tone} />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-body font-semibold text-foreground">{title}</span>
          {badge ? <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-[color-mix(in_srgb,var(--primary)_70%,black)] dark:text-primary">{badge}</span> : null}
        </span>
        <span className="mt-0.5 block text-subhead text-muted-foreground">{body}</span>
        {note ? <span className="mt-1 block text-subhead">{note}</span> : null}
      </span>
      <span aria-hidden className="flex size-5 shrink-0 items-center justify-center self-center text-primary">
        {selected ? <Check className="size-5" strokeWidth={2.75} /> : null}
      </span>
    </button>
  );
}

export function AiConfig() {
  const { accountId, accountRole, profileLoading } = useAuth();
  const canEdit = accountRole ? canEditSettings(accountRole) : false;
  const t = useTranslations('Settings.aiConfig');
  const ts = useTranslations('Settings.aiConfig.setup');
  const confirm = useConfirm();

  const [loading, setLoading] = useState(true);
  // The setup could not be read: no form, because saving its defaults would replace the real setup.
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  // The last "Test connection" answer, shown in words under the button.
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  // The model picker shows "Other…" (free text) for an unlisted id, or when chosen.
  const [otherModel, setOtherModel] = useState(false);
  const [removing, setRemoving] = useState(false);

  const [configured, setConfigured] = useState(false);
  // Bodhinox AI (the default: nothing to enter) or the workspace's own provider and key.
  const [keyMode, setKeyMode] = useState<KeyMode>('managed');
  // Saved on an own key that is no longer stored: Bodhinox AI is offered instead, and is not saved yet.
  const [modeUnsaved, setModeUnsaved] = useState(false);
  const [managed, setManaged] = useState<ManagedView | null>(null);
  const [provider, setProvider] = useState<AiProvider>('openai');
  const [savedProvider, setSavedProvider] = useState<AiProvider | null>(null);
  const [model, setModel] = useState(AI_PROVIDER_DEFAULT_MODEL.openai);
  const [baseUrl, setBaseUrl] = useState('');
  const [savedBaseUrl, setSavedBaseUrl] = useState('');
  const [catalogueModels, setCatalogueModels] = useState<OpenRouterModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [catalogAvailable, setCatalogAvailable] = useState(true);
  const openRouter = provider === 'openai_compatible' && isOpenRouterBaseUrl(baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [keyEdited, setKeyEdited] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [hasStoredKey, setHasStoredKey] = useState(false);
  // v1.3-c: the workspace's own key keeps failing (admins only).
  const [keyAlert, setKeyAlert] = useState<{ code: string } | null>(null);
  // Knowledge search uses embeddings (the platform's; no workspace key is entered here).
  const [semanticSearch, setSemanticSearch] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [isActive, setIsActive] = useState(false);
  const [autoReplyEnabled, setAutoReplyEnabled] = useState(false);
  // Kept from the saved row and resent unchanged (switched on the Channels tab).
  const [instagramAutoReply, setInstagramAutoReply] = useState(false);
  const anyAutoReply = autoReplyEnabled || instagramAutoReply;
  const [maxPerConversation, setMaxPerConversation] = useState(3);
  // v1.1-c: how long a reply from the WhatsApp Business phone app pauses automated replies in that chat.
  // A string draft, clamped on blur and on save, so a value like 60 can be typed digit by digit.
  const [phoneAppPauseDraft, setPhoneAppPauseDraft] = useState('240');
  // Shown only for a workspace with a number also used in the phone app.
  const [phoneAppNumbers, setPhoneAppNumbers] = useState(false);
  // Empty string = leave unassigned (shared queue).
  const [handoffAgentId, setHandoffAgentId] = useState('');
  const [members, setMembers] = useState<AccountMember[]>([]);

  // Guard keyed on the account (not a bare boolean) so an in-place
  // account switch — ownership transfer, multi-account membership —
  // refetches instead of showing the previous account's config. Mirrors
  // the loadedAccountIdRef pattern in whatsapp-config.tsx.
  const loadedAccountIdRef = useRef<string | null>(null);

  const fetchConfig = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const res = await authFetch('/api/ai/config');
      const data = await res.json();
      if (!res.ok) {
        setLoadFailed(true);
        return;
      }
      setSemanticSearch(data.semantic_search === true);
      setPhoneAppNumbers(data.phone_app_numbers === true);
      setManaged(data.managed ?? null);
      setKeyAlert(data.key_alert ?? null);
      // A saved own key stays on it; anything else (never set up, no usable key) starts on Bodhinox AI.
      setKeyMode(data.configured && data.key_mode !== 'managed' && data.has_key ? 'own' : 'managed');
      setModeUnsaved(data.configured === true && data.key_mode !== 'managed' && !data.has_key);
      if (data.configured) {
        setConfigured(true);
        setProvider(data.provider);
        setSavedProvider(data.provider);
        setModel(data.model);
        setOtherModel(false);
        setBaseUrl(data.base_url ?? '');
        setSavedBaseUrl(data.base_url ?? '');
        setSystemPrompt(data.system_prompt ?? '');
        setIsActive(data.is_active);
        setAutoReplyEnabled(data.auto_reply_enabled);
        setInstagramAutoReply(data.instagram_auto_reply_enabled === true);
        setMaxPerConversation(data.auto_reply_max_per_conversation ?? 3);
        setPhoneAppPauseDraft(String(data.phone_app_pause_minutes ?? 240));
        setHandoffAgentId(data.handoff_agent_id ?? '');
        setHasStoredKey(Boolean(data.has_key));
        setApiKey(data.has_key ? MASKED_KEY : '');
        setKeyEdited(false);
      }
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    void fetchConfig();
    // Members populate the handoff-target picker. Best-effort — on an
    // older deployment without the endpoint the picker just shows the
    // queue option.
    void fetchAccountMembers().then(setMembers);
  }, [accountId, fetchConfig]);

  // Swap the model default when the provider changes, unless the user
  // typed a custom model.
  const handleProviderChange = (next: AiProvider) => {
    setProvider(next);
    const isListedModel = Object.values(AI_PROVIDER_MODELS).some((list) => list.includes(model)) ||
      Object.values(AI_PROVIDER_DEFAULT_MODEL).includes(model) || model.trim() === '';
    if (isListedModel) {
      setModel(next === 'openai_compatible' ? '' : AI_PROVIDER_DEFAULT_MODEL[next]);
      setOtherModel(false);
    }
    setTestResult(null);
    const keyAvailable = next === savedProvider && hasStoredKey;
    setApiKey(keyAvailable && next !== 'gemini' ? MASKED_KEY : '');
    setKeyEdited(false);
  };

  useEffect(() => {
    if (!openRouter || !canEdit) return;
    let cancelled = false;
    setModelsLoading(true);
    setCatalogueModels([]);
    void authFetch('/api/ai/openrouter-models').then(async (response) => {
      const data = await response.json();
      if (cancelled) return;
      setCatalogueModels(response.ok && Array.isArray(data.models) ? data.models : []);
      setCatalogAvailable(response.ok && data.available === true);
    }).catch(() => {
      if (!cancelled) setCatalogAvailable(false);
    }).finally(() => { if (!cancelled) setModelsLoading(false); });
    return () => { cancelled = true; };
  }, [openRouter, canEdit, accountId]);

  const selectProvider = (next: string) => {
    if (next === 'openrouter') {
      handleProviderChange('openai_compatible');
      setBaseUrl(OPENROUTER_BASE_URL);
      setModel(OPENROUTER_FREE_MODEL);
      setApiKey(savedProvider === 'openai_compatible' && isOpenRouterBaseUrl(savedBaseUrl) && hasStoredKey ? MASKED_KEY : '');
    } else {
      handleProviderChange(next as AiProvider);
      if (next === 'openai_compatible') setBaseUrl('');
    }
    setShowKey(false);
  };

  const keyPayload = () => (provider !== 'gemini' && keyEdited ? apiKey.trim() : undefined);

  const buildBody = () => keyMode === 'managed' ? {
    key_mode: 'managed' as const,
    system_prompt: systemPrompt.trim() || null,
    is_active: isActive,
    auto_reply_enabled: autoReplyEnabled,
    instagram_auto_reply_enabled: instagramAutoReply,
    auto_reply_max_per_conversation: maxPerConversation,
    phone_app_pause_minutes: clampPhoneAppPause(phoneAppPauseDraft),
    handoff_agent_id: handoffAgentId || null,
  } : {
    key_mode: 'own' as const,
    provider,
    model: model.trim(),
    base_url: provider === 'openai_compatible' ? baseUrl.trim() : null,
    api_key: keyPayload(),
    system_prompt: systemPrompt.trim() || null,
    is_active: isActive,
    auto_reply_enabled: autoReplyEnabled,
    instagram_auto_reply_enabled: instagramAutoReply,
    auto_reply_max_per_conversation: maxPerConversation,
    phone_app_pause_minutes: clampPhoneAppPause(phoneAppPauseDraft),
    handoff_agent_id: handoffAgentId || null,
  };

  // What the saved setup would send, taken once each load has filled the form: a difference is an unsaved change.
  const bodyJson = JSON.stringify(buildBody());
  const [savedJson, setSavedJson] = useState<string | null>(null);
  if (loading && savedJson !== null) setSavedJson(null);
  if (!loading && savedJson === null) setSavedJson(bodyJson);

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await authFetch('/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          model: model.trim(),
          base_url: provider === 'openai_compatible' ? baseUrl.trim() : null,
          api_key: keyPayload(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      setTestResult(res.ok
        ? { ok: true, message: t('testSuccess') }
        : { ok: false, message: data.error ?? t('testRejected') });
      if (data.key_alert_cleared) setKeyAlert(null);
    } catch {
      setTestResult({ ok: false, message: t('testNetworkError') });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (keyMode === 'own' && !model.trim()) {
      toast.error(t('missingModel'));
      return;
    }
    if (keyMode === 'own' && provider === 'openai_compatible' && !baseUrl.trim()) {
      toast.error(t('missingBaseUrl'));
      return;
    }
    if (keyMode === 'own' && provider !== 'gemini' && !keyEdited && (provider !== savedProvider || !hasStoredKey ||
      (provider === 'openai_compatible' && baseUrl.trim().replace(/\/+$/, '') !== savedBaseUrl.trim().replace(/\/+$/, '')))) {
      toast.error(t('missingApiKey'));
      return;
    }
    setSaving(true);
    try {
      const res = await authFetch('/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildBody()),
      });
      const data = await res.json();
      if (res.ok) {
        toast.success(t('saveSuccess'));
        await fetchConfig();
      } else {
        toast.error(data.error ?? t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  // Changes to a saved setup wait for the page's Save bar. A first setup, and an offered switch to Bodhinox AI,
  // have their own button below: keeping the offered choice is not a change, but it still has to be saved.
  const dirty = canEdit && configured && !loadFailed && savedJson !== null && bodyJson !== savedJson;
  useSettingsDraft('ai-setup:provider', {
    dirty,
    saving, save: handleSave, discard: () => { void fetchConfig(); },
  });

  const handleRemove = async () => {
    const ok = await confirm({
      title: t('removeConfirmTitle'),
      body: t('removeConfirmBody'),
      confirmLabel: t('removeConfirmAction'),
      destructive: true,
    });
    if (!ok) return;
    setRemoving(true);
    try {
      const res = await authFetch('/api/ai/config', { method: 'DELETE' });
      if (res.ok) {
        toast.success(t('removeSuccess'));
        setConfigured(false);
        setModeUnsaved(false);
        setKeyMode('managed');
        setSavedProvider(null);
        setBaseUrl('');
        setHasStoredKey(false);
        setKeyAlert(null);
        setApiKey('');
        setKeyEdited(false);
        setIsActive(false);
        setAutoReplyEnabled(false);
        setSystemPrompt('');
        setHandoffAgentId('');
      } else {
        const data = await res.json();
        toast.error(data.error ?? t('removeFailed'));
      }
    } catch {
      toast.error(t('removeFailed'));
    } finally {
      setRemoving(false);
    }
  };

  if (loading || profileLoading) {
    return (
      <SettingsLoading rows={5} />
    );
  }

  if (loadFailed) return <InlineError message={t('loadFailed')} onRetry={() => void fetchConfig()} />;

  const disabled = !canEdit || saving;
  // The provider that reads customer messages: the platform's (a sub-processor) or the one the workspace picks.
  const managedProvider = managed?.provider ? ts(`providerNames.${managed.provider}`) : ts('providerNames.openai_compatible');
  const privacyLine = keyMode === 'managed' ? ts('privacyManaged', { provider: managedProvider }) : ts('privacyOwn');
  const managedNote = !managed ? null
    : !managed.includes_ai ? <span className="text-amber-700 dark:text-amber-300">{ts('managedNoPlan')}</span>
      : !managed.available ? <span className="text-amber-700 dark:text-amber-300">{ts('managedUnavailable')}</span>
        : <span className="text-muted-foreground">{managed.plan_credits === null
          ? ts('managedCreditsUnlimited') : ts('managedCredits', { count: managed.plan_credits })}</span>;
  const modelList = AI_PROVIDER_MODELS[provider];
  const modelPick = otherModel || modelList.length === 0 ? OTHER_MODEL : modelChoice(provider, model);
  // The key itself never comes back to the browser; only whether one is stored.
  const connected = configured && savedProvider === provider && (provider === 'gemini' || hasStoredKey);
  const testButton = (
    <Button variant="outline" size="sm" onClick={handleTest} disabled={disabled || testing} className="min-h-11 sm:min-h-8">
      {testing ? <Loader2 className="me-2 h-4 w-4 animate-spin" /> : <CheckCircle2 className="me-2 h-4 w-4" />}
      {t('testConnection')}
    </Button>
  );

  return (
    <div>
      <div className="space-y-8">
        {!canEdit && (
          <p className={cn(GROUP_SURFACE, 'px-4 py-3 text-[15px] text-muted-foreground')}>
            {t('adminOnlyConfig')}
          </p>
        )}

        <SettingsGroup title={ts('choiceTitle')} footer={privacyLine} testId="ai-setup-choice"
          more={keyMode === 'managed' ? [{
            label: t('remove'),
            icon: Trash2,
            destructive: true,
            onSelect: () => void handleRemove(),
            disabled: !canEdit || removing,
            hidden: !configured,
          }] : undefined}>
          <div role="radiogroup" aria-label={ts('choiceTitle')}>
            <ChoiceRow testId="ai-choice-managed" selected={keyMode === 'managed'} onSelect={() => setKeyMode('managed')} disabled={disabled}
              icon={AiSparkles} tone="indigo" title={ts('managedTitle')} badge={ts('managedBadge')} body={ts('managedBody')}
              note={managedNote} />
            <ChoiceRow testId="ai-choice-own" selected={keyMode === 'own'} onSelect={() => setKeyMode('own')} disabled={disabled}
              icon={KeyRound} tone="orange" title={ts('ownTitle')} body={ts('ownBody')} />
          </div>
        </SettingsGroup>

        {canEdit && keyMode === 'own' && keyAlert && <AiKeyAlert code={keyAlert.code} action={testButton} />}

        {keyMode === 'own' && (
          <SettingsGroup
            title={t('connectStep')}
            footer={provider === 'gemini' ? t('geminiSecurityNotice') : t('encryptionNotice')}
            action={testButton}
            more={[{
              label: t('remove'),
              icon: Trash2,
              destructive: true,
              onSelect: () => void handleRemove(),
              disabled: !canEdit || removing,
              hidden: !configured,
            }]}
          >
            <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center px-4 py-3 text-[15px] text-muted-foreground')} role="status">
              {connected ? t('connectedKeySaved') : t('notConnected')}
            </div>
            <SettingsRow label={t('provider')} htmlFor="ai-provider">
              <Select
                value={openRouter ? 'openrouter' : provider}
                onValueChange={(v) => { if (v) selectProvider(v); }}
                disabled={disabled}
              >
                <SelectTrigger id="ai-provider">
                  <SelectValue>{openRouter ? 'OpenRouter' : provider === 'openai_compatible' ? t('providerOpenAiCompatible') : PROVIDER_LABEL[provider]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="openai">{PROVIDER_LABEL.openai}</SelectItem>
                  <SelectItem value="anthropic">
                    {PROVIDER_LABEL.anthropic}
                  </SelectItem>
                  <SelectItem value="gemini">{PROVIDER_LABEL.gemini}</SelectItem>
                  <SelectItem value="openrouter">OpenRouter</SelectItem>
                  <SelectItem value="openai_compatible">
                    {t('providerOpenAiCompatible')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </SettingsRow>

            <SettingsRow label={t('model')} htmlFor={modelList.length ? 'ai-model-pick' : 'ai-model'}>
              {modelList.length > 0 && (
                <Select
                  value={modelPick}
                  onValueChange={(v) => {
                    if (!v) return;
                    if (v === OTHER_MODEL) { setOtherModel(true); return; }
                    setOtherModel(false);
                    setModel(v);
                  }}
                  disabled={disabled}
                >
                  <SelectTrigger id="ai-model-pick">
                    <SelectValue>
                      {modelPick === OTHER_MODEL ? t('otherModel') : modelPick === modelList[0] ? t('recommendedModel', { model: modelPick }) : modelPick}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {modelList.map((id, i) => (
                      <SelectItem key={id} value={id}>{i === 0 ? t('recommendedModel', { model: id }) : id}</SelectItem>
                    ))}
                    <SelectItem value={OTHER_MODEL}>{t('otherModel')}</SelectItem>
                  </SelectContent>
                </Select>
              )}
              {modelPick === OTHER_MODEL && (
                <Input
                  id="ai-model"
                  aria-label={t('modelId')}
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={AI_PROVIDER_DEFAULT_MODEL[provider]}
                  disabled={disabled}
                  className={modelList.length > 0 ? 'mt-2' : undefined}
                />
              )}
            </SettingsRow>

            {openRouter && (
              <OpenRouterModelPicker
                models={catalogueModels}
                loading={modelsLoading}
                available={catalogAvailable}
                value={model}
                onChange={(id) => { setModel(id); setOtherModel(false); }}
                disabled={disabled}
              />
            )}

            {provider === 'openai_compatible' && (
              <SettingsRow label={t('baseUrl')} htmlFor="ai-base-url" hint={t('baseUrlHint')}>
                <Input
                  id="ai-base-url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.example.com/v1"
                  disabled={disabled}
                  autoComplete="off"
                />
              </SettingsRow>
            )}

            {provider === 'gemini' ? (
              <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center px-4 py-3 text-[15px] text-muted-foreground')}>
                {t('geminiEnvHint')}
              </div>
            ) : (
              <SettingsRow label={t('apiKey')} htmlFor="ai-key">
                <div className="relative">
                  <Input
                    id="ai-key"
                    type={showKey ? 'text' : 'password'}
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      setKeyEdited(true);
                    }}
                    onFocus={() => {
                      if (!keyEdited && hasStoredKey) {
                        setApiKey('');
                        setKeyEdited(true);
                      }
                    }}
                    placeholder={KEY_PLACEHOLDER[provider]}
                    className="pr-11 sm:pr-9"
                    disabled={disabled}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((s) => !s)}
                    aria-label={showKey ? t('hideKey') : t('showKey')}
                    aria-pressed={showKey}
                    className="absolute right-0 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center text-muted-foreground hover:text-foreground sm:size-9"
                  >
                    {showKey ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </SettingsRow>
            )}

            {testResult && (
              <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center px-4 py-3')}>
                <p role="status" className={testResult.ok ? 'text-body text-emerald-700 dark:text-emerald-400' : 'text-body text-destructive'}>
                  {testResult.ok ? testResult.message : t('testFailed', { reason: testResult.message })}
                </p>
              </div>
            )}

          </SettingsGroup>
        )}

        <SettingsGroup title={t('behaviour')} footer={t('behaviourDesc')}>
          <SettingsRow label={t('businessContext')} htmlFor="ai-prompt" stacked>
            <Textarea
              id="ai-prompt"
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder={t('promptPlaceholder')}
              rows={5}
              disabled={disabled}
            />
          </SettingsRow>

          {/* The master switch (top of Agents) and the per-account auto-reply switches (Channels tab)
              live elsewhere; their values are kept and resent unchanged on save. */}

          <SettingsRow label={t('maxAutoReplies')} htmlFor="ai-max" hint={t('maxAutoRepliesDesc')}>
            <div className="flex sm:justify-end">
              <Input
                id="ai-max"
                type="number"
                min={1}
                max={20}
                value={maxPerConversation}
                onChange={(e) =>
                  setMaxPerConversation(
                    Math.min(20, Math.max(1, Number(e.target.value) || 1)),
                  )
                }
                disabled={disabled || !anyAutoReply}
                className="w-24"
              />
            </div>
          </SettingsRow>

          {phoneAppNumbers && (
            <SettingsRow label={t('phoneAppPause')} htmlFor="ai-phone-app-pause" hint={t('phoneAppPauseDesc')}>
              <div className="flex sm:justify-end">
                <Input
                  id="ai-phone-app-pause"
                  type="number"
                  min={15}
                  max={1440}
                  step={15}
                  value={phoneAppPauseDraft}
                  onChange={(e) => setPhoneAppPauseDraft(e.target.value)}
                  onBlur={() => setPhoneAppPauseDraft(String(clampPhoneAppPause(phoneAppPauseDraft)))}
                  disabled={disabled}
                  className="w-24"
                />
              </div>
            </SettingsRow>
          )}

          <SettingsRow label={t('handoffTo')} htmlFor="ai-handoff" hint={t('handoffToDesc')}>
            <Select
              value={handoffAgentId || HANDOFF_QUEUE}
              onValueChange={(v) =>
                setHandoffAgentId(!v || v === HANDOFF_QUEUE ? '' : v)
              }
              disabled={disabled || !anyAutoReply}
            >
              <SelectTrigger id="ai-handoff">
                <SelectValue>
                  {(v: string) => {
                    if (v === HANDOFF_QUEUE) return t('handoffQueue');
                    const member = members.find((m) => m.user_id === v);
                    return member ? memberLabel(member) : t('handoffQueue');
                  }}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={HANDOFF_QUEUE}>
                  {t('handoffQueue')}
                </SelectItem>
                {members.map((m) => (
                  <SelectItem key={m.user_id} value={m.user_id}>
                    {memberLabel(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
        </SettingsGroup>

        <AiHelpersGroup canEdit={canEdit} />

        <AiKnowledgeCard
          accountId={accountId}
          canEdit={canEdit}
          semanticSearch={semanticSearch}
        />

        {canEdit && (!configured || (modeUnsaved && !dirty)) && (
          <div className="flex justify-end">
            <Button onClick={handleSave} disabled={disabled} className="min-h-11 w-full sm:min-h-9 sm:w-auto sm:min-w-32">
              {saving && <Loader2 className="me-2 h-4 w-4 animate-spin" />}
              {t('save')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
