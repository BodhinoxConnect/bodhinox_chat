// The answers of a WhatsApp form: the dates, a late answer for other dates, an empty range and the two downloads.
// No DOM: the component is run as a function (src/test/hook-runner.ts) and what it drew is read (src/test/drawn.ts).
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ list: vi.fn(), exportFile: vi.fn(), toast: vi.fn() }));
vi.mock("react", async (original) => (await import("@/test/hook-runner")).withRunner(await original()));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key, useFormatter: () => ({ dateTime: () => "a time" }) }));
vi.mock("sonner", () => ({ toast: { error: h.toast } }));
vi.mock("@/hooks/use-workspace-time", () => ({ useWorkspaceTime: () => ({ timeZone: "Asia/Kolkata" }) }));
vi.mock("./form-api", () => ({ listResponses: h.list, exportResponses: h.exportFile }));

import type { FormDefinition } from "@/lib/whatsapp/forms/types";
import { elements, find, text, type Drawn } from "@/test/drawn";
import { mount } from "@/test/hook-runner";
import { FormResponses } from "./form-responses";

const definition: FormDefinition = {
  version: 1,
  screens: [{ id: "S", title: "S", button_label: "Send", fields: [{ id: "name", type: "short_text", label: "Name" }] }],
};
const answer = (id: string) => ({ id, created_at: "2026-11-10T06:00:00Z", contact: null, answers: { name: id }, labels: {} });
const page = (ids: string[], next_cursor: string | null = null) => ({ responses: ids.map(answer), next_cursor, excel: true });
const ANY = { from: "", to: "" };

function screen() {
  const view = mount(() => FormResponses({ formId: "f1", definition, canExport: true }));
  const drawn = () => elements(view.result());
  const click = (match: (e: Drawn) => boolean) => (drawn().find(match)!.props.onClick as () => void)();
  return {
    ...view, drawn, click,
    picker: (key: "from" | "to") => drawn().find((e) => e.props.label === key),
    pick(key: "from" | "to", day: string) { (this.picker(key)!.props.onChange as (day: string) => void)(day); view.rerender(); },
    rows: () => drawn().filter((e) => e.name === "TableRow").slice(1).map((e) => text(elements(e.props.children).filter((c) => c.name === "TableCell").at(-1)!.props.children)),
    says: (key: string) => drawn().some((e) => text(e.props.children) === key),
    exportOff: () => (drawn().find((e) => e.name === "Button" && "disabled" in e.props && e.props.variant === "outline")!.props.disabled),
  };
}
const button = (label: string) => (e: Drawn) => typeof e.props.onClick === "function" && text(e.props.children) === label;

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  h.exportFile.mockResolvedValue({ ok: true });
});

it("asks for the chosen dates from the first page and goes on with them", async () => {
  h.list.mockResolvedValueOnce(page(["a"], "c-old"));
  const s = screen();
  expect(find(s.drawn(), "div", (p) => p["data-support-area"] === "forms.builder.responses")).toBeUndefined();
  await s.settle();
  expect(h.list).toHaveBeenLastCalledWith("f1", null, 50, ANY);
  expect(s.rows()).toEqual(["a"]);

  h.list.mockResolvedValueOnce(page(["b"], "c-new"));
  s.pick("from", "2026-11-10");
  // The old rows and the dates stay while the new ones load; the old cursor and the download do not.
  expect(s.rows()).toEqual(["a"]);
  expect(s.picker("from")!.props.value).toBe("2026-11-10");
  expect(s.picker("to")!.props.min).toBe("2026-11-10");
  expect(s.drawn().some(button("loadMore"))).toBe(false);
  expect(s.exportOff()).toBe(true);
  await s.settle();
  expect(h.list).toHaveBeenLastCalledWith("f1", null, 50, { from: "2026-11-10", to: "" });
  expect(s.rows()).toEqual(["b"]);
  expect(s.exportOff()).toBe(false);

  h.list.mockResolvedValueOnce(page(["c"]));
  s.click(button("loadMore"));
  await s.settle();
  expect(h.list).toHaveBeenLastCalledWith("f1", "c-new", 50, { from: "2026-11-10", to: "" });
  expect(s.rows()).toEqual(["b", "c"]);
});

it("drops late answers: an earlier first page, and a next page of the earlier dates", async () => {
  h.list.mockResolvedValueOnce(page(["a"], "c1"));
  const s = screen();
  await s.settle();
  const late: ((value: unknown) => void)[] = [];
  h.list.mockImplementation(() => new Promise((resolve) => { late.push(resolve); }));
  s.click(button("loadMore"));
  s.pick("from", "2026-11-01");
  s.pick("from", "2026-11-05");
  late[2](page(["new"]));
  await s.settle();
  late[1](page(["old first page"]));
  late[0](page(["old next page"], "c2"));
  await s.settle();
  expect(s.rows()).toEqual(["new"]);
  expect(s.drawn().some(button("loadMore"))).toBe(false);
});

it("says that no answers are in the dates, keeps the filter and clears it", async () => {
  h.list.mockResolvedValueOnce(page(["a"])).mockResolvedValueOnce(page([]));
  const s = screen();
  await s.settle();
  s.pick("to", "2026-01-01");
  await s.settle();
  expect(s.says("emptyDates")).toBe(true);
  expect(s.says("emptyTitle")).toBe(false);
  expect(s.picker("to")!.props.value).toBe("2026-01-01");
  expect(s.exportOff()).toBe(true);

  h.list.mockResolvedValueOnce(page(["a"]));
  s.click(button("clearFilters"));
  s.rerender();
  // Still the same picture until the answer is here.
  expect(s.says("emptyDates")).toBe(true);
  expect(s.picker("to")!.props.value).toBe("");
  await s.settle();
  expect(h.list).toHaveBeenLastCalledWith("f1", null, 50, ANY);
  expect(s.rows()).toEqual(["a"]);
});

it("shows no dates on a form without answers", async () => {
  h.list.mockResolvedValue(page([]));
  const s = screen();
  await s.settle();
  expect(s.says("emptyTitle")).toBe(true);
  expect(s.picker("from")).toBeUndefined();
  expect(s.exportOff()).toBe(true);
});

it("a failed load is an error with a retry, never an empty list", async () => {
  h.list.mockResolvedValueOnce(page(["a"])).mockRejectedValueOnce(new Error("503"));
  const s = screen();
  await s.settle();
  s.pick("from", "2026-11-10");
  await s.settle();
  const error = find(s.drawn(), "InlineError")!;
  expect(error.props.message).toBe("loadError");
  expect(s.says("emptyDates")).toBe(false);
  h.list.mockResolvedValueOnce(page(["b"]));
  (error.props.onRetry as () => void)();
  s.rerender();
  await s.settle();
  expect(h.list).toHaveBeenLastCalledWith("f1", null, 50, { from: "2026-11-10", to: "" });
  expect(s.rows()).toEqual(["b"]);
});

it("downloads CSV and Excel of the chosen dates, and says so when it is refused", async () => {
  h.list.mockResolvedValue(page(["a"]));
  const s = screen();
  await s.settle();
  s.pick("from", "2026-11-10");
  await s.settle();
  s.click(button("export"));
  await s.settle();
  expect(h.exportFile).toHaveBeenLastCalledWith("f1", "csv", { from: "2026-11-10", to: "" });
  h.exportFile.mockResolvedValueOnce({ ok: false });
  s.click(button("exportXlsx"));
  await s.settle();
  expect(h.exportFile).toHaveBeenLastCalledWith("f1", "xlsx", { from: "2026-11-10", to: "" });
  expect(h.toast).toHaveBeenLastCalledWith("exportError");
  h.exportFile.mockResolvedValueOnce({ ok: false, reason: "Choose fewer days" });
  s.click(button("exportXlsx"));
  await s.settle();
  expect(h.toast).toHaveBeenLastCalledWith("Choose fewer days");
});

it("offers only the CSV button while Excel is off", async () => {
  h.list.mockResolvedValue({ ...page(["a"]), excel: false });
  const s = screen();
  await s.settle();
  expect(s.drawn().some(button("exportXlsx"))).toBe(false);
  s.click(button("export"));
  await s.settle();
  expect(h.exportFile).toHaveBeenLastCalledWith("f1", "csv", ANY);
});

it("a next page of earlier dates neither blocks the new list nor reports its failure there", async () => {
  h.list.mockResolvedValueOnce(page(["a"], "c1"));
  const s = screen();
  await s.settle();
  let fail!: (error: Error) => void;
  h.list.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  s.click(button("loadMore"));
  s.rerender();
  expect(s.drawn().find(button("loadMore"))!.props.disabled).toBe(true);
  h.list.mockResolvedValueOnce(page(["b"], "c2"));
  s.pick("from", "2026-11-10");
  await s.settle();
  expect(s.rows()).toEqual(["b"]);
  expect(s.drawn().find(button("loadMore"))!.props.disabled).toBe(false);
  fail(new Error("late"));
  await s.settle();
  expect(h.toast).not.toHaveBeenCalled();
  h.list.mockRejectedValueOnce(new Error("503"));
  s.click(button("loadMore"));
  await s.settle();
  expect(h.toast).toHaveBeenCalledWith("loadError");
  expect(s.drawn().find(button("loadMore"))!.props.disabled).toBe(false);
});
