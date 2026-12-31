import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ allow: true, addresses: [{ address: "93.184.216.34", family: 4 }] }));

// The local test server is a loopback address, which the real guard refuses;
// letting 127.0.0.1 through exercises everything after that guard.
vi.mock("./ssrf", async (load) => {
  const real = await load<typeof import("./ssrf")>();
  return { ...real, isPrivateOrReservedIp: (ip: string) => (h.allow && ip === "127.0.0.1" ? false : real.isPrivateOrReservedIp(ip)) };
});
vi.mock("node:dns", async (load) => ({
  ...(await load<typeof import("node:dns")>()),
  lookup: (_host: string, _opts: unknown, cb: (err: null, addresses: typeof h.addresses) => void) => cb(null, h.addresses),
}));

import { safeFetch, safeLookup } from "./safe-fetch";

let server: http.Server;
let base = "";
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/json") return res.writeHead(201, { "content-type": "application/json" }).end('{"ok":true}');
    if (req.url === "/redirect") return res.writeHead(302, { location: "http://169.254.169.254/" }).end();
    if (req.url === "/bytes") return res.writeHead(200, { "content-type": "image/png" }).end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]));
    if (req.url === "/big") return res.writeHead(200).end("x".repeat(2048));
    if (req.url === "/slowbody") { res.writeHead(200, { "content-length": "999999" }); res.write("x".repeat(4096)); return void setTimeout(() => res.end(), 500); }
    if (req.url === "/length") return res.writeHead(200, { "content-length": "4" }).end("four");
    if (req.url === "/chunked") { res.writeHead(200); res.write("a"); return res.end("b"); }
    if (req.url === "/slow") return setTimeout(() => res.end("late"), 500);
    if (req.url === "/echo") { let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => res.end(JSON.stringify({ body, auth: req.headers.authorization }))); return; }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("safeFetch", () => {
  it("returns the status and body", async () => {
    expect(await safeFetch(`${base}/json`, { method: "GET", headers: {} })).toEqual({ ok: true, status: 201, contentType: "application/json", body: '{"ok":true}' });
  });

  it("sends the body and headers it is given", async () => {
    const result = await safeFetch(`${base}/echo`, { method: "POST", headers: { authorization: "Bearer k" }, body: '{"a":1}' });
    expect(result.ok && JSON.parse(result.body)).toEqual({ body: '{"a":1}', auth: "Bearer k" });
  });

  it("returns binary bodies untouched with asBytes", async () => {
    const result = await safeFetch(`${base}/bytes`, { method: "GET", headers: {} }, { asBytes: true });
    expect(result).toMatchObject({ ok: true, status: 200, contentType: "image/png", body: "" });
    expect(result.ok && [...(result.bytes ?? [])]).toEqual([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
  });

  it("never follows a redirect", async () => {
    expect(await safeFetch(`${base}/redirect`, { method: "GET", headers: {} })).toMatchObject({ ok: true, status: 302 });
  });

  it("stops at the size cap and the deadline", async () => {
    expect(await safeFetch(`${base}/big`, { method: "GET", headers: {} }, { maxBytes: 1024 })).toEqual({ ok: false, error: "too_large" });
    expect(await safeFetch(`${base}/slow`, { method: "GET", headers: {} }, { timeoutMs: 100 })).toEqual({ ok: false, error: "timeout" });
  });

  it("answers on the headers with discardBody, so a large or slow reply body cannot fail an accepted request", async () => {
    expect(await safeFetch(`${base}/big`, { method: "POST", headers: {} }, { maxBytes: 1024, discardBody: true }))
      .toEqual({ ok: true, status: 200, contentType: "", body: "" });
    expect(await safeFetch(`${base}/slowbody`, { method: "POST", headers: {} }, { maxBytes: 1024, timeoutMs: 200, discardBody: true }))
      .toEqual({ ok: true, status: 200, contentType: "", body: "", contentLength: 999_999 });
  });

  it("passes on a declared length, with or without the body, and nothing when there is none", async () => {
    expect(await safeFetch(`${base}/slowbody`, { method: "GET", headers: {} }, { discardBody: true })).toMatchObject({ ok: true, contentLength: 999_999 });
    expect(await safeFetch(`${base}/length`, { method: "GET", headers: {} })).toMatchObject({ ok: true, body: "four", contentLength: 4 });
    expect(await safeFetch(`${base}/chunked`, { method: "GET", headers: {} }, { discardBody: true })).not.toHaveProperty("contentLength");
  });

  it("refuses non-http schemes, credentials in the URL, header injection and blocked hosts", async () => {
    expect(await safeFetch("file:///etc/passwd", { method: "GET", headers: {} })).toEqual({ ok: false, error: "invalid_url" });
    expect(await safeFetch(`http://user:pw@127.0.0.1/`, { method: "GET", headers: {} })).toEqual({ ok: false, error: "invalid_url" });
    expect(await safeFetch(`${base}/json`, { method: "GET", headers: { "x-a": "1\r\nx-b: 2" } })).toEqual({ ok: false, error: "invalid_url" });
    h.allow = false;
    try {
      expect(await safeFetch(`${base}/json`, { method: "GET", headers: {} })).toEqual({ ok: false, error: "blocked" });
    } finally { h.allow = true; }
    for (const url of ["http://10.0.0.1/", "http://[::1]/", "http://167772161/", "http://metadata.google.internal/", "http://printer.local/",
      "http://localhost./", "http://web.railway.internal./", "http://printer.local../"]) {
      expect(await safeFetch(url, { method: "GET", headers: {} })).toEqual({ ok: false, error: "blocked" });
    }
  });
});

describe("safeLookup", () => {
  it("refuses a host that resolves to any private address, at connect time", async () => {
    const resolve = (all: boolean) => new Promise<unknown>((done) =>
      safeLookup("example.test", { all }, (err, address) => done(err ? (err as NodeJS.ErrnoException).code : address)));
    expect(await resolve(false)).toBe("93.184.216.34");
    h.addresses = [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }];
    expect(await resolve(true)).toBe("EBLOCKED");
    h.addresses = [{ address: "93.184.216.34", family: 4 }];
  });
});
