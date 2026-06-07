# The token exchange, step by step

This walks through a single `POST /github-app-token-exchange` request. The logic
lives in `handleTokenExchange` in `src/exchange.ts`; each numbered step below
maps directly to a block in that function.

## Request

```json
{
  "oidc_token": "<the GitHub Actions OIDC JWT>",
  "permissions": { "contents": "write", "issues": "write", "pull_requests": "write" }
}
```

`permissions` is optional and best-effort: anything outside the allowlist is
silently dropped (see step 6).

## Flow with validation gates

```
            POST /github-app-token-exchange
                        │
                        ▼
        ┌───────────────────────────────┐
   (1)  │ Body is valid JSON?            │── no ──► 400 { error }
        │ oidc_token present & string?   │── no ──► 400 { error }
        └───────────────┬───────────────┘
                        │ yes
                        ▼
        ┌───────────────────────────────┐
   (2)  │ Verify OIDC JWT                │── fail ─► 401 { error }
        │  • issuer = token.actions…     │
        │  • audience = EXPECTED_OIDC_…  │
        │  • alg = RS256, key from JWKS  │
        └───────────────┬───────────────┘
                        │ ok → read claims: repository, repository_owner
                        ▼
        ┌───────────────────────────────┐
   (3)  │ ALLOWED_OWNERS non-empty AND   │── owner not allowed ─► 403 { error }
        │ owner ∉ ALLOWED_OWNERS?        │
        └───────────────┬───────────────┘
                        │ allowed (or allowlist empty)
                        ▼
   (4)  ┌───────────────────────────────┐
        │ Mint App JWT (RS256)           │
        │  iss=APP_ID, iat=now-60s,      │
        │  exp=now+9min, signed w/ key   │
        └───────────────┬───────────────┘
                        ▼
   (5)  ┌───────────────────────────────┐
        │ GET /repos/{owner/repo}/       │── non-2xx ─► 502 { error }
        │     installation  → { id }     │
        └───────────────┬───────────────┘
                        ▼
   (6)  ┌───────────────────────────────┐
        │ POST /app/installations/{id}/  │── non-2xx ─► 502 { error }
        │      access_tokens             │
        │  body: { repositories:[repo],  │
        │          permissions: ∩ }      │
        └───────────────┬───────────────┘
                        ▼
   (7)  ┌───────────────────────────────┐
        │ 200 — GitHub's token response  │
        │ returned verbatim              │
        └───────────────────────────────┘
```

## Permission intersection (step 6)

The token only ever carries permissions in the safe allowlist. The requested map
is intersected with it; everything else is dropped.

```
  requested permissions            allowlist                  granted (∩)
  ┌──────────────────────┐    ┌──────────────────┐     ┌────────────────────┐
  │ contents:      write │    │ contents          │     │ contents:     write │
  │ issues:        write │ ∩  │ issues            │  =  │ issues:       write │
  │ pull_requests: write │    │ pull_requests     │     │ pull_requests: write│
  │ administration: write│    │ metadata          │     │ (administration     │
  │                      │    │ checks            │     │  dropped)           │
  └──────────────────────┘    └──────────────────┘     └────────────────────┘
```

Allowlist: `contents`, `issues`, `pull_requests`, `metadata`, `checks`.

> Note: the installation token can never be *broader* than the App's installed
> permissions either — GitHub enforces that on top of this intersection. The
> allowlist is this service's own defensive ceiling.

## Repository scoping

The OIDC `repository` claim is `owner/repo`. GitHub's access-token API wants the
**repo name only** in `repositories`, so the service splits on `/` and sends
`[repo]`. The token is therefore usable only against the single repository the
workflow ran in.

## Responses

| Status | When                                                       |
| ------ | ---------------------------------------------------------- |
| 200    | Success — body is GitHub's installation-token JSON as-is.  |
| 400    | Body is not JSON, or `oidc_token` is missing / not a string. |
| 401    | OIDC verification failed, or required claims are absent.   |
| 403    | `repository_owner` is not in a non-empty `ALLOWED_OWNERS`. |
| 502    | GitHub rejected the installation lookup or the token mint. |
| 500    | Unexpected internal error (no stack trace leaked).         |
