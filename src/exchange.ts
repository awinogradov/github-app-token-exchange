/**
 * Token-exchange handler and its helpers.
 *
 * Flow: verify a GitHub Actions OIDC token -> enforce the owner allowlist ->
 * mint a short-lived GitHub App JWT -> look up the repo's installation -> mint a
 * scoped installation token and return GitHub's response verbatim.
 */

import {
  createRemoteJWKSet,
  jwtVerify,
  importPKCS8,
  SignJWT,
  type JWTPayload,
} from "jose";
import { config, log } from "./config";

const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const OIDC_JWKS_URL = new URL(`${OIDC_ISSUER}/.well-known/jwks`);
const GITHUB_API = "https://api.github.com";
const USER_AGENT = "github-app-token-exchange";

/** Permissions a minted installation token is ever allowed to carry. */
const PERMISSION_ALLOWLIST = [
  "contents",
  "issues",
  "pull_requests",
  "metadata",
  "checks",
] as const;

/** Created once; the JWKS client caches GitHub's signing keys across requests. */
const JWKS = createRemoteJWKSet(OIDC_JWKS_URL);

/** Carries an HTTP status alongside a safe, client-facing message. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function jsonError(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

interface OidcClaims extends JWTPayload {
  repository?: string;
  repository_owner?: string;
}

async function verifyOidcToken(token: string): Promise<OidcClaims> {
  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: OIDC_ISSUER,
      audience: config.expectedAudience,
      algorithms: ["RS256"],
    });
    return payload as OidcClaims;
  } catch {
    // Never surface jose internals or echo the token back.
    throw new HttpError(401, "invalid OIDC token");
  }
}

async function mintAppJwt(): Promise<string> {
  const key = await importPKCS8(config.privateKeyPem, "RS256");
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(config.appId)
    .setIssuedAt(now - 60) // tolerate clock skew
    .setExpirationTime(now + 540) // 9 minutes (GitHub's max is 10)
    .sign(key);
}

async function githubGet(path: string, appJwt: string): Promise<Response> {
  return fetch(`${GITHUB_API}${path}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${appJwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": USER_AGENT,
    },
  });
}

async function githubPost(
  path: string,
  appJwt: string,
  body: unknown,
): Promise<Response> {
  return fetch(`${GITHUB_API}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${appJwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": USER_AGENT,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** Keep only requested permissions that are in the allowlist. */
export function filterPermissions(requested: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (requested && typeof requested === "object") {
    for (const key of PERMISSION_ALLOWLIST) {
      const value = (requested as Record<string, unknown>)[key];
      if (typeof value === "string") out[key] = value;
    }
  }
  return out;
}

export async function handleTokenExchange(req: Request): Promise<Response> {
  try {
    // 1. Parse and validate the request body.
    let body: { oidc_token?: unknown; permissions?: unknown };
    try {
      body = (await req.json()) as {
        oidc_token?: unknown;
        permissions?: unknown;
      };
    } catch {
      throw new HttpError(400, "request body must be valid JSON");
    }
    const oidcToken = body.oidc_token;
    if (typeof oidcToken !== "string" || oidcToken.length === 0) {
      throw new HttpError(400, "oidc_token is required");
    }

    // 2. Verify the OIDC token (issuer/audience/RS256 all pinned).
    const claims = await verifyOidcToken(oidcToken);
    const repository = claims.repository;
    const owner = claims.repository_owner;
    if (typeof repository !== "string" || typeof owner !== "string") {
      throw new HttpError(401, "OIDC token missing repository claims");
    }

    // 3. Enforce the owner allowlist (empty allowlist = allow all).
    if (
      config.allowedOwners.length > 0 &&
      !config.allowedOwners.includes(owner)
    ) {
      log("info", "rejected disallowed owner", { owner, repository });
      throw new HttpError(403, "repository owner not allowed");
    }

    const repoName = repository.split("/")[1];
    if (!repoName) {
      throw new HttpError(401, "OIDC repository claim is malformed");
    }

    log("debug", "exchanging token", { repository, owner });

    // 4. Mint the GitHub App JWT.
    const appJwt = await mintAppJwt();

    // 5. Look up the installation id for the repository.
    const installRes = await githubGet(
      `/repos/${repository}/installation`,
      appJwt,
    );
    if (!installRes.ok) {
      log("info", "installation lookup failed", {
        repository,
        status: installRes.status,
      });
      throw new HttpError(502, "failed to look up GitHub App installation");
    }
    const installation = (await installRes.json()) as { id?: number };
    if (typeof installation.id !== "number") {
      throw new HttpError(502, "unexpected installation response from GitHub");
    }

    // 6. Mint the scoped installation token.
    const tokenRes = await githubPost(
      `/app/installations/${installation.id}/access_tokens`,
      appJwt,
      {
        repositories: [repoName],
        permissions: filterPermissions(body.permissions),
      },
    );
    if (!tokenRes.ok) {
      log("info", "token mint failed", {
        repository,
        status: tokenRes.status,
      });
      throw new HttpError(502, "failed to mint installation token");
    }

    // 7. Return GitHub's installation-token response as-is.
    log("info", "minted installation token", {
      repository,
      installation_id: installation.id,
    });
    const payload = await tokenRes.json();
    return Response.json(payload, { status: 200 });
  } catch (err) {
    if (err instanceof HttpError) return jsonError(err.status, err.message);
    log("info", "unexpected error during token exchange");
    return jsonError(500, "internal error");
  }
}
