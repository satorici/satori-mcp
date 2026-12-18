import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createVerifier } from "../src/auth.js";
import { createApp } from "../src/http.js";

const ISSUER = "https://satorici.example.auth0.com/";
const MCP_URL = new URL("https://mcp.example.test/mcp");
const API_TOKEN = `sat_${"a".repeat(49)}`;

let privateKey: CryptoKey;
let jwk: JWK;
let server: Server;
let base: string;
let apiAccepts: ReturnType<typeof vi.fn<(token: string) => Promise<boolean>>>;
const upstreamFetch = vi.fn();

async function sign(claims: Record<string, unknown> = {}, { aud = MCP_URL.href, iss = ISSUER, exp = "1h" } = {}) {
  return new SignJWT({ azp: "client-1", scope: "satori:use offline_access", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(iss)
    .setAudience(aud)
    .setSubject("github|1")
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(privateKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" };
  apiAccepts = vi.fn<(token: string) => Promise<boolean>>(async (token) => token === API_TOKEN);
  const verifier = createVerifier({
    issuer: ISSUER,
    audience: MCP_URL.href,
    keys: createLocalJWKSet({ keys: [jwk] }),
    checkApiToken: (token) => apiAccepts(token),
  });
  const app = createApp({ mcpUrl: MCP_URL, issuer: ISSUER, verifier, fetch: upstreamFetch as unknown as typeof fetch });
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => apiAccepts.mockClear());

const rpc = (body: unknown, token?: string) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

/** A stateless request may answer as JSON or as one SSE event. */
async function rpcResult(response: Response): Promise<any> {
  const text = await response.text();
  const data = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: "))!.slice(6);
  return JSON.parse(data);
}

describe("discovery", () => {
  it("publishes the protected resource metadata at the RFC 9728 path and the root", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const body = await (await fetch(`${base}${path}`)).json();
      expect(body).toMatchObject({ resource: MCP_URL.href, authorization_servers: [ISSUER] });
    }
  });

  it("asks only for scopes a strict third-party Auth0 client may request", async () => {
    const body = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as { scopes_supported: string[] };
    expect(body.scopes_supported).toEqual(["satori:use", "offline_access"]);
    for (const oidc of ["openid", "profile", "email"]) expect(body.scopes_supported).not.toContain(oidc);
  });

  it("answers 401 with resource_metadata when there is no token", async () => {
    const response = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("relays Auth0's authorization server metadata", async () => {
    upstreamFetch.mockResolvedValueOnce(new Response(JSON.stringify({ issuer: ISSUER }), { status: 200 }));
    const body = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(body).toEqual({ issuer: ISSUER });
    expect(String(upstreamFetch.mock.calls[0]![0])).toBe(`${ISSUER}.well-known/oauth-authorization-server`);
  });

  it("refuses GET on the MCP endpoint (stateless)", async () => {
    expect((await fetch(`${base}/mcp`)).status).toBe(405);
  });
});

describe("tokens", () => {
  it("rejects tokens for another audience, another issuer, or expired", async () => {
    for (const token of [
      await sign({}, { aud: "https://api.satori.ci" }),
      await sign({}, { iss: "https://evil.example/" }),
      await sign({}, { exp: "-1m" }),
      "not-a-token",
    ]) {
      expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, token)).status).toBe(401);
    }
  });

  it("serves the remote tools to a valid Auth0 token", async () => {
    const response = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, await sign());
    expect(response.status).toBe(200);
    const names = (await rpcResult(response)).result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("list_repos");
    expect(names).not.toContain("run_local");
  });

  it("accepts a Satori API token the API accepts, and caches the check", async () => {
    for (let i = 0; i < 2; i++) {
      expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, API_TOKEN)).status).toBe(200);
    }
    expect(apiAccepts).toHaveBeenCalledTimes(1);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, `sat_${"b".repeat(49)}`)).status).toBe(401);
  });

  it("calls the API with the caller's own token", async () => {
    const token = await sign();
    const calls: [string, RequestInit][] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
      if (String(input).startsWith(base)) return real(input, init);
      calls.push([String(input), init]);
      return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
    });
    const response = await rpc(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_repos", arguments: {} } },
      token,
    );
    expect(response.status).toBe(200);
    expect(calls[0]![0]).toContain("/repos");
    expect((calls[0]![1].headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
    vi.restoreAllMocks();
  });
});
