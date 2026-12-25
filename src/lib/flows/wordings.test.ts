import { beforeEach, describe, expect, it, vi } from "vitest";

const withTenant = vi.fn();
vi.mock("@/lib/db/tenant", () => ({ withTenant: (...args: unknown[]) => withTenant(...args) }));
vi.mock("@/lib/db/prisma", () => ({ getWorkerPrisma: vi.fn() }));

import { nodeWordings, pickWording, recordWordingReply, wordingIssues } from "./wordings";

const ON = { DM_VARIATIONS_ENABLED: "true" };
const OFF = {};

beforeEach(() => { withTenant.mockReset(); });

describe("nodeWordings", () => {
  it("returns only the first text with the switch off, even with alt_texts", () => {
    expect(nodeWordings({ text: "A", alt_texts: ["B", "C"] }, OFF)).toEqual(["A"]);
    expect(nodeWordings({ text: "A", alt_texts: ["B"] }, { DM_VARIATIONS_ENABLED: "TRUE" })).toEqual(["A"]);
  });
  it("with the switch on returns the text then the alt texts, dropping blank and non-string ones, at most 5", () => {
    expect(nodeWordings({ text: "A", alt_texts: ["B", " ", 3, "C"] }, ON)).toEqual(["A", "B", "C"]);
    expect(nodeWordings({ text: "A", alt_texts: ["B", "C", "D", "E", "F", "G"] }, ON)).toEqual(["A", "B", "C", "D", "E"]);
    expect(nodeWordings({ text: "A", alt_texts: "B" }, ON)).toEqual(["A"]);
  });
});

describe("pickWording", () => {
  it("with one wording returns index null and does no database work", async () => {
    await expect(pickWording({ accountId: "a", flowId: "f", nodeKey: "n", intentKey: "k", wordings: ["Only"] }))
      .resolves.toEqual({ text: "Only", index: null });
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe("recordWordingReply", () => {
  const reply = async (cursors: unknown[]) => {
    const tx = { $queryRaw: vi.fn(async () => cursors), $executeRaw: vi.fn(async () => 0) };
    withTenant.mockImplementation((_ctx: unknown, fn: (t: typeof tx) => unknown) => fn(tx));
    await recordWordingReply({ accountId: "a", contactId: "c", conversationId: "v", messageId: "m" });
    return tx;
  };
  it("looks at the runs only in a workspace that has sent a step with several wordings", async () => {
    vi.stubEnv("DM_VARIATIONS_ENABLED", "true");
    const never = await reply([]);
    expect(never.$queryRaw).toHaveBeenCalledTimes(1);
    expect(never.$executeRaw).not.toHaveBeenCalled();
    expect((await reply([{ found: 1 }])).$executeRaw).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });
});

describe("wordingIssues", () => {
  const issues = (alt_texts: unknown, limit: { chars?: number; bytes?: number } = { chars: 4096 }, env: Record<string, string> = ON) =>
    wordingIssues("say", { alt_texts }, limit, env);
  it("gives nothing for no extra wordings", () => {
    expect(issues(undefined)).toEqual([]);
    expect(issues([])).toEqual([]);
    expect(issues([], {}, OFF)).toEqual([]);
  });
  it("refuses more than 4 extra wordings", () => {
    expect(issues(["a", "b", "c", "d", "e"])).toEqual([expect.objectContaining({ severity: "error", field: "alt_texts" })]);
    expect(issues("a")).toEqual([expect.objectContaining({ severity: "error", field: "alt_texts" })]);
  });
  it("refuses an empty, blank or non-string wording on its own field", () => {
    expect(issues(["ok", ""])).toEqual([expect.objectContaining({ severity: "error", field: "alt_texts.1" })]);
    expect(issues(["  "])).toEqual([expect.objectContaining({ severity: "error", field: "alt_texts.0" })]);
    expect(issues([42])).toEqual([expect.objectContaining({ severity: "error", field: "alt_texts.0" })]);
  });
  it("applies the character limit of send_message", () => {
    expect(issues(["x".repeat(4096)])).toEqual([]);
    expect(issues(["x".repeat(4097)])).toEqual([expect.objectContaining({ severity: "error", field: "alt_texts.0" })]);
  });
  it("applies the byte limit of the private reply to multibyte text", () => {
    expect(issues(["ह".repeat(333)], { bytes: 1000 })).toEqual([]);
    expect(issues(["ह".repeat(334)], { bytes: 1000 })).toEqual([expect.objectContaining({ severity: "error", field: "alt_texts.0" })]);
  });
  it("only warns about extra wordings while the switch is off", () => {
    const off = issues(["Hello"], { chars: 4096 }, OFF);
    expect(off).toEqual([expect.objectContaining({ severity: "warning", field: "alt_texts" })]);
  });
});
