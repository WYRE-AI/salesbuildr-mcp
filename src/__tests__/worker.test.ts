/**
 * Tests for the Cloudflare Workers entrypoint.
 *
 * Drives the exported `fetch` handler directly with Web Standard Request objects
 * (available natively in Node 18+), exercising the same WebStandardStreamableHTTP
 * transport the Worker uses in production.
 */

import { describe, it, expect } from "vitest";
import { secret, sign } from "./worker-signing.js";
import worker, { type Env } from "../worker.js";

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
};

async function mcp(body: unknown, env: Env = {}, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return worker.fetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers: { ...MCP_HEADERS, "X-Gateway-S2S": sign(), ...extraHeaders },
      body: JSON.stringify(body),
    }),
    { CONDUIT_S2S_SECRET: secret, ...env }
  );
}

describe("Cloudflare Worker entrypoint", () => {
  it("serves a shallow health probe", async () => {
    const res = await worker.fetch(new Request("http://worker.local/health"), {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("answers CORS preflight", async () => {
    const res = await worker.fetch(
      new Request("http://worker.local/mcp", { method: "OPTIONS" }),
      {}
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("404s unknown paths", async () => {
    const res = await worker.fetch(new Request("http://worker.local/nope"), {});
    expect(res.status).toBe(404);
  });

  it("handles MCP initialize", async () => {
    const res = await mcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vitest", version: "0" },
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { serverInfo?: { name?: string } } };
    expect(body.result?.serverInfo?.name).toBe("salesbuildr-mcp");
  });

  it("lists all tools without credentials", async () => {
    const res = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { tools?: { name: string }[] } };
    const names = (body.result?.tools ?? []).map((t) => t.name);
    expect(names).toContain("salesbuildr_navigate");
    expect(names).toContain("salesbuildr_status");
    expect(names).toContain("salesbuildr_companies_list");
    expect(names.length).toBeGreaterThan(10);
  });

  it("returns a graceful error for a credential-requiring tool when unconfigured", async () => {
    const res = await mcp({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "salesbuildr_companies_list", arguments: {} },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result?: { isError?: boolean; content?: { text?: string }[] };
    };
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toMatch(/api key|credentials/i);
  });

  it("rejects /mcp in gateway mode without credential headers", async () => {
    const res = await mcp(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "salesbuildr_companies_list", arguments: {} },
      },
      { AUTH_MODE: "gateway", SALESBUILDR_API_KEY: "env-key-must-not-be-used" }
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { message?: string };
    expect(body.message).toContain("X-SalesBuildr-API-Key");
    expect(body.message).not.toContain("SALESBUILDR_API_KEY");
    expect(JSON.stringify(body)).not.toContain("env-key-must-not-be-used");
  });

  it("rejects a whitespace-only gateway credential header", async () => {
    const res = await mcp(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/list",
        params: {},
      },
      { AUTH_MODE: "gateway" },
      { "x-salesbuildr-api-key": "   " }
    );
    expect(res.status).toBe(401);
  });

  it("rejects an empty or whitespace-only X-SalesBuildr-Base-URL in gateway mode", async () => {
    for (const value of ["", "   "]) {
      const res = await mcp(
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/list",
          params: {},
        },
        { AUTH_MODE: "gateway" },
        {
          "x-salesbuildr-api-key": "header-api-key",
          "x-salesbuildr-base-url": value,
        }
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBe("Invalid X-SalesBuildr-Base-URL");
    }
  });
});
