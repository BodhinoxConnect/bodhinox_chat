'use client';

/**
 * V1 P3 row 10b: "Copy to a flow" for one rule. Makes a DRAFT flow from the rule
 * (the server maps trigger, steps, conditions and waits), then lists what was
 * copied, what needs attention and whether the draft passes the publish checks,
 * with a link to open it. The rule keeps running: "Turn off the rule" works only
 * once the flow is live, and is never done for the user.
 */

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { AlertTriangle, ArrowRight, Check, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { triggerTitleKey } from '@/components/flows/triggers/trigger-form';
import { channelPath } from '@/lib/channels/routes';
import type { FlowTriggerType } from '@/lib/flows/types';
import type { Channel } from '@/types';
import { copyRuleToFlow, turnOffRuleAfterCopy, type CopyToFlowResult } from './automation-actions';

export interface CopyToFlowRule {
  id: string;
  name: string;
  isActive: boolean;
}

/** The issue codes about the rule's trigger; every other one is about a step. */
const TRIGGER_ISSUES: ReadonlySet<string> = new Set(['triggerUnavailable', 'scheduleNeedsAudience']);

const newRequestId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (Number(c) ^ (Math.random() * 16) >> (Number(c) / 4)).toString(16));

export function CopyToFlowDialog({ rule, canTurnOff, onClose, onRuleTurnedOff }: {
  rule: CopyToFlowRule | null;
  /** Whether the caller may switch the rule (the same role as the rule's live switch). */
  canTurnOff: boolean;
  onClose: () => void;
  onRuleTurnedOff?: (ruleId: string) => void;
}) {
  return (
    <Dialog open={!!rule} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-lg" data-support-area="automation.copy-to-flow">
        {rule && <CopyToFlowBody key={rule.id} rule={rule} canTurnOff={canTurnOff} onClose={onClose} onRuleTurnedOff={onRuleTurnedOff} />}
      </DialogContent>
    </Dialog>
  );
}

function CopyToFlowBody({ rule, canTurnOff, onClose, onRuleTurnedOff }: {
  rule: CopyToFlowRule;
  canTurnOff: boolean;
  onClose: () => void;
  onRuleTurnedOff?: (ruleId: string) => void;
}) {
  const t = useTranslations('Automations.copyToFlow');
  // One request id per click of Copy: a retry after a failure sends the same id, so it
  // finds the draft the first attempt may have made instead of making a second one.
  const requestId = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [result, setResult] = useState<CopyToFlowResult | null>(null);
  const [ruleOn, setRuleOn] = useState(rule.isActive);
  const [turningOff, setTurningOff] = useState(false);

  async function copy() {
    requestId.current ??= newRequestId();
    setBusy(true);
    setFailed(null);
    try {
      const outcome = await copyRuleToFlow(rule.id, requestId.current);
      if (outcome.ok) setResult(outcome.result);
      else setFailed(outcome.error || t('error'));
    } catch {
      setFailed(t('error'));
    } finally {
      setBusy(false);
    }
  }

  async function turnOff(flowId: string) {
    setTurningOff(true);
    try {
      const outcome = await turnOffRuleAfterCopy(rule.id, flowId);
      if (outcome === 'off') {
        setRuleOn(false);
        onRuleTurnedOff?.(rule.id);
        toast.success(t('turnedOff', { name: rule.name }));
      } else if (outcome === 'flowNotLive') {
        toast.warning(t('flowNotLive'));
      } else {
        toast.error(outcome.error || t('turnOffError'));
      }
    } catch {
      toast.error(t('turnOffError'));
    } finally {
      setTurningOff(false);
    }
  }

  if (!result) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t('title', { name: rule.name })}</DialogTitle>
          <DialogDescription>{t('intro')}</DialogDescription>
        </DialogHeader>
        {failed && <p role="alert" className="text-destructive text-sm">{failed}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button onClick={() => void copy()} disabled={busy} data-testid="copy-to-flow-confirm">
            {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {busy ? t('copying') : failed ? t('retry') : t('copy')}
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('doneTitle')}</DialogTitle>
        <DialogDescription>{t('doneIntro', { name: result.flow.name })}</DialogDescription>
      </DialogHeader>
      <CopyToFlowReport result={result} ruleOn={ruleOn} canTurnOff={canTurnOff}
        turningOff={turningOff} onTurnOff={() => void turnOff(result.flow.id)} onClose={onClose} />
    </>
  );
}

/** The report after a copy: what mapped, what needs attention, the publish verdict and the next steps. */
export function CopyToFlowReport({ result, ruleOn, canTurnOff, turningOff, onTurnOff, onClose }: {
  result: CopyToFlowResult;
  ruleOn: boolean;
  canTurnOff: boolean;
  turningOff: boolean;
  onTurnOff: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('Automations.copyToFlow');
  const tRuleTriggers = useTranslations('Automations.builder.triggers');
  const tRuleSteps = useTranslations('Automations.builder.steps');
  const tFlowBuilder = useTranslations('Flows.builder');
  const tActions = useTranslations('Flows.nodes.actions.types');
  const channel: Channel = result.flow.channel_scope === 'instagram' ? 'instagram' : 'whatsapp';

  const ruleLabel = (kind: 'trigger' | 'step', type: string) =>
    kind === 'trigger'
      ? (tRuleTriggers.has(`${type}.label`) ? tRuleTriggers(`${type}.label`) : type)
      : (tRuleSteps.has(type) ? tRuleSteps(type) : type);
  const flowLabel = (kind: 'trigger' | 'step', type: string) => {
    if (kind === 'trigger') {
      const key = triggerTitleKey(type as FlowTriggerType, channel);
      return key && tFlowBuilder.has(key) ? tFlowBuilder(key) : type;
    }
    if (type.startsWith('actions:')) {
      const action = type.slice('actions:'.length);
      return tActions.has(action) ? tActions(action) : type;
    }
    return tFlowBuilder.has(`nodes.${type}.label`) ? tFlowBuilder(`nodes.${type}.label`) : type;
  };
  const issueText = (issue: CopyToFlowResult['issues'][number]) => {
    const subject = ruleLabel(TRIGGER_ISSUES.has(issue.code) ? 'trigger' : 'step', issue.subject);
    return t(`issues.${issue.code}`, { subject, detail: issue.detail ?? '' });
  };
  const blocking = result.publish_issues.filter((issue) => issue.severity === 'error').length;
  const draftPath = channelPath(channel, 'flows', result.flow.id);

  return (
    <>
      <div className="max-h-[50vh] space-y-4 overflow-y-auto text-sm" data-testid="copy-to-flow-report">
        <section aria-labelledby="copy-mapped">
          <h3 id="copy-mapped" className="mb-1.5 font-medium">{t('mappedHeading')}</h3>
          {result.mapped.length === 0 ? <p className="text-muted-foreground">{t('nothingMapped')}</p> : (
            <ul className="space-y-1" data-testid="copy-to-flow-mapped">
              {result.mapped.map((m, index) => (
                <li key={`${m.kind}-${m.from}-${index}`} className="flex items-center gap-1.5">
                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden />
                  <span>{ruleLabel(m.kind, m.from)}</span>
                  <ArrowRight className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-label={t('becomes')} />
                  <span>{flowLabel(m.kind, m.to)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-labelledby="copy-attention">
          <h3 id="copy-attention" className="mb-1.5 font-medium">{t('attentionHeading')}</h3>
          {result.issues.length === 0 ? <p className="text-muted-foreground">{t('noAttention')}</p> : (
            <ul className="space-y-1" data-testid="copy-to-flow-issues">
              {result.issues.map((issue, index) => (
                <li key={`${issue.code}-${index}`} className="flex gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden />
                  <span>{issueText(issue)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <p className={blocking > 0 ? 'text-destructive' : 'text-muted-foreground'} data-testid="copy-to-flow-publish">
          {blocking > 0 ? t('publishBlocked', { count: blocking }) : t('publishReady')}
        </p>
        <p className="bg-muted rounded-lg px-3 py-2">{ruleOn ? t('ruleKeepsRunning') : t('ruleIsOff')}</p>
      </div>
      <DialogFooter>
        {canTurnOff && ruleOn && (
          <Button variant="outline" onClick={onTurnOff} disabled={turningOff} title={t('turnOffHint')} data-testid="copy-to-flow-turn-off">
            {turningOff && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {t('turnOff')}
          </Button>
        )}
        <Button variant="outline" onClick={onClose}>{t('close')}</Button>
        <Link href={draftPath} className={buttonVariants()} data-testid="copy-to-flow-open">{t('openDraft')}</Link>
      </DialogFooter>
    </>
  );
}
