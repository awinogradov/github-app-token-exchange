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

3. **Permission allowlist intersection.** Requested permissions are intersected
   with `contents, issues, pull_requests, metadata, checks`. The caller can only
   ever *narrow* within that set, never escalate beyond it.

4. **Repository scoping.** The minted token is restricted to the single
   repository named in the OIDC `repository` claim — not the owner's whole
   account.

5. **Short lifetimes.** The App JWT lives 9 minutes (`iat = now − 60s` for clock
   skew, `exp = now + 9min`). The installation token GitHub returns expires in
   about an hour. Nothing long-lived is ever handed out.

6. **Statelessness.** No database, no stored tokens, nothing to exfiltrate at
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

## Residual responsibilities (operator)

- Serve this behind TLS so OIDC tokens and minted tokens are encrypted in
  transit.
- Store `APP_PRIVATE_KEY` / `APP_PRIVATE_KEY_BASE64` in a real secret manager,
  not in plaintext on disk.
- Scope the GitHub App's installed permissions to the minimum you need — the
  allowlist here cannot grant more than the App actually has.
