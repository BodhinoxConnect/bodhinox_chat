'use client';

// Console: the public status page (v1.4-n; super_admin only, permission 'announcements'). An incident is saved as a draft,
// then published, then followed up until it is resolved. A published post cannot be edited: post an update instead. Emailing
// subscribers is off each time until it is ticked. Every change is recorded in the platform audit.

import { useState } from 'react';
import { RadioTower } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import type { PlatformIncident, PlatformIncidentUpdate } from '@/lib/platform/status-page';
import { IMPACTS, PHASES, STATUS_COMPONENTS, STATUS_LIMITS, type Impact, type Phase, type StatusComponent } from '@/lib/status/model';
import { platformApi, useErrorText, usePlatformData } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, NoticeMessage, StatusMessage, StatusPill, TableSkeleton,
  Td, Th, Tr, type Notice, type Tone,
} from '../../_components/console-ui';
import { DatePicker } from '@/components/ui/date-picker';

const ERRORS = ['invalid', 'invalid_incident', 'unknown_incident', 'incident_not_draft', 'incident_not_open', 'stale_version'] as const;
const API = '/api/platform/status/incidents';
const IMPACT_TONE: Record<Impact, Tone> = { degraded: 'amber', partial_outage: 'amber', major_outage: 'red' };

interface Data { incidents: PlatformIncident[]; subscriberCount: number; emailConnected: boolean; healthHint: boolean | null }
interface Draft { id: string | null; version: number; title: string; components: StatusComponent[]; impact: Impact; startedAt: string; body: string }
interface Post { incident: PlatformIncident; phase: Phase; impact: Impact; components: StatusComponent[]; body: string; notify: boolean }

/** A Date as the value of an <input type="datetime-local"> in the admin's own time zone. */
const localInput = (d: Date) => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const emptyDraft = (): Draft => ({ id: null, version: 0, title: '', components: [], impact: 'degraded', startedAt: localInput(new Date()), body: '' });

function ComponentPicker({ value, onChange, id }: { value: StatusComponent[]; onChange: (value: StatusComponent[]) => void; id: string }) {
  const t = useTranslations('Platform.status');
  const page = useTranslations('StatusPage');
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium" id={id}>{t('fields.components')}</span>
      <div role="group" aria-labelledby={id} className="flex flex-wrap gap-x-5 gap-y-2">
        {STATUS_COMPONENTS.map((key) => (
          <label key={key} className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
            <Checkbox checked={value.includes(key)} onCheckedChange={(on) => onChange(on === true ? [...value, key] : value.filter((x) => x !== key))} />
            {page(`components.${key}`)}
          </label>
        ))}
      </div>
    </div>
  );
}

function ImpactPicker({ value, onChange }: { value: Impact; onChange: (value: Impact) => void }) {
  const t = useTranslations('Platform.status');
  const page = useTranslations('StatusPage');
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium">{t('fields.impact')}</span>
      <SegmentedControl aria-label={t('fields.impact')} value={value} onValueChange={onChange}
        options={IMPACTS.map((x) => ({ value: x, label: page(`states.${x}`) }))} />
    </div>
  );
}

function StatusContent() {
  const t = useTranslations('Platform.status');
  const page = useTranslations('StatusPage');
  const format = useFormatter();
  const errorText = useErrorText();
  const { data, error, retry, setData } = usePlatformData<Data>(API);
  const [draft, setDraft] = useState(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Notice>(null);
  const [publishing, setPublishing] = useState<{ incident: PlatformIncident; notify: boolean } | null>(null);
  const [post, setPost] = useState<Post | null>(null);
  const [dialogMessage, setDialogMessage] = useState<Notice>(null);

  const when = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' });
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const replace = (incident: PlatformIncident) => {
    if (!data) return;
    const known = data.incidents.some((i) => i.id === incident.id);
    setData({ ...data, incidents: known ? data.incidents.map((i) => (i.id === incident.id ? incident : i)) : [incident, ...data.incidents] });
  };
  const started = new Date(draft.startedAt);
  const ready = draft.title.trim().length >= STATUS_LIMITS.titleMin && draft.components.length > 0 && draft.body.trim().length > 0
    && !Number.isNaN(started.getTime());

  /** Runs one change; its error goes to the open dialog, or to the page. */
  async function run(work: () => Promise<void>, report: (notice: Notice) => void) {
    setBusy(true);
    report(null);
    try {
      await work();
    } catch (e) {
      report({ text: errorText(e, ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    void run(async () => {
      const fields = { title: draft.title.trim(), components: draft.components, impact: draft.impact, startedAt: started.toISOString(), body: draft.body.trim() };
      const { incident } = draft.id
        ? await platformApi<{ incident: PlatformIncident }>(`${API}/${draft.id}`, { method: 'PUT', body: { ...fields, version: draft.version } })
        : await platformApi<{ incident: PlatformIncident }>(API, { body: fields });
      replace(incident);
      setDraft(emptyDraft());
      setMessage({ text: t('draftSaved') });
    }, setMessage);
  };
  const discard = (incident: PlatformIncident) => void run(async () => {
    await platformApi(`${API}/${incident.id}`, { method: 'DELETE', body: { version: incident.version } });
    if (data) setData({ ...data, incidents: data.incidents.filter((i) => i.id !== incident.id) });
    if (draft.id === incident.id) setDraft(emptyDraft());
    setMessage({ text: t('discarded') });
  }, setMessage);
  const publish = () => publishing && void run(async () => {
    const { incident } = await platformApi<{ incident: PlatformIncident }>(`${API}/${publishing.incident.id}/publish`,
      { body: { version: publishing.incident.version, notify: publishing.notify } });
    replace(incident);
    if (draft.id === incident.id) setDraft(emptyDraft());
    setPublishing(null);
    setMessage({ text: t('published') });
  }, setDialogMessage);
  const sendPost = () => post && void run(async () => {
    const { incident } = await platformApi<{ incident: PlatformIncident }>(`${API}/${post.incident.id}/updates`, {
      body: { version: post.incident.version, phase: post.phase, impact: post.impact, components: post.components, body: post.body.trim(), notify: post.notify },
    });
    replace(incident);
    setPost(null);
    setMessage({ text: t('updatePosted') });
  }, setDialogMessage);

  const edit = (i: PlatformIncident) => {
    setMessage(null);
    setDraft({ id: i.id, version: i.version, title: i.title, components: i.components, impact: i.impact, startedAt: localInput(new Date(i.startedAt)),
      body: i.updates[0]?.body ?? '' });
  };
  const emails = (u: PlatformIncidentUpdate | undefined) => (u?.notify ? t('emails', u.emails) : t('noEmails'));
  const notifyBox = (checked: boolean, onChange: (on: boolean) => void) => data && (
    <div className="flex flex-col gap-1">
      <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
        <Checkbox checked={checked} disabled={!data.emailConnected || data.subscriberCount === 0} onCheckedChange={(on) => onChange(on === true)} />
        {t('notify', { count: data.subscriberCount })}
      </label>
      {checked && <p className="text-footnote text-muted-foreground">{t('notifyWarning', { count: data.subscriberCount })}</p>}
    </div>
  );
  const dialogOpen = publishing !== null || post !== null;

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.status">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      {!dialogOpen && <NoticeMessage notice={message} />}
      {data && !data.emailConnected && <StatusMessage>{t('noSmtp')}</StatusMessage>}
      {data?.healthHint && <StatusMessage>{t('hint')}</StatusMessage>}
      <div className="grid items-start gap-6 2xl:grid-cols-[minmax(0,1fr)_26rem]">
        <div className="flex min-w-0 flex-col gap-3">
          {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} /> : null}
          {!data && !error && <TableSkeleton columns={3} rows={3} />}
          {data && data.incidents.length === 0 && <ConsoleEmpty icon={RadioTower} title={t('empty')} body={t('emptyBody')} />}
          {data && data.incidents.length > 0 && (
            <ConsoleTable label={t('title')} testId="platform-status-incidents">
              <thead>
                <tr>
                  <Th>{t('columns.incident')}</Th>
                  <Th>{t('columns.phase')}</Th>
                  <Th hide="xl">{t('columns.emails')}</Th>
                  <Th><span className="sr-only">{t('columns.actions')}</span></Th>
                </tr>
              </thead>
              <tbody>
                {data.incidents.map((i) => (
                  <Tr key={i.id}>
                    <Td className="max-w-[24rem] whitespace-normal">
                      <p className="text-foreground font-medium break-words">{i.title}</p>
                      <p className="text-muted-foreground mt-0.5 text-xs">{i.components.map((c) => page(`components.${c}`)).join(', ')}</p>
                      <p className="text-muted-foreground mt-0.5 text-xs">{t('started', { start: when(i.startedAt) })}</p>
                      <p className="text-muted-foreground mt-0.5 line-clamp-2 text-xs break-words whitespace-pre-line">{i.updates[0]?.body}</p>
                    </Td>
                    <Td>
                      <div className="flex flex-col gap-1">
                        <StatusPill tone={!i.publishedAt ? 'neutral' : i.resolvedAt ? 'green' : 'blue'}>{i.publishedAt ? page(`phases.${i.phase}`) : t('draft')}</StatusPill>
                        {!i.resolvedAt && <StatusPill tone={IMPACT_TONE[i.impact]}>{page(`states.${i.impact}`)}</StatusPill>}
                      </div>
                    </Td>
                    <Td hide="xl" className="text-muted-foreground max-w-[16rem] text-xs whitespace-normal">{i.publishedAt ? emails(i.updates[0]) : null}</Td>
                    <Td align="right">
                      <div className="flex flex-wrap justify-end gap-2">
                        {!i.publishedAt && (
                          <>
                            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => discard(i)}>{t('discard')}</Button>
                            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => edit(i)}>{t('edit')}</Button>
                            {/* What is saved gets published, not what is in the form: an incident open in the form is saved or cancelled first. */}
                            <Button type="button" size="sm" disabled={busy || draft.id === i.id}
                              onClick={() => { setMessage(null); setDialogMessage(null); setPublishing({ incident: i, notify: false }); }}>{t('publish')}</Button>
                            {draft.id === i.id && <p className="text-muted-foreground w-full text-xs whitespace-normal">{t('saveFirst')}</p>}
                          </>
                        )}
                        {i.publishedAt && !i.resolvedAt && (
                          <Button type="button" size="sm" variant="outline" disabled={busy}
                            onClick={() => { setMessage(null); setDialogMessage(null);
                              setPost({ incident: i, phase: i.phase, impact: i.impact, components: i.components, body: '', notify: false }); }}>{t('postUpdate')}</Button>
                        )}
                      </div>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </ConsoleTable>
          )}
        </div>

        <ConsoleSection title={draft.id ? t('editTitle') : t('newTitle')} description={t('newHelp')} className="w-full max-w-2xl 2xl:max-w-none">
          <form onSubmit={save} className="flex flex-col gap-4" data-testid="status-incident-form">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="incident-title">{t('fields.title')}</Label>
              <Input id="incident-title" required minLength={STATUS_LIMITS.titleMin} maxLength={STATUS_LIMITS.title} value={draft.title}
                onChange={(e) => set('title', e.target.value.replace(/[\r\n]/g, ' '))} />
            </div>
            <ComponentPicker id="incident-components" value={draft.components} onChange={(v) => set('components', v)} />
            <ImpactPicker value={draft.impact} onChange={(v) => set('impact', v)} />
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="incident-started">{t('fields.startedAt')}</Label>
              <DatePicker id="incident-started" time label={t('fields.startedAt')} value={draft.startedAt} onChange={(v) => set('startedAt', v)} variant="field" />
              <p className="text-footnote text-muted-foreground">{t('startedHelp')}</p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="incident-body">{t('fields.body')}</Label>
              <Textarea id="incident-body" required maxLength={STATUS_LIMITS.body} value={draft.body} onChange={(e) => set('body', e.target.value)} />
              <p className="text-footnote text-muted-foreground">{t('bodyHelp')}</p>
            </div>
            <div className="flex gap-2">
              <Button type="submit" disabled={busy || !ready}>{t('saveDraft')}</Button>
              {draft.id && <Button type="button" variant="ghost" onClick={() => setDraft(emptyDraft())}>{t('cancel')}</Button>}
            </div>
          </form>
        </ConsoleSection>
      </div>

      <Dialog open={publishing !== null} onOpenChange={(open) => { if (!open) setPublishing(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('publishTitle')}</DialogTitle>
            <DialogDescription>{publishing?.incident.title}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <p className="bg-muted max-h-48 overflow-y-auto rounded-lg p-3 text-sm break-words whitespace-pre-line">{publishing?.incident.updates[0]?.body}</p>
            <p className="text-callout">{t('publishBody')}</p>
            {publishing && notifyBox(publishing.notify, (notify) => setPublishing({ ...publishing, notify }))}
            <NoticeMessage notice={dialogMessage} />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setPublishing(null)}>{t('cancel')}</Button>
            <Button type="button" disabled={busy} onClick={publish}>{t('publish')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={post !== null} onOpenChange={(open) => { if (!open) setPost(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('postUpdate')}</DialogTitle>
            <DialogDescription>{post?.incident.title}</DialogDescription>
          </DialogHeader>
          {post && (
            <div className="flex min-w-0 flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="update-phase">{t('fields.phase')}</Label>
                <Select value={post.phase} onValueChange={(v) => v && setPost({ ...post, phase: v as Phase })}>
                  <SelectTrigger id="update-phase" className="w-full"><SelectValue>{(v: string | null) => (v ? page(`phases.${v}`) : '')}</SelectValue></SelectTrigger>
                  <SelectContent>{PHASES.map((x) => <SelectItem key={x} value={x}>{page(`phases.${x}`)}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              {post.phase === 'resolved' && <p className="text-footnote text-muted-foreground">{t('resolveHelp')}</p>}
              <ImpactPicker value={post.impact} onChange={(impact) => setPost({ ...post, impact })} />
              <ComponentPicker id="update-components" value={post.components} onChange={(components) => setPost({ ...post, components })} />
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="update-body">{t('fields.body')}</Label>
                <Textarea id="update-body" required maxLength={STATUS_LIMITS.body} value={post.body} onChange={(e) => setPost({ ...post, body: e.target.value })} />
              </div>
              {notifyBox(post.notify, (notify) => setPost({ ...post, notify }))}
              <NoticeMessage notice={dialogMessage} />
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setPost(null)}>{t('cancel')}</Button>
            <Button type="button" disabled={busy || !post?.body.trim() || !post.components.length} onClick={sendPost}>{t('post')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function PlatformStatusPage() {
  return <PlatformPermissionGate permission="announcements"><StatusContent /></PlatformPermissionGate>;
}
