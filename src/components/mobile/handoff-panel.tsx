'use client';

// What the hand-off pages share: who and what is connected, one button, and what happened (handoff-flow.ts). The press
// spends the address's code and opens Facebook's window; its answer goes to our server, which connects the workspace the
// app asked for. Nothing is handed back through the browser: the app reads the result from the server.

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { HANDOFF_COMPLETE_PATH } from '@/lib/mobile/config';
import { HandoffEnded } from './handoff-ended';
import type { HandoffState } from './handoff-flow';

export interface HandoffShown {
  code: string; workspace: string;
  /** Already masked: this reaches the browser. */
  requestedBy: string;
  csrf: string | null;
}

export const postHandoff = (body: Record<string, string>, held: string | null) => fetch(HANDOFF_COMPLETE_PATH, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(held ? { 'x-csrf-token': held } : {}) },
  body: JSON.stringify(body),
});

export function HandoffPanel({ state, title, body, requestedBy, action, problem, disabled = false, onPress, children }: {
  state: HandoffState; title: string; body: string; requestedBy: string;
  /** The button's text. */
  action: string;
  problem: string | null;
  disabled?: boolean;
  onPress: () => void;
  /** Above the button. */
  children?: ReactNode;
}) {
  const t = useTranslations('MobileHandoff');
  if (state.step === 'ended') return <HandoffEnded />;
  if (state.step === 'done') return <p role="status" className="text-lg font-semibold">{t('done')}</p>;
  return (
    <>
      <h1 className="text-xl font-semibold">{title}</h1>
      <p>{body}</p>
      <p className="font-medium break-words">{t('requestedBy', { email: requestedBy })}</p>
      <p className="text-muted-foreground text-sm">{t('safety')}</p>
      {children}
      {/* Stays usable while Facebook's window is open: a blocked window is opened again by the next press. */}
      <Button size="lg" className="w-full" onClick={onPress} disabled={disabled || state.step === 'opening' || state.step === 'connecting'}>
        {state.step === 'connecting' ? t('connecting') : action}
      </Button>
      <p role="status" className="text-sm">{state.step === 'waiting' ? t('waiting') : null}</p>
      {problem ? <p role="alert" className="text-destructive text-sm">{problem}</p> : null}
    </>
  );
}
