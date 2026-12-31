import { beforeEach, expect, it, vi } from "vitest";
import { ForbiddenError, UnauthorizedError } from "@/lib/auth/errors";

const h = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  requireRole: vi.fn(),
  listNumbers: vi.fn(),
  setDefaultNumber: vi.fn(async () => {}),
  disconnectAndReport: vi.fn(),
  renameNumber: vi.fn(async () => true),
  dismissSetupChecklist: vi.fn(async () => true),
  loadSetupProgress: vi.fn(),
  sessionEmail: "admin@example.com",
  tenants: [] as unknown[],
  /** Per-channel team access: the numbers the caller may work on (null = every number). */
  allowed: null as string[] | null,
}));

vi.mock("@/lib/auth/account", async () => {
  const { toErrorResponse } = await vi.importActual<typeof import("@/lib/auth/account")>("@/lib/auth/account");
  return { getCurrentAccount: h.getCurrentAccount, requireRole: h.requireRole, toErrorResponse };
});
vi.mock("@/lib/db/tenant", () => ({
  withTenant: async (tenant: unknown, op: (tx: unknown) => unknown) => { h.tenants.push(tenant); return op({ tx: true }); },
}));
vi.mock("@/lib/inbox/channel-access", () => ({
  loadChannelAccess: async () => (h.allowed ? { restricted: true, whatsapp: new Set(h.allowed), instagram: new Set() } : { restricted: false }),
  allowsNumber: (access: { restricted: boolean; whatsapp?: Set<string> }, id: string) => !access.restricted || !!access.whatsapp?.has(id),
}));
vi.mock("@/lib/rate-limit", () => ({
  RATE_LIMITS: { adminAction: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => Response.json({}, { status: 429 }),
}));
vi.mock("@/lib/whatsapp/numbers", async () => {
  const actual = await vi.importActual<typeof import("@/lib/whatsapp/numbers")>("@/lib/whatsapp/numbers");
  return {
    NoNumberError: actual.NoNumberError, needsSetupChecklist: actual.needsSetupChecklist,
    listNumbers: h.listNumbers, setDefaultNumber: h.setDefaultNumber, loadSetupProgress: h.loadSetupProgress,
  };
});
vi.mock("@/lib/whatsapp/number-admin", async () => {
  const actual = await vi.importActual<typeof import("@/lib/whatsapp/number-admin")>("@/lib/whatsapp/number-admin");
  return { ...actual, disconnectAndReport: h.disconnectAndReport, renameNumber: h.renameNumber, dismissSetupChecklist: h.dismissSetupChecklist };
});
vi.mock("@/lib/auth/session", () => ({ requireSession: async () => ({ user: { email: h.sessionEmail } }) }));

import { GET } from "./route";
import { DELETE, PATCH } from "./[id]/route";
import { NoNumberError } from "@/lib/whatsapp/numbers";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const ID = "33333333-3333-4333-8333-333333333333";
const ctx = { accountId: ACCOUNT, userId: "u-1", role: "admin", db: {}, account: { id: ACCOUNT, name: "A" } };
const row = (over: Record<string, unknown> = {}) => ({
  id: ID, phone_number_id: "123", waba_id: "456", display_name: "Support", status: "connected", is_default: false,
  quality_rating: "GREEN", messaging_limit_tier: "TIER_1K", name_status: "APPROVED",
  health_checked_at: new Date("2026-11-01T00:00:00Z"), connected_at: null, created_at: new Date("2026-10-01T00:00:00Z"),
  ...over,
});
const params = (id = ID) => ({ params: Promise.resolve({ id }) });
const patch = (body: unknown, id = ID) =>
  PATCH(new Request(`http://localhost/api/whatsapp/numbers/${id}`, { method: "PATCH", body: JSON.stringify(body) }), params(id));
const list = (query = "") => GET(new Request(`http://localhost/api/whatsapp/numbers${query}`));
const del = (id = ID) => DELETE(new Request(`http://localhost/api/whatsapp/numbers/${id}`, { method: "DELETE" }), params(id));

beforeEach(() => {
  vi.clearAllMocks();
  h.tenants = [];
  h.allowed = null;
  h.getCurrentAccount.mockResolvedValue({ ...ctx, role: "agent" });
  h.requireRole.mockResolvedValue(ctx);
  h.listNumbers.mockResolvedValue([row({ is_default: true })]);
  h.renameNumber.mockResolvedValue(true);
  h.dismissSetupChecklist.mockResolvedValue(true);
  h.loadSetupProgress.mockImplementation(async (_tx: unknown, _account: string, numbers: { id: string }[]) =>
    new Map(numbers.map((n) => [n.id, { approved_template: false, test_message_sent: true }])));
  h.sessionEmail = "admin@example.com";
  vi.unstubAllEnvs();
});

it("adds finish-setup progress only to Embedded Signup numbers whose checklist is showing", async () => {
  const ES = "55555555-5555-4555-8555-555555555555";
  const HIDDEN = "66666666-6666-4666-8666-666666666666";
  h.listNumbers.mockResolvedValue([
    row({ is_default: true }),
    row({ id: ES, onboarded_via: "embedded_signup", payment_method_status: "missing", business_verification_status: "NOT_VERIFIED", account_review_status: "PENDING" }),
    row({ id: HIDDEN, onboarded_via: "embedded_signup", setup_checklist_dismissed_at: new Date() }),
  ]);
  const body = await (await list()).json();
  expect(h.loadSetupProgress).toHaveBeenCalledWith({ tx: true }, ACCOUNT, [expect.objectContaining({ id: ES })]);
  expect(body.numbers.map((n: { id: string; setup: unknown }) => [n.id, n.setup])).toEqual([
    [ID, null], [ES, { approved_template: false, test_message_sent: true }], [HIDDEN, null],
  ]);
  expect(body.numbers[1]).toMatchObject({ payment_method_status: "missing", business_verification_status: "NOT_VERIFIED", account_review_status: "PENDING", onboarded_via: "embedded_signup" });
  expect(JSON.stringify(body)).not.toContain("setup_checklist_dismissed_at");
});

it("lets owners and platform admins connect with a token, not other admins or agents", async () => {
  expect((await (await list()).json()).manualConnect).toBe(false); // agent
  h.getCurrentAccount.mockResolvedValue({ ...ctx, role: "owner" });
  expect((await (await list()).json()).manualConnect).toBe(true);
  h.getCurrentAccount.mockResolvedValue({ ...ctx, role: "admin" });
  vi.stubEnv("PLATFORM_ADMIN_EMAILS", "ops@bodhinox.example");
  expect((await (await list()).json()).manualConnect).toBe(false);
  h.sessionEmail = "OPS@bodhinox.example";
  expect((await (await list()).json()).manualConnect).toBe(true);
});

it("offers the guide for a number with another provider only with NUMBER_MOVE_GUIDE_ENABLED=true exactly", async () => {
  expect(await (await list()).json()).not.toHaveProperty("moveGuide");
  vi.stubEnv("NUMBER_MOVE_GUIDE_ENABLED", "1");
  expect(await (await list()).json()).not.toHaveProperty("moveGuide");
  vi.stubEnv("NUMBER_MOVE_GUIDE_ENABLED", "true");
  expect((await (await list()).json()).moveGuide).toBe(true);
});

it("hides a number's finish-setup checklist for admins only", async () => {
  h.listNumbers.mockResolvedValue([row({ is_default: true })]);
  expect((await patch({ dismiss_setup_checklist: true })).status).toBe(200);
  expect(h.dismissSetupChecklist).toHaveBeenCalledWith({ tx: true }, ACCOUNT, ID);
  expect((await patch({ dismiss_setup_checklist: false })).status).toBe(400);
  h.dismissSetupChecklist.mockResolvedValueOnce(false);
  expect((await patch({ dismiss_setup_checklist: true })).status).toBe(404);
  h.requireRole.mockRejectedValueOnce(new ForbiddenError("Insufficient workspace role"));
  expect((await patch({ dismiss_setup_checklist: true })).status).toBe(403);
  expect(h.dismissSetupChecklist).toHaveBeenCalledTimes(2);
});

it("lists the workspace's numbers to any member, scoped to their tenant, with no token fields", async () => {
  // Even if a wider row ever reached the route, only allow-listed fields leave it.
  h.listNumbers.mockResolvedValue([row({ is_default: true, access_token: "enc-secret", verify_token: "enc-v", forms_private_key_enc: "k" })]);
  const res = await list();
  expect(res.status).toBe(200);
  const text = await res.clone().text();
  expect(text).not.toMatch(/access_token|verify_token|enc-secret|forms_private/);
  const body = await res.json();
  expect(body.numbers).toEqual([expect.objectContaining({ id: ID, is_default: true, health_checked_at: "2026-11-01T00:00:00.000Z" })]);
  expect(h.listNumbers).toHaveBeenCalledWith({ tx: true }, ACCOUNT);
  expect(h.tenants[0]).toEqual({ accountId: ACCOUNT, userId: "u-1", role: "agent" });
  expect(res.headers.get("Cache-Control")).toContain("no-store");
});

it("says which numbers a member limited to some channels may work on", async () => {
  const OTHER = "55555555-5555-4555-8555-555555555555";
  h.listNumbers.mockResolvedValue([row({ is_default: true }), row({ id: OTHER })]);
  expect((await (await list()).json()).numbers.map((n: { accessible: boolean }) => n.accessible)).toEqual([true, true]);
  h.allowed = [OTHER];
  expect((await (await list()).json()).numbers.map((n: { id: string; accessible: boolean }) => [n.id, n.accessible]))
    .toEqual([[ID, false], [OTHER, true]]);
});

it("sends a number's own phone only for numbers the member may access", async () => {
  const OTHER = "55555555-5555-4555-8555-555555555555";
  h.listNumbers.mockResolvedValue([
    row({ is_default: true, display_phone_number: "919800000001", access_token: "enc-secret" }),
    row({ id: OTHER, display_phone_number: "919800000002" }),
  ]);
  const everyone = await (await list()).json();
  expect(everyone.numbers.map((n: { display_phone_number: string | null }) => n.display_phone_number)).toEqual(["919800000001", "919800000002"]);

  h.allowed = [OTHER];
  const res = await list();
  const text = await res.clone().text();
  expect(text).not.toContain("919800000001");
  expect(text).not.toMatch(/access_token|verify_token|enc-secret|forms_private|_key/);
  expect((await res.json()).numbers.map((n: { id: string; accessible: boolean; display_phone_number: string | null }) => [n.id, n.accessible, n.display_phone_number]))
    .toEqual([[ID, false, null], [OTHER, true, "919800000002"]]);
  // Nor how it is doing at Meta.
  expect(JSON.parse(text).numbers).toMatchObject([{ quality_rating: null, messaging_limit_tier: null }, { quality_rating: "GREEN", messaging_limit_tier: "TIER_1K" }]);
});

it("refuses the list without a session", async () => {
  h.getCurrentAccount.mockRejectedValueOnce(new UnauthorizedError());
  expect((await list()).status).toBe(401);
  expect(h.listNumbers).not.toHaveBeenCalled();
});

it("marks disconnected numbers as removed on every entry, and ?connected=1 leaves them out", async () => {
  const GONE = "44444444-4444-4444-8444-444444444444";
  h.listNumbers.mockResolvedValue([row({ is_default: true }), row({ id: GONE, status: "disconnected", removed: true })]);

  const all = await (await list()).json();
  expect(all.numbers.map((n: { id: string; removed: boolean }) => [n.id, n.removed])).toEqual([[ID, false], [GONE, true]]);

  for (const query of ["?connected=1", "?connected=true"]) {
    const connected = await (await list(query)).json();
    expect(connected.numbers).toEqual([expect.objectContaining({ id: ID, removed: false })]);
  }
  // Anything else lists every number; the tenant scope is unchanged either way.
  expect((await (await list("?connected=0")).json()).numbers).toHaveLength(2);
  expect(h.tenants.every((tenant) => (tenant as { accountId: string }).accountId === ACCOUNT)).toBe(true);
});

it("switches the default for admins only, in the caller's workspace", async () => {
  h.listNumbers.mockResolvedValue([row({ is_default: true })]);
  const res = await patch({ is_default: true });
  expect(res.status).toBe(200);
  expect(h.requireRole).toHaveBeenCalledWith("admin");
  expect(h.setDefaultNumber).toHaveBeenCalledWith({ tx: true }, ACCOUNT, ID);
  const body = await res.json();
  expect(body.number).toMatchObject({ id: ID, is_default: true });
  expect(JSON.stringify(body)).not.toContain("access_token");

  h.requireRole.mockRejectedValueOnce(new ForbiddenError("Insufficient workspace role"));
  expect((await patch({ is_default: true })).status).toBe(403);
  expect(h.setDefaultNumber).toHaveBeenCalledTimes(1);
});

it("answers 404 for a number outside the workspace", async () => {
  h.setDefaultNumber.mockRejectedValueOnce(new NoNumberError("not_found"));
  expect((await patch({ is_default: true })).status).toBe(404);
  h.renameNumber.mockResolvedValueOnce(false);
  expect((await patch({ display_name: "Sales" })).status).toBe(404);
  h.disconnectAndReport.mockResolvedValueOnce(null);
  expect((await del()).status).toBe(404);
});

it("renames, and rejects anything but a label or the default flag", async () => {
  expect((await patch({ display_name: "Sales line" })).status).toBe(200);
  expect(h.renameNumber).toHaveBeenCalledWith({ tx: true }, ACCOUNT, ID, "Sales line");
  expect((await patch({ display_name: null })).status).toBe(200);
  expect((await patch({ access_token: "x" })).status).toBe(400);
  expect((await patch({ display_name: "x", phone_number_id: "1" })).status).toBe(400);
  expect((await patch({ is_default: false })).status).toBe(400);
  expect((await patch({ display_name: "x".repeat(201) })).status).toBe(400);
  expect((await patch({})).status).toBe(400);
});

it("disconnects one number for admins only", async () => {
  h.disconnectAndReport.mockResolvedValueOnce({
    result: { newDefaultId: "n2", pausedFlows: 1, heldCampaigns: [] },
    newDefault: null,
    noDefaultLeft: false,
  });
  const res = await del();
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ disconnected: true, new_default_id: "n2", paused_flows: 1, held_campaigns: [] });
  expect(h.disconnectAndReport).toHaveBeenCalledWith({ tx: true }, ACCOUNT, ID, "u-1", { release: false });

  h.requireRole.mockRejectedValueOnce(new ForbiddenError("Insufficient workspace role"));
  expect((await del()).status).toBe(403);
  expect(h.disconnectAndReport).toHaveBeenCalledTimes(1);
});

it("passes the phone-app activity of a coexistence number through, without tokens (v1.1-e)", async () => {
  const phone_app = { last_seen_at: "2027-02-01T00:00:00.000Z", seen: true, days: 11, level: "warn" };
  h.listNumbers.mockResolvedValue([row({
    access_token: "secret-token", verify_token: "secret-verify",
    coexistence: { onboarded_at: "2027-01-01T00:00:00.000Z", contacts: "complete", history: "complete", history_progress: 100, phone_app },
  })]);
  const text = await (await list()).text();
  expect(JSON.parse(text).numbers[0].coexistence.phone_app).toEqual(phone_app);
  expect(text).not.toContain("secret-");
});
