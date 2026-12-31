'use client';

// Which CRM fields the AI may propose a new value for (v3.4-e), at most ten, each with "when" and, by the owner only, "Apply without asking".
// Names, when and auto are sent; everything else about a field, and which ones are offered at all, the server decides.
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageLoading } from '@/components/ui/page-loading';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { SettingsSheetFooter } from '../settings-row';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import {
  CRM_AI_WHEN_MAX, CRM_AI_WRITE_FIELDS_MAX, type CrmAiAutoRefusal, type CrmAiField, type CrmAiWriteField,
} from '@/lib/integrations/crm/ai-write-fields';
import { CRM_PROVIDER_NAMES, type CrmProvider } from '@/lib/integrations/crm/providers';
import { useCrmErrorText } from './crm-card';

export type CrmAiChoice = CrmAiField & { auto_allowed: boolean; auto_refused: CrmAiAutoRefusal | null };
export interface CrmAiEntry { name: string; when: string; auto: boolean }

/** The list after one tap: taken off, or added at the end while there is room. A new one always asks first. */
export function toggleAiField(entries: CrmAiEntry[], name: string): CrmAiEntry[] {
  if (entries.some((entry) => entry.name === name)) return entries.filter((entry) => entry.name !== name);
  return entries.length < CRM_AI_WRITE_FIELDS_MAX ? [...entries, { name, when: '', auto: false }] : entries;
}

/** Saves the whole list. The code of a refusal, or null. */
export async function saveAiFields(send: typeof authFetch, provider: CrmProvider, entries: CrmAiEntry[]): Promise<string | null> {
  try {
    const res = await send(`/api/integrations/crm/${provider}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ai_write_fields: entries.map(({ name, when, auto }) => ({ name, when: when.trim(), auto })) }),
    });
    if (res.ok) return null;
    return ((await res.json().catch(() => ({}))) as { code?: string }).code ?? 'generic';
  } catch {
    return 'generic';
  }
}

interface SheetProps { provider: CrmProvider; saved: CrmAiWriteField[]; open: boolean; onClose: () => void; onSaved: () => void }

export function CrmAiFieldsSheet(props: SheetProps) {
  const t = useTranslations('Crm.aiFields');
  return (
    <Sheet open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pe-8">
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('text')}</SheetDescription>
        </SheetHeader>
        {props.open && <AiFieldsForm {...props} />}
      </SheetContent>
    </Sheet>
  );
}

/** The kind of record a field belongs to, when the CRM has two kinds and the field is on one of them only. */
export function kindOf(field: Pick<CrmAiField, 'objects'>, provider: CrmProvider): 'lead' | 'contact' | null {
  if ((provider !== 'zoho' && provider !== 'salesforce') || field.objects.length !== 1) return null;
  const kind = field.objects[0].toLowerCase();
  return kind.startsWith('lead') ? 'lead' : kind.startsWith('contact') ? 'contact' : null;
}

export function AiFieldsList({ provider, fields, entries, missing, savedAuto, query, isOwner, onToggle, onChange }: {
  provider: CrmProvider; fields: CrmAiChoice[]; entries: CrmAiEntry[];
  /** Saved fields the server no longer offers: they can only be taken off. */
  missing: Pick<CrmAiWriteField, 'name' | 'label'>[];
  /** Names saved as "Apply without asking": only the owner may change their "when". */
  savedAuto: string[];
  query: string; isOwner: boolean; onToggle: (name: string) => void; onChange: (name: string, part: Partial<CrmAiEntry>) => void;
}) {
  const t = useTranslations('Crm.aiFields');
  const tDisplay = useTranslations('Crm.display');
  const tMoves = useTranslations('Pipelines.aiMoves');
  const wanted = query.trim().toLowerCase();
  const shown = fields.filter((f) => !wanted || f.label.toLowerCase().includes(wanted) || f.name.toLowerCase().includes(wanted));
  const full = entries.length >= CRM_AI_WRITE_FIELDS_MAX;
  const row = (name: string, label: string, sub: string, field?: CrmAiChoice) => {
    const entry = entries.find((e) => e.name === name);
    const id = `crm-ai-${name}`;
    const locked = !isOwner && !!entry?.auto && savedAuto.includes(name);
    const why = field?.auto_refused ? t(`refused.${field.auto_refused}`) : !isOwner ? t('ownerOnly') : null;
    return (
      <li key={name}>
        <label className="hover:bg-muted/50 flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 sm:min-h-9">
          <Checkbox checked={!!entry} disabled={!entry && full} onCheckedChange={() => onToggle(name)} aria-label={label} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm"><Bdi>{label}</Bdi></span>
            <span className={field ? 'text-muted-foreground block truncate text-xs' : 'text-destructive block text-xs'}>{sub}</span>
          </span>
        </label>
        {entry && field && (
          <div role="group" aria-label={label} className="bg-muted/60 ms-9 mt-1 mb-2 space-y-2 rounded-2xl p-3">
            <div className="grid gap-1">
              <Label htmlFor={`${id}-when`} className="text-muted-foreground text-xs">{tMoves('when')}</Label>
              <Textarea id={`${id}-when`} dir="auto" rows={1} className="bg-card min-h-8 resize-none py-1 pointer-coarse:min-h-11 pointer-coarse:py-2"
                value={entry.when} maxLength={CRM_AI_WHEN_MAX} placeholder={t('whenPlaceholder')} disabled={locked}
                aria-describedby={locked ? `${id}-why` : undefined}
                // One line only: Enter adds nothing, a pasted tab or line break becomes a space.
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.preventDefault(); }}
                onChange={(e) => onChange(name, { when: e.target.value.replace(/[\p{Cc}\p{Cs}\u2028\u2029]/gu, ' ') })} />
            </div>
            <label className="flex min-h-11 cursor-pointer items-center gap-3 has-data-disabled:cursor-not-allowed sm:min-h-8">
              <Checkbox checked={entry.auto} disabled={!isOwner || !field.auto_allowed} onCheckedChange={(on) => onChange(name, { auto: on === true })}
                aria-label={`${label}: ${t('auto')}`} aria-describedby={why ? `${id}-why` : 'crm-ai-auto-help'} />
              <span className="min-w-0 flex-1 text-sm">{t('auto')}</span>
            </label>
            {why && <p id={`${id}-why`} className="text-muted-foreground text-xs">{why}</p>}
          </div>
        )}
      </li>
    );
  };
  return (
    <ul className="space-y-0.5">
      {missing.filter((f) => entries.some((e) => e.name === f.name)).map((f) => row(f.name, f.label, tDisplay('missing')))}
      {shown.map((f) => {
        const kind = kindOf(f, provider);
        return row(f.name, f.label, [t(`types.${f.type}`), ...(kind ? [t(`kinds.${kind}`)] : [])].join(' · '), f);
      })}
      {!shown.length && <li className="text-muted-foreground px-2 py-3 text-sm">{fields.length ? tDisplay('noMatch') : t('none')}</li>}
    </ul>
  );
}

function AiFieldsForm({ provider, saved, onSaved }: SheetProps) {
  const t = useTranslations('Crm.aiFields');
  const tDisplay = useTranslations('Crm.display');
  const errorText = useCrmErrorText();
  const { isOwner } = useAuth();
  const [fields, setFields] = useState<CrmAiChoice[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [entries, setEntries] = useState<CrmAiEntry[]>(() => saved.map(({ name, when, auto }) => ({ name, when, auto })));
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);

  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let live = true;
    authFetch(`/api/integrations/crm/${provider}/fields?for=ai`, { cache: 'no-store' })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!live) return;
        if (!res.ok) return setFailed(errorText(json.code));
        const offered = json.fields as CrmAiChoice[];
        setFields(offered);
        // Allowed when it was saved and not any more: the server would refuse the whole list.
        setEntries((list) => list.map((entry) => (entry.auto && offered.some((f) => f.name === entry.name && !f.auto_allowed) ? { ...entry, auto: false } : entry)));
      })
      .catch(() => { if (live) setFailed(errorText(null)); });
    return () => { live = false; };
  }, [provider, errorText, turn]);

  if (failed) return <InlineError message={failed} onRetry={() => { setFailed(null); setTurn((n) => n + 1); }} />;
  if (!fields) return <PageLoading rows={4} />;
  const missing = saved.filter((f) => !fields.some((field) => field.name === f.name));
  const complete = entries.every((entry) => fields.some((field) => field.name === entry.name));

  const save = async () => {
    setBusy(true);
    const code = await saveAiFields(authFetch, provider, entries);
    setBusy(false);
    // The errors of the CRM say who may connect one; here only the owner's tick can be refused to an admin.
    if (code) return void toast.error(code === 'forbidden' ? t('ownerOnly') : errorText(code));
    toast.success(tDisplay('saved'));
    onSaved();
  };

  return (
    <>
      <div className="bg-muted/60 text-muted-foreground space-y-1 rounded-2xl px-3 py-2.5 text-xs">
        <p className="text-foreground text-sm font-medium">{t('auto')}</p>
        <p id="crm-ai-auto-help">{t('autoHelp')}</p>
        <p>{t('autoCheck')}</p>
      </div>
      {fields.length > 0 && <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={tDisplay('search')} aria-label={tDisplay('search')} />}
      <p className="text-muted-foreground text-xs tabular-nums" aria-live="polite">{t('count', { count: entries.length, max: CRM_AI_WRITE_FIELDS_MAX })}</p>
      <AiFieldsList provider={provider} fields={fields} entries={entries} missing={missing} savedAuto={saved.filter((f) => f.auto).map((f) => f.name)} query={query}
        isOwner={isOwner} onToggle={(name) => setEntries((list) => toggleAiField(list, name))}
        onChange={(name, part) => setEntries((list) => list.map((entry) => (entry.name === name ? { ...entry, ...part } : entry)))} />
      <p className="text-muted-foreground text-xs">{t('notOffered', { provider: CRM_PROVIDER_NAMES[provider] })}</p>
      <SettingsSheetFooter cancel>
        <Button type="button" className="min-h-11 sm:min-h-9" onClick={() => void save()} disabled={busy || !complete}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          {tDisplay('save')}
        </Button>
      </SettingsSheetFooter>
    </>
  );
}
