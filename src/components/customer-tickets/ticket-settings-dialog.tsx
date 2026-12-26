'use client';

/**
 * Ticket settings (v2.2-e, admins and owners): the workspace's own ticket fields and the message a customer may get when
 * their ticket is solved. Nothing here sends anything. Mounted only while open.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ArrowUp, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { apiRequest, type ApiFailure } from '@/components/appointments/shared';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { CUSTOM_FIELD_TYPES, MAX_FIELD_NAME, parseChoices, type CustomFieldType } from '@/lib/contacts/custom-field-types';
import { MAX_SOLVED_MESSAGE, MAX_TICKET_FIELDS, SOLVED_MESSAGE_PLACEHOLDER, type TicketFieldDto, type TicketSettingsDto } from '@/lib/customer-tickets/types';

/** The message (in CustomerTickets.fields) for a refused field change. */
export function fieldFailureKey(failure: ApiFailure): 'limit' | 'nameTaken' | 'choicesInvalid' | 'failed' {
  if (failure.code === 'limit') return 'limit';
  if (failure.code === 'name_taken') return 'nameTaken';
  if (failure.code === 'too_few' || failure.code === 'too_many' || failure.code === 'too_long') return 'choicesInvalid';
  return 'failed';
}

export function TicketSettingsDialog({ onClose }: { onClose: () => void }) {
  const t = useTranslations('CustomerTickets');
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader><DialogTitle>{t('settings.title')}</DialogTitle></DialogHeader>
        <SolvedMessage />
        <TicketFields />
      </DialogContent>
    </Dialog>
  );
}

function SolvedMessage() {
  const t = useTranslations('CustomerTickets');
  const [form, setForm] = useState<{ enabled: boolean; text: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  // The suggestion is what an admin saves as the workspace's own text.
  const suggested = t('solvedMessage.defaultText', { placeholder: SOLVED_MESSAGE_PLACEHOLDER });
  const load = useCallback(async () => {
    const r = await apiRequest<TicketSettingsDto>('/api/tickets/settings');
    setFailed(!r.ok);
    if (r.ok) setForm({ enabled: r.data.solved_message_enabled, text: r.data.solved_message_text ?? suggested });
  }, [suggested]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    const r = await apiRequest('/api/tickets/settings', { method: 'PUT', body: { solved_message_enabled: form.enabled, solved_message_text: form.text.trim() || null } });
    setBusy(false);
    setRefused(!r.ok && r.field === 'solved_message_text');
    if (r.ok) toast.success(t('settings.saved'));
    else if (r.field !== 'solved_message_text') toast.error(t('settings.failed'));
  }

  if (failed) return <InlineError className="py-2" onRetry={() => void load()} />;
  if (!form) return <div aria-hidden className="h-24 animate-pulse rounded-lg bg-muted" />;
  return (
    <form className="space-y-3" aria-labelledby="ticket-solved-title" onSubmit={(event) => void save(event)}>
      <h3 id="ticket-solved-title" className="text-sm font-medium">{t('settings.solvedMessage.title')}</h3>
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="ticket-solved-on">{t('settings.solvedMessage.toggle')}</Label>
        <Switch id="ticket-solved-on" checked={form.enabled} onCheckedChange={(enabled) => setForm({ ...form, enabled })} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="ticket-solved-text">{t('settings.solvedMessage.text')}</Label>
        <Textarea id="ticket-solved-text" maxLength={MAX_SOLVED_MESSAGE} value={form.text} aria-invalid={refused || undefined}
          aria-describedby="ticket-solved-hint" onChange={(event) => setForm({ ...form, text: event.target.value })} />
        <p id="ticket-solved-hint" className="text-xs text-muted-foreground">{t('settings.solvedMessage.hint', { placeholder: SOLVED_MESSAGE_PLACEHOLDER })}</p>
        {refused && <p role="alert" className="text-sm text-destructive">{t('settings.solvedMessage.required')}</p>}
      </div>
      <Button type="submit" size="sm" disabled={busy}>{t('form.save')}</Button>
    </form>
  );
}

/** The choices the new list no longer has: their values go from every ticket. A change of capitals only is not one. */
export function droppedChoices(before: readonly string[], after: readonly string[]): string[] {
  const kept = new Set(after.map((choice) => choice.toLowerCase()));
  return before.filter((choice) => !kept.has(choice.toLowerCase()));
}

/** A choice field's list: saved with its own button, and only after a yes when a choice in use may go. */
function FieldChoices({ field, busy, onSave }: { field: TicketFieldDto; busy: boolean; onSave: (choices: string[]) => Promise<boolean> }) {
  const t = useTranslations('CustomerTickets');
  const confirm = useConfirm();
  const stored = field.choices.join('\n');
  const [text, setText] = useState(stored);
  const choices = parseChoices(text);
  async function save() {
    const dropped = droppedChoices(field.choices, choices);
    if (dropped.length && !(await confirm({ title: t('fields.dropChoices', { name: field.name }),
      body: t('fields.dropChoicesConfirm', { choices: dropped.join(', ') }), confirmLabel: t('fields.saveChoices'), destructive: true }))) return setText(stored);
    await onSave(choices);
  }
  return (
    <div className="space-y-1.5">
      <Textarea value={text} disabled={busy} aria-label={t('fields.choicesOf', { name: field.name })} onChange={(event) => setText(event.target.value)} />
      {choices.join('\n') !== stored && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void save()}>{t('fields.saveChoices')}</Button>}
    </div>
  );
}

function TicketFields() {
  const t = useTranslations('CustomerTickets');
  const confirm = useConfirm();
  const [fields, setFields] = useState<TicketFieldDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ name: string; type: CustomFieldType; choices: string }>({ name: '', type: 'text', choices: '' });
  const load = useCallback(async () => {
    const r = await apiRequest<{ fields?: TicketFieldDto[] }>('/api/tickets/fields');
    setFailed(!r.ok);
    setFields(r.ok ? r.data.fields ?? [] : null);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  /** True when the server took it; the list is read again either way. */
  async function change(url: string, method: string, body?: unknown): Promise<boolean> {
    setBusy(true);
    const r = await apiRequest(url, { method, body });
    if (!r.ok) toast.error(t(`fields.${fieldFailureKey(r)}`, { max: MAX_TICKET_FIELDS }));
    await load();
    setBusy(false);
    return r.ok;
  }
  async function add(event: FormEvent) {
    event.preventDefault();
    const body = { name: draft.name.trim(), type: draft.type, ...(draft.type === 'choice' ? { choices: parseChoices(draft.choices) } : {}) };
    if (await change('/api/tickets/fields', 'POST', body)) setDraft({ name: '', type: 'text', choices: '' });
  }
  async function remove(field: TicketFieldDto) {
    if (await confirm({ title: t('fields.delete', { name: field.name }), body: t('fields.deleteConfirm'), destructive: true }))
      await change(`/api/tickets/fields/${field.id}`, 'DELETE');
  }
  /** Moves a field one place up; positions are rewritten to the order shown. */
  async function moveUp(index: number) {
    if (!fields) return;
    const order = [...fields];
    [order[index - 1], order[index]] = [order[index], order[index - 1]];
    for (const [position, field] of order.entries())
      if (field.position !== position && !(await change(`/api/tickets/fields/${field.id}`, 'PATCH', { position }))) return;
  }

  return (
    <section aria-labelledby="ticket-fields-title" className="space-y-3 border-t border-separator pt-4">
      <h3 id="ticket-fields-title" className="text-sm font-medium">{t('fields.title')}</h3>
      {failed ? <InlineError className="py-2" onRetry={() => void load()} />
        : !fields ? <div aria-hidden className="h-9 animate-pulse rounded-lg bg-muted" />
          : (
            <ul className="space-y-2">
              {fields.map((field, index) => (
                <li key={field.id} data-testid="ticket-field" className="space-y-1.5 rounded-xl bg-muted/60 p-2">
                  <div className="flex items-center gap-1.5">
                    <Input key={field.name} defaultValue={field.name} maxLength={MAX_FIELD_NAME} disabled={busy} aria-label={t('fields.rename', { name: field.name })}
                      onBlur={(event) => {
                        const name = event.target.value.trim();
                        if (name && name !== field.name) void change(`/api/tickets/fields/${field.id}`, 'PATCH', { name });
                      }} />
                    <span className="shrink-0 text-xs text-muted-foreground">{t(`fields.types.${field.type}`)}</span>
                    <Button type="button" variant="ghost" size="icon" disabled={busy || index === 0} aria-label={t('fields.moveUp', { name: field.name })} onClick={() => void moveUp(index)}>
                      <ArrowUp className="size-4" aria-hidden />
                    </Button>
                    <Button type="button" variant="ghost" size="icon" disabled={busy} aria-label={t('fields.delete', { name: field.name })} onClick={() => void remove(field)}>
                      <Trash2 className="size-4" aria-hidden />
                    </Button>
                  </div>
                  {field.type === 'choice' && (
                    <FieldChoices key={field.choices.join('\n')} field={field} busy={busy}
                      onSave={(choices) => change(`/api/tickets/fields/${field.id}`, 'PATCH', { choices })} />
                  )}
                </li>
              ))}
            </ul>
          )}
      {fields && fields.length >= MAX_TICKET_FIELDS ? <p className="text-xs text-muted-foreground">{t('fields.limit', { max: MAX_TICKET_FIELDS })}</p> : (
        <form className="space-y-2" onSubmit={(event) => void add(event)}>
          <div className="grid grid-cols-2 gap-2">
            <Input value={draft.name} maxLength={MAX_FIELD_NAME} aria-label={t('fields.name')} placeholder={t('fields.name')}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            <OptionSelect aria-label={t('fields.type')} value={draft.type} onValueChange={(type) => setDraft({ ...draft, type: type as CustomFieldType })}
              options={CUSTOM_FIELD_TYPES.map((value) => ({ value, label: t(`fields.types.${value}`) }))} />
          </div>
          {draft.type === 'choice' && (
            <Textarea value={draft.choices} aria-label={t('fields.choices')} placeholder={t('fields.choices')} onChange={(event) => setDraft({ ...draft, choices: event.target.value })} />
          )}
          <Button type="submit" size="sm" variant="outline" disabled={busy || !draft.name.trim()}>{t('fields.add')}</Button>
        </form>
      )}
    </section>
  );
}
