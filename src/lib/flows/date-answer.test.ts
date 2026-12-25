import { describe, expect, it } from "vitest";

import {
  DATE_ANSWER_DEFAULTS, DATE_REPLY_IDS, checkDateAnswer, dateBounds, dateTaps, decideDateReply, formatDateText,
  offersDateTaps, parseDateAnswer, readDateAnswer, todayIn, usesDateAnswer,
} from "./date-answer";
import { parseDateInput } from "./input-formats";

// Tue 8 Dec 2026 in the business's zone.
const TODAY = "2026-12-08";
const WEEKDAYS_ONLY = {
  mon: [{ start: "09:00", end: "18:00" }], tue: [{ start: "09:00", end: "18:00" }], wed: [{ start: "09:00", end: "18:00" }],
  thu: [{ start: "09:00", end: "18:00" }], fri: [{ start: "09:00", end: "18:00" }],
};
const answer = readDateAnswer({ validation: "date", ...DATE_ANSWER_DEFAULTS });
const day = (text: string) => parseDateAnswer(text, TODAY)?.day ?? null;

describe("parseDateAnswer: four languages", () => {
  it("keeps accepting parseDateInput's two formats exactly", () => {
    for (const text of ["2026-12-24", "24/12/2026", "24-12-2026", "24.12.2026", "1/2/2027"]) {
      expect(day(text)).toBe(parseDateInput(text));
    }
    expect(day("31/02/2026")).toBeNull();
  });

  it("English", () => {
    expect(parseDateAnswer("today", TODAY)).toEqual({ day: TODAY, lang: "en" });
    expect(parseDateAnswer("Tomorrow!", TODAY)).toEqual({ day: "2026-12-09", lang: "en" });
    expect(day("day after tomorrow")).toBe("2026-12-10");
    expect(parseDateAnswer("next friday", TODAY)).toEqual({ day: "2026-12-11", lang: "en" });
    expect(day("friday")).toBe("2026-12-11");
    // The nearest one after today: "tuesday" on a Tuesday is next week's.
    expect(day("tuesday")).toBe("2026-12-15");
    expect(parseDateAnswer("24 dec", TODAY)).toEqual({ day: "2026-12-24", lang: "en" });
    expect(day("December 24th")).toBe("2026-12-24");
    expect(day("thu, 24 dec")).toBe("2026-12-24");
    expect(day("24 dec 2027")).toBe("2027-12-24");
  });

  it("Spanish", () => {
    expect(parseDateAnswer("hoy", TODAY)).toEqual({ day: TODAY, lang: "es" });
    expect(parseDateAnswer("mañana", TODAY)).toEqual({ day: "2026-12-09", lang: "es" });
    expect(day("manana")).toBe("2026-12-09");
    expect(day("pasado mañana")).toBe("2026-12-10");
    expect(parseDateAnswer("el próximo viernes", TODAY)).toEqual({ day: "2026-12-11", lang: "es" });
    expect(parseDateAnswer("24 de diciembre", TODAY)).toEqual({ day: "2026-12-24", lang: "es" });
    expect(day("24 dic")).toBe("2026-12-24");
  });

  it("Portuguese", () => {
    expect(parseDateAnswer("hoje", TODAY)).toEqual({ day: TODAY, lang: "pt" });
    expect(parseDateAnswer("amanhã", TODAY)).toEqual({ day: "2026-12-09", lang: "pt" });
    expect(day("depois de amanhã")).toBe("2026-12-10");
    expect(parseDateAnswer("na sexta", TODAY)).toEqual({ day: "2026-12-11", lang: "pt" });
    expect(day("sexta-feira")).toBe("2026-12-11");
    expect(parseDateAnswer("24 de dezembro", TODAY)).toEqual({ day: "2026-12-24", lang: "pt" });
  });

  it("Korean", () => {
    expect(parseDateAnswer("오늘", TODAY)).toEqual({ day: TODAY, lang: "ko" });
    expect(parseDateAnswer("내일", TODAY)).toEqual({ day: "2026-12-09", lang: "ko" });
    expect(day("모레")).toBe("2026-12-10");
    expect(parseDateAnswer("다음 금요일", TODAY)).toEqual({ day: "2026-12-11", lang: "ko" });
    expect(day("금요일에")).toBe("2026-12-11");
    expect(parseDateAnswer("12월 24일", TODAY)).toEqual({ day: "2026-12-24", lang: "ko" });
    expect(day("2027년 1월 5일")).toBe("2027-01-05");
  });

  it("a day and month with no year is the next such day, today included", () => {
    expect(parseDateAnswer("24/12", TODAY)).toEqual({ day: "2026-12-24" });
    expect(day("8/12")).toBe(TODAY);
    expect(day("7/12")).toBe("2027-12-07");
    expect(day("5 jan")).toBe("2027-01-05");
    // 29 Feb: the next leap year's.
    expect(day("29/2")).toBe("2028-02-29");
  });

  it("refuses what is not a day", () => {
    for (const text of ["", "soon", "32/12", "24 smarch", "next week", "a".repeat(100)]) expect(day(text)).toBeNull();
  });
});

describe("the business's today: midnight edges", () => {
  it("is the day in the business's zone, not the server's", () => {
    // 23:45 in India on 7 Dec is 18:15 UTC; 00:15 on 8 Dec is 18:45 UTC the same UTC day.
    expect(todayIn("Asia/Kolkata", new Date("2026-12-07T18:14:59Z"))).toBe("2026-12-07");
    expect(todayIn("Asia/Kolkata", new Date("2026-12-07T18:30:00Z"))).toBe("2026-12-08");
    expect(todayIn("Asia/Kolkata", new Date("2026-12-07T18:45:00Z"))).toBe("2026-12-08");
    // West of UTC: already 8 Dec in UTC, still 7 Dec in New York.
    expect(todayIn("America/New_York", new Date("2026-12-08T03:00:00Z"))).toBe("2026-12-07");
    expect(todayIn("America/New_York", new Date("2026-12-08T05:00:00Z"))).toBe("2026-12-08");
  });

  it("'tomorrow' just before and just after midnight", () => {
    const before = todayIn("Asia/Kolkata", new Date("2026-12-07T18:29:00Z"));
    const after = todayIn("Asia/Kolkata", new Date("2026-12-07T18:31:00Z"));
    expect(decideDateReply({ tap: DATE_REPLY_IDS.tomorrow }, answer, before, null, "en")).toMatchObject({ kind: "answer", day: "2026-12-08" });
    expect(decideDateReply({ tap: DATE_REPLY_IDS.tomorrow }, answer, after, null, "en")).toMatchObject({ kind: "answer", day: "2026-12-09" });
    // A day that was today a minute ago is in the past now.
    expect(decideDateReply({ text: "7/12/2026" }, answer, after, null, "en")).toMatchObject({ kind: "refused" });
  });

  it("an unknown zone falls back to UTC rather than throwing", () => {
    expect(todayIn("Not/AZone", new Date("2026-12-07T23:00:00Z"))).toBe("2026-12-07");
  });
});

describe("allowed days", () => {
  it("refuses a past day and names today's next open day", () => {
    expect(checkDateAnswer("2026-12-01", answer, TODAY, WEEKDAYS_ONLY)).toEqual({ ok: false, reason: "past", next: TODAY });
  });

  it("refuses a closed day and names the next open one after it", () => {
    // Sun 13 Dec is closed; Mon 14 Dec is open.
    expect(checkDateAnswer("2026-12-13", answer, TODAY, WEEKDAYS_ONLY)).toEqual({ ok: false, reason: "closed", next: "2026-12-14" });
    expect(checkDateAnswer("2026-12-14", answer, TODAY, WEEKDAYS_ONLY)).toEqual({ ok: true });
  });

  it("a holiday is a closed day, also without working hours, and is never suggested (v3.0-c)", () => {
    const holidays = [{ date: "2026-12-14", yearly: false }, { date: "2020-12-25", yearly: true }];
    expect(checkDateAnswer("2026-12-13", answer, TODAY, WEEKDAYS_ONLY, holidays)).toEqual({ ok: false, reason: "closed", next: "2026-12-15" });
    expect(checkDateAnswer("2026-12-25", answer, TODAY, null, holidays)).toEqual({ ok: false, reason: "closed", next: "2026-12-26" });
    expect(checkDateAnswer("2026-12-25", { ...answer, skipClosed: false }, TODAY, null, holidays)).toEqual({ ok: true });
    expect(decideDateReply({ text: "25/12/2026" }, answer, TODAY, null, "en", holidays)).toMatchObject({ kind: "refused" });
  });

  it("no working hours set means no day is closed", () => {
    expect(checkDateAnswer("2026-12-13", answer, TODAY, {})).toEqual({ ok: true });
    expect(checkDateAnswer("2026-12-13", answer, TODAY, null)).toEqual({ ok: true });
  });

  it("refuses a day past the max, counting today", () => {
    const week = { ...answer, maxDays: 7 };
    expect(checkDateAnswer("2026-12-14", week, TODAY)).toEqual({ ok: true });
    expect(checkDateAnswer("2026-12-15", week, TODAY)).toEqual({ ok: false, reason: "too_far", next: null });
    expect(dateBounds(week, TODAY)).toEqual({ min: TODAY, max: "2026-12-14" });
  });

  it("any day and no skip accepts the past and closed days", () => {
    const open = readDateAnswer({ validation: "date", date_quick: ["today"] });
    expect(checkDateAnswer("2020-01-05", open, TODAY, WEEKDAYS_ONLY)).toEqual({ ok: true });
    expect(dateBounds(open, TODAY)).toEqual({ min: undefined, max: undefined });
  });

  it("the re-ask says why, in the customer's language, with the next open day", () => {
    expect(decideDateReply({ text: "sunday" }, answer, TODAY, WEEKDAYS_ONLY, "en"))
      .toEqual({ kind: "refused", text: "We're closed on Sun, 13 Dec. How about Mon, 14 Dec?" });
    // "domingo" is Spanish and Portuguese: the default language decides.
    expect(decideDateReply({ text: "el domingo" }, answer, TODAY, WEEKDAYS_ONLY, "es"))
      .toEqual({ kind: "refused", text: "El dom, 13 dic estamos cerrados. ¿Qué tal el lun, 14 dic?" });
    expect(decideDateReply({ text: "1/12/2026" }, answer, TODAY, null, "pt")).toEqual({ kind: "refused", text: "Esse dia já passou. Que tal ter, 8 dez?" });
    expect(decideDateReply({ text: "1/12/2027" }, { ...answer, maxDays: 30 }, TODAY, null, "ko"))
      .toEqual({ kind: "refused", text: "30일 이내의 날짜만 받을 수 있어요. 더 가까운 날을 골라 주세요." });
  });
});

describe("what is stored", () => {
  it("YYYY-MM-DD and the friendly form, in the language the customer wrote", () => {
    expect(decideDateReply({ text: "24 dec" }, answer, TODAY, null, "es")).toEqual({ kind: "answer", day: "2026-12-24", text: "Thu, 24 Dec" });
    expect(decideDateReply({ text: "24/12" }, answer, TODAY, null, "es")).toEqual({ kind: "answer", day: "2026-12-24", text: "jue, 24 dic" });
    expect(decideDateReply({ text: "amanhã" }, answer, TODAY, null, "en")).toEqual({ kind: "answer", day: "2026-12-09", text: "qua, 9 dez" });
    expect(decideDateReply({ text: "12월 24일" }, answer, TODAY, null, "en")).toEqual({ kind: "answer", day: "2026-12-24", text: "12월 24일 (목)" });
  });

  it("a tap is a day only when the step offers it; the calendar's day is checked like a typed one", () => {
    expect(decideDateReply({ tap: DATE_REPLY_IDS.today }, answer, TODAY, null, "en")).toEqual({ kind: "answer", day: TODAY, text: "Tue, 8 Dec" });
    expect(decideDateReply({ tap: DATE_REPLY_IDS.pick }, answer, TODAY)).toEqual({ kind: "pick" });
    const noTaps = readDateAnswer({ validation: "date", date_window: "future" });
    expect(decideDateReply({ tap: DATE_REPLY_IDS.today }, noTaps, TODAY)).toEqual({ kind: "invalid" });
    expect(decideDateReply({ tap: DATE_REPLY_IDS.pick }, noTaps, TODAY)).toEqual({ kind: "invalid" });
    expect(decideDateReply({ tap: "some-old-button" }, answer, TODAY)).toEqual({ kind: "invalid" });
    expect(decideDateReply({ picked: "2026-12-13" }, answer, TODAY, WEEKDAYS_ONLY, "en")).toMatchObject({ kind: "refused" });
    expect(decideDateReply({ picked: "2026-12-14" }, answer, TODAY, WEEKDAYS_ONLY, "en")).toMatchObject({ kind: "answer", day: "2026-12-14" });
    expect(decideDateReply({ picked: "not a date" }, answer, TODAY)).toEqual({ kind: "invalid" });
  });

  it("formats the four languages", () => {
    expect(formatDateText("2026-12-24", "en")).toBe("Thu, 24 Dec");
    expect(formatDateText("2026-12-24", "es")).toBe("jue, 24 dic");
    expect(formatDateText("2026-12-24", "pt")).toBe("qui, 24 dez");
    expect(formatDateText("2026-12-24", "ko")).toBe("12월 24일 (목)");
  });
});

describe("step options", () => {
  it("an old date step (no options) is not a Date answer step and offers no taps", () => {
    const old = { validation: "date", prompt_text: "Which day?", var_key: "date" };
    expect(usesDateAnswer(old)).toBe(false);
    expect(offersDateTaps(readDateAnswer(old))).toBe(false);
    expect(usesDateAnswer({ ...DATE_ANSWER_DEFAULTS, validation: "text" })).toBe(false);
    expect(usesDateAnswer({ validation: "date", date_calendar: false })).toBe(true);
  });

  it("reads only known quick choices and clamps the max", () => {
    expect(readDateAnswer({ date_quick: ["tomorrow", "yesterday", "today"], date_max_days: 900 }))
      .toEqual({ quick: ["today", "tomorrow"], calendar: false, window: "any", maxDays: 365, skipClosed: false });
  });

  it("taps: WhatsApp's calendar button, Instagram's typed other date", () => {
    expect(dateTaps(answer, "whatsapp", "en")).toEqual([
      { id: DATE_REPLY_IDS.today, title: "Today" }, { id: DATE_REPLY_IDS.tomorrow, title: "Tomorrow" }, { id: DATE_REPLY_IDS.pick, title: "Pick a date" }]);
    expect(dateTaps(answer, "instagram", "es").map((tap) => tap.title)).toEqual(["Hoy", "Mañana", "Otra fecha"]);
    for (const lang of ["en", "es", "pt", "ko"] as const) {
      // WhatsApp reply buttons hold 20 characters.
      for (const tap of [...dateTaps(answer, "whatsapp", lang), ...dateTaps(answer, "instagram", lang)]) expect(tap.title.length).toBeLessThanOrEqual(20);
    }
  });
});
