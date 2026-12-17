/**
 * Bearer tokens the remote server takes, checked without keeping any state:
 * - an Auth0 access token for this server (what claude.ai and other OAuth clients get), verified
 *   against Auth0's signing keys, issuer and audience;
 * - a Satori API token (`sat_…`), for clients that send a header, checked against the API.
 * Either way the token is forwarded to the API as is, which enforces the user and their access.
 */
import { createHash } from "node:crypto";
import { InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { API_URL } from "./constants.js";
import { TOKEN_REGEX } from "./login.js";

/** How long a checked API token is trusted before the API is asked again. */
export const API_TOKEN_TTL_SECONDS = 60;
const MAX_CACHED_API_TOKENS = 10_000;

export interface VerifierOptions {
  /** Auth0's issuer, `https://<domain>/`. */
  issuer: string;
  /** This server's URL: the audience Auth0 puts in tokens issued for it. */
  audience: string;
  keys?: JWTVerifyGetKey;
  /** Whether the API accepts a `sat_` token; false only when it answers 401. */
  checkApiToken?: (token: string) => Promise<boolean>;
  now?: () => number;
}

export async function apiAcceptsToken(token: string): Promise<boolean> {
  const response = await fetch(`${API_URL.replace(/\/+$/, "")}/settings`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 401) return false;
  // A token without the settings scope answers 403, and is still a valid token.
  if (response.ok || response.status === 403) return true;
  throw new ServerError(`The Satori API answered ${response.status}`);
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function createVerifier({
  issuer,
  audience,
  keys = createRemoteJWKSet(new URL(`${issuer.replace(/\/+$/, "")}/.well-known/jwks.json`)),
  checkApiToken = apiAcceptsToken,
  now = () => Date.now() / 1000,
}: VerifierOptions): OAuthTokenVerifier {
  const checked = new Map<string, number>();

  async function verifyApiToken(token: string): Promise<AuthInfo> {
    const key = sha256(token);
    let expiresAt = checked.get(key);
    if (expiresAt === undefined || expiresAt <= now()) {
      if (!(await checkApiToken(token))) {
        checked.delete(key);
        throw new InvalidTokenError("The Satori API token is invalid, expired or revoked");
      }
      if (checked.size >= MAX_CACHED_API_TOKENS) checked.clear();
      expiresAt = now() + API_TOKEN_TTL_SECONDS;
      checked.set(key, expiresAt);
    }
    return { token, clientId: "satori-api-token", scopes: [], expiresAt };
  }

  async function verifyJwt(token: string): Promise<AuthInfo> {
    try {
      const { payload } = await jwtVerify(token, keys, { issuer, audience, algorithms: ["RS256"] });
      const scope = typeof payload.scope === "string" ? payload.scope : "";
      return {
        token,
        clientId: String(payload.azp ?? payload.client_id ?? ""),
        scopes: scope.split(" ").filter(Boolean),
        expiresAt: payload.exp,
        resource: new URL(audience),
      };
    } catch (e) {
      if (e instanceof joseErrors.JOSEError) throw new InvalidTokenError("The access token is not valid for this server");
      throw e;
    }
  }

  return {
    verifyAccessToken: (token) => (TOKEN_REGEX.test(token) ? verifyApiToken(token) : verifyJwt(token)),
  };
}
