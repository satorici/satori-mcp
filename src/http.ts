#!/usr/bin/env node
/**
 * The remote MCP server: Streamable HTTP at MCP_URL, no state between requests. Auth0 is the
 * authorization server (clients register and sign in there); this server only checks the bearer
 * token and runs every request in a fresh server bound to it.
 */
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cors from "cors";
import express, { type Express } from "express";
import { pathToFileURL } from "node:url";
import { createVerifier } from "./auth.js";
import { createServer } from "./server.js";
import { remoteSession, sessionStore } from "./session.js";

export interface AppOptions {
  /** Public URL of the MCP endpoint, e.g. https://mcp.satori.ci/mcp. */
  mcpUrl: URL;
  /** Auth0's issuer, `https://<domain>/`. */
  issuer: string;
  verifier: OAuthTokenVerifier;
  fetch?: typeof fetch;
}

const AUTH_SERVER_METADATA_TTL_MS = 60 * 60 * 1000;

/**
 * The scopes OAuth clients request, as claude.ai takes them from `scopes_supported`. Auth0
 * registers those clients (CIMD or DCR) as strict third-party applications, which refuse the
 * OIDC scopes (openid, profile, email), so only the "Satori MCP" API's own permission is listed,
 * plus offline_access for a refresh token. Auth0 grants it to third-party clients through the
 * API's default third-party permissions.
 */
export const MCP_SCOPES = ["satori:use", "offline_access"];

export function createApp({ mcpUrl, issuer, verifier, fetch: fetchImpl = fetch }: AppOptions): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);

  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(mcpUrl);
  const resourceMetadata = {
    resource: mcpUrl.href,
    authorization_servers: [issuer],
    scopes_supported: MCP_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Satori CI",
    resource_documentation: "https://satori.ci/mcp",
  };
  const publicCors = cors({ exposedHeaders: ["WWW-Authenticate", "Mcp-Session-Id"] });

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  app.get(
    [new URL(resourceMetadataUrl).pathname, "/.well-known/oauth-protected-resource"],
    publicCors,
    (_req, res) => {
      res.json(resourceMetadata);
    },
  );

  // For clients that look for the authorization server's metadata on this host.
  let authServerMetadata: { value: unknown; until: number } | null = null;
  app.get("/.well-known/oauth-authorization-server", publicCors, async (_req, res) => {
    try {
      if (!authServerMetadata || authServerMetadata.until < Date.now()) {
        const upstream = await fetchImpl(new URL(".well-known/oauth-authorization-server", issuer), {
          signal: AbortSignal.timeout(5000),
        });
        if (!upstream.ok) throw new Error(`Auth0 answered ${upstream.status}`);
        authServerMetadata = { value: await upstream.json(), until: Date.now() + AUTH_SERVER_METADATA_TTL_MS };
      }
      res.json(authServerMetadata.value);
    } catch (e) {
      console.error("Could not read the authorization server metadata:", e);
      res.status(502).json({ error: "authorization server metadata unavailable" });
    }
  });

  const bearer = requireBearerAuth({ verifier, resourceMetadataUrl });
  const path = mcpUrl.pathname;

  app.options(path, publicCors);
  app.post(path, publicCors, bearer, express.json({ limit: "2mb" }), async (req, res) => {
    const server = createServer({ mode: "remote" });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await sessionStore.run(remoteSession(req.auth!.token), () => transport.handleRequest(req, res, req.body));
    } catch (e) {
      console.error("MCP request failed:", e);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });
  // Stateless: no server-initiated stream and no session to end.
  app.all(path, publicCors, (_req, res) => {
    res.set("Allow", "POST").status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    });
  });

  return app;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function main(): void {
  const mcpUrl = new URL(required("MCP_URL"));
  const issuer = `https://${required("AUTH0_DOMAIN")}/`;
  const verifier = createVerifier({ issuer, audience: mcpUrl.href });
  const port = Number(process.env.PORT ?? 8080);
  createApp({ mcpUrl, issuer, verifier }).listen(port, () => {
    console.log(`Satori MCP listening on :${port}, serving ${mcpUrl.href}`);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
