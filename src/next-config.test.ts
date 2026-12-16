import { describe, expect, it } from "vitest";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import nextConfig from "../next.config";

async function cacheControlFor(pathname: string) {
  const rules = (await nextConfig.headers?.()) ?? [];
  const values = rules
    .filter((rule) => getPathMatch(rule.source, { strict: true })(pathname))
    .flatMap((rule) => rule.headers)
    .filter((header) => header.key.toLowerCase() === "cache-control")
    .map((header) => header.value);
  return values.at(-1);
}

describe("next.config Cache-Control", () => {
  it.each(["/", "/login", "/signup", "/dashboard", "/inbox/123", "/settings/team", "/join/abc"])(
    "keeps %s out of shared caches",
    async (pathname) => {
      const value = await cacheControlFor(pathname);
      expect(value).toBe("private, no-store");
      expect(value).not.toMatch(/public|s-maxage|stale-while-revalidate/);
    },
  );

  it("sends no-store on API routes", async () => {
    expect(await cacheControlFor("/api/whatsapp/templates")).toBe("no-store");
  });

  it.each(["/_next/static/chunks/app.js", "/_next/image"])(
    "leaves %s to Next's own caching",
    async (pathname) => {
      expect(await cacheControlFor(pathname)).toBeUndefined();
    },
  );
});

async function headersFor(pathname: string) {
  const rules = (await nextConfig.headers?.()) ?? [];
  const out = new Map<string, string>();
  for (const rule of rules.filter((r) => getPathMatch(r.source, { strict: true })(pathname)))
    for (const header of rule.headers) out.set(header.key.toLowerCase(), header.value);
  return out;
}

const FRAME_KEY = "wk_abcdefghijklmnopqrstuvwx";

describe("next.config security headers (v1.2-w4 website chat frame)", () => {
  it.each(["/", "/login", "/dashboard", "/inbox/123", "/api/whatsapp/templates", "/_next/static/chunks/app.js",
    "/widget", "/widget/frame", "/widget/frame/", "/widget/framex/x", "/widget/frame/x", "/widget/frame/x.png",
    `/widget/frame/${FRAME_KEY}.png`, `/widget/frame/${FRAME_KEY}/x`, `/WIDGET/frame/${FRAME_KEY}.svg`, "/s/shop"])("keeps %s on DENY and the unchanged Report-Only CSP", async (pathname) => {
    const headers = await headersFor(pathname);
    expect(headers.get("x-frame-options")).toBe("DENY");
    const csp = headers.get("content-security-policy-report-only") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp.split("; ")).toEqual([
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://connect.facebook.net https://checkout.razorpay.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: https:",
      "font-src 'self' data:",
      "connect-src 'self' https://www.facebook.com https://web.facebook.com",
      "frame-src 'self' https://www.facebook.com https://web.facebook.com https://api.razorpay.com https://checkout.razorpay.com",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ]);
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("strict-transport-security")).toBe("max-age=63072000; includeSubDomains; preload");
  });

  it("lets the proxy decide framing for /widget/frame/<key>: no X-Frame-Options, no frame-ancestors", async () => {
    const headers = await headersFor(`/widget/frame/${FRAME_KEY}`);
    expect(headers.has("x-frame-options")).toBe(false);
    const csp = headers.get("content-security-policy-report-only") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).not.toContain("frame-ancestors");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("cache-control")).toBe("private, no-store");
  });

  // Next ignores case here, so these lose X-Frame-Options too: src/proxy.ts must add DENY (src/proxy.test.ts).
  it.each([`/WIDGET/FRAME/${FRAME_KEY}`, `/Widget/frame/${FRAME_KEY}`])("matches %s as the frame, whatever the case", async (pathname) => {
    const headers = await headersFor(pathname);
    expect(headers.has("x-frame-options")).toBe(false);
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves the loader with a short public cache and cross-origin CORP", async () => {
    const headers = await headersFor("/widget/v1.js");
    expect(await cacheControlFor("/widget/v1.js")).toBe("public, max-age=300");
    expect(headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("next.config headers for the installable app (v1.1-j)", () => {
  it.each(["/sw.js", "/manifest.webmanifest"])("keeps %s out of caches, sniffing and frames", async (pathname) => {
    const headers = await headersFor(pathname);
    expect(headers.get("cache-control")).toBe("private, no-store");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("DENY");
  });

  it("keeps nosniff on the icons", async () => {
    expect((await headersFor("/brand/pwa/icon-512.png")).get("x-content-type-options")).toBe("nosniff");
  });
});
