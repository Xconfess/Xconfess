import { NextRequest, NextResponse } from "next/server";
import {
  buildProxyErrorResponse,
  internalProxyErrorResponse,
} from "@/app/lib/utils/proxyError";
import { resolveBackendRoute } from "@/app/lib/api/proxy";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: RouteContext) {
  const { id } = await params;

  // ── Proxy-layer auth ────────────────────────────────────────────────────────
  const sessionUserId = getSessionUserId(req);
  if (!sessionUserId) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }
  if (String(sessionUserId) !== String(id)) {
    console.warn(
      `[proxy/activities] IDOR attempt blocked: session=${sessionUserId} param=${id}`,
    );
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const backend = resolveBackendRoute(req, `/users/${id}/activities`);
    const correlationId = req.headers.get("X-Correlation-ID") || "unknown";

    const response = await fetch(backend.url, {
      method: "GET",
      headers: buildForwardHeaders(req, correlationId),
    });

    const responseBody = await response.text();
    try {
      JSON.parse(responseBody);
    } catch {
      // Never relay non-JSON upstream bodies (HTML error pages, stack traces).
      return buildProxyErrorResponse("Invalid response from backend", 502, {
        backendStatus: response.status,
      });
    }
    return new Response(responseBody, {
      status: response.status,
      headers: {
        "Content-Type": "application/json",
      },
    });
  } catch (error) {
    return internalProxyErrorResponse(
      { route: "GET /api/users/[id]/activities" },
      error,
    );
  }
}

function getSessionUserId(req: NextRequest): string | null {
  const sessionCookie = req.cookies.get("session");
  if (!sessionCookie) return null;

  try {
    const payload = JSON.parse(
      Buffer.from(sessionCookie.value.split(".")[1], "base64").toString(),
    );
    return payload?.sub ? String(payload.sub) : null;
  } catch {
    return null;
  }
}

function buildForwardHeaders(
  req: NextRequest,
  correlationId: string,
): HeadersInit {
  const headers: Record<string, string> = {
    cookie: req.headers.get("cookie") ?? "",
    "content-type": "application/json",
    "X-Correlation-ID": correlationId,
  };

  const blockedHeaders = ["x-user-id", "x-forwarded-user", "x-admin-override"];
  for (const h of blockedHeaders) {
    delete headers[h];
  }

  return headers;
}
