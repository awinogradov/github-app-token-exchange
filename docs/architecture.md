# Architecture

## The problem

You own a GitHub App. You want GitHub Actions workflows — including ones in
repositories you don't control — to act as that App (open PRs, push commits,
update issues). The naive way is to hand each workflow the App's private key.
That is catastrophic: the private key is the App's identity forever, it can mint
tokens for **every** installation, and a leaked key cannot be scoped or quickly
rotated without breaking everyone.

## The idea

GitHub Actions already gives every workflow run a verifiable identity: an **OIDC
token** (a short-lived, signed JWT) describing *which repository* and *which
owner* is running. This service is a trusted broker that trades that identity for
a narrowly scoped App **installation token**.

```
┌──────────────────────┐         ┌──────────────────────────┐
│  Untrusted side       │         │  Trusted side             │
│                       │         │                            │
│  third-party workflow │         │  this service              │
│  • holds NO App key   │         │  • holds the App key       │
│  • holds its own      │         │  • is the only thing that  │
│    OIDC token         │         │    can sign as the App     │
└──────────────────────┘         └──────────────────────────┘
```

The private key never leaves the trusted side. The workflow only ever holds
tokens that are short-lived and scoped to its own repository.

## Components

```
┌─────────────────────┐   OIDC JWT    ┌────────────────────────────────────┐
│ GitHub Actions       │ ───────────► │ token-exchange service (this repo)   │
│ workflow             │              │                                       │
│ (third-party repo)   │ ◄─────────── │  src/server.ts    route dispatch      │
└─────────────────────┘  installation │  src/exchange.ts  the exchange logic  │
                          token (JSON) │  src/config.ts    env + validation    │
                                       └───────────────┬──────────────────────┘
                                                       │ verify        ▲ mint App JWT,
                                                       │ OIDC JWT      │ call REST API
                                                       ▼               │
                              ┌────────────────────────────┐  ┌────────────────────┐
                              │ token.actions.github…/jwks   │  │ api.github.com      │
                              │ (GitHub's OIDC signing keys) │  │ (installation +     │
                              └────────────────────────────┘  │  access-token APIs) │
                                                               └────────────────────┘
```

## End-to-end sequence

```
Workflow            This service          GitHub JWKS         GitHub REST API
   │                     │                     │                     │
   │  POST /github-app-token-exchange          │                     │
   │  { oidc_token, permissions }              │                     │
   │ ───────────────────►│                     │                     │
   │                     │                     │                     │
   │                     │  fetch signing keys │                     │
   │                     │ ───────────────────►│                     │
   │                     │ ◄─────────────────── │                     │
   │                     │  verify JWT (iss,    │                     │
   │                     │  aud, RS256) ✓       │                     │
   │                     │                     │                     │
   │                     │  owner allowlist ✓   │                     │
   │                     │  mint App JWT (RS256) using private key    │
   │                     │                     │                     │
   │                     │  GET /repos/{owner/repo}/installation      │
   │                     │ ──────────────────────────────────────────►│
   │                     │ ◄────────────────────────────────────────── │  { id }
   │                     │                     │                     │
   │                     │  POST /app/installations/{id}/access_tokens │
   │                     │   { repositories:[repo], permissions }      │
   │                     │ ──────────────────────────────────────────►│
   │                     │ ◄────────────────────────────────────────── │  { token,
   │                     │                     │                     │    expires_at }
   │  200 { token, expires_at, … }  (returned verbatim)               │
   │ ◄─────────────────── │                     │                     │
   │                     │                     │                     │
```

## Why each step matters

- **Verify against JWKS** — proves the OIDC token was minted by GitHub for *this*
  workflow run and was not forged or replayed from another audience.
- **Owner allowlist** — even with a valid OIDC token, only owners you trust can
  exchange. An empty allowlist means "allow any owner" (use deliberately).
- **App JWT** — authenticates this service *as the App* to GitHub's REST API. It
  lives 9 minutes and is created per request; it is never returned to the caller.
- **Scoped installation token** — the credential the workflow actually receives.
  It is limited to the single calling repository and to permissions that survive
  the allowlist intersection, and it expires in ~1 hour.

## Statelessness

The service keeps no database and no per-request state. The only cached thing is
GitHub's JWKS (handled inside `jose`'s remote key set). Any instance can serve
any request, which makes horizontal scaling and restarts trivial.
