# Security properties

This service is a credential broker, so its security model is the whole point.
The properties below are what keep it safe.

## Trust boundary

```
        UNTRUSTED                  │                 TRUSTED
                                   │
  ┌─────────────────────┐         │       ┌────────────────────────────┐
  │ third-party workflow │         │       │ token-exchange service       │
  │                       │  OIDC   │       │                              │
  │  • can present any    │  JWT    │       │  • APP_PRIVATE_KEY (secret)  │
  │    bytes as           │ ───────────────►│  • EXPECTED_OIDC_AUDIENCE     │
  │    "oidc_token"       │         │       │  • ALLOWED_OWNERS             │
  │  • is NOT trusted     │         │       │                              │
  │    until the JWT      │◄─────────────── │  verifies, scopes, mints      │
  │    verifies           │ scoped  │       │                              │
  └─────────────────────┘  token   │       └──────────────┬───────────────┘
                                   │                       │ holds the only
        crosses the boundary       │                       │ copy of the key
        ONLY as a signed JWT       │                       ▼
                                   │              api.github.com
```

Nothing the caller sends is trusted until the OIDC JWT verifies. The App private
key never crosses the boundary in either direction.

## Controls

1. **OIDC issuer / audience / algorithm pinning.** Verification fixes the issuer
   to `https://token.actions.githubusercontent.com`, the audience to
   `EXPECTED_OIDC_AUDIENCE`, and the algorithm to `RS256`, with keys fetched from
   GitHub's JWKS. Pinning the audience is what stops a token minted for a
   *different* service from being replayed here. Pinning the algorithm prevents
   `alg`-confusion attacks.

2. **Owner allowlist.** Even a valid token is rejected (403) unless
   `repository_owner` is in `ALLOWED_OWNERS`. An empty allowlist means "allow
   any owner" — set it deliberately.

   **Cross-claim consistency.** The `repository_owner` claim must equal the owner
   segment of the `repository` claim (`owner/repo`); a mismatch is rejected (401)
   before the allowlist is even consulted, closing a confused-deputy gap.

   **Optional workflow pinning.** When `REQUIRED_WORKFLOW_REF` is set, the OIDC
   `job_workflow_ref` claim must match it **exactly** (403 otherwise). Exact match
   pins owner, repo, workflow path, and ref together — a suffix/`endsWith` match
   would be forgeable by any repo hosting a workflow with the same filename and
   ref. The rejection message never echoes the configured value.

3. **Clock-skew tolerance.** OIDC token verification allows 30s of clock skew
   (`iat`/`nbf`/`exp`) since GitHub's clock and ours differ slightly. This is a
   deliberate, bounded widening of the validity window.

4. **Permission allowlist intersection.** Requested permissions are intersected
   with `contents, issues, pull_requests, metadata, checks`. The caller can only
   ever *narrow* within that set, never escalate beyond it.

5. **Repository scoping.** The minted token is restricted to the single
   repository named in the OIDC `repository` claim — not the owner's whole
   account.

6. **Short lifetimes.** The App JWT lives 9 minutes (`iat = now − 60s` for clock
   skew, `exp = now + 9min`). The installation token GitHub returns expires in
   about an hour. Nothing long-lived is ever handed out.

7. **Outbound resilience.** Calls to GitHub carry a 5s per-attempt timeout and a
   single retry on transient failures (network/timeout, HTTP 5xx, or 429,
   honoring `Retry-After`); 4xx is terminal. Retrying the token mint is safe — a
   5xx/429/pre-response failure means no token was issued.

8. **Fail-fast JWKS warmup.** On boot the service fetches GitHub's JWKS once and
   refuses to start (exit non-zero) if it is unreachable, surfacing network/DNS
   problems before the first real request rather than during one.

9. **Statelessness.** No database, no stored tokens, nothing to exfiltrate at
   rest beyond the configured private key.

## What is never logged

The logger in `src/config.ts` is the only logging path, and callers pass it only
non-secret metadata (repository, owner, HTTP status codes). The following are
**never** written to any log, at any `LOG_LEVEL`:

```
  ┌─────────────────────────────┐
  │ ✗ the inbound OIDC token      │
  │ ✗ APP_PRIVATE_KEY / the PEM   │
  │ ✗ the minted App JWT          │
  │ ✗ the installation token      │
  └─────────────────────────────┘
  ┌─────────────────────────────┐
  │ ✓ repository (owner/repo)     │
  │ ✓ repository_owner            │
  │ ✓ installation id             │
  │ ✓ upstream HTTP status codes  │
  └─────────────────────────────┘
```

Errors returned to clients are plain `{ "error": "message" }` objects with no
stack traces, so internal details never leak through responses either.

## Audit log

Every successful exchange emits exactly one structured `token_exchange` line
carrying only non-secret metadata — `repository`, `repo`, `owner`, `actor`,
`job_workflow_ref`, `installation_id`, `permissions_granted` (what GitHub
actually granted, which may be narrower than requested), `repository_selection`,
and `expires_at`. It is greppable for incident response and, by construction,
contains none of the secrets listed above.

## Residual responsibilities (operator)

- Serve this behind TLS so OIDC tokens and minted tokens are encrypted in
  transit.
- Store `APP_PRIVATE_KEY` / `APP_PRIVATE_KEY_BASE64` in a real secret manager,
  not in plaintext on disk.
- Scope the GitHub App's installed permissions to the minimum you need — the
  allowlist here cannot grant more than the App actually has.

## Accepted residual risks (not implemented)

These were considered and deliberately left out to keep the service stateless
and small; handle them at the edge if your threat model needs them:

- **No replay dedupe.** A valid OIDC token can be exchanged more than once within
  its short validity window — there is no `jti`/nonce cache (it would require
  shared state). The token's brief lifetime bounds the exposure.
- **No built-in rate limiting.** Throttling unauthenticated `POST` floods is an
  operator concern (gateway / reverse proxy) — a stateless broker can't do it
  reliably in-process.
- **`repositories` by name, not `repository_ids`.** The mint scopes by repo name
  (from the OIDC `repository` claim); switching to numeric IDs would remove a
  rename race but needs an extra lookup.
- **Empty `ALLOWED_OWNERS` = allow all.** There is no forced `ALLOW_ALL` opt-in;
  set the allowlist (and ideally `REQUIRED_WORKFLOW_REF`) deliberately in
  production.
