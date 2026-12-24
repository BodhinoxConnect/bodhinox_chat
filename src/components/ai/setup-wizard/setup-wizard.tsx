'use client';
import { authFetch } from '@/lib/auth/client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Check, ChevronLeft, ChevronRight, Loader2, Rocket } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { GroupedList, GroupedListField, groupedControl } from '@/components/ui/grouped-list';
import { GROUP_SURFACE, ROW_HAIRLINE, SectionHead } from '@/components/ai/kit/page-kit';
import { cn } from '@/lib/utils';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import type { AgentProfile } from '@/lib/ai/agent-profile';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { HandoffOptionsFields } from '@/components/ai/handoff-options-fields';
import { optionsError } from '@/lib/ai/handoff-options';
import { CONFIDENCE_CHOICES, confidenceChoiceFor, confidenceChoiceValue, type ConfidenceChoice } from '@/lib/ai/confidence-choices';
import {
  BUSINESS_TYPE_SUGGESTIONS,
  WIZARD_STEPS,
  WIZARD_TONES,
  draftToInput,
  fullDraftInput,
  parseKeywords,
  profileToDraft,
  type WizardDraft,
  type WizardStep,
} from './wizard-state';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
/** A full-width field inside a grouped row: no box of its own. */
const stackedField = cn(groupedControl, '-mx-2 w-[calc(100%+1rem)] px-2');
/** A one-line field keeps a soft fill, so an empty one still shows where to type. */
const lineField = cn(stackedField, 'bg-muted/60!');

export interface AgentSetupWizardProps {
  /** Admins and owners can save; everyone else sees a read-only wizard. */
  canEdit: boolean;
  /**
   * Rendered inside the Knowledge step (the knowledge manager). When
   * omitted the step explains where to add knowledge and offers
   * `onOpenKnowledge`.
   */
  knowledgeSlot?: ReactNode;
  /** Opens the page's Knowledge tab. */
  onOpenKnowledge?: () => void;
  /** Opens the AI provider/model settings (needed before auto-reply can run). */
  onOpenProvider?: () => void;
  /** Called after setup completes and auto-reply is enabled. */
  onFinished?: () => void;
}

/**
 * Onboarding wizard for the AI agent: business, instructions and tone,
 * greeting, handoff rules, knowledge, then review and enable
 * auto-reply. Each "Next" saves that step's fields (partial PUT), so a
 * half-finished setup is kept.
 */
export function AgentSetupWizard({ canEdit, knowledgeSlot, onOpenKnowledge, onOpenProvider, onFinished }: AgentSetupWizardProps) {
  const t = useTranslations('AgentSetup');
  const tc = useTranslations('AiConfidence');
  const [draft, setDraft] = useState<WizardDraft | null>(null);
  const [completedAt, setCompletedAt] = useState<string | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  // The hand-over message and "hand the chat to" can be set (the deployment's switch).
  const [fallback, setFallback] = useState(false);
  const [showHandoffError, setShowHandoffError] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const res = await authFetch('/api/ai/agent-profile');
      const data = (await res.json().catch(() => null)) as { saved?: boolean; profile?: AgentProfile; fallback_available?: boolean } | null;
      if (!res.ok || !data?.profile) throw new Error('load');
      setDraft(profileToDraft(data.profile));
      setFallback(data.fallback_available === true);
      setCompletedAt(data.profile.setup_completed_at);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const step: WizardStep = WIZARD_STEPS[stepIndex];
  const update = <K extends keyof WizardDraft>(key: K, value: WizardDraft[K]) =>
    setDraft((d) => (d ? { ...d, [key]: value } : d));

  const save = async (body: Record<string, unknown>): Promise<boolean> => {
    if (!canEdit || Object.keys(body).length === 0) return true;
    setSaving(true);
    try {
      const res = await authFetch('/api/ai/agent-profile', { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as { error?: string; profile?: AgentProfile };
      if (!res.ok || !data.profile) {
        toast.error(data.error ?? t('saveFailed'));
        return false;
      }
      setCompletedAt(data.profile.setup_completed_at);
      return true;
    } catch {
      toast.error(t('saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  };

  /** Incomplete hand-over choices are never saved: back to that step, with the reason. */
  const handoffIncomplete = (): boolean => {
    if (!canEdit || !fallback || !draft || !optionsError(draft.handoff)) return false;
    setShowHandoffError(true);
    setStepIndex(WIZARD_STEPS.indexOf('handoff'));
    return true;
  };

  const next = async () => {
    if (!draft || (step === 'handoff' && handoffIncomplete())) return;
    if (await save(draftToInput(draft, step, { fallback }))) setStepIndex((i) => Math.min(WIZARD_STEPS.length - 1, i + 1));
  };

  /** Saves everything, marks setup complete, then turns auto-reply on through the existing AI config. */
  const finish = async () => {
    if (!draft || !canEdit || handoffIncomplete()) return;
    if (!(await save({ ...fullDraftInput(draft, { fallback }), complete_setup: true }))) return;
    setSaving(true);
    try {
      const res = await authFetch('/api/ai/config');
      const config = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        toast.error(t('review.providerMissing'));
        onOpenProvider?.();
        return;
      }
      const enable = await authFetch('/api/ai/config', {
        method: 'POST',
        headers: JSON_HEADERS,
        // Never set up: Bodhinox AI (the server picks it for a first save without a key).
        // Otherwise resend the stored settings unchanged (the key is reused server-side) with auto-reply on.
        body: JSON.stringify(!config.configured ? { key_mode: 'managed', is_active: true, auto_reply_enabled: true } : {
          provider: config.provider,
          model: config.model,
          base_url: config.base_url ?? null,
          system_prompt: config.system_prompt ?? null,
          is_active: true,
          auto_reply_enabled: true,
          auto_reply_max_per_conversation: config.auto_reply_max_per_conversation,
          handoff_agent_id: config.handoff_agent_id ?? null,
        }),
      });
      const result = (await enable.json().catch(() => ({}))) as { error?: string };
      if (!enable.ok) {
        toast.error(result.error ?? t('review.enableFailed'));
        return;
      }
      toast.success(t('review.enabled'));
      onFinished?.();
    } catch {
      toast.error(t('review.enableFailed'));
    } finally {
      setSaving(false);
    }
  };

  if (loadFailed) {
    return (
      <InlineError message={t('loadFailed')} onRetry={() => void load()} />
    );
  }
  if (!draft) {
    return (
      <PageLoading rows={4} />
    );
  }

  const disabled = !canEdit || saving;
  const keywords = parseKeywords(draft.keywords);

  return (
    <div className="space-y-5">
      <SectionHead title={t('title')} body={<>
        {completedAt ? t('completedDescription') : t('description')}
        {!canEdit && <span className="mt-1 block">{t('readOnly')}</span>}
      </>} />

      <div className="space-y-1">
        <ol className="grid grid-cols-6" aria-label={t('progress')}>
          {WIZARD_STEPS.map((s, i) => (
            <li key={s} className="relative min-w-0">
              {i > 0 && (
                <span aria-hidden className={cn('pointer-events-none absolute top-[21px] start-[calc(-50%+18px)] end-[calc(50%+18px)] h-0.5 rounded-full', i <= stepIndex ? 'bg-primary' : 'bg-separator')} />
              )}
              <button
                type="button"
                onClick={() => setStepIndex(i)}
                aria-current={i === stepIndex ? 'step' : undefined}
                className={cn(
                  'flex min-h-11 w-full flex-col items-center gap-1 rounded-xl pt-2 pb-1 text-footnote font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                  i === stepIndex ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span className={cn('grid size-7 place-items-center rounded-full tabular-nums',
                  i === stepIndex ? 'bg-primary text-primary-foreground' : i < stepIndex ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground')}>
                  {i < stepIndex ? <Check aria-hidden className="size-4" /> : i + 1}
                </span>
                <span className="max-w-full truncate max-sm:sr-only">{t(`steps.${s}`)}</span>
              </button>
            </li>
          ))}
        </ol>
        <p aria-hidden className="text-center text-subhead font-medium sm:hidden">{t(`steps.${step}`)}</p>
      </div>

      {step === 'business' && (
        <GroupedList>
          <GroupedListField stacked htmlFor="wiz-website" label={t('business.website')} hint={t('business.websiteHint')}>
            <Input id="wiz-website" type="url" inputMode="url" placeholder="https://example.com" maxLength={2048} className={lineField}
              value={draft.website_url} disabled={disabled} onChange={(e) => update('website_url', e.target.value)} />
          </GroupedListField>
          <GroupedListField stacked htmlFor="wiz-name" label={t('business.name')}>
            <Input id="wiz-name" maxLength={200} value={draft.business_name} disabled={disabled} className={lineField}
              onChange={(e) => update('business_name', e.target.value)} />
          </GroupedListField>
          <GroupedListField stacked htmlFor="wiz-type" label={t('business.type')} hint={t('business.typeHint')}>
            <Input id="wiz-type" maxLength={100} value={draft.business_type} disabled={disabled} className={lineField}
              onChange={(e) => update('business_type', e.target.value)} />
            <div className="flex flex-wrap gap-2 pb-1">
              {BUSINESS_TYPE_SUGGESTIONS.map((type) => {
                const label = t(`business.types.${type}`);
                return (
                  <Chip key={type} active={draft.business_type === label} disabled={disabled}
                    onClick={() => update('business_type', label)}>{label}</Chip>
                );
              })}
            </div>
          </GroupedListField>
        </GroupedList>
      )}

      {step === 'instructions' && (
        <div className="space-y-5">
          <GroupedList>
            <GroupedListField stacked htmlFor="wiz-instructions" label={t('instructions.label')} hint={t('instructions.hint')}>
              <Textarea id="wiz-instructions" rows={7} maxLength={4000} value={draft.instructions} disabled={disabled} className={stackedField}
                placeholder={t('instructions.placeholder')} onChange={(e) => update('instructions', e.target.value)} />
              <p className="text-end text-footnote text-muted-foreground tabular-nums">{draft.instructions.length}/4000</p>
            </GroupedListField>
          </GroupedList>
          <fieldset className="min-w-0">
            <legend className="mb-1.5 px-4 text-body font-medium text-muted-foreground">{t('instructions.tone')}</legend>
            <div className={cn(GROUP_SURFACE, 'flex flex-wrap gap-2 px-4 py-3')}>
              {WIZARD_TONES.map((tone) => (
                <Chip key={tone} active={draft.tone === tone} disabled={disabled}
                  onClick={() => update('tone', draft.tone === tone ? null : tone)}>{t(`tones.${tone}`)}</Chip>
              ))}
            </div>
          </fieldset>
        </div>
      )}

      {step === 'greeting' && (
        <GroupedList>
          <GroupedListField stacked htmlFor="wiz-greeting" label={t('greeting.label')} hint={t('greeting.hint')}>
            <Textarea id="wiz-greeting" rows={4} maxLength={1024} value={draft.greeting} disabled={disabled} className={stackedField}
              placeholder={t('greeting.placeholder')} onChange={(e) => update('greeting', e.target.value)} />
          </GroupedListField>
        </GroupedList>
      )}

      {step === 'handoff' && (
        <div className="space-y-5">
          <GroupedList>
            <GroupedListField stacked htmlFor="wiz-keywords" label={t('handoff.keywords')} hint={t('handoff.keywordsHint')}>
              <Input id="wiz-keywords" value={draft.keywords} disabled={disabled} placeholder={t('handoff.keywordsPlaceholder')} className={lineField}
                onChange={(e) => update('keywords', e.target.value)} />
              {keywords.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pb-1">
                  {keywords.map((k) => <span key={k} className="max-w-full break-words rounded-full bg-muted px-2.5 py-0.5 text-footnote">{k}</span>)}
                </div>
              )}
            </GroupedListField>
            <GroupedListField htmlFor="wiz-low-confidence" label={t('handoff.lowConfidence')} hint={t('handoff.lowConfidenceHint')}>
              <Switch id="wiz-low-confidence" checked={draft.on_low_confidence} disabled={disabled}
                onCheckedChange={(checked) => update('on_low_confidence', checked === true)} />
            </GroupedListField>
            {draft.on_low_confidence && (
              <GroupedListField stacked label={tc('label')}>
                <SegmentedControl<ConfidenceChoice>
                  aria-label={tc('label')}
                  value={confidenceChoiceFor(draft.confidence_threshold)}
                  onValueChange={(choice) => update('confidence_threshold', confidenceChoiceValue(choice))}
                  options={CONFIDENCE_CHOICES.map((c) => ({ value: c.key, label: tc(`choices.${c.key}`), disabled }))}
                />
                <p className="text-footnote text-muted-foreground">{tc(`hints.${confidenceChoiceFor(draft.confidence_threshold)}`)}</p>
              </GroupedListField>
            )}
            <GroupedListField htmlFor="wiz-no-knowledge" label={t('handoff.noKnowledge')} hint={t('handoff.noKnowledgeHint')}>
              <Switch id="wiz-no-knowledge" checked={draft.on_no_knowledge} disabled={disabled}
                onCheckedChange={(checked) => update('on_no_knowledge', checked === true)} />
            </GroupedListField>
            <GroupedListField stacked htmlFor="wiz-turns" label={t('handoff.maxTurns')} hint={t('handoff.maxTurnsHint')}>
              <Input id="wiz-turns" type="number" min={0} max={50} className="w-28 text-end" disabled={disabled}
                value={draft.max_turns_before_handoff}
                onChange={(e) => update('max_turns_before_handoff', Number(e.target.value))} />
            </GroupedListField>
          </GroupedList>
          {fallback && (
            <HandoffOptionsFields idPrefix="wiz-handoff" value={draft.handoff} onChange={(v) => update('handoff', v)}
              disabled={disabled} error={showHandoffError ? optionsError(draft.handoff) : null} showInstagramNote />
          )}
        </div>
      )}

      {step === 'knowledge' && (
        knowledgeSlot ?? (
          <div className={cn(GROUP_SURFACE, 'px-4 py-4 text-body')}>
            <p className="font-medium">{t('knowledge.title')}</p>
            <p className="mt-1 text-muted-foreground">{t('knowledge.placeholder')}</p>
            {onOpenKnowledge && (
              <Button variant="outline" size="sm" className="mt-3 min-h-11 sm:min-h-8" onClick={onOpenKnowledge}>{t('knowledge.open')}</Button>
            )}
          </div>
        )
      )}

      {step === 'review' && (
        <div className="space-y-2">
          <GroupedList>
            <dl>
              <ReviewRow label={t('business.name')} value={draft.business_name} empty={t('review.notSet')} />
              <ReviewRow label={t('business.type')} value={draft.business_type} empty={t('review.notSet')} />
              <ReviewRow label={t('business.website')} value={draft.website_url} empty={t('review.notSet')} />
              <ReviewRow label={t('instructions.tone')} value={draft.tone ? t(`tones.${draft.tone}`) : ''} empty={t('review.notSet')} />
              <ReviewRow label={t('instructions.label')} value={draft.instructions} empty={t('review.notSet')} />
              <ReviewRow label={t('greeting.label')} value={draft.greeting} empty={t('review.notSet')} />
              <ReviewRow label={t('handoff.keywords')} value={keywords.join(', ')} empty={t('review.none')} />
              <ReviewRow label={t('handoff.maxTurns')}
                value={draft.max_turns_before_handoff > 0 ? String(draft.max_turns_before_handoff) : t('review.noLimit')} empty="" />
            </dl>
          </GroupedList>
          <p className="px-4 text-body text-muted-foreground">{t('review.explain')}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button variant="ghost" className="min-h-11 text-body sm:min-h-9" disabled={stepIndex === 0 || saving} onClick={() => setStepIndex((i) => Math.max(0, i - 1))}>
          <ChevronLeft className="me-1 size-4 rtl:-scale-x-100" /> {t('back')}
        </Button>
        {step === 'review' ? (
          <Button className="ms-auto h-auto min-h-11 max-w-full whitespace-normal text-[15px] sm:min-h-9" disabled={disabled} onClick={() => void finish()}>
            {saving ? <Loader2 className="me-1.5 size-4 animate-spin" /> : <Rocket className="me-1.5 size-4" />}
            {t('review.enable')}
          </Button>
        ) : (
          <Button className="ms-auto min-h-11 text-[15px] sm:min-h-9" disabled={saving} onClick={() => void next()}>
            {saving && <Loader2 className="me-1.5 size-4 animate-spin" />}
            {canEdit ? t('saveAndContinue') : t('next')} <ChevronRight className="ms-1 size-4 rtl:-scale-x-100" />
          </Button>
        )}
      </div>
    </div>
  );
}

function Chip({ active, disabled, onClick, children }: { active: boolean; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" disabled={disabled} aria-pressed={active} onClick={onClick}
      className={cn(
        'min-h-9 rounded-full px-3.5 py-1 text-subhead font-medium outline-none transition-colors duration-150 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-60 max-sm:min-h-11 pointer-coarse:min-h-11',
        active ? 'bg-primary/15 text-primary' : 'bg-muted text-foreground hover:bg-muted/70',
      )}>
      {children}
    </button>
  );
}

function ReviewRow({ label, value, empty }: { label: string; value: string; empty: string }) {
  return (
    <div className={cn(ROW_HAIRLINE, 'grid min-h-11 content-center gap-x-4 gap-y-0.5 px-4 py-2.5 text-body sm:grid-cols-[10rem_minmax(0,1fr)]')}>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn('min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]', !value && 'text-muted-foreground italic')}>
        {value ? (value.length > 300 ? `${value.slice(0, 300)}…` : value) : empty}
      </dd>
    </div>
  );
}
