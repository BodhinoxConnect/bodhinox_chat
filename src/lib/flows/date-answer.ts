/**
 * The "Date" answer of an Ask question step (docs/v1-ui/DATE_ANSWER_PLAN.md): the step's options,
 * what customers type in English, Spanish, Portuguese or Korean, the allowed days, and the friendly
 * date. Pure and client-safe (no database, no server imports), so the flow editor, Preview and the
 * engine read a step the same way.
 *
 * Days are plain calendar days, YYYY-MM-DD, in the business's time zone (InboxSettings timezone):
 * "today" is the business's today, not the server's or the customer's.
 */

import { isHoliday, WEEKDAYS, type Holiday, type Weekday, type WorkingHours } from "@/lib/inbox/working-hours";
import { parseDateInput } from "./input-formats";

export type DateQuick = "today" | "tomorrow";
export type DateWindow = "any" | "future";
export type DateLanguage = "en" | "es" | "pt" | "ko";

export const DATE_QUICK_CHOICES: readonly DateQuick[] = ["today", "tomorrow"];
export const DATE_MAX_DAYS_LIMIT = 365;
/** Reply ids of the date taps. Never a stored answer: a tap is turned into a day first. */
export const DATE_REPLY_IDS = { today: "__date:today", tomorrow: "__date:tomorrow", pick: "__date:pick" } as const;

export interface DateAnswer {
  quick: DateQuick[];
  calendar: boolean;
  window: DateWindow;
  /** How many days ahead may be picked (counting today), or null for no limit. */
  maxDays: number | null;
  skipClosed: boolean;
}

/** The recommended setup, applied when an author switches a question's answer to Date. */
export const DATE_ANSWER_DEFAULTS = {
  date_quick: ["today", "tomorrow"] as DateQuick[],
  date_calendar: true,
  date_window: "future" as DateWindow,
  date_max_days: 60,
  date_skip_closed: true,
};

const DATE_FIELDS = ["date_quick", "date_calendar", "date_window", "date_max_days", "date_skip_closed"] as const;

/**
 * Whether a date step was set up with the Date answer options. A step saved before they existed
 * has none of them and behaves exactly as before (typing only, the two numeric formats, any day).
 */
export function usesDateAnswer(cfg: Record<string, unknown>): boolean {
  return cfg.validation === "date" && DATE_FIELDS.some((field) => cfg[field] !== undefined && cfg[field] !== null);
}

/** A date step's options; a step saved before these options existed reads as plain typing. */
export function readDateAnswer(cfg: Record<string, unknown>): DateAnswer {
  const quick = Array.isArray(cfg.date_quick)
    ? DATE_QUICK_CHOICES.filter((q) => (cfg.date_quick as unknown[]).includes(q))
    : [];
  const max = typeof cfg.date_max_days === "number" && Number.isFinite(cfg.date_max_days) && cfg.date_max_days >= 1
    ? Math.min(DATE_MAX_DAYS_LIMIT, Math.round(cfg.date_max_days)) : null;
  return {
    quick,
    calendar: cfg.date_calendar === true,
    window: cfg.date_window === "future" ? "future" : "any",
    maxDays: max,
    skipClosed: cfg.date_skip_closed === true,
  };
}

/** Whether the step offers taps (quick choices or a calendar) rather than typing only. */
export function offersDateTaps(answer: DateAnswer): boolean {
  return answer.quick.length > 0 || answer.calendar;
}

// ------------------------------------------------------------ days

/** The calendar day (YYYY-MM-DD) of an instant in an IANA zone; UTC for an unknown zone. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function toUtc(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function addDays(day: string, days: number): string {
  const date = toUtc(day);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** 0 = Sunday ... 6 = Saturday. */
function weekdayIndex(day: string): number {
  return toUtc(day).getUTCDay();
}

const SUNDAY_FIRST: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** A real calendar day, or null. */
function makeDay(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

/** A day and month with no year: the next such day from today (today included). */
function nextDayMonth(m: number, d: number, today: string): string | null {
  const year = Number(today.slice(0, 4));
  for (const y of [year, year + 1, year + 2, year + 3, year + 4]) {
    const day = makeDay(y, m, d);
    if (day && day >= today) return day;
  }
  return null;
}

// ------------------------------------------------------------ words

/** Lower case, accents dropped, Korean kept whole (NFD splits Hangul, NFC puts it back). */
function fold(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").normalize("NFC").toLowerCase();
}

type Lang = DateLanguage;
const words = (entries: Record<string, Lang[]>) => new Map(Object.entries(entries).map(([w, l]) => [fold(w), l]));

const TODAY = words({ today: ["en"], hoy: ["es"], hoje: ["pt"], "오늘": ["ko"] });
const TOMORROW = words({ tomorrow: ["en"], tmrw: ["en"], "mañana": ["es"], "amanhã": ["pt"], "내일": ["ko"] });
const AFTER_TOMORROW = words({ "day after tomorrow": ["en"], "pasado mañana": ["es"], "depois de amanhã": ["pt"], "모레": ["ko"] });

const MONTHS: Array<[number, Record<string, Lang[]>]> = [
  [1, { jan: ["en", "pt"], january: ["en"], ene: ["es"], enero: ["es"], janeiro: ["pt"] }],
  [2, { feb: ["en", "es"], february: ["en"], febrero: ["es"], fev: ["pt"], fevereiro: ["pt"] }],
  [3, { mar: ["en", "es", "pt"], march: ["en"], marzo: ["es"], "março": ["pt"] }],
  [4, { apr: ["en"], april: ["en"], abr: ["es", "pt"], abril: ["es", "pt"] }],
  [5, { may: ["en", "es"], mayo: ["es"], mai: ["pt"], maio: ["pt"] }],
  [6, { jun: ["en", "es", "pt"], june: ["en"], junio: ["es"], junho: ["pt"] }],
  [7, { jul: ["en", "es", "pt"], july: ["en"], julio: ["es"], julho: ["pt"] }],
  [8, { aug: ["en"], august: ["en"], ago: ["es", "pt"], agosto: ["es", "pt"] }],
  [9, { sep: ["en", "es"], sept: ["en", "es"], september: ["en"], septiembre: ["es"], setiembre: ["es"], set: ["pt"], setembro: ["pt"] }],
  [10, { oct: ["en", "es"], october: ["en"], octubre: ["es"], out: ["pt"], outubro: ["pt"] }],
  [11, { nov: ["en", "es", "pt"], november: ["en"], noviembre: ["es"], novembro: ["pt"] }],
  [12, { dec: ["en"], december: ["en"], dic: ["es"], diciembre: ["es"], dez: ["pt"], dezembro: ["pt"] }],
];
const MONTH_WORDS = new Map<string, { month: number; langs: Lang[] }>();
for (const [month, entries] of MONTHS) for (const [w, langs] of words(entries)) MONTH_WORDS.set(w, { month, langs });

const WEEKDAY_WORDS_RAW: Array<[number, Record<string, Lang[]>]> = [
  [0, { sun: ["en"], sunday: ["en"], domingo: ["es", "pt"], "일요일": ["ko"] }],
  [1, { mon: ["en"], monday: ["en"], lunes: ["es"], segunda: ["pt"], "segunda-feira": ["pt"], "월요일": ["ko"] }],
  [2, { tue: ["en"], tues: ["en"], tuesday: ["en"], martes: ["es"], "terça": ["pt"], "terça-feira": ["pt"], "화요일": ["ko"] }],
  [3, { wed: ["en"], wednesday: ["en"], "miércoles": ["es"], quarta: ["pt"], "quarta-feira": ["pt"], "수요일": ["ko"] }],
  [4, { thu: ["en"], thur: ["en"], thurs: ["en"], thursday: ["en"], jueves: ["es"], quinta: ["pt"], "quinta-feira": ["pt"], "목요일": ["ko"] }],
  [5, { fri: ["en"], friday: ["en"], viernes: ["es"], sexta: ["pt"], "sexta-feira": ["pt"], "금요일": ["ko"] }],
  [6, { sat: ["en"], saturday: ["en"], "sábado": ["es", "pt"], "토요일": ["ko"] }],
];
const WEEKDAY_WORDS = new Map<string, { index: number; langs: Lang[] }>();
for (const [index, entries] of WEEKDAY_WORDS_RAW) for (const [w, langs] of words(entries)) WEEKDAY_WORDS.set(w, { index, langs });

/** Words around a day that change nothing: "next friday", "el viernes", "na sexta", "이번 금요일", "on 24 dec". */
const FILLER = new Set(["next", "this", "on", "the", "of", "coming", "de", "del", "el", "la", "proximo", "proxima", "este", "esta",
  "que", "viene", "o", "a", "na", "no", "em", "dia", "day", "이번", "다음", "오는"].map(fold));

const ORDINAL = /^(\d{1,2})(?:st|nd|rd|th|º|ª|°)?$/;

/** The one language a set of matched words agrees on, or undefined. */
function langOf(...sets: Lang[][]): Lang | undefined {
  const all = sets.flat();
  const unique = [...new Set(all)];
  if (unique.length === 1) return unique[0];
  // Shared words ("mar", "jun") narrow nothing; a word of one language decides.
  const single = sets.filter((s) => s.length === 1).map((s) => s[0]);
  return single.length && single.every((l) => l === single[0]) ? single[0] : undefined;
}

export interface ParsedDate {
  /** YYYY-MM-DD. */
  day: string;
  /** The language the words were in, when they say so ("mañana" is Spanish; "24/12" says nothing). */
  lang?: DateLanguage;
}

/**
 * What a customer typed, as a day, or null. Understands parseDateInput's two formats (2026-12-24,
 * 24/12/2026), a day and month with no year ("24/12", "24 dec", "24 de diciembre", "12월 24일": the
 * next such day, today included), today / tomorrow / the day after, and a weekday ("friday", "next
 * friday", "el viernes", "na sexta", "금요일": the nearest one after today).
 */
export function parseDateAnswer(raw: string, today: string): ParsedDate | null {
  const text = raw.trim();
  if (!text || text.length > 80) return null;
  const exact = parseDateInput(text);
  if (exact) return { day: exact };

  const folded = fold(text).replace(/[!?¡¿.,]+$/g, "").replace(/\s+/g, " ").trim();
  // Korean: (2026년) 12월 24일, spaces optional.
  const korean = /^(?:(\d{4})\s*년\s*)?(\d{1,2})\s*월\s*(\d{1,2})\s*일(?:\s*에)?$/.exec(folded);
  if (korean) {
    const [, y, m, d] = korean;
    const day = y ? makeDay(Number(y), Number(m), Number(d)) : nextDayMonth(Number(m), Number(d), today);
    return day ? { day, lang: "ko" } : null;
  }
  // Day and month with no year, day first: 24/12, 24-12, 24.12.
  const dayMonth = /^(\d{1,2})[/.-](\d{1,2})$/.exec(folded);
  if (dayMonth) {
    const day = nextDayMonth(Number(dayMonth[2]), Number(dayMonth[1]), today);
    return day ? { day } : null;
  }
  const phrase = (map: Map<string, Lang[]>) => map.get(folded.replace(/에$/, ""));
  const todayLang = phrase(TODAY);
  if (todayLang) return { day: today, lang: todayLang[0] };
  const afterLang = phrase(AFTER_TOMORROW);
  if (afterLang) return { day: addDays(today, 2), lang: afterLang[0] };
  const tomorrowLang = phrase(TOMORROW);
  if (tomorrowLang) return { day: addDays(today, 1), lang: tomorrowLang[0] };

  const tokens = folded.split(/[\s,]+/).map((t) => t.replace(/에$/, "")).filter((t) => t && !FILLER.has(t));
  // A weekday on its own: the nearest one after today.
  if (tokens.length === 1 && WEEKDAY_WORDS.has(tokens[0])) {
    const { index, langs } = WEEKDAY_WORDS.get(tokens[0])!;
    const ahead = ((index - weekdayIndex(today) + 7) % 7) || 7;
    return { day: addDays(today, ahead), lang: langOf(langs) };
  }
  // A weekday before a date ("thu 24 dec") adds nothing: the date decides.
  const rest = tokens.length > 2 && WEEKDAY_WORDS.has(tokens[0]) ? tokens.slice(1) : tokens;
  // Day and month name in either order, optional year: "24 dec", "dec 24th", "24 de diciembre de 2026".
  if (rest.length === 2 || rest.length === 3) {
    const [a, b, year] = rest;
    const monthFirst = MONTH_WORDS.get(a) && ORDINAL.test(b);
    const dayFirst = ORDINAL.test(a) && MONTH_WORDS.get(b);
    if ((monthFirst || dayFirst) && (year === undefined || /^\d{4}$/.test(year))) {
      const month = MONTH_WORDS.get(monthFirst ? a : b)!;
      const d = Number(ORDINAL.exec(monthFirst ? b : a)![1]);
      const day = year ? makeDay(Number(year), month.month, d) : nextDayMonth(month.month, d, today);
      return day ? { day, lang: langOf(month.langs) } : null;
    }
  }
  return null;
}

// ------------------------------------------------------------ allowed days

export type DateRefusal = "past" | "too_far" | "closed";

export interface DateCheck {
  ok: boolean;
  reason?: DateRefusal;
  /** The next day that would be accepted, when there is one in reach. */
  next?: string | null;
}

/** True when the schedule has no open hours at all: working hours are not set, so no day is closed. */
function noSchedule(hours: WorkingHours | null | undefined): boolean {
  return !hours || WEEKDAYS.every((day) => (hours[day]?.length ?? 0) === 0);
}

/** No open hours that weekday, or a holiday (v3.0-c), which closes the day also when no week is set. */
function isClosed(day: string, hours: WorkingHours | null | undefined, holidays?: readonly Holiday[]): boolean {
  if (isHoliday(holidays, day)) return true;
  if (noSchedule(hours)) return false;
  return (hours![SUNDAY_FIRST[weekdayIndex(day)]]?.length ?? 0) === 0;
}

/** The last day the step accepts, or null for no limit. */
function lastDay(answer: DateAnswer, today: string): string | null {
  return answer.maxDays ? addDays(today, answer.maxDays - 1) : null;
}

function accepted(day: string, answer: DateAnswer, today: string, hours: WorkingHours | null | undefined,
  holidays?: readonly Holiday[]): DateRefusal | null {
  if (answer.window === "future" && day < today) return "past";
  const last = lastDay(answer, today);
  if (last && day > last) return "too_far";
  if (answer.skipClosed && isClosed(day, hours, holidays)) return "closed";
  return null;
}

/** The first accepted day on or after `from`, within the step's reach, or null. */
export function nextAllowedDay(from: string, answer: DateAnswer, today: string, hours?: WorkingHours | null,
  holidays?: readonly Holiday[]): string | null {
  let day = answer.window === "future" && from < today ? today : from;
  for (let i = 0; i < 400; i++, day = addDays(day, 1)) {
    const refusal = accepted(day, answer, today, hours, holidays);
    if (!refusal) return day;
    if (refusal === "too_far") return null;
  }
  return null;
}

/** Whether the step accepts the day, and if not why and the next day it would accept. */
export function checkDateAnswer(day: string, answer: DateAnswer, today: string, hours?: WorkingHours | null,
  holidays?: readonly Holiday[]): DateCheck {
  const reason = accepted(day, answer, today, hours, holidays);
  if (!reason) return { ok: true };
  if (reason === "too_far") return { ok: false, reason, next: null };
  // A past day: the next open day from today. A closed day: the next open day after it.
  return { ok: false, reason, next: nextAllowedDay(reason === "past" ? today : addDays(day, 1), answer, today, hours, holidays) };
}

/** The calendar's first and last pickable day (YYYY-MM-DD), or undefined for no bound. */
export function dateBounds(answer: DateAnswer, today: string): { min?: string; max?: string } {
  return {
    min: answer.window === "future" ? today : undefined,
    max: lastDay(answer, today) ?? undefined,
  };
}

// ------------------------------------------------------------ friendly text

const SHORT: Record<Lang, { days: string[]; months: string[] }> = {
  en: { days: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], months: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] },
  es: { days: ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"], months: ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sept", "oct", "nov", "dic"] },
  pt: { days: ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"], months: ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"] },
  ko: { days: ["일", "월", "화", "수", "목", "금", "토"], months: [] },
};

/** "Thu, 24 Dec" (en), "jue, 24 dic" (es), "qui, 24 dez" (pt), "12월 24일 (목)" (ko). */
export function formatDateText(day: string, lang: DateLanguage = "en"): string {
  const [, m, d] = day.split("-").map(Number);
  const wd = weekdayIndex(day);
  const names = SHORT[lang] ?? SHORT.en;
  if (lang === "ko") return `${m}월 ${d}일 (${names.days[wd]})`;
  return `${names.days[wd]}, ${d} ${names.months[m - 1]}`;
}

/** The app's language (NEXT_PUBLIC_APP_LOCALE), the default for words sent before the customer wrote any. */
export function appDateLanguage(): DateLanguage {
  const env = typeof process !== "undefined" ? process.env.NEXT_PUBLIC_APP_LOCALE : undefined;
  return env === "es" || env === "pt" || env === "ko" ? env : "en";
}

/** What the customer reads: the tap labels and the polite re-asks, in each language. */
const CUSTOMER_TEXT: Record<Lang, {
  today: string; tomorrow: string; pick: string; other: string; typeIt: string;
  past: string; closed: string; tooFar: (n: number) => string; howAbout: (next: string) => string;
}> = {
  en: {
    today: "Today", tomorrow: "Tomorrow", pick: "Pick a date", other: "Other date",
    typeIt: "Type the date, for example 24/12.",
    past: "That day has already passed.", closed: "We're closed on {day}.",
    tooFar: (n) => `We take dates up to ${n} days ahead. Please pick an earlier day.`, howAbout: (next) => `How about ${next}?`,
  },
  es: {
    today: "Hoy", tomorrow: "Mañana", pick: "Elegir fecha", other: "Otra fecha",
    typeIt: "Escribe la fecha, por ejemplo 24/12.",
    past: "Ese día ya pasó.", closed: "El {day} estamos cerrados.",
    tooFar: (n) => `Aceptamos fechas hasta ${n} días antes. Elige un día más cercano.`, howAbout: (next) => `¿Qué tal el ${next}?`,
  },
  pt: {
    today: "Hoje", tomorrow: "Amanhã", pick: "Escolher data", other: "Outra data",
    typeIt: "Digite a data, por exemplo 24/12.",
    past: "Esse dia já passou.", closed: "Estamos fechados em {day}.",
    tooFar: (n) => `Aceitamos datas até ${n} dias à frente. Escolha um dia mais próximo.`, howAbout: (next) => `Que tal ${next}?`,
  },
  ko: {
    today: "오늘", tomorrow: "내일", pick: "날짜 선택", other: "다른 날짜",
    typeIt: "날짜를 입력해 주세요. 예: 24/12",
    past: "이미 지난 날짜입니다.", closed: "{day}은 휴무일입니다.",
    tooFar: (n) => `${n}일 이내의 날짜만 받을 수 있어요. 더 가까운 날을 골라 주세요.`, howAbout: (next) => `${next}은 어떠세요?`,
  },
};

export function dateWords(lang: DateLanguage = "en") {
  return CUSTOMER_TEXT[lang] ?? CUSTOMER_TEXT.en;
}

/** The polite re-ask for a refused day: the reason, then the next open day when there is one. */
export function refusalText(check: DateCheck, day: string, answer: DateAnswer, lang: DateLanguage = "en"): string {
  const w = dateWords(lang);
  const reason = check.reason === "past" ? w.past
    : check.reason === "closed" ? w.closed.replace("{day}", formatDateText(day, lang))
    : w.tooFar(answer.maxDays ?? 0);
  return check.next ? `${reason} ${w.howAbout(formatDateText(check.next, lang))}` : reason;
}

export interface DateTap {
  id: string;
  title: string;
}

/**
 * The taps a date step sends: the quick choices, then "Pick a date" (WhatsApp, where the calendar
 * opens) or "Other date" (Instagram, where the customer types it) when the calendar is on.
 */
export function dateTaps(answer: DateAnswer, channel: "whatsapp" | "instagram", lang: DateLanguage = "en"): DateTap[] {
  const w = dateWords(lang);
  const taps: DateTap[] = answer.quick.map((q) => ({ id: DATE_REPLY_IDS[q], title: q === "today" ? w.today : w.tomorrow }));
  if (answer.calendar) taps.push({ id: DATE_REPLY_IDS.pick, title: channel === "whatsapp" ? w.pick : w.other });
  return taps;
}

export type DateReply =
  | { kind: "answer"; day: string; text: string }
  | { kind: "refused"; text: string }
  | { kind: "pick" }
  | { kind: "invalid" };

/**
 * A customer's reply to a Date answer step: a tap, a typed day or a calendar day, checked against
 * the step's allowed days. `answer` and `text` are what the engine stores (vars[key], vars[key_text]).
 */
export function decideDateReply(
  input: { tap?: string; text?: string; picked?: string },
  answer: DateAnswer,
  today: string,
  hours?: WorkingHours | null,
  lang: DateLanguage = appDateLanguage(),
  holidays?: readonly Holiday[],
): DateReply {
  let parsed: ParsedDate | null = null;
  if (input.tap !== undefined) {
    if (input.tap === DATE_REPLY_IDS.pick && answer.calendar) return { kind: "pick" };
    if (input.tap === DATE_REPLY_IDS.today && answer.quick.includes("today")) parsed = { day: today };
    else if (input.tap === DATE_REPLY_IDS.tomorrow && answer.quick.includes("tomorrow")) parsed = { day: addDays(today, 1) };
    else return { kind: "invalid" };
  } else if (input.picked !== undefined) {
    const day = parseDateInput(input.picked.trim());
    parsed = day ? { day } : null;
  } else {
    parsed = parseDateAnswer(input.text ?? "", today);
  }
  if (!parsed) return { kind: "invalid" };
  const language = parsed.lang ?? lang;
  const check = checkDateAnswer(parsed.day, answer, today, hours, holidays);
  if (!check.ok) return { kind: "refused", text: refusalText(check, parsed.day, answer, language) };
  return { kind: "answer", day: parsed.day, text: formatDateText(parsed.day, language) };
}
