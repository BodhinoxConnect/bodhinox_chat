'use client';

// Website chat (v1.5-j): how to install the widget, as tabs: the code itself, WordPress (the Bodhinox Connect plugin's
// chat widget setting) and Shopify (the theme's layout file). Instructions only: the code holds nothing but the
// widget's public key, so nothing here is secret or behind the AI switch.
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsBlock } from '../settings-row';

type InstallTab = 'code' | 'wordpress' | 'shopify';

export function InstallInstructions({ snippet }: { snippet: string }) {
  const t = useTranslations('Webchat.settings.install');
  const [tab, setTab] = useState<InstallTab>('code');
  const steps = (keys: string[]) => (
    <ol className="list-decimal space-y-1.5 pl-5 text-sm text-foreground">{keys.map((key) => <li key={key}>{t(key)}</li>)}</ol>
  );
  return (
    <SettingsBlock className="space-y-3">
      <SegmentedControl<InstallTab> value={tab} onValueChange={setTab} aria-label={t('label')} size="sm"
        options={[{ value: 'code', label: t('code') }, { value: 'wordpress', label: t('wordpress') }, { value: 'shopify', label: t('shopify') }]} />
      {tab === 'code' && (
        <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap break-all text-foreground"
          data-testid="webchat-snippet"><code>{snippet}</code></pre>
      )}
      {tab === 'wordpress' && (
        <div className="space-y-2" data-testid="webchat-install-wordpress">
          {steps(['wpSteps1', 'wpSteps2', 'wpSteps3', 'wpSteps4', 'wpSteps5'])}
          <p className="text-xs text-muted-foreground">{t('wpNoWoo')}</p>
        </div>
      )}
      {tab === 'shopify' && (
        <div className="space-y-2" data-testid="webchat-install-shopify">
          {steps(['shopifySteps1', 'shopifySteps2', 'shopifySteps3', 'shopifySteps4'])}
          <p className="text-xs text-muted-foreground">{t('shopifyCheckout')}</p>
        </div>
      )}
      {tab !== 'code' && <p className="text-xs text-muted-foreground">{t('domainsNote')}</p>}
    </SettingsBlock>
  );
}
