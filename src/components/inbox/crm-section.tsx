'use client';

// CRM details beside the chat and on the contact page (v2.1-h). Shown only while a CRM is switched on here (channels.crm) and the
// workspace has connected one. Values are the CRM's own text: shown as plain text, never as HTML or a link; the only link is the
// record's page at the CRM itself (safeRecordUrl on the server, https checked again here). Viewers see the values without buttons.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Contact, Loader2, RefreshCw } from 'lucide-react';
import { useNow, useTranslations } from 'next-intl';
import { PanelIcon } from '@/components/inbox/panel-icon';
import { Button } from '@/components/ui/button';
import { Bdi } from '@/components/ui/bdi';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';
import { useFormatter } from '@/lib/format/use-formatter';
import { CRM_ERROR_CODES, CRM_LOG_CODES, CRM_PROVIDER_NAMES, type CrmPanelRecord, type CrmProvider } from '@/lib/integrations/crm/providers';
import { cn } from '@/lib/utils';
import { CrmProposalList, type CrmProposals } from './crm-proposals';
import { openCrmPanel, type CrmAction, type CrmPanelState } from './crm-panel-client';
import { safeHttpUrl } from './website-visit-section';

/** Codes of the add that are not a reason to show: nobody pressed Add, the automatic send just did not apply. */
const QUIET_CODES = ['turned_off', 'no_phone', 'contact_gone'];

export interface CrmRecordViewProps {
  record: CrmPanelRecord;
  busy?: CrmAction;
  slow?: boolean;
  refused?: string;
  onAct?: (action: CrmAction) => void;
}

/** One CRM's details as a view: presentational, so a test can render each state without the network. */
export function CrmRecordView({ record, busy, slow, refused, onAct }: CrmRecordViewProps) {
  const t = useTranslations('Crm.panel');
  const tErr = useTranslations('Crm.errors');
  const tCode = useTranslations('Crm.codes');
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const provider = CRM_PROVIDER_NAMES[record.provider];
  const attention = record.connection !== 'active';
  const act = record.can_act && onAct ? onAct : undefined;
  const href = record.url && safeHttpUrl(record.url)?.startsWith('https://') ? record.url : null;
  const rows: { key: string; label: string; value: string }[] = [];
  const add = (key: string, label: string, value: string | null) => { if (value) rows.push({ key, label, value }); };
  add('owner', t('owner'), record.owner);
  add('stage', t('stage'), record.stage);
  add('company', t('company'), record.company);
  add('lastActivity', t('lastActivity'), record.last_activity ? format.dateTime(new Date(record.last_activity), { dateStyle: 'medium' }) : null);
  record.extra.forEach((field, index) => add(`extra-${index}`, field.label, field.value));
  const note = 'text-muted-foreground text-[12px] leading-4';
  const push = record.push;
  // A done send with no link left (a merge moved it, say) shows the plain Add button; only "marked sent" has its own line.
  const reason = push && push.status !== 'working' && push.status !== 'unknown' && !QUIET_CODES.includes(push.code ?? '')
    && (push.status !== 'done' || push.code === 'marked_sent')
    ? push.status === 'done' ? t('notFound', { provider })
      : t('failed', { reason: tCode((CRM_LOG_CODES as readonly string[]).includes(push.code ?? '') ? push.code as (typeof CRM_LOG_CODES)[number] : 'other') })
    : null;

  return (
    <div className="space-y-2" data-crm-record={record.provider}>
      {record.linked ? (
        <>
          <div className="flex min-w-0 items-center gap-2">
            <p className="min-w-0 flex-1 truncate text-[13px] font-medium"><Bdi>{record.name ?? t('linkedRecord')}</Bdi></p>
            {act && (
              <Button type="button" size="icon-sm" variant="ghost" aria-label={t('refresh')} title={t('refresh')} disabled={!!busy}
                onClick={() => act('refresh')} className="text-muted-foreground">
                <RefreshCw className={cn('size-3.5', busy === 'refresh' && 'animate-spin')} aria-hidden />
              </Button>
            )}
          </div>
          {rows.length > 0 && (
            <dl className="text-muted-foreground grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-[12px] leading-4">
              {rows.map((row) => (
                <div key={row.key} className="contents" data-crm-row={row.key}>
                  <dt className="max-w-28 truncate"><Bdi>{row.label}</Bdi></dt>
                  <dd className="text-foreground min-w-0 break-words"><Bdi>{row.value}</Bdi></dd>
                </div>
              ))}
            </dl>
          )}
          {record.error && !attention && (
            <p className={note} data-crm-error={record.error}>
              {record.error === 'record_missing' ? t('missing', { provider }) : record.error === 'fields_refused' ? t('refused') : t('unreachable', { provider })}
            </p>
          )}
          <p className={note}>
            {record.synced_at ? t('updated', { when: format.relativeTime(new Date(record.synced_at), now) }) : t('notRead')}
          </p>
          {href && (
            <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary inline-block text-[12px] font-semibold hover:underline">
              {t('open', { provider })}
            </a>
          )}
        </>
      ) : (
        <>
          <p className={note}>{t('notLinked', { provider })}</p>
          {push?.status === 'unknown' ? (
            <p className={note} data-crm-state="unknown">{t('unknown')}</p>
          ) : act && !attention ? (
            <>
              {reason && <p className={note} data-crm-state="failed">{reason}</p>}
              <Button type="button" size="sm" variant="outline" disabled={!record.has_phone || !!busy} onClick={() => act('add')}>
                {busy === 'add' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
                {busy === 'add' ? t('adding') : reason ? t('tryAgain') : t('add', { provider })}
              </Button>
              <p className={note}>{record.has_phone ? t('addHint') : t('noPhone')}</p>
            </>
          ) : null}
        </>
      )}
      {attention && <p className={note} data-crm-state="attention">{t('attention', { provider })}</p>}
      {slow && <p className={note} role="status">{t('slow')}</p>}
      {refused && <p className="text-destructive text-[12px] leading-4" role="alert">
        {(CRM_ERROR_CODES as readonly string[]).includes(refused) ? tErr(refused as (typeof CRM_ERROR_CODES)[number]) : t('failedToast')}
      </p>}
    </div>
  );
}

const SUMMARY = 'studio-sec-summary flex h-9 cursor-pointer list-none items-center gap-2 text-[13px] font-semibold';

/** One CRM in the contact panel. Opens by itself while the AI proposes a value there (v3.4-e); a member can still close it. */
function PanelSection({ provider, className, titleClassName, opened, children }: {
  provider: CrmProvider; className?: string; titleClassName?: string; /** 0: as the member left it; 1: something waits; 2: "Review" was pressed. */
  opened: 0 | 1 | 2; children: ReactNode;
}) {
  const [open, setOpen] = useState(opened > 0);
  const [seen, setSeen] = useState(opened);
  if (seen !== opened) {
    setSeen(opened);
    if (opened > seen) setOpen(true);
  }
  return (
    <details data-panel-section="crm" data-support-area="inbox.contact-sidebar.crm" className={className} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className={SUMMARY}>
        <PanelIcon icon={Contact} tone="slate" />
        <h3 className={titleClassName}>{CRM_PROVIDER_NAMES[provider]}</h3>
      </summary>
      <div className="space-y-3 pt-1">{children}</div>
    </details>
  );
}

/** Loads and shows the CRM details of one contact. Nothing at all while loading, on any error, or with no CRM connected. */
export default function CrmSection({ contactId, refreshToken, proposals, isAdmin = false, variant, className, titleClassName, cardClassName }: {
  contactId: string;
  refreshToken?: string | number;
  /** v3.4-e: what the AI proposes in this chat; only the inbox has one. */
  proposals?: CrmProposals;
  isAdmin?: boolean;
  variant: 'panel' | 'card';
  className?: string;
  titleClassName?: string;
  /** The box around the record on the contact page. */
  cardClassName?: string;
}) {
  const on = useWorkspaceChannels().data?.crm === true;
  const [state, setState] = useState<CrmPanelState | null>(null);
  const panel = useRef<ReturnType<typeof openCrmPanel> | null>(null);
  useEffect(() => {
    if (!on) return;
    const opened = openCrmPanel(contactId, authFetch, setState);
    panel.current = opened;
    return () => {
      opened.close();
      if (panel.current === opened) panel.current = null;
    };
  }, [on, contactId]);
  useEffect(() => { void panel.current?.reload(); }, [on, contactId, refreshToken]);

  const records = on ? state?.records ?? [] : [];
  // A CRM without details here (not loaded yet, or not this member's to read) still shows what waits for a decision. One list with one key
  // per CRM: when its details arrive the section stays, with the focus and what was opened.
  const shown = records.map((record): { provider: CrmProvider; record?: CrmPanelRecord } => ({ provider: record.provider, record }));
  if (on && variant === 'panel')
    for (const { provider } of proposals?.items ?? []) if (!shown.some((entry) => entry.provider === provider)) shown.push({ provider });
  if (!shown.length) return null;
  const urlOf = (record?: CrmPanelRecord) => (record?.url && safeHttpUrl(record.url)?.startsWith('https://') ? record.url : null);
  // One customer can have several chats: what was said or opened in one does not stay in the next.
  const list = (provider: CrmProvider, record?: CrmPanelRecord) => proposals && (
    <CrmProposalList key={proposals.chat} provider={provider} proposals={proposals} isAdmin={isAdmin} recordUrl={urlOf(record)} />
  );
  const opened = (provider: CrmProvider) => (!proposals?.items.some((item) => item.provider === provider && item.can_decide) ? 0 : proposals.wanted ? 2 : 1);
  return (
    <>
      {shown.map(({ provider, record }) => {
        const view = record && (
          <CrmRecordView record={record} busy={state?.busy[record.provider]} slow={state?.slow[record.provider]} refused={state?.refused[record.provider]}
            onAct={(action) => void panel.current?.act(record.provider, action)} />
        );
        const title = CRM_PROVIDER_NAMES[provider];
        return variant === 'panel' ? (
          <PanelSection key={provider} provider={provider} className={className} titleClassName={titleClassName} opened={opened(provider)}>
            {list(provider, record)}
            {view && <div data-panel-card className="bg-card ring-border/80 rounded-xl px-3 py-2.5 ring-1">{view}</div>}
          </PanelSection>
        ) : (
          <section key={provider} className={className} aria-label={title} data-support-area="contacts.profile.crm">
            <h2 className={cn(titleClassName, 'mb-2')}>{title}</h2>
            <div data-slot="grouped-list-group" className={cardClassName}>{view}</div>
          </section>
        );
      })}
    </>
  );
}
