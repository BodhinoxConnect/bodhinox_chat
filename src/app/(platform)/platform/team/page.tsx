'use client';

// Console: the platform team (super_admin only). PLATFORM_ADMIN_EMAILS owners are
// listed read-only; staff are added by email with a role, and their role changed
// or access removed, each with a reason (audited). Nobody changes their own row.

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { PLATFORM_ROLES, type PlatformRole } from '@/lib/platform/permissions';
import type { PlatformStaffRow } from '@/types/platform';
import { errorCode, platformApi } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';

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

function TeamContent() {
  const t = useTranslations('Platform.team');
  const tp = useTranslations('Platform');
  const format = useFormatter();
  const [staff, setStaff] = useState<PlatformStaffRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<PlatformRole>('support');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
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
      setMessage(done);
      await load();
      return true;
    } catch (error) {
      setMessage(t(`errors.${errorCode(error, ERRORS)}`));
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

  if (failed) return <InlineError message={t('loadFailed')} onRetry={() => { setFailed(false); void load(); }} />;
  if (!staff) return <PageLoading />;
  const when = (value: string | null) => (value ? format.dateTime(new Date(value), { dateStyle: 'medium' }) : '-');
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t('title')} subtitle={t('intro')} className="mb-0" />

      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('columns.email')}</TableHead>
              <TableHead>{t('columns.role')}</TableHead>
              <TableHead>{t('columns.addedBy')}</TableHead>
              <TableHead>{t('columns.addedOn')}</TableHead>
              <TableHead>{t('columns.mfa')}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {staff.map((row) => (
              <TableRow key={row.id ?? `owner:${row.email}`}>
                <TableCell>
                  <span className="mr-2">{row.email}</span>
                  {row.owner && <Badge variant="secondary">{t('owner')}</Badge>}
                </TableCell>
                <TableCell>{tp(`roles.${row.role}`)}</TableCell>
                <TableCell>{row.addedByEmail ?? '-'}</TableCell>
                <TableCell>{when(row.createdAt)}</TableCell>
                <TableCell>{!row.hasAccount ? t('noAccount') : row.hasMfa ? t('yes') : t('no')}</TableCell>
                <TableCell className="text-right">
                  {row.id && (
                    <div className="flex justify-end gap-2">
                      <Button type="button" size="sm" variant="outline"
                        onClick={() => { setEditing({ row, mode: 'role' }); setEditRole(row.role); setEditReason(''); setMessage(null); }}>
                        {t('changeRole')}
                      </Button>
                      <Button type="button" size="sm" variant="ghost"
                        onClick={() => { setEditing({ row, mode: 'remove' }); setEditReason(''); setMessage(null); }}>
                        {t('remove')}
                      </Button>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <p className="text-muted-foreground text-xs">{t('ownersNote')}</p>

      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle>{t('addTitle')}</CardTitle>
          <CardDescription>{t('addHelp')}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={add} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="staff-email">{t('columns.email')}</Label>
              <Input id="staff-email" type="email" autoComplete="off" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="staff-role">{t('columns.role')}</Label>
              <RoleSelect id="staff-role" value={role} onChange={setRole} />
              <p className="text-muted-foreground text-xs">{t(`roleHelp.${role}`)}</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="staff-reason">{t('reason')}</Label>
              <Textarea id="staff-reason" required minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            <Button type="submit" className="self-start" disabled={busy || !email.trim() || reason.trim().length < 3}>{t('add')}</Button>
          </form>
        </CardContent>
      </Card>

      {message && <p role="status" className="text-sm">{message}</p>}

      <Dialog open={editing !== null} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing?.mode === 'remove' ? t('removeTitle') : t('changeRole')}</DialogTitle>
            <DialogDescription>{editing?.row.email}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            {editing?.mode === 'remove' ? <p className="text-sm">{t('removeBody')}</p> : (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="staff-edit-role">{t('columns.role')}</Label>
                <RoleSelect id="staff-edit-role" value={editRole} onChange={setEditRole} />
                <p className="text-muted-foreground text-xs">{t(`roleHelp.${editRole}`)}</p>
              </div>
            )}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="staff-edit-reason">{t('reason')}</Label>
              <Textarea id="staff-edit-reason" maxLength={500} value={editReason} onChange={(e) => setEditReason(e.target.value)} />
            </div>
            {message && <p role="status" className="text-sm">{message}</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditing(null)}>{t('cancel')}</Button>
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
