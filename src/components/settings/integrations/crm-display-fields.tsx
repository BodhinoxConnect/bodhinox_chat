'use client';

// Which CRM fields are shown beside the chat and on the contact page (v2.1-h), in the order picked, at most eight. Only names are sent;
// the server stores the CRM's own label. Under each one, whether the AI may use it (v3.4-d), only while the server says that switch is on.
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { PageLoading } from '@/components/ui/page-loading';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { SettingsSheetFooter } from '../settings-row';
import { authFetch } from '@/lib/auth/client';
import { CRM_DISPLAY_FIELDS_MAX, CRM_PROVIDER_NAMES, type CrmDisplayField, type CrmField, type CrmProvider } from '@/lib/integrations/crm/providers';
import { useCrmErrorText } from './crm-card';

/** The picked names after one tap: removed when picked, added at the end while there is room. */
export function toggleDisplayField(picked: string[], name: string): string[] {
  if (picked.includes(name)) return picked.filter((n) => n !== name);
  return picked.length < CRM_DISPLAY_FIELDS_MAX ? [...picked, name] : picked;
}

/** Saves the shown names in their order, the names the AI may use, or both at once. The code of a refusal, or null. */
export async function saveDisplayFields(send: typeof authFetch, provider: CrmProvider, patch: { display_fields?: string[]; ai_read_fields?: string[] }): Promise<string | null> {
  try {
    const res = await send(`/api/integrations/crm/${provider}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
    if (res.ok) return null;
    return ((await res.json().catch(() => ({}))) as { code?: string }).code ?? 'generic';
  } catch {
    return 'generic';
  }
}

export function CrmDisplayFieldsSheet(props: { provider: CrmProvider; saved: CrmDisplayField[]; /** Undefined: the switch is off. */ savedAi?: string[]; open: boolean; onClose: () => void; onSaved: () => void }) {
  const t = useTranslations('Crm.display');
  const name = CRM_PROVIDER_NAMES[props.provider];
  return (
    <Sheet open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pe-8">
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('text', { max: CRM_DISPLAY_FIELDS_MAX, provider: name })}</SheetDescription>
        </SheetHeader>
        {props.open && <DisplayFieldsForm {...props} />}
      </SheetContent>
    </Sheet>
  );
}

export function DisplayFieldsList({ fields, picked, missing, query, onToggle, ai, onToggleAi }: {
  fields: CrmField[]; picked: string[]; missing: CrmDisplayField[]; query: string; onToggle: (name: string) => void;
  /** The names the AI may use; undefined while the switch is off. */
  ai?: string[]; onToggleAi?: (name: string) => void;
}) {
  const t = useTranslations('Crm.display');
  const wanted = query.trim().toLowerCase();
  const shown = fields.filter((f) => !wanted || f.label.toLowerCase().includes(wanted) || f.name.toLowerCase().includes(wanted));
  const full = picked.length >= CRM_DISPLAY_FIELDS_MAX;
  const row = (key: string, label: string, sub: string, checked: boolean) => (
    <li key={key}>
      <label className="hover:bg-muted/50 flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 sm:min-h-9">
        <Checkbox checked={checked} disabled={!checked && full} onCheckedChange={() => onToggle(key)} aria-label={label} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm">{label}</span>
          <span className="text-muted-foreground block truncate text-xs">{sub}</span>
        </span>
        {checked && <span className="text-muted-foreground text-xs tabular-nums">{picked.indexOf(key) + 1}</span>}
      </label>
      {checked && ai && (
        <label className="hover:bg-muted/50 ms-7 flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 sm:min-h-8">
          <Checkbox checked={ai.includes(key)} onCheckedChange={() => onToggleAi?.(key)} aria-label={`${label}: ${t('aiUse')}`} />
          <span className="text-muted-foreground min-w-0 flex-1 text-xs">{t('aiUse')}</span>
        </label>
      )}
    </li>
  );
  return (
    <ul className="space-y-0.5">
      {missing.filter((f) => picked.includes(f.name)).map((f) => row(f.name, f.label, t('missing'), true))}
      {shown.map((f) => row(f.name, f.label, f.name, picked.includes(f.name)))}
      {!shown.length && <li className="text-muted-foreground px-2 py-3 text-sm">{t('noMatch')}</li>}
    </ul>
  );
}

function DisplayFieldsForm({ provider, saved, savedAi, onSaved }: { provider: CrmProvider; saved: CrmDisplayField[]; savedAi?: string[]; onSaved: () => void }) {
  const t = useTranslations('Crm.display');
  const errorText = useCrmErrorText();
  const [fields, setFields] = useState<CrmField[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>(() => saved.map((f) => f.name));
  const [ai, setAi] = useState<string[]>(savedAi ?? []);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);

  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let live = true;
    authFetch(`/api/integrations/crm/${provider}/fields?for=display`, { cache: 'no-store' })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!live) return;
        if (res.ok) setFields(json.fields as CrmField[]);
        else setFailed(errorText(json.code));
      })
      .catch(() => { if (live) setFailed(errorText(null)); });
    return () => { live = false; };
  }, [provider, errorText, turn]);

  if (failed) return <InlineError message={failed} onRetry={() => { setFailed(null); setTurn((n) => n + 1); }} />;
  if (!fields) return <PageLoading rows={4} />;
  const missing = saved.filter((f) => !fields.some((field) => field.name === f.name));
  const complete = picked.every((n) => fields.some((field) => field.name === n));

  const save = async () => {
    setBusy(true);
    const code = await saveDisplayFields(authFetch, provider, {
      // The ticks alone need no call to the CRM.
      ...(!savedAi || picked.join('\n') !== saved.map((f) => f.name).join('\n') ? { display_fields: picked } : {}),
      ...(savedAi ? { ai_read_fields: picked.filter((n) => ai.includes(n)) } : {}),
    });
    setBusy(false);
    if (code) return void toast.error(errorText(code));
    toast.success(t('saved'));
    onSaved();
  };

  return (
    <>
      {savedAi && (
        <div className="bg-muted/60 text-muted-foreground space-y-1 rounded-2xl px-3 py-2.5 text-xs">
          <p className="text-foreground text-sm font-medium">{t('aiUse')}</p>
          <p>{t('aiHelp')}</p>
          <p>{t('aiWhere')}</p>
          <p>{t('aiProvider')}</p>
        </div>
      )}
      <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('search')} aria-label={t('search')} />
      <p className="text-muted-foreground text-xs tabular-nums" aria-live="polite">{t('count', { count: picked.length, max: CRM_DISPLAY_FIELDS_MAX })}</p>
      <DisplayFieldsList fields={fields} picked={picked} missing={missing} query={query} ai={savedAi && ai}
        // A field that is no longer shown loses its tick; shown again it starts without one.
        onToggle={(n) => { setPicked((list) => toggleDisplayField(list, n)); setAi((list) => list.filter((x) => x !== n)); }}
        onToggleAi={(n) => setAi((list) => (list.includes(n) ? list.filter((x) => x !== n) : [...list, n]))} />
      <p className="text-muted-foreground text-xs">{t('choiceNote', { provider: CRM_PROVIDER_NAMES[provider] })}</p>
      <SettingsSheetFooter cancel>
        <Button type="button" className="min-h-11 sm:min-h-9" onClick={() => void save()} disabled={busy || !complete}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          {t('save')}
        </Button>
      </SettingsSheetFooter>
    </>
  );
}
