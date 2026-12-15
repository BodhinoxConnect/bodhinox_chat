import { memo, type ReactNode } from 'react';
import {
  BatteryFull, Bookmark, Camera, Check, CheckCheck, ChevronLeft, Heart, LoaderCircle, MessageCircle, Mic, Paperclip, Phone, Send, Signal, Smile, Video, Wifi,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { KhagaIcon } from '@/components/agents/khaga-icon';
import { PHONE_SKIN } from '@/components/flows/phone-frame';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { cn } from '@/lib/utils';
import styles from './auth-scene.module.css';

/** When each moment starts, in ms from the beginning of the film. */
export const SCENE = {
  offer: 500, keyboard: 2000, type: 2500, send: 4500, delivered: 4900, read: 5400, lead: 5500, typing: 5700, answer: 7300,
  tapPay: 9000, sheet: 9500, tapConfirm: 11000, processing: 11300, paid: 12700, sheetDown: 14200, confirmed: 14600, order: 14900,
  instagram: 17300, like: 18300, comment: 18900, reply: 20200, answered: 20400, direct: 22000, blue: 22500, typingBack: 23900, take: 24900, directOrder: 25300,
  sales: 27400, end: 33600, still: 15800,
} as const;

/** The only times at which something changes; between them nothing is drawn again. */
const MOMENTS = [
  ...Object.values(SCENE), 300, SCENE.offer + 800, SCENE.send - 250, SCENE.send + 150, SCENE.send + 500, SCENE.sheet + 100, SCENE.processing + 100,
  SCENE.instagram - 300, SCENE.blue + 500, SCENE.sales - 300, SCENE.sales + 2700, SCENE.end - 600,
].sort((a, b) => a - b);

/** The film's time as it is drawn: the latest moment, or the exact time while typing and while the sales count up. */
export function sceneTime(time: number) {
  if ((time >= SCENE.type && time < SCENE.send) || (time >= SCENE.sales && time < SCENE.sales + 2700)) return time;
  return MOMENTS.findLast((moment) => moment <= time) ?? 0;
}

const wa = PHONE_SKIN.whatsapp;
const ig = PHONE_SKIN.instagram;
const TAN = '/brand/login/tote-tan.webp';
const BLUE = '/brand/login/tote-blue.webp';

/** A message: it opens its own space, pushing the ones above it up, as in a real chat. */
function Message({ on, mine, children }: { on: boolean; mine?: boolean; children: ReactNode }) {
  return (
    <div className={cn(styles.message, on && styles.messageOn, mine && styles.mine)}>
      <div className="min-h-0 overflow-hidden">
        <div className={cn('flex pb-2', mine && 'justify-end')}>{children}</div>
      </div>
    </div>
  );
}

const Typing = ({ className }: { className: string }) => (
  <span className={cn('flex gap-1 rounded-2xl px-3 py-2.5', styles.typing, className)}><i /><i /><i /></span>
);

/** A fingertip pressing the button it sits in. */
const Tap = ({ on }: { on: boolean }) => <span className={cn(styles.tap, on && styles.tapOn)} />;

const Photo = ({ src, className }: { src: string; className: string }) => (
  // eslint-disable-next-line @next/next/no-img-element
  <img src={src} alt="" width={720} height={480} className={cn('object-cover', className)} />
);

const WhatsAppScreen = memo(function WhatsAppScreen({ now }: { now: number }) {
  const t = useTranslations('LoginPage.scene');
  const placeholder = useTranslations('PhoneFrame')('message');
  const question = [...t('question')];
  const progress = (now - SCENE.type) / (SCENE.send - SCENE.type - 250);
  const typed = now < SCENE.send ? question.slice(0, Math.max(0, Math.floor(progress * question.length))) : [];
  const keyboard = now >= SCENE.keyboard && now < SCENE.send + 500;
  const Ticks = now >= SCENE.delivered ? CheckCheck : Check;
  return (
    <div className="relative flex h-full w-full shrink-0 flex-col">
      <div className={cn('flex shrink-0 items-center gap-2 border-b px-2 pt-1 pb-2', wa.bar, wa.line)}>
        <ChevronLeft className={cn('size-5', wa.icon)} />
        <span className="flex size-8 items-center justify-center rounded-full bg-[#a0522d] text-[13px] font-semibold text-white">B</span>
        <span className="min-w-0 flex-1 leading-tight">
          <span className="block truncate text-[13.5px] font-semibold">{t('business')}</span>
          <span className={cn('block text-[11px]', wa.muted)}>{t('online')}</span>
        </span>
        <span className={cn('flex gap-3 pr-1', wa.icon)}><Video className="size-[18px]" /><Phone className="size-4" /></span>
      </div>
      <div className={cn('flex min-h-0 flex-1 flex-col justify-end overflow-hidden px-2.5 pt-2', wa.wallpaper)}>
        <Message on={now >= SCENE.offer}>
          <div className={cn('w-[88%] rounded-xl rounded-tl-sm p-1', wa.incoming)}>
            <div className="overflow-hidden rounded-lg">
              <Photo src={TAN} className={cn('aspect-[3/2] w-full transition-[filter] duration-700', now < SCENE.offer + 800 && 'blur-md')} />
            </div>
            <p className="px-1.5 pt-1.5 pb-1 text-[13px] leading-snug">{t('offer')}</p>
          </div>
        </Message>
        <Message on={now >= SCENE.send} mine>
          <p className={cn('flex items-end gap-1.5 rounded-xl rounded-tr-sm px-2.5 py-1.5 text-[13px]', wa.outgoing)}>
            {t('question')}
            <Ticks className={cn('size-3.5 shrink-0 transition-colors', now >= SCENE.read ? 'text-[#34a5e0]' : 'opacity-50')} />
          </p>
        </Message>
        <Message on={now >= SCENE.typing && now < SCENE.answer}><Typing className={wa.incoming} /></Message>
        <Message on={now >= SCENE.answer}>
          <div className={cn('max-w-[88%] rounded-xl rounded-tl-sm', wa.incoming)}>
            <p className="flex items-center gap-1 px-2.5 pt-1.5 text-[12px] font-medium text-[#a8480c] dark:text-[#f5a25d]"><KhagaIcon className="size-4" />Khaga AI</p>
            <p className="px-2.5 pt-0.5 pb-1.5 text-[13px] leading-snug break-keep">{t('answer')}</p>
            <p className={cn('relative border-t py-1.5 text-center text-[13px] font-medium', wa.line, wa.action)}>
              {t('pay')}
              <Tap on={now >= SCENE.tapPay && now < SCENE.sheet + 100} />
            </p>
          </div>
        </Message>
        <Message on={now >= SCENE.confirmed}>
          <p className={cn('flex max-w-[88%] items-start gap-1.5 rounded-xl rounded-tl-sm px-2.5 py-2 text-[13px] leading-snug break-keep', wa.incoming)}>
            <span className="mt-px flex size-4 shrink-0 items-center justify-center rounded-full bg-[#1f9d4d] text-white"><Check className="size-2.5" strokeWidth={4} /></span>
            {t('confirmed')}
          </p>
        </Message>
      </div>
      <div className={cn('flex shrink-0 items-center gap-1.5 px-2 pt-1.5 pb-1', wa.screen)}>
        <span className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-full bg-white px-2.5 dark:bg-[#1f2c34]">
          <Smile className={cn('size-4 shrink-0', wa.muted)} />
          <span className={cn('min-w-0 flex-1 truncate text-[13px]', !typed.length && wa.muted)}>
            {typed.length ? typed.join('') : keyboard ? '' : placeholder}
            {keyboard && now < SCENE.send && <i className={styles.caret} />}
          </span>
          <Paperclip className={cn('size-3.5 shrink-0 -rotate-45', wa.muted)} />
          <Camera className={cn('size-4 shrink-0', wa.muted)} />
        </span>
        <span className="relative flex size-8 shrink-0 items-center justify-center rounded-full bg-[#00a884] text-white">
          {typed.length ? <Send className="size-3.5" /> : <Mic className="size-4" />}
          <Tap on={now >= SCENE.send - 250 && now < SCENE.send + 150} />
        </span>
      </div>
      <Keyboard open={keyboard} letter={typed.at(-1)} />
      <PaymentSheet now={now} />
    </div>
  );
});

const KEYS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const keyFace = 'rounded-[5px] bg-white text-black shadow-[0_1px_0_rgb(0_0_0/0.3)] dark:bg-[#6b6b6e] dark:text-white';

const Keyboard = memo(function Keyboard({ open, letter }: { open: boolean; letter?: string }) {
  return (
    <div className={cn(styles.keyboard, open && styles.keyboardOn, 'shrink-0 bg-[#d3d6dc] dark:bg-[#2b2b2d]')}>
      <div className="min-h-0 overflow-hidden">
        <div className="flex flex-col gap-1.5 px-1 pt-2 pb-1">
          {KEYS.map((row) => (
            <div key={row} className="flex justify-center gap-[3px]">
              {[...row].map((key) => (
                <span key={key} className={cn('flex h-[27px] w-[22px] items-center justify-center text-[13px]', keyFace,
                  key === letter?.toLowerCase() && 'z-10 -translate-y-1.5 scale-125')}>{key}</span>
              ))}
            </div>
          ))}
          <span className={cn('mx-auto h-[26px] w-[130px]', keyFace, letter === ' ' && 'bg-[#aeb3be] dark:bg-[#4a4a4d]')} />
        </div>
      </div>
    </div>
  );
});

function PaymentSheet({ now }: { now: number }) {
  const t = useTranslations('LoginPage.scene');
  const open = now >= SCENE.sheet && now < SCENE.sheetDown;
  return (
    <div className={cn('absolute inset-0 flex items-end bg-black/45 transition-opacity duration-300', !open && 'opacity-0')}>
      <div className={cn('relative w-full overflow-hidden rounded-t-[22px] bg-white px-4 pt-2 pb-4 text-[#1d1d1f] transition-transform duration-500 ease-(--motion-ease-out) dark:bg-[#1c1c1e] dark:text-white', !open && 'translate-y-full')}>
        <span className="mx-auto mb-3 block h-1 w-9 rounded-full bg-black/15 dark:bg-white/25" />
        <div className="flex items-center gap-2.5">
          <Photo src={TAN} className="size-11 rounded-lg" />
          <span className="min-w-0 flex-1 leading-tight">
            <span className="block truncate text-[13px] font-semibold">{t('business')}</span>
            <span className="block text-[12px] text-black/60 dark:text-white/65">{t('offerItem')}</span>
          </span>
        </div>
        <p className="mt-3 text-[30px] leading-none font-semibold tracking-tight tabular-nums">{t('price')}</p>
        <p className="mt-3 flex items-center justify-between rounded-xl bg-black/[0.05] px-3 py-2.5 text-[13px] font-medium dark:bg-white/10">
          UPI
          <span className="flex size-4 items-center justify-center rounded-full bg-[#0071e3] text-white"><Check className="size-2.5" strokeWidth={4} /></span>
        </p>
        <p className="relative mt-3 flex h-10 items-center justify-center gap-2 rounded-full bg-[#0071e3] text-[14px] font-semibold text-white">
          {now >= SCENE.processing && <LoaderCircle className="size-4 animate-spin" />}
          {now >= SCENE.processing ? t('processing') : t('pay')}
          <Tap on={now >= SCENE.tapConfirm && now < SCENE.processing + 100} />
        </p>
        <div className={cn(styles.paid, now >= SCENE.paid && styles.paidOn)}>
          <svg viewBox="0 0 64 64" className="size-16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="32" cy="32" r="30" strokeWidth="3.5" pathLength="1" />
            <path d="M20 33l8.5 8.5L45 24" strokeWidth="5" pathLength="1" />
          </svg>
          <p className="mt-2.5 text-[15px] font-semibold">{t('paid')}</p>
          <p className="text-[13px] opacity-85">{t('price')}</p>
        </div>
      </div>
    </div>
  );
}

const ShopAvatar = () => (
  <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[#a0522d] text-[12px] font-semibold text-white ring-2 ring-[#d6338a] ring-offset-2 ring-offset-white dark:ring-offset-black">B</span>
);

function Comment({ on, who, initial, tone, reply, children }: { on: boolean; who: string; initial: string; tone: string; reply?: boolean; children: ReactNode }) {
  return (
    <Message on={on}>
      <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white', tone, reply && 'ml-7')}>{initial}</span>
      <p className="ml-2 pt-0.5 text-[13px] leading-snug"><b className="font-semibold">{who}</b> {children}</p>
    </Message>
  );
}

const InstagramScreen = memo(function InstagramScreen({ now }: { now: number }) {
  const t = useTranslations('LoginPage.scene');
  const liked = now >= SCENE.like;
  return (
    <div className={cn('relative h-full w-full shrink-0 overflow-hidden', ig.screen)}>
      <div className="flex items-center gap-3 px-3.5 pt-2 pb-3"><ShopAvatar /><span className="text-[13px] font-semibold">blossom.studio</span></div>
      <div className="relative">
        <Photo src={TAN} className="h-[232px] w-full" />
        <Heart className={cn(styles.bigHeart, liked && styles.bigHeartOn)} fill="white" strokeWidth={0} />
      </div>
      <div className="flex items-center gap-3.5 px-3 pt-2.5">
        <Heart className={cn('size-[22px] transition-[scale,color] duration-300', liked && 'scale-110 fill-[#ff3040] text-[#ff3040]')} />
        <MessageCircle className="size-[21px] -scale-x-100" /><Send className="size-5" /><Bookmark className="ml-auto size-[21px]" />
      </div>
      <p className="px-3 pt-1.5 pb-2 text-[13px] font-semibold tabular-nums">{t('likes', { count: liked ? 285 : 284 })}</p>
      <div className="px-3">
        <Comment on who="riya.d" initial="R" tone="bg-[#0f7d72]">{t('commentFirst')}</Comment>
        <Comment on={now >= SCENE.comment} who="meera.k" initial="M" tone="bg-[#7a5af0]">{t('comment')}</Comment>
        <Comment on={now >= SCENE.reply} who="blossom.studio" initial="B" tone="bg-[#a0522d]" reply>{t('commentReply')}</Comment>
      </div>

      {/* The customer opens Direct: the details are already there. */}
      <div className={cn('absolute inset-0 flex flex-col transition-transform duration-500 ease-(--motion-ease-out)', ig.screen, now < SCENE.direct && 'translate-x-full')}>
        <div className={cn('flex items-center gap-2.5 border-b px-2 pt-2 pb-3', ig.line)}>
          <ChevronLeft className="size-5" /><ShopAvatar />
          <span className="ml-1 flex-1 leading-tight">
            <span className="block text-[13px] font-semibold">{t('business')}</span>
            <span className={cn('block text-[11px]', ig.muted)}>blossom.studio</span>
          </span>
          <Phone className="size-4" /><Video className="mr-1 ml-2 size-[18px]" />
        </div>
        <div className="flex min-h-0 flex-1 flex-col justify-end px-2.5">
          <Message on={now >= SCENE.blue}><Photo src={BLUE} className="aspect-[3/2] w-[82%] rounded-2xl" /></Message>
          <Message on={now >= SCENE.blue + 500}><p className={cn('max-w-[82%] rounded-[18px] px-3 py-2 text-[13px] leading-snug', ig.incoming)}>{t('directOffer')}</p></Message>
          <Message on={now >= SCENE.typingBack && now < SCENE.take} mine><Typing className="bg-[#7c3aed] text-white" /></Message>
          <Message on={now >= SCENE.take} mine><p className="rounded-[18px] bg-[#7c3aed] px-3 py-2 text-[13px] leading-snug text-white">{t('directReply')}</p></Message>
        </div>
        <div className="px-2 pb-1.5">
          <span className={cn('flex h-9 items-center gap-2 rounded-full pr-3 pl-1', ig.field)}>
            <span className="flex size-7 items-center justify-center rounded-full bg-[#3797f0] text-white"><Camera className="size-4" /></span>
            <Mic className="ml-auto size-4" />
          </span>
        </div>
      </div>
    </div>
  );
});

const WEEK = [42, 55, 38, 61, 70, 58, 100];
const ORDERS = [
  { name: 'Priya', channel: 'whatsapp', image: TAN },
  { name: 'Meera', channel: 'instagram', image: BLUE },
  { name: 'Arjun', channel: 'whatsapp', image: TAN },
] as const;

/** The shop's own phone: both orders are in today's sales. */
const SalesScreen = memo(function SalesScreen({ now }: { now: number }) {
  const t = useTranslations('LoginPage.scene');
  const money = new Intl.NumberFormat(useLocale());
  const since = now - SCENE.sales;
  const grown = since > 350;
  const part = 1 - (1 - Math.min(1, Math.max(0, (since - 350) / 1900))) ** 3;
  const quiet = 'text-[12px] text-black/60 dark:text-white/65';
  return (
    <div className="flex h-full w-full shrink-0 flex-col bg-[#f5f5f7] px-3 pt-2 text-[#1d1d1f] dark:bg-[#0f0f10] dark:text-white">
      <p className="flex items-center gap-2 px-1 text-[13px] font-semibold"><KhagaIcon className="size-6" />{t('business')}</p>
      <div className="mt-2.5 rounded-2xl bg-white p-3.5 dark:bg-[#1c1c1e]">
        <p className={quiet}>{t('salesTitle')}</p>
        <p className="mt-0.5 text-[30px] leading-tight font-semibold tracking-tight tabular-nums">₹{money.format(Math.round(48690 * part))}</p>
        <div className="mt-3 flex h-[92px] items-end gap-2">
          {WEEK.map((height, index) => (
            <span key={index} className={cn('flex-1 rounded-t-[5px] transition-[height] duration-1000 ease-(--motion-ease-out)', index === 6 ? 'bg-[#f07a1c]' : 'bg-[#f07a1c]/25')}
              style={{ height: grown ? `${height}%` : '4%', transitionDelay: grown ? `${index * 70}ms` : '0ms' }} />
          ))}
        </div>
        <p className={cn('mt-1.5', quiet)}>{t('salesHint')}</p>
      </div>
      <div className="mt-2.5">
        {ORDERS.map(({ name, channel, image }, index) => (
          <Message key={name} on={since >= 1300 + index * 650}>
            <div className="flex w-full items-center gap-2.5 rounded-2xl bg-white p-2.5 dark:bg-[#1c1c1e]">
              <span className="relative shrink-0">
                <Photo src={image} className="size-10 rounded-lg" />
                <ChannelGlyph channel={channel} className="absolute -right-1 -bottom-1 ring-2 ring-white dark:ring-[#1c1c1e]" />
              </span>
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block text-[13px] font-semibold">{name}</span>
                <span className={cn('block truncate', quiet)}>{t('offerItem')}</span>
              </span>
              <span className="text-[13px] font-semibold tabular-nums">{t('price')}</span>
            </div>
          </Message>
        ))}
      </div>
    </div>
  );
});

export function ScenePhone({ now }: { now: number }) {
  const page = now >= SCENE.sales ? 2 : now >= SCENE.instagram ? 1 : 0;
  const plain = 'bg-[#f5f5f7] dark:bg-[#0f0f10]';
  return (
    <div className={styles.phone}>
      <div className={cn(styles.screen, 'text-[#111] dark:text-white', [wa.screen, ig.bar, plain][page])}>
        <div className={cn('relative z-10 flex h-8 shrink-0 items-center justify-between px-5 pt-1 text-[12px] font-semibold', [wa.bar, ig.bar, plain][page])}>
          <span className="tabular-nums">9:41</span>
          <span className="absolute top-2 left-1/2 h-5 w-[76px] -translate-x-1/2 rounded-full bg-black" />
          <span className="flex items-center gap-1"><Signal className="size-3" strokeWidth={2.5} /><Wifi className="size-3" strokeWidth={2.5} /><BatteryFull className="size-4" /></span>
        </div>
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <div className={cn('flex h-full', now > 200 && 'transition-transform duration-700 ease-(--motion-ease-out) motion-reduce:transition-none')} style={{ transform: `translateX(-${page * 100}%)` }}>
            {/* Each screen's time stops outside its own part, so only the one on show draws again. */}
            <WhatsAppScreen now={Math.min(now, SCENE.instagram)} />
            <InstagramScreen now={Math.min(Math.max(now, SCENE.instagram), SCENE.sales)} />
            <SalesScreen now={Math.min(Math.max(now, SCENE.sales), SCENE.sales + 3500)} />
          </div>
        </div>
        <span className={cn('flex h-4 shrink-0 items-center justify-center', [wa.screen, ig.bar, plain][page])}><i className="h-1 w-24 rounded-full bg-black/80 dark:bg-white/70" /></span>
        {/* The film starts again behind a short fade. */}
        <span className={cn('pointer-events-none absolute inset-0 z-20 bg-black transition-opacity duration-500', now < SCENE.end - 600 && 'opacity-0')} />
      </div>
      <span className={styles.glass} />
    </div>
  );
}
