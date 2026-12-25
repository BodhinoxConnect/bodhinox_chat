'use client';

/**
 * Settings › Integrations and Payment providers: a short list of apps, each row with its state, and each app
 * on a page of its own (`&app=`). The address is the only state, so links, Back and Forward work as anywhere.
 */
import { useEffect, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { LucideIcon } from 'lucide-react';

import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import type { HealthState } from '@/lib/platform/health';

export interface SettingsApp<Id extends string = string> {
  id: Id;
  name: string;
  text?: string;
  icon: LucideIcon;
  /** undefined: not known (yet), so no state is shown. null: not connected. */
  state?: HealthState | null;
  /** The account or store it is connected to. */
  account?: string | null;
}

/** Sign-in answers in the address (`&zoom=connected`): each belongs to one app's page. */
const RETURN_PARAMS = { shopify: 'shopify', zoom: 'zoom', google_sheets: 'sheets', crm: 'crm' } as const;
export const APP_PARAMS = ['app', ...Object.keys(RETURN_PARAMS), 'crm_result'];

/** The app an address opens (pure): `&app=`, else the app whose sign-in just came back. */
export function appFromParams(params: { get(name: string): string | null }): string | null {
  const named = params.get('app');
  if (named) return named;
  for (const [param, app] of Object.entries(RETURN_PARAMS)) if (params.get(param)) return app;
  return null;
}

/** The app the address opens. An old `#integration-<app>` link is turned into its page. */
export function useOpenApp(): string | null {
  const params = useSearchParams();
  useEffect(() => {
    const old = window.location.hash.match(/^#integration-(.+)$/)?.[1];
    if (!old) return;
    const next = new URLSearchParams(window.location.search);
    if (next.get('app')) return;
    next.set('app', old);
    window.history.replaceState(null, '', `/settings?${next.toString()}`);
  }, []);
  return appFromParams(params);
}

export function AppList<Id extends string>({ header, footer, apps, onOpen }: {
  header?: ReactNode;
  footer?: ReactNode;
  apps: SettingsApp<Id>[];
  onOpen: (id: Id) => void;
}) {
  const t = useTranslations('SettingsRedesign.integrations');
  if (!apps.length) return null;
  return (
    <GroupedList header={header} footer={footer}>
      {apps.map(({ id, name, text, icon: Icon, state, account }) => {
        const status = state === undefined ? null : (
          <span className={state === 'attention' ? 'font-medium text-amber-700 dark:text-amber-300' : undefined}>
            {state === 'ok' ? t('connected') : state === 'attention' ? t('attention') : t('notConnected')}
          </span>
        );
        return (
        <GroupedListRow
          key={id}
          title={name}
          // On a phone the state goes under the text, so a name is never cut.
          subtitle={<>{account || text}{status && <span className="block sm:hidden">{status}</span>}</>}
          leading={<Icon aria-hidden className="size-5 text-muted-foreground" />}
          trailing={status && <span className="max-sm:hidden">{status}</span>}
          chevron
          onClick={() => onOpen(id)}
        />
        );
      })}
    </GroupedList>
  );
}
