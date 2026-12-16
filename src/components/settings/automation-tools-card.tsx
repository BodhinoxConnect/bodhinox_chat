'use client';

// AutomationToolsCard: Settings > Integrations > Automation tools (v1.2-f). How to connect Zapier, Make, n8n and
// similar tools with an API key. A tool's button opens the public page the owner set in AUTOMATION_TOOL_LINKS; without
// one the tile says so. The page learns all of it from /api/account/automation-tools, which is 404 while
// AUTOMATION_TOOLS_ENABLED is off; then nothing is shown.

import { useEffect, useState, type ComponentType } from 'react';
import { toast } from 'sonner';
import { Copy, ExternalLink, KeyRound, Link2, Share2, Workflow, Zap } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button, buttonVariants } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import type { AutomationToolId, AutomationToolsData } from '@/lib/integrations/automation-tools/config';
import { cn } from '@/lib/utils';
import { SettingsPanelHead } from './settings-panel-head';

/** The tools that get a ready-made app; the others connect with a webhook step and the API. */
const APP_ICONS: Partial<Record<AutomationToolId, ComponentType<{ className?: string }>>> = { zapier: Zap, make: Workflow, n8n: Share2 };

/** The page's data, or null while the switch is off (404) and on any error. */
export const loadAutomationTools = (): Promise<AutomationToolsData | null> =>
  authFetch('/api/account/automation-tools', { cache: 'no-store' })
    .then(async (r) => (r.ok ? ((await r.json()) as AutomationToolsData) : null))
    .catch(() => null);

/** The same for Settings: null until it arrives, so the tile and the card stay hidden. */
export function useAutomationTools(): AutomationToolsData | null {
  const [data, setData] = useState<AutomationToolsData | null>(null);
  useEffect(() => {
    let live = true;
    void loadAutomationTools().then((next) => { if (live) setData(next); });
    return () => { live = false; };
  }, []);
  return data;
}

export function AutomationToolsCard({ data, onOpenApiKeys }: { data: AutomationToolsData; onOpenApiKeys: () => void }) {
  const t = useTranslations('AutomationTools');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(data.apiBaseUrl);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  };
  return (
    <section>
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <div className="space-y-4 rounded-group border border-separator bg-grouped-surface p-4">
        <ol className="list-decimal space-y-3 pl-5 text-sm text-foreground">
          <li>
            {t('stepKey')}
            <div className="mt-2 flex flex-wrap gap-1.5" aria-label={t('scopesLabel')} role="group">
              {data.scopes.map((scope) => <code key={scope} className="rounded bg-muted px-1.5 py-0.5 text-xs">{scope}</code>)}
            </div>
          </li>
          <li>{t('stepOpen')}</li>
          <li>{t('stepPaste')}</li>
        </ol>
        <div className="flex min-w-0 items-center gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-xs text-muted-foreground">{t('apiAddress')}</div>
            <code className="block truncate text-sm">{data.apiBaseUrl}</code>
          </div>
          <Button type="button" variant="outline" size="icon" className="size-11 sm:size-8" onClick={() => void copy()} aria-label={t('copy')}>
            <Copy className="size-3.5" />
          </Button>
        </div>
        <Button type="button" size="sm" className="min-h-11 sm:min-h-8" onClick={onOpenApiKeys}>
          <KeyRound className="size-3.5" />
          {t('createKey')}
        </Button>
      </div>
      <ul className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-label={t('title')}>
        {data.tools.map(({ id, url }) => {
          const Icon = APP_ICONS[id] ?? Link2;
          const name = t(`tools.${id}.name`);
          return (
            <li key={id} data-automation-tool={id} data-automation-tool-state={url ? 'available' : 'soon'}
              className="flex min-w-0 flex-col gap-3 rounded-group border border-separator bg-grouped-surface p-4">
              <div className="flex min-w-0 items-start gap-3">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-muted text-primary" aria-hidden>
                  <Icon className="size-5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-foreground">{name}</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">{t(`tools.${id}.text`)}</div>
                </div>
              </div>
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer"
                  className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'mt-auto min-h-11 self-start sm:min-h-8')}>
                  <ExternalLink className="size-3.5" aria-hidden />
                  {t('open', { tool: name })}
                </a>
              ) : (
                <div className="mt-auto text-xs text-muted-foreground">{t(APP_ICONS[id] ? 'comingSoon' : 'worksWithWebhooks')}</div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
