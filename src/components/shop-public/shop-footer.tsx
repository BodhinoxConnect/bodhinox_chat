/**
 * The shop's footer: its name and text, links, the shop's own columns, policies, contact details and social accounts, in the theme's way or the
 * owner's order, and a line with the ways to pay. Three looks: link columns, centred and minimal, or a dark band.
 */
import { Fragment, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { footerOrder, type FooterPart } from '@/lib/commerce/shop-menu';
import { POLICY_SLUGS, type ShopFooter, type ShopMenuLink } from '@/lib/commerce/shop-sections';
import type { ShopLocale } from '@/lib/commerce/shop-languages';
import { SOCIAL_KEYS, socialName, type ResolvedShopTheme } from '@/lib/commerce/shop-templates';
import { LanguagePicker } from './language-picker';
import { ShopLink, type ShopT } from './shop-link';
import css from './shop.module.css';
import frame from './shop-frame.module.css';

const linkClass = 'inline-flex min-h-11 items-center hover:underline @2xl:min-h-9';

export function ShopFooterView({ shop, base, t, preview }: {
  preview?: boolean;
  shop: { languages?: ShopLocale[]; name: string; theme: ResolvedShopTheme; footer: ShopFooter; pages: Record<'about' | 'contact' | 'faq', boolean> }; base: string; t: ShopT;
}) {
  const { footer, theme: { layout, social: accounts, design } } = shop;
  const { fold, smallSize } = design?.footer ?? {}, small = smallSize ? frame.footSmall : undefined;
  const { contact, columns, pay } = footer;
  const centered = layout.footer === 'centered';
  const pageLinks = (['about', 'contact', 'faq'] as const).filter((slug) => shop.pages[slug]).map((slug) => ({ label: t(`pages.${slug}`), link: `/pages/${slug}` }));
  const footerLinks = [...footer.links, ...pageLinks];
  const policyLinks = POLICY_SLUGS.map((slug) => ({ label: t(`pages.${slug}`), link: `/pages/${slug}` }));
  const social = SOCIAL_KEYS.flatMap((key) => {
    const href = accounts[key];
    return href ? [{ href, label: socialName(key, href), free: key === 'link' }] : [];
  });

  const lines = (links: ShopMenuLink[], look?: string) => links.map((item) => (
    <li key={`${item.label}${item.link}`} className={look}><ShopLink link={item.link} base={base} className={linkClass}>{item.label}</ShopLink></li>
  ));
  const list = (links: ShopMenuLink[], policies: ShopMenuLink[] = []) => links.length + policies.length > 0
    && <ul className={centered ? 'flex flex-wrap justify-center gap-x-4' : 'flex flex-col'}>{lines(links)}{lines(policies, small)}</ul>;
  const socialLinks = social.length > 0 && (
    <div className={`mt-3 flex flex-wrap items-center gap-2 ${centered ? 'justify-center' : ''}`}>
      {/* The free link is called by its host, which may be longer than the line. */}
      {social.map(({ href, label, free }) => (
        <a key={label} href={href} target="_blank" rel="noopener noreferrer nofollow"
          className={`inline-flex ${free ? 'min-h-11 max-w-full py-1 [overflow-wrap:anywhere]' : 'h-11'} items-center rounded-full border border-current/20 px-4 hover:bg-black/5`}>{label}</a>
      ))}
    </div>
  );
  const ownColumns = columns?.map((column, i) => (fold && column.title ? (
    <div key={i} className={`min-w-0 max-w-full [overflow-wrap:anywhere] @max-2xl:-my-3${centered ? ' w-full @2xl:w-auto' : ''}`}>
      <details className="group/fold border-b border-current/15 @2xl:hidden">
        <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-2 text-left font-semibold [&::-webkit-details-marker]:hidden">
          <span className="min-w-0">{column.title}</span><ChevronDown className="size-4 shrink-0 transition group-open/fold:rotate-180" aria-hidden />
        </summary>
        <ul className="flex flex-col pb-2 text-left">{lines(column.links)}</ul>
      </details>
      <div className="hidden @2xl:block">
        <p className="font-semibold">{column.title}</p>
        <ul className={`flex flex-col${centered ? ' items-center' : ''}`}>{lines(column.links)}</ul>
      </div>
    </div>
  ) : (
    <div key={i} className="min-w-0 max-w-full [overflow-wrap:anywhere]">
      {column.title && <p className="font-semibold">{column.title}</p>}
      <ul className={`flex flex-col${centered ? ' items-center' : ''}`}>{lines(column.links)}</ul>
    </div>
  )));

  const order = footerOrder(footer.order, centered);
  const follows = (a: FooterPart, b: FooterPart) => order.indexOf(b) === order.indexOf(a) + 1;
  // Beside each other these two are one part, as they always were.
  const together = !centered && follows('about', 'social'), oneList = centered && follows('links', 'policies');
  const parts: Record<FooterPart, ReactNode> = {
    about: centered ? (
      <>
        <p className={`text-lg font-semibold ${css.heading}`}>{shop.name}</p>
        <p className="whitespace-pre-line opacity-80">{footer.text ?? t('footerNote')}</p>
      </>
    ) : (
      <div>
        <p className={`font-semibold ${css.heading}`}>{shop.name}</p>
        <p className="mt-1 whitespace-pre-line opacity-80">{footer.text ?? t('footerNote')}</p>
        {together && socialLinks}
      </div>
    ),
    social: !together && socialLinks,
    links: list(footerLinks, oneList ? policyLinks : []),
    policies: !oneList && list([], policyLinks),
    columns: ownColumns?.length ? centered ? <div className={`flex max-w-full flex-wrap justify-center gap-x-10 gap-y-6${fold ? ' w-full' : ''}`}>{ownColumns}</div> : ownColumns : null,
    contact: !!(contact.phone || contact.email || contact.address || contact.hours) && (
      <address className="flex flex-col gap-1 not-italic">
        <p className="font-semibold">{t('contactTitle')}</p>
        {contact.phone && <a href={`tel:${contact.phone.replace(/[^+0-9]/g, '')}`} className="hover:underline">{contact.phone}</a>}
        {contact.email && <a href={`mailto:${contact.email}`} className="break-all hover:underline">{contact.email}</a>}
        {contact.address && <p className="whitespace-pre-line opacity-80">{contact.address}</p>}
        {contact.hours && <p className="opacity-80">{contact.hours}</p>}
      </address>
    ),
  };
  const drawn = order.map((part) => <Fragment key={part}>{parts[part]}</Fragment>);
  const payLine = pay && <p className={`[overflow-wrap:anywhere] ${centered ? '' : '@2xl:col-span-full'}${small ? ` ${small}` : ''}`}><span className="opacity-80">{pay}</span></p>;

  const language = (shop.languages?.length ?? 0) > 1 && <div className={centered ? '' : '@2xl:col-span-full'}><LanguagePicker languages={shop.languages!} base={base} label={t('language')} preview={preview} /></div>;

  return centered ? (
    <footer data-part="footer" className="sticky top-[100vh] border-t border-black/5">
      <div className="mx-auto flex max-w-3xl flex-col items-center gap-4 px-4 py-10 text-center text-sm">{drawn}{language}{payLine}</div>
    </footer>
  ) : (
    // columns, or the dark band (page text color as the background: the template's text/background pair keeps its contrast).
    <footer data-part="footer" className={`sticky top-[100vh] ${layout.footer === 'dark' ? 'bg-[var(--shop-text)] text-[var(--shop-bg)]' : 'border-t border-black/5 bg-[var(--shop-surface)]'}`}>
      <div className="mx-auto grid max-w-[var(--shop-width)] gap-6 px-4 py-8 text-sm @2xl:grid-cols-2 @5xl:grid-cols-4">{drawn}{language}{payLine}</div>
    </footer>
  );
}
