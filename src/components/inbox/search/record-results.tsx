'use client';

// A03 (195): the people, notes and tickets of an inbox search, above the message results. Every hit opens its chat.
import type { ReactNode } from 'react';
import { Loader2, StickyNote, Ticket, UserRound, type LucideIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { useFormatter } from '@/lib/format/use-formatter';
import { splitSnippet } from '@/lib/inbox/search-snippet';
import { safeName } from '@/lib/ui/bidi';
import type { RecordSearchState } from './use-record-search';

/** A snippet's text with its matches marked; always text, never HTML. */
export function Snippet({ text }: { text: string }) {
  return splitSnippet(text).map((part, i) =>
    part.match ? <mark key={i} className="bg-primary/15 text-foreground rounded-sm px-0.5">{part.text}</mark> : <span key={i}>{part.text}</span>
  );
}

export function SearchGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mb-2">
      <h3 className="text-muted-foreground px-3 pt-2 pb-1 text-xs font-semibold">{title}</h3>
      {children}
    </section>
  );
}

function Hit({ icon: Icon, name, aside, children, onOpen }: { icon: LucideIcon; name: ReactNode; aside?: ReactNode; children?: ReactNode; onOpen: () => void }) {
  return (
    <li>
      <button type="button" onClick={onOpen} data-record-hit
        className="hover:bg-muted focus-visible:bg-muted flex min-h-11 w-full items-start gap-3 rounded-xl px-3 py-2 text-start transition-colors duration-150 outline-none">
        <span aria-hidden className="bg-primary/10 text-primary mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-full"><Icon className="size-4" /></span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-baseline justify-between gap-2">
            <span className="truncate text-sm font-medium">{name}</span>
            {aside && <span className="text-muted-foreground shrink-0 text-xs">{aside}</span>}
          </span>
          {children && <span className="text-muted-foreground line-clamp-2 text-[13px] break-words">{children}</span>}
        </span>
      </button>
    </li>
  );
}

export function RecordResults({ search, onOpen }: { search: RecordSearchState; onOpen: (conversationId: string) => void }) {
  const t = useTranslations('FindTools.search');
  const tSearch = useTranslations('InboxSearch');
  const tPanel = useTranslations('Inbox.sidebar');
  const tStatus = useTranslations('CustomerTickets.statuses');
  const format = useFormatter();
  if (search.status === 'idle') return null;
  if (search.status === 'loading')
    return (
      <p data-record-search="loading" className="text-muted-foreground flex min-h-11 items-center gap-2 px-3 text-xs">
        <Loader2 className="size-3.5 animate-spin" aria-hidden />
        {t('searching')}
      </p>
    );
  if (search.status === 'failed')
    return (
      <p data-record-search={search.failure} className="text-muted-foreground flex min-h-11 flex-wrap items-center gap-x-2 px-3 text-xs">
        {t(`failed.${search.failure}`)}
        <button type="button" onClick={search.retry} className="text-primary min-h-6 rounded font-medium hover:underline focus-visible:outline-2 pointer-coarse:min-h-11">{tPanel('retry')}</button>
      </p>
    );
  const { people, notes, tickets } = search.result;
  const nameOf = (name: string | null) => <Bdi>{safeName(name) || tSearch('unknownContact')}</Bdi>;
  return (
    <div data-record-search="ready">
      {people.length > 0 && (
        <SearchGroup title={t('people')}>
          <ul className="space-y-0.5">
            {people.map((hit) => {
              // The name may be the number itself; it is not said twice.
              const details = [hit.username && `@${hit.username}`, hit.phone !== hit.contact_name && hit.phone, hit.email].filter((one): one is string => !!one);
              return (
                <Hit key={hit.contact_id} icon={UserRound} name={nameOf(hit.contact_name)} onOpen={() => onOpen(hit.conversation_id)}>
                  {details.length > 0 && details.map((one, i) => <span key={one}>{i > 0 && ' · '}<Ltr>{one}</Ltr></span>)}
                </Hit>
              );
            })}
          </ul>
        </SearchGroup>
      )}
      {notes.length > 0 && (
        <SearchGroup title={tPanel('notes')}>
          <ul className="space-y-0.5">
            {notes.map((hit) => (
              <Hit key={`${hit.kind}-${hit.note_id}`} icon={StickyNote} name={nameOf(hit.contact_name)} onOpen={() => onOpen(hit.conversation_id)}
                aside={hit.created_at && <time dateTime={hit.created_at}>{format.dateTime(new Date(hit.created_at), { dateStyle: 'medium' })}</time>}>
                <Snippet text={hit.snippet} />
              </Hit>
            ))}
          </ul>
        </SearchGroup>
      )}
      {tickets.length > 0 && (
        <SearchGroup title={t('tickets')}>
          <ul className="space-y-0.5">
            {tickets.map((hit) => (
              <Hit key={hit.ticket_id} icon={Ticket} name={<>#{String(hit.number)} <Bdi>{hit.subject}</Bdi></>} aside={tStatus(hit.status)}
                onOpen={() => onOpen(hit.conversation_id)}>
                {nameOf(hit.contact_name)}
              </Hit>
            ))}
          </ul>
        </SearchGroup>
      )}
    </div>
  );
}
