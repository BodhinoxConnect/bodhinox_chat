'use client';

// CommerceFollowupsEditor — reminders 2 and 3 of a connected store's abandoned checkout (v1.4-c), under the store's own
// message rules (WooCommerce, Shopify). Renders nothing while the server says the switch is off. One row per reminder; the
// row opens a sheet with template, delay after the reminder before it, and the variable → field mapping. The number and
// the on/off come from the "Checkout abandoned" message. /api/integrations/commerce-rules/followups: members read, admins save.

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import type { CommerceFollowupStep } from '@/lib/commerce/event-followups';
import type { CommerceSource } from '@/lib/commerce/event-rules';
import { createClient } from '@/lib/data/client';
import { templateVariables } from './commerce-rules-editor';
import { SettingsGroup, SettingsSheetFooter } from './settings-row';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';

const URL = '/api/integrations/commerce-rules/followups';
const MAX_STEPS = 2;
/** The menu value standing for an empty choice. */
const NONE = '__none__';

interface TemplateOption { name: string; language: string | null; body_text: string | null }
export interface FollowupsView { enabled: boolean; rule_exists: boolean; steps: CommerceFollowupStep[] }
/** One step as typed. `template` is "name|language". */
export interface FollowupDraft { template: string; hours: string; map: Record<string, string> }

const keyOf = (name: string, language: string | null) => `${name}|${language ?? ''}`;

export const toFollowupDraft = (step?: CommerceFollowupStep): FollowupDraft => step
  ? { template: keyOf(step.template_name, step.template_language), hours: String(Math.round((step.delay_minutes / 60) * 100) / 100), map: step.variable_map }
  : { template: '', hours: '24', map: {} };

/** The step to save; null when the delay is missing or not between 1 and 168 hours. */
export function fromFollowupDraft(draft: FollowupDraft, variables: number): CommerceFollowupStep | null {
  const minutes = draft.hours.trim() ? Math.round(Number(draft.hours) * 60) : NaN;
  if (!(minutes >= 60 && minutes <= 10_080)) return null;
  const [name, language] = draft.template.split('|');
  return {
    template_name: name, template_language: language || null, delay_minutes: minutes,
    variable_map: Object.fromEntries(Object.entries(draft.map).filter(([n, field]) => Number(n) <= variables && field)),
  };
}

export function CommerceFollowupsEditor({ source, fields, fieldLabel }: {
  source: CommerceSource;
  /** Event fields a template variable can show. */
  fields: readonly string[];
  fieldLabel: (field: string) => string;
}) {
  const t = useTranslations('Integrations.commerceFollowups');
  const { canEditSettings } = useAuth();
  const [view, setView] = useState<FollowupsView | null>(null);
  const [templates, setTemplates] = useState<TemplateOption[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [draft, setDraft] = useState<FollowupDraft>(toFollowupDraft());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await authFetch(`${URL}?source=${source}`, { cache: 'no-store' });
      const data = (await res.json().catch(() => null)) as FollowupsView | null;
      if (!res.ok || !data) return void toast.error(t('loadFailed'));
      setView(data);
      if (!data.enabled) return;
      const tpl = await createClient().from('message_templates').select('name,language,body_text,template_kind').eq('status', 'APPROVED').order('name');
      setTemplates(((tpl.data as (TemplateOption & { template_kind?: string | null })[] | null) ?? []).filter((x) => !isProductTemplateKind(x.template_kind)));
    } catch {
      toast.error(t('loadFailed'));
    }
  }, [source, t]);
  useEffect(() => { void load(); }, [load]);

  async function save(steps: CommerceFollowupStep[]) {
    setBusy(true);
    try {
      const res = await authFetch(URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source, steps: steps.map((s) => ({
          templateName: s.template_name, templateLanguage: s.template_language, delayMinutes: s.delay_minutes, variableMap: s.variable_map })) }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<FollowupsView> & { code?: string };
      if (!res.ok || !data.steps) return void toast.error(data.code && t.has(`errors.${data.code}`) ? t(`errors.${data.code}`) : t('saveFailed'));
      setView({ enabled: true, rule_exists: true, steps: data.steps });
      setOpen(null);
      toast.success(t('saved'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (!view?.enabled) return null;
  const steps = view.steps;
  const count = templateVariables(templates.find((x) => keyOf(x.name, x.language) === draft.template), draft.map, !!draft.template);
  const edit = (index: number) => {
    setDraft(toFollowupDraft(steps[index]));
    setOpen(index);
  };
  const submit = () => {
    if (open === null) return;
    const step = fromFollowupDraft(draft, count);
    if (!step) return void toast.error(t('errors.delay_invalid'));
    void save([...steps.slice(0, open), step, ...steps.slice(open + 1)]);
  };

  return (
    <>
      <FollowupsList view={view} canEdit={canEditSettings} onOpen={edit} />
      <Sheet open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <SheetContent size="md" className="overflow-y-auto">
          {open !== null && (
            <>
              <SheetHeader>
                <SheetTitle>{t('step', { number: open + 2 })}</SheetTitle>
                <SheetDescription>{t('description')}</SheetDescription>
              </SheetHeader>
              <div className="space-y-4 px-4">
                <div className="space-y-1.5">
                  <Label htmlFor={`${source}-followup-template`}>{t('template')}</Label>
                  <OptionSelect
                    id={`${source}-followup-template`}
                    value={draft.template}
                    disabled={!canEditSettings || busy}
                    placeholder={t('chooseTemplate')}
                    onValueChange={(template) => setDraft((d) => ({ ...d, template }))}
                    options={[
                      ...(draft.template && !templates.some((x) => keyOf(x.name, x.language) === draft.template)
                        ? [{ value: draft.template, label: draft.template.replaceAll('|', ' · ') }] : []),
                      ...templates.map((x) => ({ value: keyOf(x.name, x.language), label: x.language ? `${x.name} · ${x.language}` : x.name })),
                    ]}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${source}-followup-delay`}>{t('delayHours')}</Label>
                  <Input
                    id={`${source}-followup-delay`}
                    inputMode="decimal"
                    value={draft.hours}
                    disabled={!canEditSettings || busy}
                    onChange={(e) => setDraft((d) => ({ ...d, hours: e.target.value }))}
                  />
                </div>
                {count > 0 && (
                  <div className="space-y-2">
                    <p className="text-foreground text-sm font-medium">{t('variables')}</p>
                    {Array.from({ length: count }, (_, i) => String(i + 1)).map((n) => (
                      <div key={n} className="flex items-center gap-2 text-sm">
                        <span className="text-muted-foreground w-12 shrink-0 font-mono text-xs">{`{{${n}}}`}</span>
                        <OptionSelect
                          id={`${source}-followup-var-${n}`}
                          aria-label={`{{${n}}}`}
                          value={draft.map[n] || NONE}
                          disabled={!canEditSettings || busy}
                          onValueChange={(field) => setDraft((d) => ({ ...d, map: { ...d.map, [n]: field === NONE ? '' : field } }))}
                          options={[{ value: NONE, label: t('noValue') }, ...fields.map((f) => ({ value: f, label: fieldLabel(f) }))]}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {canEditSettings && (
                <SettingsSheetFooter cancel flush>
                  {/* Only the last one: removing reminder 2 would silently turn reminder 3 into it. */}
                  {open === steps.length - 1 && (
                    <Button type="button" variant="outline" disabled={busy} onClick={() => void save(steps.slice(0, -1))}>{t('remove')}</Button>
                  )}
                  <Button type="button" disabled={busy || !draft.template} onClick={submit}>
                    {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                    {t('save')}
                  </Button>
                </SettingsSheetFooter>
              )}
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}

export function FollowupsList({ view, canEdit, onOpen }: { view: FollowupsView; canEdit: boolean; onOpen: (index: number) => void }) {
  const t = useTranslations('Integrations.commerceFollowups');
  return (
    <SettingsGroup title={t('title')} footer={t('description')}>
      {!view.rule_exists ? (
        <GroupedListRow title={<span className="text-muted-foreground">{t('needsRule')}</span>} className="[&_.truncate]:whitespace-normal" />
      ) : (
        <>
          {view.steps.map((step, i) => (
            <GroupedListRow
              key={i}
              title={<span className="font-medium">{t('step', { number: i + 2 })}</span>}
              subtitle={[step.template_name, t('afterPrevious', { hours: Math.round((step.delay_minutes / 60) * 100) / 100 })].join(' · ')}
              chevron
              onClick={() => onOpen(i)}
            />
          ))}
          {canEdit && view.steps.length < MAX_STEPS && (
            <GroupedListRow
              title={<span className="text-primary flex items-center gap-2"><Plus className="size-4" aria-hidden />{t('add')}</span>}
              onClick={() => onOpen(view.steps.length)}
            />
          )}
          {!canEdit && view.steps.length === 0 && <GroupedListRow title={<span className="text-muted-foreground">{t('none')}</span>} />}
        </>
      )}
    </SettingsGroup>
  );
}
