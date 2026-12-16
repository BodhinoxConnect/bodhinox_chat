'use client';

// v2.0-c ask a customer for permission to call them. Says how the request goes out (a message in the open chat window,
// or the number's approved template) and our limits. Sent once: an unclear result is reported and never sent again.
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import { reasonKey } from './permission-text';
import type { CallPermissionState } from './use-call-permission';

export const MESSAGE_MAX = 1024;

export type AskResult = 'sent' | 'uncertain' | { code: string | null };

/** One request; every outcome as a value. */
export async function askPermission(fetcher: typeof authFetch, conversationId: string, body: string): Promise<AskResult> {
  let response: Response;
  try {
    response = await fetcher('/api/calls/permissions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_id: conversationId, ...(body.trim() ? { body: body.trim() } : {}) }),
    });
  } catch {
    return 'uncertain';
  }
  if (response.status === 201) return 'sent';
  if (response.status === 202 || response.status >= 500) return 'uncertain';
  const data = await response.json().catch(() => null) as { code?: string } | null;
  return { code: data?.code ?? null };
}

export function PermissionDialog({ conversationId, state, open, onOpenChange, onDone }: {
  conversationId: string; state: CallPermissionState; open: boolean; onOpenChange: (open: boolean) => void; onDone: () => Promise<void>;
}) {
  const t = useTranslations('Calls.permission');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Exclude<AskResult, 'sent'> | null>(null);

  const change = (next: boolean) => {
    if (!next) { setResult(null); setMessage(''); }
    onOpenChange(next);
  };
  const submit = async () => {
    setBusy(true);
    const outcome = await askPermission(authFetch, conversationId, state.via === 'freeform' ? message : '');
    await onDone();
    setBusy(false);
    if (outcome === 'sent') {
      toast.success(t('sent'));
      change(false);
    } else setResult(outcome);
  };

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent data-testid="call-permission-dialog">
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogBody')}</DialogDescription>
        </DialogHeader>
        <PermissionForm state={state} message={message} onMessage={setMessage} busy={busy} result={result} onSubmit={() => void submit()} />
      </DialogContent>
    </Dialog>
  );
}

/** The dialog's body (no fetching). */
export function PermissionForm({ state, message, onMessage, busy, result, onSubmit }: {
  state: CallPermissionState; message: string; onMessage: (message: string) => void; busy: boolean;
  result: Exclude<AskResult, 'sent'> | null; onSubmit: () => void;
}) {
  const t = useTranslations('Calls.permission');
  const problem = result === 'uncertain' ? t('reasons.uncertain') : result ? t(reasonKey(result.code))
    : state.request_block ? t(reasonKey(state.request_block)) : null;
  return (
    <div className="space-y-3">
      {state.via === 'freeform' && (
        <label className="block space-y-1 text-sm">
          <span>{t('message')}</span>
          <Textarea
            value={message} maxLength={MESSAGE_MAX} rows={3} placeholder={t('defaultBody')} disabled={busy || result !== null}
            onChange={(e) => onMessage(e.target.value)}
          />
        </label>
      )}
      {state.via && <p className="text-muted-foreground text-xs" data-permission-via={state.via}>{t(state.via === 'freeform' ? 'viaFreeform' : 'viaTemplate')}</p>}
      <p className="text-muted-foreground text-xs">{t('limits')}</p>
      {problem && <p role="alert" data-testid="call-permission-problem" className="text-sm text-amber-700 dark:text-amber-400">{problem}</p>}
      <div className="flex justify-end">
        <Button type="button" data-testid="call-permission-send" disabled={busy || !state.can_request || result !== null} onClick={onSubmit}>
          {t(busy ? 'sending' : 'send')}
        </Button>
      </div>
    </div>
  );
}
