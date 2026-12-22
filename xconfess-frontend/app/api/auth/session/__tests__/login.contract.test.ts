/**
 * @jest-environment jsdom
 */

import { POST } from "../route";
import { cookies } from "next/headers";
import { LOGIN_ATTEMPT_FAILED_MESSAGE } from "@/app/lib/utils/errorHandler";

/**
 * #2527 — cookie-backed login proxy contract (POST /api/auth/session).
 *
 * The proxy calls the backend login route (`/auth/login`, whose legacy alias
 * `/users/login` returns the identical contract — see the backend
 * login-route-compatibility spec) and owns the httpOnly session cookie.
 * These tests pin status, body, cookie and redirect behaviour for the
 * success and failure responses that contract defines.
 */

jest.mock("next/headers");
jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn(
      (data: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(data), {
          ...init,
          headers: { "Content-Type": "application/json" },
        }),
    ),
  },
}));

const SESSION_COOKIE = "xconfess_session";
const TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjQyfQ.c2lnbmF0dXJl";
const user = { id: 42, username: "alice_42", role: "user" };

const backendReply = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const backendError = (status: number, code: string, message: string) =>
  backendReply(status, {
    schemaVersion: 1,
    status,
    statusCode: status,
    code,
    message,
    requestId: "backend-req-1",
    timestamp: "2026-12-18T00:00:00.000Z",
    path: "/api/auth/login",
  });

const loginRequest = (body: unknown) =>
  new Request("https://xconfess.example/api/auth/session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-request-id": "proxy-req-1",
    },
    body: JSON.stringify(body),
  });

describe("POST /api/auth/session login proxy contract", () => {
  let cookieStore: { set: jest.Mock; get: jest.Mock; delete: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
    cookieStore = { set: jest.fn(), get: jest.fn(), delete: jest.fn() };
    (cookies as jest.Mock).mockResolvedValue(cookieStore);
  });

  const expectNoRedirect = (res: Response) => {
    expect(res.status >= 300 && res.status < 400).toBe(false);
    expect(res.headers.get("location")).toBeNull();
  };

  it("success: sets the httpOnly session cookie and returns user + anonymousUserId only", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce(
      backendReply(200, {
        access_token: TOKEN,
        anonymousUserId: "anon-1",
        user,
      }),
    );

    const res = await POST(
      loginRequest({ email: "alice@example.com", password: "pw" }),
    );

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/auth\/login$/),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ email: "alice@example.com", password: "pw" }),
      }),
    );
    expect(res.status).toBe(200);
    expectNoRedirect(res);
    const body = await res.json();
    expect(body).toEqual({ user, anonymousUserId: "anon-1" });
    // The token lives only in the httpOnly cookie, never in the JSON body.
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(cookieStore.set).toHaveBeenCalledTimes(1);
    expect(cookieStore.set).toHaveBeenCalledWith(
      SESSION_COOKIE,
      TOKEN,
      expect.objectContaining({
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 60 * 60 * 24 * 7,
      }),
    );
    expect(res.headers.get("x-request-id")).toBe("proxy-req-1");
  });

  it("success without anonymousUserId: returns null rather than omitting it", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce(
      backendReply(200, { access_token: TOKEN, user }),
    );

    const res = await POST(loginRequest({ email: "a@b.co", password: "pw" }));

    await expect(res.json()).resolves.toEqual({ user, anonymousUserId: null });
  });

  it("invalid credentials (backend 401): login-specific error, no cookie, no retry", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(
      backendError(401, "AUTH_UNAUTHORIZED", "Invalid credentials"),
    );

    const res = await POST(loginRequest({ email: "a@b.co", password: "bad" }));

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(401);
    expectNoRedirect(res);
    await expect(res.json()).resolves.toEqual({
      type: "TERMINAL",
      code: "INVALID_CREDENTIALS",
      message: LOGIN_ATTEMPT_FAILED_MESSAGE,
      retryable: false,
      originalStatus: 401,
      requestId: "proxy-req-1",
    });
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("two-factor challenge: never mints a session cookie", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce(
      backendReply(200, { twoFactorRequired: true, userId: 42 }),
    );

    const res = await POST(loginRequest({ email: "a@b.co", password: "pw" }));

    expect(res.status).toBe(401);
    expectNoRedirect(res);
    await expect(res.json()).resolves.toMatchObject({
      type: "TERMINAL",
      code: "TWO_FACTOR_REQUIRED",
      retryable: false,
    });
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("malformed upstream success (no token): 502, no cookie", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce(
      backendReply(200, { user }),
    );

    const res = await POST(loginRequest({ email: "a@b.co", password: "pw" }));

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({
      type: "TRANSIENT",
      retryable: true,
    });
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("backend validation error (400): passes the status through as a terminal client error", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(
      backendError(400, "VALIDATION_FAILED", "email must be an email"),
    );

    const res = await POST(
      loginRequest({ email: "not-an-email", password: "pw" }),
    );

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      type: "TERMINAL",
      code: "CLIENT_ERROR_400",
      retryable: false,
      originalStatus: 400,
    });
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("missing credentials: rejected locally with 400 before calling the backend", async () => {
    const res = await POST(loginRequest({ email: "a@b.co" }));

    expect(global.fetch).not.toHaveBeenCalled();
    expect(res.status).toBe(400);
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("rate limited (429): retryable, status preserved, no cookie", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(
      backendError(429, "RATE_LIMIT_EXCEEDED", "Too many requests"),
    );

    const res = await POST(loginRequest({ email: "a@b.co", password: "pw" }));

    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({
      type: "TRANSIENT",
      code: "RATE_LIMITED",
      retryable: true,
    });
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("backend 5xx: retried once, then surfaced as a transient error with no cookie", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(
      backendError(503, "SERVICE_UNAVAILABLE", "down"),
    );

    const res = await POST(loginRequest({ email: "a@b.co", password: "pw" }));

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({
      type: "TRANSIENT",
      retryable: true,
    });
    expect(cookieStore.set).not.toHaveBeenCalled();
  });

  it("never echoes the submitted password in error responses", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(
      backendError(401, "AUTH_UNAUTHORIZED", "Invalid credentials"),
    );

    const res = await POST(
      loginRequest({ email: "a@b.co", password: "hunter2-secret" }),
    );

    expect(await res.text()).not.toContain("hunter2-secret");
  });
});
