# github-app-token-exchange

A tiny, stateless HTTP service that exchanges **GitHub Actions OIDC tokens** for
**scoped GitHub App installation tokens**. It lets workflows in third-party
repositories mint short-lived tokens for a GitHub App you own — without ever
holding the App's private key.

The private key lives only on this server. A workflow proves its identity with
the OIDC token GitHub already mints for it; this service verifies that token and,
if it passes, hands back an installation token limited to the calling repository
and a safe set of permissions.

## Quickstart

```bash
bun install
cp .env.example .env   # then fill in APP_ID, the private key, and the audience
bun dev                # boots with hot reload on http://localhost:3000
```

`EXPECTED_OIDC_AUDIENCE` is an arbitrary string you choose (for example
`my-bot-github-action`) — not a magic value. It just has to match the `audience`
the calling workflow requests for its OIDC token.

Check it is alive:

```bash
curl localhost:3000/healthz
# {"ok":true}
```

## Example request

```bash
curl -X POST localhost:3000/github-app-token-exchange \
  -H 'content-type: application/json' \
  -d '{
    "oidc_token": "<the GitHub Actions OIDC JWT>",
    "permissions": { "contents": "write", "issues": "write", "pull_requests": "write" }
  }'
```

On success the response is GitHub's installation-token payload verbatim:

```json
{ "token": "ghs_…", "expires_at": "2026-06-07T12:34:56Z", "permissions": { … } }
```

Errors are always JSON `{ "error": "message" }`:

| Status | Meaning                                                |
| ------ | ----------------------------------------------------- |
| 400    | Malformed JSON or missing `oidc_token`                |
| 401    | OIDC token failed verification                        |
| 403    | `repository_owner` is not in `ALLOWED_OWNERS`         |
| 502    | GitHub rejected the installation lookup or token mint |

## Endpoints

- `POST /github-app-token-exchange` — the exchange (see above).
- `GET /healthz` — liveness probe, no auth, returns `{ "ok": true }`.

## Permissions

The permissions a caller requests are **intersected** with a fixed allowlist
before the installation token is minted:

```
contents · issues · pull_requests · metadata · checks
```

A caller can only ever *narrow* within that set, never escalate beyond it. Two
ceilings apply on top of each other:

1. **This service's allowlist** (above) — the most this service will ever ask
   GitHub for.
2. **The App's registered permissions** — set when you register the GitHub App.
   GitHub silently down-scopes to these, so request only what you need at
   registration time. The minted token reflects what GitHub actually granted.

## Configuration

All configuration is via environment variables, validated at startup — a missing
or malformed value exits the process with a clear message. See
[`.env.example`](.env.example) for the full list and
[`docs/configuration.md`](docs/configuration.md) for details.

## How it works

A workflow requests an OIDC token from GitHub for a fixed audience, POSTs it
here, and this service:

1. verifies the OIDC JWT against GitHub's JWKS (issuer, audience, and RS256 all
   pinned);
2. checks `repository_owner` against the owner allowlist;
3. mints a short-lived App JWT with the private key;
4. looks up the App installation for the calling repository;
5. mints an installation token scoped to that one repository, with the requested
   permissions intersected against a safe allowlist;
6. returns GitHub's token response unchanged.

For diagrams and a deeper explanation see the [`docs/`](docs/) folder:

- [`docs/architecture.md`](docs/architecture.md) — trust model and end-to-end flow
- [`docs/token-exchange.md`](docs/token-exchange.md) — the request lifecycle, step by step
- [`docs/security.md`](docs/security.md) — security properties and trust boundary
- [`docs/configuration.md`](docs/configuration.md) — environment variable reference

## Docker

```bash
docker build . -t my-bot-exchange
docker run --env-file .env -p 3000:3000 my-bot-exchange
```

The image is multi-stage (deps installed with a frozen lockfile), runs as a
non-root user, and ships a healthcheck that hits `/healthz`.
