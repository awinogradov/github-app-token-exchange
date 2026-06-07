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
import { config, log, type Config } from "./config";

const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const OIDC_JWKS_URL = new URL(`${OIDC_ISSUER}/.well-known/jwks`);
const GITHUB_API = "https://api.github.com";
const USER_AGENT = "github-app-token-exchange";

/** Tolerate small clock differences between GitHub's clock and ours. */
const CLOCK_TOLERANCE = "30s";
/** Per-attempt timeout for outbound GitHub calls. Bun's fetch has none. */
const REQUEST_TIMEOUT_MS = 5_000;
/** One retry (two attempts total) on transient upstream failures. */
const FETCH_ATTEMPTS = 2;
const RETRY_BASE_DELAY_MS = 250;
/** Cap how long we'll honor an upstream Retry-After to bound request latency. */
const MAX_RETRY_AFTER_MS = 5_000;
/** Reject oversized request bodies early; OIDC JWTs are only ~1-2 KB. */
const MAX_BODY_BYTES = 16 * 1024;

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

/**
 * Force-fetch GitHub's JWKS so network/DNS problems surface at boot rather than
 * on the first real request. `createRemoteJWKSet` returns a function augmented
 * with `.reload()` (jose v5); awaiting it rejects if the fetch fails.
 */
export async function warmupJwks(): Promise<void> {
  await (JWKS as unknown as { reload: () => Promise<void> }).reload();
}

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
  job_workflow_ref?: string;
  actor?: string;
}

async function verifyOidcToken(token: string): Promise<OidcClaims> {
  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: OIDC_ISSUER,
      audience: config.expectedAudience,
      algorithms: ["RS256"],
      clockTolerance: CLOCK_TOLERANCE,
    });
    return payload as OidcClaims;
  } catch {
    // Never surface jose internals or echo the token back.
    throw new HttpError(401, "invalid OIDC token");
  }
}

/** Identity distilled from the OIDC claims once the trust policy has passed. */
interface TrustedIdentity {
  /** The full `owner/repo` from the OIDC `repository` claim. */
  repository: string;
  owner: string;
  /** Repo name only — what GitHub's access_tokens endpoint expects. */
  repoName: string;
}

/**
 * Enforce the trust policy on verified OIDC claims, throwing `HttpError` on any
 * violation. Pure (takes `cfg` explicitly) so it is unit-testable without the
 * frozen `config` singleton. Error messages never echo claim values or the
 * configured allowlist/required ref, so they can't be used to probe the policy.
 */
export function enforceTrustPolicy(
  claims: OidcClaims,
  cfg: Pick<Config, "allowedOwners" | "requiredWorkflowRef">,
): TrustedIdentity {
  const repository = claims.repository;
  const owner = claims.repository_owner;
  if (typeof repository !== "string" || typeof owner !== "string") {
    throw new HttpError(401, "OIDC token missing repository claims");
  }

  // Cross-claim consistency: the owner must be the owner segment of the repo.
  const [repoOwner, repoName] = repository.split("/");
  if (!repoName || repoOwner !== owner) {
    throw new HttpError(401, "OIDC repository claim is malformed");
  }

  // Owner allowlist (empty allowlist = allow all).
  if (cfg.allowedOwners.length > 0 && !cfg.allowedOwners.includes(owner)) {
    log("info", "rejected disallowed owner", { owner, repository });
    throw new HttpError(403, "repository owner not allowed");
  }

  // Optional workflow pinning: exact match against job_workflow_ref.
  if (cfg.requiredWorkflowRef) {
    if (claims.job_workflow_ref !== cfg.requiredWorkflowRef) {
      log("info", "rejected disallowed workflow", {
        owner,
        repository,
        job_workflow_ref: claims.job_workflow_ref,
      });
      throw new HttpError(403, "workflow not allowed");
    }
  }

  return { repository, owner, repoName };
}

async function mintAppJwt(): Promise<string> {
  const key = await importPKCS8(config.privateKeyPem, "RS256");
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    // GitHub recommends the App's Client ID as `iss`; the numeric App ID still
    // works, so fall back to it when no Client ID is configured.
    .setIssuer(config.clientId || config.appId)
    .setIssuedAt(now - 60) // tolerate clock skew
    .setExpirationTime(now + 540) // 9 minutes (GitHub's max is 10)
    .sign(key);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Whether an HTTP status is worth retrying (transient upstream failures). */
function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 429;
}

/** Parse a `Retry-After` header (delta-seconds), capped, returning ms or null. */
function retryAfterMs(res: Response): number | null {
  const header = res.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

/**
 * `fetch` with a per-attempt timeout and a single retry on transient failures
 * (network/timeout errors, HTTP 5xx, or 429). 4xx responses are returned as-is
 * (terminal — never retried). A fresh `AbortSignal.timeout` is created per
 * attempt; reusing one would abort the retry instantly. Retrying POSTs is safe
 * here: a 5xx/429/pre-response failure means no installation token was issued.
 */
async function githubFetch(
  path: string,
  init: RequestInit,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`${GITHUB_API}${path}`, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (attempt < FETCH_ATTEMPTS && isRetryableStatus(res.status)) {
        const delay = retryAfterMs(res) ?? RETRY_BASE_DELAY_MS + jitter();
        await sleep(delay);
        continue;
      }
      return res;
    } catch (err) {
      // Network or timeout error: retry once, then give up.
      lastError = err;
      if (attempt < FETCH_ATTEMPTS) {
        await sleep(RETRY_BASE_DELAY_MS + jitter());
        continue;
      }
    }
  }
  throw lastError;
}

/** Small randomized backoff component to avoid synchronized retries. */
function jitter(): number {
  return Math.floor(Math.random() * RETRY_BASE_DELAY_MS);
}

function githubGet(path: string, appJwt: string): Promise<Response> {
  return githubFetch(path, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${appJwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": USER_AGENT,
    },
  });
}

function githubPost(
  path: string,
  appJwt: string,
  body: unknown,
): Promise<Response> {
  return githubFetch(path, {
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
    // 1. Reject oversized bodies before reading them (cheap DoS guard).
    const contentLength = Number(req.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      throw new HttpError(413, "request body too large");
    }

    // 2. Parse and validate the request body.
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

    // 3. Verify the OIDC token (issuer/audience/RS256/clock-skew all pinned).
    const claims = await verifyOidcToken(oidcToken);

    // 4. Enforce the trust policy (claim consistency, owner + workflow pinning).
    const { repository, owner, repoName } = enforceTrustPolicy(claims, config);

    log("debug", "exchanging token", { repository, owner });

    // 5. Mint the GitHub App JWT.
    const appJwt = await mintAppJwt();

    // 6. Look up the installation id for the repository.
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

    // 7. Mint the scoped installation token.
    const permissions = filterPermissions(body.permissions);
    const tokenRes = await githubPost(
      `/app/installations/${installation.id}/access_tokens`,
      appJwt,
      {
        repositories: [repoName],
        permissions,
      },
    );
    if (!tokenRes.ok) {
      log("info", "token mint failed", {
        repository,
        status: tokenRes.status,
      });
      throw new HttpError(502, "failed to mint installation token");
    }

    // 8. Return GitHub's installation-token response as-is, after one audit
    //    line. The granted scope can be narrower than requested (GitHub may
    //    down-scope), so log what GitHub actually returned — never the token.
    const payload = (await tokenRes.json()) as {
      permissions?: Record<string, string>;
      repository_selection?: string;
      expires_at?: string;
    };
    log("info", "token_exchange", {
      repository,
      repo: repoName,
      owner,
      actor: claims.actor,
      job_workflow_ref: claims.job_workflow_ref,
      installation_id: installation.id,
      permissions_granted: Object.keys(payload.permissions ?? permissions),
      repository_selection: payload.repository_selection,
      expires_at: payload.expires_at,
    });
    return Response.json(payload, { status: 200 });
  } catch (err) {
    if (err instanceof HttpError) return jsonError(err.status, err.message);
    log("info", "unexpected error during token exchange");
    return jsonError(500, "internal error");
  }
}
