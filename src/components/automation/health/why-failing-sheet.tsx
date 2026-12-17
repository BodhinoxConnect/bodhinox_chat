'use client';

/** "Why is this failing?" (v1.5-k): the health findings of one flow or rule, beside its editor. */
import { useState } from 'react';
import { HeartPulse } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import type { ItemFilter } from '@/lib/automations/doctor/types';
import { HealthPanel } from './health-panel';

export function WhyFailingSheet({ item, open, onOpenChange }: { item: ItemFilter; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('AutomationHealth');
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="lg">
        <SheetHeader>
          <SheetTitle>{t('whyFailing')}</SheetTitle>
          <SheetDescription>{t('sheetNote')}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          <HealthPanel item={item} />
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** The rule editor's button; nothing while the automation health switch is off. */
export function WhyFailingButton({ ruleId }: { ruleId: string }) {
  const t = useTranslations('AutomationHealth');
  const { data } = useWorkspaceChannels();
  const [open, setOpen] = useState(false);
  if (!data?.automationHealth) return null;
  return (
    <>
      <Button variant="outline" size="sm" className="shrink-0" data-testid="rule-editor-why-failing" onClick={() => setOpen(true)}>
        <HeartPulse className="h-4 w-4" aria-hidden />
        <span className="hidden md:inline">{t('whyFailing')}</span>
        <span className="sr-only md:hidden">{t('whyFailing')}</span>
      </Button>
      <WhyFailingSheet item={{ kind: 'automation', id: ruleId }} open={open} onOpenChange={setOpen} />
    </>
  );
}
