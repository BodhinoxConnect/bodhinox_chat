'use client';

// Settings › Chat assignment (A04, 206 and 238): rules that add a label to a chat, or archive and ignore a sender's messages.
// The conditions are those of the routing rules, without website chat. Admins and owners only (/api/inbox/rules), because a rule
// can hold a phone number. Nothing renders until the server says INBOX_RULES_ENABLED is on (inbox_rules_available).
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { LABEL_DOT_CLASS, LabelDot } from '@/components/inbox/label-picker';
import { RailCreateDialog } from '@/components/inbox/rail-create-dialog';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import { MAX_INBOX_RULE_NAME, MAX_INBOX_RULES, namesSenders, NAMING_FIELD_OPS, type InboxRule, type InboxRuleResult } from '@/lib/inbox/inbox-rules-contract';
import type { ConversationLabel } from '@/lib/inbox/labels';
import type { RoutingConditions } from '@/lib/inbox/routing-contract';
import { LABEL_COLORS, STAGE5_LIMITS, type LabelColor } from '@/types';
import { useWhatsAppNumbers } from '../numbers/use-whatsapp-numbers';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsSheetFooter } from '../settings-row';
import { describeConditions, RuleConditionsFields, useRuleArrow, useRuleConditions, type CustomField, type Tag } from './rule-conditions';
import { callInbox, readInboxSettings } from './save-inbox-setting';

const ENDPOINT = '/api/inbox/rules';
const ERRORS = [
  'invalid_name', 'invalid_conditions', 'invalid_label', 'unknown_label', 'invalid_order', 'ignore_needs_sender', 'unknown_tag',
  'unknown_number', 'unknown_field', 'conditions_masked', 'limit', 'not_found',
] as const;
type RuleErrorKey = `errors.${(typeof ERRORS)[number]}`;

/** The message of a refused change; null for anything without a text of its own. */
export const ruleErrorKey = (code: string): RuleErrorKey | null => ((ERRORS as readonly string[]).includes(code) ? `errors.${code as (typeof ERRORS)[number]}` : null);

/** The body of a new or changed rule. Whether it is on is never sent here: a new rule starts turned off, a changed one stays as it is. */
export const ruleBody = (rule: { name: string; conditions: RoutingConditions; result: InboxRuleResult; labelId: string }) => ({
  name: [...rule.name].slice(0, MAX_INBOX_RULE_NAME).join(''), conditions: rule.conditions, result: rule.result,
  ...(rule.result === 'label' ? { label_id: rule.labelId } : {}),
});

interface Choices {
  tags: Tag[];
  customFields: CustomField[];
  labels: ConversationLabel[];
  /** The whole list was read, so what is not in it no longer exists. */
  allTags: boolean;
  allFields: boolean;
}
/** The data client gives at most this many rows. */
const FULL_PAGE = 1000;

/** What a rule's conditions name that is gone: such a rule looks turned on and matches nothing. */
export function goneConditions(conditions: RoutingConditions, choices: Pick<Choices, 'tags' | 'customFields' | 'allTags' | 'allFields'>,
  numbers: readonly { id: string; removed: boolean }[]): ('errors.unknown_tag' | 'errors.unknown_field' | 'errors.unknown_number')[] {
  return [
    ...(choices.allTags && conditions.tags_any?.some((id) => !choices.tags.some((tag) => tag.id === id)) ? ['errors.unknown_tag' as const] : []),
    ...(choices.allFields && conditions.contact_fields?.some((c) => 'custom_field_id' in c && !choices.customFields.some((field) => field.id === c.custom_field_id))
      ? ['errors.unknown_field' as const] : []),
    // A disconnected number stays in the list.
    ...(numbers.some((number) => number.id === conditions.whatsapp_config_id && number.removed) ? ['errors.unknown_number' as const] : []),
  ];
}

export function InboxRulesCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('inboxSettings.rules');
  const tRule = useTranslations('Settings.routingRules');
  const confirm = useConfirm();
  const { numbers } = useWhatsAppNumbers();
  const arrow = useRuleArrow();
  const [available, setAvailable] = useState(false);
  const [rules, setRules] = useState<InboxRule[] | null>(null);
  const [choices, setChoices] = useState<Choices>({ tags: [], customFields: [], labels: [], allTags: false, allFields: false });
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<InboxRule | 'new' | null>(null);
  // A deleted rule takes its menu button, and with it the keyboard focus, away: "Add rule" gets it.
  const box = useRef<HTMLDivElement>(null);
  const focusAdd = useRef(false);
  useEffect(() => {
    if (busy || !focusAdd.current) return;
    focusAdd.current = false;
    box.current?.querySelector<HTMLElement>('[data-focus="add"]')?.focus();
  }, [busy]);

  /** The rules as they are now; null when that failed, and then the card says so. */
  const load = useCallback(async (): Promise<InboxRule[] | null> => {
    try {
      const [ruleRes, labelRes, tagRes, fieldRes] = await Promise.all([
        authFetch(ENDPOINT, { cache: 'no-store' }),
        authFetch('/api/inbox/labels', { cache: 'no-store' }),
        createClient().from('tags').select('id,name').order('name'),
        createClient().from('custom_fields').select('id, field_name').order('field_name'),
      ]);
      if (!ruleRes.ok || !labelRes.ok) throw new Error();
      const all = (res: { data: unknown[] | null; error: unknown }) => !res.error && !!res.data && res.data.length < FULL_PAGE;
      setChoices({ tags: (tagRes.data ?? []) as Tag[], customFields: (fieldRes.data ?? []) as CustomField[],
        labels: ((await labelRes.json()) as { labels: ConversationLabel[] }).labels, allTags: all(tagRes), allFields: all(fieldRes) });
      const { rules: fresh } = (await ruleRes.json()) as { rules: InboxRule[] };
      setRules(fresh);
      setLoadFailed(false);
      return fresh;
    } catch {
      setLoadFailed(true);
      return null;
    }
  }, []);

  useEffect(() => {
    let live = true;
    readInboxSettings()
      .then((answer) => {
        if (!live || answer.inbox_rules_available !== true) return;
        setAvailable(true);
        if (canEdit) void load();
      })
      // Whether the feature is on here is unknown, so the card stays hidden; the cards beside it show the error.
      .catch(() => undefined);
    return () => { live = false; };
  }, [canEdit, load]);

  const opNames = NAMING_FIELD_OPS.map((op) => tRule(`op_${op}`)).join(', ');
  const fail = (error: unknown) => {
    const code = error instanceof Error ? error.message : '';
    const key = ruleErrorKey(code);
    toast.error(key ? t(key, { max: key === 'errors.limit' ? MAX_INBOX_RULES : MAX_INBOX_RULE_NAME, ops: opNames }) : tRule('saveFailed'));
    // The list on the screen is older than the server's.
    if (code === 'not_found' || code === 'invalid_order') void load();
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try { await work(); } catch (error) { fail(error); } finally { setBusy(false); }
  };

  const toggle = (rule: InboxRule, enabled: boolean) => run(async () => {
    const { rule: saved } = await callInbox<{ rule: InboxRule }>(`${ENDPOINT}/${rule.id}`, 'PATCH', { enabled });
    setRules((list) => list && list.map((r) => (r.id === saved.id ? saved : r)));
  });
  const move = (index: number, delta: number) => run(async () => {
    const ids = (rules ?? []).map((r) => r.id);
    [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
    setRules((await callInbox<{ rules: InboxRule[] }>(ENDPOINT, 'PUT', { ids })).rules);
  });
  // Another admin may have changed the rule since: an old copy in the window would undo that.
  const edit = (rule: InboxRule) => run(async () => {
    const fresh = await load();
    const now = fresh?.find((r) => r.id === rule.id);
    if (now) setEditing(now);
    else if (fresh) toast.error(t('errors.not_found'));
  });
  const remove = async (rule: InboxRule) => {
    if (!(await confirm({ title: tRule('deleteConfirm', { name: rule.name }), confirmLabel: tRule('delete'), destructive: true }))) return;
    await run(async () => {
      await callInbox(`${ENDPOINT}/${rule.id}`, 'DELETE');
      setRules((list) => list && list.filter((r) => r.id !== rule.id));
      focusAdd.current = true;
      toast.success(tRule('deleted'));
    });
  };

  /** "New chats · mention refund → Label: Refund". A label rule with words looks at every message, not only at new chats. */
  const summary = (conditions: RoutingConditions, result: InboxRuleResult, labelId: string) =>
    `${describeConditions(conditions, choices.tags, numbers, tRule, result === 'label' && conditions.keywords_any?.length ? t('messages') : undefined)} ${arrow} ${
      result === 'ignore' ? t('ignore') : t('labelSummary', { name: choices.labels.find((l) => l.id === labelId)?.name ?? '?' })}`;

  if (!available) return null;
  return (
    <div id="inbox-rules" ref={box} className="scroll-mt-4">
      <SettingsGroup title={t('title')} footer={t('description')}
        action={canEdit && rules && !loadFailed && rules.length < MAX_INBOX_RULES ? (
          <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" data-focus="add" disabled={busy} onClick={() => setEditing('new')}>
            <Plus className="size-3.5" aria-hidden /> {tRule('add')}
          </Button>
        ) : undefined}>
        {!canEdit ? (
          <SettingsBlock><p className="text-xs text-muted-foreground">{t('adminsOnly')}</p></SettingsBlock>
        ) : loadFailed ? (
          <SettingsBlock><InlineError message={t('loadFailed')} onRetry={() => void load()} /></SettingsBlock>
        ) : !rules ? (
          <SettingsBlock><PageLoading rows={2} /></SettingsBlock>
        ) : (
          <>
            {rules.length === 0 && <SettingsBlock><p className="text-sm text-muted-foreground">{t('empty')}</p></SettingsBlock>}
            <ol aria-label={t('title')}>
              {rules.map((rule, i) => (
                <li key={rule.id} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 items-center gap-3 px-4 py-2.5`}>
                  <Switch checked={rule.enabled} disabled={busy} onCheckedChange={(on) => void toggle(rule, on)}
                    aria-label={tRule('enabledLabel', { name: rule.name })} />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium break-words text-foreground">{i + 1}. {rule.name}</p>
                    <p className="text-xs break-words text-muted-foreground">{summary(rule.conditions, rule.result, rule.label_id ?? '')}</p>
                    {goneConditions(rule.conditions, choices, numbers).map((key) => <p key={key} className="mt-0.5 text-xs break-words text-destructive" data-rule-gone>{t(key)}</p>)}
                  </div>
                  <SettingsMoreMenu label={t('more', { name: rule.name })} actions={[
                    { label: tRule('edit'), icon: Pencil, disabled: busy, onSelect: () => void edit(rule) },
                    { label: tRule('moveUp'), icon: ArrowUp, disabled: busy || i === 0, onSelect: () => void move(i, -1) },
                    { label: tRule('moveDown'), icon: ArrowDown, disabled: busy || i === rules.length - 1, onSelect: () => void move(i, 1) },
                    { label: tRule('delete'), icon: Trash2, destructive: true, disabled: busy, onSelect: () => void remove(rule) },
                  ]} />
                </li>
              ))}
            </ol>
            {rules.length >= MAX_INBOX_RULES && <SettingsBlock><p className="text-xs text-muted-foreground">{t('errors.limit', { max: MAX_INBOX_RULES })}</p></SettingsBlock>}
            {editing && (
              <InboxRuleSheet rule={editing === 'new' ? null : editing} choices={choices} numbers={numbers} summary={summary} opNames={opNames}
                onLabelCreated={(label) => setChoices((c) => ({ ...c, labels: [...c.labels, label] }))}
                onClose={() => setEditing(null)} onFailed={fail}
                onSaved={(saved) => {
                  setRules((list) => (list?.some((r) => r.id === saved.id) ? list.map((r) => (r.id === saved.id ? saved : r)) : [...(list ?? []), saved]));
                  toast.success(editing === 'new' ? t('created') : tRule('saved'));
                  setEditing(null);
                }} />
            )}
          </>
        )}
      </SettingsGroup>
    </div>
  );
}

function InboxRuleSheet({ rule, choices, numbers, summary, opNames, onLabelCreated, onClose, onSaved, onFailed }: {
  rule: InboxRule | null;
  choices: Choices;
  numbers: ReturnType<typeof useWhatsAppNumbers>['numbers'];
  summary: (conditions: RoutingConditions, result: InboxRuleResult, labelId: string) => string;
  opNames: string;
  onLabelCreated: (label: ConversationLabel) => void;
  onClose: () => void;
  onSaved: (rule: InboxRule) => void;
  onFailed: (error: unknown) => void;
}) {
  const t = useTranslations('inboxSettings.rules');
  const tRule = useTranslations('Settings.routingRules');
  const tLabels = useTranslations('Inbox.labels');
  // The inbox's own names of the two views, so the text always matches them.
  const views = { archived: useTranslations('InboxResolve')('view'), closed: useTranslations('Inbox.conversationList')('filterClosed') };
  const editor = useRuleConditions(rule?.conditions, numbers.length, false);
  const arrow = useRuleArrow();
  const [name, setName] = useState(rule?.name ?? '');
  const [result, setResult] = useState<InboxRuleResult>(rule?.result ?? 'label');
  const [labelId, setLabelId] = useState(rule?.label_id ?? '');
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const label = choices.labels.find((l) => l.id === labelId);
  const sentence = result === 'label' && !label ? `${summary(editor.conditions, 'label', '').split(` ${arrow} `)[0]} ${arrow} ${t('pickLabel')}` : summary(editor.conditions, result, labelId);
  const missesSender = result === 'ignore' && !namesSenders(editor.conditions);

  const save = async () => {
    setSaving(true);
    try {
      const body = ruleBody({ name: name.trim() || sentence, conditions: editor.conditions, result, labelId });
      onSaved((await callInbox<{ rule: InboxRule }>(rule ? `${ENDPOINT}/${rule.id}` : ENDPOINT, rule ? 'PATCH' : 'POST', body)).rule);
    } catch (error) {
      onFailed(error);
      setSaving(false);
    }
  };
  const createLabel = async (labelName: string, color: string, topic: boolean) => {
    try {
      const { label: made } = await callInbox<{ label: ConversationLabel }>('/api/inbox/labels', 'POST', { name: labelName, color, is_topic: topic });
      onLabelCreated(made);
      setLabelId(made.id);
      return true;
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      toast.error(tLabels(code === 'name_taken' ? 'nameTaken' : code === 'limit' ? 'limit' : 'failed'));
      return false;
    }
  };

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent size="lg" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pe-8">
          <SheetTitle className="text-popover-foreground">{rule ? tRule('editTitle') : tRule('addTitle')}</SheetTitle>
          <SheetDescription className="text-muted-foreground">{t('sheetHint')}</SheetDescription>
        </SheetHeader>
        <p role="status" className="rounded-xl bg-primary/8 px-3 py-2.5 text-sm font-medium break-words text-foreground">{sentence}</p>
        <div className="space-y-5">
          <section className="space-y-2" aria-labelledby="inbox-rule-which">
            <h3 id="inbox-rule-which" className="text-sm font-semibold text-foreground">{tRule('whichTitle')}</h3>
            <RuleConditionsFields editor={editor} tags={choices.tags} numbers={numbers} customFields={choices.customFields} fieldsAvailable />
          </section>
          <section className="space-y-2" aria-labelledby="inbox-rule-result">
            <h3 id="inbox-rule-result" className="text-sm font-semibold text-foreground">{t('result')}</h3>
            <SegmentedControl<InboxRuleResult> aria-label={t('result')} value={result} onValueChange={setResult}
              options={[{ value: 'label', label: t('label') }, { value: 'ignore', label: t('ignore') }]} />
            {result === 'label' ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  {choices.labels.length > 0 && (
                    <OptionSelect className="min-w-40 flex-1" aria-label={t('pickLabel')} placeholder={t('pickLabel')} value={labelId} onValueChange={setLabelId}
                      options={choices.labels.map((l) => ({ value: l.id, label: l.is_topic ? `${l.name} · ${tLabels('topic')}` : l.name }))} />
                  )}
                  {label && <LabelDot color={label.color} />}
                  {choices.labels.length < STAGE5_LIMITS.labelsPerWorkspace && (
                    <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-9" onClick={() => setCreating(true)}><Plus aria-hidden /> {t('newLabel')}</Button>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">{t('labelNote')}</p>
                {!editor.conditions.keywords_any?.length && <p className="text-xs text-muted-foreground">{t('wordsNote')}</p>}
              </>
            ) : (
              <>
                <p className={missesSender ? 'text-xs font-medium text-foreground' : 'text-xs text-muted-foreground'} role={missesSender ? 'status' : undefined}>{t('errors.ignore_needs_sender', { ops: opNames })}</p>
                <p className="text-xs text-muted-foreground">{t('ignoreNote')}</p>
                <p className="text-xs text-muted-foreground">{t('ignoreWhere', views)}</p>
              </>
            )}
          </section>
          <div className="space-y-1.5">
            <Label htmlFor="inbox-rule-name">{tRule('nameOptional')}</Label>
            <Input id="inbox-rule-name" value={name} maxLength={MAX_INBOX_RULE_NAME} placeholder={sentence} onChange={(e) => setName(e.target.value)} className="bg-muted" />
          </div>
        </div>
        <SettingsSheetFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>{tRule('cancel')}</Button>
          <Button type="button" onClick={() => void save()} disabled={saving || !editor.complete || missesSender || (result === 'label' && !label)}>
            {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden />} {tRule('save')}
          </Button>
        </SettingsSheetFooter>
        {creating && (
          <RailCreateDialog open onOpenChange={setCreating} title={t('newLabel')} nameLabel={tLabels('name')} colourLabel={tLabels('color')}
            submitLabel={tLabels('add')} cancelLabel={tRule('cancel')} defaultColour="blue" maxLength={STAGE5_LIMITS.labelNameChars}
            colours={LABEL_COLORS.map((c: LabelColor) => ({ value: c, label: tLabels(`colors.${c}`), className: LABEL_DOT_CLASS[c] }))}
            toggle={{ label: tLabels('topic'), hint: tLabels('topicHint') }} onCreate={createLabel} />
        )}
      </SheetContent>
    </Sheet>
  );
}
