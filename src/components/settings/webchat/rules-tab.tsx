'use client';

/**
 * A website chat widget's Display rules tab (v1.2-w7): the pages and devices it appears on, its place on
 * the screen, the launcher or the site's own buttons, opening by itself, the teaser and the schedule. The
 * whole object is saved at once (PATCH display_rules); the server checks it again. "Try a page address"
 * runs the same function as the loader (pageAllowed).
 */
import { useState } from 'react';
import { Copy, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import {
  MAX_PATTERNS, normalizePattern, OFFSET_MAX, pageAllowed, parseDisplayRules, parseDisplayRulesInput, SECONDS_MAX, TEASER_MAX,
  type DeviceRule, type DisplayRules, type PageMode, type PageRules, type Side,
} from '@/lib/webchat/display-rules';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup } from '../settings-row';
import { copyText, saveDisplayRules } from './webchat-actions';
import type { WidgetTabProps } from './widget-tabs';

/** What a business pastes on its own site (kept out of the message files: they are code). */
export const OWN_BUTTON_CODE = `<button data-bodhinox-chat>Chat with us</button>
<button data-bodhinox-chat="toggle">Chat</button>
<script>
  window.addEventListener('load', function () {
    window.BodhinoxChat && BodhinoxChat.on('open', function () { /* your code */ });
  });
</script>`;

/** The form: the pages as one text and the numbers as typed (blank = off where that is allowed). */
export interface RulesDraft {
  mode: PageMode; patterns: string; devices: DeviceRule; side: Side; x: string; y: string; launcher: boolean;
  autoSeconds: string; autoScroll: string; teaser: boolean; teaserText: string; teaserSeconds: string; schedule: DisplayRules['schedule'];
}

const text = (value: number | null) => (value === null ? '' : String(value));

export function draftOf(rules: DisplayRules): RulesDraft {
  return {
    mode: rules.pages.mode, patterns: rules.pages.patterns.join('\n'), devices: rules.devices, side: rules.position.side,
    x: text(rules.position.offset_x), y: text(rules.position.offset_y), launcher: rules.launcher === 'show',
    autoSeconds: text(rules.auto_open.after_seconds), autoScroll: text(rules.auto_open.scroll_percent),
    teaser: rules.teaser.enabled, teaserText: rules.teaser.text, teaserSeconds: text(rules.teaser.after_seconds), schedule: rules.schedule,
  };
}

const lines = (patterns: string) => patterns.split('\n').map((line) => line.trim()).filter(Boolean);
const number = (value: string) => (/^\d{1,4}$/.test(value.trim()) ? Number(value) : NaN);
const orOff = (value: string) => (value.trim() ? number(value) : null);

/** The lines that are not a page path. */
export const invalidPatterns = (patterns: string): string[] => lines(patterns).filter((line) => !normalizePattern(line));

/** What is sent; null while a page or a number is not valid. */
export function rulesOf(draft: RulesDraft): DisplayRules | null {
  return parseDisplayRulesInput({
    pages: { mode: draft.mode, patterns: lines(draft.patterns) }, devices: draft.devices,
    position: { side: draft.side, offset_x: number(draft.x), offset_y: number(draft.y) }, launcher: draft.launcher ? 'show' : 'hide',
    auto_open: { after_seconds: orOff(draft.autoSeconds), scroll_percent: orOff(draft.autoScroll) },
    teaser: { enabled: draft.teaser, text: draft.teaserText, after_seconds: number(draft.teaserSeconds) }, schedule: draft.schedule,
  });
}

/** Whether the widget shows on a typed page address (full, without https://, or only a path); null when it is not one. */
export function testPage(pages: PageRules, address: string): boolean | null {
  const typed = address.trim();
  if (!typed || /\s/.test(typed)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(typed) ? typed : typed.startsWith('/') ? `https://site.invalid${typed}` : `https://${typed}`);
    return pageAllowed(pages, url.pathname);
  } catch {
    return null;
  }
}

const ROW = cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-14 flex-wrap items-center gap-3 px-4 py-3');
const LABEL = 'text-sm font-medium text-foreground';

export function RulesTab({ widget, canEdit, onSaved }: WidgetTabProps) {
  const t = useTranslations('Webchat.settings.rules');
  const tSettings = useTranslations('Webchat.settings');
  const tErrors = useTranslations('Webchat.errors');
  const tWidget = useTranslations('WebchatWidget');
  const stored = parseDisplayRules(widget.display_rules);
  const [draft, setDraft] = useState<RulesDraft>(() => draftOf(stored));
  const [address, setAddress] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const change = (next: Partial<RulesDraft>) => { setDraft((current) => ({ ...current, ...next })); setProblem(null); };
  const locked = !canEdit || saving;
  const rules = rulesOf(draft);
  const dirty = !rules || JSON.stringify(rules) !== JSON.stringify(stored);
  const typed = lines(draft.patterns);
  const wrong = invalidPatterns(draft.patterns);
  const shown = testPage({ mode: draft.mode, patterns: typed.flatMap((line) => normalizePattern(line) ?? []) }, address);

  const save = async () => {
    if (!rules) return;
    setSaving(true);
    const result = await saveDisplayRules(authFetch, widget.id, rules);
    setSaving(false);
    if (!result.ok) {
      const message = result.key === 'invalid_request' ? t('invalid') : tErrors(result.key);
      setProblem(message);
      toast.error(message);
      return;
    }
    setDraft(draftOf(parseDisplayRules(result.value.display_rules)));
    onSaved(result.value);
    toast.success(tSettings('saved'));
  };

  const copy = async () => {
    if (await copyText(typeof navigator === 'undefined' ? undefined : navigator.clipboard, OWN_BUTTON_CODE)) toast.success(tSettings('copied'));
    else toast.error(tSettings('copyFailed'));
  };

  const numberRow = (id: string, label: string, field: 'x' | 'y' | 'autoSeconds' | 'autoScroll' | 'teaserSeconds', min: number, max: number, optional = false) => {
    const value = optional ? orOff(draft[field]) : number(draft[field]);
    const bad = value !== null && !(value >= min && value <= max);
    return (
      <div className={ROW}>
        <label htmlFor={id} className={cn(LABEL, 'min-w-0 flex-1')}>{label}</label>
        <Input id={id} type="number" inputMode="numeric" min={min} max={max} step={1} value={draft[field]} disabled={locked}
          placeholder={optional ? t('blankOff') : undefined} aria-invalid={bad || undefined} className="w-28"
          onChange={(event) => change({ [field]: event.target.value })} />
      </div>
    );
  };

  return (
    <div className="space-y-10" data-testid="webchat-rules-tab">
      <SettingsGroup title={t('pagesTitle')} footer={t('pagesHint')}>
        <SettingsBlock className="space-y-2">
          <label htmlFor="webchat-rules-mode" className={LABEL}>{t('pagesLabel')}</label>
          <OptionSelect id="webchat-rules-mode" value={draft.mode} disabled={locked} onValueChange={(mode) => change({ mode: mode as PageMode })}
            options={(['all', 'only', 'except'] as const).map((mode) => ({ value: mode, label: t(`pageMode.${mode}`) }))} />
        </SettingsBlock>
        {(draft.mode !== 'all' || typed.length > 0) && (
          <SettingsBlock className="space-y-2">
            <label htmlFor="webchat-rules-patterns" className={LABEL}>{t('patterns')}</label>
            <Textarea id="webchat-rules-patterns" rows={4} value={draft.patterns} disabled={locked} spellCheck={false}
              aria-invalid={wrong.length > 0 || undefined} aria-describedby="webchat-rules-patterns-hint"
              onChange={(event) => change({ patterns: event.target.value })} />
            <p id="webchat-rules-patterns-hint" className="text-xs text-muted-foreground">{t('patternsHint', { max: MAX_PATTERNS })}</p>
            {(wrong.length > 0 || typed.length > MAX_PATTERNS) && (
              <ul role="alert" className="space-y-0.5 text-xs break-all text-destructive" data-testid="webchat-rules-patterns-invalid">
                {wrong.map((pattern, index) => <li key={index}>{t('patternInvalid', { pattern })}</li>)}
                {typed.length > MAX_PATTERNS && <li>{t('patternsFull', { max: MAX_PATTERNS })}</li>}
              </ul>
            )}
          </SettingsBlock>
        )}
        <SettingsBlock className="space-y-2">
          <label htmlFor="webchat-rules-test" className={LABEL}>{t('test')}</label>
          <Input id="webchat-rules-test" value={address} placeholder="https://example.com/pricing" onChange={(event) => setAddress(event.target.value)} />
          {address.trim() && (
            <p role="status" className="text-sm text-muted-foreground" data-testid="webchat-rules-test-result">
              {shown === null ? t('testInvalid') : shown ? t('testShown') : t('testHidden')}
            </p>
          )}
        </SettingsBlock>
      </SettingsGroup>

      <SettingsGroup title={t('placeTitle')} footer={t('placeHint')}>
        <div className={ROW}>
          <p className={cn(LABEL, 'min-w-0 flex-1')}>{t('devices')}</p>
          <SegmentedControl<DeviceRule> aria-label={t('devices')} value={draft.devices} onValueChange={(devices) => change({ devices })}
            options={(['all', 'desktop', 'mobile'] as const).map((value) => ({ value, label: t(`device.${value}`), disabled: locked }))} />
        </div>
        <div className={ROW}>
          <p className={cn(LABEL, 'min-w-0 flex-1')}>{t('side')}</p>
          <SegmentedControl<Side> aria-label={t('side')} value={draft.side} onValueChange={(side) => change({ side })}
            options={(['left', 'right'] as const).map((value) => ({ value, label: t(`sideOption.${value}`), disabled: locked }))} />
        </div>
        {numberRow('webchat-rules-x', t('offsetX'), 'x', 0, OFFSET_MAX)}
        {numberRow('webchat-rules-y', t('offsetY'), 'y', 0, OFFSET_MAX)}
      </SettingsGroup>

      <SettingsGroup title={t('launcherTitle')} footer={t('launcherHint')}>
        <div className={ROW}>
          <div className="min-w-0 flex-1">
            <p className={LABEL}>{t('launcherShow')}</p>
            <p className="text-xs text-muted-foreground">{t('launcherShowHint')}</p>
          </div>
          <Switch checked={draft.launcher} disabled={locked} aria-label={t('launcherShow')} data-testid="webchat-rules-launcher"
            onCheckedChange={(launcher) => change({ launcher })} />
        </div>
        <SettingsBlock className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <p className={LABEL}>{t('ownButton')}</p>
            <Button type="button" size="sm" variant="ghost" onClick={() => void copy()}><Copy className="size-4" aria-hidden />{tSettings('copy')}</Button>
          </div>
          <p className="text-xs text-muted-foreground">{t('ownButtonHint')}</p>
          <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words text-foreground"
            data-testid="webchat-rules-code"><code>{OWN_BUTTON_CODE}</code></pre>
        </SettingsBlock>
      </SettingsGroup>

      <SettingsGroup title={t('autoTitle')} footer={t('autoHint')}>
        {numberRow('webchat-rules-seconds', t('autoSeconds'), 'autoSeconds', 1, SECONDS_MAX, true)}
        {numberRow('webchat-rules-scroll', t('autoScroll'), 'autoScroll', 1, 100, true)}
      </SettingsGroup>

      <SettingsGroup title={t('teaserTitle')} footer={t('teaserHint')}>
        <div className={ROW}>
          <div className="min-w-0 flex-1">
            <p className={LABEL}>{t('teaserOn')}</p>
            {draft.teaser && !draft.launcher && <p className="text-xs text-muted-foreground">{t('teaserNeedsLauncher')}</p>}
          </div>
          <Switch checked={draft.teaser} disabled={locked} aria-label={t('teaserOn')} onCheckedChange={(teaser) => change({ teaser })} />
        </div>
        {draft.teaser && (
          <SettingsBlock className="space-y-1.5">
            <label htmlFor="webchat-rules-teaser" className={LABEL}>{t('teaserText')}</label>
            <Input id="webchat-rules-teaser" value={draft.teaserText} maxLength={TEASER_MAX} disabled={locked} placeholder={tWidget('teaser')}
              onChange={(event) => change({ teaserText: event.target.value })} />
          </SettingsBlock>
        )}
        {draft.teaser && numberRow('webchat-rules-teaser-seconds', t('teaserDelay'), 'teaserSeconds', 0, SECONDS_MAX)}
      </SettingsGroup>

      <SettingsGroup title={t('scheduleTitle')} footer={t('scheduleHint')}>
        <SettingsBlock className="space-y-2">
          <label htmlFor="webchat-rules-schedule" className={LABEL}>{t('scheduleLabel')}</label>
          <OptionSelect id="webchat-rules-schedule" value={draft.schedule} disabled={locked}
            onValueChange={(schedule) => change({ schedule: schedule as DisplayRules['schedule'] })}
            options={(['always', 'working_hours'] as const).map((value) => ({ value, label: t(`schedule.${value}`) }))} />
        </SettingsBlock>
      </SettingsGroup>

      {(problem || !rules) && <p role="alert" className="text-sm text-destructive" data-testid="webchat-rules-problem">{problem ?? t('invalid')}</p>}
      {canEdit && (
        <div className="flex flex-wrap items-center justify-end gap-3">
          <p className="text-xs text-muted-foreground">{t('delayNote')}</p>
          <Button type="button" onClick={() => void save()} disabled={!rules || !dirty || saving} data-testid="webchat-rules-save">
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {tSettings('save')}
          </Button>
        </div>
      )}
    </div>
  );
}
