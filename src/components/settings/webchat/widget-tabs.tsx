'use client';

/**
 * One website chat widget's settings, as tabs (one file and one registry line each); the tab bar shows only while more than one tab is registered.
 */
import { useState, type ComponentType } from 'react';
import { useTranslations } from 'next-intl';

import type { WebWidgetDetail } from '@/lib/webchat/widgets';
import { SectionTabsBar } from '../section-tabs-bar';
import { GeneralTab } from './general-tab';
import { AppearanceTab } from './appearance-tab';
import { FormTab } from './form-tab';
import { RulesTab } from './rules-tab';

export interface WidgetTabProps {
  widget: WebWidgetDetail;
  canEdit: boolean;
  onSaved(widget: WebWidgetDetail): void;
  onDeleted(): void;
  /** v1.2-w7: the copy made by "Duplicate widget". */
  onDuplicated?(widget: WebWidgetDetail): void;
  embedOrigin: string;
  /** The plan includes website chat (the preview needs it); defaults to true. */
  available?: boolean;
  /** The plan may hide the "Powered by" line (web_chat_unbranded); defaults to false. */
  canUnbrand?: boolean;
}

export type WidgetTabId = 'general' | 'appearance' | 'rules' | 'form';

export const WIDGET_TABS: { id: WidgetTabId; Component: ComponentType<WidgetTabProps> }[] = [
  { id: 'general', Component: GeneralTab },
  { id: 'appearance', Component: AppearanceTab },
  { id: 'rules', Component: RulesTab },
  { id: 'form', Component: FormTab },
];

export function WidgetTabs(props: WidgetTabProps) {
  const t = useTranslations('Webchat.settings');
  const [active, setActive] = useState<WidgetTabId>(WIDGET_TABS[0].id);
  const current = WIDGET_TABS.find((tab) => tab.id === active) ?? WIDGET_TABS[0];
  const { Component } = current;
  return (
    <div>
      {WIDGET_TABS.length > 1 && (
        <SectionTabsBar label={t('tabs')} tabs={WIDGET_TABS.map((tab) => ({ id: tab.id, label: t(`tab.${tab.id}`) }))}
          active={current.id} onSelect={setActive} idPrefix="webchat-widget-tab" />
      )}
      <div role="tabpanel" aria-labelledby={WIDGET_TABS.length > 1 ? `webchat-widget-tab-${current.id}` : undefined}>
        <Component {...props} />
      </div>
    </div>
  );
}
