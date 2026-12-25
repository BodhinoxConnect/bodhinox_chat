'use client';

/**
 * Sections that only some visitors see. The server cannot know who is looking, as its pages are kept for everyone, so it hands these sections
 * to this component instead of drawing them: until the browser has found out where the visitor comes from they are not on the page at all,
 * so nothing in them plays, loads or takes the focus. Without JavaScript they stay away. Their words can be found in the page's source.
 */
import { Fragment, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { VISITOR_PLACES, type SectionVisitors } from '@/lib/commerce/shop-sections';
import { isFor, visitOf, type Visit } from '@/lib/commerce/shop-visitors';

/** One answer for each shop and document: going on to another page of the shop does not change where the visitor came from. */
const visits = new Map<string, Visit>();

/** The places and words of this visit, which the tab keeps until it is closed. A new arrival from a known place counts instead of an earlier one. */
export function visitHere(handle: string, wanted: readonly string[]): Visit {
  const known = visits.get(handle);
  if (known) return known;
  const key = `bodhinox-visit:${handle}`;
  let visit = visitOf(window.location.search, document.referrer, wanted);
  try {
    if (visit.from.length || visit.words.length) window.sessionStorage.setItem(key, JSON.stringify(visit));
    else {
      const kept = JSON.parse(window.sessionStorage.getItem(key) ?? '{}') as Partial<Record<keyof Visit, unknown>> | null;
      const list = (value: unknown) => (Array.isArray(value) ? value : []);
      visit = { from: VISITOR_PLACES.filter((place) => list(kept?.from).includes(place)), words: list(kept?.words).filter((word): word is string => typeof word === 'string') };
    }
  } catch { /* storage blocked: this page only */ }
  visits.set(handle, visit);
  return visit;
}

/** On every page of a shop with such a section, so that the first page of a visit counts and not only the one the section is on. */
export function VisitStart({ handle, words }: { handle: string; words: string[] }) {
  useEffect(() => { visitHere(handle, words); }, [handle, words]);
  return null;
}

const never = () => () => {};

/** `parts`: all sections of a page in their order; those with `visitors` are only for these. */
export function VisitorSections({ handle, words, parts }: { handle: string; words: string[]; parts: { id: string; visitors?: SectionVisitors; node: ReactNode }[] }) {
  const visit = useSyncExternalStore(never, () => visitHere(handle, words), () => null);
  // A link to the name of such a section: the browser looked for it before it was there, so once it is, the page goes to it, one time.
  const missed = useRef('');
  useEffect(() => {
    const name = window.location.hash.slice(1);
    if (!visit) missed.current = name && !document.getElementById(name) ? name : '';
    else if (missed.current) {
      if (missed.current === name) document.getElementById(name)?.scrollIntoView();
      missed.current = '';
    }
  }, [visit]);
  return parts.map(({ id, visitors, node }) => (!visitors || (visit && isFor(visitors, visit))) && <Fragment key={id}>{node}</Fragment>);
}
