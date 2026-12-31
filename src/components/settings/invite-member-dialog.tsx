'use client';
import { authFetch } from "@/lib/auth/client";

// ============================================================
// InviteMemberDialog
//
// Two-step modal:
//   1. Form  — role + expiry + optional label → POST creates the invite.
//              A03 (202): with an email address, the server also sends the link there.
//   2. Result — the share URL, returned ONCE. Copy-to-clipboard, plus a
//              "Send via WhatsApp" deep link that pre-fills wa.me with
//              a friendly message containing the URL.
//
// The plaintext token is server-stored only as a SHA-256 hash, so once
// the result step is dismissed the link is gone forever — the dialog
// shouts this in copy.
// ============================================================

import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Copy, Loader2, MessageCircle } from 'lucide-react';

import { Button, buttonVariants } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { SettingsSheetFooter } from './settings-row';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/hooks/use-auth';
import { Ltr } from '@/components/ui/bdi';

type InviteRole = 'admin' | 'agent' | 'viewer';

interface InviteMemberDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after a successful create so the parent re-fetches the
   *  pending-invitations list. */
  onCreated: () => void;
  /** The server can send invites by email (GET /api/account/invitations, `email_available`). */
  emailAvailable?: boolean;
}

const EXPIRY_OPTIONS = [
  { value: '1', labelKey: 'days1' },
  { value: '7', labelKey: 'days7' },
  { value: '30', labelKey: 'days30' },
];

// Server caps label at 80 chars (see src/app/api/account/invitations/route.ts).
// Mirror it on the client so we short-circuit before the round-trip
// rather than letting the user submit and bounce off a 400.
const MAX_LABEL_LEN = 80;

interface CreatedInvite {
  url: string;
  role: InviteRole;
  expiresInDays: number;
  /** Snapshotted at creation time so a later account rename can't
   *  retroactively change the wa.me message text on the result step. */
  accountName: string;
  /** What became of the email; null when no address was given. The link works either way. */
  email: { to: string; sent: boolean; code?: string } | null;
}

export function InviteMemberDialog({
  open,
  onOpenChange,
  onCreated,
  emailAvailable = false,
}: InviteMemberDialogProps) {
  const t = useTranslations('Settings.invite');
  const tRoles = useTranslations('Settings.roles');
  const { account } = useAuth();
  const [role, setRole] = useState<InviteRole>('agent');
  const [expiry, setExpiry] = useState<string>('7');
  const [label, setLabel] = useState('');
  const [email, setEmail] = useState('');
  const [emailInvalid, setEmailInvalid] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<CreatedInvite | null>(null);

  /** The window's turn: an answer that comes after it was closed belongs to an earlier one and changes nothing here. */
  const turn = useRef(0);

  function reset() {
    setRole('agent');
    setExpiry('7');
    setLabel('');
    setEmail('');
    setEmailInvalid(false);
    setResult(null);
    setSubmitting(false);
  }

  /** Done and Cancel. Without email they keep the last invite until the window is closed another way, as before. */
  function close() {
    turn.current += 1;
    setSubmitting(false);
    if (emailAvailable) reset();
    onOpenChange(false);
  }

  async function handleCreate() {
    // Mirror the server's max-length check so we don't ship an
    // obviously-too-long label across the wire just to bounce off
    // a 400. The Input also has a `maxLength={MAX_LABEL_LEN}` cap
    // but a paste can land an over-limit string into state before
    // the limit kicks in on the next keystroke — this is the safety
    // net for that path.
    const trimmedLabel = label.trim();
    if (trimmedLabel.length > MAX_LABEL_LEN) {
      toast.error(t('labelTooLong', { max: MAX_LABEL_LEN }));
      return;
    }
    const sendTo = emailAvailable ? email.trim() : '';
    const mine = turn.current;
    const late = () => turn.current !== mine;
    setSubmitting(true);
    try {
      const res = await authFetch('/api/account/invitations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role,
          expiresInDays: Number(expiry),
          label: trimmedLabel || undefined,
          ...(sendTo ? { send_to_email: sendTo } : {}),
        }),
      });

      if (!res.ok) {
        const payload = await res.json().catch(() => ({}));
        if (late()) return;
        // Nothing was made: the form stays, at the address.
        if (payload.code === 'invalid_email') {
          setEmailInvalid(true);
          emailRef.current?.focus();
          return;
        }
        toast.error(payload.error || t('createFailed'));
        return;
      }

      const data = (await res.json()) as {
        url: string;
        expiresInDays: number;
        email?: { sent: boolean; code?: string };
      };

      // Made all the same, so the list behind the window shows it.
      if (late()) return onCreated();

      setResult({
        url: data.url,
        role,
        expiresInDays: data.expiresInDays,
        // Snapshot the account name into the result so the wa.me
        // share message has team context. Falls back to a generic
        // string if `account` hasn't loaded yet (shouldn't happen
        // — the dialog requires admin+ which requires a loaded
        // profile — but stay safe).
        accountName: account?.name ?? t('fallbackAccountName'),
        email: sendTo && data.email ? { to: sendTo, ...data.email } : null,
      });
      onCreated();
    } catch (err) {
      if (late()) return;
      console.error('[InviteMemberDialog] create error:', err);
      toast.error(t('networkError'));
    } finally {
      if (!late()) setSubmitting(false);
    }
  }

  async function copyToClipboard() {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.url);
      toast.success(t('copied'));
    } catch {
      // Most likely "not in a secure context" — happens on http://
      // local IPs. Surface the link in the toast so the admin can
      // hand-copy it.
      toast.error(t('clipboardBlocked'));
    }
  }

  function whatsappShareUrl(url: string): string {
    // Include the account name so the recipient knows which team
    // they're being invited to before clicking through. This matters
    // for users in multi-team contexts where "our Bodhinox account"
    // wouldn't be enough to disambiguate.
    const accountName = result?.accountName ?? t('fallbackAccountName');
    const message = t('whatsappMessage', { accountName, expiresInDays: result?.expiresInDays ?? 0, url });
    return `https://wa.me/?text=${encodeURIComponent(message)}`;
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        // Reset state when the dialog closes — both for cancel and
        // for dismissal after a successful create. The plaintext URL
        // is intentionally NOT preserved across opens.
        if (!next) {
          turn.current += 1;
          reset();
        }
        onOpenChange(next);
      }}
    >
      <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
        {result ? (
          <>
            <SheetHeader className="p-0 pr-8">
              <SheetTitle className="flex items-center gap-2 text-popover-foreground">
                {t('inviteCreated')}
              </SheetTitle>
              <SheetDescription className="text-muted-foreground">
                {t.rich('inviteCreatedDesc', {
                  role: tRoles(result.role),
                  days: result.expiresInDays,
                  bold: (chunks: React.ReactNode) => <strong>{chunks}</strong>
                })}
              </SheetDescription>
            </SheetHeader>

            <div className="space-y-3 py-2">
              {result.email && (result.email.sent ? (
                <p role="status" data-invite-email="sent" className="text-sm text-foreground [overflow-wrap:anywhere]">
                  {t.rich('emailSent', { email: result.email.to, bdi: () => <Ltr>{result.email!.to}</Ltr> })}
                </p>
              ) : (
                <p role="alert" data-invite-email="not-sent" className="text-sm text-destructive">
                  {t(result.email.code === 'limit' ? 'emailLimit' : 'emailNotSent')}
                </p>
              ))}
              <Label className="text-muted-foreground">{t('inviteLink')}</Label>
              <div className="flex gap-2">
                <Input
                  readOnly
                  value={result.url}
                  className="bg-muted border-border text-foreground font-mono text-xs"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  type="button"
                  onClick={copyToClipboard}
                  className="bg-primary hover:bg-primary/90 text-primary-foreground shrink-0"
                >
                  <Copy className="size-4" />
                  {t('copy')}
                </Button>
              </div>

              {/* Higher-contrast amber than the original 10% / amber-200.
                  Reviewed against slate-900 to meet WCAG AAA for body
                  text (target ratio 7:1). Border bumped to /50, bg to
                  /15, foreground promoted to amber-100 for the strong
                  intro, amber-200 for the body. */}
              <div className="rounded-md border border-amber-500/50 bg-amber-500/15 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                <strong className="font-semibold text-amber-800 dark:text-amber-100">
                  {t('saveLinkNow')}
                </strong>{' '}
                {t('saveLinkHint')}
              </div>

              {/* Anchor styled with `buttonVariants` rather than wrapping
                  in <Button asChild>. The app's Button is the Base UI
                  ButtonPrimitive — it has no Radix-style asChild slot.
                  Direct anchor preserves right-click "Open in new tab"
                  behaviour too. */}
              <a
                href={whatsappShareUrl(result.url)}
                target="_blank"
                rel="noreferrer noopener"
                className={buttonVariants({
                  variant: 'outline',
                  className:
                    'w-full border-border text-muted-foreground hover:bg-muted',
                })}
              >
                <MessageCircle className="size-4" />
                {t('sendViaWhatsApp')}
              </a>
            </div>

            <SettingsSheetFooter>
              <Button
                onClick={close}
                className="bg-primary hover:bg-primary/90 text-primary-foreground"
              >
                {t('done')}
              </Button>
            </SettingsSheetFooter>
          </>
        ) : (
          <>
            <SheetHeader className="p-0 pr-8">
              <SheetTitle className="text-popover-foreground">{t('dialogTitle')}</SheetTitle>
              <SheetDescription className="text-muted-foreground">
                {t(emailAvailable ? 'dialogDescEmail' : 'dialogDesc')}
              </SheetDescription>
            </SheetHeader>

            <div className="space-y-4 py-2">
              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('roleLabel')}</Label>
                <Select
                  value={role}
                  onValueChange={(v) => v && setRole(v as InviteRole)}
                >
                  <SelectTrigger className="w-full bg-muted border-border text-foreground">
                    <SelectValue>{tRoles(role)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="admin">{tRoles('admin')}</SelectItem>
                    <SelectItem value="agent">{tRoles('agent')}</SelectItem>
                    <SelectItem value="viewer">{tRoles('viewer')}</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {tRoles(`${role}Hint` as 'adminHint' | 'agentHint' | 'viewerHint')}
                </p>
              </div>

              <div className="space-y-2">
                <Label className="text-muted-foreground">{t('validForLabel')}</Label>
                <Select
                  value={expiry}
                  onValueChange={(v) => v && setExpiry(v)}
                >
                  <SelectTrigger className="w-full bg-muted border-border text-foreground">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {EXPIRY_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {t(opt.labelKey as Parameters<typeof t>[0])}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label className="text-muted-foreground">
                  {t('labelTitle')}{' '}
                  <span className="text-xs text-muted-foreground">{t('optional')}</span>
                </Label>
                <Input
                  placeholder={t('labelPlaceholder')}
                  aria-label={t('labelTitle')}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  maxLength={MAX_LABEL_LEN}
                  className="bg-muted border-border text-foreground placeholder:text-muted-foreground"
                />
                <p className="text-xs text-muted-foreground">
                  {t('labelHint')}
                </p>
              </div>

              {emailAvailable && (
                <div className="space-y-2">
                  <Label htmlFor="invite-email" className="text-muted-foreground">
                    {t('emailLabel')}{' '}
                    <span className="text-xs text-muted-foreground">{t('optional')}</span>
                  </Label>
                  <Input
                    ref={emailRef}
                    id="invite-email"
                    type="email"
                    dir="ltr"
                    autoComplete="off"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setEmailInvalid(false);
                    }}
                    aria-invalid={emailInvalid || undefined}
                    aria-describedby={emailInvalid ? 'invite-email-error' : 'invite-email-hint'}
                    className="bg-muted border-border text-foreground rtl:text-end"
                  />
                  {emailInvalid
                    ? <p id="invite-email-error" role="alert" className="text-xs text-destructive">{t('emailInvalid')}</p>
                    : <p id="invite-email-hint" className="text-xs text-muted-foreground">{t('emailHint')}</p>}
                </div>
              )}
            </div>

            <SettingsSheetFooter>
              <Button
                variant="outline"
                onClick={close}
              >
                {t('cancel')}
              </Button>
              <Button
                onClick={handleCreate}
                disabled={submitting}
                className="bg-primary hover:bg-primary/90 text-primary-foreground"
              >
                {submitting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    {t('creating')}
                  </>
                ) : (
                  t('generateLink')
                )}
              </Button>
            </SettingsSheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
