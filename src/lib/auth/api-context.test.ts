import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { generateApiKey } from "@/lib/api-keys/keys";
import { mintApiToken } from "@/lib/api-keys/token";
import type { ApiKeyRow } from "@/lib/api-keys/store";
import { ApiError } from "@/lib/api/v1/respond";
import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";

// Mock the service-role client factory — requireApiKey only stashes
// the returned client in the context; tests never call through it.
// Every plan feature is on here; the plan gates themselves are covered by plan-feature-locks.integration.test.ts.
vi.mock('@/lib/billing/feature-gate', () => ({ requirePlanFeature: vi.fn(async () => {}), planIncludes: vi.fn(async () => true) }));
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}));
vi.mock("@/lib/flows/admin-client", () => ({
  databaseAdmin: () => ({ __isMockAdminClient: true }),
}));

// Mock the store so we control which row a hash resolves to.
const findActiveKeyByHash = vi.fn<(hash: string) => Promise<ApiKeyRow | null>>();
const findActiveKeyById = vi.fn<(id: string) => Promise<ApiKeyRow | null>>();
const touchLastUsed = vi.fn();
// The workspace checks after the key lookup (creator limits and the plan) come from one call, one transaction.
const keyAccountState = vi.fn<(accountId: string, createdBy: string | null) => Promise<{ creatorLimited: boolean; apiAccess: boolean }>>();
vi.mock("@/lib/api-keys/store", () => ({
  findActiveKeyByHash: (hash: string) => findActiveKeyByHash(hash),
  findActiveKeyById: (id: string) => findActiveKeyById(id),
  touchLastUsed: (id: string) => touchLastUsed(id),
  keyAccountState: (accountId: string, createdBy: string | null) => keyAccountState(accountId, createdBy),
}));

const ipAllowedForApiKey = vi.fn<(accountId: string, ip: string | null) => Promise<boolean>>();
vi.mock("./ip-allowlist", () => ({ ipAllowedForApiKey: (accountId: string, ip: string | null) => ipAllowedForApiKey(accountId, ip) }));

const noteApiCaller = vi.fn();
vi.mock("@/lib/api/request-log", () => ({ noteApiCaller: (...args: unknown[]) => noteApiCaller(...args) }));

// Import AFTER the mocks are registered.
const { requireApiKey } = await import("./api-context");

const KEY = generateApiKey().plaintext;

function reqWith(authHeader?: string): Request {
  return new Request("https://crm.example.com/api/v1/me", {
    headers: authHeader ? { authorization: authHeader } : {},
  });
}

function row(overrides: Partial<ApiKeyRow> = {}): ApiKeyRow {
  return {
    id: "key-1",
    account_id: "acct-1",
    created_by: "user-1",
    name: "Test key",
    scopes: ["messages:send"],
    expires_at: null,
    revoked_at: null,
    via_previous: false,
    previous_key_expires_at: null,
    ...overrides,
  };
}

beforeEach(() => {
  __resetRateLimitForTests();
  findActiveKeyByHash.mockReset();
  findActiveKeyById.mockReset();
  touchLastUsed.mockReset();
  noteApiCaller.mockReset();
  keyAccountState.mockReset();
  keyAccountState.mockResolvedValue({ creatorLimited: false, apiAccess: true });
  ipAllowedForApiKey.mockReset();
  ipAllowedForApiKey.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  __resetRateLimitForTests();
});

async function expectApiError(p: Promise<unknown>, code: string, status: number) {
  await expect(p).rejects.toBeInstanceOf(ApiError);
  await p.catch((e: unknown) => {
    const err = e as ApiError;
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
  });
}

describe("requireApiKey", () => {
  it("refuses an address the workspace does not allow for its keys (v1.4-s)", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    const request = new Request("https://crm.example.com/api/v1/me", { headers: { authorization: `Bearer ${KEY}`, "x-real-ip": "198.51.100.9", "x-forwarded-for": "203.0.113.9" } });
    expect((await requireApiKey(request)).accountId).toBe("acct-1");
    ipAllowedForApiKey.mockResolvedValue(false);
    await expectApiError(requireApiKey(request), "forbidden", 403);
    expect(ipAllowedForApiKey).toHaveBeenLastCalledWith("acct-1", "198.51.100.9");
    ipAllowedForApiKey.mockRejectedValue(new Error("down"));
    await expect(requireApiKey(request)).rejects.toThrow("down");
  });

  it("names the key for the request log before any later refusal, and never an unknown key (v1.3-o)", async () => {
    findActiveKeyByHash.mockResolvedValue(null);
    await expectApiError(requireApiKey(reqWith(`Bearer ${KEY}`)), "unauthorized", 401);
    expect(noteApiCaller).not.toHaveBeenCalled();

    findActiveKeyByHash.mockResolvedValue(row({ scopes: [] }));
    const request = reqWith(`Bearer ${KEY}`);
    await expectApiError(requireApiKey(request, "messages:send"), "forbidden", 403);
    expect(noteApiCaller.mock.calls).toEqual([[request, { keyId: "key-1", accountId: "acct-1" }]]);

    keyAccountState.mockResolvedValue({ creatorLimited: false, apiAccess: false });
    await expectApiError(requireApiKey(reqWith(`Bearer ${KEY}`)), "plan_limit", 402);
    expect(noteApiCaller).toHaveBeenCalledTimes(2);

    for (let i = 0; i < RATE_LIMITS.publicApi.limit; i++) await requireApiKey(reqWith(`Bearer ${KEY}`)).catch(() => {});
    noteApiCaller.mockClear();
    await expectApiError(requireApiKey(reqWith(`Bearer ${KEY}`)), "rate_limited", 429);
    expect(noteApiCaller).toHaveBeenCalledTimes(1);
  });

  it("401s when no Authorization header is present", async () => {
    await expectApiError(requireApiKey(reqWith()), "unauthorized", 401);
    expect(findActiveKeyByHash).not.toHaveBeenCalled();
  });

  it("401s on a token that doesn't look like a wacrm key", async () => {
    await expectApiError(
      requireApiKey(reqWith("Bearer some-invite-token")),
      "unauthorized",
      401,
    );
    expect(findActiveKeyByHash).not.toHaveBeenCalled();
  });

  it("401s when the key is unknown / revoked / expired (store returns null)", async () => {
    findActiveKeyByHash.mockResolvedValue(null);
    await expectApiError(
      requireApiKey(reqWith(`Bearer ${KEY}`)),
      "unauthorized",
      401,
    );
  });

  it("returns a context for a valid key with no scope required", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    const ctx = await requireApiKey(reqWith(`Bearer ${KEY}`));
    expect(ctx.authType).toBe("api_key");
    expect(ctx.accountId).toBe("acct-1");
    expect(ctx.keyId).toBe("key-1");
    expect(ctx.scopes).toEqual(["messages:send"]);
    expect(touchLastUsed).toHaveBeenCalledWith("key-1");
  });

  it("401s, like an unknown key, when the key's creator is now limited to some channels", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    keyAccountState.mockResolvedValue({ creatorLimited: true, apiAccess: true });
    await expectApiError(requireApiKey(reqWith(`Bearer ${KEY}`)), "unauthorized", 401);
    expect(keyAccountState).toHaveBeenCalledWith("acct-1", "user-1");
    expect(touchLastUsed).not.toHaveBeenCalled();
  });

  it("402s plan_limit when the plan lacks API access, from the same single workspace read", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    keyAccountState.mockResolvedValue({ creatorLimited: false, apiAccess: false });
    await expectApiError(requireApiKey(reqWith(`Bearer ${KEY}`)), "plan_limit", 402);
    expect(keyAccountState).toHaveBeenCalledTimes(1);
    expect(touchLastUsed).not.toHaveBeenCalled();
  });

  it("accepts a bare key without the 'Bearer ' prefix", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    const ctx = await requireApiKey(reqWith(KEY));
    expect(ctx.accountId).toBe("acct-1");
  });

  it("403s when the key lacks the required scope", async () => {
    findActiveKeyByHash.mockResolvedValue(row({ scopes: ["contacts:read"] }));
    await expectApiError(
      requireApiKey(reqWith(`Bearer ${KEY}`), "messages:send"),
      "forbidden",
      403,
    );
  });

  it("passes when the key has the required scope", async () => {
    findActiveKeyByHash.mockResolvedValue(row({ scopes: ["messages:send"] }));
    const ctx = await requireApiKey(reqWith(`Bearer ${KEY}`), "messages:send");
    expect(ctx.accountId).toBe("acct-1");
  });

  it("429s once the per-key budget is exhausted", async () => {
    findActiveKeyByHash.mockResolvedValue(row());
    // Burn the whole window.
    for (let i = 0; i < RATE_LIMITS.publicApi.limit; i++) {
      await requireApiKey(reqWith(`Bearer ${KEY}`));
    }
    await expectApiError(
      requireApiKey(reqWith(`Bearer ${KEY}`)),
      "rate_limited",
      429,
    );
  });
});

describe("short-lived tokens and renewed keys (v3.2-c)", () => {
  const KEY_ID = "11111111-1111-4111-8111-111111111111";
  const ACCOUNT = "22222222-2222-4222-8222-222222222222";
  const live = (overrides: Partial<ApiKeyRow> = {}) => row({ id: KEY_ID, account_id: ACCOUNT, ...overrides });
  const token = (scopes: Parameters<typeof mintApiToken>[0]["scopes"] = ["contacts:read", "messages:send"], accountId = ACCOUNT) =>
    mintApiToken({ keyId: KEY_ID, accountId, scopes, expiresAtMs: Date.now() + 900_000 });

  beforeEach(() => {
    vi.stubEnv("ENCRYPTION_KEY", "ab".repeat(32));
    vi.stubEnv("API_KEY_EXPIRY_ENABLED", "true");
  });

  it("switch off: a token is 401 without any lookup", async () => {
    vi.stubEnv("API_KEY_EXPIRY_ENABLED", "");
    await expectApiError(requireApiKey(reqWith(`Bearer ${token()}`)), "unauthorized", 401);
    expect(findActiveKeyById).not.toHaveBeenCalled();
    expect(findActiveKeyByHash).not.toHaveBeenCalled();
  });

  it("a token never does more than its key can do now", async () => {
    findActiveKeyById.mockResolvedValue(live({ scopes: ["contacts:read", "webhooks:manage"] }));
    const request = reqWith(`Bearer ${token()}`);
    const ctx = await requireApiKey(request, "contacts:read");
    expect(ctx).toMatchObject({ keyId: KEY_ID, accountId: ACCOUNT, scopes: ["contacts:read"], viaToken: true, authType: "api_key" });
    // Gone from the key, and on the key but not in the token.
    await expectApiError(requireApiKey(request, "messages:send"), "forbidden", 403);
    await expectApiError(requireApiKey(request, "webhooks:manage"), "forbidden", 403);
    expect(findActiveKeyByHash).not.toHaveBeenCalled();
  });

  it("401s for another workspace's key, a revoked or expired key, and a forged token", async () => {
    findActiveKeyById.mockResolvedValue(live());
    await expectApiError(requireApiKey(reqWith(`Bearer ${token(["messages:send"], KEY_ID)}`)), "unauthorized", 401);
    // The store answers null for a revoked or expired key.
    findActiveKeyById.mockResolvedValue(null);
    await expectApiError(requireApiKey(reqWith(`Bearer ${token()}`)), "unauthorized", 401);
    findActiveKeyById.mockClear();
    await expectApiError(requireApiKey(reqWith("Bearer wacrm_tok_nope.nope")), "unauthorized", 401);
    expect(findActiveKeyById).not.toHaveBeenCalled();
  });

  it("401s with allowToken false, and a key still passes there", async () => {
    findActiveKeyById.mockResolvedValue(live());
    findActiveKeyByHash.mockResolvedValue(live());
    await expectApiError(requireApiKey(reqWith(`Bearer ${token()}`), undefined, { allowToken: false }), "unauthorized", 401);
    expect(findActiveKeyById).not.toHaveBeenCalled();
    expect((await requireApiKey(reqWith(`Bearer ${KEY}`), undefined, { allowToken: false })).viaToken).toBe(false);
  });

  it("tokens and their key share one rate-limit budget, and the key's address list", async () => {
    findActiveKeyById.mockResolvedValue(live());
    findActiveKeyByHash.mockResolvedValue(live());
    ipAllowedForApiKey.mockResolvedValueOnce(false);
    await expectApiError(requireApiKey(reqWith(`Bearer ${token()}`)), "forbidden", 403);
    for (let i = 1; i < RATE_LIMITS.publicApi.limit; i++) await requireApiKey(reqWith(`Bearer ${i % 2 ? token() : KEY}`));
    await expectApiError(requireApiKey(reqWith(`Bearer ${KEY}`)), "rate_limited", 429);
    await expectApiError(requireApiKey(reqWith(`Bearer ${token()}`)), "rate_limited", 429);
  });

  it("says when the presented secret ends", async () => {
    const soon = "2099-01-01T00:00:00.000Z", later = "2099-01-02T00:00:00.000Z";
    const ends = async (overrides: Partial<ApiKeyRow>) => {
      findActiveKeyByHash.mockResolvedValue(live(overrides));
      return (await requireApiKey(reqWith(`Bearer ${KEY}`))).secretExpiresAt;
    };
    expect(await ends({})).toBeNull();
    expect(await ends({ expires_at: later })).toBe(Date.parse(later));
    expect(await ends({ expires_at: later, via_previous: true, previous_key_expires_at: soon })).toBe(Date.parse(soon));
    // The current secret of a renewed key does not end with the old one.
    expect(await ends({ previous_key_expires_at: soon })).toBeNull();
  });
});
