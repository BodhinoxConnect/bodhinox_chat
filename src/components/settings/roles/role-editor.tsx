'use client';

/**
 * Settings › Roles: the editor of one custom role (v3.2-b), for a new role, a copy, the ready-made billing admin and an
 * existing role. A refusal of the server shows above the buttons and everything typed stays.
 */
import { useRef, useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import { hasMinRole } from '@/lib/auth/roles';
import { AREAS, type Area } from '@/lib/auth/route-areas';
import { SettingsGroup, SettingsRow, SettingsSheetFooter, SettingsSwitchRow } from '../settings-row';
import { labelKey } from './permissions-matrix';
import {
  chatsNeedContacts, featureOn, featuresOf, levelOf, levelsFor, LEVELS, offInWorkspace, opensNoPage, roleBody, roleChange, sendRole,
  type CustomBaseRole, type PermissionsView, type RoleDraft, type RoleError, type RoleView,
} from './role-model';

const BASES: readonly CustomBaseRole[] = ['viewer', 'agent', 'admin'];

export function RoleEditor({ start, role, view, limit, isOwner, onClose, onSaved, onStale }: {
  /** What the form opens with. */
  start: RoleDraft;
  /** The role being changed; not here for a new one. */
  role?: Pick<RoleView, 'id' | 'members' | 'updated_at'>;
  view: PermissionsView;
  limit: number;
  /** Only the owner makes a role based on admin. */
  isOwner: boolean;
  onClose: () => void;
  onSaved: (role: RoleView) => void;
  /** The list on the page is out of date. */
  onStale: () => void;
}) {
  const t = useTranslations('Settings.customRoles');
  const tRoles = useTranslations('Settings.roles');
  const tFeatures = useTranslations('Settings.permissions.features');
  const tLeave = useTranslations('SettingsRedesign.saveBar');
  const format = useFormatter();
  const confirm = useConfirm();
  const [draft, setDraft] = useState<RoleDraft>(start);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<RoleError | 'name_empty' | null>(null);
  // Someone deleted the role while it was open: the next save makes it again as a new one.
  const [gone, setGone] = useState(false);
  // The change the person already said yes to: after a refusal the same change does not ask again.
  const agreed = useRef<string | null>(null);
  // A second press before the first one is done sends nothing: `saving` only counts from the next render on.
  const busy = useRef(false);

  const id = gone ? undefined : role?.id;
  const members = id ? role!.members : 0;
  const patch = (next: Partial<RoleDraft>) => { setDraft((current) => ({ ...current, ...next })); setError(null); };
  const areas = (list: readonly Area[]) => format.list(list.map((area) => t(`areas.${area}`)));
  const features = (list: readonly string[]) => format.list(list.map((key) => tFeatures(labelKey(key))));
  const dirty = JSON.stringify(roleBody(draft, true)) !== JSON.stringify(roleBody(start, true));

  const close = async () => {
    if (saving) return;
    if (dirty && !(await confirm({ title: t('discardTitle'), confirmLabel: tLeave('leave'), destructive: true }))) return;
    onClose();
  };

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy.current) return;
    busy.current = true;
    try { await send(); } finally { busy.current = false; }
  };
  const send = async () => {
    if (!draft.name.trim()) return setError('name_empty');
    if (chatsNeedContacts(draft)) return setError('chats_need_contacts');
    if (id && !dirty) return onClose();
    const body = roleBody(draft, !id);
    const change = JSON.stringify([body.access, body.restricted]);
    if (members > 0 && agreed.current !== change) {
      const { lost, lowered, raised, featuresLost, featuresGained, forgets } = roleChange(start, draft, view);
      const lines = [
        lost.length > 0 && t('confirm.lost', { count: members, areas: areas(lost) }),
        lowered.length > 0 && t('confirm.lowered', { count: members, areas: areas(lowered) }),
        featuresLost.length > 0 && t('confirm.featuresLost', { count: members, features: features(featuresLost) }),
        raised.length > 0 && t('confirm.raised', { count: members, areas: areas(raised) }),
        featuresGained.length > 0 && t('confirm.featuresGained', { count: members, features: features(featuresGained) }),
        forgets && t('confirm.forgets'),
      ].filter((line) => line !== false);
      const yes = await confirm({
        title: t('confirm.title', { name: start.name }),
        body: lines.length ? <div className="space-y-2">{lines.map((line) => <p key={line}>{line}</p>)}</div> : t('confirm.sameAccess', { count: members }),
        confirmLabel: t('save'),
        focusCancel: true,
      });
      if (!yes) return;
      agreed.current = change;
    }
    setSaving(true);
    setError(null);
    const result = await sendRole<{ role: RoleView }>(() => authFetch(id ? `/api/account/roles/${id}` : '/api/account/roles', {
      method: id ? 'PUT' : 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(id ? { ...body, expected_updated_at: role!.updated_at } : body),
    }));
    setSaving(false);
    if (result.ok) {
      toast.success(t('saved', { name: result.body.role.name }));
      onSaved(result.body.role);
      return;
    }
    setError(result.code);
    if (result.code === 'role_not_found') setGone(true);
    if (['role_not_found', 'role_changed', 'name_taken', 'role_limit'].includes(result.code)) onStale();
  };

  const nameError = error === 'name_empty' || error === 'name_taken';
  const summary = [...LEVELS].reverse().flatMap((level) => {
    const list = AREAS.filter((area) => levelOf(draft, area) === level);
    return list.length ? [t(`summary.${level}`, { areas: areas(list) })] : [];
  });
  const takenAway = view.permissions.filter(({ key }) => draft.restricted.includes(key)).filter((feature) =>
    featureOn({ ...draft, restricted: [] }, feature, view)).map(({ key }) => key);

  return (
    <Sheet open onOpenChange={(open) => { if (!open) void close(); }}>
      {/* The page puts the focus back on the role's row (RolesSection). */}
      <SheetContent size="xl" className="w-full gap-4 overflow-y-auto p-4" finalFocus={false}>
        <SheetHeader className="p-0 pe-8">
          <SheetTitle className="text-popover-foreground">{role ? t('editTitle') : t('newTitle')}</SheetTitle>
          <SheetDescription className="text-muted-foreground">{t('editorDescription')}</SheetDescription>
        </SheetHeader>
        <form onSubmit={save} noValidate className="flex flex-1 flex-col gap-6">
          <div className="space-y-1.5">
            <Label htmlFor="role-name">{t('name')}</Label>
            <Input id="role-name" value={draft.name} maxLength={60} autoComplete="off" onChange={(e) => patch({ name: e.target.value })}
              aria-invalid={nameError || undefined} aria-describedby={nameError ? 'role-error' : undefined} className="min-h-11 bg-muted sm:min-h-9" />
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium text-foreground">{t('base')}</p>
            {role ? (
              <p className="text-sm text-foreground">{tRoles(draft.base_role)}. <span className="text-muted-foreground">{t('baseFixed')}</span></p>
            ) : (
              <>
                <SegmentedControl aria-label={t('base')} value={draft.base_role} onValueChange={(base_role) => patch({ base_role })}
                  options={BASES.filter((base) => isOwner || base !== 'admin').map((base) => ({ value: base, label: tRoles(base) }))} />
                <p className="text-xs text-muted-foreground">{t('baseHint')}</p>
              </>
            )}
          </div>
          {AREAS.map((area) => {
            const level = levelOf(draft, area);
            return (
              <div key={area} role="group" aria-label={t(`areas.${area}`)}>
                <SettingsGroup>
                  <SettingsRow label={<span className="font-medium">{t(`areas.${area}`)}</span>}>
                    <div className="flex @xl:justify-end">
                      <SegmentedControl aria-label={t('levelOf', { area: t(`areas.${area}`) })} value={level}
                        onValueChange={(next) => patch({ access: { ...draft.access, [area]: next } })}
                        options={levelsFor(draft.base_role).map((value) => ({ value, label: t(`levels.${value}`) }))} />
                    </div>
                  </SettingsRow>
                  {featuresOf(area, view).filter((feature) => hasMinRole(draft.base_role, feature.minimum_role)).map((feature) => {
                    const { key, minimum_role } = feature;
                    const name = tFeatures(labelKey(key));
                    const tooLow = level === 'none' || !hasMinRole(level, minimum_role);
                    const closed = offInWorkspace(draft, key, view);
                    return (
                      <SettingsSwitchRow key={key} title={<span className="font-normal">{name}</span>}
                        description={closed ? t('featureClosed', { role: tRoles(draft.base_role) })
                          : tooLow ? t('featureNeeds', { level: t(`levels.${minimum_role === 'owner' ? 'admin' : minimum_role}`) }) : undefined}
                        control={
                          <Switch aria-label={name} checked={featureOn(draft, feature, view)} disabled={tooLow || closed}
                            onCheckedChange={(on) => patch({ restricted: on ? draft.restricted.filter((x) => x !== key) : [...draft.restricted, key] })} />
                        } />
                    );
                  })}
                </SettingsGroup>
              </div>
            );
          })}
          <div className="space-y-2 text-sm" data-testid="role-summary">
            <p className="font-medium text-foreground">{t('summary.title')}</p>
            <p className="text-muted-foreground">{summary.join(' ')}{takenAway.length > 0 ? ` ${t('summary.off', { features: features(takenAway) })}` : ''}</p>
            {opensNoPage(draft) ? <p role="status" className="font-medium text-foreground">{t('noPage')}</p> : null}
          </div>
          <SettingsSheetFooter>
            {error ? <p id="role-error" role="alert" className="basis-full text-sm text-destructive">{t(`errors.${error}`, { limit })}</p> : null}
            <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={() => void close()} disabled={saving}>{t('cancel')}</Button>
            <Button type="submit" className="min-h-11 sm:min-h-9" disabled={saving}>
              {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null} {t('save')}
            </Button>
          </SettingsSheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
