'use client';

// Tidying templates (v3.1-d): the selection, the bulk bar, the delete and teams dialogs, the archived view and the badges the
// template manager shows while TEMPLATE_ORGANISE_ENABLED is on. The server says so (GET /api/whatsapp/templates/features);
// with the switch off, or for a member who cannot edit templates, nothing here renders.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Archive, ArchiveRestore, ArrowLeft, Loader2, RotateCcw, Trash2, TriangleAlert, Users, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { HiddenTemplate } from '@/lib/whatsapp/template-organise';
import type { MessageTemplate } from '@/types';

/** The most templates one request takes (ORGANISE_LIMITS on the server). */
export const MAX_SELECTED = 100;
const MAX_TEAMS = 20;
const POLL_MS = 5_000;
const POLL_FOR_MS = 60_000;

type Action = 'usage' | 'archive' | 'unarchive' | 'set_teams' | 'delete';
interface Usage { flows: number; automations: number; sequences: number; apiCampaigns: number; blocking: number; places: string[] }
interface ActionAnswer { results: { id: string; result: string }[]; usage?: Record<string, Usage> }
interface Team { id: string; name: string }

export interface TemplateOrganise {
  /** The bulk tools are on for this member. */
  enabled: boolean;
  /** One-tap login codes are on (the editor's own switch). */
  oneTap: boolean;
  /** Product templates can be made (backlog 75). */
  products: boolean;
  /** Reasons are explained (backlog 70 a). */
  help: boolean;
  /** A paused template can be unpaused by this member (backlog 70 a). */
  unpause: boolean;
  selected: ReadonlySet<string>;
  toggle: (id: string, on: boolean) => void;
  selectAll: (ids: string[]) => void;
  clear: () => void;
  /** Drops the selected templates that are not among `ids`. */
  keepOnly: (ids: string[]) => void;
  archived: MessageTemplate[];
  deleting: MessageTemplate[];
  /** Marked for deletion with no job left to do it: the admin has to ask again. */
  stalled: MessageTemplate[];
  teams: Team[];
  /** Team ids each limited template is open to. */
  limits: ReadonlyMap<string, string[]>;
  showArchived: boolean;
  setShowArchived: (show: boolean) => void;
  busy: boolean;
  /** Posts an action, then reloads the lists; null when it failed (already shown). */
  run: (action: Action, ids: string[], teamIds?: string[]) => Promise<ActionAnswer | null>;
}

/** Marked, with a job that will still finish it. */
const isDeleting = (row: HiddenTemplate) => Boolean(row.delete_requested_at) && !row.delete_stalled;

/** Loads the switches and, for an admin, the hidden templates and team limits. `onChanged` reloads the manager's own list. */
export function useTemplateOrganise(canEdit: boolean, onChanged: () => Promise<unknown>): TemplateOrganise {
  const t = useTranslations('Settings.templates.organise');
  const [features, setFeatures] = useState({ organise: false, one_tap: false, products: false, help: false, unpause: false });
  const [hidden, setHidden] = useState<HiddenTemplate[]>([]);
  const [limits, setLimits] = useState<ReadonlyMap<string, string[]>>(new Map());
  const [teams, setTeams] = useState<Team[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  const enabled = features.organise && canEdit;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // A failed read leaves both off: the manager works as it always did.
      const res = await authFetch('/api/whatsapp/templates/features').catch(() => null);
      const body = res?.ok ? await res.json().catch(() => null) : null;
      if (!cancelled && body) setFeatures({
        organise: body.organise === true, one_tap: body.one_tap === true, products: body.products === true,
        help: body.help === true, unpause: body.unpause === true,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /** The hidden rows, or null when they could not be read. */
  const reload = useCallback(async (): Promise<HiddenTemplate[] | null> => {
    const res = await authFetch('/api/whatsapp/templates/organise').catch(() => null);
    const body = res?.ok ? await res.json().catch(() => null) : null;
    if (!Array.isArray(body?.hidden)) return null;
    setHidden(body.hidden);
    setLimits(new Map((body.limits as { template_id: string; team_ids: string[] }[]).map((l) => [l.template_id, l.team_ids])));
    return body.hidden;
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void (async () => {
      await reload();
      const res = await authFetch('/api/teams').catch(() => null);
      const body = res?.ok ? await res.json().catch(() => null) : null;
      if (Array.isArray(body?.teams)) setTeams(body.teams);
    })();
  }, [enabled, reload]);

  const archived = useMemo(() => hidden.filter((row) => !row.delete_requested_at), [hidden]);
  const deleting = useMemo(() => hidden.filter(isDeleting), [hidden]);
  const stalled = useMemo(() => hidden.filter((row) => row.delete_stalled), [hidden]);

  // While the delete jobs run, read again every few seconds. A row that leaves the list was deleted, or is back with its reason.
  const waiting = deleting.length;
  useEffect(() => {
    if (!enabled || !waiting) return;
    const until = Date.now() + POLL_FOR_MS;
    const timer = setInterval(() => {
      if (Date.now() > until) return clearInterval(timer);
      void reload().then((rows) => {
        if (rows && rows.filter(isDeleting).length !== waiting) void onChanged();
      });
    }, POLL_MS);
    return () => clearInterval(timer);
    // onChanged is a new function on every render of the manager; the list it loads does not depend on which one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, waiting, reload]);

  const keepOnly = useCallback((ids: string[]) => {
    const keep = new Set(ids);
    setSelected((prev) => ([...prev].every((id) => keep.has(id)) ? prev : new Set([...prev].filter((id) => keep.has(id)))));
  }, []);

  async function run(action: Action, ids: string[], teamIds?: string[]): Promise<ActionAnswer | null> {
    setBusy(true);
    try {
      const res = await authFetch('/api/whatsapp/templates/organise', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ids, ...(teamIds ? { team_ids: teamIds } : {}) }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(body?.results)) {
        toast.error(typeof body?.error === 'string' ? body.error : t('failed'));
        return null;
      }
      if (action !== 'usage') {
        setSelected(new Set());
        await Promise.all([reload(), onChanged()]);
      }
      return body as ActionAnswer;
    } catch {
      toast.error(t('failed'));
      return null;
    } finally {
      setBusy(false);
    }
  }

  return {
    enabled,
    oneTap: features.one_tap,
    products: features.products,
    help: features.help,
    unpause: features.unpause && canEdit,
    selected,
    toggle: (id, on) =>
      setSelected((prev) => {
        const next = new Set(prev);
        if (!on) next.delete(id);
        else if (next.size < MAX_SELECTED) next.add(id);
        return next;
      }),
    selectAll: (ids) => setSelected(new Set(ids.slice(0, MAX_SELECTED))),
    clear: () => setSelected(new Set()),
    keepOnly,
    archived,
    deleting,
    stalled,
    teams,
    limits,
    showArchived,
    setShowArchived: (show) => {
      setShowArchived(show);
      // A delete can have finished, or died, after the polling stopped.
      if (show) void reload();
    },
    busy,
    run,
  };
}

/** The checkbox on a template card. */
export function TemplateSelect({ organise, template }: { organise: TemplateOrganise; template: MessageTemplate }) {
  const t = useTranslations('Settings.templates.organise');
  if (!organise.enabled) return null;
  return (
    <Checkbox
      className="mt-0.5 shrink-0"
      checked={organise.selected.has(template.id)}
      onCheckedChange={(checked) => organise.toggle(template.id, checked === true)}
      aria-label={t('selectNamed', { name: template.name })}
    />
  );
}

/** Why a requested delete stopped, and the teams a template is limited to. */
export function TemplateOrganiseBadges({ organise, template }: { organise: TemplateOrganise; template: MessageTemplate }) {
  const t = useTranslations('Settings.templates.organise');
  if (!organise.enabled) return null;
  const reasons: Record<string, string> = {
    in_use: t('deleteErrors.inUse'),
    not_configured: t('deleteErrors.notConfigured'),
    meta_failed: t('deleteErrors.metaFailed'),
    meta_refused: t('deleteErrors.metaRefused'),
    switch_off: t('deleteErrors.switchOff'),
  };
  const reason = template.delete_error ? reasons[template.delete_error] : undefined;
  const names = (organise.limits.get(template.id) ?? []).flatMap((id) => organise.teams.find((team) => team.id === id)?.name ?? []);
  return (
    <>
      {names.length > 0 && (
        <Badge variant="outline" className="h-auto max-w-full gap-1 text-xs whitespace-normal">
          <Users className="size-3 shrink-0" aria-hidden />
          {t('teamsBadge', { teams: names.join(', ') })}
        </Badge>
      )}
      {reason && (
        <Badge className="h-auto max-w-full items-start gap-1 border border-amber-600/30 bg-amber-600/15 text-start text-xs whitespace-normal text-amber-600 dark:text-amber-400">
          <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
          {reason}
        </Badge>
      )}
    </>
  );
}

/** The button that opens the archived view, and how many deletes are still running. */
export function TemplateArchivedButton({ organise }: { organise: TemplateOrganise }) {
  const t = useTranslations('Settings.templates.organise');
  if (!organise.enabled) return null;
  const hidden = organise.archived.length + organise.stalled.length;
  return (
    <>
      {hidden > 0 && (
        <Button type="button" size="sm" variant="outline" className="h-8 text-xs" onClick={() => organise.setShowArchived(true)}>
          {organise.stalled.length > 0
            ? <TriangleAlert className="size-3.5 text-amber-600 dark:text-amber-400" aria-hidden /> : <Archive className="size-3.5" aria-hidden />}
          {t('archivedCount', { count: hidden })}
        </Button>
      )}
      {organise.deleting.length > 0 && (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
          {t('beingDeleted', { count: organise.deleting.length })}
        </span>
      )}
    </>
  );
}

/** Select all shown and, with something chosen, the bulk actions. `shown` are the cards on screen, `rows` every listed template. */
export function TemplateBulkBar({ organise, shown, rows }: { organise: TemplateOrganise; shown: MessageTemplate[]; rows: MessageTemplate[] }) {
  const t = useTranslations('Settings.templates.organise');
  const [dialog, setDialog] = useState<'delete' | 'teams' | null>(null);
  // Only templates still listed count: one deleted or archived elsewhere drops out of the selection.
  const chosen = rows.filter((row) => organise.selected.has(row.id));
  // The bar acts on what is on screen: changing the tab, category or search drops the choices it hides.
  const { keepOnly } = organise;
  const shownIds = shown.map((row) => row.id).join(',');
  useEffect(() => keepOnly(shownIds.split(',')), [keepOnly, shownIds]);
  if (!organise.enabled || shown.length === 0) return null;
  const allShown = shown.slice(0, MAX_SELECTED).every((row) => organise.selected.has(row.id));

  async function archive() {
    const answer = await organise.run('archive', chosen.map((row) => row.id));
    if (answer) toast.success(t('archivedToast', { count: answer.results.filter((r) => r.result === 'done').length }));
  }

  return (
    <div className="flex min-h-8 flex-wrap items-center gap-2 text-sm">
      <label className="flex cursor-pointer items-center gap-2 text-muted-foreground">
        <Checkbox checked={allShown} onCheckedChange={(on) => (on === true ? organise.selectAll(shown.map((row) => row.id)) : organise.clear())} />
        {t('selectAll')}
      </label>
      {chosen.length > 0 && (
        <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label={t('barLabel')} data-testid="template-bulk-bar">
          <span className="font-medium tabular-nums">
            {chosen.length >= MAX_SELECTED ? t('selectedMax', { count: chosen.length }) : t('selected', { count: chosen.length })}
          </span>
          <Button size="sm" variant="outline" disabled={organise.busy} onClick={() => void archive()}>
            <Archive className="size-3.5" aria-hidden />
            {t('archive')}
          </Button>
          <Button size="sm" variant="outline" disabled={organise.busy} onClick={() => setDialog('teams')}>
            <Users className="size-3.5" aria-hidden />
            {t('limitTeams')}
          </Button>
          <Button size="sm" variant="outline" disabled={organise.busy} onClick={() => setDialog('delete')} className="text-red-500 hover:text-red-500">
            <Trash2 className="size-3.5" aria-hidden />
            {t('delete')}
          </Button>
          <Button size="sm" variant="ghost" disabled={organise.busy} onClick={organise.clear}>
            <X className="size-3.5" aria-hidden />
            {t('clear')}
          </Button>
        </div>
      )}
      {dialog === 'delete' && <TemplateBulkDeleteDialog organise={organise} templates={chosen} onClose={() => setDialog(null)} />}
      {dialog === 'teams' && <TemplateTeamsDialog organise={organise} templates={chosen} onClose={() => setDialog(null)} />}
    </div>
  );
}

/** Says what uses each template, leaves out those a campaign needs, and queues the rest. Mounted while open. */
export function TemplateBulkDeleteDialog({ organise, templates, onClose }: {
  organise: TemplateOrganise; templates: MessageTemplate[]; onClose: () => void;
}) {
  const t = useTranslations('Settings.templates.organise');
  // The rows as they were when it opened: the lists behind it reload once the delete is queued.
  const [rows] = useState(templates);
  const [usage, setUsage] = useState<Record<string, Usage> | null>(null);
  const { run } = organise;

  useEffect(() => {
    let cancelled = false;
    void run('usage', rows.map((row) => row.id)).then((answer) => {
      if (cancelled) return;
      if (answer?.usage) setUsage(answer.usage);
      else onClose();
    });
    return () => {
      cancelled = true;
    };
    // Read once, when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One the server no longer knows is left out too.
  const deletable = usage ? rows.filter((row) => usage[row.id]?.blocking === 0) : [];

  async function confirm() {
    const answer = await run('delete', deletable.map((row) => row.id));
    if (!answer) return;
    const count = (result: string) => answer.results.filter((r) => r.result === result).length;
    if (count('queued')) toast.success(t('deleteQueued', { count: count('queued') }));
    if (count('refused_in_use')) toast.error(t('deleteRefused', { count: count('refused_in_use') }));
    onClose();
  }

  const placeNames: Record<string, string> = {
    store: t('places.store'), appointments: t('places.appointments'), payments: t('places.payments'), leads: t('places.leads'),
    hooks: t('places.hooks'), calls: t('places.calls'), ai_agents: t('places.aiAgents'), login_code: t('places.loginCode'),
  };

  function usedBy(use: Usage): string {
    return [
      use.flows ? t('useFlows', { count: use.flows }) : null,
      use.automations ? t('useAutomations', { count: use.automations }) : null,
      use.sequences ? t('useSequences', { count: use.sequences }) : null,
      use.apiCampaigns ? t('useApiCampaigns', { count: use.apiCampaigns }) : null,
      ...use.places.map((place) => placeNames[place] ?? null),
    ].filter(Boolean).join(', ');
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !organise.busy) onClose(); }}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('deleteTitle', { count: rows.length })}</DialogTitle>
          <DialogDescription>{t('deleteBody')}</DialogDescription>
        </DialogHeader>
        {!usage ? (
          <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden /> {t('checkingUse')}
          </p>
        ) : (
          <ul className="min-h-0 flex-1 divide-y divide-border overflow-y-auto text-sm">
            {rows.map((row) => {
              const use = usage[row.id];
              const warning = use ? usedBy(use) : '';
              return (
                <li key={row.id} className="py-2">
                  <p className="break-all">
                    <span className="font-mono">{row.name}</span>
                    {row.language && <span className="ms-2 text-xs text-muted-foreground uppercase">{row.language}</span>}
                  </p>
                  {use && use.blocking > 0 ? (
                    <p className="text-xs text-red-500">{t('cannotDelete')}</p>
                  ) : warning ? (
                    <p className="text-xs text-amber-600 dark:text-amber-400">{t('usedBy', { list: warning })}</p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={organise.busy && usage !== null}>{t('cancel')}</Button>
          <Button variant="destructive" onClick={() => void confirm()} disabled={organise.busy || deletable.length === 0}>
            {t('deleteConfirm', { count: deletable.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Chooses the teams that may use the templates; none ticked opens them to everyone. Mounted while open. */
export function TemplateTeamsDialog({ organise, templates, onClose }: {
  organise: TemplateOrganise; templates: MessageTemplate[]; onClose: () => void;
}) {
  const t = useTranslations('Settings.templates.organise');
  const [rows] = useState(templates);
  // One template starts with its own teams; several start empty, because the choice replaces them all.
  const [chosen, setChosen] = useState<string[]>(() => (templates.length === 1 ? (organise.limits.get(templates[0].id) ?? []) : []));

  async function save() {
    const answer = await organise.run('set_teams', rows.map((row) => row.id), chosen);
    if (!answer) return;
    toast.success(t('teamsSaved', { count: answer.results.filter((r) => r.result === 'done').length }));
    onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !organise.busy) onClose(); }}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('teamsTitle', { count: rows.length })}</DialogTitle>
          <DialogDescription>{t('teamsBody')}</DialogDescription>
        </DialogHeader>
        {organise.teams.length === 0 ? (
          <p className="py-2 text-sm text-muted-foreground">{t('noTeams')}</p>
        ) : (
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
            {organise.teams.map((team) => {
              const checked = chosen.includes(team.id);
              return (
                <label key={team.id} className="flex cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={checked}
                    disabled={!checked && chosen.length >= MAX_TEAMS}
                    onCheckedChange={(on) => setChosen((prev) => (on === true ? [...prev, team.id] : prev.filter((id) => id !== team.id)))}
                  />
                  <span className="break-words">{team.name}</span>
                </label>
              );
            })}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={organise.busy}>{t('cancel')}</Button>
          <Button onClick={() => void save()} disabled={organise.busy || organise.teams.length === 0}>
            {chosen.length === 0 ? t('openToEveryone') : t('saveTeams')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The archived templates, in place of the list, with a way back. */
export function ArchivedTemplates({ organise }: { organise: TemplateOrganise }) {
  const t = useTranslations('Settings.templates.organise');
  const [toDelete, setToDelete] = useState<MessageTemplate | null>(null);

  async function unarchive(template: MessageTemplate) {
    const answer = await organise.run('unarchive', [template.id]);
    if (answer) toast.success(t('unarchivedToast', { name: template.name }));
  }

  async function deleteAgain(template: MessageTemplate) {
    const answer = await organise.run('delete', [template.id]);
    if (answer?.results[0]?.result === 'queued') toast.success(t('deleteQueued', { count: 1 }));
    else if (answer?.results[0]?.result === 'refused_in_use') toast.error(t('deleteRefused', { count: 1 }));
  }

  return (
    <div className="space-y-3" data-testid="archived-templates">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={() => organise.setShowArchived(false)}>
          <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
          {t('back')}
        </Button>
        <h3 className="text-sm font-medium">{t('archivedCount', { count: organise.archived.length + organise.stalled.length })}</h3>
      </div>
      <p className="text-xs text-muted-foreground">{t('archivedHelp')}</p>
      {organise.stalled.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-amber-600/30 bg-amber-600/10" data-testid="stalled-deletes">
          {organise.stalled.map((template) => (
            <li key={template.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
              <div className="min-w-0 flex-1">
                <p className="break-all">
                  <span className="font-mono">{template.name}</span>
                  {template.language && <span className="ms-2 text-xs text-muted-foreground uppercase">{template.language}</span>}
                </p>
                <p className="text-xs text-amber-600 dark:text-amber-400">{t('deleteStalled')}</p>
              </div>
              <Button size="sm" variant="outline" disabled={organise.busy} onClick={() => void deleteAgain(template)}
                aria-label={t('tryAgainNamed', { name: template.name })}>
                <RotateCcw className="size-3.5" aria-hidden />
                {t('tryAgain')}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {organise.archived.length === 0 && organise.stalled.length > 0 ? null : organise.archived.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">{t('archivedEmpty')}</CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-3">
          {organise.archived.map((template) => (
            <Card key={template.id}>
              <CardContent className="flex h-full flex-col gap-2 pt-4">
                <p className="font-mono text-sm font-medium break-all">
                  {template.name}
                  {template.language && <span className="ms-2 font-sans text-xs text-muted-foreground uppercase">{template.language}</span>}
                </p>
                <p className="line-clamp-3 text-sm text-muted-foreground">{template.body_text}</p>
                <div className="flex flex-wrap gap-2"><TemplateOrganiseBadges organise={organise} template={template} /></div>
                <div className="mt-auto flex flex-wrap justify-end gap-2 pt-2">
                  <Button size="sm" variant="outline" disabled={organise.busy} onClick={() => void unarchive(template)}
                    aria-label={t('unarchiveNamed', { name: template.name })}>
                    <ArchiveRestore className="size-3.5" aria-hidden />
                    {t('unarchive')}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={organise.busy} onClick={() => setToDelete(template)}
                    className="text-red-500 hover:text-red-500" aria-label={t('deleteNamed', { name: template.name })}>
                    <Trash2 className="size-3.5" aria-hidden />
                    {t('delete')}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      {toDelete && <TemplateBulkDeleteDialog organise={organise} templates={[toDelete]} onClose={() => setToDelete(null)} />}
    </div>
  );
}
