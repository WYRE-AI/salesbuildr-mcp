/**
 * Cloudflare Workers entry point for the SalesBuildr MCP Server.
 *
 * Serves the full MCP server over the Streamable HTTP transport using the SDK's
 * Web Standard transport (Request/Response), which runs natively on Workers.
 * It reuses the exact same `createMcpServer()` factory as the stdio / Node HTTP
 * entrypoints (see `mcp-server.ts`), so there is no second tool implementation
 * to maintain.
 *
 * Every /mcp request except OPTIONS preflight requires X-Gateway-S2S signed
 * with CONDUIT_S2S_SECRET, regardless of AUTH_MODE. For local development only,
 * MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Short secrets and placeholders always fail.
 *
 * SalesBuildr credentials are resolved per request according to AUTH_MODE:
 * 1. Gateway header (when AUTH_MODE=gateway):
 *    - X-SalesBuildr-API-Key (required; blank values are rejected; no env fallback)
 *    - X-SalesBuildr-Base-URL (optional; https://*.salesbuildr.com or
 *      https://*.eu1-salesbuildr.com only)
 * 2. Worker secrets / vars (env mode):
 *    - SALESBUILDR_API_KEY
 *    - SALESBUILDR_BASE_URL (optional)
 *
 * Per-request isolation uses the same AsyncLocalStorage-backed credentialStore
 * the Node HTTP transport uses (nodejs_compat provides node:async_hooks on
 * workerd). In env mode, `tools/list` and `initialize` work without SalesBuildr
 * credentials. Gateway mode requires an API key on every signed MCP request.
 *
 * The client returned by `utils/client.ts`'s `getClient()` reads the same
 * AsyncLocalStorage store directly and builds a fresh, uncached client per
 * request when it's populated — there is no module-level client cache to
 * reset between requests here.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { KNOWN_PLACEHOLDER_SECRETS, S2S_HEADER, verifyS2sHeader } from "./s2s-verify.js";
import { createMcpServer } from "./mcp-server.js";
import {
  credentialStore,
  type RequestCredentials,
} from "./utils/credential-store.js";
import {
  InvalidSalesbuildrBaseUrlError,
  optionalSalesbuildrApiBase,
} from "./utils/base-url.js";

export interface Env {
  SALESBUILDR_API_KEY?: string;
  SALESBUILDR_BASE_URL?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
}

const MIN_S2S_SECRET_LENGTH = 32;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-SalesBuildr-API-Key, X-SalesBuildr-Base-URL",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.delete("Access-Control-Allow-Origin");
  const allowedOrigins = env.CORS_ALLOWED_ORIGINS;
  if (allowedOrigins) {
    const vary = headers.get("Vary")?.split(",");
    if (!vary?.some((field) => field.trim().toLowerCase() === "origin")) {
      headers.append("Vary", "Origin");
    }
    const origin = request.headers.get("Origin");
    if (origin && origin !== "*" && allowedOrigins.split(",").some((entry) => entry.trim() === origin)) {
      headers.set("Access-Control-Allow-Origin", origin);
    }
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Run the MCP request through a fresh server + Web Standard transport.
 * getClient() (see utils/client.ts) reads the AsyncLocalStorage scope this
 * request runs in directly, so credentials/client are always request-scoped
 * with no reset step needed here.
 */
async function handleMcp(request: Request): Promise<Response> {
  const server = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);

  try {
    return await transport.handleRequest(request);
  } finally {
    await transport.close();
    await server.close();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Keep liveness probes open.
  if (url.pathname === "/health" || url.pathname === "/healthz") {
    return json({ status: "ok" });
  }

  if (url.pathname === "/mcp") {
    const secret = env.CONDUIT_S2S_SECRET?.trim() ?? "";
    if (
      (secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
      KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()) ||
      (!secret && env.MCP_ALLOW_INSECURE_DEV !== "1")
    ) {
      return json({ error: "CONDUIT_S2S_SECRET is not configured with a real secret." }, 503);
    }
    if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
      return json(
        {
          error:
            "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
        },
        401
      );
    }

    const mode = env.AUTH_MODE || "env";
    if (mode !== "env" && mode !== "gateway") {
      return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
    }

    if (mode === "gateway") {
      const apiKey = request.headers.get("x-salesbuildr-api-key")?.trim() || undefined;
      if (!apiKey) {
        return json(
          {
            error: "Missing credentials",
            message: "Missing credentials: X-SalesBuildr-API-Key",
            required: ["X-SalesBuildr-API-Key"],
          },
          401
        );
      }
      let baseUrl: string | undefined;
      try {
        // Only an absent header is omitted (library default). A present
        // empty or whitespace value is rejected rather than falling back
        // to portal.
        const rawHeader = request.headers.get("x-salesbuildr-base-url");
        const rawBase = rawHeader === null ? undefined : rawHeader;
        baseUrl = optionalSalesbuildrApiBase(rawBase);
      } catch (err) {
        const message =
          err instanceof InvalidSalesbuildrBaseUrlError
            ? err.message
            : "Invalid Salesbuildr tenant URL.";
        return json(
          { error: "Invalid X-SalesBuildr-Base-URL", message },
          400
        );
      }
      const creds: RequestCredentials = {
        apiKey,
        ...(baseUrl ? { baseUrl } : {}),
      };
      return credentialStore.run(creds, () => handleMcp(request));
    }

    // env mode: build credentials from Worker secrets if present.
    // (Absent creds are fine — tools/list still works, tools/call errors.)
    if (env.SALESBUILDR_API_KEY) {
      const creds: RequestCredentials = {
        apiKey: env.SALESBUILDR_API_KEY,
        ...(env.SALESBUILDR_BASE_URL ? { baseUrl: env.SALESBUILDR_BASE_URL } : {}),
      };
      return credentialStore.run(creds, () => handleMcp(request));
    }

    return handleMcp(request);
  }

  return json(
    { error: "Not found", endpoints: ["/mcp", "/health"] },
    404
  );
}
