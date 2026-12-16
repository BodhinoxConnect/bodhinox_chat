'use client';

// Console: the "Danger zone" at the bottom of a workspace, for roles with 'delete_workspace' (super
// admins). Shows what deleting removes (GET /api/platform/tenants/:id/deletion), refuses the demo
// workspace, a deletion-locked workspace, the admin's own current workspace and a live provider subscription, and otherwise
// opens a dialog: reason, the exact workspace name and a current authenticator or recovery code.
// DELETE /api/platform/tenants/:id orders the deletion (it cannot be undone); on success the
// console returns to Subscribers. Once ordered, the card says so and offers nothing.

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangle } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { PlatformDeletionPreview, PlatformTenantDetail } from '@/types/platform';
import { InlineError } from '@/components/ui/inline-error';
import { platformApi, useErrorText } from '../../../_components/platform-api';
import { ConsoleSection } from '../../../_components/console-ui';

type Preview = PlatformDeletionPreview & { own_workspace: boolean };

const ERRORS = ['invalid', 'name_mismatch', 'reason_required', 'mfa_required', 'mfa_invalid', 'unknown_account', 'demo_workspace',
  'own_workspace', 'live_subscription', 'locked_workspace', 'rate_limited'] as const;
const COUNTS = ['members', 'contacts', 'conversations', 'messages', 'whatsapp_numbers', 'instagram_accounts'] as const;

export function DeleteWorkspaceCard({ tenant }: { tenant: PlatformTenantDetail }) {
  const t = useTranslations('Platform.tenant.delete');
  const format = useFormatter();
  const router = useRouter();
  const errorText = useErrorText();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ordered = tenant.deletion_order;

  useEffect(() => {
    if (ordered) return;
    platformApi<{ preview: Preview }>(`/api/platform/tenants/${tenant.account_id}/deletion`)
      .then((r) => { setPreview(r.preview); setFailed(false); }, () => setFailed(true));
  }, [tenant.account_id, ordered, attempt]);

  function start() {
    setReason('');
    setName('');
    setCode('');
    setError(null);
    setOpen(true);
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await platformApi(`/api/platform/tenants/${tenant.account_id}`, {
        method: 'DELETE', body: { confirmName: name, reason: reason.trim(), mfaCode: code.trim() },
      });
      router.push('/platform/tenants?deleted=1');
    } catch (e) {
      setError(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
      setCode('');
      setBusy(false);
    }
  }

  const refusal = preview?.is_demo ? 'demo' : preview?.deletion_locked ? 'locked' : preview?.own_workspace ? 'own' : preview?.live_subscription ? 'live' : null;
  const ready = name === tenant.name && reason.trim().length >= 10 && code.trim().length >= 6;

  return (
    <ConsoleSection testId="danger-zone" title={t('title')} description={t('description')}
      className="border-red-500/30 dark:border-red-500/35">
      {ordered ? (
        <p role="status" className="text-callout rounded-control border border-red-500/25 bg-red-500/8 px-3 py-2.5">
          {t('ordered', { email: ordered.requested_by_email, when: format.dateTime(new Date(ordered.requested_at), { dateStyle: 'medium', timeStyle: 'short' }) })}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {failed && <InlineError className="px-0 py-4" message={t('previewFailed')} onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }} />}
          {refusal && <p className="text-callout text-muted-foreground">{t(`refused.${refusal}`)}</p>}
          <div>
            <Button type="button" variant="destructive" className="min-h-11 sm:min-h-9" disabled={!preview || !!refusal} onClick={start}>
              {t('button')}
            </Button>
          </div>
        </div>
      )}

      {preview && !refusal && !ordered && (
        <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
          <DialogContent className="sm:max-w-lg">
            <form onSubmit={submit} className="flex flex-col gap-5">
              <DialogHeader>
                <DialogTitle>{t('dialogTitle', { name: tenant.name })}</DialogTitle>
                <DialogDescription>{t('dialogIntro')}</DialogDescription>
              </DialogHeader>

              <div role="alert" className="text-callout flex gap-2.5 rounded-control border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-red-900 dark:text-red-200">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                <p>{t('permanent')}</p>
              </div>

              <section aria-labelledby="delete-counts" className="flex flex-col gap-2">
                <h3 id="delete-counts" className="text-footnote text-muted-foreground font-semibold tracking-wide uppercase">{t('willDelete')}</h3>
                <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="delete-counts">
                  {COUNTS.map((key) => (
                    <div key={key} className="bg-card-2 rounded-control px-3 py-2">
                      <dt className="text-footnote text-muted-foreground truncate">{t(`counts.${key}`)}</dt>
                      <dd className="text-foreground text-base font-semibold tabular-nums">{format.number(preview[key])}</dd>
                    </div>
                  ))}
                </dl>
                <ul className="text-footnote text-muted-foreground flex list-disc flex-col gap-1 pl-5">
                  <li>{t('kept')}</li>
                  <li>{t('channels')}</li>
                  <li>{t('membersNote', { count: preview.sole_members })}</li>
                </ul>
              </section>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="delete-reason">{t('reason')}</Label>
                <Textarea id="delete-reason" required minLength={10} maxLength={1000} value={reason} aria-describedby="delete-reason-hint"
                  onChange={(e) => setReason(e.target.value)} />
                {reason.trim().length < 10 && (
                  <p id="delete-reason-hint" className="text-footnote text-muted-foreground">{t('reasonMore', { count: 10 - reason.trim().length })}</p>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="delete-name">{t('confirmName', { name: tenant.name })}</Label>
                <Input id="delete-name" autoComplete="off" spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="delete-code">{t('code')}</Label>
                <Input id="delete-code" autoComplete="one-time-code" inputMode="text" maxLength={100} value={code}
                  onChange={(e) => setCode(e.target.value)} className="sm:max-w-56" />
              </div>
              {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
              <DialogFooter>
                <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>{t('cancel')}</Button>
                <Button type="submit" variant="destructive" disabled={busy || !ready}>{busy ? t('deleting') : t('confirm')}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </ConsoleSection>
  );
}
