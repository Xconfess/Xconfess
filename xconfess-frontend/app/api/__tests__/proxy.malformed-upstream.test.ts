/**
 * Proxy routes must turn malformed, truncated or unexpected backend responses
 * into stable, safe client errors that never echo upstream bodies, internal
 * hosts or secrets (issue #2712).
 */
import type { NextRequest } from "next/server";
import { GET as getConfessions } from "../confessions/route";
import { GET as getComments } from "../comments/by-confession/[confessionId]/route";
import { GET as getActivities } from "../users/[id]/activities/route";

const BACKEND = "http://internal-backend.svc:5000";
const SECRET = "sk_live_SUPERSECRET_token";
const LEAK_MARKERS = [SECRET, "internal-backend.svc", "<html", "at Object.", "stack", "JSON at position", "is not valid JSON"];

jest.mock("@/app/lib/api/proxy", () => ({
  resolveBackendRoute: jest.fn((_req: Request, endpoint: string) => ({
    url: `http://internal-backend.svc:5000${endpoint}`,
    requestId: "req-fixed",
  })),
  methodNotAllowedHandlers: jest.fn(() => ({})),
}));

type Upstream = () => Promise<Response>;

const html = (status: number) => () =>
  Promise.resolve(
    new Response(
      `<html><body>Error at Object.handler (/srv/app.js:1) ${SECRET} ${BACKEND}</body></html>`,
      { status, headers: { "Content-Type": "text/html" } },
    ),
  );

// Deterministic fixtures: every malformed shape the backend could plausibly return.
const MALFORMED_OK: Array<[string, Upstream]> = [
  ["truncated JSON", () => Promise.resolve(new Response(`{"data":[{"id":1,"message":"${SECRET}`, { status: 200 }))],
  ["HTML body on 200", html(200)],
  ["empty body on 200", () => Promise.resolve(new Response("", { status: 200 }))],
  ["JSON null", () => Promise.resolve(new Response("null", { status: 200 }))],
  ["wrong shape (data is a string)", () => Promise.resolve(new Response(JSON.stringify({ data: SECRET }), { status: 200 }))],
];

const UPSTREAM_FAILURES: Array<[string, Upstream]> = [
  ["HTML 502 gateway page", html(502)],
  ["HTML 500 with stack trace", html(500)],
  ["truncated JSON error body", () => Promise.resolve(new Response(`{"message":"${SECRET}`, { status: 500 }))],
  ["network failure", () => Promise.reject(new TypeError(`fetch failed: connect ECONNREFUSED ${BACKEND} ${SECRET}`))],
];

async function expectSafe(res: Response, allowedStatuses: number[]) {
  expect(allowedStatuses).toContain(res.status);
  expect(res.headers.get("Content-Type")).toContain("application/json");
  const text = await res.text();
  const body = JSON.parse(text); // always valid JSON
  expect(typeof body.message === "string" || typeof body.error === "string").toBe(true);
  for (const marker of LEAK_MARKERS) expect(text).not.toContain(marker);
}

/** The route only reads `cookies.get("session")`, so a Request with that shim suffices. */
const sessionRequest = (url: string, sub: string) => {
  const value = `x.${Buffer.from(JSON.stringify({ sub })).toString("base64")}.y`;
  return Object.assign(new Request(url), {
    cookies: { get: (name: string) => (name === "session" ? { value } : undefined) },
  }) as unknown as NextRequest;
};

describe("proxy routes with malformed upstream responses", () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, "fetch");
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("GET /api/confessions", () => {
    const call = () => getConfessions(new Request("http://localhost/api/confessions"));

    it.each(MALFORMED_OK)("%s -> safe error", async (_name, upstream) => {
      fetchSpy.mockImplementation(upstream);
      await expectSafe(await call(), [503]);
    });

    it.each(UPSTREAM_FAILURES)("%s -> safe error", async (_name, upstream) => {
      fetchSpy.mockImplementation(upstream);
      await expectSafe(await call(), [500, 502, 503]);
    });
  });

  describe("GET /api/comments/by-confession/[confessionId]", () => {
    const call = () =>
      getComments(new Request("http://localhost/api/comments/by-confession/1"), {
        params: Promise.resolve({ confessionId: "1" }),
      });

    it.each([...MALFORMED_OK, ...UPSTREAM_FAILURES])(
      "%s -> safe error",
      async (_name, upstream) => {
        fetchSpy.mockImplementation(upstream);
        await expectSafe(await call(), [500, 502, 503]);
      },
    );
  });

  describe("GET /api/users/[id]/activities", () => {
    const call = () =>
      getActivities(
        sessionRequest("http://localhost/api/users/7/activities", "7"),
        { params: Promise.resolve({ id: "7" }) },
      );

    it.each([
      ["truncated JSON", MALFORMED_OK[0][1]],
      ["HTML body on 200", html(200)],
      ["empty body on 200", MALFORMED_OK[2][1]],
      ...UPSTREAM_FAILURES,
    ] as Array<[string, Upstream]>)("%s -> safe error", async (_name, upstream) => {
      fetchSpy.mockImplementation(upstream);
      await expectSafe(await call(), [500, 502, 503]);
    });

    it("still relays well-formed JSON unchanged", async () => {
      fetchSpy.mockResolvedValue(new Response(JSON.stringify({ items: [1] }), { status: 200 }));
      const res = await call();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ items: [1] });
    });
  });
});
