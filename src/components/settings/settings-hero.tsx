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
    <div data-slot="grouped-list-group" className="@container overflow-hidden rounded-group border border-separator bg-grouped-surface" data-testid={testId}>
      {/* Centred like the Apple Account pane: the picture, the name, one line under it. */}
      <div className="flex flex-col items-center gap-3 px-4 pt-6 pb-5 text-center">
        <div className="relative w-fit shrink-0">{media}</div>
        <div className="min-w-0 max-w-full">
          <p className="truncate text-xl font-semibold text-foreground" title={title} data-testid={titleTestId}>{title}</p>
          {meta ? <div className="mt-0.5 text-sm text-muted-foreground">{meta}</div> : null}
        </div>
        {action ? <div className="flex shrink-0 flex-wrap items-center justify-center gap-1">{action}</div> : null}
      </div>
      {/* Facts as Apple's info rows: the label on the left, the value on the right in grey. */}
      {facts.length > 0 && <dl className="border-t border-separator">
        {facts.map((fact) => (
          <div key={fact.label} className="relative flex min-h-11 min-w-0 items-center justify-between gap-4 px-4 py-2.5 @md:px-6 not-first:before:absolute not-first:before:top-0 not-first:before:end-0 not-first:before:start-4 not-first:before:h-px not-first:before:bg-separator @md:not-first:before:start-6">
            <dt className="shrink-0 text-sm text-foreground @2xl:text-[15px]">{fact.label}</dt>
            <dd className="min-w-0 truncate text-end text-sm text-muted-foreground @2xl:text-[15px]">{fact.value}</dd>
          </div>
        ))}
      </dl>}
      {children ? <div className="space-y-3 border-t border-separator p-4 @md:px-6">{children}</div> : null}
    </div>
  );
}
