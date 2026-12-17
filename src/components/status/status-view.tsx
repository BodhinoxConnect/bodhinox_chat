// The public status page's content (v1.4-n). Staff text is rendered as text (never HTML). The state is always written, never only
// coloured. History shows posted incidents; it is not a measured uptime, and the page says so.

import { getFormatter, getTranslations } from 'next-intl/server';
import {
  affectedComponents, componentHistory, componentState, openIncidents, overallState, STATUS_COMPONENTS, type ComponentState, type PublicIncident,
} from '@/lib/status/model';
import type { PublicStatus } from '@/lib/status/public';
import { cn } from '@/lib/utils';
import { StatusSubscribeForm } from './subscribe-form';

const DOT: Record<ComponentState, string> = {
  operational: 'bg-emerald-500', degraded: 'bg-amber-500', partial_outage: 'bg-orange-500', major_outage: 'bg-red-600',
};

async function Incident({ incident }: { incident: PublicIncident }) {
  const t = await getTranslations('StatusPage');
  const format = await getFormatter();
  // One zone for every visitor, written with each time.
  const when = (iso: string) => format.dateTime(new Date(iso), {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
  });
  return (
    <article className="border-border bg-card rounded-xl border p-5" data-testid="status-incident">
      <h3 className="font-semibold break-words">{incident.title}</h3>
      <p className="text-muted-foreground mt-1 text-sm">
        {t(`states.${incident.resolvedAt ? incident.worstImpact : incident.impact}`)} · {(incident.resolvedAt ? affectedComponents(incident) : incident.components).map((c) => t(`components.${c}`)).join(', ')}
      </p>
      <p className="text-muted-foreground mt-1 text-sm">
        {incident.resolvedAt ? t('period', { start: when(incident.startedAt), end: when(incident.resolvedAt) }) : t('since', { start: when(incident.startedAt) })}
      </p>
      <ol className="mt-4 flex flex-col gap-4">
        {incident.updates.map((u) => (
          <li key={u.id} className="text-sm">
            <p className="font-medium">{t(`phases.${u.phase}`)} <time dateTime={u.createdAt} className="text-muted-foreground font-normal">{when(u.createdAt)}</time></p>
            <p className="mt-0.5 break-words whitespace-pre-line">{u.body}</p>
          </li>
        ))}
      </ol>
    </article>
  );
}

export async function StatusView({ status, slow, canSubscribe }: { status: PublicStatus; slow: boolean; canSubscribe: boolean }) {
  const t = await getTranslations('StatusPage');
  const incidents = status.unavailable ? [] : status.incidents;
  const open = openIncidents(incidents);
  const past = incidents.filter((i) => i.resolvedAt);
  const overall = overallState(incidents);
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-10 px-4 py-12">
      <section>
        <h1 className="text-3xl font-semibold tracking-tight">{t('title')}</h1>
        {status.unavailable ? (
          <p role="status" className="border-border bg-card mt-6 rounded-xl border p-5 font-medium">{t('unavailable')}</p>
        ) : (
          <div role="status" className="border-border bg-card mt-6 flex items-start gap-3 rounded-xl border p-5" data-testid="status-overall">
            <span aria-hidden className={cn('mt-1.5 size-3 shrink-0 rounded-full', DOT[overall])} />
            <div>
              <p className="font-semibold">{t(`overall.${overall}`)}</p>
              {slow && !open.length && <p className="text-muted-foreground mt-1 text-sm">{t('hint')}</p>}
              {status.stale && <p className="text-muted-foreground mt-1 text-sm">{t('stale')}</p>}
            </div>
          </div>
        )}
      </section>

      {open.length > 0 && (
        <section className="flex flex-col gap-4" data-testid="status-open">
          <h2 className="text-xl font-semibold">{t('openTitle')}</h2>
          {open.map((i) => <Incident key={i.id} incident={i} />)}
        </section>
      )}

      {!status.unavailable && (
        <section>
          <h2 className="text-xl font-semibold">{t('componentsTitle')}</h2>
          <p className="text-muted-foreground mt-1 text-sm">{t('historyHelp')}</p>
          <ul className="border-border bg-card divide-border mt-4 divide-y rounded-xl border">
            {STATUS_COMPONENTS.map((key) => {
              const state = componentState(key, incidents);
              const history = componentHistory(key, incidents);
              return (
                <li key={key} className="p-4" data-testid={`status-component-${key}`}>
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                    <span className="font-medium">{t(`components.${key}`)}</span>
                    <span className="inline-flex items-center gap-2 text-sm">
                      <span aria-hidden className={cn('size-2 rounded-full', DOT[state])} />{t(`states.${state}`)}
                    </span>
                  </div>
                  <div aria-hidden className="mt-3 flex h-6 gap-px">
                    {history.map((d) => (
                      <span key={d.day} title={`${d.day}: ${d.impact ? t(`states.${d.impact}`) : t('noIncident')}`}
                        className={cn('min-w-0 flex-1 rounded-[1px]', d.impact ? DOT[d.impact] : 'bg-emerald-500/35')} />
                    ))}
                  </div>
                  <p className="text-muted-foreground mt-2 text-xs">{t('historyDays', { count: history.filter((d) => d.impact).length })}</p>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {!status.unavailable && (
        <section className="flex flex-col gap-4" data-testid="status-past">
          <h2 className="text-xl font-semibold">{t('pastTitle')}</h2>
          {past.length ? past.map((i) => <Incident key={i.id} incident={i} />) : <p className="text-muted-foreground text-sm">{t('noPast')}</p>}
        </section>
      )}

      {canSubscribe && (
        <section className="border-border bg-card relative rounded-xl border p-5">
          <h2 className="text-lg font-semibold">{t('subscribe.title')}</h2>
          <p className="text-muted-foreground mt-1 mb-4 text-sm">{t('subscribe.help')}</p>
          <StatusSubscribeForm />
        </section>
      )}
    </div>
  );
}
