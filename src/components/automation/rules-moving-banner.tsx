'use client';

/**
 * V1 P3 row 10b: the Rules tab's notice while AUTOMATION_RULES_INTO_FLOWS_ENABLED
 * is on. "Rules are moving into Flows", what each rule trigger and step becomes
 * in a flow (the parity table), and a New flow link. Viewers see the notice and
 * the table but no action. Nothing changes for any rule.
 */

import { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowRight, Workflow } from 'lucide-react';

import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { triggerTitleKey } from '@/components/flows/triggers/trigger-form';
import { RULE_STEP_TO_FLOW, RULE_TRIGGER_TO_FLOW } from '@/lib/automations/copy-to-flow';
import type { FlowTriggerType } from '@/lib/flows/types';
import { cn } from '@/lib/utils';

export function RulesMovingBanner({ canAct, newFlowHref = '/automation', className }: {
  /** Agent or above: the New flow link shows. */
  canAct: boolean;
  newFlowHref?: string;
  className?: string;
}) {
  const t = useTranslations('Automations.rulesMoving');
  const [helpOpen, setHelpOpen] = useState(false);
  return (
    <div role="note" data-testid="rules-moving-banner" data-support-area="automation.rules-moving"
      className={cn('border-border bg-card flex flex-wrap items-center gap-3 border-b px-4 py-3 text-sm', className)}>
      <Workflow className="text-primary h-5 w-5 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1 max-sm:basis-[calc(100%-2.5rem)]">
        <p className="font-medium">{t('title')}</p>
        <p className="text-muted-foreground">{t('body')}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button variant="outline" size="sm" onClick={() => setHelpOpen(true)} data-testid="rules-moving-help">{t('help')}</Button>
        {canAct && (
          <Link href={newFlowHref} className={buttonVariants({ size: 'sm' })} data-testid="rules-moving-new-flow">{t('newFlow')}</Link>
        )}
      </div>
      <ParityDialog open={helpOpen} onOpenChange={setHelpOpen} />
    </div>
  );
}

/** What each rule trigger and step becomes in a flow, from the copy's own mapping table. */
function ParityDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('Automations.rulesMoving');
  const tRuleTriggers = useTranslations('Automations.builder.triggers');
  const tRuleSteps = useTranslations('Automations.builder.steps');
  const tFlowNodes = useTranslations('Flows.builder.nodes');
  const tActions = useTranslations('Flows.nodes.actions.types');
  const tFlowBuilder = useTranslations('Flows.builder');
  const triggerLabel = (type: string) => {
    const key = triggerTitleKey(type as FlowTriggerType);
    return key && tFlowBuilder.has(key) ? tFlowBuilder(key) : type;
  };
  const stepLabel = (type: string) => {
    if (type.startsWith('actions:')) {
      const action = type.slice('actions:'.length);
      return tActions.has(action) ? tActions(action) : type;
    }
    return tFlowNodes.has(`${type}.label`) ? tFlowNodes(`${type}.label`) : type;
  };
  const row = (from: string, to: string) => (
    <li key={from} className="flex items-center gap-1.5">
      <span>{from}</span>
      <ArrowRight className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-label={t('becomes')} />
      <span>{to}</span>
    </li>
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('helpTitle')}</DialogTitle>
          <DialogDescription>{t('helpIntro')}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[55vh] space-y-4 overflow-y-auto text-sm" data-testid="rules-moving-parity">
          <section>
            <h3 className="mb-1.5 font-medium">{t('triggersHeading')}</h3>
            <ul className="space-y-1">
              {Object.entries(RULE_TRIGGER_TO_FLOW).map(([rule, flow]) => row(
                tRuleTriggers.has(`${rule}.label`) ? tRuleTriggers(`${rule}.label`) : rule,
                triggerLabel(flow),
              ))}
            </ul>
          </section>
          <section>
            <h3 className="mb-1.5 font-medium">{t('stepsHeading')}</h3>
            <ul className="space-y-1">
              {Object.entries(RULE_STEP_TO_FLOW).map(([rule, flow]) => row(tRuleSteps.has(rule) ? tRuleSteps(rule) : rule, stepLabel(flow)))}
            </ul>
          </section>
          <p className="text-muted-foreground">{t('helpFootnote')}</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
