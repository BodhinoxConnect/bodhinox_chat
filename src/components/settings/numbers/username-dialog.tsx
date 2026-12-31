'use client';

// A06 (107): a number's own WhatsApp username, opened from the number's menu under Settings. Read from Meta each time it opens,
// nothing is stored. Admins ask for a name; other members see it. A number that is also in the phone app shows only a hint.
// After an unclear answer the name is read again, never sent again.
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ExternalLink, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Bdi, Ltr } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { refusedStatus } from '@/lib/api/refused-status';
import { authFetch } from '@/lib/auth/client';
import {
  normalizeUsername, USERNAME_ERRORS, USERNAME_MAX, usernameProblem, type UsernameError, type UsernameView,
} from '@/lib/whatsapp/username';
import { WHATSAPP_MANAGER_URL } from './finish-setup-checklist';

type Failure = UsernameError | 'forbidden';

/** The code of a refused request; null when it has none we know (then nobody knows whether Meta was asked). */
export function failureOf(status: number, body: unknown): Failure | null {
  const code = (body as { code?: unknown } | null)?.code;
  if ((USERNAME_ERRORS as readonly unknown[]).includes(code)) return code as UsernameError;
  return refusedStatus(status);
}

const failureText = (t: ReturnType<typeof useTranslations<'whatsappNumbers.username'>>, code: Failure): string =>
  code === 'forbidden' ? t('adminsOnly') : code === 'phone_app' ? t('phoneApp') : t(`errors.${code}`);

/** What a change means at Meta: a name that is only reserved has its own limit, and Meta may want it deleted first (its error 147007). */
export function confirmBody(t: ReturnType<typeof useTranslations<'whatsappNumbers.username'>>, view: Pick<UsernameView, 'username' | 'state'> | null): string {
  const old = view?.username;
  if (!old) return t('confirmBody');
  return view.state === 'reserved' ? t('confirmBodyReserved', { username: at(old) }) : `${t('confirmBody')} ${t('confirmOld', { username: at(old) })}`;
}

/** @name that keeps its direction inside a right-to-left sentence. */
const at = (name: string) => `\u2066@${name}\u2069`;

export function UsernameDialog({ numberId, numberName, open, onOpenChange, canEdit, finalFocus }: {
  numberId: string;
  numberName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canEdit: boolean;
  /** Where the keyboard goes when the window closes: the menu it came from. */
  finalFocus: () => HTMLElement | true;
}) {
  const t = useTranslations('whatsappNumbers.username');
  const confirm = useConfirm();
  const [view, setView] = useState<UsernameView | null>(null);
  const [failed, setFailed] = useState<Failure | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<Failure | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Closed or left while Meta is asked: the refusal is then a toast.
  const shown = useRef(false);
  const url = `/api/whatsapp/numbers/${encodeURIComponent(numberId)}/username`;

  useEffect(() => {
    shown.current = open;
    return () => { shown.current = false; };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setView(null);
    setFailed(null);
    setSaveError(null);
    read(url).then((answer) => {
      if (!live) return;
      if (typeof answer === 'string') setFailed(answer);
      else setView(answer);
    });
    return () => { live = false; };
  }, [open, url, attempt]);

  async function save(name: string): Promise<boolean> {
    if (!(await confirm({
      title: t('confirmTitle', { username: at(name), name: numberName }),
      body: confirmBody(t, view),
      confirmLabel: t('confirm'),
      focusCancel: true,
    }))) return false;
    setSaving(true);
    setSaveError(null);
    const done = (now: Pick<UsernameView, 'username' | 'state'>) => {
      setView((before) => (before ? { ...before, username: now.username, state: now.state, suggestions: before.suggestions.filter((s) => s !== name) } : before));
      toast.success(t(now.state === 'active' ? 'savedActive' : 'savedReserved', { username: at(name) }));
      return true;
    };
    try {
      let code: Failure | null = null;
      let now: Partial<UsernameView> = {};
      try {
        const res = await authFetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: name }) });
        now = (await res.json().catch(() => null)) ?? {};
        if (res.ok && now.username) return done(now as UsernameView);
        if (!res.ok) code = failureOf(res.status, now);
      } catch {
        // The answer was lost on the way: the name is read below.
      }
      if (!code) {
        const answer = await read(url);
        now = typeof answer === 'string' ? {} : answer;
        if (now.username?.toLowerCase() === name) return done(now as UsernameView);
        code = 'unclear';
      }
      if (!shown.current) toast.error(failureText(t, code), { description: numberName });
      if (code === 'phone_app') setView((before) => (before ? { ...before, managed_in_app: true } : before));
      else {
        if (code === 'unclear' && now.state !== undefined) {
          const { username = null, state } = now;
          setView((before) => (before ? { ...before, username, state } : before));
        }
        setSaveError(code);
      }
      return false;
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md" className="w-full gap-0" finalFocus={finalFocus} data-support-area="settings.whatsapp-username">
        <SheetHeader className="px-4 py-3 pe-14 sm:px-6">
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription><Bdi>{numberName}</Bdi></SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto border-t border-separator px-4 py-5 sm:px-6">
          {failed ? (
            <InlineError message={failureText(t, failed)} onRetry={() => setAttempt((n) => n + 1)} />
          ) : view ? (
            <UsernameBody view={view} canEdit={canEdit} saving={saving} error={saveError} onSave={save} />
          ) : (
            <div role="status" className="flex justify-center py-10">
              <Loader2 aria-hidden className="size-5 animate-spin text-muted-foreground" />
              <span className="sr-only">{t('loading')}</span>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** The name as Meta has it now, or why it could not be read. */
async function read(url: string): Promise<UsernameView | Failure> {
  try {
    const res = await authFetch(url, { cache: 'no-store' });
    const body = await res.json().catch(() => null);
    if (!res.ok) return failureOf(res.status, body) ?? 'read_failed';
    return body ? (body as UsernameView) : 'read_failed';
  } catch {
    return 'read_failed';
  }
}

export function UsernameBody({ view, canEdit, saving, error, onSave }: {
  view: UsernameView;
  canEdit: boolean;
  saving: boolean;
  error: Failure | null;
  /** True when the name is this number's now. */
  onSave: (name: string) => Promise<boolean>;
}) {
  const t = useTranslations('whatsappNumbers.username');
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  const [asked, setAsked] = useState(false);

  if (view.managed_in_app) return <p role="status" className="text-sm text-foreground">{t('phoneApp')}</p>;

  const name = normalizeUsername(draft);
  const problem = usernameProblem(name);
  // "Too short" waits until the person asks for the name; every other rule speaks up while typing.
  const wrong = !name && !asked ? null : problem === 'length' && name.length < USERNAME_MAX && !asked ? null : problem;
  const same = !!name && name === view.username?.toLowerCase();
  const message = wrong ? t(`problems.${wrong}`) : same ? t('same') : null;

  async function submit() {
    setAsked(true);
    if (problem || same) return field.current?.focus();
    if (await onSave(name)) {
      setDraft('');
      setAsked(false);
    }
    field.current?.focus();
  }

  return (
    <div className="space-y-6">
      <GroupedList header={t('current')} footer={view.state && view.state !== 'none' ? t(`${view.state}Hint`) : undefined}>
        <GroupedListRow
          title={view.username ? <span className="block break-all whitespace-normal"><Ltr>{`@${view.username}`}</Ltr></span> : <span className="text-muted-foreground">{t('none')}</span>}
          trailing={view.state && view.state !== 'none' ? t(view.state) : undefined}
        />
      </GroupedList>

      {canEdit ? (
        <form className="space-y-3" noValidate onSubmit={(e) => { e.preventDefault(); if (!saving) void submit(); }}>
          {view.suggestions.length > 0 && (
            <div role="group" aria-labelledby={`${id}-suggested`} className="space-y-2">
              <p id={`${id}-suggested`} className="text-sm font-medium">{t('suggested')}</p>
              <p className="text-footnote text-muted-foreground">{t('suggestedHint')}</p>
              <div className="flex flex-wrap gap-2">
                {view.suggestions.map((s) => (
                  <Button key={s} type="button" variant={name === s ? 'secondary' : 'outline'} aria-pressed={name === s} disabled={saving}
                    className="min-h-11 max-w-full" onClick={() => setDraft(s)}>
                    <Ltr className="truncate">{`@${s}`}</Ltr>
                  </Button>
                ))}
              </div>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-name`}>{t('field')}</Label>
            <Input
              ref={field}
              id={`${id}-name`}
              dir="ltr"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              readOnly={saving}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              placeholder="@yourshop"
              aria-invalid={!!message || undefined}
              aria-describedby={`${id}-rules ${id}-problem`}
              className="h-11"
            />
            <p id={`${id}-rules`} className="text-footnote text-muted-foreground">{t('rules')}</p>
            <p id={`${id}-problem`} aria-live="polite" className="text-footnote font-medium text-destructive empty:hidden">{message}</p>
          </div>
          {error && (
            <p role="alert" className="rounded-group bg-destructive/10 px-3 py-2.5 text-sm text-foreground">
              {failureText(t, error)}
            </p>
          )}
          <Button type="submit" aria-disabled={saving || undefined} className="min-h-11 w-full">
            {saving && <Loader2 aria-hidden className="size-4 animate-spin" />}
            {saving ? t('saving') : t('save')}
          </Button>
        </form>
      ) : (
        <p className="text-sm text-muted-foreground">{t('adminsOnly')}</p>
      )}

      <section aria-labelledby={`${id}-guide`} className="space-y-2">
        <h3 id={`${id}-guide`} className="text-sm font-semibold">{t('guide.title')}</h3>
        <ul className="list-disc space-y-1.5 ps-5 text-sm text-muted-foreground">
          {(['what', 'number', 'each', 'old', 'manager'] as const).map((key) => <li key={key}>{t(`guide.${key}`)}</li>)}
        </ul>
        <a href={WHATSAPP_MANAGER_URL} target="_blank" rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-1.5 rounded-md text-sm font-medium text-primary outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50">
          {t('openManager')}
          <ExternalLink aria-hidden className="size-4" />
          <span className="sr-only">{t('newTab')}</span>
        </a>
      </section>
    </div>
  );
}
