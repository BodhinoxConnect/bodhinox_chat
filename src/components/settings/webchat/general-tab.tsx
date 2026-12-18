'use client';

/**
 * A website chat widget's General tab: name, on/off, allowed domains, the install code, duplicate and delete.
 * Domains are pre-checked here with the server's parser (parseAllowedDomain); the server checks again.
 */
import { useState } from 'react';
import { Copy, CopyPlus, Loader2, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { authFetch } from '@/lib/auth/client';
import { embedSnippet, MAX_ALLOWED_DOMAINS, parseAllowedDomain, WIDGET_NAME_MAX } from '@/lib/webchat/config';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup } from '../settings-row';
import type { WidgetTabProps } from './widget-tabs';
import { copyText, deleteWithConfirm, duplicateWidgetRequest, saveWidgetRequest, widgetPatch } from './webchat-actions';
import { VisitorUploadsSetting } from './visitor-uploads-setting';
import { AiRepliesSetting } from './ai-replies-setting';
import { InstallCheck } from './install-check';
import { InstallInstructions } from './install-instructions';
import { WidgetPreview } from './widget-preview';

export function GeneralTab({ widget, canEdit, onSaved, onDeleted, onDuplicated, embedOrigin, available = true }: WidgetTabProps) {
  const t = useTranslations('Webchat.settings');
  const tErrors = useTranslations('Webchat.errors');
  const confirm = useConfirm();
  const [name, setName] = useState(widget.name);
  const [enabled, setEnabled] = useState(widget.enabled);
  const [domains, setDomains] = useState<string[]>(widget.allowed_domains);
  const [draft, setDraft] = useState('');
  const [domainError, setDomainError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicating, setDuplicating] = useState(false);

  const trimmed = name.trim();
  const patch = widgetPatch(widget, { name, enabled, allowed_domains: domains });
  const snippet = embedSnippet(embedOrigin, widget.public_key);

  const addDomain = () => {
    const domain = parseAllowedDomain(draft);
    if (!domain) { setDomainError(t('domainInvalid')); return; }
    if (domains.includes(domain)) { setDomainError(t('domainDuplicate')); return; }
    if (domains.length >= MAX_ALLOWED_DOMAINS) { setDomainError(t('domainsFull', { max: MAX_ALLOWED_DOMAINS })); return; }
    setDomains([...domains, domain]);
    setDraft('');
    setDomainError(null);
  };

  const save = async () => {
    if (!patch) return;
    setSaving(true);
    const result = await saveWidgetRequest(authFetch, widget.id, patch);
    setSaving(false);
    if (!result.ok) { toast.error(tErrors(result.key)); return; }
    onSaved(result.value);
    toast.success(t('saved'));
  };

  const copy = async () => {
    if (await copyText(typeof navigator === 'undefined' ? undefined : navigator.clipboard, snippet)) toast.success(t('copied'));
    else toast.error(t('copyFailed'));
  };

  const duplicate = async () => {
    setDuplicating(true);
    const result = await duplicateWidgetRequest(authFetch, widget.id);
    setDuplicating(false);
    if (!result.ok) { toast.error(tErrors(result.key)); return; }
    toast.success(t('duplicated'));
    onDuplicated?.(result.value);
  };

  const remove = async () => {
    setDeleting(true);
    const result = await deleteWithConfirm(authFetch, widget.id, () =>
      confirm({ title: t('deleteConfirm', { name: widget.name }), body: t('deleteBody'), confirmLabel: t('delete'), destructive: true }));
    setDeleting(false);
    if (result.status === 'failed') toast.error(tErrors(result.key));
    if (result.status !== 'deleted') return;
    toast.success(t('deleted'));
    onDeleted();
  };

  return (
    <div className="space-y-10" data-testid="webchat-general-tab">
      <SettingsGroup title={t('tab.general')}>
        <SettingsBlock className="space-y-2">
          <label htmlFor="webchat-widget-name" className="text-sm font-medium text-foreground">{t('name')}</label>
          <Input id="webchat-widget-name" value={name} maxLength={WIDGET_NAME_MAX} disabled={!canEdit}
            onChange={(event) => setName(event.target.value)} />
        </SettingsBlock>
        <div className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-14 items-center gap-3 px-4 py-3')}>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">{t('enabledLabel')}</p>
            <p className="text-xs text-muted-foreground">{t('enabledHint')}</p>
          </div>
          <Switch checked={enabled} disabled={!canEdit} aria-label={t('enabledLabel')} onCheckedChange={(on) => setEnabled(on)} />
        </div>
      </SettingsGroup>

      <SettingsGroup title={t('domainsTitle')} footer={t('domainsHint')}>
        <SettingsBlock className="space-y-3">
          {domains.length === 0 && (
            <p role="status" className="text-sm text-amber-700 dark:text-amber-300" data-testid="webchat-no-domains">{t('noDomains')}</p>
          )}
          {domains.length > 0 && (
            <ul className="flex flex-wrap gap-2" data-testid="webchat-domains">
              {domains.map((domain) => (
                <li key={domain} className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pr-1 pl-2.5 text-sm">
                  <span>{domain}</span>
                  {canEdit && (
                    <button type="button" className="rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                      aria-label={t('removeDomain', { domain })} onClick={() => setDomains(domains.filter((d) => d !== domain))}>
                      <X className="size-3.5" aria-hidden />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canEdit && (
            <div className="flex gap-2">
              <Input value={draft} placeholder={t('domainPlaceholder')} aria-label={t('domainsTitle')}
                onChange={(event) => { setDraft(event.target.value); setDomainError(null); }}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addDomain(); } }} />
              <Button type="button" variant="outline" onClick={addDomain} disabled={!draft.trim()}>{t('addDomain')}</Button>
            </div>
          )}
          {domainError && <p role="alert" className="text-xs text-destructive">{domainError}</p>}
        </SettingsBlock>
      </SettingsGroup>

      {canEdit && (
        <div className="flex justify-end">
          <Button type="button" onClick={() => void save()} disabled={!patch || !trimmed || saving}>
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {t('save')}
          </Button>
        </div>
      )}

      <VisitorUploadsSetting widget={widget} canEdit={canEdit} onSaved={onSaved} />
      {widget.ai_available && <AiRepliesSetting widget={widget} canEdit={canEdit} onSaved={onSaved} />}

      <SettingsGroup title={t('snippetTitle')} footer={t('snippetHint')}
        action={<Button type="button" size="sm" variant="ghost" onClick={() => void copy()}><Copy className="size-4" aria-hidden />{t('copy')}</Button>}>
        {/* v1.5-j: the install tabs show only while WEBCHAT_AI_ENABLED is on (ai_available); off keeps the plain snippet. */}
        {widget.ai_available === true ? <InstallInstructions snippet={snippet} /> : (
          <SettingsBlock>
            <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap break-all text-foreground"
              data-testid="webchat-snippet"><code>{snippet}</code></pre>
          </SettingsBlock>
        )}
      </SettingsGroup>

      {/* v1.2-w4: the live preview and the install check (the tab is admin-only already). */}
      <WidgetPreview publicKey={widget.public_key} enabled={widget.enabled} available={available} />
      <InstallCheck widgetId={widget.id} domains={widget.allowed_domains} />

      {canEdit && (
        <div className="flex flex-wrap justify-start gap-3">
          <Button type="button" variant="outline" onClick={() => void duplicate()} disabled={duplicating || deleting || !available}
            data-testid="webchat-duplicate">
            {duplicating ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <CopyPlus className="size-4" aria-hidden />}
            {t('duplicate')}
          </Button>
          <Button type="button" variant="destructive" onClick={() => void remove()} disabled={deleting || duplicating}>
            {deleting ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Trash2 className="size-4" aria-hidden />}
            {t('delete')}
          </Button>
        </div>
      )}
    </div>
  );
}
