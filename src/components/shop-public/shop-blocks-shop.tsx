/**
 * The pieces of a blank section that say things about the shop itself: the ways to pay, the copyright line, how to reach it, when it is open,
 * and a search field. Contact details and opening hours are those of the footer. Same rules as shop-blocks-more.tsx.
 */
import { Fragment, type ReactNode } from 'react';
import { Clock, Mail, MapPin, Phone, type LucideIcon } from 'lucide-react';
import type { FieldValues } from '@/lib/commerce/shop-sections';
import { both, boxOf, join, lettersOf, pick, widthOf } from './design';
import { behind, num, str, textOr, type SectionContext } from './section-kit';
import { ShopSearch } from './shop-search';

type BlockProps = { item: FieldValues; ctx: SectionContext };

const SIZE: Record<string, string> = { normal: '', small: 'text-sm', large: 'text-lg @3xl:text-xl' };
/** The look of a block of words: its box, letters, width and size. */
const wordsLook = (item: FieldValues, ctx: SectionContext, ...names: string[]) => {
  const look = both(boxOf(item, ctx.theme.colors, behind(ctx)), lettersOf(item), widthOf(item));
  return { style: look?.style, className: join('max-w-full [overflow-wrap:anywhere]', ...names, SIZE[pick(item, 'textSize', 'normal')], look?.className) };
};

/** Each line is one way to pay, as a word in an outline: the marks of card companies are not ours to draw. */
export function PayBlock({ item, ctx }: BlockProps) {
  const ways = textOr(str(item, 'points'), ctx, 'pay')!.split('\n').filter((line) => line.trim());
  // Each sign has the colors and the edge; the room inside is around all of them.
  const look = boxOf({ ...item, pad: null, phonePad: null }, undefined, behind(ctx)), room = boxOf({ pad: num(item, 'pad', 0), phonePad: item.phonePad });
  return (
    <ul data-field="points" aria-label={ctx.t('payLabel')} style={room?.style} className={join('flex max-w-full flex-wrap gap-2 whitespace-pre-line', room?.className)}>
      {ways.map((way, i) => (
        <Fragment key={i}>
          {i > 0 && '\n'}
          <li style={look?.style} className={join('min-w-0 rounded-md border border-current/30 px-2.5 py-1 text-sm font-semibold [overflow-wrap:anywhere] [--grow:1.05]', look?.className)}>{way}</li>
        </Fragment>
      ))}
    </ul>
  );
}

const yearOf = (ctx: SectionContext) => new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone: ctx.timeZone ?? 'UTC' }).format(ctx.now ?? Date.now());

export function CopyrightBlock({ item, ctx }: BlockProps) {
  const words = str(item, 'text');
  return <p {...wordsLook(item, ctx)}>© {yearOf(ctx)} {ctx.shopName}{words && <> <span data-field="text">{words}</span></>}</p>;
}

/** The footer's contact details a block shows: all of them, or the one that was picked. */
export function detailsOf(item: FieldValues, ctx: SectionContext): { phone: string | null; email: string | null; address: string | null } {
  const shown = pick(item, 'detail', 'all'), { phone = null, email = null, address = null } = ctx.contact ?? {};
  const only = (key: string, value: string | null) => (shown === 'all' || shown === key ? value : null);
  return { phone: only('phone', phone), email: only('email', email), address: only('address', address) };
}

/** A line with its sign before it. It stands where the block's column puts it. */
const Line = ({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) => (
  <div className="flex max-w-full items-start gap-2.5 text-left">
    <Icon className="mt-[0.2em] size-[1.1em] shrink-0 text-[var(--mark,var(--shop-primary))]" role="img" aria-label={label} />
    <div className="min-w-0">{children}</div>
  </div>
);
const STACK = 'flex flex-col gap-3 [align-items:inherit]';

export function DetailsBlock({ item, ctx }: BlockProps) {
  const { t } = ctx, { phone, email, address } = detailsOf(item, ctx);
  const look = wordsLook(item, ctx, STACK, 'not-italic');
  if (!phone && !email && !address) return ctx.preview ? <p {...wordsLook(item, ctx)}>{t('sample.details')}</p> : null;
  // Room to press, without moving the words from their sign.
  const link = '-my-2.5 inline-block py-2.5 hover:underline';
  return (
    <address {...look}>
      {phone && <Line icon={Phone} label={t('contactPhone')}><a href={`tel:${phone.replace(/[^+0-9]/g, '')}`} className={link}>{phone}</a></Line>}
      {email && <Line icon={Mail} label={t('contactEmail')}><a href={`mailto:${email}`} className={link}>{email}</a></Line>}
      {address && (
        <Line icon={MapPin} label={t('contactAddress')}>
          <p className="whitespace-pre-line">{address}</p>
          <a href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address.replace(/\s+/g, ' '))}`} target="_blank" rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">{t('openInMaps')}</a>
        </Line>
      )}
    </address>
  );
}

export function HoursBlock({ item, ctx }: BlockProps) {
  const hours = ctx.contact?.hours ?? (ctx.preview ? ctx.t('sample.hours') : null), words = str(item, 'text');
  if (!hours) return null;
  return (
    <div {...wordsLook(item, ctx, STACK, '!gap-1')}>
      {words && <p data-field="text" className="max-w-full font-semibold">{words}</p>}
      <Line icon={Clock} label={ctx.t('contactHours')}><p>{hours}</p></Line>
    </div>
  );
}

export const hasSearch = (items: FieldValues[]): boolean => items.some((item) => item.kind === 'search');
/** For what is around a search field: while its suggestions are open, it lies over what comes after it. */
export const RAISED = 'relative has-[[role=combobox][aria-expanded=true]]:z-10';

/** The search of the shop's header. It lies on the shop's surface color, so its words keep the shop's text color. */
export function SearchBlock({ item, ctx }: BlockProps) {
  const { t } = ctx, look = both(boxOf(item, ctx.theme.colors, behind(ctx)), widthOf(item));
  return (
    <div style={look?.style} className={join('w-full text-left', look?.className)}>
      <div className="text-[var(--shop-text)]">
        <ShopSearch handle={ctx.handle} preview={ctx.preview}
          labels={{ label: t('search.label'), placeholder: str(item, 'text') ?? t('search.placeholder'), submit: t('search.submit'), suggestions: t('search.suggestions'), noMatches: t('search.noMatches') }} />
      </div>
    </div>
  );
}
