'use client';

/**
 * A website chat widget's Appearance tab (v1.2-w6): brand colour, launcher, header picture, bubble shape,
 * dark mode, language, the owner's texts per language and the "Powered by" line. The whole object is saved
 * at once (PATCH appearance) and the server checks it again: pictures must be this workspace's, and hiding
 * the line needs the plan feature. The preview is the chat frame's own ChatView with the unsaved look.
 */
import { useState } from 'react';
import { ImageIcon, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';

import { MediaPicker } from '@/components/inbox/media-library/media-picker';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Picture } from '@/components/webchat-frame/picture';
import { ChatView } from '@/components/webchat-frame/webchat-frame';
import { authFetch } from '@/lib/auth/client';
import { APP_LOCALES, baseLocale, deploymentLocale, isCoreLocale, type AppLocale } from '@/lib/i18n/locales';
import {
  APPEARANCE_TEXT_MAX, BUBBLES, contrastRatio, LAUNCHER_ICONS, onColor, parseAppearance, parseAppearanceInput, publicAppearance,
  type AppearanceTextKey, type PublicAppearance, type WidgetAppearance,
} from '@/lib/webchat/appearance';
import { LAUNCHER_PATHS } from '@/widget-loader/icons';
import { SettingsBlock, SettingsGroup, SettingsRow, SettingsSwitchRow } from '../settings-row';
import { saveAppearance } from './webchat-actions';
import type { WidgetTabProps } from './widget-tabs';

type ImageField = 'launcher_image' | 'avatar';
// The built-in launcher colours (src/widget-loader/dom.ts) and the two chat backgrounds (globals.css).
const LAUNCHER_COLOR = '#111827';
const LIGHT_PANEL = '#ffffff';
const DARK_PANEL = '#0f0f10';

/** Hard to see against the chat window (under 3:1), in light mode or, when the widget follows it, dark mode. */
export function lowContrast(color: string | null, darkMode: WidgetAppearance['dark_mode']): boolean {
  if (!color) return false;
  return contrastRatio(color, LIGHT_PANEL) < 3 || (darkMode === 'auto' && contrastRatio(color, DARK_PANEL) < 3);
}

export function AppearanceTab({ widget, canEdit, onSaved, canUnbrand = false }: WidgetTabProps) {
  const t = useTranslations('Webchat.settings.appearance');
  const tSettings = useTranslations('Webchat.settings');
  const tErrors = useTranslations('Webchat.errors');
  const tWidget = useTranslations('WebchatWidget');
  const tLanguages = useTranslations('SettingsRedesign.languages');
  const appLocale = baseLocale(useLocale());
  const stored = parseAppearance(widget.appearance);
  const [draft, setDraft] = useState<WidgetAppearance>(stored);
  // What is typed in the colour box; it reaches `next` as typed, so a half-typed colour cannot be saved.
  const [colorText, setColorText] = useState(stored.color ?? '');
  const [textLocale, setTextLocale] = useState<AppLocale>(isCoreLocale(appLocale) ? appLocale : deploymentLocale());
  const [picking, setPicking] = useState<ImageField | null>(null);
  // A picture picked just now is not served under the widget's key until it is saved.
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const locked = !canEdit || saving;
  const change = (next: Partial<WidgetAppearance>) => { setDraft((current) => ({ ...current, ...next })); setProblem(null); };
  const changeText = (key: AppearanceTextKey, value: string) =>
    change({ texts: { ...draft.texts, [textLocale]: { ...draft.texts[textLocale], [key]: value } } });

  const typed = { ...draft, color: colorText.trim() || null };
  const next = parseAppearanceInput(typed);
  const colorValid = parseAppearanceInput({ ...stored, color: typed.color }) !== null;
  const dirty = JSON.stringify(next) !== JSON.stringify(stored);
  const shown = parseAppearance(typed);
  const published = publicAppearance(shown, { key: widget.public_key, unbranded: canUnbrand, locale: textLocale });
  const imageUrl = (id: string | null, path: string | null) => (id ? picked[id] ?? path : null);
  const look: PublicAppearance = {
    ...published, avatarUrl: imageUrl(shown.avatar, published.avatarUrl),
    launcher: { ...published.launcher, image: imageUrl(shown.launcher_image, published.launcher.image) },
  };

  const save = async () => {
    if (!next) { setProblem(t('invalid')); return; }
    setSaving(true);
    const result = await saveAppearance(authFetch, widget.id, next);
    setSaving(false);
    if (!result.ok) {
      const message = result.key === 'invalid_request' ? t('invalid') : tErrors(result.key);
      setProblem(message);
      toast.error(message);
      return;
    }
    const saved = parseAppearance(result.value.appearance);
    setDraft(saved);
    setColorText(saved.color ?? '');
    onSaved(result.value);
    toast.success(tSettings('saved'));
  };

  const imageRow = (field: ImageField, url: string | null) => (
    <SettingsRow label={t(field === 'avatar' ? 'avatar' : 'launcherImage')} hint={t('imageHint')}>
      <div className="flex items-center gap-2 sm:justify-end">
        {/* The public address answers only while the widget is live, so a saved picture may not show here. */}
        {url && <Picture src={url} size={36} className="size-9 rounded-full object-cover" fallback={(
          <span className="flex size-9 items-center justify-center rounded-full bg-muted text-muted-foreground"><ImageIcon className="size-4" aria-hidden /></span>
        )} />}
        <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => setPicking(field)}
          data-testid={`webchat-appearance-${field}`}>{t(draft[field] ? 'changeImage' : 'chooseImage')}</Button>
        {draft[field] && (
          <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => change({ [field]: null })}>{t('removeImage')}</Button>
        )}
      </div>
    </SettingsRow>
  );

  return (
    <div className="space-y-10" data-testid="webchat-appearance-tab">
      <SettingsGroup title={t('lookTitle')}>
        <SettingsRow label={t('color')} hint={t('colorHint')} htmlFor="webchat-appearance-color"
          error={colorValid ? null : t('colorInvalid')} errorId="webchat-appearance-color-error">
          <div className="flex items-center gap-2 sm:justify-end">
            <input type="color" value={shown.color ?? LAUNCHER_COLOR} disabled={locked} aria-label={t('colorPicker')}
              className="h-9 w-12 shrink-0 cursor-pointer rounded-md border border-border bg-transparent p-1 disabled:cursor-not-allowed disabled:opacity-50"
              onChange={(event) => { setColorText(event.target.value); setProblem(null); }} />
            <Input id="webchat-appearance-color" value={colorText} maxLength={7} placeholder="#0071e3" disabled={locked} className="sm:w-32"
              aria-invalid={!colorValid || undefined} aria-describedby={colorValid ? undefined : 'webchat-appearance-color-error'}
              onChange={(event) => { setColorText(event.target.value); setProblem(null); }} />
          </div>
          {lowContrast(shown.color, draft.dark_mode) && (
            <p role="status" className="mt-1.5 text-xs text-amber-700 sm:text-right dark:text-amber-300" data-testid="webchat-appearance-contrast">{t('contrastLow')}</p>
          )}
        </SettingsRow>
        <SettingsRow label={t('launcherIcon')}>
          <SegmentedControl aria-label={t('launcherIcon')} value={draft.launcher_icon} onValueChange={(launcher_icon) => change({ launcher_icon })}
            options={LAUNCHER_ICONS.map((value) => ({ value, label: t(`icon.${value}`), disabled: locked }))} />
        </SettingsRow>
        {imageRow('launcher_image', look.launcher.image)}
        {imageRow('avatar', look.avatarUrl)}
        <SettingsRow label={t('bubble')}>
          <SegmentedControl aria-label={t('bubble')} value={draft.bubble} onValueChange={(bubble) => change({ bubble })}
            options={BUBBLES.map((value) => ({ value, label: t(`shape.${value}`), disabled: locked }))} />
        </SettingsRow>
        <SettingsSwitchRow title={t('darkMode')} description={t('darkModeHint')}
          control={<Switch checked={draft.dark_mode === 'auto'} disabled={locked} aria-label={t('darkMode')}
            onCheckedChange={(on) => change({ dark_mode: on ? 'auto' : 'light' })} />} />
      </SettingsGroup>

      <SettingsGroup title={t('textsTitle')} footer={t('textsHint')}>
        <SettingsRow label={t('language')}>
          <OptionSelect value={draft.language} disabled={locked} aria-label={t('language')}
            onValueChange={(language) => change({ language: language as WidgetAppearance['language'] })}
            options={[{ value: 'auto', label: t('languageAuto') }, ...APP_LOCALES.map((value) => ({ value, label: tLanguages(value) }))]} />
        </SettingsRow>
        <SettingsSwitchRow title={t('greetingOn')} description={t('greetingHint')}
          control={<Switch checked={draft.greeting} disabled={locked} aria-label={t('greetingOn')} data-testid="webchat-appearance-greeting"
            onCheckedChange={(greeting) => change({ greeting })} />} />
        <SettingsRow label={t('textLanguage')}>
          <OptionSelect value={textLocale} aria-label={t('textLanguage')} onValueChange={(value) => { if (isCoreLocale(value)) setTextLocale(value); }}
            options={APP_LOCALES.map((value) => ({ value, label: tLanguages(value) }))} />
        </SettingsRow>
        <SettingsBlock className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="webchat-appearance-title" className="text-sm font-medium text-foreground">{t('title')}</label>
            <Input id="webchat-appearance-title" value={draft.texts[textLocale]?.title ?? ''} maxLength={APPEARANCE_TEXT_MAX.title}
              disabled={locked} placeholder={tWidget('title')} onChange={(event) => changeText('title', event.target.value)} />
          </div>
          {draft.greeting && (
            <div className="space-y-1.5">
              <label htmlFor="webchat-appearance-greeting-text" className="text-sm font-medium text-foreground">{t('greeting')}</label>
              <Textarea id="webchat-appearance-greeting-text" rows={2} value={draft.texts[textLocale]?.greeting ?? ''}
                maxLength={APPEARANCE_TEXT_MAX.greeting} disabled={locked} placeholder={tWidget('greeting')}
                onChange={(event) => changeText('greeting', event.target.value)} />
            </div>
          )}
          <div className="space-y-1.5">
            <label htmlFor="webchat-appearance-away" className="text-sm font-medium text-foreground">{t('away')}</label>
            <Textarea id="webchat-appearance-away" rows={2} value={draft.texts[textLocale]?.away ?? ''} maxLength={APPEARANCE_TEXT_MAX.away}
              disabled={locked} placeholder={tWidget('away')} onChange={(event) => changeText('away', event.target.value)} />
          </div>
        </SettingsBlock>
      </SettingsGroup>

      <SettingsGroup title={t('brandingTitle')}>
        <SettingsSwitchRow title={t('hideBranding')} description={canUnbrand ? undefined : t('hideBrandingPlan')}
          control={<Switch checked={canUnbrand && draft.hide_branding} disabled={locked || !canUnbrand} aria-label={t('hideBranding')}
            data-testid="webchat-appearance-branding" onCheckedChange={(hide_branding) => change({ hide_branding })} />} />
      </SettingsGroup>

      {problem && <p role="alert" className="text-sm text-destructive" data-testid="webchat-appearance-problem">{problem}</p>}
      {canEdit && (
        <div className="flex justify-end">
          <Button type="button" onClick={() => void save()} disabled={!dirty || !colorValid || saving} data-testid="webchat-appearance-save">
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {tSettings('save')}
          </Button>
        </div>
      )}

      <SettingsGroup title={t('previewTitle')} footer={t('previewHint')}>
        <SettingsBlock>
          <AppearancePreview look={look} />
        </SettingsBlock>
      </SettingsGroup>

      <MediaPicker open={picking !== null} onOpenChange={(open) => { if (!open) setPicking(null); }} initialKind="image" onPick={(media) => {
        if (!picking) return;
        if (media.kind !== 'image') { toast.error(tErrors('invalid_image')); return; }
        setPicked((current) => ({ ...current, [media.id]: media.url }));
        change({ [picking]: media.id });
      }} />
    </div>
  );
}

/** The chat window and the launcher with the unsaved look: a picture of them, so nothing inside takes focus or clicks. */
function AppearancePreview({ look }: { look: PublicAppearance }) {
  const t = useTranslations('WebchatWidget');
  const color = look.color ?? LAUNCHER_COLOR;
  const icon = (
    <svg viewBox="0 0 24 24" aria-hidden className="size-[26px] fill-none stroke-current" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d={LAUNCHER_PATHS[look.launcher.icon]} />
    </svg>
  );
  return (
    <div inert className="mx-auto flex w-full max-w-[380px] flex-col items-end gap-3" data-testid="webchat-appearance-preview">
      <div className="w-full overflow-hidden rounded-2xl border border-border shadow-sm">
        <ChatView className="h-[460px] min-w-0" look={look} away={look.away !== null} maxLength={1000} onClose={() => {}} onSend={() => {}} items={[
          { id: 'p1', clientId: null, from: 'visitor', text: t('previewSample1'), at: '1', state: 'sent' },
          { id: 'p2', clientId: null, from: 'team', text: t('previewSample2'), at: '2', state: 'sent' },
        ]} />
      </div>
      <span className="flex size-14 items-center justify-center overflow-hidden rounded-full shadow-md" style={{ background: color, color: onColor(color) }}>
        {look.launcher.image
          ? <Picture src={look.launcher.image} size={56} className="size-14 object-cover" fallback={icon} />
          : icon}
      </span>
    </div>
  );
}
