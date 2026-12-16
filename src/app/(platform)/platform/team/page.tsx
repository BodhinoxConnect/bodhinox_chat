'use client';

// Console: the platform team (super_admin only). PLATFORM_ADMIN_EMAILS owners are
// listed read-only; staff are added by email with a role, and their role changed
// or access removed, each with a reason (audited). Nobody changes their own row.

import { Fragment, useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { PLATFORM_ROLES, type PlatformRole } from '@/lib/platform/permissions';
import type { PlatformStaffRow } from '@/types/platform';
import { platformApi, useErrorText } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  ConsoleDate, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, DetailsRow, Initials, NoticeMessage, StatusPill, TableSkeleton,
  Tag, Td, Th, Tr, widestHide, type DetailItem, type Notice,
} from '../../_components/console-ui';

const ERRORS = ['invalid', 'reason_required', 'invalid_staff_email', 'invalid_staff_role', 'staff_exists', 'unknown_staff', 'staff_self', 'staff_is_owner'] as const;

function RoleSelect({ id, value, onChange }: { id: string; value: PlatformRole; onChange: (role: PlatformRole) => void }) {
  const t = useTranslations('Platform');
  return (
    <Select value={value} onValueChange={(v) => { if (v) onChange(v as PlatformRole); }}>
      <SelectTrigger id={id} className="min-h-11 w-full sm:min-h-9">
        <SelectValue>{(v: string | null) => (v ? t(`roles.${v}`) : '')}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {PLATFORM_ROLES.map((r) => <SelectItem key={r} value={r}>{t(`roles.${r}`)}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

function RoleBadge({ role }: { role: PlatformRole }) {
  const t = useTranslations('Platform');
  return (
    <span className="bg-primary-soft-2 text-primary inline-flex h-6 w-fit items-center rounded-md px-2 text-xs font-semibold whitespace-nowrap">
      {t(`roles.${role}`)}
    </span>
  );
}

function TeamContent() {
  const t = useTranslations('Platform.team');
  const [staff, setStaff] = useState<PlatformStaffRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<PlatformRole>('support');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Notice>(null);
  const errorText = useErrorText();
  const [editing, setEditing] = useState<{ row: PlatformStaffRow; mode: 'role' | 'remove' } | null>(null);
  const [editRole, setEditRole] = useState<PlatformRole>('support');
  const [editReason, setEditReason] = useState('');

  const load = useCallback(() => platformApi<{ staff: PlatformStaffRow[] }>('/api/platform/team').then((d) => setStaff(d.staff), () => setFailed(true)), []);
  useEffect(() => { void load(); }, [load]);

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setMessage({ text: done });
      await load();
      return true;
    } catch (error) {
      setMessage({ text: errorText(error, ERRORS, (code) => t(`errors.${code}`)), error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add(event: React.FormEvent) {
    event.preventDefault();
    if (await run(() => platformApi('/api/platform/team', { body: { email: email.trim(), role, reason: reason.trim() } }), t('added'))) {
      setEmail('');
      setReason('');
    }
  }

  async function saveEdit() {
    if (!editing?.row.id) return;
    const path = `/api/platform/team/${editing.row.id}`;
    const ok = editing.mode === 'role'
      ? await run(() => platformApi(path, { method: 'PATCH', body: { role: editRole, reason: editReason.trim() } }), t('roleChanged'))
      : await run(() => platformApi(path, { method: 'DELETE', body: { reason: editReason.trim() } }), t('removed'));
    if (ok) setEditing(null);
  }

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.team">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => { setFailed(false); void load(); }} />}
      {!staff && !failed && <TableSkeleton columns={5} rows={3} />}
      {!editing && <NoticeMessage notice={message} />}
      {staff && (
        <div className="grid items-start gap-6 2xl:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="flex min-w-0 flex-col gap-3">
            <ConsoleTable label={t('title')} testId="platform-team">
              <thead>
                <tr>
                  <Th>{t('columns.person')}</Th>
                  <Th hide="xl">{t('columns.role')}</Th>
                  <Th hide="3xl" wrap>{t('columns.mfa')}</Th>
                  <Th hide="4xl">{t('columns.addedOn')}</Th>
                  <Th><span className="sr-only">{t('columns.actions')}</span></Th>
                </tr>
              </thead>
              <tbody>
                {staff.map((row) => {
                  const mfa = !row.hasAccount ? <StatusPill tone="neutral">{t('noAccount')}</StatusPill>
                    : row.hasMfa ? <StatusPill tone="green">{t('yes')}</StatusPill> : <StatusPill tone="amber">{t('no')}</StatusPill>;
                  const details: DetailItem[] = [
                    [t('columns.role'), <RoleBadge key="r" role={row.role} />, 'xl'],
                    [t('columns.mfa'), mfa, '3xl'],
                    [t('columns.addedOn'), <ConsoleDate key="a" value={row.createdAt} />, '4xl'],
                  ];
                  return (
                  <Fragment key={row.id ?? `owner:${row.email}`}>
                  <Tr joined={widestHide(details)}>
                    <Td className="max-w-[20rem]">
                      <div className="flex min-w-0 items-center gap-3">
                        <Initials email={row.email} />
                        <div className="min-w-0">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="text-foreground truncate font-medium" title={row.email}>{row.email}</span>
                            {row.owner && <Tag>{t('owner')}</Tag>}
                          </div>
                          <div className="text-muted-foreground truncate text-xs">
                            {row.addedByEmail ? t('addedBy', { email: row.addedByEmail }) : t('fromServer')}
                          </div>
                        </div>
                      </div>
                    </Td>
                    <Td hide="xl" className="max-w-[18rem] whitespace-normal">
                      <RoleBadge role={row.role} />
                      <p className="text-muted-foreground mt-1 text-xs">{t(`roleHelp.${row.role}`)}</p>
                    </Td>
                    <Td hide="3xl">{mfa}</Td>
                    <Td hide="4xl" className="text-muted-foreground"><ConsoleDate value={row.createdAt} /></Td>
                    <Td align="right">
                      {row.id && (
                        <div className="flex justify-end gap-1">
                          <Button type="button" size="sm" variant="outline"
                            onClick={() => { setEditing({ row, mode: 'role' }); setEditRole(row.role); setEditReason(''); setMessage(null); }}>
                            {t('changeRole')}
                          </Button>
                          <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive"
                            onClick={() => { setEditing({ row, mode: 'remove' }); setEditReason(''); setMessage(null); }}>
                            {t('remove')}
                          </Button>
                        </div>
                      )}
                    </Td>
                  </Tr>
                  <DetailsRow colSpan={5} items={details} />
                  </Fragment>
                  );
                })}
              </tbody>
            </ConsoleTable>
            <p className="text-footnote text-muted-foreground">{t('ownersNote')}</p>
          </div>

          <ConsoleSection title={t('addTitle')} description={t('addHelp')} className="w-full max-w-2xl 2xl:max-w-none">
            <form onSubmit={add} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="staff-email">{t('columns.email')}</Label>
                <Input id="staff-email" type="email" autoComplete="off" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="staff-role">{t('columns.role')}</Label>
                <RoleSelect id="staff-role" value={role} onChange={setRole} />
                <p className="text-footnote text-muted-foreground">{t(`roleHelp.${role}`)}</p>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="staff-reason">{t('reason')}</Label>
                <Textarea id="staff-reason" required minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
              </div>
              <Button type="submit" className="self-start" disabled={busy || !email.trim() || reason.trim().length < 3}>{t('add')}</Button>
            </form>
          </ConsoleSection>
        </div>
      )}

      <Dialog open={editing !== null} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing?.mode === 'remove' ? t('removeTitle') : t('changeRole')}</DialogTitle>
            <DialogDescription>{editing?.row.email}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            {editing?.mode === 'remove' ? <p className="text-callout">{t('removeBody')}</p> : (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="staff-edit-role">{t('columns.role')}</Label>
                <RoleSelect id="staff-edit-role" value={editRole} onChange={setEditRole} />
                <p className="text-footnote text-muted-foreground">{t(`roleHelp.${editRole}`)}</p>
              </div>
            )}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="staff-edit-reason">{t('reason')}</Label>
              <Textarea id="staff-edit-reason" maxLength={500} value={editReason} onChange={(e) => setEditReason(e.target.value)} />
            </div>
            <NoticeMessage notice={message} />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setEditing(null)}>{t('cancel')}</Button>
            <Button type="button" variant={editing?.mode === 'remove' ? 'destructive' : 'default'}
              disabled={busy || editReason.trim().length < 3 || (editing?.mode === 'role' && editRole === editing.row.role)}
              onClick={() => void saveEdit()}>
              {editing?.mode === 'remove' ? t('remove') : t('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function PlatformTeamPage() {
  return <PlatformPermissionGate permission="team"><TeamContent /></PlatformPermissionGate>;
}
