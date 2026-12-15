'use client';

// Website chat (v1.2-w3): whether a widget's visitors may attach a photo or PDF (off by default).
// Saved on its own switch (PATCH visitor_uploads); the server re-checks the admin role, Origin and CSRF.
import { useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup } from '../settings-row';
import { saveVisitorUploads } from './webchat-actions';
import type { WidgetTabProps } from './widget-tabs';

export function VisitorUploadsSetting({ widget, canEdit, onSaved }: Pick<WidgetTabProps, 'widget' | 'canEdit' | 'onSaved'>) {
  const t = useTranslations('Webchat.settings');
  const tErrors = useTranslations('Webchat.errors');
  const [saving, setSaving] = useState(false);
  const on = widget.settings?.visitor_uploads === true;

  const change = async (next: boolean) => {
    setSaving(true);
    const result = await saveVisitorUploads(authFetch, widget.id, next);
    setSaving(false);
    if (!result.ok) { toast.error(tErrors(result.key)); return; }
    onSaved(result.value);
    toast.success(t('saved'));
  };

  return (
    <SettingsGroup title={t('visitorUploads')}>
      <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-14 items-center gap-3 px-4 py-3')}>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{t('visitorUploads')}</p>
          <p className="text-xs text-muted-foreground">{t('visitorUploadsHelp')}</p>
        </div>
        <Switch checked={on} disabled={!canEdit || saving} aria-label={t('visitorUploads')} data-testid="webchat-visitor-uploads"
          onCheckedChange={(next) => void change(next)} />
      </div>
    </SettingsGroup>
  );
}
