'use client';

// Which custom fields are sent to the CRM besides the name, phone, email, company and city (v2.1-d), and the optional chat-link field (v2.1-k).
import { useCallback, useEffect, useState } from 'react';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { SettingsSheetFooter } from '../settings-row';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import { CRM_FIELD_MAP_MAX, CRM_PROVIDER_NAMES, type CrmField, type CrmFieldMapEntry, type CrmProvider } from '@/lib/integrations/crm/providers';
import { useCrmErrorText } from './crm-card';

type Pair = Pick<CrmFieldMapEntry, 'custom_field_id' | 'target'>;
interface Choices { custom: { id: string; name: string }[]; fields: CrmField[] }

/** v2.1-k: 'None', then the CRM's text fields the map does not fill. A saved one that is gone stays visible so it can be cleared. */
export function chatLinkOptions(fields: CrmField[], pairs: Pair[], current: string, labels: { none: string; missing: string }) {
  return [
    { value: '', label: labels.none },
    ...fields.filter((field) => field.type === 'text' && !pairs.some((pair) => pair.target === field.name)).map((field) => ({ value: field.name, label: field.label })),
    ...(current && !fields.some((field) => field.name === current) ? [{ value: current, label: labels.missing }] : []),
  ];
}

/**
 * What Save sends: the map, and the chat-link field (null for None) only when it changed, so a saved field the CRM no longer lists does
 * not block saving the map, and the audit records a chat-link change only when there is one.
 */
export const fieldMapBody = (pairs: Pair[], chatLink: string, savedChatLink: string | null) =>
  ({ field_map: pairs, ...(chatLink !== (savedChatLink ?? '') ? { chat_link_field: chatLink || null } : {}) });

export function CrmFieldMapSheet(props: {
  provider: CrmProvider; saved: CrmFieldMapEntry[]; savedChatLink: string | null; chatLinkReady: boolean;
  /** v3.4-e: the fields the AI may propose; a field has one writer. */
  aiFields?: Pick<CrmField, 'name' | 'label'>[]; open: boolean; onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations('Crm.fields');
  return (
    <Sheet open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pe-8">
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('text', { max: CRM_FIELD_MAP_MAX })}</SheetDescription>
        </SheetHeader>
        {props.open && <FieldMapForm {...props} />}
      </SheetContent>
    </Sheet>
  );
}

function FieldMapForm({ provider, saved, savedChatLink, chatLinkReady, aiFields, onSaved }: {
  provider: CrmProvider; saved: CrmFieldMapEntry[]; savedChatLink: string | null; chatLinkReady: boolean; aiFields?: Pick<CrmField, 'name' | 'label'>[]; onSaved: () => void;
}) {
  const t = useTranslations('Crm.fields');
  const errorText = useCrmErrorText();
  const name = CRM_PROVIDER_NAMES[provider];
  const [choices, setChoices] = useState<Choices | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [pairs, setPairs] = useState<Pair[]>(() => saved.map(({ custom_field_id, target }) => ({ custom_field_id, target })));
  const [chatLink, setChatLink] = useState(savedChatLink ?? '');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setFailed(null);
    try {
      const [custom, res] = await Promise.all([
        createClient().from('custom_fields').select('*').order('field_name'),
        authFetch(`/api/integrations/crm/${provider}/fields`, { cache: 'no-store' }),
      ]);
      const json = await res.json().catch(() => ({}));
      if (!res.ok || custom.error) return setFailed(errorText(json.code));
      const rows = (custom.data ?? []) as { id: string; field_name: string }[];
      setChoices({ custom: rows.map((row) => ({ id: row.id, name: row.field_name })), fields: json.fields as CrmField[] });
    } catch {
      setFailed(errorText(null));
    }
  }, [provider, errorText]);
  useEffect(() => { void load(); }, [load]);

  if (failed) return <InlineError message={failed} onRetry={() => void load()} />;
  if (!choices) return <PageLoading rows={3} />;

  const change = (index: number, part: Partial<Pair>) => setPairs((list) => list.map((pair, i) => (i === index ? { ...pair, ...part } : pair)));
  /** A field is offered once; one that is gone stays visible so it can be removed. */
  const options = (all: { value: string; label: string }[], current: string, key: keyof Pair) => [
    ...all.filter((o) => o.value === current || !pairs.some((pair) => pair[key] === o.value)),
    ...(current && !all.some((o) => o.value === current) ? [{ value: current, label: t('missing') }] : []),
  ];
  const custom = choices.custom.map((field) => ({ value: field.id, label: field.name }));
  const targets = choices.fields.map((field) => ({ value: field.name, label: field.label }));
  const linkOptions = chatLinkOptions(choices.fields, pairs, chatLink, { none: t('chatLinkNone'), missing: t('missing') });
  const linkFree = !chatLink || !pairs.some((pair) => pair.target === chatLink);
  const proposed = aiFields?.filter((field) => field.name === chatLink || pairs.some((pair) => pair.target === field.name)) ?? [];
  const complete = linkFree && !proposed.length && pairs.every((pair) => custom.some((o) => o.value === pair.custom_field_id) && targets.some((o) => o.value === pair.target));

  // Zoho (v2.1-k): a sign-in that also asks for the access to change a record; only this one does.
  const signInForChatLink = async () => {
    setBusy(true);
    try {
      const res = await authFetch(`/api/integrations/crm/${provider}/connect`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ options: { chat_link: true } }),
      });
      const json = (await res.json().catch(() => ({}))) as { url?: unknown; code?: unknown };
      if (res.ok && typeof json.url === 'string') return window.location.assign(json.url);
      toast.error(errorText(json.code));
    } catch {
      toast.error(errorText(null));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      const res = await authFetch(`/api/integrations/crm/${provider}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fieldMapBody(pairs, chatLink, savedChatLink)),
      });
      if (!res.ok) return void toast.error(errorText((await res.json().catch(() => ({}))).code));
      toast.success(t('saved'));
      onSaved();
    } catch {
      toast.error(errorText(null));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {custom.length === 0 && pairs.length === 0 ? <p className="text-sm text-muted-foreground">{t('noCustom')}</p> : (
        <ul className="space-y-3">
          {pairs.map((pair, index) => (
            <li key={index} className="flex items-center gap-2">
              <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                <OptionSelect value={pair.custom_field_id} placeholder={t('choose')} aria-label={t('custom')}
                  options={options(custom, pair.custom_field_id, 'custom_field_id')} onValueChange={(custom_field_id) => change(index, { custom_field_id })} />
                <OptionSelect value={pair.target} placeholder={t('choose')} aria-label={t('target', { provider: name })}
                  options={options(targets, pair.target, 'target')} onValueChange={(target) => change(index, { target })} />
              </div>
              <Button type="button" variant="ghost" size="icon" className="size-11 sm:size-8" aria-label={t('remove')}
                onClick={() => setPairs((list) => list.filter((_, i) => i !== index))}>
                <Trash2 className="size-4" aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {custom.length > pairs.length && pairs.length < CRM_FIELD_MAP_MAX && (
        <Button type="button" variant="outline" size="sm" className="min-h-11 self-start sm:min-h-8"
          onClick={() => setPairs((list) => [...list, { custom_field_id: '', target: '' }])}>
          <Plus className="size-3.5" aria-hidden />
          {t('add')}
        </Button>
      )}
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t('chatLink')}</p>
        {chatLinkReady || savedChatLink ? <>
          <OptionSelect value={chatLink} placeholder={t('chatLinkNone')} aria-label={t('chatLink')} options={linkOptions} onValueChange={setChatLink} />
          <p className="text-muted-foreground text-xs">{t('chatLinkHint', { provider: name })}</p>
        </> : <>
          <p className="text-muted-foreground text-xs">{t('chatLinkReconnectHint', { provider: name })}</p>
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={() => void signInForChatLink()} disabled={busy}>
            {t('chatLinkReconnect')}
          </Button>
        </>}
      </div>
      {proposed.length > 0 && <p role="alert" className="text-destructive text-sm">{t('proposedByAi', { field: proposed.map((field) => field.label).join(', ') })}</p>}
      <SettingsSheetFooter cancel>
        <Button type="button" className="min-h-11 sm:min-h-9" onClick={() => void save()} disabled={busy || !complete}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          {t('save')}
        </Button>
      </SettingsSheetFooter>
    </>
  );
}
