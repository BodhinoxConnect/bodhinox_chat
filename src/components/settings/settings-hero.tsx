import type { ReactNode } from 'react';

/**
 * The card at the top of a settings page about someone or something (Your profile, General, Plan & usage): the
 * photo or tile beside the name with the page's action on the right, then a strip of facts worth knowing at a glance. No cover picture.
 */
export function SettingsHero({ media, title, titleTestId, meta, action, facts, children, testId }: {
  media: ReactNode;
  title: string;
  titleTestId?: string;
  /** One line under the name. */
  meta?: ReactNode;
  action?: ReactNode;
  facts: { label: string; value: ReactNode }[];
  /** Notices under the facts. */
  children?: ReactNode;
  testId?: string;
}) {
  return (
    <div className="@container overflow-hidden rounded-group border border-separator bg-grouped-surface" data-testid={testId}>
      <div className="flex flex-col gap-3 p-4 @md:flex-row @md:items-center @md:gap-4 @md:px-6 @md:py-4">
        <div className="relative w-fit shrink-0">{media}</div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-xl font-bold tracking-tight text-foreground" title={title} data-testid={titleTestId}>{title}</p>
          {meta ? <div className="mt-1 text-sm text-muted-foreground">{meta}</div> : null}
        </div>
        {action ? <div className="flex shrink-0 items-center gap-1">{action}</div> : null}
      </div>
      {facts.length > 0 && <dl className="grid divide-y divide-separator border-t border-separator bg-muted/40 @md:auto-cols-fr @md:grid-flow-col @md:divide-x @md:divide-y-0">
        {facts.map((fact) => (
          <div key={fact.label} className="flex min-w-0 items-center justify-between gap-4 px-4 py-2.5 @md:block @md:px-6 @md:py-3">
            <dt className="shrink-0 text-xs text-muted-foreground">{fact.label}</dt>
            <dd className="min-w-0 text-end text-sm font-semibold text-foreground @md:mt-0.5 @md:text-start @md:text-[15px]">{fact.value}</dd>
          </div>
        ))}
      </dl>}
      {children ? <div className="space-y-3 border-t border-separator p-4 @md:px-6">{children}</div> : null}
    </div>
  );
}
