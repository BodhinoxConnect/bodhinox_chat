'use client';

// ============================================================
// SegmentBuilderDialog — a wide side sheet to create or edit a saved segment: a name and
// a list of conditions that must all match, or (Stage 5) any one of
// them (lib/audience/filter), with a live count of matching and
// marketable contacts.
// ============================================================

import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { OptionSelect } from '@/components/ui/option-select';
import { useConsentV2 } from '@/hooks/use-consent-v2';
import { authFetch } from '@/lib/auth/client';
import { chatSourceTrackingUiEnabled } from '@/lib/chat-links/config';
import { fetchRetargetOptions, pickableLists, previewSegment, type ListSummary, type SegmentSummary } from '@/lib/audience/client';
import type { AudienceCondition, AudienceFilter, AudienceMatch } from '@/lib/audience/filter';
import { CAMPAIGN_OUTCOMES } from '@/lib/audience/outcomes';
import type { ChoiceForm } from '@/lib/audience/retarget-options';
import { RFM_GROUPS } from '@/lib/commerce/rfm-groups';
import type { CustomField, Tag } from '@/types';

type Field = AudienceCondition['field'];
const FIELDS: Field[] = ['tags', 'list', 'campaign', 'campaign_button', 'form_answer', 'ad', 'chat_link', 'lead_form', 'custom_field', 'name', 'phone', 'email', 'company', 'created_at', 'opted_out', 'blocked', 'instagram', 'instagram_profile', 'instagram_followers', 'instagram_window', 'whatsapp', 'instagram_subscription', 'consent', 'shop_orders', 'shop_spend', 'shop_order_date', 'shop_bought', 'shop_rfm'];
/** Stage 5 fields, labelled from the Contacts.filters namespace. */
const STAGE5_FIELD_LABELS: Partial<Record<Field, string>> = { whatsapp: 'whatsappField', instagram_subscription: 'instagramSubscriptionField', consent: 'consentField' };
/** The fields offered: "Consent on record" only while the v1.1-i switch is on, "Chat link" only while v1.3-j's is, "Best customers" only while v1.4-i's is. */
export const segmentFields = (consentV2: boolean, chatLinks = chatSourceTrackingUiEnabled(), rfm = false, tools = false): Field[] =>
  FIELDS.filter((f) => (consentV2 || f !== 'consent') && (chatLinks || f !== 'chat_link') && (rfm || f !== 'shop_rfm')
    && (tools || (f !== 'campaign_button' && f !== 'form_answer')));
const CONSENT_KINDS = ['whatsapp_opt_in', 'sms', 'privacy'] as const;
/** Same list as IG_SEGMENT_FACTS in lib/audience/filter (a server module, so not imported here). */
const IG_SEGMENT_FACTS = ['follows_business', 'business_follows', 'is_verified'] as const;
const OPTION_SELECT = 'w-auto min-w-0 max-w-full';

function blank(field: Field): AudienceCondition {
  switch (field) {
    case 'tags': return { field, op: 'has_any', tagIds: [] };
    case 'list': return { field, op: 'in_any', listIds: [] };
    case 'campaign': return { field, broadcastId: '', op: 'received' };
    case 'campaign_button': return { field, broadcastId: '', button: '', op: 'tapped' };
    case 'form_answer': return { field, formId: '', questionId: '', optionId: '', op: 'answered' };
    case 'custom_field': return { field, fieldId: '', op: 'is', value: '' };
    case 'created_at': return { field, op: 'after', value: new Date().toISOString().slice(0, 10) };
    case 'opted_out':
    case 'blocked': return { field, op: 'is', value: false };
    case 'ad': return { field, op: 'clicked_any', adIds: [] };
    case 'chat_link': return { field, op: 'came_any', linkIds: [] };
    case 'lead_form': return { field, op: 'submitted_any', formIds: [] };
    case 'instagram': return { field, op: 'has_identity' };
    case 'instagram_profile': return { field, fact: 'follows_business', op: 'is_true' };
    case 'instagram_followers': return { field, op: 'at_least', value: 1000 };
    case 'instagram_window': return { field, op: 'open' };
    case 'whatsapp': return { field, op: 'has_number' };
    case 'instagram_subscription': return { field, op: 'subscribed' };
    case 'consent': return { field, kind: 'whatsapp_opt_in', op: 'given' };
    case 'shop_orders': return { field, op: 'at_least', value: 1 };
    case 'shop_spend': return { field, op: 'at_least', value: 100000 };
    case 'shop_order_date': return { field, which: 'last', op: 'before', value: new Date().toISOString().slice(0, 10) };
    case 'shop_bought': return { field, op: 'bought', productId: '' };
    case 'shop_rfm': return { field, op: 'in_any', groups: ['champions'] };
    default: return { field, op: 'contains', value: '' };
  }
}

/** Meta ids typed as a comma- or space-separated list (digits only, at most 50). */
function parseIds(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((part) => part.replace(/\D/g, '').slice(0, 32)).filter(Boolean))].slice(0, 50);
}

/** Keeps the typed text (so separators can be typed) and reports the parsed ids. */
function IdListInput({ ids, onChange, label, placeholder }: { ids: string[]; onChange: (ids: string[]) => void; label: string; placeholder: string }) {
  const [text, setText] = useState(ids.join(', '));
  // An outside change (field switch, prefill) replaces the text; our own edits parse to the same ids.
  if (parseIds(text).join(',') !== ids.join(',')) setText(ids.join(', '));
  return (
    <Input aria-label={label} className="w-64" inputMode="numeric" placeholder={placeholder} value={text}
      onChange={(e) => { setText(e.target.value); onChange(parseIds(e.target.value)); }} />
  );
}

function complete(c: AudienceCondition): boolean {
  if (c.field === 'tags') return c.tagIds.length > 0;
  if (c.field === 'list') return c.listIds.length > 0;
  if (c.field === 'campaign') return c.broadcastId !== '';
  if (c.field === 'campaign_button') return Boolean(c.broadcastId && c.button);
  if (c.field === 'form_answer') return Boolean(c.formId && c.questionId && c.optionId);
  if (c.field === 'shop_rfm') return c.groups.length > 0;
  if (c.field === 'custom_field' && !c.fieldId) return false;
  if (c.field === 'shop_bought') return Boolean(c.productId || c.categoryId);
  if ('value' in c && typeof c.value === 'string' && ['is', 'is_not', 'contains'].includes(c.op)) return c.value.trim().length > 0;
  return true;
}

/** "Best customers" is offered while the groups can be used, and always for a segment that already has it. */
export const offersRfm = (rfmOn: boolean, segment: Pick<SegmentSummary, 'filter'> | null): boolean =>
  rfmOn || Boolean(segment?.filter.conditions.some((c) => c.field === 'shop_rfm'));

/** The v3.1-b conditions are offered while the audience tools are on, and always for a segment that already has one. */
export const offersAudienceTools = (toolsOn: boolean, segment: Pick<SegmentSummary, 'filter'> | null): boolean =>
  toolsOn || Boolean(segment?.filter.conditions.some((c) => c.field === 'campaign_button' || c.field === 'form_answer'));

/** The choices of a select, with a saved value the server no longer lists kept as one more choice. */
export function withSaved(options: { value: string; label: string }[], saved: string, label: string): { value: string; label: string }[] {
  return saved && !options.some((o) => o.value === saved) ? [...options, { value: saved, label }] : options;
}

export function SegmentBuilderDialog({
  open,
  onOpenChange,
  segment,
  tags,
  lists,
  campaigns,
  customFields,
  onSaved,
  initialConditions,
  initialName,
  rfmOn = false,
  toolsOn = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Edit this segment, or create a new one when null. */
  segment: SegmentSummary | null;
  tags: Tag[];
  lists: ListSummary[];
  /** Earlier campaigns for retargeting conditions. */
  campaigns: { id: string; name: string }[];
  customFields: CustomField[];
  onSaved: (segment: SegmentSummary) => void;
  /** Prefill a new segment with these conditions (the Ads page's Retarget action); ignored when editing. */
  initialConditions?: AudienceCondition[];
  /** Starting name for a new segment (e.g. from an ad). */
  initialName?: string;
  /** Offer the automatic best-customer groups (v1.4-i): the server says whether they are on and calculated. */
  rfmOn?: boolean;
  /** Offer "tapped a campaign button" and "answered a form question" (v3.1-b): the server says whether they are on. */
  toolsOn?: boolean;
}) {
  const t = useTranslations('Contacts.segments');
  const tf = useTranslations('Contacts.filters');
  const ts = useTranslations('Contacts.channelStatus');
  // v1.1-i: offered while its switch is on; a saved segment that already uses it keeps its label.
  const consentV2 = useConsentV2() || Boolean(segment?.filter.conditions.some((c) => c.field === 'consent'));
  const chatLinksOn = chatSourceTrackingUiEnabled() || Boolean(segment?.filter.conditions.some((c) => c.field === 'chat_link'));
  const rfmOffered = offersRfm(rfmOn, segment);
  const toolsOffered = offersAudienceTools(toolsOn, segment);
  const fieldOptions = useMemo(() => segmentFields(consentV2, chatLinksOn, rfmOffered, toolsOffered).map((f) => {
    const stage5 = STAGE5_FIELD_LABELS[f];
    return { value: f, label: stage5 ? tf(stage5) : t(`fields.${f}`) };
  }), [t, tf, consentV2, chatLinksOn, rfmOffered, toolsOffered]);
  const [name, setName] = useState('');
  const [conditions, setConditions] = useState<AudienceCondition[]>([]);
  const [match, setMatch] = useState<AudienceMatch>('all');
  const [count, setCount] = useState<{ total: number; sendable: number } | null>(null);
  const [saving, setSaving] = useState(false);
  // Shop products and categories for "bought" conditions, read once when one is first added.
  const [shopItems, setShopItems] = useState<{ products: { id: string; name: string }[]; categories: { id: string; name: string }[] } | null>(null);
  const needsShopItems = open && conditions.some((c) => c.field === 'shop_bought');
  useEffect(() => {
    if (!needsShopItems || shopItems) return;
    Promise.all([
      authFetch('/api/commerce/shop/products?status=all&limit=100', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : { products: [] })),
      authFetch('/api/commerce/shop/categories', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : { categories: [] })),
    ]).then(([p, c]) => setShopItems({ products: p.products ?? [], categories: c.categories ?? [] })).catch(() => setShopItems({ products: [], categories: [] }));
  }, [needsShopItems, shopItems]);

  // Tracked chat links, read once when a "came from" condition is first added (names only, every member).
  const [chatLinks, setChatLinks] = useState<{ id: string; name: string }[] | null>(null);
  const needsChatLinks = open && conditions.some((c) => c.field === 'chat_link');
  useEffect(() => {
    if (!needsChatLinks || chatLinks) return;
    authFetch('/api/chat-links?names=1', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : { links: [] }))
      .then((body) => setChatLinks(body.links ?? [])).catch(() => setChatLinks([]));
  }, [needsChatLinks, chatLinks]);

  // v3.1-b: the forms with choice questions, read once when a form-answer condition is first shown.
  const [forms, setForms] = useState<ChoiceForm[] | null>(null);
  const needsForms = open && conditions.some((c) => c.field === 'form_answer');
  useEffect(() => {
    if (!needsForms || forms) return;
    fetchRetargetOptions().then((body) => setForms(body?.forms ?? [])).catch(() => setForms([]));
  }, [needsForms, forms]);

  // v3.1-b: the reply buttons of each campaign a condition names, read once per campaign.
  const [buttons, setButtons] = useState<Record<string, string[]>>({});
  const buttonCampaigns = open
    ? [...new Set(conditions.flatMap((c) => (c.field === 'campaign_button' && c.broadcastId ? [c.broadcastId] : [])))].join(',') : '';
  useEffect(() => {
    for (const id of buttonCampaigns.split(',')) {
      if (!id || buttons[id]) continue;
      const store = (labels: string[]) => setButtons((prev) => (prev[id] ? prev : { ...prev, [id]: labels }));
      fetchRetargetOptions(id).then((body) => store(body?.buttons ?? [])).catch(() => store([]));
    }
  }, [buttonCampaigns, buttons]);

  // By value, so a parent passing a fresh array each render does not reset the editor.
  const initialKey = JSON.stringify(initialConditions ?? null);
  useEffect(() => {
    if (!open) return;
    const prefill = JSON.parse(initialKey) as AudienceCondition[] | null;
    setName(segment?.name ?? initialName?.slice(0, 100) ?? '');
    setConditions(segment?.filter.conditions ?? (prefill?.length ? prefill.slice(0, 20) : [blank('tags')]));
    setMatch(segment?.filter.match ?? 'all');
    setCount(null);
  }, [open, segment, initialKey, initialName]);

  const ready = conditions.length > 0 && conditions.every(complete);
  // 'all' is sent as no `match` key, exactly the filter every earlier segment saved.
  const filter: AudienceFilter = useMemo(
    () => (match === 'any' ? { conditions, match } : { conditions }),
    [conditions, match],
  );
  const filterKey = useMemo(() => JSON.stringify(filter), [filter]);

  // Live count, debounced so typing does not fire a request per key.
  useEffect(() => {
    if (!open || !ready) return setCount(null);
    const timer = setTimeout(() => {
      previewSegment({ filter }).then(setCount).catch(() => setCount(null));
    }, 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ready, filterKey]);

  function update(index: number, next: AudienceCondition) {
    setConditions((prev) => prev.map((c, i) => (i === index ? next : c)));
  }

  async function save() {
    setSaving(true);
    try {
      const res = await authFetch(segment ? `/api/segments/${segment.id}` : '/api/segments', {
        method: segment ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), filter }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || t('saveFailed'));
        return;
      }
      toast.success(t('saved'));
      onSaved(payload.segment as SegmentSummary);
      onOpenChange(false);
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" size="xl" className="gap-0 p-0" data-support-area="contacts.segments.builder">
        <SheetHeader className="border-b border-border/50 pe-12">
          <SheetTitle>{segment ? t('editTitle') : t('newTitle')}</SheetTitle>
          <SheetDescription>{t('builderDesc')}</SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          <div className="space-y-1.5">
            <Label htmlFor="segment-name" className="text-muted-foreground">{t('nameLabel')}</Label>
            <Input id="segment-name" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder={t('namePlaceholder')} />
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label className="text-muted-foreground">{t('conditionsLabel')}</Label>
              <SegmentedControl<AudienceMatch>
                aria-label={tf('matchLabel')}
                size="sm"
                value={match}
                onValueChange={setMatch}
                options={[{ value: 'all', label: tf('matchAll') }, { value: 'any', label: tf('matchAny') }]}
              />
            </div>
            {conditions.map((c, index) => (
              <div key={index} className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-2" data-testid="segment-condition">
                <OptionSelect
                  aria-label={t('fieldLabel')}
                  className={OPTION_SELECT}
                  value={c.field}
                  onValueChange={(v) => update(index, blank(v as Field))}
                  options={fieldOptions}
                />

                {c.field === 'tags' && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as 'has_any' | 'has_none' })}
                      options={[{ value: 'has_any', label: t('ops.has_any') }, { value: 'has_none', label: t('ops.has_none') }]} />
                    <div className="flex flex-wrap gap-1">
                      {tags.map((tag) => {
                        const on = c.tagIds.includes(tag.id);
                        return (
                          <button key={tag.id} type="button" aria-pressed={on}
                            onClick={() => update(index, { ...c, tagIds: on ? c.tagIds.filter((id) => id !== tag.id) : [...c.tagIds, tag.id] })}
                            className={`rounded-full border px-2 py-0.5 text-xs ${on ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground'}`}>
                            {tag.name}
                          </button>
                        );
                      })}
                      {tags.length === 0 && <span className="text-xs text-muted-foreground">{t('noTags')}</span>}
                    </div>
                  </>
                )}

                {c.field === 'list' && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as 'in_any' | 'in_none' })}
                      options={[{ value: 'in_any', label: t('ops.in_any') }, { value: 'in_none', label: t('ops.in_none') }]} />
                    <div className="flex flex-wrap gap-1">
                      {pickableLists(lists, c.listIds).map((list) => {
                        const on = c.listIds.includes(list.id);
                        return (
                          <button key={list.id} type="button" aria-pressed={on}
                            onClick={() => update(index, { ...c, listIds: on ? c.listIds.filter((id) => id !== list.id) : [...c.listIds, list.id] })}
                            className={`rounded-full border px-2 py-0.5 text-xs ${on ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground'}`}>
                            {list.name}
                          </button>
                        );
                      })}
                      {pickableLists(lists, c.listIds).length === 0 && <span className="text-xs text-muted-foreground">{t('noLists')}</span>}
                    </div>
                  </>
                )}

                {c.field === 'shop_rfm' && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={[{ value: 'in_any', label: t('ops.in_any') }, { value: 'in_none', label: t('ops.in_none') }]} />
                    <div className="flex flex-wrap gap-1">
                      {RFM_GROUPS.map((group) => {
                        const on = c.groups.includes(group);
                        return (
                          <button key={group} type="button" aria-pressed={on}
                            onClick={() => update(index, { ...c, groups: on ? c.groups.filter((g) => g !== group) : [...c.groups, group] })}
                            className={`rounded-full border px-2 py-0.5 text-xs ${on ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground'}`}>
                            {t(`rfm.groups.${group}`)}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}

                {c.field === 'campaign' && (
                  <>
                    <OptionSelect aria-label={t('campaignLabel')} className={OPTION_SELECT} value={c.broadcastId}
                      onValueChange={(v) => update(index, { ...c, broadcastId: v })}
                      options={[
                        { value: '', label: t('chooseCampaign') },
                        ...campaigns.map((b) => ({ value: b.id, label: b.name })),
                        // A saved condition may name a campaign older than the recent list.
                        ...(c.broadcastId && !campaigns.some((b) => b.id === c.broadcastId) ? [{ value: c.broadcastId, label: t('olderCampaign') }] : []),
                      ]} />
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={CAMPAIGN_OUTCOMES.map((op) => ({ value: op, label: t(`campaignOps.${op}`) }))} />
                  </>
                )}

                {c.field === 'campaign_button' && (
                  <>
                    <OptionSelect aria-label={t('campaignLabel')} className={OPTION_SELECT} value={c.broadcastId}
                      onValueChange={(v) => update(index, { ...c, broadcastId: v, button: '' })}
                      options={withSaved([{ value: '', label: t('chooseCampaign') }, ...campaigns.map((b) => ({ value: b.id, label: b.name }))],
                        c.broadcastId, t('olderCampaign'))} />
                    <span className="text-xs text-muted-foreground">{t('ops.tapped')}</span>
                    {c.broadcastId && buttons[c.broadcastId]?.length === 0 && !c.button ? (
                      <span className="text-xs text-muted-foreground">{t('noReplyButtons')}</span>
                    ) : (
                      <OptionSelect aria-label={t('chooseButton')} className={OPTION_SELECT} value={c.button} disabled={!c.broadcastId}
                        onValueChange={(v) => update(index, { ...c, button: v })}
                        options={withSaved([{ value: '', label: t('chooseButton') },
                          ...(buttons[c.broadcastId] ?? []).map((label) => ({ value: label, label }))], c.button, c.button)} />
                    )}
                  </>
                )}

                {c.field === 'form_answer' && (() => {
                  const questions = forms?.find((f) => f.id === c.formId)?.questions ?? [];
                  const answers = questions.find((q) => q.id === c.questionId)?.options ?? [];
                  return (
                    <>
                      <OptionSelect aria-label={t('chooseForm')} className={OPTION_SELECT} value={c.formId}
                        onValueChange={(v) => update(index, { ...c, formId: v, questionId: '', optionId: '' })}
                        options={withSaved([{ value: '', label: t('chooseForm') }, ...(forms ?? []).map((f) => ({ value: f.id, label: f.name }))],
                          c.formId, t('notListed'))} />
                      <OptionSelect aria-label={t('chooseQuestion')} className={OPTION_SELECT} value={c.questionId} disabled={!c.formId}
                        onValueChange={(v) => update(index, { ...c, questionId: v, optionId: '' })}
                        options={withSaved([{ value: '', label: t('chooseQuestion') }, ...questions.map((q) => ({ value: q.id, label: q.label }))],
                          c.questionId, t('notListed'))} />
                      <span className="text-xs text-muted-foreground">{t('ops.answered')}</span>
                      <OptionSelect aria-label={t('chooseAnswer')} className={OPTION_SELECT} value={c.optionId} disabled={!c.questionId}
                        onValueChange={(v) => update(index, { ...c, optionId: v })}
                        options={withSaved([{ value: '', label: t('chooseAnswer') }, ...answers.map((o) => ({ value: o.id, label: o.title }))],
                          c.optionId, t('notListed'))} />
                    </>
                  );
                })()}

                {c.field === 'ad' && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={[{ value: 'clicked_any', label: t('ops.clicked_any') }, { value: 'clicked_none', label: t('ops.clicked_none') }]} />
                    <IdListInput ids={c.adIds} label={t('adIdsLabel')} placeholder={t('adIdsPlaceholder')}
                      onChange={(adIds) => update(index, { ...c, adIds })} />
                    {c.adIds.length === 0 && <span className="text-xs text-muted-foreground">{t('anyAd')}</span>}
                  </>
                )}

                {c.field === 'chat_link' && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={[{ value: 'came_any', label: t('ops.came_any') }, { value: 'came_none', label: t('ops.came_none') }]} />
                    <div className="flex flex-wrap gap-1">
                      {(chatLinks ?? []).map((link) => {
                        const on = c.linkIds.includes(link.id);
                        return (
                          <button key={link.id} type="button" aria-pressed={on} disabled={!on && c.linkIds.length >= 50}
                            onClick={() => update(index, { ...c, linkIds: on ? c.linkIds.filter((id) => id !== link.id) : [...c.linkIds, link.id] })}
                            className={`rounded-full border px-2 py-0.5 text-xs ${on ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground'}`}>
                            {link.name}
                          </button>
                        );
                      })}
                    </div>
                    <span className="text-xs text-muted-foreground">{c.linkIds.length ? t('chatLinksChosen', { count: c.linkIds.length }) : t('anyChatLink')}</span>
                  </>
                )}

                {c.field === 'lead_form' && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={[{ value: 'submitted_any', label: t('ops.submitted_any') }, { value: 'submitted_none', label: t('ops.submitted_none') }]} />
                    <IdListInput ids={c.formIds} label={t('formIdsLabel')} placeholder={t('formIdsPlaceholder')}
                      onChange={(formIds) => update(index, { ...c, formIds })} />
                    {c.formIds.length === 0 && <span className="text-xs text-muted-foreground">{t('anyForm')}</span>}
                  </>
                )}

                {c.field === 'custom_field' && (
                  <>
                    <OptionSelect aria-label={t('customFieldLabel')} className={OPTION_SELECT} value={c.fieldId}
                      onValueChange={(v) => update(index, { ...c, fieldId: v })}
                      options={[{ value: '', label: t('chooseField') }, ...customFields.map((f) => ({ value: f.id, label: f.field_name }))]} />
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={(['is', 'is_not', 'contains', 'is_empty', 'is_not_empty'] as const).map((op) => ({ value: op, label: t(`ops.${op}`) }))} />
                    {['is', 'is_not', 'contains'].includes(c.op) && (
                      <Input aria-label={t('valueLabel')} className="w-40" value={c.value ?? ''} onChange={(e) => update(index, { ...c, value: e.target.value })} />
                    )}
                  </>
                )}

                {(c.field === 'name' || c.field === 'phone' || c.field === 'email' || c.field === 'company') && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={(['contains', 'is_empty', 'is_not_empty'] as const).map((op) => ({ value: op, label: t(`ops.${op}`) }))} />
                    {c.op === 'contains' && (
                      <Input aria-label={t('valueLabel')} className="w-40" value={c.value ?? ''} onChange={(e) => update(index, { ...c, value: e.target.value })} />
                    )}
                  </>
                )}

                {c.field === 'created_at' && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as 'before' | 'after' })}
                      options={[{ value: 'after', label: t('ops.after') }, { value: 'before', label: t('ops.before') }]} />
                    <Input aria-label={t('valueLabel')} type="date" className="w-40" value={c.value}
                      onChange={(e) => update(index, { ...c, value: e.target.value })} />
                  </>
                )}

                {c.field === 'instagram' && (
                  <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                    onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                    options={[{ value: 'has_identity', label: t('ops.has_identity') }, { value: 'has_no_identity', label: t('ops.has_no_identity') }]} />
                )}

                {c.field === 'instagram_profile' && (
                  <>
                    <OptionSelect aria-label={t('igFactLabel')} className={OPTION_SELECT} value={c.fact}
                      onValueChange={(v) => update(index, { ...c, fact: v as typeof c.fact })}
                      options={IG_SEGMENT_FACTS.map((fact) => ({ value: fact, label: t(`igFacts.${fact}`) }))} />
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={(['is_true', 'is_false', 'is_unknown'] as const).map((op) => ({ value: op, label: t(`ops.${op}`) }))} />
                    <span className="text-xs text-muted-foreground">{t('igFreshness')}</span>
                  </>
                )}

                {c.field === 'instagram_followers' && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={[{ value: 'at_least', label: t('ops.at_least') }, { value: 'at_most', label: t('ops.at_most') }]} />
                    <Input aria-label={t('followersLabel')} type="number" min={0} className="w-32" value={c.value}
                      onChange={(e) => update(index, { ...c, value: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
                    <span className="text-xs text-muted-foreground">{t('igFreshness')}</span>
                  </>
                )}

                {c.field === 'instagram_window' && (
                  <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                    onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                    options={[{ value: 'open', label: t('ops.open') }, { value: 'closed', label: t('ops.closed') }]} />
                )}

                {c.field === 'whatsapp' && (
                  <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                    onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                    options={[{ value: 'has_number', label: tf('hasWhatsApp') }, { value: 'has_no_number', label: tf('hasNoWhatsApp') }]} />
                )}

                {c.field === 'instagram_subscription' && (
                  <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                    onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                    options={[{ value: 'subscribed', label: ts('subscribed') }, { value: 'unsubscribed', label: ts('unsubscribed') }]} />
                )}

                {c.field === 'consent' && (
                  <>
                    <OptionSelect aria-label={tf('consentField')} className={OPTION_SELECT} value={c.kind}
                      onValueChange={(v) => update(index, { ...c, kind: v as typeof c.kind })}
                      options={CONSENT_KINDS.map((kind) => ({ value: kind, label: tf(`consentKind.${kind}`) }))} />
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={[{ value: 'given', label: tf('consentGiven') }, { value: 'not_given', label: tf('consentNotGiven') }]} />
                  </>
                )}

                {(c.field === 'shop_orders' || c.field === 'shop_spend') && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as typeof c.op })}
                      options={[{ value: 'at_least', label: t('ops.at_least') }, { value: 'at_most', label: t('ops.at_most') }]} />
                    <Input aria-label={c.field === 'shop_orders' ? t('shopOrdersLabel') : t('shopSpendLabel')} type="number" min={0} className="w-32" value={c.value}
                      onChange={(e) => update(index, { ...c, value: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
                    <span className="text-xs text-muted-foreground">{c.field === 'shop_spend' ? t('shopSpendHint') : t('shopCounted')}</span>
                  </>
                )}

                {c.field === 'shop_order_date' && (
                  <>
                    <OptionSelect aria-label={t('shopWhichLabel')} className={OPTION_SELECT} value={c.which}
                      onValueChange={(v) => update(index, { ...c, which: v as 'first' | 'last' })}
                      options={[{ value: 'first', label: t('shopFirstOrder') }, { value: 'last', label: t('shopLastOrder') }]} />
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as 'before' | 'after' })}
                      options={[{ value: 'after', label: t('ops.after') }, { value: 'before', label: t('ops.before') }]} />
                    <Input aria-label={t('valueLabel')} type="date" className="w-40" value={c.value}
                      onChange={(e) => update(index, { ...c, value: e.target.value })} />
                  </>
                )}

                {c.field === 'shop_bought' && (
                  <>
                    <OptionSelect aria-label={t('operatorLabel')} className={OPTION_SELECT} value={c.op}
                      onValueChange={(v) => update(index, { ...c, op: v as 'bought' | 'not_bought' })}
                      options={[{ value: 'bought', label: t('ops.bought') }, { value: 'not_bought', label: t('ops.not_bought') }]} />
                    <OptionSelect
                      aria-label={t('shopTargetLabel')}
                      className={OPTION_SELECT}
                      value={c.categoryId ? `c:${c.categoryId}` : `p:${c.productId ?? ''}`}
                      onValueChange={(value) => {
                        const [kind, id] = [value.slice(0, 1), value.slice(2)];
                        update(index, { field: 'shop_bought', op: c.op, ...(kind === 'c' ? { categoryId: id } : { productId: id }) });
                      }}
                      options={[
                        { value: 'p:', label: t('chooseShopTarget') },
                        ...(shopItems?.products ?? []).map((p) => ({ value: `p:${p.id}`, label: p.name, group: t('shopProducts') })),
                        ...(c.productId && !(shopItems?.products ?? []).some((p) => p.id === c.productId) ? [{ value: `p:${c.productId}`, label: t('olderProduct'), group: t('shopProducts') }] : []),
                        ...(shopItems?.categories ?? []).map((cat) => ({ value: `c:${cat.id}`, label: cat.name, group: t('shopCategories') })),
                        ...(c.categoryId && !(shopItems?.categories ?? []).some((cat) => cat.id === c.categoryId) ? [{ value: `c:${c.categoryId}`, label: t('olderCategory'), group: t('shopCategories') }] : []),
                      ]}
                    />
                  </>
                )}

                {(c.field === 'opted_out' || c.field === 'blocked') && (
                  <OptionSelect aria-label={t('valueLabel')} className={OPTION_SELECT} value={String(c.value)}
                    onValueChange={(v) => update(index, { ...c, value: v === 'true' })}
                    options={[{ value: 'true', label: t('yes') }, { value: 'false', label: t('no') }]} />
                )}

                <Button type="button" variant="ghost" size="sm" className="ms-auto" aria-label={t('removeCondition')}
                  disabled={conditions.length === 1}
                  onClick={() => setConditions((prev) => prev.filter((_, i) => i !== index))}>
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" disabled={conditions.length >= 20}
              onClick={() => setConditions((prev) => [...prev, blank('name')])}>
              <Plus className="size-4" />
              {t('addCondition')}
            </Button>
            <p className="text-xs text-muted-foreground">{match === 'any' ? tf('anyMustMatch') : t('allMustMatch')}</p>
          </div>

          <p className="text-sm text-foreground" data-testid="segment-count" aria-live="polite">
            {count ? t('matchCount', { total: count.total, sendable: count.sendable }) : ready ? t('counting') : t('incomplete')}
          </p>
        </div>

        <SheetFooter className="flex-row justify-end border-t border-border/50">
          <Button variant="outline" onClick={() => onOpenChange(false)} className="border-border text-muted-foreground hover:bg-muted">
            {t('cancel')}
          </Button>
          <Button onClick={save} disabled={saving || !ready || !name.trim()}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            {t('save')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
