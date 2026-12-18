'use client';

// Website chat AI part 2 (v1.5-j): the AI's name and avatar in the widget, and the page rules (each page of the site
// to its own AI agent, greeting and starter questions). Shown only while WEBCHAT_AI_ENABLED is on (widget.ai_available).
// Read-only for non-admins; the server re-checks the admin role, Origin and CSRF, the plan and every value.
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, ImageIcon, Loader2, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { MediaPicker } from '@/components/inbox/media-library/media-picker';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { Textarea } from '@/components/ui/textarea';
import { Picture } from '@/components/webchat-frame/picture';
import { authFetch } from '@/lib/auth/client';
import {
  AI_NAME_MAX, MAX_AGENT_RULES, RULE_GREETING_MAX, RULE_STARTER_MAX, RULE_STARTERS_MAX, type AgentRule,
} from '@/lib/webchat/agent-rules';
import { normalizePattern } from '@/lib/webchat/display-rules';
import { SettingsBlock, SettingsGroup, SettingsRow } from '../settings-row';
import { loadAgentRules, saveAgentRules, saveAiIdentity, type RuleAgent } from './webchat-actions';
import type { WidgetTabProps } from './widget-tabs';

export function AiTab({ widget, canEdit, onSaved }: WidgetTabProps) {
  return (
    <div className="space-y-10" data-testid="webchat-ai-tab">
      <AiIdentitySetting widget={widget} canEdit={canEdit} onSaved={onSaved} />
      <PageAgentsSetting widget={widget} canEdit={canEdit} />
    </div>
  );
}

const storedText = (value: unknown) => (typeof value === 'string' ? value : null);

export function AiIdentitySetting({ widget, canEdit, onSaved }: Pick<WidgetTabProps, 'widget' | 'canEdit' | 'onSaved'>) {
  const t = useTranslations('Webchat.settings.ai');
  const tErrors = useTranslations('Webchat.errors');
  const storedName = storedText(widget.settings?.ai_display_name) ?? '';
  const storedAvatar = storedText(widget.settings?.ai_avatar);
  const [name, setName] = useState(storedName);
  const [avatar, setAvatar] = useState<string | null>(storedAvatar);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const locked = !canEdit || saving;
  const dirty = name.trim() !== storedName || avatar !== storedAvatar;
  // The public address answers only while the widget is live, so a saved picture may not show here.
  const url = avatar ? picked[avatar] ?? `/api/public/webchat/${widget.public_key}/asset/${avatar}` : null;

  const save = async () => {
    setSaving(true);
    const result = await saveAiIdentity(authFetch, widget.id, { ai_display_name: name.trim() || null, ai_avatar: avatar });
    setSaving(false);
    if (!result.ok) { toast.error(tErrors(result.key)); return; }
    onSaved(result.value);
    toast.success(t('saved'));
  };

  return (
    <SettingsGroup title={t('identityTitle')}>
      <SettingsRow label={t('name')} hint={t('nameHint')} htmlFor="webchat-ai-name">
        <Input id="webchat-ai-name" value={name} maxLength={AI_NAME_MAX} disabled={locked} className="sm:w-56"
          data-testid="webchat-ai-name" onChange={(event) => setName(event.target.value)} />
      </SettingsRow>
      <SettingsRow label={t('avatar')} hint={t('avatarHint')}>
        <div className="flex items-center gap-2 sm:justify-end">
          {url && <Picture src={url} size={36} className="size-9 rounded-full object-cover" fallback={(
            <span className="flex size-9 items-center justify-center rounded-full bg-muted text-muted-foreground"><ImageIcon className="size-4" aria-hidden /></span>
          )} />}
          <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => setPicking(true)}
            data-testid="webchat-ai-avatar-pick">{t(avatar ? 'changeAvatar' : 'chooseAvatar')}</Button>
          {avatar && <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => setAvatar(null)}>{t('removeAvatar')}</Button>}
        </div>
      </SettingsRow>
      {canEdit && (
        <SettingsBlock className="flex justify-end">
          <Button type="button" size="sm" disabled={!dirty || saving} onClick={() => void save()} data-testid="webchat-ai-identity-save">
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('save')}
          </Button>
        </SettingsBlock>
      )}
      <MediaPicker open={picking} onOpenChange={setPicking} initialKind="image" onPick={(media) => {
        if (media.kind !== 'image') { toast.error(tErrors('invalid_image')); return; }
        setPicked((current) => ({ ...current, [media.id]: media.url }));
        setAvatar(media.id);
      }} />
    </SettingsGroup>
  );
}

/** A rule as typed: the pattern as text, the agent as '' (the usual agent) or an id. */
interface DraftRule { key: number; pattern: string; agent: string; greeting: string; starters: string[] }

let nextKey = 1;
const toDraft = (rule: AgentRule): DraftRule => ({ key: nextKey++, pattern: rule.pattern, agent: rule.agent_id ?? '',
  greeting: rule.greeting ?? '', starters: [...rule.starters] });

/** The PUT body from the drafts (the server checks everything again). */
export function rulesFromDrafts(drafts: readonly DraftRule[]): AgentRule[] {
  return drafts.map((draft) => ({
    pattern: normalizePattern(draft.pattern) ?? draft.pattern.trim(), agent_id: draft.agent || null,
    greeting: draft.greeting.trim() || null, starters: draft.starters.map((s) => s.trim()).filter(Boolean),
  }));
}

/**
 * A rule with no agent, no greeting and no starters does nothing and the server refuses it. It happens when the rule's
 * agent is deleted (widget_agent_rules.agent_id SET NULL), so the tab flags it instead of failing the whole save.
 */
export function isEmptyDraft(draft: Pick<DraftRule, 'agent' | 'greeting' | 'starters'>): boolean {
  return !draft.agent && !draft.greeting.trim() && !draft.starters.some((starter) => starter.trim());
}

export function PageAgentsSetting({ widget, canEdit }: Pick<WidgetTabProps, 'widget' | 'canEdit'>) {
  const t = useTranslations('Webchat.settings.ai');
  const tErrors = useTranslations('Webchat.errors');
  const [drafts, setDrafts] = useState<DraftRule[] | null>(null);
  const [agents, setAgents] = useState<RuleAgent[]>([]);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const locked = !canEdit || saving;

  useEffect(() => {
    let live = true;
    void loadAgentRules(authFetch, widget.id).then((result) => {
      if (!live) return;
      if (!result.ok) { setFailed(true); return; }
      setDrafts(result.value.rules.map(toDraft));
      setAgents(result.value.agents);
    });
    return () => { live = false; };
  }, [widget.id]);

  const change = (key: number, next: Partial<DraftRule>) =>
    setDrafts((current) => current?.map((draft) => (draft.key === key ? { ...draft, ...next } : draft)) ?? current);
  const move = (index: number, by: -1 | 1) => setDrafts((current) => {
    if (!current) return current;
    const list = [...current];
    [list[index], list[index + by]] = [list[index + by], list[index]];
    return list;
  });

  const save = async () => {
    if (!drafts) return;
    setSaving(true);
    const result = await saveAgentRules(authFetch, widget.id, rulesFromDrafts(drafts));
    setSaving(false);
    if (!result.ok) { toast.error(result.key === 'plan_limit' ? t('planRequired') : tErrors(result.key)); return; }
    setDrafts(result.value.map(toDraft));
    toast.success(t('saved'));
  };

  const options = [{ value: '', label: t('usualAgent') },
    ...agents.map((agent) => ({ value: agent.id, label: agent.webchat ? agent.name : `${agent.name} (${t('noWebchat')})` }))];
  const invalid = drafts?.some((draft) => !normalizePattern(draft.pattern) || isEmptyDraft(draft)) ?? false;

  return (
    <SettingsGroup title={t('rulesTitle')} footer={t('rulesHint')} testId="webchat-ai-rules">
      <SettingsBlock className="space-y-4">
        {failed ? <p className="text-sm text-destructive">{tErrors('loadFailed')}</p>
          : !drafts ? <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />
          : drafts.length === 0 ? <p className="text-sm text-muted-foreground">{t('empty')}</p>
          : <ol className="space-y-4">
            {drafts.map((draft, index) => {
              const id = `webchat-ai-rule-${draft.key}`;
              const patternBad = !normalizePattern(draft.pattern);
              const empty = isEmptyDraft(draft);
              return (
                <li key={draft.key} className="space-y-2 rounded-lg border border-border p-3" data-testid="webchat-ai-rule">
                  <div className="flex items-end gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <label htmlFor={`${id}-pattern`} className="text-xs font-medium text-muted-foreground">{t('pattern')}</label>
                      <Input id={`${id}-pattern`} value={draft.pattern} maxLength={200} disabled={locked} placeholder="/pricing*"
                        aria-invalid={patternBad || undefined} aria-describedby={patternBad ? `${id}-pattern-error` : undefined}
                        onChange={(event) => change(draft.key, { pattern: event.target.value })} />
                    </div>
                    <Button type="button" size="icon" variant="ghost" disabled={locked || index === 0} aria-label={t('moveUp')}
                      onClick={() => move(index, -1)}><ArrowUp className="size-4" aria-hidden /></Button>
                    <Button type="button" size="icon" variant="ghost" disabled={locked || index === drafts.length - 1} aria-label={t('moveDown')}
                      onClick={() => move(index, 1)}><ArrowDown className="size-4" aria-hidden /></Button>
                    <Button type="button" size="icon" variant="ghost" disabled={locked} aria-label={t('remove')}
                      onClick={() => setDrafts(drafts.filter((item) => item.key !== draft.key))}><Trash2 className="size-4" aria-hidden /></Button>
                  </div>
                  {patternBad && <p id={`${id}-pattern-error`} className="text-xs text-destructive" data-testid="webchat-ai-pattern-error">{t('patternInvalid')}</p>}
                  <div className="space-y-1">
                    <span id={`${id}-agent`} className="text-xs font-medium text-muted-foreground">{t('agent')}</span>
                    <OptionSelect value={draft.agent} options={options} disabled={locked} aria-labelledby={`${id}-agent`}
                      onValueChange={(value) => change(draft.key, { agent: value })} />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={`${id}-greeting`} className="text-xs font-medium text-muted-foreground">{t('greeting')}</label>
                    <Textarea id={`${id}-greeting`} value={draft.greeting} maxLength={RULE_GREETING_MAX} rows={2} disabled={locked}
                      onChange={(event) => change(draft.key, { greeting: event.target.value })} />
                  </div>
                  <fieldset className="space-y-1">
                    <legend className="text-xs font-medium text-muted-foreground">{t('starters')}</legend>
                    {draft.starters.map((starter, n) => (
                      <div key={n} className="flex items-center gap-2">
                        <Input value={starter} maxLength={RULE_STARTER_MAX} disabled={locked} aria-label={`${t('starters')} ${n + 1}`}
                          onChange={(event) => change(draft.key, { starters: draft.starters.map((s, i) => (i === n ? event.target.value : s)) })} />
                        <Button type="button" size="icon" variant="ghost" disabled={locked} aria-label={t('remove')}
                          onClick={() => change(draft.key, { starters: draft.starters.filter((_, i) => i !== n) })}><Trash2 className="size-4" aria-hidden /></Button>
                      </div>
                    ))}
                    {draft.starters.length < RULE_STARTERS_MAX && (
                      <Button type="button" size="sm" variant="ghost" disabled={locked}
                        onClick={() => change(draft.key, { starters: [...draft.starters, ''] })}><Plus className="size-4" aria-hidden />{t('addStarter')}</Button>
                    )}
                  </fieldset>
                  {empty && <p id={`${id}-empty-error`} role="alert" className="text-xs text-destructive" data-testid="webchat-ai-rule-empty">{t('ruleEmpty')}</p>}
                </li>
              );
            })}
          </ol>}
        {canEdit && drafts && (
          <div className="flex flex-wrap justify-between gap-2">
            <Button type="button" size="sm" variant="outline" disabled={locked || drafts.length >= MAX_AGENT_RULES} data-testid="webchat-ai-rule-add"
              onClick={() => setDrafts([...drafts, { key: nextKey++, pattern: '', agent: '', greeting: '', starters: [] }])}>
              <Plus className="size-4" aria-hidden />{t('addRule')}
            </Button>
            <Button type="button" size="sm" disabled={saving || invalid} onClick={() => void save()} data-testid="webchat-ai-rules-save">
              {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('save')}
            </Button>
          </div>
        )}
      </SettingsBlock>
    </SettingsGroup>
  );
}
