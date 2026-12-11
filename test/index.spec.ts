import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const PROXY = "https://proxy.sitcon.org/?url=";
const ORIGIN = "https://sitcon.org";
const FEED = "https://feeds.soundon.fm/podcasts/429de7c0-0c71-4fc9-a2a3-fcc3a651988e.xml";

type Hop = { status: number; location?: string; body?: string };

/** 依序回傳預先排好的上游回應，並記錄每次被呼叫的網址與參數。 */
function mockUpstream(hops: Hop[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    calls.push({ url, init });
    const hop = hops.shift();
    if (!hop) throw new Error(`unexpected upstream fetch: ${url}`);
    const headers = new Headers({ "Content-Type": "application/rss+xml" });
    if (hop.location) headers.set("Location", hop.location);
    return new Response(hop.body ?? null, { status: hop.status, headers });
  });
  return { calls, spy };
}

function call(target: string, init: RequestInit = {}, origin: string | null = ORIGIN) {
  const headers = new Headers(init.headers);
  if (origin) headers.set("Origin", origin);
  const req = new Request(PROXY + target, { ...init, headers });
  return worker.fetch!(req as any, {} as any, {} as any);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("target allowlist", () => {
  it("proxies an allowed feed with CORS headers", async () => {
    const { calls } = mockUpstream([{ status: 200, body: "<rss/>" }]);
    const res = await call(FEED);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<rss/>");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.redirect).toBe("manual");
  });

  it("rejects a disallowed initial target without fetching", async () => {
    const { spy } = mockUpstream([]);
    const res = await call("https://evil.example/");
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects an invalid target URL", async () => {
    mockUpstream([]);
    const res = await call("not a url");
    expect(res.status).toBe(400);
  });
});

describe("redirect handling", () => {
  it("follows a redirect that stays within the allowlist", async () => {
    const { calls } = mockUpstream([
      { status: 302, location: "https://anchor.fm/s/abc/podcast/rss" },
      { status: 200, body: "ok" },
    ]);
    const res = await call(FEED);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(calls.map((c) => c.url)).toEqual([FEED, "https://anchor.fm/s/abc/podcast/rss"]);
    // 每一跳都把 Origin 設成當下目標的 origin
    expect(new Headers(calls[1].init?.headers).get("Origin")).toBe("https://anchor.fm");
  });

  it("resolves relative Location headers against the current URL", async () => {
    const { calls } = mockUpstream([
      { status: 301, location: "/podcasts/new.xml" },
      { status: 200, body: "ok" },
    ]);
    const res = await call(FEED);
    expect(res.status).toBe(200);
    expect(calls[1].url).toBe("https://feeds.soundon.fm/podcasts/new.xml");
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`blocks a ${status} redirect to a host outside the allowlist`, async () => {
      const { calls } = mockUpstream([{ status, location: "https://evil.example/steal" }]);
      const res = await call(FEED);
      expect(res.status).toBe(403);
      expect(calls).toHaveLength(1);
    });
  }

  it("blocks a redirect that leaves the allowlist after an allowed hop", async () => {
    const { calls } = mockUpstream([
      { status: 302, location: "https://anchor.fm/next" },
      { status: 302, location: "http://169.254.169.254/latest/meta-data/" },
    ]);
    const res = await call(FEED);
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(2);
  });

  it("blocks a downgrade to http on an allowed host", async () => {
    mockUpstream([{ status: 302, location: "http://anchor.fm/s/abc/podcast/rss" }]);
    const res = await call(FEED);
    expect(res.status).toBe(403);
  });

  it("blocks protocol-relative redirects to other hosts", async () => {
    mockUpstream([{ status: 302, location: "//evil.example/x" }]);
    const res = await call(FEED);
    expect(res.status).toBe(403);
  });

  it("aborts after too many redirects", async () => {
    const loop = Array.from({ length: 10 }, () => ({
      status: 302,
      location: FEED,
    }));
    const { calls } = mockUpstream(loop);
    const res = await call(FEED);
    expect(res.status).toBe(502);
    // 初次請求 + 5 次轉址
    expect(calls).toHaveLength(6);
  });

  it("follows exactly the maximum number of redirects", async () => {
    const hops: Hop[] = Array.from({ length: 5 }, () => ({ status: 302, location: FEED }));
    hops.push({ status: 200, body: "ok" });
    mockUpstream(hops);
    const res = await call(FEED);
    expect(res.status).toBe(200);
  });

  it("does not leak the Location header of a final 3xx response", async () => {
    mockUpstream([{ status: 304 }]);
    const res = await call(FEED);
    expect(res.status).toBe(304);
    expect(res.headers.get("Location")).toBeNull();
  });
});

describe("methods", () => {
  it("allows HEAD", async () => {
    const { calls } = mockUpstream([{ status: 200 }]);
    const res = await call(FEED, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(calls[0].init?.method).toBe("HEAD");
  });

  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    it(`rejects ${method}`, async () => {
      const { spy } = mockUpstream([]);
      const res = await call(FEED, { method, body: method === "DELETE" ? undefined : "x" });
      expect(res.status).toBe(405);
      expect(spy).not.toHaveBeenCalled();
    });
  }

  it("preflight no longer advertises POST", async () => {
    const res = await call(FEED, {
      method: "OPTIONS",
      headers: {
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "accept",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Methods")).toBe("GET,HEAD,OPTIONS");
  });
});

describe("origin check (unchanged)", () => {
  it("rejects a missing Origin", async () => {
    const { spy } = mockUpstream([]);
    const res = await call(FEED, {}, null);
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects a foreign Origin", async () => {
    mockUpstream([]);
    const res = await call(FEED, {}, "https://evil.example");
    expect(res.status).toBe(403);
  });
});
